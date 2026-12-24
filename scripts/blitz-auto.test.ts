import { memoryLimits } from "./limits.fixture.ts";
import { probes } from "./blitz-probes.fixture.ts";
import { afterEach, expect, test, mock, spyOn } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, rmdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress, type Address } from "viem";
import { cmdBlitz, marketOutcomesRetry, runAuto, withAutoLock, type AutoDeps } from "./baw-42.ts";
import { blitzSchedule, blitzWindow, parseAuto, parsePicks, selectLegs, Session, safeToClaim } from "./lib/blitz-auto.ts";
import { lockWallet } from "./lib/blitz-lock.ts";
import { claimCalldata, ROUTER, USDT } from "./lib/baw42-core.ts";

const wallet = "0x1111111111111111111111111111111111111111";
const unit = 10n ** 18n;
const args = "--pick 0 --stake 1 --budget 3 --max-rounds 2 --max-losses 2".split(" ");
const live = parseAuto([...args, "--live", "--confirm-budget", "03.000"]);
test("invalid arguments fail before wallet or rounds lookup", async () => {
  const blocked = mock((): never => { throw new Error("network"); });
  const replace = (i: number, value: string) => args.map((v, j) => i === j ? value : v);
  for (const invalid of [
    ...[0, 2, 4, 6, 8].map(i => args.filter((_, j) => j !== i && j !== i + 1)),
    ...["-1", "NaN", "0", "1e0", "1.0000000000000000001", "4"].map(x => replace(3, x)),
    replace(1, "-1"), replace(1, "1.2"), replace(5, "0"), replace(7, "1.1"), replace(9, "0"),
    ["--reconciled"], [...args, "--reconciled", "--reconciled"], [...args, "--yes"], [...args, "--stake", "2"],
    [...args, "--live"], [...args, "--live", "--confirm-budget", "3.000000000000000001"],
  ]) {
    await expect(cmdBlitz(["auto", ...invalid], { bawWallet: blocked, upcomingRounds: blocked } as any)).rejects.toThrow();
  }
  expect(blocked).not.toHaveBeenCalled();
});

const dirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "blitz-auto-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

function fixture(dir = tempDir(), reconciled = false, start = 0) {
  const measured = new Set<Address>();
  let ms = start * 1000;
  const now = () => Math.floor(ms / 1000);
  const events: any[] = [];
  const calls: string[] = [];
  const rounds = Array.from({ length: 8 }, (_, i) => ({
    roundId: i, marketAddress: ("0x" + String(i + 2).repeat(40)) as Address,
    tradingStart: start + 20 + i * 37, raceStart: start + 30 + i * 37, tradingEnd: start + 30 + i * 37, raceEnd: start + 50 + i * 37,
  }));
  const wins = new Set<number>();
  let signal = () => {};
  let claiming = false;
  let balance = 100n * unit;
  const deps: AutoDeps = {
    journal: lockWallet(wallet, dir, reconciled, undefined, undefined, undefined, now), ownsLock: () => true, now, nowMs: () => ms, sleep: async n => { ms += n; },
    blockTime: async () => now(),
    limits: memoryLimits().deps,
    signals(handler) { signal = handler; return () => {}; },
    exit: () => { throw new Error("exit"); },
    emit: event => events.push({ ...event, time: now() }),
    upcomingRounds: async () => rounds,
    readVersion: async () => 2,
    allowance: async () => unit,
    gasPrice: async () => 1n, bnbBalance: async () => unit,
    balance: async () => balance,
    holding: async market => {
      if (measured.has(market)) return 101n * unit;
      measured.add(market);
      return 100n * unit;
    },
    outcomes: async market => {
      const r = rounds.find(x => x.marketAddress === market)!;
      const finalised = now() >= r.raceEnd + 14;
      // A loss resolves to tokenId 1, which must be one of the market's outcomes; entry only offers tokenId 0.
      return { question: "", status: finalised ? "finalised" : "open", resolvedAnswer: wins.has(r.roundId) ? "0" : "1",
        outcomes: [{ tokenId: "0", name: "A" }, ...(finalised ? [{ tokenId: "1", name: "B" }] : [])] };
    },
    simulateClaim: async () => 2n * unit,
    simPayout: async () => 0n,
    priceSchedule: async (_, __, r) => probes(r),
    quoteMint: async () => ({ priceBefore: unit, priceAfter: unit, otOut: unit, fee: 0n, integratorFee: 0n }),
    autoReceipt: async () => "success",
    baw: async a => {
      if (a[1] === "status") return { success: true, data: { status: "CONNECTED" } };
      calls.push(a[1]!);
      if (a[1] === "execute") {
        if (claiming) balance += 2n * unit;
        return { success: true, data: { status: "BROADCASTED", txHash: "0x" + "a".repeat(64) } };
      }
      const to = a[a.indexOf("--to") + 1];
      claiming = to !== ROUTER;
      return { success: true, data: {
        requestId: "preview_123", risks: { riskDetails: [], addresses: {} }, requireConfirmation: false,
        parsedTx: { contractAddress: to },
        simulationResult: { simulationCode: "000000000", allowanceChanges: [], authorityChanges: [],
          balanceChanges: [{ owner: wallet, contractAddress: USDT, change: claiming ? "2.0" : -1 }] },
      } };
    },
  };
  return { dir, deps, events, rounds, wins, calls, signal: () => signal(),
    run: (overrides: Partial<typeof live> = {}) => runAuto({ ...live, ...overrides }, wallet, deps) };
}

test("dry run previews only in-window and charges simulated losses", async () => {
  const f = fixture();
  expect(await f.run(parseAuto(args))).toMatchObject({ lost: 2, netPnL: "-2", reason: "losing streak" });
  expect(f.calls).toEqual(["preview", "preview"]);
  expect(f.events.filter(x => x.event === "preview").map(x => x.time)).toEqual([20, 57]);
});

test("pending stakes count at equality and stop the next entry", async () => {
  const f = fixture();
  expect(await f.run({ budget: 2n * unit, maxRounds: 5 })).toMatchObject({ entered: 2, reason: "budget" });
  expect(f.events.find(x => x.event === "stop").time).toBeLessThan(64);
  const s = new Session({ ...live, maxRounds: 10, budget: 2n * unit });
  s.enter({ id: "1", market: wallet, legs: [{ token: 0n, stake: unit, sessionAmount: unit }], cost: unit, raceEnd: 0 });
  s.settle(s.pending[0]!, 1n, 0n);
  s.enter({ id: "2", market: wallet, legs: [{ token: 0n, stake: unit, sessionAmount: unit }], cost: unit, raceEnd: 1 });
  expect(s.netLoss + s.atRisk).toBe(2n * unit);
  s.settle(s.pending[0]!, 0n, unit);
  expect(s.netLoss).toBe(2n * unit);
  s.claimed = 3n * unit;
  expect(s.netLoss).toBe(0n);
  expect(s.checkLimits()).toBe("");
});

test("claim releases budget, resets streak, then consecutive losses stop entries", async () => {
  const f = fixture();
  f.wins.add(1);
  const summary = await f.run({ maxRounds: 8, budget: 4n * unit });
  expect(summary).toMatchObject({ won: 1, totalClaimed: "2", reason: "losing streak", entered: 5, lost: 4 });
  expect(f.events.find(x => x.event === "claim").time).toBeLessThan(f.rounds[3]!.tradingStart - 15);
});

test("insufficient allowance only prints manual command", async () => {
  const f = fixture();
  f.deps.allowance = async () => unit - 1n;
  expect((await f.run()).reason).toBe("allowance");
  expect(f.events.find(x => x.event === "stop").command).toEndWith("approve 2");
  expect(f.calls).toEqual([]);
});

test("auto claim without a verifiable expected payout is never executed", async () => {
  const f = fixture();
  f.wins.add(0);
  f.deps.simulateClaim = async () => { throw new Error("revert"); };
  f.deps.simPayout = async () => 0n;
  const summary = await f.run({ maxRounds: 1 });
  expect(f.calls.filter(c => c === "execute")).toHaveLength(1); // the mint only
  expect(summary.unclaimed).toHaveLength(1);
  expect(summary.lost).toBe(1);
  expect(f.events.find(e => e.event === "settled").expectedPayout).toBeNull();
});

test("auto claim preview paying below the expected payout is rejected", async () => {
  const f = fixture();
  f.wins.add(0);
  f.deps.simulateClaim = async () => 5n * unit; // preview shows 2 USDT
  const summary = await f.run({ maxRounds: 1 });
  expect(f.calls.filter(c => c === "execute")).toHaveLength(1);
  expect(summary.unclaimed).toHaveLength(1);
});

test("USDT balance below stake stops before any send", async () => {
  const f = fixture();
  f.deps.balance = async () => unit - 1n;
  expect((await f.run()).reason).toBe("balance");
  expect(f.calls).toEqual([]);
});

test("consecutive skipped rounds stop the session instead of looping forever", async () => {
  const f = fixture();
  f.deps.baw = async a => {
    if (a[1] === "status") return { data: { status: "CONNECTED" } };
    f.calls.push(a[1]!);
    return { success: false, error: { code: 351802 } };
  };
  expect(await f.run({ maxRounds: 5 })).toMatchObject({ reason: "too many skipped rounds", skipped: 3, entered: 0 });
  expect(f.calls).not.toContain("execute");
});

test("skip unsupported market, absent pick and repeated ID", async () => {
  const f = fixture();
  f.deps.readVersion = async m => m === f.rounds[0]!.marketAddress ? 1 : 2;
  const outcomes = f.deps.outcomes;
  f.deps.outcomes = async m => m === f.rounds[1]!.marketAddress
    ? { ...(await outcomes(m))!, outcomes: [{ tokenId: "7", name: "B" }] } : outcomes(m);
  f.rounds.splice(3, 0, f.rounds[2]!);
  expect(await f.run()).toMatchObject({ skipped: 2, entered: 2, reason: "max rounds" });
  expect(f.events.filter(e => e.event === "sent").map(e => e.roundId)).toEqual(["2", "3"]);
});

test("claim crossing margin is deferred to sweep and never executes near mint", async () => {
  expect(safeToClaim(5, 20)).toBe(false);
  const f = fixture();
  f.wins.add(0);
  f.rounds[2]!.tradingStart = 82;
  f.rounds[2]!.raceStart = 92;
  f.rounds[2]!.tradingEnd = 92;
  const baw = f.deps.baw;
  f.deps.baw = async a => {
    if (a.includes(f.rounds[0]!.marketAddress)) await f.deps.sleep(4000);
    return baw(a);
  };
  expect(await f.run({ maxRounds: 3 })).toMatchObject({ totalClaimed: "2", unclaimed: [] });
  expect(f.events.filter(e => e.event === "sent").map(e => e.action)).toEqual(["mint", "mint", "mint", "claim"]);
  expect(f.events.findIndex(e => e.event === "claim")).toBeGreaterThan(f.events.findIndex(e => e.event === "stop"));
});

test("failed claim retains recovery, ambiguous mint never retries", async () => {
  const f = fixture();
  f.wins.add(0);
  f.deps.autoReceipt = async () => { throw new Error("timeout"); };
  expect(await f.run()).toMatchObject({ entered: 1, reason: "unconfirmed", totalClaimed: "0",
    unclaimed: [{ roundId: "0", command: "bun scripts/baw-42.ts claim " + f.rounds[0]!.marketAddress }] });
  expect(f.calls).toEqual(["preview", "execute"]);
});

test("first signal finishes send then sweeps, second exits with recovery", async () => {
  const f = fixture();
  f.wins.add(0);
  f.deps.autoReceipt = async () => { if (f.calls.length === 2) f.signal(); return "success"; };
  expect(await f.run()).toMatchObject({ entered: 1, reason: "signal", totalClaimed: "2" });
  const g = fixture();
  g.deps.autoReceipt = async () => { g.signal(); return "success"; };
  const sleep = g.deps.sleep;
  g.deps.sleep = async n => { if (g.calls.includes("execute")) g.signal(); await sleep(n); };
  await expect(g.run()).rejects.toThrow("exit");
  expect(g.events.at(-1).pending).toHaveLength(1);
});

test("wallet lock excludes another session and recovers dead pid", () => {
  const dir = mkdtempSync(join(tmpdir(), "blitz-test-"));
  const { release, ownsLock } = lockWallet(wallet, dir);
  expect(ownsLock()).toBe(true);
  expect(() => lockWallet(wallet, dir)).toThrow("Another");
  release();
  writeFileSync(join(dir, `42space-blitz-auto-${wallet}.lock`), "2147483647");
  lockWallet(wallet, dir).release();
  rmdirSync(dir);
});

test("signal during preview vetoes execute", async () => {
  const f = fixture();
  const baw = f.deps.baw;
  f.deps.baw = async a => { f.signal(); return baw(a); };
  expect(await f.run()).toMatchObject({ entered: 0, reason: "signal" });
  expect(f.calls).toEqual(["preview"]);
});

test("unclean preview blocks even a live session", async () => {
  const f = fixture();
  f.deps.upcomingRounds = async () => f.rounds.slice(0, 1);
  const baw = f.deps.baw;
  f.deps.baw = async a => {
    const p = await baw(a);
    p.data.requireConfirmation = true;
    return p;
  };
  expect(await f.run()).toMatchObject({ entered: 0, skipped: 1 });
  // One preview of the exact mint: Binance would replay a failed one, so it is never repeated.
  expect(f.calls).toEqual(["preview"]);
  expect(f.events.filter(e => e.event === "preview")).toMatchObject([{ clean: false, previews: 1 }]);
  expect(f.events.find(e => e.event === "skipped").reason).toBe("no clean preview before the cutoff");
});

test("stalled settlement expires and still allows a later winner to claim", async () => {
  const f = fixture();
  f.wins.add(1);
  const outcomes = f.deps.outcomes;
  f.deps.outcomes = async m => m === f.rounds[0]!.marketAddress && f.deps.now() >= 50 ? null : outcomes(m);
  const result = await f.run();
  expect(result.pending).toHaveLength(1);
  expect(result.totalClaimed).toBe("2");
  expect(f.deps.now()).toBe(387);
});

test("out-of-order settlements only count adjacent losses", () => {
  for (const win of [true, false]) {
    const s = new Session(live);
    const entries = ["a", "b", "c"].map(id => ({ id, market: wallet as Address, legs: [{ token: 0n, stake: unit, sessionAmount: unit }], cost: unit, raceEnd: 0 }));
    for (const entry of entries) s.enter(entry);
    s.settle(entries[2]!, 1n, 0n);
    s.settle(entries[0]!, 1n, 0n);
    expect(s.reason).toBe("");
    s.settle(entries[1]!, win ? 0n : 1n, win ? unit : 0n);
    expect(s.reason).toBe(win ? "" : "losing streak");
  }
});

test("loss of lock vetoes execute even with a clean preview", async () => {
  const f = fixture();
  f.deps.ownsLock = () => false;
  expect(await f.run()).toMatchObject({ reason: "error", entered: 0 });
  expect(f.calls).toEqual(["preview"]);
});

test("failed claim is never retried in sweep", async () => {
  const f = fixture();
  f.wins.add(0);
  const baw = f.deps.baw;
  f.deps.baw = async a => {
    const p = await baw(a);
    if (a.includes(f.rounds[0]!.marketAddress)) p.data.simulationResult.balanceChanges[0].change = -1;
    return p;
  };
  const summary = await f.run({ maxRounds: 3, pick: parsePicks("random", "1") });
  expect(summary.unclaimed).toHaveLength(1);
  expect(f.events.filter(e => e.event === "preview" && e.action === "claim")).toHaveLength(1);
  expect(f.calls.filter(c => c === "execute")).toHaveLength(3);
});

test("only minted tokens are claimed and an extra 100 USDT cannot expand the 3 USDT budget", async () => {
  const f = fixture();
  f.wins.add(0);
  const { baw, balance } = f.deps;
  let deposit = 0n;
  let claimData = "";
  f.deps.balance = async w => await balance(w) + deposit;
  f.deps.baw = async a => {
    if (a.includes(f.rounds[0]!.marketAddress)) {
      claimData = a[a.indexOf("--inputData") + 1]!;
      deposit = 100n * unit;
    }
    return baw(a);
  };
  expect(await f.run({ maxRounds: 8, maxLosses: 8 })).toMatchObject({
    entered: 5, lost: 4, totalClaimed: "2", netLoss: "3", reason: "budget",
  });
  expect(claimData).toBe(claimCalldata(wallet, 0n, unit));
});

test("credit cannot exceed measured proceeds and missing mint measurements leave recovery", async () => {
  const f = fixture();
  f.wins.add(0);
  const balance = f.deps.balance;
  f.deps.balance = async w => await balance(w) / 2n;
  expect((await f.run()).totalClaimed).toBe("1");
  const g = fixture();
  g.wins.add(0);
  g.deps.holding = async () => { throw new Error("unavailable"); };
  const summary = await g.run();
  expect(summary.unclaimed).toHaveLength(1);
  expect(summary.totalClaimed).toBe("0");
  expect(g.calls.filter(x => x === "execute")).toHaveLength(2);
});

test("two simultaneous winners stop at the first ambiguous claim", async () => {
  const f = fixture();
  f.rounds[0]!.raceEnd = f.rounds[1]!.raceEnd;
  f.wins.add(0);
  f.wins.add(1);
  let receipts = 0;
  f.deps.autoReceipt = async () => {
    if (++receipts === 3) throw new Error("timeout");
    return "success";
  };
  const summary = await f.run();
  expect(summary.unclaimed).toHaveLength(2);
  expect(summary.reason).toBe("unconfirmed");
  expect(f.calls.filter(x => x === "execute")).toHaveLength(3);
});

const base = `42space-blitz-auto-${wallet}`;
test("unresolved journal blocks stale takeover until reconciled and preserves both identifiers", async () => {
  const f = fixture();
  f.deps.autoReceipt = async () => { throw new Error("timeout"); };
  await f.run();
  f.deps.journal.release();
  expect(f.deps.journal.ownsLock()).toBe(true);
  writeFileSync(join(f.dir, base + ".lock"), "2147483647");
  expect(() => fixture(f.dir)).toThrow(/round 0 market .*0xaaaa.*baw wallet tx-history --json/);
  const g = fixture(f.dir, parseAuto([...args, "--reconciled"]).reconciled);
  expect(JSON.parse(readFileSync(join(f.dir, base + ".json"), "utf8")).intent).toBeNull();
  g.rounds[1]!.marketAddress = g.rounds[0]!.marketAddress;
  await g.run({ maxRounds: 1 });
  expect(g.events.filter(e => e.event === "sent").map(e => e.roundId)).toEqual(["2"]);
  g.deps.journal.release();
  const h = fixture(g.dir);
  await h.run({ maxRounds: 2 });
  expect(h.events.filter(e => e.event === "sent").map(e => e.roundId)).toEqual(["1", "3"]);
});

for (const stage of ["execute", "receipt"]) {
  test(`second signal during ${stage} waits for persisted resolution`, async () => {
    const f = fixture();
    const { baw } = f.deps;
    const intent = () => JSON.parse(readFileSync(join(f.dir, base + ".json"), "utf8")).intent;
    function interrupt() {
      f.signal();
      f.signal();
      expect(f.deps.journal.ownsLock()).toBe(true);
      expect(f.events.at(-1).event).toBe("exit_after_send");
    }
    f.deps.baw = async a => {
      if (a[1] === "execute") {
        expect(intent()).toMatchObject({ result: "sending", requestId: "preview_123" });
        if (stage === "execute") interrupt();
      }
      return baw(a);
    };
    f.deps.autoReceipt = async hash => {
      expect(intent().hash).toBe(hash);
      if (stage === "receipt") interrupt();
      return "success";
    };
    await expect(f.run()).rejects.toThrow("exit");
    expect(intent().result).toBe("success");
    expect(f.calls).toEqual(["preview", "execute"]);
  });
}

test("a delayed stale recoverer cannot remove the winner's lock", () => {
  const dir = tempDir();
  writeFileSync(join(dir, base + ".lock"), "2147483647");
  let winner: ReturnType<typeof lockWallet> | undefined;
  expect(() => lockWallet(wallet, dir, false, () => { winner = lockWallet(wallet, dir); })).toThrow("busy");
  expect(winner!.ownsLock()).toBe(true);
});

test("unsafe permissions and symlink state directories are refused", () => {
  const dir = tempDir();
  chmodSync(dir, 0o755);
  expect(() => lockWallet(wallet, dir)).toThrow("0700");
  const link = join(dir, "link");
  symlinkSync(tempDir(), link);
  expect(() => lockWallet(wallet, link)).toThrow();
});

test("claim credits the lower reading of ambiguous units and ignores other wallets", async () => {
  const f = fixture();
  f.wins.add(0);
  // An ambiguous integer credit meets the payout floor only at its raw (wei) reading.
  f.deps.simulateClaim = async () => 2n;
  const { baw } = f.deps;
  f.deps.baw = async a => {
    const p = await baw(a);
    if (a.includes(f.rounds[0]!.marketAddress)) {
      p.data.simulationResult.balanceChanges = [
        { owner: wallet, contractAddress: USDT, change: 2 },
        { owner: ROUTER, contractAddress: USDT, change: "100.0" },
      ];
    }
    return p;
  };
  expect((await f.run()).totalClaimed).toBe("0.000000000000000002");
});

test("crash before execute response retains request id and blocks restart", () => {
  const f = fixture();
  f.deps.journal.begin({ action: "mint", market: wallet, roundId: "abc", requestId: "preview_123", stake: "1" });
  f.deps.journal.release();
  expect(f.deps.journal.ownsLock()).toBe(true);
  writeFileSync(join(f.dir, base + ".lock"), "2147483647");
  expect(() => fixture(f.dir)).toThrow(/abc .*preview_123.*tx-history/);
});

for (const status of ["threw", "PENDING_CONFIRMATION", "malformed", "unknown receipt"]) {
  test(`ambiguous claim blocks later mints and claims after ${status}`, async () => {
    const f = fixture();
    f.wins.add(0);
    f.wins.add(1);
    const { baw } = f.deps;
    f.deps.baw = async a => {
      const p = await baw(a);
      if (a[1] === "execute" && f.calls.length === 6) {
        if (status === "threw") throw new Error("execute failed");
        if (status === "malformed") p.data.txHash = "0x123";
        if (status === "PENDING_CONFIRMATION") p.data.status = status;
      }
      return p;
    };
    f.deps.autoReceipt = async () => f.calls.length === 6 ? "unknown" as any : "success";
    const summary = await f.run({ maxRounds: 6 });
    expect(summary.reason).toBe("unconfirmed");
    expect(summary.unclaimed).toHaveLength(2);
    expect(f.calls.filter(x => x === "execute")).toHaveLength(3);
    expect(f.events.some(e => e.event === "reconcile_required")).toBe(true);
  });
}

test("known rejection skips the round and reverted receipt resolves the intent", async () => {
  const f = fixture();
  const { baw } = f.deps;
  let executions = 0;
  f.deps.baw = async a => {
    if (a[1] === "execute" && ++executions === 1) {
      await f.deps.sleep(9000); // No time for another attempt.
      return { success: false, error: { code: 351802 } };
    }
    return baw(a);
  };
  f.deps.autoReceipt = async () => executions === 2 ? "reverted" : "success";
  expect(await f.run({ maxRounds: 1 })).toMatchObject({ entered: 1, skipped: 2 });
  expect(f.events.filter(e => e.event === "skipped").map(e => e.reason)).toEqual(["execute rejected before broadcast", "reverted"]);
  expect(executions).toBe(3);
  f.deps.journal.release();
  expect(fixture(f.dir).deps.journal.entered.map(r => r.roundId)).toEqual(["2"]);
});

test("a failed journal write prevents execute", async () => {
  const f = fixture();
  f.deps.journal.begin = () => { throw new Error("disk full"); };
  expect(await f.run()).toMatchObject({ entered: 0, reason: "error" });
  expect(f.events.some(e => e.event === "send_error")).toBe(true);
  expect(f.events.some(e => ["sent", "reconcile_required"].includes(e.event))).toBe(false);
  expect(f.calls).toEqual(["preview"]);
});

test("a corrupt journal refuses startup even with reconciliation", () => {
  const dir = tempDir();
  writeFileSync(join(dir, base + ".json"), '{"entered":[]}', { mode: 0o600 });
  expect(() => fixture(dir, true)).toThrow();
});

test("new state directory, lock and journal are private", async () => {
  const dir = join(tempDir(), "state");
  const f = fixture(dir);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(join(dir, base + ".lock")).mode & 0o777).toBe(0o600);
  await f.run({ maxRounds: 1 });
  expect(statSync(join(dir, base + ".json")).mode & 0o777).toBe(0o600);
});

test("live PID requires a proven start mismatch, and ownership includes a nonce", () => {
  const dir = tempDir(), path = join(dir, base + ".lock");
  const acquire = (start: number | null) => lockWallet(wallet, dir, false, undefined, () => start);
  const original = acquire(1000);
  const owner = JSON.parse(readFileSync(path, "utf8"));
  expect(owner).toMatchObject({ pid: process.pid, start: 1000, nonce: expect.any(String) });
  expect(() => acquire(1000)).toThrow(path);
  expect(() => acquire(null)).toThrow(path);
  const successor = acquire(2000);
  original.release();
  expect(successor.ownsLock()).toBe(true);
  writeFileSync(path, JSON.stringify({ ...owner, start: 2000 }));
  expect(successor.ownsLock()).toBe(false);
});

test("guard cleanup failure warns and leaves the recovered lock usable", () => {
  const dir = tempDir(), path = join(dir, base + ".lock");
  const guard = path + ".recover";
  writeFileSync(path, "2147483647");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const lock = lockWallet(wallet, dir, false, undefined, undefined, () => rmSync(guard));
    expect(lock.ownsLock()).toBe(true);
    lock.release();
    expect(lock.ownsLock()).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(guard));
  } finally { warn.mockRestore(); }
});

test("unusable locks and orphan recovery guards name the file for manual cleanup", () => {
  for (const data of ["", "x".repeat(513), "{", "symlink", "guard"]) {
    const dir = tempDir();
    const path = join(dir, base + (data === "guard" ? ".lock.recover" : ".lock"));
    if (data === "symlink") symlinkSync(join(dir, "missing"), path);
    else writeFileSync(path, data);
    expect(() => lockWallet(wallet, dir)).toThrow("manually delete " + path);
  }
});

test("signal during acquisition prevents the first lookup and releases the lock", async () => {
  const f = fixture();
  const upcomingRounds = mock(f.deps.upcomingRounds);
  const summary = await withAutoLock(live, wallet, { ...f.deps, upcomingRounds }, () => {
    f.signal();
    return f.deps.journal;
  });
  expect(summary).toMatchObject({ reason: "signal", entered: 0 });
  expect(upcomingRounds).not.toHaveBeenCalled();
  expect(f.deps.journal.ownsLock()).toBe(false);
});

test("dry run warns for both gates and suggests approving max rounds × stake", async () => {
  const f = fixture();
  f.deps.allowance = f.deps.balance = async () => 0n;
  expect(await f.run({ live: false, maxRounds: 5 })).toMatchObject({ entered: 2 });
  expect(f.events.filter(e => e.event === "warning").slice(0, 2)).toMatchObject([
    { reason: "allowance", command: "bun scripts/baw-42.ts approve 5" },
    { reason: "balance", message: expect.stringContaining("Fund") },
  ]);
  expect(f.calls).toEqual(["preview", "preview"]);
});

for (const fault of ["shape", "address", "token", "quote"]) {
  test(`bad ${fault} skips only the affected round`, async () => {
    const f = fixture(), first = f.rounds[0]!;
    const { quoteMint, outcomes } = f.deps;
    if (fault === "shape") first.tradingEnd = first.tradingStart;
    if (fault === "address") first.marketAddress = "0x123";
    if (fault === "token") f.deps.outcomes = async m => m === first.marketAddress
      ? { ...(await outcomes(m))!, outcomes: [{ tokenId: "NaN", name: "A" }] } : outcomes(m);
    if (fault === "quote") f.deps.quoteMint = async (...args) => {
      if (args[0] === first.marketAddress) throw new Error("unavailable");
      return quoteMint(...args);
    };
    expect(await f.run({ maxRounds: 1 })).toMatchObject({ skipped: 1, entered: 1 });
    expect(f.events.find(e => e.event === "sent").roundId).toBe("1");
  });
}

for (const limit of [1, 3]) {
  test(`winner read fails ${limit} times before any claim preview`, async () => {
    const f = fixture();
    f.wins.add(0);
    const { balance } = f.deps;
    let failures = 0;
    f.deps.balance = async w => {
      if (f.calls.length === 2 && failures++ < limit) throw new Error("offline");
      return balance(w);
    };
    const result = await f.run({ maxRounds: 1 });
    expect(result.unclaimed).toHaveLength(limit === 3 ? 1 : 0);
    expect(f.events.filter(e => e.readFailures).map(e => e.retryable)).toEqual(limit === 3 ? [true, true, false] : [true]);
    expect(f.calls.filter(c => c === "execute")).toHaveLength(limit === 3 ? 1 : 2);
  });
}

test("pending recovery checks results and only known winners get claim commands", () => {
  const s = new Session(live);
  for (const id of ["a", "b"]) s.enter({ id, market: wallet, legs: [{ token: 0n, stake: unit, sessionAmount: unit }], cost: unit, raceEnd: 1 });
  s.settle(s.pending[0]!, 0n, unit);
  expect(s.recovery()).toMatchObject({
    pending: [{ market: wallet, command: "bun scripts/baw-42.ts market " + wallet, note: expect.stringContaining("only if") }],
    unclaimed: [{ command: "bun scripts/baw-42.ts claim " + wallet }],
  });
});

test("outage differs from empty outcomes and abort logs the underlying error", async () => {
  const f = fixture();
  const { outcomes } = f.deps;
  f.deps.outcomes = async m => m === f.rounds[0]!.marketAddress ? null : { ...(await outcomes(m))!, outcomes: [] };
  expect((await f.run()).reason).toBe("too many skipped rounds");
  expect(f.events.filter(e => e.event === "skipped").map(e => e.reason)).toEqual(["outcomes fetch failed", "no outcomes", "no outcomes"]);
  const controller = new AbortController();
  const log = mock(() => {});
  expect(await marketOutcomesRetry(wallet, async () => {
    controller.abort();
    throw new Error("read timeout");
  }, log, controller.signal)).toBeNull();
  expect(log).toHaveBeenCalledWith(expect.stringContaining("read timeout"));
});

test("a failed preview skips that round only; a later round still enters", async () => {
  const f = fixture();
  const { baw } = f.deps;
  let attempts = 0;
  f.deps.baw = async a => {
    if (a[1] === "preview" && ++attempts < 3) throw new Error("simulation reverted");
    return baw(a);
  };
  expect(await f.run({ maxRounds: 1 })).toMatchObject({ entered: 1, skipped: 2 });
  expect(attempts).toBe(3);
});

test("sweep deadline during outcomes prevents another fetch or winner claim", async () => {
  const f = fixture();
  f.rounds[0]!.raceEnd = 87;
  f.wins.add(0);
  const { outcomes } = f.deps;
  const deadlines: number[] = [];
  f.deps.outcomes = async (m, deadline) => {
    if (deadline !== undefined) {
      deadlines.push(deadline);
      await f.deps.sleep((deadline - f.deps.now()) * 1000);
    }
    return outcomes(m);
  };
  const result = await f.run();
  expect(deadlines).toEqual([387]);
  expect(result.pending).toHaveLength(1);
  expect(result.unclaimed).toHaveLength(1);
  expect(f.calls).toHaveLength(4);
});

test("PID reuse cannot bypass an unresolved journal", () => {
  const dir = tempDir();
  const owner = lockWallet(wallet, dir, false, undefined, () => 1000);
  owner.begin({ action: "mint", market: wallet, roundId: "0", requestId: "preview_123", stake: "1" });
  expect(() => lockWallet(wallet, dir, false, undefined, () => 2000)).toThrow("Unresolved mint");
  expect(owner.ownsLock()).toBe(true);
});

test("claim read crossing the deadline cannot start simulation or execute", async () => {
  const f = fixture();
  f.wins.add(0);
  const { holding } = f.deps;
  f.deps.holding = async (...args) => {
    if (f.deps.now() >= 50) await f.deps.sleep((350 - f.deps.now()) * 1000);
    return holding(...args);
  };
  const simulate = mock(f.deps.simulateClaim);
  f.deps.simulateClaim = simulate;
  expect((await f.run({ maxRounds: 1 })).unclaimed).toHaveLength(1);
  expect(simulate).toHaveBeenCalledTimes(1); // settlement only, before the slow claim read
  expect(f.calls).toEqual(["preview", "execute"]);
});

test("ps start lookup uses a PID argument and treats malformed output as unknown", () => {
  const dir = tempDir(), path = join(dir, base + ".lock");
  const ps = spyOn(Bun, "spawnSync");
  try {
    let line = "Sat Dec  5 21:35:12 2026\n";
    ps.mockImplementation(() => ({ success: true, stdout: Buffer.from(line) }) as any);
    const lock = lockWallet(wallet, dir);
    expect(ps.mock.calls[0]![0]).toEqual(["ps", "-o", "lstart=", "-p", String(process.pid)]);
    expect(JSON.parse(readFileSync(path, "utf8")).start).toBe(Date.UTC(2026, 11, 5, 21, 35, 12));
    line = "unknown";
    expect(() => lockWallet(wallet, dir)).toThrow(path);
    expect(lock.ownsLock()).toBe(true);
  } finally { ps.mockRestore(); }
});

test("losing final exclusive create cannot erase reconciled evidence", () => {
  const f = fixture();
  f.deps.journal.begin({ action: "mint", market: wallet, roundId: "0", requestId: "preview_123", stake: "1" });
  const path = join(f.dir, base + ".lock");
  const journal = join(f.dir, base + ".json");
  const evidence = readFileSync(journal, "utf8");
  writeFileSync(path, "2147483647");
  expect(() => lockWallet(wallet, f.dir, true, undefined, undefined,
    () => writeFileSync(path, String(process.pid), { flag: "wx" }))).toThrow("busy");
  expect(readFileSync(journal, "utf8")).toBe(evidence);
});

async function crashAfterMint() {
  const f = fixture();
  const sleep = f.deps.sleep;
  f.deps.sleep = async ms => {
    if (f.calls.includes("execute")) throw new Error("crash");
    await sleep(ms);
  };
  await expect(f.run({ maxRounds: 1 })).rejects.toThrow("crash");
  writeFileSync(join(f.dir, base + ".lock"), "2147483647");
  return fixture(f.dir);
}

test("restart sweeps a pre-crash mint using only its measured tokens with no new rounds", async () => {
  const f = await crashAfterMint();
  f.wins.add(0);
  f.deps.upcomingRounds = async () => [];
  const baw = f.deps.baw;
  const previews: string[] = [];
  f.deps.baw = async a => {
    if (a[1] === "preview") previews.push(a[a.indexOf("--inputData") + 1]!);
    return baw(a);
  };
  expect(await f.run()).toMatchObject({ entered: 0, totalClaimed: "0", totalStaked: "0",
    carriedOver: [{ roundId: "0", legs: [{ token: "0", stake: "1", sessionAmount: String(unit) }], raceEnd: 50, cost: "1", settled: "claimed" }] });
  expect(previews).toEqual([claimCalldata(wallet, 0n, unit)]);
  expect(f.calls).toEqual(["preview", "execute"]);
  f.deps.journal.release();
  const g = fixture(f.dir);
  expect(g.deps.journal.entered[0]?.settled).toBe("claimed");
  expect((await g.run()).carriedOver).toEqual([]);
});

test("restart 30 minutes after race end still polls and claims a winner", async () => {
  const f = await crashAfterMint();
  await f.deps.sleep((50 + 1800) * 1000);
  f.wins.add(0);
  f.deps.upcomingRounds = async () => [];
  expect(await f.run()).toMatchObject({ entered: 0, atRisk: "0", carriedOver: [{ settled: "claimed" }] });
  expect(f.calls).toEqual(["preview", "execute"]);
});

test("a late carried winner can be claimed before the next entry uses its budget", async () => {
  const f = await crashAfterMint();
  await f.deps.sleep(1850000);
  f.wins.add(0);
  Object.assign(f.rounds[1]!, { tradingStart: 1870, raceStart: 1880, tradingEnd: 1880, raceEnd: 1900 });
  const outcomes = spyOn(f.deps, "outcomes");
  expect(await f.run({ budget: unit, maxRounds: 1 })).toMatchObject({ entered: 1, totalClaimed: "0", netLoss: "1" });
  expect(outcomes.mock.calls[0]).toEqual([f.rounds[0]!.marketAddress, undefined]);
  expect(f.events.filter(e => e.event === "sent").map(e => e.action)).toEqual(["claim", "mint"]);
});

test("pending prior stake blocks entry until settled in the sweep", async () => {
  const f = await crashAfterMint();
  expect(await f.run({ budget: unit })).toMatchObject({
    entered: 0, reason: "budget", atRisk: "0", netLoss: "0", carriedOver: [{ settled: "lost" }],
  });
  expect(f.calls).toEqual([]);
});

test("prior loss settled before entry frees budget and does not count toward the streak", async () => {
  const f = await crashAfterMint();
  await f.deps.sleep(65000);
  expect(await f.run({ budget: unit, maxLosses: 1 })).toMatchObject({
    entered: 1, lost: 1, totalStaked: "1", netLoss: "1", carriedOver: [{ settled: "lost" }],
  });
  expect(f.events.filter(e => e.event === "sent").map(e => e.roundId)).toEqual(["2"]);
});

function seeded(entered: object[], start = 0) {
  const dir = tempDir();
  writeFileSync(join(dir, base + ".json"), JSON.stringify({ entered, intent: null }), { mode: 0o600 });
  return fixture(dir, false, start);
}

const prior = { roundId: "0", market: wallet, token: "0", raceEnd: 50, stake: "1" } as const;
test("a carried win reserves its recorded decimal stake until claimed", () => {
  const s = new Session(live);
  s.restore({ ...prior, stake: "2.01" });
  const entry = s.carriedPending[0]!;
  expect(s.atRisk).toBe(201n * unit / 100n);
  s.settle(entry, 0n, 3n * unit);
  expect(s.atRisk).toBe(201n * unit / 100n);
  s.claimedWinner(entry);
  expect(s.atRisk).toBe(0n);
  expect(s.checkLimits()).toBe("");
});

test("legacy records reserve one current stake without offsetting session losses", () => {
  const s = new Session(live);
  s.restore({ roundId: "old", market: wallet });
  s.enter({ id: "new", market: ROUTER, legs: [{ token: 0n, stake: unit, sessionAmount: unit }], cost: unit, raceEnd: 100 });
  s.settle(s.pending[0]!, 1n, 0n);
  expect(s.summary()).toMatchObject({ entered: 1, atRisk: "1", netLoss: "1" });
});

test("legacy and unmeasured winners are manual only", async () => {
  const f = seeded([{ roundId: "old", market: "0x2222222222222222222222222222222222222222" },
    { ...prior, settled: "won" }]);
  f.deps.upcomingRounds = async () => [];
  expect((await f.run()).carriedOver).toMatchObject([
    { command: expect.stringContaining("market "), claim: expect.stringContaining("claim ") },
    { command: expect.stringContaining("claim " + wallet) },
  ]);
  expect(f.calls).toEqual([]);
});

test("invalid recovery fields fail closed", () => {
  for (const bad of [{ token: "-1" }, { stake: "0" }, { raceEnd: 0.5 }, { sessionAmount: "1.1" },
    { token: undefined }, { settled: "paid" }, { sessionAmount: String(2n ** 256n) }])
    expect(() => seeded([{ ...prior, ...bad }])).toThrow("Invalid Blitz journal");
});

test("reverted mint permits same market after restart only", async () => {
  const f = fixture();
  f.deps.autoReceipt = async () => "reverted";
  f.deps.upcomingRounds = async () => f.rounds.slice(0, 1);
  expect(await f.run()).toMatchObject({ entered: 0, skipped: 1 });
  f.deps.journal.release();
  const g = fixture(f.dir);
  expect(g.deps.journal.entered).toEqual([]);
  await g.run({ maxRounds: 1 });
  expect(g.deps.journal.entered[0]?.roundId).toBe("0");
});

test("lost ownership after begin requires reconciliation without execute", async () => {
  const f = fixture();
  let checks = 0;
  f.deps.ownsLock = () => ++checks === 1;
  expect(await f.run()).toMatchObject({ entered: 0, reason: "unconfirmed" });
  expect(f.calls).toEqual(["preview"]);
  expect(f.events.some(e => e.event === "send_error")).toBe(true);
  expect(f.events.find(e => e.event === "reconcile_required")).toMatchObject({
    executeAttempted: false, requestId: "preview_123", message: expect.stringContaining("no execute was attempted"),
  });
  expect(JSON.parse(readFileSync(join(f.dir, base + ".json"), "utf8")).intent.result).toBe("sending");
});

test("failure to record a deferred mint after begin requires reconciliation", async () => {
  const f = fixture();
  const begin = f.deps.journal.begin;
  f.deps.journal.begin = (...args) => {
    begin(...args);
    f.signal();
  };
  f.deps.journal.finish = () => { throw new Error("disk full"); };
  expect(await f.run()).toMatchObject({ entered: 0, reason: "unconfirmed" });
  expect(f.calls).toEqual(["preview"]);
  expect(f.events.find(e => e.event === "reconcile_required")).toMatchObject({ executeAttempted: false });
});

test("failed claim version check gets three tries and no claim preview", async () => {
  const f = fixture();
  f.wins.add(0);
  let reads = 0;
  f.deps.readVersion = async () => ++reads === 1 ? 2 : 1;
  expect((await f.run({ maxRounds: 1 })).unclaimed).toHaveLength(1);
  expect(reads).toBe(4);
  expect(f.calls).toEqual(["preview", "execute"]);
  expect(f.deps.journal.entered[0]?.settled).toBe("won");
});

test("journal broadcast and finish require a current intent and ownership", () => {
  const f = fixture();
  const j = f.deps.journal;
  const refuse = () => {
    expect(() => j.broadcast("0x" + "a".repeat(64))).toThrow();
    expect(() => j.finish("rejected")).toThrow();
  };
  refuse();
  j.begin({ action: "mint", market: wallet, roundId: "0", requestId: "preview_123", stake: "1" });
  writeFileSync(join(f.dir, base + ".lock"), "2147483647");
  refuse();
  expect(() => fixture(f.dir)).toThrow("Unresolved mint");
});

for (const method of ["broadcast", "finish"] as const) {
  test(method + " failure after execute requires reconciliation", async () => {
    const f = fixture();
    f.deps.journal[method] = () => { throw new Error("lost lock"); };
    expect(await f.run()).toMatchObject({ reason: "unconfirmed", entered: 1 });
    expect(f.events.some(e => e.event === "reconcile_required")).toBe(true);
    expect(f.calls).toEqual(["preview", "execute"]);
  });
}

for (const method of ["allowance", "balance"] as const) {
  test(method + " failures count toward the three-skip stop", async () => {
    const f = fixture();
    f.deps[method] = async () => { throw new Error("offline"); };
    expect(await f.run()).toMatchObject({ reason: "too many skipped rounds", skipped: 3 });
    expect(f.calls).toEqual([]);
  });
}

test("positive quote with zero minimum skips before preview", async () => {
  const f = fixture();
  const quote = f.deps.quoteMint;
  f.deps.quoteMint = async (...a) => ({ ...await quote(...a), otOut: 1n });
  expect((await f.run()).skipped).toBe(3);
  expect(f.events.find(e => e.event === "skipped").reason).toBe("quote too small");
  expect(f.calls).toEqual([]);
});

test("between-round claim receipt timeout stops before next start", async () => {
  const f = fixture();
  f.wins.add(0);
  let cutoff: number | undefined;
  f.deps.autoReceipt = async (_, deadline) => {
    if (f.calls.length < 6) return "success";
    cutoff = deadline;
    if (deadline !== undefined) await f.deps.sleep((deadline - f.deps.now()) * 1000);
    throw new Error("timeout");
  };
  expect(await f.run({ maxRounds: 3 })).toMatchObject({ reason: "unconfirmed", entered: 2 });
  expect(cutoff).toBe(f.rounds[2]!.tradingStart - 2);
  expect(f.events.find(e => e.event === "reconcile_required").time).toBe(cutoff);
  expect(f.calls).toHaveLength(6);
});

test("fresh exclusive create clears reconciled intent only under ownership", () => {
  const dir = tempDir();
  const intent = { roundId: "0", market: wallet, action: "mint", stake: "1", requestId: "preview_123", result: "sending" };
  const file = join(dir, base + ".json");
  const entered = [{ ...prior, sessionAmount: "0" }];
  writeFileSync(file, JSON.stringify({ entered, intent }), { mode: 0o600 });
  const j = lockWallet(wallet, dir, true);
  expect(j.ownsLock()).toBe(true);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ entered, intent: null });
  expect(() => j.finish("rejected")).toThrow();
});

test("a persisted win survives a dry run and a zero measurement stays manual", async () => {
  const f = seeded([{ ...prior, settled: "won", sessionAmount: String(unit) },
    { ...prior, roundId: "old", market: "0x2222222222222222222222222222222222222222", settled: "won", sessionAmount: "0" }]);
  f.deps.upcomingRounds = async () => [];
  expect((await f.run({ live: false })).carriedOver).toHaveLength(2);
  expect(f.calls).toEqual([]);
  f.deps.journal.release();
  const g = fixture(f.dir);
  g.deps.upcomingRounds = async () => [];
  expect((await g.run()).carriedOver).toMatchObject([{ settled: "claimed" }, { settled: "won", command: expect.any(String) }]);
  expect(g.calls).toEqual(["preview", "execute"]);
});

test("confirmed claim with unreadable proceeds credits zero and stays claimed", async () => {
  const f = fixture();
  f.wins.add(0);
  const balance = f.deps.balance;
  f.deps.balance = async w => {
    if (f.calls.length === 4) throw new Error("offline");
    return balance(w);
  };
  expect(await f.run({ maxRounds: 1 })).toMatchObject({ totalClaimed: "0", netLoss: "1", unclaimed: [] });
  expect(f.deps.journal.entered[0]?.settled).toBe("claimed");
});

const options = ["0", "1", "4"].map(tokenId => ({ tokenId, name: "Outcome " + tokenId }));
test("explicit, mixed, all and distinct random picks use strict decimal stakes", () => {
  for (const [raw, count] of [["1", 1], ["1,4", 2], ["random", 1], ["random:2", 2], ["all", 3]] as const) {
    const { legs, cost } = selectLegs(parsePicks(raw, ".5"), options);
    expect(new Set(legs.map(l => l.token)).size).toBe(count);
    expect(cost).toBe(BigInt(count) * unit / 2n);
  }
  expect(selectLegs(parsePicks("1:2,4", ".5"), options).legs.map(l => l.stake)).toEqual([2n * unit, unit / 2n]);
  const auto = (raw: string) => parseAuto(["--pick", raw, ...args.slice(4)]);
  expect(auto("1:2,4:0.5").pick.cost).toBe(25n * unit / 10n);
  for (const bad of ["1:2,4", "1:2,4:2", "random", "all"]) expect(() => auto(bad)).toThrow();
  for (const bad of ["1,01", "1:1,1:2", "1,", "all:2", "random:0", "random:1.5", "random:2:1",
    "1:0", "1:", "1:1:1", "1:-2", "1:1e2", "1:0.0000000000000000001", "1,random"])
    expect(() => parsePicks(bad, "1")).toThrow();
  expect(() => parseAuto(["--pick", "random:4", ...args.slice(2)])).toThrow("budget");
});

test("missing explicit picks and oversized samples skip without a partial mint", async () => {
  for (const raw of ["0,4", "random:2"]) {
    const f = fixture();
    expect(await f.run({ pick: parsePicks(raw, "1") })).toMatchObject({ skipped: 3, entered: 0 });
    expect(f.calls).toEqual([]);
  }
});

test("all claims only the winning delta even when payout below cost trips the loss limit", async () => {
  const f = fixture();
  const { outcomes, baw } = f.deps;
  f.deps.outcomes = async m => ({ ...(await outcomes(m))!, outcomes: options });
  f.deps.allowance = async () => 3n * unit;
  f.deps.holding = async (_m, _w, token) => f.calls.length ? (10n + token) * unit : 10n * unit;
  const previews: string[] = [];
  f.deps.baw = async a => {
    if (a[1] === "preview") previews.push(a[a.indexOf("--inputData") + 1]!);
    return baw(a);
  };
  f.rounds[1]!.tradingStart = 100;
  f.rounds[1]!.raceStart = 110;
  f.rounds[1]!.tradingEnd = 110;
  f.rounds[1]!.raceEnd = 140;
  expect(await f.run({ pick: parsePicks("all", "1"), maxLosses: 1, budget: 6n * unit }))
    .toMatchObject({ reason: "losing streak", entered: 1, won: 0, lost: 1, totalClaimed: "2", netLoss: "1" });
  expect(previews).toHaveLength(2);
  expect(previews[1]).toBe(claimCalldata(wallet, 1n, unit));
  expect(f.events.find(e => e.event === "settled")).toMatchObject({
    win: false, pickWon: true, winningToken: "1", picked: ["0", "1", "4"], cost: "3", expectedPayout: "2",
  });
  expect(f.events.find(e => e.event === "quote").seeds).toBe(true);
  expect(f.events.find(e => e.event === "quote").legs).toHaveLength(3);
  f.deps.journal.release();
  const restored = fixture(f.dir);
  expect(restored.deps.journal.entered[0]).toMatchObject({ cost: "3", winningToken: "1", settled: "claimed" });
});

test("legacy single-token journal becomes one measured leg", () => {
  const s = new Session(live);
  s.restore({ ...prior, sessionAmount: "123" });
  expect(s.carriedPending[0]).toMatchObject({ cost: unit, legs: [{ token: 0n, stake: unit, sessionAmount: 123n }] });
});

test("variable costs reserve pending rounds and count break-even as a win", () => {
  const s = new Session(live);
  const a = { id: "a", market: ROUTER, raceEnd: 1, ...selectLegs(parsePicks("1:2,4:.5"), options) };
  s.enter(a);
  expect(s.atRisk).toBe(a.cost);
  expect(s.checkLimits(unit / 2n)).toBe("");
  expect(s.settle(a, 4n, a.cost)).toBe(true);
  expect(s.netLoss).toBe(a.cost);
  expect(s.atRisk).toBe(0n);
  expect(s.checkLimits(unit)).toBe("budget");
});

test("all checks actual cost before sending and uses it for the approval hint and rehearsal", async () => {
  for (const mode of ["budget", "allowance", "balance", "dry"]) {
    const f = fixture();
    const { outcomes } = f.deps;
    f.deps.outcomes = async m => ({ ...(await outcomes(m))!, outcomes: options });
    if (mode === "balance") {
      f.deps.allowance = async () => 3n * unit;
      f.deps.balance = async () => 2n * unit;
    }
    const summary = await f.run({ pick: parsePicks("all", "1"), budget: mode === "budget" ? 2n * unit : 3n * unit,
      live: mode !== "dry" });
    if (mode === "dry") {
      expect(summary).toMatchObject({ totalStaked: "3", netPnL: "-3", lost: 1, reason: "budget" });
      expect(f.calls).toEqual(["preview"]);
    } else {
      expect(summary.reason).toBe(mode);
      expect(f.calls).toEqual([]);
      if (mode === "allowance") expect(f.events.find(e => e.event === "stop").command).toEndWith("approve 6");
    }
  }
});

test("carried multi-pick winners reserve their full cost and restore only the winning claim", async () => {
  const round = { roundId: "old", market: wallet, raceEnd: 50, cost: "2.5", settled: "won", winningToken: "4",
    legs: [{ token: "1", stake: "2", sessionAmount: "100" }, { token: "4", stake: "0.5", sessionAmount: "42" }] };
  for (const patch of [{ cost: "1" }, { winningToken: "2" }, { legs: [round.legs[0], round.legs[0]], cost: "4" }])
    expect(() => seeded([{ ...round, ...patch }])).toThrow("Invalid Blitz journal");
  const f = seeded([round]);
  const s = new Session(live);
  s.restore(f.deps.journal.entered[0]!);
  expect(s.atRisk).toBe(25n * unit / 10n);
  f.deps.upcomingRounds = async () => [];
  const baw = mock(f.deps.baw);
  f.deps.baw = baw;
  expect(await f.run()).toMatchObject({ atRisk: "0", entered: 0, totalClaimed: "0" });
  expect(baw.mock.calls[0]![0]).toContain(claimCalldata(wallet, 4n, 42n));
});

test("a multi-leg mint journaled before its amounts were measured is never auto-claimed after a restart", () => {
  const s = new Session({ ...live, budget: 10n * unit });
  const market = ("0x" + "9".repeat(40)) as Address;
  // Crash after the mint was journaled (sessionAmount "0" for every leg) but before measurement.
  s.restore({ roundId: "7", market, raceEnd: 50, cost: "1.5",
    legs: [{ token: "1", stake: "0.5", sessionAmount: "0" }, { token: "2", stake: "0.5", sessionAmount: "0" },
      { token: "4", stake: "0.5", sessionAmount: "0" }] });
  const entry = s.carriedPending[0]!;
  expect(s.attempted.has(entry)).toBe(true);           // claim() returns early for attempted entries
  expect(s.atRisk).toBe(3n * unit / 2n);               // full round cost stays reserved
  s.settle(entry, 2n, null);
  expect(s.winners.has(entry)).toBe(true);
  expect(s.atRisk).toBe(3n * unit / 2n);               // a won but unclaimed round is still at risk
  const carried = s.recovery().carriedOver[0] as any;
  expect(carried).toMatchObject({ settled: "won", winningToken: "2", command: `bun scripts/baw-42.ts claim ${market}` });
});

test("pick stakes and the default stake are validated even when every pick has its own stake", () => {
  for (const bad of ["1e3", "-1", "0", "abc"]) expect(() => parsePicks("1:2,4:0.5", bad)).toThrow();
  expect(() => parsePicks("1:1e3", "1")).toThrow("stake for tokenId 1");
});

test("a transient holding-read failure is retried, so the winning leg is still measured and claimed", async () => {
  const f = fixture();
  f.wins.add(0);
  const { holding } = f.deps;
  let failures = 2;
  f.deps.holding = async (...args) => {
    if (failures-- > 0) throw new Error("rpc hiccup");
    return holding(...args);
  };
  const summary = await f.run({ maxRounds: 1 });
  expect(summary).toMatchObject({ totalClaimed: "2", unclaimed: [] });
  expect(f.events.find(e => e.event === "claim")).toMatchObject({ success: true, received: "2" });
});

test("--min-bnb is positive and exact", () => {
  expect(live.minBnb).toBe(unit / 1000n);
  expect(parseAuto([...args, "--min-bnb", ".02"]).minBnb).toBe(unit / 50n);
  for (const x of ["0", "-1", "1e-3", "NaN", "0.0000000000000000001", ""]) {
    expect(() => parseAuto([...args, "--min-bnb", x])).toThrow("--min-bnb");
  }
});

test("live checks dynamic gas reserve before mint, dry run warns and previews", async () => {
  for (const live of [true, false]) {
    const f = fixture();
    f.deps.bnbBalance = async () => unit / 500n;
    f.deps.gasPrice = async () => 1_000_000_000n;
    const summary = await f.run({ live });
    expect(f.events).toContainEqual(expect.objectContaining({ event: live ? "stop" : "warning",
      reason: "low_gas", balance: "0.002", floor: "0.003" }));
    expect(f.calls).toEqual(live ? [] : ["preview", "preview"]);
    expect(summary.entered).toBe(live ? 0 : 2);
  }
});

test("an unreadable gas price stops live before any entry (fail closed)", async () => {
  const f = fixture();
  f.deps.gasPrice = async () => { throw Error("offline"); };
  expect(await f.run()).toMatchObject({ reason: "gas_unknown", entered: 0 });
  expect(f.events.some(e => e.event === "sent")).toBe(false);
});

test("mid-run low gas preserves the claim sweep", async () => {
  const f = fixture();
  f.wins.add(0);
  let reads = 0;
  f.deps.bnbBalance = async () => ++reads <= 2 ? unit / 1000n : 0n;
  expect(await f.run()).toMatchObject({ reason: "low_gas", entered: 1, skipped: 0, totalClaimed: "2" });
  expect(f.events.filter(e => e.event === "sent").map(e => e.action)).toEqual(["mint", "claim"]);
});

test("three failed BNB reads stop live and warn in dry run", async () => {
  for (const live of [true, false]) {
    const f = fixture();
    const read = mock(async () => { throw Error("offline"); });
    f.deps.bnbBalance = read;
    const summary = await f.run({ live, maxRounds: 1 });
    expect(read).toHaveBeenCalledTimes(live ? 3 : 6);
    expect(f.events.find(e => e.reason === "gas_unknown").event).toBe(live ? "stop" : "warning");
    expect(summary.entered).toBe(live ? 0 : 1);
  }
});

test("expired session on preview never sends or counts a skip or loss", async () => {
  const f = fixture();
  f.deps.baw = async a => {
    f.calls.push(a[1]!);
    return a[1] === "status" ? { success: true, data: { status: "DISCONNECTED" } } : { success: false };
  };
  expect(await f.run()).toMatchObject({ reason: "session_expired", skipped: 0, lost: 0, entered: 0 });
  expect(f.calls).toEqual(["preview", "status"]);
  expect(f.events.find(e => e.event === "stop").message).toBe("Binance Agentic Wallet session ended; sign in again, then restart");
});

test("failed status check stops after a rejected preview but unknown sends require reconciliation", async () => {
  for (const unknown of [false, true]) {
    const f = fixture();
    const baw = f.deps.baw;
    const status = mock(async () => { throw Error("unavailable"); });
    f.deps.baw = async a => {
      if (a[1] === "status") return status();
      // Signed out: the preview itself fails. Unknown: the preview passes, then execute dies mid-call.
      if (a[1] === "preview") return unknown ? baw(a) : { success: false, error: { code: 401, message: "not signed in" } };
      throw Error("unknown");
    };
    expect(await f.run()).toMatchObject({ reason: unknown ? "unconfirmed" : "session_expired", skipped: 0 });
    expect(status).toHaveBeenCalledTimes(1);
    expect(f.events.some(e => e.event === "reconcile_required")).toBe(unknown);
  }
});

test("contract-level preview rejections do not trigger a session status check", async () => {
  const f = fixture();
  const status = mock(async () => ({ success: true, data: { status: "CONNECTED" } }));
  f.deps.baw = async a => {
    if (a[1] === "status") return status();
    return { success: false, error: { code: 351805, message: "execution reverted" } };
  };
  const result = await f.run({ maxRounds: 1 });
  expect(status).not.toHaveBeenCalled();
  expect(result.reason).not.toBe("session_expired");
});

test("auto quote sanitizes both copies of the outcome", async () => {
  const f = fixture();
  f.deps.outcomes = async () => ({ question: "", status: "live", resolvedAnswer: null,
    outcomes: [{ tokenId: "0", name: "X\u202e\nY" }] });
  await f.run({ live: false, maxRounds: 1 });
  expect(f.events.find(e => e.event === "quote")).toMatchObject({ outcome: "X Y", legs: [{ outcome: "X Y" }] });
});

test("errors printed by auto are sanitized", async () => {
  const f = fixture();
  f.deps.upcomingRounds = async () => { throw new Error("\u001b[31mevil\nfake line\u202e"); };
  const original = console.error;
  const seen: string[] = [];
  console.error = (...a: unknown[]) => { seen.push(a.map(String).join(" ")); };
  try { await f.run({ maxRounds: 1 }); } finally { console.error = original; }
  expect(seen.join("|")).toContain("evil fake line");
  expect(seen.join("|")).not.toMatch(/[\u001b\n\u202e]/);
});

const marketB = "0x2222222222222222222222222222222222222222";
const day = 86400;
const intent = { action: "mint", roundId: "10", market: marketB, stake: "1", requestId: "preview_123" } as const;

test("yesterday's lost round 10 does not block today's round 10 on another market", async () => {
  const f = seeded([{ ...prior, roundId: "10", settled: "lost" }], prior.raceEnd + day);
  f.rounds[0]!.roundId = 10;
  expect(await f.run({ maxRounds: 1 })).toMatchObject({ entered: 1 });
  expect(f.events.find(e => e.event === "round_selected")).toMatchObject({ roundId: "10", market: marketB });
  f.deps.journal.release();
  expect(fixture(f.dir).deps.journal.entered.map(r => [r.roundId, r.market])).toEqual([["10", wallet], ["10", marketB]]);
});

test("journal rejects duplicate markets even under different round IDs", () => {
  expect(() => seeded([prior, { ...prior, roundId: "10" }])).toThrow("Invalid Blitz journal");
  const j = seeded([prior]).deps.journal;
  expect(() => j.begin({ ...intent, market: wallet })).toThrow("already entered");
});

test("rejected mint, settlement and successful claim affect only the requested market", () => {
  const j = seeded([{ ...prior, roundId: "10" }]).deps.journal;
  j.begin(intent);
  j.finish("rejected");
  expect(j.entered.map(r => r.market)).toEqual([wallet]);
  j.begin(intent);
  j.broadcast("0x" + "a".repeat(64));
  j.finish("success");
  j.update(marketB, { settled: "lost" });
  expect(j.entered.map(r => r.settled)).toEqual([undefined, "lost"]);
  j.begin({ ...intent, action: "claim", market: wallet });
  j.broadcast("0x" + "b".repeat(64));
  j.finish("success");
  expect(j.entered.map(r => r.settled)).toEqual(["claimed", "lost"]);
});

test("a carried winner and a new winner sharing an ID are claimed and accounted separately", async () => {
  const f = seeded([{ ...prior, sessionAmount: String(unit) }]);
  const outcomes = f.deps.outcomes;
  f.deps.outcomes = async market => outcomes(market === wallet ? marketB : market);
  const baw = f.deps.baw;
  const targets: string[] = [];
  f.deps.baw = async args => {
    if (args[1] === "preview") targets.push(args[args.indexOf("--to") + 1]!);
    return baw(args);
  };
  f.wins.add(0);
  expect(await f.run({ maxRounds: 1 })).toMatchObject({ entered: 1, won: 1, totalClaimed: "2",
    carriedOver: [{ market: wallet, settled: "claimed" }] });
  expect(f.deps.journal.entered.map(r => [r.market, r.settled])).toEqual([[wallet, "claimed"], [marketB, "claimed"]]);
  expect(targets.sort()).toEqual([ROUTER, wallet, marketB].sort());
  expect(f.calls.filter(c => c === "execute")).toHaveLength(3);
});

function pruneFixture(entered: object[], send: object | null = null) {
  const dir = tempDir();
  const path = join(dir, base + ".json");
  writeFileSync(path, JSON.stringify({ entered, intent: send }), { mode: 0o600 });
  const open = (now = () => 7 * day + 51) => lockWallet(wallet, dir, true, undefined, undefined, undefined, now);
  return { dir, path, open };
}

test("startup prunes only losses and claims strictly older than a week and skips unchanged writes", () => {
  const entered = (["lost", "claimed", "lost", "claimed", "won", undefined] as const).map((settled, i) =>
    ({ ...prior, market: "0x" + String(i + 2).repeat(40), settled, raceEnd: [50, 50, 51, 52, 50, 50][i] }));
  const legacy = { market: wallet, roundId: "0", settled: "lost" };
  const { path, open } = pruneFixture([...entered, legacy]);
  const before = statSync(path).ino;
  open().release();
  const after = statSync(path).ino;
  expect(after).not.toBe(before);
  expect(JSON.parse(readFileSync(path, "utf8")).entered).toEqual([...entered.slice(2), legacy]);
  open().release();
  expect(statSync(path).ino).toBe(after);
});

for (const result of ["sending", "unconfirmed", "success"]) {
  test(`startup preserves the market referenced by a ${result} intent and defers pruning while unresolved`, () => {
    const { open } = pruneFixture([{ ...prior, settled: "lost" }, { ...prior, market: marketB, settled: "claimed" }],
      { ...intent, action: "claim", result, hash: "0x" + "a".repeat(64) });
    expect(open().entered.map(r => r.market)).toEqual(result === "success" ? [marketB] : [wallet, marketB]);
  });
}

test("startup refuses to prune after lock replacement", () => {
  const { dir, path, open } = pruneFixture([{ ...prior, settled: "lost" }]);
  const before = readFileSync(path, "utf8");
  expect(() => open(() => {
    writeFileSync(join(dir, base + ".lock"), "2147483647");
    return 8 * day;
  })).toThrow("busy");
  expect(readFileSync(path, "utf8")).toBe(before);
});

test("a round ID listed with two markets stays refused after one sibling drops out", async () => {
  const f = fixture();
  f.rounds[0]!.roundId = 5;
  f.rounds[1]!.roundId = 5;
  const all = [...f.rounds];
  let polls = 0;
  f.deps.upcomingRounds = async () => (polls++ === 0 ? all : all.slice(1));
  expect(await f.run({ maxRounds: 1 })).toMatchObject({ entered: 1, skipped: 1 });
  const selected = f.events.filter(e => e.event === "round_selected");
  expect(selected.map(e => e.market)).toEqual([all[2]!.marketAddress]);
  expect(f.events.find(e => e.event === "skipped")).toMatchObject({ roundId: "5", reason: "ambiguous round (one round ID, two markets)" });
});

test("the same market listed under two round IDs (any address case) is entered at most once", async () => {
  const f = fixture();
  const checksummed = getAddress("0xabcdefabcdefabcdefabcdefabcdefabcdefabcd");
  f.rounds[0]!.marketAddress = checksummed;
  f.rounds[1]!.marketAddress = checksummed.toLowerCase() as Address;
  expect(await f.run({ maxRounds: 2 })).toMatchObject({ entered: 2 });
  const selected = f.events.filter(e => e.event === "round_selected").map(e => e.market);
  expect(selected).toEqual([checksummed, f.rounds[2]!.marketAddress]);
});

test("reconciling an unresolved send keeps its round when another market reuses the round ID", async () => {
  const dir = tempDir();
  const path = join(dir, base + ".json");
  const old = { ...prior, roundId: "10", settled: "lost" as const, raceEnd: 50 };
  writeFileSync(path, JSON.stringify({ entered: [old],
    intent: { ...intent, roundId: "10", market: wallet, result: "sending" } }), { mode: 0o600 });
  expect(() => fixture(dir, false, 8 * day)).toThrow("Unresolved mint");
  writeFileSync(join(dir, base + ".lock"), "2147483647");
  expect(JSON.parse(readFileSync(path, "utf8")).entered).toEqual([old]);
  const f = fixture(dir, true, 8 * day);
  expect(f.deps.journal.entered).toEqual([old]);
  f.rounds[0]!.roundId = 10;
  expect(await f.run({ maxRounds: 1 })).toMatchObject({ entered: 1 });
  expect(f.deps.journal.entered.map(r => [r.roundId, r.market])).toEqual([["10", wallet], ["10", f.rounds[0]!.marketAddress]]);
});

const timing = { tradingStart: 100, raceStart: 110, tradingEnd: 110, raceEnd: 130 };
for (const rise of [5, 10]) {
  test(`Blitz derives the cutoff from a rise at +${rise}s`, () => {
    const round = rise === 5 ? { ...timing, raceStart: 109, tradingEnd: 112 } : timing;
    const { basePrice, baseEnd } = blitzSchedule(round, probes(round, rise));
    expect(basePrice).toBe(unit / 10n);
    expect(baseEnd).toBe(100 + rise);
    expect(blitzWindow(round, baseEnd)).toMatchObject({
      entryStart: 100, entryEnd: 99 + rise, usable: true, hasLive: rise === 5,
    });
  });
}

test("Blitz rejects invalid timestamps and incomplete or untrusted clocks", () => {
  expect(() => blitzWindow({ tradingStart: 100, tradingEnd: 110, raceEnd: 130 }, 105)).toThrow("raceStart");
  for (const raceStart of [100, 107.5, 113, NaN]) {
    expect(() => blitzWindow({ ...timing, raceStart }, 105)).toThrow("raceStart");
  }
  const flat = probes(timing);
  const last = flat.length - 1; // index 0 is the second before trading opens, last is the race's last second
  for (const index of [0, 1, 4, 10, last]) {
    expect(() => blitzSchedule(timing, flat.filter((_, i) => i !== index))).toThrow("missing");
    expect(() => blitzSchedule(timing, flat.map((p, i) => i === index ? { ...p, price: 0n } : p))).toThrow("non-positive");
  }
  flat[4]!.price--;
  expect(() => blitzSchedule(timing, flat)).toThrow("fell");
  flat[4]!.price++;
  const finalPrice = flat[last]!.price;
  flat[last]!.price = flat[1]!.price;
  expect(() => blitzSchedule(timing, flat)).toThrow("ignored");
  flat[last]!.price = flat[1]!.price - 1n; // lower at the end: also untrustworthy
  expect(() => blitzSchedule(timing, flat)).toThrow("ignored");
  flat[last]!.price = finalPrice;
});

test("Blitz refuses a round that already opens above the price before it", () => {
  // Every trading second at a premium that rises later, but the second before opening is cheaper.
  const premiumOpen = probes(timing, 0).map((p, i) => i === 0 ? p : { ...p, price: p.price + (p.t >= 105 ? 10n ** 16n : 0n) });
  expect(() => blitzSchedule(timing, premiumOpen)).toThrow("cannot identify the base price");
});

test("auto skips an RPC error and uses the next round", async () => {
  const f = fixture();
  f.deps.priceSchedule = async (market, _, r) => {
    if (market === f.rounds[0]!.marketAddress) throw Error("unsupported");
    return probes(r);
  };
  await f.run({ maxRounds: 1 });
  expect(f.events.find(e => e.event === "skipped").reason).toContain("block overrides");
  expect(f.events.find(e => e.event === "quote")).toMatchObject({ roundId: "1", baseEnd: 67 });
});

test("auto distinguishes missing raceStart from an empty base-price window", async () => {
  const f = fixture();
  Object.assign(f.rounds[0]!, { raceStart: undefined });
  f.deps.priceSchedule = async (m, _, r) => probes(r, m === f.rounds[1]!.marketAddress ? 1 : 10);
  await f.run({ maxRounds: 1 });
  expect(f.events.filter(e => e.event === "skipped").map(e => e.reason))
    .toEqual(["Invalid Blitz round", "no base-price window"]);
});

test("auto skips a clean preview at the exclusive cutoff and omits seeds for partial coverage", async () => {
  const f = fixture();
  const { baw, outcomes } = f.deps;
  f.deps.priceSchedule = async (_, __, r) => probes(r, 5);
  f.deps.outcomes = async m => ({ ...(await outcomes(m))!, outcomes: options });
  for (const r of f.rounds) {
    r.raceStart = r.tradingStart + 7;
    r.tradingEnd = r.tradingStart + 12;
    r.raceEnd = r.tradingStart + 42;
  }
  f.deps.baw = async args => {
    if (args[1] === "preview") await f.deps.sleep(5000);
    return baw(args);
  };
  await f.run();
  expect(f.calls).toEqual(["preview", "preview", "preview"]);
  expect(f.events.find(e => e.event === "preview")).toMatchObject({ time: 25, clean: false });
  expect(f.events.find(e => e.event === "quote")).not.toHaveProperty("seeds");
});

test("auto measures the winning mint and broadcast before waiting for the receipt", async () => {
  const f = fixture();
  const { baw, nowMs, sleep } = f.deps;
  const times: number[] = [];
  f.deps.baw = async args => {
    times.push(nowMs());
    await sleep(args[1] === "preview" ? 1250 : 450);
    return baw(args);
  };
  f.deps.autoReceipt = async () => { await sleep(3000); return "success"; };
  await f.run({ maxRounds: 1 });
  expect(times).toEqual([20000, 21250]);
  expect(f.events.find(e => e.event === "sent")).toMatchObject({
    action: "mint", previewMs: 1250, executeMs: 450, broadcastAt: 1.7, previews: 1,
  });
});

test("auto rejects a clean mint if recording intent consumes the last millisecond", async () => {
  const f = fixture();
  f.deps.upcomingRounds = async () => f.rounds.slice(0, 1);
  const { baw, sleep, journal } = f.deps;
  f.deps.baw = async args => {
    if (args[1] === "preview") await sleep(8999);
    return baw(args);
  };
  const begin = journal.begin;
  journal.begin = (...args) => {
    begin(...args);
    void sleep(1);
  };
  const finish = mock(journal.finish);
  journal.finish = finish;
  expect(await f.run()).toMatchObject({ entered: 0, skipped: 1 });
  expect(f.calls).toEqual(["preview"]);
  expect(finish).toHaveBeenCalledWith("rejected");
});

for (const failure of ["rejected", "timed out"]) {
  test(`auto checks wallet status once after a ${failure} preview, then executes the next clean one`, async () => {
    const f = fixture();
    const { baw } = f.deps;
    let previews = 0, checks = 0;
    f.deps.baw = async (a, timeout) => {
      if (a[1] === "preview") {
        expect(timeout).toBe(5000);
        if (++previews === 1) {
          if (failure === "timed out") throw new Error("preview timed out");
          return { success: false, error: { code: 401 } };
        }
      } else if (a[1] === "execute") expect(timeout).toBeUndefined();
      else if (a[1] === "status") checks++;
      return baw(a);
    };
    expect(await f.run({ maxRounds: 1 })).toMatchObject({ entered: 1 });
    expect(previews).toBe(2);
    expect(checks).toBe(1);
    expect(f.calls).toEqual(["preview", "execute"]);
  });
}

test("a preview that times out ends the round's attempt without a second preview", async () => {
  const f = fixture();
  f.deps.upcomingRounds = async () => f.rounds.slice(0, 1);
  let previews = 0;
  f.deps.baw = async a => {
    if (a[1] === "preview") previews++;
    throw new Error("baw preview timed out after 5000ms");
  };
  expect(await f.run()).toMatchObject({ entered: 0 });
  expect(previews).toBe(1);
});

test("parseAuto no longer accepts the fast-send flags", () => {
  for (const flag of ["--fast", "--no-fast"]) expect(() => parseAuto([...args, flag])).toThrow();
});

test("auto gets a fresh clean preview per attempt and stops at three pre-broadcast rejections", async () => {
  const f = fixture();
  f.deps.upcomingRounds = async () => f.rounds.slice(0, 1);
  const { baw } = f.deps;
  f.deps.baw = async a => {
    const response = await baw(a);
    return a[1] === "execute" ? { success: false, error: { code: 351802 } } : response;
  };
  expect(await f.run()).toMatchObject({ entered: 0, skipped: 1 });
  expect(f.calls).toEqual(Array(3).fill(["preview", "execute"]).flat());
  expect(f.events.find(e => e.event === "skipped").reason).toBe("three executes rejected before broadcast");
});

for (const delay of [3999, 4500]) {
  test(`auto premium round with Live phase and a clean preview at +${delay}ms`, async () => {
    const f = fixture();
    const r = f.rounds[0]!;
    const t = r.tradingStart;
    Object.assign(r, { raceStart: t + 7, tradingEnd: t + 12, raceEnd: t + 42 });
    f.deps.upcomingRounds = async () => [r];
    f.deps.priceSchedule = async (_, __, round) => probes(round, 5);
    const { baw, nowMs, sleep } = f.deps;
    const starts: number[] = [], executes: number[] = [];
    f.deps.baw = async a => {
      if (a[1] === "preview") {
        starts.push(nowMs());
        await sleep(delay);
      }
      if (a[1] === "execute") executes.push(nowMs());
      return baw(a);
    };
    const summary = await f.run({ maxRounds: 1 });
    expect(starts).toEqual([t * 1000]);
    expect(f.events.find(e => e.event === "quote").baseEnd).toBe(t + 5);
    expect(executes).toEqual(delay < 4000 ? [t * 1000 + delay] : []);
    if (delay >= 4000) {
      expect(summary).toMatchObject({ entered: 0, skipped: 1 });
      expect(f.events.find(e => e.event === "skipped").reason).toBe("no clean preview before the cutoff");
    }
  });
}

test("auto skips a round when the wait for the open block resumes past entryEnd", async () => {
  const f = fixture();
  const { sleep, nowMs, baw } = f.deps;
  const calls: string[] = [];
  let jumped = false;
  // The first block poll oversleeps by 10 s, past this round's entryEnd.
  f.deps.sleep = ms => sleep(ms + (!jumped && ms === 100 && (jumped = true) ? 10_000 : 0));
  f.deps.baw = async (args, timeout) => {
    calls.push(args[1] + "@" + nowMs());
    return baw(args, timeout);
  };
  // A skipped round doesn't count toward maxRounds. Let the next one finish normally.
  await f.run({ maxRounds: 1 });
  expect(calls).toEqual(["preview@57000", "execute@57000"]);
  expect(f.events.some(e => e.event === "preview" && !e.clean && e.message === "no block after the open before the cutoff")).toBe(true);
});

test("auto previews the exact mint once; a failed preview skips the round", async () => {
  const f = fixture();
  const { baw, nowMs } = f.deps;
  const failed = new Set<string>();
  const inputs: string[] = [];
  f.deps.baw = async args => {
    if (args[1] === "preview") {
      const data = args.at(-1)!;
      inputs.push(data);
      // Binance's node is a moment behind the block the skill saw at the open.
      if (nowMs() < f.rounds[0]!.tradingStart * 1000 + 200) failed.add(data);
      if (failed.has(data)) return { success: false, error: { code: 351805 } };
    }
    return baw(args);
  };
  expect(await f.run({ maxRounds: 1 })).toMatchObject({ entered: 1, skipped: 1 });
  expect(failed.size).toBe(1);
  // One preview per round: round 0's failed preview, then round 1's clean one.
  expect(inputs.length).toBe(2);
  expect(f.calls).toEqual(["preview", "execute"]);
});

test("a winner that is not one of the outcomes (a tie) leaves the round pending, never lost", async () => {
  const f = fixture();
  const outcomes = f.deps.outcomes;
  f.deps.outcomes = async m => { const r = await outcomes(m); return r && { ...r, resolvedAnswer: r.status === "finalised" ? "3" : r.resolvedAnswer }; };
  const summary = await f.run({ maxRounds: 1 });
  expect(summary.lost).toBe(0);
  expect(summary.pending).toHaveLength(1);
  expect(f.events.find(e => e.event === "settled")).toBeUndefined();
});

test("live auto needs the user's auto-send limits; a dry run only warns", async () => {
  for (const limits of [null, { autoSend: false, perTrade: unit, dailySpend: unit, dailyLoss: unit, updatedAt: "" }]) {
    const f = fixture();
    f.deps.limits = memoryLimits(limits).deps;
    expect(await f.run()).toMatchObject({ entered: 0, reason: "limits" });
    expect(f.calls).toEqual([]);
    expect(f.events.find(e => e.event === "stop").message).toContain("Only the user can change this");
    const dry = fixture();
    dry.deps.limits = memoryLimits(limits).deps;
    await dry.run(parseAuto(args));
    expect(dry.events.some(e => e.event === "warning" && e.reason === "limits")).toBe(true);
  }
});

test("auto records today's spending and returns, and stops at the daily loss limit", async () => {
  const f = fixture();
  const { state, deps } = memoryLimits({ autoSend: true, perTrade: unit, dailySpend: 10n * unit, dailyLoss: unit, updatedAt: "" });
  f.deps.limits = deps;
  const summary = await f.run({ maxRounds: 3, budget: 3n * unit });
  expect(summary).toMatchObject({ entered: 1, reason: "limits" });
  expect(state.usage.spent).toBe(unit);
  expect(f.events.find(e => e.event === "stop").message).toContain("daily loss limit of 1 USDT");

  const won = fixture();
  const usage = memoryLimits();
  won.deps.limits = usage.deps;
  won.wins.add(0);
  await won.run({ maxRounds: 1 });
  expect(usage.state.usage).toMatchObject({ spent: unit, returned: 2n * unit });
});

test("auto stops when the Router allowance is above what the rest of the session can stake", async () => {
  const f = fixture();
  f.deps.allowance = async () => 3n * unit;
  expect(await f.run({ maxRounds: 2 })).toMatchObject({ entered: 0, reason: "allowance_above_cap" });
  expect(f.calls).toEqual([]);
  const stop = f.events.find(e => e.event === "stop");
  expect(stop.command).toBe("bun scripts/baw-42.ts approve 2");
  expect(stop.message).toContain("rounds left × round cost");
});

test("take profit and the time limit end a session before the next round", async () => {
  const f = fixture();
  f.wins.add(0);
  const profit = await f.run({ ...parseAuto([...args, "--take-profit", "0.5", "--live", "--confirm-budget", "3"]), maxRounds: 5 });
  expect(profit).toMatchObject({ won: 1, reason: "take profit" });
  expect(f.events.find(e => e.event === "start")).toMatchObject({ takeProfit: "0.5" });

  const t = fixture();
  const timed = await t.run({ ...parseAuto([...args, "--max-minutes", "1", "--live", "--confirm-budget", "3"]), maxRounds: 8, maxLosses: 8, budget: 8n * unit });
  expect(timed.reason).toBe("time limit");
  expect(timed.entered).toBeLessThan(8);
  expect(() => parseAuto([...args, "--take-profit", "0"])).toThrow("--take-profit");
  expect(() => parseAuto([...args, "--max-minutes", "0"])).toThrow("positive integer");
});

test("auto skips a round whose API trading window disagrees with the chain", async () => {
  const f = fixture();
  const { outcomes } = f.deps;
  f.deps.outcomes = async (m, deadline) => {
    const r = f.rounds.find(x => x.marketAddress === m)!;
    const o = await outcomes(m, deadline);
    return o && { ...o, timestampStart: r.roundId === 0 ? r.tradingStart + 1 : r.tradingStart, timestampEnd: r.tradingEnd };
  };
  expect(await f.run({ maxRounds: 1 })).toMatchObject({ entered: 1, skipped: 1 });
  expect(f.events.find(e => e.event === "skipped").reason).toContain("disagree");
});
