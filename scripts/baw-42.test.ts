import { memoryLimits } from "./limits.fixture.ts";
import { REQUIRED_BAW_VERSION } from "./lib/baw-version.ts";
import type { BlitzTiming } from "./lib/blitz-auto.ts";
import { probes } from "./blitz-probes.fixture.ts";
import { expect, mock, spyOn, test } from "bun:test";
import { guardedBaw, cmdApprove, cmdMarkets, cmdPositions, cmdBlitz, cmdBuy, cmdClaim, cmdMarket, cmdSell, cmdWait, getJson, previewOnce, previewExecute, waitForOpenBlock, parseExactPreview } from "./baw-42.ts";
import { exitCostBps, parseRoundTrip, roundTripRequest } from "./lib/exit-cost.ts";
import { pad, toHex, toEventSelector, encodeFunctionResult, decodeFunctionData, erc20Abi, formatUnits, maxUint256, type Hex } from "viem";
import { lensV2Abi, marketAbi, routerV2Abi } from "../references/abis.ts";
import { loadIntegrator } from "./integrator.ts";
import { safeText, approveSellCalldata, approveUsdtCalldata, mintCalldata, sellCalldata, claimCalldata, ROUTER, USDT } from "./lib/baw42-core.ts";

const market = "0x2222222222222222222222222222222222222222";
const wallet = "0x1111111111111111111111111111111111111111";

function fakes(fail = false) {
  const blocked = mock((): never => { throw new Error("unexpected downstream call"); });
  const readVersion = mock(async (_market: string) => {
    if (fail) throw new Error("reader failed");
    return 1n;
  });
  const upcomingRounds = mock(async () => {
    const now = Math.floor(Date.now() / 1000);
    return [
      { roundId: 1, marketAddress: wallet, tradingStart: now + 8 },
      { roundId: 2, marketAddress: wallet, tradingStart: now + 60 },
      { roundId: 3, marketAddress: market, tradingStart: now + 120 },
    ].map((r) => ({ ...r, raceStart: r.tradingStart + 10, tradingEnd: r.tradingStart + 10, raceEnd: r.tradingStart + 60 }));
  });
  return {
    getJson: blocked, gasPrice: blocked, bnbBalance: blocked, readVersion, upcomingRounds, blocked, sleep: blocked, usdtAllowance: blocked, usdtBalance: blocked,
    sellAllowance: blocked, receipt: blocked, holding: blocked, simulateClaim: blocked, simPayout: blocked,
    bawWallet: blocked, baw: blocked, marketOutcomes: blocked, listedOutcomes: blocked, assertOutcome: blocked, limits: memoryLimits().deps,
    priceSchedule: blocked, blockTime: blocked, quoteMint: blocked, simulateRoundTrip: blocked, simulateRedeem: blocked, mintCalldata: blocked, sellCalldata: blocked,
    claimCalldata: blocked, approveSellCalldata: blocked, approveUsdtCalldata: blocked,
  };
}

for (const [command, args] of [
  [cmdMarket, [market]],
  [cmdBuy, [market, "1", "10"]],
  [cmdSell, [market, "1"]],
  [cmdClaim, [market]],
  [cmdBlitz, ["random", "10", "--round", "3", "--market", market, "--yes"]],
] as const) {
  for (const fail of [true, false]) {
    const reason = fail ? "reader failed" : "unsupported market version";
    test(`${command.name} stops before wallet, outcomes, quotes, builds and sends on ${reason}`, async () => {
      const deps = fakes(fail);
      await expect(command([...args], deps)).rejects.toThrow(reason);
      expect(deps.readVersion).toHaveBeenCalledWith(market);
      expect(deps.blocked).not.toHaveBeenCalled();
    });
  }
}

test("Blitz never substitutes another round for a missing, ambiguous or late pin", async () => {
  const deps = fakes();
  const args = ["1", "10", "--yes"];
  await expect(cmdBlitz(args, deps)).rejects.toThrow("blitz rounds or --quote");
  // Round IDs restart daily: --yes without --market is refused before any API call.
  await expect(cmdBlitz([...args, "--round", "3"], deps)).rejects.toThrow("--yes requires --market");
  args.push("--market", market);
  await expect(cmdBlitz([...args, "--round", "2", "--round", "3"], deps)).rejects.toThrow("one --round");
  expect(deps.upcomingRounds).not.toHaveBeenCalled();
  await expect(cmdBlitz([...args, "--round", "4"], deps)).rejects.toThrow("not found");
  await expect(cmdBlitz([...args.slice(0, -1), wallet, "--round", "1"], deps)).rejects.toThrow("8 seconds");
  expect(deps.readVersion).not.toHaveBeenCalled();
  expect(deps.blocked).not.toHaveBeenCalled();
});

test("unpinned dry-run verifies the next eligible round", async () => {
  const deps = fakes();
  await expect(cmdBlitz(["random", "10", "--dry-run"], deps)).rejects.toThrow("unsupported market version");
  expect(deps.readVersion).toHaveBeenCalledWith(wallet);
  expect(deps.blocked).not.toHaveBeenCalled();
});

test("a rejected preview never executes", async () => {
  const baw = mock(async (_args: string[]) => ({
    success: true,
    data: { requestId: "preview_123", simulationResult: { simulationCode: "FAILED" } },
  }));
  const result = await previewExecute("0x", { wallet, to: ROUTER, maxUsdtOut: 1n }, "mint", baw);
  expect(result.sent).toBe(false);
  expect(baw.mock.calls.map(([args]) => args[1])).toEqual(["preview"]);
});

test("Blitz refuses a pinned round ID that the API lists more than once", async () => {
  const deps = fakes();
  const now = Math.floor(Date.now() / 1000);
  deps.upcomingRounds.mockImplementation(async () => [
    { roundId: 3, marketAddress: market, tradingStart: now + 120 },
    { roundId: 3, marketAddress: wallet, tradingStart: now + 160 },
  ].map((r) => ({ ...r, raceStart: r.tradingStart + 10, tradingEnd: r.tradingStart + 10, raceEnd: r.tradingStart + 60 })));
  await expect(cmdBlitz(["1", "10", "--round", "3", "--market", market, "--yes"], deps)).rejects.toThrow("more than once");
  expect(deps.readVersion).not.toHaveBeenCalled();
  expect(deps.blocked).not.toHaveBeenCalled();
});

const unit = 10n ** 18n;
function tradingDeps() {
  return {
    ...fakes(),
    priceSchedule: async (_m: string, _token: bigint, r: BlitzTiming) => probes(r),
    readVersion: async () => 2n,
    blockTime: async () => Math.floor(Date.now() / 1000),
    bawWallet: async () => wallet as typeof wallet,
    usdtAllowance: async () => unit,
    usdtBalance: async () => unit,
    assertOutcome: async () => "A",
    marketOutcomes: async () => ({
      question: "Round", status: "finalised", resolvedAnswer: "1", outcomes: [{ tokenId: "1", name: "A" }],
    }),
    listedOutcomes: async () => ({
      question: "Round", status: "finalised", resolvedAnswer: "1", outcomes: [{ tokenId: "1", name: "A" }],
    }),
    quoteMint: async () => ({ otOut: unit, priceBefore: 0n, priceAfter: 0n, fee: unit / 100n, integratorFee: unit / 250n }),
    mintCalldata: () => "0x01" as const,
    holding: async () => unit,
    claimCalldata: () => "0x02" as const,
  };
}

test("Blitz requires exactly one single-round mode", async () => {
  for (const flags of [[], ["--quote", "--yes"], ["--quote", "--dry-run"], ["--yes", "--dry-run"]]) {
    await expect(cmdBlitz(["1", "1", ...flags], fakes())).rejects.toThrow("usage: blitz <picks> <usdt>");
  }
});

for (const { picks, leads, flags, id, seconds } of [
  { picks: "1", leads: [20, 45, 70], flags: [], id: 3, seconds: 70 },
  { picks: "random", leads: [20, 45, 70], flags: ["--round", "2"], id: 2, seconds: 45 },
  { picks: "random:1", leads: [20, 60, 70], flags: [], id: 2, seconds: 60 },
]) {
  test(`Blitz --quote fixes ${picks} picks for round +${seconds}s without waiting or calling baw`, async () => {
    const clock = spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    try {
      const deps = {
        ...tradingDeps(),
        upcomingRounds: async () => leads.map((lead, index) => {
          const tradingStart = Date.now() / 1000 + lead;
          return { roundId: index + 1, marketAddress: market, tradingStart, raceStart: tradingStart + 10, tradingEnd: tradingStart + 10, raceEnd: tradingStart + 60 };
        }),
      };
      const { output } = await printed(() => cmdBlitz([picks, "1", ...flags, "--quote"], deps));
      expect(output).toContain(`Round ${id} (${market}): 1=A, 1 USDT ->`);
      expect(output).toContain(`Round cost 1 USDT locked until settlement. Base-price window opens in ${seconds}s and lasts 10s`);
      expect(output.split("\n").slice(-2)).toEqual([
        `bun scripts/baw-42.ts blitz 1:1 1 --round ${id} --market ${market} --yes`,
        `Run it before trading starts in ${seconds}s (8s cutoff). Nothing was sent.`,
      ]);
      expect(deps.baw).not.toHaveBeenCalled();
      expect(deps.sleep).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });
}

test("unpinned Blitz dry run warns that it uses the next round's window", async () => {
  const deps = tradingDeps();
  const rounds = await deps.upcomingRounds();
  const tradingStart = Math.floor(Date.now() / 1000) + 20;
  const { output } = await printed(async () => {
    await expect(cmdBlitz(["1", "1", "--dry-run"], {
      ...deps,
      upcomingRounds: async () => [{ ...rounds[0]!, tradingStart, raceStart: tradingStart + 10, tradingEnd: tradingStart + 10, raceEnd: tradingStart + 60 }, rounds[2]!],
      sleep: async () => { throw new Error("waiting for window"); },
    })).rejects.toThrow("waiting for window");
  });
  expect(output).toContain("  Picks: 1:1\nThis dry run uses that round's window; to enter, quote a later round with --quote.");
  expect(output).not.toContain("--yes");
});

test("unpinned Blitz --quote refuses when no round is at least 60 s away", async () => {
  const deps = tradingDeps();
  const rounds = await deps.upcomingRounds();
  const near = (lead: number, r: any) => { const t = Math.floor(Date.now() / 1000) + lead; return { ...r, tradingStart: t, raceStart: t + 10, tradingEnd: t + 10, raceEnd: t + 60 }; };
  await expect(cmdBlitz(["1", "1", "--quote"], { ...deps, upcomingRounds: async () => [near(20, rounds[0]), near(45, rounds[2])] }))
    .rejects.toThrow("no upcoming Blitz round");
  expect(deps.baw).not.toHaveBeenCalled();
});

test("Blitz --quote rejects a pinned round at the entry cutoff", async () => {
  await expect(cmdBlitz(["1", "1", "--round", "1", "--quote"], fakes())).rejects.toThrow("8 seconds");
});

test("buy refuses zero output before computing average price", async () => {
  const deps = tradingDeps();
  const quote = await deps.quoteMint();
  deps.quoteMint = async () => ({ ...quote, otOut: 0n });
  await expect(cmdBuy([market, "1", "1"], deps)).rejects.toThrow("zero outcome tokens");
});

for (const mode of ["--dry-run", "--yes"]) {
  test(`Blitz ${mode} shows both fees and previews once at the open`, async () => {
    let time = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => time);
    const log = spyOn(console, "log").mockImplementation(() => {});
    const attempts: number[] = [];
    try {
      await cmdBlitz(["1", "1", "--round", "3", "--market", market, mode], {
        ...tradingDeps(),
        priceSchedule: async (_, __, r) => probes(r, 3),
        marketOutcomes: async () => ({ ...await tradingDeps().marketOutcomes(), outcomes: [{ tokenId: "1", name: "X\nY" }] }),
        upcomingRounds: async () => [{ roundId: 3, marketAddress: market, tradingStart: 10, raceStart: 15, tradingEnd: 15, raceEnd: 15 }],
        sleep: async (ms) => { time += ms; },
        baw: async () => { attempts.push(time); time += 100; return { success: false }; },
      });
      expect(log.mock.calls[0]?.[0]).toContain("X Y");
      expect(attempts).toEqual([10000]);
      expect(time).toBe(10100);
      expect(log.mock.calls[0]?.[0]).toContain("fee 0.01 USDT protocol + 0.004 USDT integrator (");
    } finally {
      clock.mockRestore();
      log.mockRestore();
    }
  });
}

for (const source of ["failed", "fallback", "claim", "full"]) {
  test(`Blitz checks expected payout before auto-claim (${source})`, async () => {
    let time = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => time);
    const log = spyOn(console, "log").mockImplementation(() => {});
    const simulateClaim = mock(async () => {
      if (source === "failed") throw new Error("RPC failed");
      return source === "fallback" ? 0n : unit;
    });
    const simPayout = mock(async () => {
      if (source === "failed") throw new Error("RPC failed");
      return unit;
    });
    const calls: string[] = [];
    const deps = tradingDeps();
    const exit = mock((_code: number) => {});
    const before = process.listeners("SIGINT");
    const terms = process.listeners("SIGTERM");
    let reads = 0;
    const hash = ("0x" + "a".repeat(64)) as `0x${string}`;
    // In the full run, fire Ctrl-C mid-mint and mid-claim too; each stage must print its own hint.
    const fire = (text: string) => {
      if (source !== "full") return;
      const stop = process.listeners("SIGINT").find(fn => !before.includes(fn))!;
      const from = log.mock.calls.length;
      stop("SIGINT");
      expect(log.mock.calls.slice(from).flat().join(" ")).toContain(text);
    };
    let receipts = 0;
    const receipt = mock(async () => {
      if (receipts++ === 0) fire("Stopped while sending the mint; it may or may not have been sent.");
      return { status: "success" as const, blockNumber: 1n, gasUsed: 1n };
    });
    try {
      await cmdBlitz(["1", "1", "--round", "3", "--market", market, "--yes"], {
        ...deps, simulateClaim, simPayout, receipt, exit,
        holding: async () => calls.length ? unit : 0n,
        marketOutcomes: async () => {
          const m = await deps.marketOutcomes();
          if (reads === 0) expect(process.listeners("SIGINT")).toEqual(before);
          if (reads === 1 && source === "full") {
            const stop = process.listeners("SIGINT").find(fn => !before.includes(fn))!;
            expect(process.listeners("SIGTERM").some(fn => Object.is(fn, stop))).toBe(true);
            stop("SIGINT");
            expect(exit).toHaveBeenCalledWith(130);
            const output = log.mock.calls.flat().join(" ");
            expect(output).toContain("Stopped before claiming; your stake stays in the round.");
            expect(output).toContain(`bun scripts/baw-42.ts claim ${market}`);
          }
          m.outcomes[0]!.name = "A\u202eB";
          return ++reads === 2 ? { ...m, status: "open" } : m;
        },
        sleep: async (ms) => { time += ms; },
        upcomingRounds: async () => [{ roundId: 3, marketAddress: market, tradingStart: 10, raceStart: 20, tradingEnd: 20, raceEnd: 30 }],
        baw: async (args) => {
          calls.push(args[1]!);
          if (args[1] === "preview" && calls.length === 3) fire("Stopped while claiming; the claim may still land.");
          if (args[1] === "execute" && calls.length === 2) return { success: true, data: { status: "BROADCASTED", txHash: hash } };
          if (args[1] === "execute") return { data: { status: "PENDING_CONFIRMATION" } };
          const mint = args.includes(ROUTER);
          return { success: true, data: {
            requestId: "preview_123", risks: { riskDetails: [], addresses: {} }, requireConfirmation: false,
            parsedTx: { contractAddress: mint ? ROUTER : market },
            simulationResult: {
              simulationCode: "000000000", allowanceChanges: [], authorityChanges: [],
              balanceChanges: mint ? [{ owner: wallet, contractAddress: USDT, change: -1 }] : [
                { owner: wallet, contractAddress: market, tokenId: "1", change: -1 },
                { owner: wallet, contractAddress: USDT, change: source === "full" ? "1.0" : "0.000000000000000001" },
              ],
            },
          } };
        },
      });
      expect(process.listeners("SIGINT")).toEqual(before);
      expect(process.listeners("SIGTERM")).toEqual(terms);
      expect(receipt).toHaveBeenCalledWith(hash);
      expect(log.mock.calls.flat().join(" ")).toContain("Winner: A B.");
      expect(time).toBe(14000);
      expect(simulateClaim).toHaveBeenCalledWith(market, wallet, 1n, unit);
      if (source === "claim" || source === "full") expect(simPayout).not.toHaveBeenCalled();
      else expect(simPayout).toHaveBeenCalledWith(market, 1n, unit);
      expect(calls.slice(0, 2)).toEqual(["preview", "execute"]);
      const claimCalls = source === "failed" ? [] : source === "full" ? ["preview", "execute"] : ["preview"];
      expect(calls.slice(2)).toEqual(claimCalls);
      expect(log.mock.calls.flat().join(" ")).toContain(`bun scripts/baw-42.ts claim ${market}`);
    } finally {
      clock.mockRestore();
      log.mockRestore();
    }
  });
}

test("Blitz rejects missing, unsafe and misordered timing before market reads", async () => {
  const deps = fakes();
  const start = Math.floor(Date.now() / 1000) + 60;
  const round = { roundId: 3, marketAddress: market, tradingStart: start, raceStart: start + 10, tradingEnd: start + 10, raceEnd: start + 20 };
  for (const invalid of [
    { tradingStart: undefined }, { tradingStart: String(start) }, { tradingEnd: undefined },
    { raceEnd: undefined }, { tradingEnd: start }, { raceEnd: start + 9 },
    { tradingEnd: start + 0.5 }, { raceEnd: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    await expect(cmdBlitz(["1", "1", "--round", "3", "--market", market, "--yes"], {
      ...deps, upcomingRounds: async () => [{ ...round, ...invalid }],
    })).rejects.toThrow("invalid Blitz round timing");
  }
  expect(deps.readVersion).not.toHaveBeenCalled();
  expect(deps.blocked).not.toHaveBeenCalled();
});

test("a late REST response cannot start a mint after the deadline", async () => {
  let time = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => time);
  const deps = tradingDeps();
  try {
    await cmdBlitz(["1", "1", "--round", "3", "--market", market, "--yes"], {
      ...deps,
      upcomingRounds: async () => [{ roundId: 3, marketAddress: market, tradingStart: 10, raceStart: 20, tradingEnd: 20, raceEnd: 30 }],
      marketOutcomes: async () => { time = 20000; return deps.marketOutcomes(); },
    });
    expect(deps.baw).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

test("REST fetch respects timeout and caller cancellation", async () => {
  const stalledFetch = (_url: unknown, init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      const signal = init!.signal!;
      signal.addEventListener("abort", () => reject(signal.reason));
    });
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(stalledFetch, { preconnect: fetch.preconnect }));
  try {
    const controller = new AbortController();
    await expect(getJson("https://example.invalid", controller.signal, 5)).rejects.toHaveProperty("name", "TimeoutError");
    const pending = getJson("https://example.invalid", controller.signal);
    controller.abort(new Error("cancelled"));
    await expect(pending).rejects.toThrow("cancelled");
  } finally {
    fetchSpy.mockRestore();
  }
});

test("rounds rejects missing data and prints ? for missing symbols without RPC", async () => {
  const previous = process.env.BSC_RPC;
  process.env.BSC_RPC = "invalid";
  const start = Math.floor(Date.now() / 1000) + 60;
  const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ data: [{ roundId: 3, tradingStart: start, raceStart: start + 10, tradingEnd: start + 10, raceEnd: start + 30 }] }));
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await expect(cmdBlitz(["rounds"])).rejects.toThrow("42 API returned no rounds");
    await cmdBlitz(["rounds"]);
    expect(log.mock.calls[0]?.[0]).toMatch(/ \?$/);
    await expect(cmdMarket([market])).rejects.toThrow("BSC_RPC");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  } finally {
    if (previous === undefined) delete process.env.BSC_RPC;
    else process.env.BSC_RPC = previous;
    fetchSpy.mockRestore();
    log.mockRestore();
  }
});

test("sell, claim and wait use injected reads", async () => {
  const sellAllowance = mock(async () => 0n);
  const holding = mock(async () => 0n);
  const receipt = mock(async () => ({ status: "success" as const, blockNumber: 1n, gasUsed: 1n }));
  const deps = { ...tradingDeps(), sellAllowance, holding, receipt };
  await expect(cmdSell([market, "1"], deps)).rejects.toThrow("nothing to sell");
  expect(sellAllowance).toHaveBeenCalledWith(market, wallet, 1n);
  await cmdClaim([market], deps);
  expect(holding).toHaveBeenCalledTimes(2);
  expect(holding).toHaveBeenLastCalledWith(market, wallet, 1n);
  const hash = "0x" + "a".repeat(64);
  await cmdWait([hash], deps);
  expect(receipt).toHaveBeenCalledWith(hash);
});

for (const pin of [["--market", market]]) test(`single round sends one multicall, claims only the winning delta and prints net`, async () => {
  let time = 0, sends = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => time);
  const log = spyOn(console, "log").mockImplementation(() => {});
  const inputs: string[] = [];
  const deps = tradingDeps();
  try {
    await cmdBlitz(["4:2,1", "0.5", "--round", "3", ...pin, "--yes"], {
      ...deps,
      upcomingRounds: async () => [{ roundId: 3, marketAddress: market, tradingStart: 10, raceStart: 20, tradingEnd: 20, raceEnd: 30 }],
      sleep: async ms => { time += ms; },
      usdtAllowance: async () => 25n * unit / 10n,
      usdtBalance: async () => sends === 2 ? 13n * unit : 10n * unit,
      marketOutcomes: async () => ({ ...await deps.marketOutcomes(),
        outcomes: [{ tokenId: "1", name: "A" }, { tokenId: "4", name: "B" }] }),
      holding: async (_market, _wallet, token) => (5n + (sends ? token : 0n)) * unit,
      simulateClaim: async () => 3n * unit,
      claimCalldata,
      receipt: async () => ({ status: "success", blockNumber: 1n, gasUsed: 1n }),
      baw: async a => {
        if (a[1] === "execute") {
          sends++;
          return { success: true, data: { status: "BROADCASTED", txHash: "0x" + "a".repeat(64) } };
        }
        inputs.push(a[a.indexOf("--inputData") + 1]!);
        return { success: true, data: {
          requestId: "preview_123", risks: { riskDetails: [], addresses: {} }, requireConfirmation: false,
          parsedTx: { contractAddress: sends ? market : ROUTER },
          simulationResult: { simulationCode: "000000000", allowanceChanges: [], authorityChanges: [],
            balanceChanges: [{ owner: wallet, contractAddress: USDT, change: sends ? "3.0" : "-2.5" }] },
        } };
      },
    });
    expect(sends).toBe(2);
    expect(inputs).toHaveLength(2);
    expect(decodeFunctionData({ abi: routerV2Abi, data: inputs[0] as Hex }).functionName).toBe("multicall");
    expect(inputs[1]).toBe(claimCalldata(wallet, 1n, unit));
    const output = log.mock.calls.flat().join(" ");
    for (const line of ["4=B (2 USDT): lost", "1=A (0.5 USDT): won", "Round net 0.5 USDT"]) expect(output).toContain(line);
  } finally {
    clock.mockRestore();
    log.mockRestore();
  }
});

test("single round rejects unavailable picks before preview or send", async () => {
  const deps = tradingDeps();
  const start = Math.floor(Date.now() / 1000) + 60;
  for (const picks of ["1,4", "random:2"]) {
    await expect(cmdBlitz([picks, "1", "--round", "3", "--market", market, "--yes"], {
      ...deps, upcomingRounds: async () => [{ roundId: 3, marketAddress: market,
        tradingStart: start, raceStart: start + 10, tradingEnd: start + 10, raceEnd: start + 40 }],
    })).rejects.toThrow(/absent|exceeds outcomes/);
  }
  expect(deps.baw).not.toHaveBeenCalled();
});

function manualDeps(allowance = 0n, proceeds?: bigint) {
  return {
    ...tradingDeps(), simulateRoundTrip: async () => ({ cost: unit, back: unit * 98n / 100n }), mintCalldata, sellCalldata, approveSellCalldata, approveUsdtCalldata,
    marketOutcomes: async () => ({
      question: "Market", status: "live", resolvedAnswer: null,
      outcomes: ["A", "B", "C"].map((name, i) => ({ name, tokenId: String(i + 1) })),
    }),
    usdtBalance: async () => 3n * unit,
    usdtAllowance: async () => allowance,
    holding: async (_market: string, _wallet: string, id: bigint) => id === 2n ? 0n : 2n * unit,
    sellAllowance: async () => allowance,
    quoteMint: async (_market: string, id: bigint) => ({
      ...await tradingDeps().quoteMint(), otOut: id * unit,
    }),
    simulateRedeem: mock(async ({ args: [, id] }: { args: readonly unknown[] }) => ({
      result: [{ price: unit }, { price: unit / 2n }, {
        collateralToUser: proceeds ?? (id as bigint) * unit, collateralToTreasury: unit / 100n, collateralToIntegrator: unit / 250n,
      }],
    })) as unknown as NonNullable<Parameters<typeof cmdSell>[1]>["simulateRedeem"],
  };
}

async function printed(run: () => Promise<void>) {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await run();
    const output = log.mock.calls.flat().join("\n");
    const calls = [...output.matchAll(/baw contract-call preview .*?--to (0x\w+) --value 0 --inputData (0x\w+) --json/g)]
      .map(([, to, data]) => ({ to, data: data as Hex }));
    return { output, calls };
  } finally {
    log.mockRestore();
  }
}

function swaps(data: Hex) {
  const decoded = decodeFunctionData({ abi: routerV2Abi, data });
  if (decoded.functionName !== "multicall") throw new Error("expected multicall");
  return decoded.args[0].map(({ allowFailure, callData }) => {
    expect(allowFailure).toBe(false);
    const swap = decodeFunctionData({ abi: routerV2Abi, data: callData });
    if (swap.functionName !== "swap") throw new Error("expected swap");
    expect(swap.args.slice(0, 2)).toEqual([market, wallet]);
    return [swap.args[2], swap.args[3].isMint, swap.args[3].amount, swap.args[3].minOutOrMaxIn];
  });
}

test("buy approves exactly the combined stakes and floors each independent quote", async () => {
  const { calls, output } = await printed(() => cmdBuy([market, "1:2,3:0.5", "1", "2"], manualDeps(unit)));
  expect(calls.map(c => c.to)).toEqual([USDT, ROUTER]);
  const approval = decodeFunctionData({ abi: erc20Abi, data: calls[0]!.data });
  expect(approval).toEqual({ functionName: "approve", args: [ROUTER, 5n * unit / 2n] });
  expect(swaps(calls[1]!.data)).toEqual([
    [1n, true, 2n * unit, 98n * unit / 100n], [3n, true, unit / 2n, 294n * unit / 100n],
  ]);
  expect(output).toContain("TOTAL: 2.5 USDT, fees 0.028 USDT");
  expect(output).toContain("buy cannot be previewed");
  const all = await printed(() => cmdBuy([market, "all", "1"], manualDeps(3n * unit)));
  expect(all.calls.map(c => c.to)).toEqual([ROUTER]);
  expect(swaps(all.calls[0]!.data)).toHaveLength(3);
});

test("manual selection rejects random, duplicate and missing ids and invalid buy costs", async () => {
  for (const cmd of [cmdBuy, cmdSell]) {
    for (const raw of ["random", "random:2", "1,01", "1,8"]) {
      await expect(cmd([market, raw, "1"], manualDeps())).rejects.toThrow(
        raw.startsWith("random") ? "random" : raw === "1,01" ? "duplicate" : "valid: 1=A, 2=B, 3=C");
    }
  }
  await expect(cmdBuy([market, "1,3", "2"], manualDeps())).rejects.toThrow("USDT balance");
  const huge = formatUnits(maxUint256 - unit, 18);
  await expect(cmdBuy([market, `1:${huge},3`, "1"], manualDeps())).rejects.toThrow("too large");
  for (const fallback of ["", "0", "bad"]) {
    await expect(cmdBuy([market, "1:2,3:1", fallback], manualDeps())).rejects.toThrow();
  }
});

test("sell all skips empty holdings and approves each short token exactly", async () => {
  const { calls, output } = await printed(() => cmdSell([market, "all"], manualDeps()));
  expect(calls.map(c => c.to)).toEqual([market, market, ROUTER]);
  [1n, 3n].forEach((id, i) => {
    expect(decodeFunctionData({ abi: marketAbi, data: calls[i]!.data }))
      .toEqual({ functionName: "approve", args: [ROUTER, id, 2n * unit] });
  });
  expect(swaps(calls[2]!.data)).toEqual([
    [1n, false, 2n * unit, 95n * unit / 100n], [3n, false, 2n * unit, 285n * unit / 100n],
  ]);
  expect(output).toContain("TOTAL: expected 4 USDT, minimum 3.8 USDT, fees 0.028 USDT");
  expect(output).toContain("sell cannot be previewed");
});

test("sell handles overrides, default amounts, tick rounding and sufficient allowances", async () => {
  const args = [market, "1,3:all", "1.009"];
  const mixed = await printed(() => cmdSell(args, manualDeps(unit)));
  expect(mixed.calls.map(c => c.to)).toEqual([market, ROUTER]);
  expect(mixed.calls[0]!.data).toBe(approveSellCalldata(3n, 2n * unit));
  expect(swaps(mixed.calls[1]!.data).map(s => s[2])).toEqual([unit, 2n * unit]);
  const covered = await printed(() => cmdSell([market, "1:1,3:all"], manualDeps(2n * unit)));
  expect(covered.calls).toEqual(mixed.calls.slice(1));
  await expect(cmdSell([market, "2"], manualDeps())).rejects.toThrow("nothing to sell");
  await expect(cmdSell([market, "1:3,3"], manualDeps())).rejects.toThrow("> holding");
  await expect(cmdSell([market, "1:0.009"], manualDeps())).rejects.toThrow("nothing to sell");
  await expect(cmdSell([market, "all"], { ...manualDeps(), holding: async () => 1n })).rejects.toThrow("nothing to sell");
});

test("single outcomes retain plain swap commands and original quote text", async () => {
  const buy = await printed(() => cmdBuy([market, "1", "1.00"], manualDeps(unit)));
  const sell = await printed(() => cmdSell([market, "1"], manualDeps(2n * unit)));
  expect(buy.output).toContain("Buy A (tokenId 1) with 1.00 USDT");
  expect(buy.output).toContain('buy A with 1.00 USDT (min 0.95 OT). Binance labels this "sale"; that is expected');
  expect(sell.output).toContain("Sell 2 A (tokenId 1)");
  expect(sell.output).toContain('sell 2 A (min 0.95 USDT). Binance labels this "sale"');
  for (const { calls, output } of [buy, sell]) {
    expect(output).not.toContain("TOTAL");
    expect(calls.map(c => c.to)).toEqual([ROUTER]);
    expect(decodeFunctionData({ abi: routerV2Abi, data: calls[0]!.data }).functionName).toBe("swap");
  }
  // Byte-for-byte the calldata the single-outcome commands built before multi-outcome support.
  const integrator = loadIntegrator();
  const min = unit * 95n / 100n;
  expect(buy.calls[0]!.data).toBe(mintCalldata(market, wallet, 1n, unit, unit, min, 1, integrator));
  expect(sell.calls[0]!.data).toBe(sellCalldata(market, wallet, 1n, 2n * unit, min, integrator));
});

test("a sell request that rounds down to the holding is accepted, as before", async () => {
  const sell = await printed(() => cmdSell([market, "1", "2.009"], manualDeps(2n * unit)));
  expect(sell.output).toContain("Sell 2 A (tokenId 1)");
  await expect(cmdSell([market, "1", "2.01"], manualDeps(2n * unit))).rejects.toThrow("> holding");
});

test("sell all <amount> skips outcomes holding less than the amount instead of aborting", async () => {
  const deps = { ...manualDeps(10n * unit), holding: async (_m: string, _w: string, id: bigint) => id === 1n ? unit / 2n : id === 3n ? 2n * unit : 0n };
  const sell = await printed(() => cmdSell([market, "all", "1"], deps));
  expect(sell.output).toContain("Skipping A (tokenId 1): holding 0.5 OT < requested 1");
  expect(sell.output).toContain("Sell 1 C (tokenId 3)");
  expect(sell.calls.map(c => c.to)).toEqual([ROUTER]);
  await expect(cmdSell([market, "1", "1"], deps)).rejects.toThrow("> holding");
  await expect(cmdBuy([market, "1,2", "1e3"], manualDeps(unit))).rejects.toThrow("<usdt>");
});

test("manual legs refuse a zero slippage floor, and sub-tick skips are printed", async () => {
  const dust = { ...manualDeps(10n * unit), quoteMint: async () => ({ ...await tradingDeps().quoteMint(), otOut: 1n }) };
  await expect(cmdBuy([market, "1,3", "1"], dust)).rejects.toThrow("quote too small");
  const deps = { ...manualDeps(10n * unit), holding: async (_m: string, _w: string, id: bigint) => id === 1n ? 10n ** 15n : id === 3n ? 2n * unit : 0n };
  const sell = await printed(() => cmdSell([market, "all"], deps));
  expect(sell.output).toContain("Skipping A (tokenId 1): holding 0.001 OT is below the 0.01 OT tick");
  expect(sell.output).toContain("Sell 2 C (tokenId 3)");
});

test("safeText removes controls and format characters and truncates by code point", () => {
  expect(safeText(" \x1b[31mA\n\tB\u202eC\u200bD\u2066E\u2069 ")).toBe("[31mA B C D E");
  expect(safeText(123)).toBe("");
  expect(safeText("🪐".repeat(121))).toBe("🪐".repeat(119) + "…");
  expect(safeText("abc", 3)).toBe("abc");
});

test("markets validates filters and searches all terms across pages locally", async () => {
  const urls: string[] = [];
  const item = { address: market, contractVersion: 2, question: "A\nRace", status: "live", endDate: "tomorrow",
    volume: 12.345, isFlagged: true, outcomes: [{ name: "Blue" }] };
  const deps = { getJson: async (url: string) => {
    urls.push(url);
    if (url.endsWith("/categories")) return { data: [{ slug: "sport" }, { slug: "a\nb" }] };
    return { data: urls.length === 2 ? [{ contractVersion: 1 }, { ...item, outcomes: [] }] : [item, item],
      pagination: { hasMore: true } };
  } };
  const { output } = await printed(() => cmdMarkets(["--search", "race BLUE", "--category", "sport", "--limit", "1"], deps));
  // Offsets advance by the rows actually returned (2 per page here).
  expect(urls[2]).toEndWith("?status=live&order=volume&limit=100&offset=2&category=sport");
  expect(output.match(/FLAGGED by 42/g)).toHaveLength(1);
  expect(output).toContain("A Race");
  expect(output).toContain("12.35 USDT");
  expect(output).not.toContain("older contract version");
  expect(output).toEndWith("market <address>");
  await expect(cmdMarkets(["--category", "bad"], deps)).rejects.toThrow("sport, a b");
  await expect(cmdMarkets(["--limit", "51"], deps)).rejects.toThrow("--limit");
  await expect(cmdMarkets(["--status", "open"], deps)).rejects.toThrow("--status");
  urls.length = 0;
  expect((await printed(() => cmdMarkets(["--search", "absent"], deps))).output).toContain("Only the first 10 were checked");
  expect(urls).toHaveLength(5);
  urls.length = 0;
  expect((await printed(() => cmdMarkets(["--category", "sport", "--search", "absent"], deps))).output)
    .toContain("Skipped 1 markets on an older contract version");
});

const position = { marketAddress: market, market: { status: "finalised" }, isWinner: true, tokenId: "128",
  size: "128.14", curPrice: "0.01485", currentValue: "1.9035", costBasis: "1.4482", cashPnl: "0.4553",
  question: { title: "A\nTitle" }, outcome: { name: "Yes\u202e!" }, dispute: { isWindowOpen: true, deadlineAt: "next\tweek" } };

test("positions paginates, groups and totals indexer strings and supports explicit wallet", async () => {
  const bawWallet = mock(async () => wallet as typeof wallet);
  const deps = { bawWallet, getJson: async (url: string) => {
    if (url.includes("closed-positions")) return { data: [{ ...position, market: {} }], pagination: { hasMore: false } };
    expect(url).toContain(`/market-data/positions?user=${wallet}&limit=1000&offset=`);
    const first = url.endsWith("offset=0");
    return { data: [{ ...position, isWinner: first }], pagination: { hasMore: first } };
  } };
  const { output } = await printed(() => cmdPositions([wallet], deps));
  expect(bawWallet).not.toHaveBeenCalled();
  expect(output.match(/A Title/g)).toHaveLength(1);
  expect(output.match(/CLAIMABLE/g)).toHaveLength(1);
  expect(output).toContain("Yes ! (tokenId 128)");
  expect(output).toContain("dispute window open until next week");
  expect(output).toContain("value 3.81 USDT  cost 2.90 USDT  unrealised PnL 0.91 USDT");
  expect(output).toEndWith("claim all");
  await printed(() => cmdPositions([], deps));
  expect(bawWallet).toHaveBeenCalledTimes(1);
  await expect(cmdPositions(["0x123"], deps)).rejects.toThrow("wallet");
});

test("claim all verifies distinct finalised candidates independently regardless of isWinner", async () => {
  const bad = "0x3333333333333333333333333333333333333333";
  const stale = "0x4444444444444444444444444444444444444444";
  const readVersion = mock(async (a: string) => a === bad ? 1 : 2);
  const deps = { ...tradingDeps(), readVersion,
    getJson: async (url: string) => ({ data: url.includes("closed-positions")
      ? [{ marketAddress: market, market: {} }, { marketAddress: stale }] : [bad, wallet, stale].map(marketAddress =>
      ({ ...position, marketAddress, isWinner: false })), pagination: { hasMore: false } }),
    marketOutcomes: async (a: string) => ({ ...await tradingDeps().marketOutcomes(), status: a === stale ? "live" : "finalised" }),
    holding: async (a: string) => a === wallet ? 0n : unit };
  const { output, calls } = await printed(() => cmdClaim(["all"], deps));
  expect(readVersion).toHaveBeenCalledTimes(4);
  expect(output).toContain("unsupported market version");
  expect(output).toContain("nothing held");
  expect(output).toContain("not finalised");
  expect(output).toContain("3 skipped");
  expect(calls).toEqual([{ to: market, data: "0x02" }]);
  const single = await printed(() => cmdClaim([market], tradingDeps()));
  expect(single.calls).toEqual(calls);
  expect(single.output).not.toContain("skipped");
});

test("market, manual legs, claim and Blitz rounds sanitize API text", async () => {
  const deps = { ...manualDeps(2n * unit), getJson: async () => ({ data: [{ tokenId: 1, price: "a\nb" }] }),
    marketOutcomes: async () => ({ question: "Q\n?", status: "finalised", resolvedAnswer: "1",
      outcomes: [{ tokenId: "1", name: "Bad\u200bName\u202e" }] }) };
  // No code path may print the raw string alongside the cleaned one.
  const raw = /[\u0000-\u0009\u000b-\u001f\u007f\u200b\u202e]|Q\n\?|a\nb|A\nB/;
  for (const cmd of [cmdMarket, cmdBuy, cmdSell, cmdClaim]) {
    const { output } = await printed(() => cmd([market, "1", "1"], deps));
    expect(output).toContain("Bad Name");
    expect(output).not.toMatch(raw);
  }
  const { output } = await printed(() => cmdBlitz(["rounds"], { ...deps, upcomingRounds: async () =>
    [{ roundId: 1, marketAddress: market, tradingStart: 1, raceStart: 11, tradingEnd: 11, raceEnd: 31, symbols: ["A\nB\u200b"] }] }));
  expect(output).toContain("A B");
  expect(output).not.toMatch(raw);
});

test("auto wallet lookup failure checks status and emits an expired session stop", async () => {
  const baw = mock(async (_args: string[]) => ({ success: true, data: { status: "SIGNED_OUT" } }));
  const { output } = await printed(() => cmdBlitz("auto --pick 1:1 --budget 1 --max-rounds 1 --max-losses 1".split(" "),
    { ...fakes(), baw, bawWallet: async () => { throw Error("no address"); } }));
  expect(baw).toHaveBeenCalledWith(["wallet", "status"]);
  expect(JSON.parse(output)).toMatchObject({ event: "stop", reason: "session_expired" });
});

test("positions fails loudly instead of truncating when pages never end", async () => {
  let calls = 0;
  const deps = { bawWallet: async () => wallet, getJson: async () => {
    calls++;
    return { data: Array(1000).fill({}), pagination: { hasMore: true } };
  } };
  await expect(cmdPositions([wallet], deps as any)).rejects.toThrow("cannot list them all");
  expect(calls).toBe(11);
  // Short pages advance by their real length: offsets 0, 1, 2 for three one-row pages.
  const offsets: string[] = [];
  const short = { ...deps, getJson: async (url: string) => { offsets.push(url.split("offset=")[1]!);
    return { data: [{}], pagination: { hasMore: offsets.length < 3 } }; } };
  await printed(() => cmdPositions([wallet], short as any));
  expect(offsets).toEqual(["0", "1", "2", "0"]);
  // A non-boolean hasMore is malformed: fail rather than guess.
  const empty = { ...deps, getJson: async () => ({ data: [], pagination: { hasMore: true } }) };
  await expect(cmdPositions([wallet], empty as any)).rejects.toThrow("empty page");
  for (const pagination of [{ hasMore: "false" }, {}, undefined]) {
    const bad = { ...deps, getJson: async () => ({ data: [{}], pagination }) };
    await expect(cmdPositions([wallet], bad as any)).rejects.toThrow("Invalid positions pagination");
  }
});

test("claim handles a numeric tokenId 0 winner and markets skips malformed rows", async () => {
  const deps = { ...manualDeps(2n * unit), marketOutcomes: async () => ({ question: "Q", status: "finalised", resolvedAnswer: "0",
    outcomes: [{ tokenId: "0", name: "Zero" }, { tokenId: "1", name: "One" }] }) };
  const { output } = await printed(() => cmdClaim([market], deps));
  expect(output).toContain("winner: Zero (tokenId 0)");
  const rows = [null, { contractVersion: 2, address: "bad", outcomes: [] }, { contractVersion: 2, address: market, question: "Fine",
    status: "live", endDate: "x", volume: "12.5", isFlagged: false, outcomes: [{ name: "A" }] }];
  const list = await printed(() => cmdMarkets([], { getJson: async () => ({ data: rows, pagination: { hasMore: false } }) } as any));
  expect(list.output).toContain("Fine");
  expect(list.output).toContain("volume 12.50 USDT");
  expect(list.output).toContain("Skipped 1 malformed market rows");
});

test("positions shows paginated Blitz winners without open positions", async () => {
  const urls: string[] = [];
  const deps = { ...tradingDeps(), getJson: async (url: string) => {
    if (!url.includes("closed-positions")) return { data: [], pagination: { hasMore: false } };
    urls.push(url);
    const first = urls.length === 1;
    return { data: [{ ...position, market: {}, tokenId: first ? "1" : "2", size: first ? "4.934" : "0x10" }],
      pagination: { hasMore: first } };
  } };
  const { output } = await printed(() => cmdPositions([], deps));
  expect(urls.map(url => url.split("/market-data/")[1])).toEqual([0, 1].map(offset =>
    `closed-positions?user=${wallet}&claimed=false&limit=500&offset=${offset}`));
  expect(output).not.toContain("No open positions.");
  expect(output).toContain("Claimable (finalised winners not yet claimed):");
  expect(output).toContain(`${market}  A Title  Yes ! (tokenId 1)  4.93 OT  CLAIMABLE`);
  expect(output).toContain("(tokenId 2)  ? OT  CLAIMABLE");
  expect(output).toContain("re-check balances on-chain");
  expect(output).toEndWith("claim all");
});

test("claim all requires both snapshots before checking markets", async () => {
  for (const failed of ["/positions?", "/closed-positions?"]) {
    const readVersion = mock(async () => 2n);
    const deps = { ...tradingDeps(), readVersion, getJson: async (url: string) => {
      if (url.includes(failed)) throw new Error("snapshot failed");
      return { data: [position], pagination: { hasMore: false } };
    } };
    await expect(cmdClaim(["all"], deps)).rejects.toThrow("snapshot failed");
    expect(readVersion).not.toHaveBeenCalled();
  }
});

test("closed positions allow offset 100000 and fail before exceeding it", async () => {
  let last = "";
  const deps = { ...tradingDeps(), getJson: async (url: string) => {
    if (!url.includes("closed-positions")) return { data: [], pagination: { hasMore: false } };
    last = url;
    return { data: Array(500).fill(position), pagination: { hasMore: true } };
  } };
  await expect(cmdClaim(["all"], deps)).rejects.toThrow("cannot list them all");
  expect(last).toEndWith("&offset=100000");
});

test("Blitz refuses a recycled round ID before verifying or trading the replacement market", async () => {
  const deps = fakes();
  await expect(cmdBlitz(["1", "1", "--yes", "--round", "3", "--market", wallet], deps))
    .rejects.toThrow(`Blitz round 3 is market ${market}, not the given ${wallet}; nothing was sent. Quote again`);
  expect(deps.readVersion).not.toHaveBeenCalled();
  expect(deps.blocked).not.toHaveBeenCalled();
});

test("Blitz validates the optional market pin before fetching rounds", async () => {
  const deps = fakes();
  for (const flags of [
    ["--market", market],
    ["--round", "3", "--market", market, "--market", market],
    ["--round", "3", "--market", "0x123"],
    ["--round", "3", "--market"],
  ]) {
    await expect(cmdBlitz(["1", "1", "--quote", ...flags], deps)).rejects.toThrow("market");
  }
  expect(deps.upcomingRounds).not.toHaveBeenCalled();
});

test("Blitz compares market pins after checksumming both addresses", async () => {
  const deps = fakes();
  const rounds = await deps.upcomingRounds();
  const round = { ...rounds[2]!, marketAddress: USDT };
  await expect(cmdBlitz(["1", "1", "--round", "3", "--market", USDT.toLowerCase(), "--yes"],
    { ...deps, upcomingRounds: async () => [round] })).rejects.toThrow("unsupported market version");
  expect(deps.readVersion).toHaveBeenCalledWith(USDT);
});

test("Blitz rounds shows UTC phases, omits Live on the old clock and skips invalid timing", async () => {
  const round = { marketAddress: market, roundId: 1, tradingStart: 0, raceStart: 7, tradingEnd: 12, raceEnd: 42 };
  const { output } = await printed(() => cmdBlitz(["rounds"], {
    ...tradingDeps(), priceSchedule: async (_, token, r) => {
      if (r.raceEnd === 30) throw Error("unsupported");
      return probes(r, token === 1n ? 5 : 8);
    }, upcomingRounds: async () => [
      round, { ...round, roundId: 2, raceStart: 10, tradingEnd: 10, raceEnd: 30 },
      { ...round, roundId: 3, raceStart: undefined },
    ],
  }));
  const lines = output.split("\n");
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain("base 00:00:00-00:00:05 (first outcome; --quote checks your picks)  race starts 00:00:07  live -00:00:12  race ends 00:00:42 UTC");
  expect(lines[1]).toContain("clock unavailable  race starts 00:00:10  race ends 00:00:30 UTC");
});

test("Blitz only prints the seeding note for complete coverage", async () => {
  const deps = tradingDeps();
  const outcomes = ["1", "2", "3"].map(tokenId => ({ tokenId, name: tokenId }));
  for (const picks of ["1", "1,2", "1,2,3", "all"]) {
    const { output } = await printed(() => cmdBlitz([picks, "0.1", "--quote"], {
      ...deps, marketOutcomes: async () => ({ ...await deps.marketOutcomes(), outcomes }),
    }));
    const notes = output.split("\n").filter(line => line.startsWith("Picks cover"));
    expect(notes).toEqual(picks === "all" || picks === "1,2,3" ? [
      "Picks cover all 3 outcomes: this seeds the round (one of them must win, but fees and later buyers decide whether the payout beats the cost).",
    ] : []);
  }
});

test("Blitz refuses an empty interval or unavailable clock before preview", async () => {
  const deps = tradingDeps();
  await expect(cmdBlitz(["1", "1", "--quote"], {
    ...deps, priceSchedule: async (_, __, r) => probes(r, 1),
  })).rejects.toThrow("no base-price window");
  await expect(cmdBlitz(["1", "1", "--round", "3", "--market", market, "--yes"], {
    ...deps, priceSchedule: async () => { throw Error("unsupported"); },
  })).rejects.toThrow("could not read Blitz round 3's price clock from BSC_RPC (it must support eth_call block overrides); nothing was sent");
  expect(deps.baw).not.toHaveBeenCalled();
});

for (const mode of ["--yes", "--dry-run"]) {
  test(`Blitz ${mode} stops at +4s on the new clock when preview takes 5s`, async () => {
    let time = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => time);
    const calls: string[] = [];
    try {
      const { output } = await printed(() => cmdBlitz(["1,2", "0.5", "--round", "3", "--market", market, mode], {
        ...tradingDeps(),
        marketOutcomes: async () => ({ ...await tradingDeps().marketOutcomes(),
          outcomes: [{ tokenId: "1", name: "A" }, { tokenId: "2", name: "B" }] }),
        priceSchedule: async (_, token, r) => probes(r, token === 2n ? 5 : 10),
        upcomingRounds: async () => [{ roundId: 3, marketAddress: market, tradingStart: 10, raceStart: 17, tradingEnd: 22, raceEnd: 52 }],
        sleep: async ms => { time += ms; },
        baw: async args => {
          calls.push(`${args[1]} at ${time}`);
          time += 5000;
          return { success: true, data: {
            requestId: "preview_123", risks: { riskDetails: [], addresses: {} }, requireConfirmation: false,
            parsedTx: { contractAddress: ROUTER },
            simulationResult: { simulationCode: "000000000", allowanceChanges: [], authorityChanges: [],
              balanceChanges: [{ owner: wallet, contractAddress: USDT, change: -1 }] },
          } };
        },
      }));
      expect(output).toContain("lasts 5s");
      expect(output).toContain("0.152 from +10s");
      expect(output).toContain("0.152 from +5s");
      expect(calls).toEqual(["preview at 10000"]);
      expect(output).toContain("no clean preview before the cutoff");
      if (mode === "--yes") expect(output).toContain("Missed the window");
    } finally {
      clock.mockRestore();
    }
  });
}

test("rounds probes Lens with a block override at each trading second and the last race second", async () => {
  const start = Math.floor(Date.now() / 1000) + 60;
  const requests: any[] = [];
  const mockRpc = async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes("token-races")) return Response.json({ data: [{
      marketAddress: market, roundId: 1, tradingStart: start, raceStart: start + 6,
      tradingEnd: start + 6, raceEnd: start + 20,
    }] });
    if (String(input).includes("/markets/")) return Response.json({ outcomes: [{ tokenId: "7" }, { tokenId: "8" }] });
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    const price = Number(body.params[3].time) < start + 4 ? unit : 2n * unit;
    const state = { tokenId: 7n, price, supply: 0n, totalMarketCap: 0n, payoutPerOt: 0n };
    const result = encodeFunctionResult({ abi: lensV2Abi, functionName: "simulateMint", result: [
      state, state, { collateralFromUser: unit, collateralToTreasury: 0n, collateralToIntegrator: 0n, otToUser: unit },
    ] });
    return Response.json({ jsonrpc: "2.0", id: body.id, result });
  };
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(mockRpc, { preconnect: fetch.preconnect }));
  try {
    const { output } = await printed(() => cmdBlitz(["rounds"]));
    expect(requests.map(r => Number(r.params[3].time) - start)).toEqual([-1, 0, 1, 2, 3, 4, 5, 19]);
    for (const { method, params } of requests) {
      expect(method).toBe("eth_call");
      expect(params.slice(1, 3)).toEqual(["latest", {}]);
      expect(decodeFunctionData({ abi: lensV2Abi, data: params[0].data })).toEqual({
        functionName: "simulateMint", args: [market, 7n, unit, true, "0x", "0x", 0n],
      });
    }
    expect(output).toContain("base ");
  } finally {
    fetchSpy.mockRestore();
  }
});

const mintExpectation = { wallet, to: ROUTER, maxUsdtOut: unit } as const;
function cleanMint(requestId: string) {
  return { success: true, data: {
    requestId, risks: { riskDetails: [], addresses: {} }, requireConfirmation: false,
    parsedTx: { contractAddress: ROUTER },
    simulationResult: { simulationCode: "000000000", allowanceChanges: [], authorityChanges: [],
      balanceChanges: [{ owner: wallet, contractAddress: USDT, change: -1 }] },
  } };
}

test("previewOnce returns a clean in-window preview and reports anything else once", async () => {
  let time = 0;
  const missed: [string, number][] = [];
  const opts = { deadline: 1000, now: () => time, missed: (reason: string, count: number) => missed.push([reason, count]) };
  const run = async () => { time += 300; return cleanMint("request_hit"); };
  expect(await previewOnce("0x01", mintExpectation, run, opts)).toMatchObject({ previewMs: 300, previews: 1 });
  time = 800;
  expect(await previewOnce("0x01", mintExpectation, run, opts)).toBeNull();
  time = 1000;
  expect(await previewOnce("0x01", mintExpectation, run, opts)).toBeNull();
  time = 0;
  expect(await previewOnce("0x01", mintExpectation, async () => { throw new Error("boom"); }, opts)).toBeNull();
  expect(missed).toEqual([["window closed", 1], ["window closed", 0], ["Error: boom", 1]]);
});

test("reused previews still require cleanPreview and a final in-window veto check", async () => {
  let time = 999;
  const hit = { preview: cleanMint("early_hit"), arrived: time, previewMs: 10, previews: 1 };
  const run = mock(async () => { throw new Error("unexpected call"); });
  const hooks = { beforeExecute: mock(() => time < 1000) };
  hit.preview.data.requireConfirmation = true;
  expect(await previewExecute("0x", mintExpectation, "mint", run, hooks, undefined, hit)).toEqual({ sent: false });
  expect(hooks.beforeExecute).not.toHaveBeenCalled();
  hit.preview.data.requireConfirmation = false;
  time++;
  expect(await previewExecute("0x", mintExpectation, "mint", run, hooks, undefined, hit)).toEqual({ sent: false });
  expect(hooks.beforeExecute).toHaveBeenCalledTimes(1);
  expect(run).not.toHaveBeenCalled();
});

for (const mode of ["--yes", "--dry-run"]) test(`Blitz ${mode} previews at open and reports timing`, async () => {
  let time = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => time);
  const calls: string[] = [];
  const inputs: string[] = [];
  try {
    const { output } = await printed(() => cmdBlitz(["1", "1", "--round", "3", "--market", market, mode], {
      ...tradingDeps(),
      upcomingRounds: async () => [{ roundId: 3, marketAddress: market, tradingStart: 10, raceStart: 20, tradingEnd: 20, raceEnd: 30 }],
      sleep: async ms => { time += ms; },
      baw: async args => {
        calls.push(`${args[1]}@${time}`);
        time += 100;
        if (args[1] === "preview") {
          inputs.push(args.at(-1)!);
          return cleanMint("request_" + calls.length);
        }
        if (calls.length === 2) return { success: false, error: { code: 351805 } };
        return { success: true, data: { status: "BROADCASTED", txHash: "0x" + "a".repeat(64) } };
      },
      receipt: async () => { time += 5000; return { status: "reverted", blockNumber: 1n, gasUsed: 1n }; },
    }));
    expect(output).toContain("timing: first clean preview at +0.1s");
    if (mode === "--dry-run") expect(calls).toEqual(["preview@10000"]);
    else {
      // After an execute rejected before broadcast, the identical clean mint is previewed again.
      expect(new Set(inputs).size).toBe(1);
      expect(calls).toEqual(["preview@10000", "execute@10100", "preview@10450", "execute@10550"]);
      expect(output).toContain("execute took 0.1s, broadcast at +0.7s");
    }
  } finally { clock.mockRestore(); }
});

test("Blitz --yes executes as soon as the clean preview arrives", async () => {
  let time = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => time);
  const calls: string[] = [];
  try {
    await printed(() => cmdBlitz(["1", "1", "--round", "3", "--market", market, "--yes"], {
      ...tradingDeps(),
      upcomingRounds: async () => [{ roundId: 3, marketAddress: market, tradingStart: 10, raceStart: 20, tradingEnd: 20, raceEnd: 30 }],
      sleep: async ms => { time += ms; },
      baw: async args => {
        calls.push(`${args[1]}@${time}`);
        if (args[1] === "preview") {
          time += 1300;
          return cleanMint("early_hit");
        }
        return { success: true, data: { status: "BROADCASTED", txHash: "0x" + "a".repeat(64) } };
      },
      receipt: async () => ({ status: "reverted", blockNumber: 1n, gasUsed: 1n }),
    }));
    expect(calls).toEqual(["preview@10000", "execute@11300"]);
  } finally { clock.mockRestore(); }
});

test("a timed-out preview child is killed and the attempt ends", async () => {
  const child = Bun.spawn(["sleep", "30"], { stdout: "pipe", stderr: "pipe" });
  const spawn = spyOn(Bun, "spawn").mockReturnValue(child as any);
  let reason = "";
  try {
    const hit = await previewOnce("0x01", mintExpectation, async (args, timeout) => {
      expect(timeout).toBe(5000);
      return guardedBaw(() => REQUIRED_BAW_VERSION).call(args, 20);
    }, { deadline: Date.now() + 1500, now: Date.now, missed: r => { reason = r; } });
    expect(hit).toBeNull();
    expect(reason).toContain("timed out");
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
  } finally {
    spawn.mockRestore();
    if (child.exitCode === null && !child.signalCode) child.kill();
  }
});

const tradeHash = "0x" + "a".repeat(64);
const usdtChange = (change: string) => ({ owner: wallet, contractAddress: USDT, change });
const sold = (tokenId: string | undefined, change = "-1.0") => ({ owner: wallet, contractAddress: market, tokenId, change });

function tradeFixture(balanceChanges: unknown[], allowance = unit) {
  const steps: string[] = [];
  const preview = cleanMint("preview_123");
  const simulationResult = { ...preview.data.simulationResult, balanceChanges, allowanceChanges: [] as unknown[] };
  const deps = {
    ...manualDeps(allowance),
    baw: async (args: string[]): Promise<any> => {
      if (args[1] === "preview") {
        steps.push("preview");
        return { success: true, data: { ...preview.data, simulationResult } };
      }
      steps.push(args.join(" "));
      return { success: true, data: { status: "BROADCASTED", txHash: tradeHash } };
    },
    receipt: async (hash: Hex) => {
      steps.push("receipt " + hash);
      return { status: "success" as const, blockNumber: 1n, gasUsed: 1n };
    },
  };
  return { steps, deps, simulationResult };
}

const fastFlags = ["--fast", "--yes"];
for (const cmd of [cmdBuy, cmdSell]) {
  const buy = cmd === cmdBuy;
  const label = buy ? "buy" : "sell";
  const args = [market, buy ? "1" : "1,3", "1"];
  test(label + " sends once at the exact quote boundary and waits for mining", async () => {
    const { deps, steps } = tradeFixture(buy ? [usdtChange("-1.014")] : [sold("1"), sold("3"), usdtChange("3.8")]);
    const { output } = await printed(() => cmd([...args, ...fastFlags], deps));
    expect(steps).toEqual(["preview", "contract-call execute --requestId preview_123", "receipt " + tradeHash]);
    expect(output).toContain(label + ": success https://bscscan.com/tx/" + tradeHash);
  });

  test(label + " prints only approvals when short, and needs both flags to send", async () => {
    const { deps, steps } = tradeFixture([], 0n);
    const plain = await printed(() => cmd(args, deps));
    expect(await printed(() => cmd([...args, "--fast"], deps))).toEqual(plain);
    await expect(cmd([...args, "--yes"], deps)).rejects.toThrow("--yes requires");
    const approvals = await printed(async () => {
      await expect(cmd([...args, ...fastFlags], deps)).rejects.toThrow("Run approve first, then re-run with --fast --yes.");
    });
    expect(approvals.calls).toEqual(plain.calls.slice(0, -1));
    expect(approvals.calls.length).toBe(buy ? 1 : 2);
    expect(steps).toEqual([]);
  });
}

const spent = (tokenAddress: string, extra: Record<string, unknown> = {}) =>
  ({ tokenAddress: tokenAddress.toLowerCase(), owner: wallet.toLowerCase(), spender: ROUTER.toLowerCase(), preAmount: 2000000000000000000, postAmount: 985000000000000000, ...extra });

test("fast trades accept the trade spending its own Router allowance, and nothing else", async () => {
  const ok: [typeof cmdBuy, unknown[], unknown][] = [
    [cmdBuy, [usdtChange("-1.014")], spent(USDT)],
    [cmdSell, [usdtChange("1.0"), sold("1")], spent(market, { tokenId: 1 })],
    [cmdSell, [usdtChange("1.0"), sold("1")], spent(market)],
  ];
  for (const [cmd, changes, allowance] of ok) {
    const { deps, steps, simulationResult } = tradeFixture([...changes]);
    simulationResult.allowanceChanges.push(allowance);
    await printed(() => cmd([market, "1", "1", ...fastFlags], deps));
    expect(steps).toContain("contract-call execute --requestId preview_123");
  }
  const bad: [typeof cmdBuy, unknown[], unknown][] = [
    [cmdBuy, [usdtChange("-1.014")], spent(USDT, { spender: wallet.toLowerCase() })],
    [cmdBuy, [usdtChange("-1.014")], spent(USDT, { owner: ROUTER.toLowerCase() })],
    [cmdBuy, [usdtChange("-1.014")], spent(market)],
    [cmdBuy, [usdtChange("-1.014")], spent(USDT, { preAmount: 1, postAmount: 2 })],
    [cmdBuy, [usdtChange("-1.014")], { preAmount: "2", postAmount: "1" }],
    [cmdSell, [usdtChange("1.0"), sold("1")], spent(USDT)],
    [cmdSell, [usdtChange("1.0"), sold("1")], spent(market, { tokenId: 2 })],
  ];
  for (const [cmd, changes, allowance] of bad) {
    const { deps, steps, simulationResult } = tradeFixture([...changes]);
    simulationResult.allowanceChanges.push(allowance);
    await expect(printed(() => cmd([market, "1", "1", ...fastFlags], deps))).rejects.toThrow("not sent");
    expect(steps).toEqual(["preview"]);
  }
});

test("ordinary trades reject overpayment, allowance changes, short payouts and unexpected or split debits", async () => {
  for (const [cmd, changes, allowance] of [
    [cmdBuy, [usdtChange("-1.014000000000000001")], false],
    [cmdBuy, [usdtChange("-1")], true],
    [cmdSell, [usdtChange("0.949999999999999999"), sold("1")], false],
    [cmdSell, [usdtChange("1.0"), sold("2")], false],
    [cmdSell, [usdtChange("1.0"), sold(undefined)], false],
    [cmdSell, [usdtChange("1.0"), sold("1", "-0.6"), sold("1", "-0.5")], false],
    [cmdSell, [usdtChange("1.0"), { ...sold("1"), contractAddress: wallet }], false],
  ] as const) {
    const { deps, steps, simulationResult } = tradeFixture([...changes]);
    if (allowance) simulationResult.allowanceChanges.push({ preAmount: "2", postAmount: "1" });
    await expect(printed(() => cmd([market, "1", "1", ...fastFlags], deps))).rejects.toThrow("not sent");
    expect(steps).toEqual(["preview"]);
  }
});

test("--yes alone never sends; approve and claim always print", async () => {
  const { deps, steps } = tradeFixture([usdtChange("-1")]);
  const manual = { ...deps, marketOutcomes: tradingDeps().marketOutcomes };
  for (const [cmd, arg] of [[cmdApprove, "1"], [cmdClaim, market]] as const) {
    for (const flag of fastFlags) await expect(cmd([arg, flag], manual)).rejects.toThrow("auto-send applies to Blitz mints");
    expect((await printed(() => cmd([arg], manual))).calls).toHaveLength(1);
  }
  expect(steps).toEqual([]);
  await expect(cmdBuy([market, "1", "1", "--yes"], deps)).rejects.toThrow("--yes requires --fast");
  expect(steps).toEqual([]);
  await printed(() => cmdBuy([market, "1", "1", "--fast", "--yes"], deps));
  expect(steps.at(-1)).toBe("receipt " + tradeHash);
});

test("exact preview preserves raw change digits and leaves exponent forms numeric", () => {
  const result = parseExactPreview(`{"changes":[
    {"change":9007199254740993},{"change":-1000000000000000001},
    {"change":-0.000000000000000001},{"change":-1.000000000000000001},
    {"change":-1e-18},{"change":2.5E+3}],"count":6}`);
  expect(result).toEqual({
    changes: ["9007199254740993", "-1000000000000000001", "-0.000000000000000001",
      "-1.000000000000000001", -1e-18, 2500].map(change => ({ change })),
    count: 6,
  });
});

test("exact preview fails closed without reviver source digits", () => {
  const parse = JSON.parse;
  try {
    JSON.parse = (text, revive) => parse(text, revive && function (this: unknown, key, value) {
      return revive.call(this, key, value);
    });
    expect(() => parseExactPreview('{"change":-1.000000000000000001}')).toThrow("exact JSON number parsing unavailable");
  } finally {
    JSON.parse = parse;
  }
});

test("exact preview parsing keeps big integers and falls back for exponent form", async () => {
  const { parseExactPreview } = await import("./baw-42.ts");
  const out = parseExactPreview('{"data":{"a":{"change":123456789012345678901},"b":{"change":1e21},"c":{"change":-1.5},"d":{"other":12345678901234567890}}}');
  expect(out.data.a.change).toBe("123456789012345678901");
  expect(out.data.b.change).toBe(1e21);
  expect(out.data.c.change).toBe("-1.5");
  expect(typeof out.data.d.other).toBe("number");
});

test("buy --fast --yes treats a failed execute as unconfirmed without retrying", async () => {
  const { deps, steps } = tradeFixture([usdtChange("-1.014")]);
  const { baw } = deps;
  deps.baw = async (args: string[]) => {
    if (args[1] !== "execute") return baw(args);
    steps.push(args.join(" "));
    throw new Error("invalid execute output");
  };
  const { output } = await printed(async () => {
    await expect(cmdBuy([market, "1", "1", ...fastFlags], deps)).rejects.toThrow("buy: unconfirmed");
  });
  expect(output).toContain("invalid execute output");
  expect(steps).toEqual(["preview", "contract-call execute --requestId preview_123"]);
});

for (const unreadable of [false, true]) {
  test("Blitz previews " + (unreadable ? "after the fallback when the block time is unreadable" : "on the open block") +
    " and executes once", async () => {
    let time = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => time);
    const calls: string[] = [];
    try {
      const { output } = await printed(() => cmdBlitz(["1", "1", "--round", "3", "--market", market, "--yes"], {
        ...tradingDeps(),
        upcomingRounds: async () => [{ roundId: 3, marketAddress: market, tradingStart: 10, raceStart: 20, tradingEnd: 20, raceEnd: 30 }],
        blockTime: async () => { if (unreadable) throw new Error("rpc down"); return Math.floor(time / 1000); },
        sleep: async ms => { time += ms; },
        baw: async args => {
          calls.push(args[1] + "@" + time);
          if (args[1] === "preview") return cleanMint("open_hit");
          return { success: true, data: { status: "BROADCASTED", txHash: tradeHash } };
        },
        receipt: async () => ({ status: "reverted", blockNumber: 1n, gasUsed: 1n }),
      }));
      const at = unreadable ? 11500 : 10000;
      expect(calls).toEqual([`preview@${at}`, `execute@${at}`]);
      expect(output).toContain(unreadable ? "no block after the open seen yet; previewing anyway at +1.5s" : "open block seen at +0.0s");
    } finally { clock.mockRestore(); }
  });
}

test("Blitz waits for a block after the open even when the wall clock has passed it", async () => {
  let time = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => time);
  const calls: string[] = [];
  try {
    await printed(() => cmdBlitz(["1", "1", "--round", "3", "--market", market, "--yes"], {
      ...tradingDeps(),
      upcomingRounds: async () => [{ roundId: 3, marketAddress: market, tradingStart: 10, raceStart: 20, tradingEnd: 20, raceEnd: 30 }],
      blockTime: async () => (time < 10700 ? 9 : 10),
      sleep: async ms => { time += ms; },
      baw: async args => {
        calls.push(`${args[1]}@${time}`);
        if (args[1] === "preview") return time < 10700 ? { success: false, error: { code: 351805 } } : cleanMint("open_hit");
        return { success: true, data: { status: "BROADCASTED", txHash: "0x" + "a".repeat(64) } };
      },
      receipt: async () => ({ status: "reverted", blockNumber: 1n, gasUsed: 1n }),
    }));
    expect(calls).toEqual(["preview@10700", "execute@10700"]);
  } finally { clock.mockRestore(); }
});

for (const mode of ["--yes", "--dry-run"]) test(`Blitz ${mode} previews the exact mint once and skips the round if it fails`, async () => {
  let time = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => time);
  const inputs: string[] = [];
  const executions: string[] = [];
  try {
    const { output } = await printed(() => cmdBlitz(["1", "1", "--round", "3", "--market", market, mode], {
      ...tradingDeps(),
      upcomingRounds: async () => [{ roundId: 3, marketAddress: market, tradingStart: 10, raceStart: 20, tradingEnd: 20, raceEnd: 30 }],
      sleep: async ms => { time += ms; },
      baw: async args => {
        if (args[1] === "preview") {
          inputs.push(args.at(-1)!);
          // Binance's node is a moment behind the block the skill saw at the open.
          return time < 10200 ? { success: false, error: { code: 351805 } } : cleanMint("after_open");
        }
        executions.push(args[3]!);
        return { success: true, data: { status: "BROADCASTED", txHash: "0x" + "a".repeat(64) } };
      },
      receipt: async () => ({ status: "reverted", blockNumber: 1n, gasUsed: 1n }),
    }));
    expect(inputs).toHaveLength(1);
    expect(executions).toEqual([]);
    expect(output).toContain("no clean preview before the cutoff (1 preview");
    if (mode === "--yes") expect(output).toContain("Missed the window");
  } finally { clock.mockRestore(); }
});

test("exit cost uses integer basis points even at the threshold", () => {
  expect(exitCostBps(0n, 0n)).toBeNull();
  expect(exitCostBps(unit, 0n)).toBe(10000);
  expect(exitCostBps(unit, unit)).toBe(0);
  expect(exitCostBps(unit, unit * 9n / 10n + 1n)).toBe(1000); // rounds up: never slips under the gate
  expect(exitCostBps(unit, unit * 9n / 10n)).toBe(1000);
  expect(exitCostBps(unit, unit * 9002n / 10000n)).toBe(998);
  expect(exitCostBps(unit, unit + 1n)).toBe(0); // never negative
});

for (const picks of ["1", "1,3"]) {
  test("round trip uses exact approvals and the printed buy for " + picks, async () => {
    const simulateRoundTrip = mock(async (_req: ReturnType<typeof roundTripRequest>) => ({ cost: unit, back: unit / 2n }));
    const { calls, output } = await printed(() => cmdBuy([market, picks, "1"], { ...manualDeps(), simulateRoundTrip }));
    expect(output).toContain("sell straight back: 0.5 USDT (50.00% exit cost; includes both fees and the redeem tax)");
    expect(output).toContain("WARNING: selling this position before the market resolves would currently lose 50.00%");
    const request = simulateRoundTrip.mock.calls[0]![0];
    const ids = picks.split(",").map(BigInt);
    const sim = request.params[0].blockStateCalls[0]!.calls;
    const trade = sim.at(-1)!;
    expect(request).toEqual({ method: "eth_simulateV1", params: [{ validation: false, blockStateCalls: [{ calls: [
      { from: wallet, to: USDT, data: approveUsdtCalldata(BigInt(ids.length) * (unit + unit / 100n + unit / 250n)) },
      ...ids.map(id => ({ from: wallet, to: market, data: approveSellCalldata(id, id * unit) } as const)),
      { from: wallet, to: ROUTER, data: trade.data },
    ] }] }, "latest"] });
    const buy = calls.at(-1)!.data;
    const real = decodeFunctionData({ abi: routerV2Abi, data: buy });
    const mints = real.functionName === "multicall" ? real.args[0] : [{ allowFailure: false, callData: buy }];
    const decoded = decodeFunctionData({ abi: routerV2Abi, data: trade.data });
    expect(decoded.functionName).toBe("multicall");
    expect(decoded.args[0]).toEqual([...mints, ...ids.map(id => ({
      allowFailure: false, callData: sellCalldata(market, wallet, id, id * unit, 1n, loadIntegrator()),
    }))]);
    expect(swaps(trade.data)).toHaveLength(ids.length * 2);
  });
}

test("only successful multicall USDT transfers involving the wallet count", () => {
  const transfer = (from: Hex, to: Hex, amount: bigint) => ({
    address: USDT, topics: [toEventSelector("Transfer(address,address,uint256)"), pad(from), pad(to)],
    data: toHex(amount, { size: 32 }),
  });
  const logs = [transfer(wallet, market, 8n), transfer(wallet, ROUTER, 2n), transfer(market, wallet, 4n),
    transfer(ROUTER, wallet, 3n), transfer(market, ROUTER, 1n), { ...transfer(wallet, market, 8n), address: market }];
  const ok = { status: "0x1", logs };
  expect(parseRoundTrip([{ calls: [ok, ok] }], wallet)).toEqual({ cost: 10n, back: 7n });
  expect(parseRoundTrip([{ calls: [{ ...ok, status: "0x0" }] }], wallet)).toBeNull();
  expect(parseRoundTrip([{ calls: [ok, { status: "0x1" }] }], wallet)).toBeNull();
  expect(parseRoundTrip(null, wallet)).toBeNull();
});

for (const mode of ["buy", "unknown", "sell"]) {
  test(mode + " exit cost blocks fast send until explicitly accepted", async () => {
    const sell = mode === "sell";
    const { deps, steps } = tradeFixture(sell ? [sold("1"), usdtChange("0.9")] : [usdtChange("-1")]);
    deps.simulateRoundTrip = async () => {
      if (mode === "unknown") throw new Error("method not found");
      return { cost: unit, back: unit * 9n / 10n };
    };
    deps.simulateRedeem = manualDeps(unit, unit * 9n / 10n).simulateRedeem;
    const cmd = sell ? cmdSell : cmdBuy;
    const args = [market, "1", "1", ...fastFlags];
    const { output } = await printed(async () => {
      await expect(cmd(args, deps)).rejects.toThrow(/exit cost is (10.00%|unknown).*--accept-exit-cost/);
    });
    if (sell) {
      expect(output).toContain("exit cost:       10.00% of the position's market value (fees, redeem tax and price impact)");
      expect(output).toContain("WARNING: this sell loses 10.00% to fees and the redeem tax.");
    }
    if (mode === "unknown") expect(output).toContain("sell straight back: unknown (the RPC could not simulate it)");
    expect(steps).toEqual([]);
    await printed(() => cmd([...args, "--accept-exit-cost"], deps));
    expect(steps).toContain("contract-call execute --requestId preview_123");
  });
}

test("exit override is limited to buy and sell", () => {
  for (const cmd of ["approve", "claim", "wallet", "blitz"]) {
    const result = Bun.spawnSync([process.execPath, "scripts/baw-42.ts", cmd, "--accept-exit-cost"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("--accept-exit-cost applies only to buy and sell");
  }
});

test("a winner that is not one of the market's outcomes (a tie) stops claim instead of reading as nothing to claim", async () => {
  for (const resolvedAnswer of ["3", "1,2", "9"]) {
    const deps = { ...manualDeps(), marketOutcomes: async () => ({ question: "Q", status: "finalised", resolvedAnswer,
      outcomes: [{ tokenId: "1", name: "BTC" }, { tokenId: "2", name: "ETH" }, { tokenId: "4", name: "SOL" }] }) };
    const { output } = await printed(async () => {
      await expect(cmdClaim([market], deps)).rejects.toThrow("not one of its outcomes (several winning outcomes, a tie");
    });
    expect(output).not.toContain("Nothing to claim");
  }
});

test("blitz --quote warns about a short allowance or balance and still quotes; --dry-run still refuses", async () => {
  const deps = {
    ...tradingDeps(), usdtAllowance: async () => 0n, usdtBalance: async () => 0n, baw: mock(), sleep: mock(),
    upcomingRounds: async () => {
      const tradingStart = Math.floor(Date.now() / 1000) + 120;
      return [{ roundId: 3, marketAddress: market, tradingStart, raceStart: tradingStart + 10, tradingEnd: tradingStart + 10, raceEnd: tradingStart + 60 }];
    },
  };
  const { output } = await printed(() => cmdBlitz(["1", "1", "--round", "3", "--quote"], deps));
  expect(output).toContain(`--round 3 --market ${market} --yes`);
  expect(output).toContain("WARNING: Router allowance 0 < 1 USDT. Approve ahead of time: bun scripts/baw-42.ts approve 1. --yes will refuse");
  expect(output).toContain("WARNING: USDT balance below round cost 1. --yes will refuse");
  expect(deps.baw).not.toHaveBeenCalled();
  await expect(cmdBlitz(["1", "1", "--round", "3", "--dry-run"], deps)).rejects.toThrow("Router allowance 0 < 1 USDT");
});

test("waitForOpenBlock watches from 0.5s before the open and gives up at the deadline", async () => {
  let time = 0;
  const reads: number[] = [];
  const sleep = async (ms: number) => { time += ms; };
  const seen = await waitForOpenBlock(10, 14_000, async () => { reads.push(time); return time >= 10_300 ? 10 : 9; }, () => time, sleep);
  expect(seen).toEqual({ at: 10_300, seen: true });
  expect(reads[0]).toBe(9_500);
  time = 0;
  // A chain stuck before the open: the fallback previews at +1.5s only if that is before the deadline.
  expect(await waitForOpenBlock(10, 11_000, async () => 9, () => time, sleep)).toBeNull();
  time = 0;
  expect(await waitForOpenBlock(10, 14_000, async () => 9, () => time, sleep)).toEqual({ at: 11_500, seen: false });
  time = 0;
  expect(await waitForOpenBlock(10, 14_000, async () => 10, () => time, sleep, () => true)).toBeNull();
});

const unitCaps = { autoSend: true, perTrade: unit, dailySpend: 10n * unit, dailyLoss: 10n * unit, updatedAt: "" };

test("Blitz --yes refuses without the user's auto-send limits; --quote only warns", async () => {
  for (const [limits, message] of [
    [null, "no limits set"],
    [{ ...unitCaps, autoSend: false }, "turned off"],
    [{ ...unitCaps, perTrade: unit / 2n }, "per-trade limit of 0.5 USDT"],
  ] as const) {
    const baw = mock(async () => { throw new Error("unexpected baw"); });
    const deps = { ...tradingDeps(), baw, limits: memoryLimits(limits).deps };
    await expect(cmdBlitz(["1", "1", "--round", "3", "--market", market, "--yes"], deps)).rejects.toThrow(message);
    const { output } = await printed(() => cmdBlitz(["1", "1", "--round", "3", "--market", market, "--quote"], deps));
    expect(output).toContain("WARNING: ");
    expect(output).toContain(message);
    expect(baw).not.toHaveBeenCalled();
  }
});

test("Blitz refuses a round whose API trading window disagrees with the chain", async () => {
  const deps = tradingDeps();
  const listed = await deps.marketOutcomes();
  const round = (await deps.upcomingRounds()).find(r => r.roundId === 3)!;
  await expect(cmdBlitz(["1", "1", "--round", "3", "--market", market, "--quote"], {
    ...deps, marketOutcomes: async () => ({ ...listed, timestampStart: round.tradingStart - 1, timestampEnd: round.tradingEnd }),
  })).rejects.toThrow("42's API and the chain disagree");
  const { output } = await printed(() => cmdBlitz(["1", "1", "--round", "3", "--market", market, "--quote"], {
    ...deps, marketOutcomes: async () => ({ ...listed, timestampStart: round.tradingStart, timestampEnd: round.tradingEnd }),
  }));
  expect(output).toContain("--yes");
});

test("buy and sell --fast --yes need auto-send on; a buy counts against the caps and today's spending", async () => {
  for (const cmd of [cmdBuy, cmdSell]) {
    const { deps, steps } = tradeFixture(cmd === cmdBuy ? [usdtChange("-1.014")] : [sold("1"), usdtChange("0.95")]);
    deps.limits = memoryLimits({ ...unitCaps, autoSend: false }).deps;
    await expect(printed(() => cmd([market, "1", "1", ...fastFlags], deps))).rejects.toThrow("Auto-send is turned off");
    expect(steps).toEqual([]);
  }
  const { deps, steps } = tradeFixture([usdtChange("-1.014")]);
  deps.limits = memoryLimits({ ...unitCaps, perTrade: unit }).deps;
  await expect(printed(() => cmdBuy([market, "1", "1", ...fastFlags], deps))).rejects.toThrow("per-trade limit");
  expect(steps).toEqual([]);
  const ok = memoryLimits();
  deps.limits = ok.deps;
  await printed(() => cmdBuy([market, "1", "1", ...fastFlags], deps));
  expect(ok.state.usage.spent).toBe(1014n * unit / 1000n);
});
