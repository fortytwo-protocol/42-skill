import { expect, test } from "bun:test";
import { decodeFunctionData, erc20Abi, parseAbiParameters, encodeAbiParameters } from "viem";
import { marketAbi, routerV2Abi } from "../references/abis.ts";
import { loadIntegrator } from "./integrator.ts";
import { decimal, positionLines, claimCandidates, safeLines } from "./lib/baw42-core.ts";
import {
  ROUTER, USDT, addr, approveSellCalldata, approveUsdtCalldata, assertSupportedMarketVersion, claimCalldata,
  cleanPreview, previewClaimPayment, minimumOut, mintCalldata, multiMintCalldata, multiSellCalldata, parseSlippage, parseTokenId, sellCalldata, smartEps, validateRpcUrl, type PreviewExpectation,
} from "./lib/baw42-core.ts";

const wallet = "0x1111111111111111111111111111111111111111";
const market = "0x2222222222222222222222222222222222222222";
const mint: PreviewExpectation = { wallet, to: ROUTER, maxUsdtOut: 10n ** 18n };
const claim: PreviewExpectation = { wallet, to: market, maxUsdtOut: 0n, claimToken: 1n };
const debit = { owner: wallet, contractAddress: USDT, change: -1 };
const simulation = {
  simulationCode: "000000000",
  balanceChanges: [debit],
  allowanceChanges: [{ preAmount: 10000, postAmount: 0 }],
  authorityChanges: [],
};
const data = {
  requestId: "preview_123",
  simulationResult: simulation,
  risks: { riskDetails: [], addresses: {} },
  requireConfirmation: false,
  parsedTx: { contractAddress: ROUTER },
};
const preview = { success: true, data };

test("only V2 markets are supported", () => {
  assertSupportedMarketVersion(2, market);
  assertSupportedMarketVersion(2n, market);
  for (const version of [0, 1, 3, 3n]) {
    expect(() => assertSupportedMarketVersion(version, market)).toThrow("unsupported market version");
  }
});

for (const [label, risks] of [
  ["missing risks", undefined],
  ["null risks", null],
  ["array risks", []],
  ["missing riskDetails", { addresses: {} }],
  ["non-array riskDetails", { addresses: {}, riskDetails: {} }],
  ["missing addresses", { riskDetails: [] }],
  ["null addresses", { riskDetails: [], addresses: null }],
  ["array addresses", { riskDetails: [], addresses: [] }],
  ["non-plain addresses", { riskDetails: [], addresses: new Map() }],
] as const) {
  test(`rejects ${label}`, () => {
    expect(cleanPreview({ ...preview, data: { ...data, risks } }, mint)).toContain("no risk assessment");
  });
}

test("accepts a clean mint and the inclusive 0.01% margin", () => {
  expect(cleanPreview(preview, mint)).toBeNull();
  const simulationResult = { ...simulation, balanceChanges: [{ ...debit, change: -1000100000000000000 }] };
  expect(cleanPreview({ success: true, data: { ...data, simulationResult } }, mint)).toBeNull();
});

test("requires literal success", () => {
  expect(cleanPreview({ ...preview, success: 1 }, mint)).toContain("preview error");
});

for (const [label, patch, reason] of [
  ["bad ID", { requestId: "bad id!!" }, "requestId"],
  ["missing ID", { requestId: undefined }, "requestId"],
  ["risk details", { risks: { ...data.risks, riskDetails: [{}] } }, "risks:"],
  ["address risk", { risks: { ...data.risks, addresses: { [market]: {} } } }, "address risks"],
  ["confirmation", { requireConfirmation: true }, "requires confirmation"],
  ["missing confirmation flag", { requireConfirmation: undefined }, "requires confirmation"],
  ["missing parsedTx", { parsedTx: undefined }, "preview targets"],
  ["non-string target", { parsedTx: { contractAddress: 42 } }, "preview targets"],
  ["malformed target", { parsedTx: { contractAddress: "0x123" } }, "preview targets"],
  ["wrong target", { parsedTx: { contractAddress: market } }, "preview targets"],
] as const) {
  test("rejects " + label, () => {
    expect(cleanPreview({ success: true, data: { ...data, ...patch } }, mint)).toContain(reason);
  });
}

for (const [label, patch, reason] of [
  ["failed simulation", { simulationCode: "000000001" }, "simulation 000000001"],
  ["missing balances", { balanceChanges: undefined }, "missing balance"],
  ["missing allowances", { allowanceChanges: undefined }, "missing balance"],
  ["missing authorities", { authorityChanges: undefined }, "missing balance"],
  ["invalid owner", { balanceChanges: [{ ...debit, owner: "0x123" }] }, "unreadable balance change"],
  ["invalid token", { balanceChanges: [{ ...debit, contractAddress: null }] }, "unreadable balance change"],
  ["unreadable debit", { balanceChanges: [{ ...debit, change: "?" }] }, "unreadable"],
  ["other token debit", { balanceChanges: [debit, { ...debit, contractAddress: market }] }, "other than USDT"],
  ["aggregate overspend", { balanceChanges: [debit, { ...debit, change: -2 }] }, "more than"],
  ["zero spend mint", { balanceChanges: [{ ...debit, change: 0 }] }, "no USDT"],
  ["allowance increase", { allowanceChanges: [{ preAmount: 0, postAmount: 1 }] }, "raises an allowance"],
  ["authority change", { authorityChanges: [{}] }, "changes wallet authority"],
] as const) {
  test("rejects " + label, () => {
    const simulationResult = { ...simulation, ...patch };
    expect(cleanPreview({ success: true, data: { ...data, simulationResult } }, mint)).toContain(reason);
  });
}

function checkBalance(change: unknown, intent: PreviewExpectation) {
  const parsedTx = { contractAddress: intent.to };
  const simulationResult = { ...simulation, balanceChanges: [{ ...debit, change }], allowanceChanges: [] };
  return cleanPreview({ success: true, data: { ...data, parsedTx, simulationResult } }, intent);
}

const invalidAmounts = [
  null, undefined, "", "  ", false, true, [], {}, NaN, Infinity, -Infinity,
  "1e3", "0x10", " 1", "1e18", "-0.9998500000000000000", 1e-19, "-0." + "0".repeat(400) + "1",
];

test("mint and claim reject unreadable balance amounts", () => {
  for (const change of invalidAmounts) {
    for (const intent of [mint, claim]) {
      expect(checkBalance(change, intent)).toContain("unreadable balance change");
    }
  }
});

test("other tokens use only the sign, even beyond USDT precision", () => {
  for (const change of ["-0.0000000000000000001", -Number.MIN_VALUE, "-0.00", "0.0000000000000000001"]) {
    const balanceChanges = [debit, { ...debit, contractAddress: market, change }];
    const simulationResult = { ...simulation, balanceChanges };
    const result = cleanPreview({ ...preview, data: { ...data, simulationResult } }, mint);
    if (Number(change) < 0) expect(result).toContain("other than USDT");
    else expect(result).toBeNull();
  }
});

test("allowances require readable non-negative amounts", () => {
  for (const field of ["preAmount", "postAmount"]) {
    for (const value of [...invalidAmounts, -1, "-0.1"]) {
      const allowanceChanges = [{ ...simulation.allowanceChanges[0], [field]: value }];
      const simulationResult = { ...simulation, allowanceChanges };
      expect(cleanPreview({ ...preview, data: { ...data, simulationResult } }, mint)).toContain("unreadable allowance change");
    }
  }
});

test("accepts plain decimal strings for balances and allowances", () => {
  const balanceChanges = [{ ...debit, change: "-0.5" }];
  const allowanceChanges = [{ preAmount: "10000", postAmount: "0.5" }];
  const simulationResult = { ...simulation, balanceChanges, allowanceChanges };
  expect(cleanPreview({ ...preview, data: { ...data, simulationResult } }, mint)).toBeNull();
});

test("claims may receive USDT but cannot spend even one unit", () => {
  expect(checkBalance(100, claim)).toBeNull();
  expect(checkBalance(-1, claim)).toContain("more than");
});

const amount = 10n ** 19n;
const tokenId = 7n;
const quote = 12345n;
const minOut = minimumOut(quote, parseSlippage("5", 10));

test("pins Router and USDT addresses", () => {
  expect(ROUTER).toBe("0x888888886619275d33c00D3BC62DF94D700DCD42");
  expect(USDT).toBe("0x55d398326f99059fF775485246999027B3197955");
});

test("smartEps covers tiny, normal and large trades", () => {
  expect(smartEps(1)).toBe(200000000000000000n);
  expect(smartEps(10)).toBe(1000000000000000n);
  expect(smartEps(10000)).toBe(10n ** 18n / 10000n);
});

test("1 USDT buy encodes tiny trade epsilon and no integrator by default", () => {
  const input = mintCalldata(market, wallet, tokenId, 10n ** 18n, quote, minOut, 1, loadIntegrator({}));
  const decoded = decodeFunctionData({ abi: routerV2Abi, data: input });
  if (decoded.functionName !== "swap") throw new Error("expected swap");
  expect(decoded.args[3].minOutOrMaxIn).toBe(quote * 95n / 100n);
  const [, , , , , guess, integrator, fee] = decoded.args;
  expect(guess).toBe(encodeAbiParameters(parseAbiParameters("uint256, uint256, uint256"), [
    quote, 50n, 200000000000000000n,
  ]));
  expect(integrator).toBe("0x0000000000000000000000000000000000000000");
  expect(fee).toBe(0n);
});

for (const [label, env] of [
  ["default", {}],
  ["override", { INTEGRATOR_ADDRESS: "0x3333333333333333333333333333333333333333", INTEGRATOR_FEE_BPS: "75" }],
] as const) {
  const config = loadIntegrator(env);
  for (const isMint of [true, false]) {
    test((isMint ? "buy" : "sell") + " with " + label + " integrator", () => {
      const input = isMint
        ? mintCalldata(market, wallet, tokenId, amount, quote, minOut, 10, config)
        : sellCalldata(market, wallet, tokenId, amount, minOut, config);
      const guess = encodeAbiParameters(parseAbiParameters("uint256, uint256, uint256"), [quote, 50n, 10n ** 15n]);
      expect(decodeFunctionData({ abi: routerV2Abi, data: input })).toEqual({
        functionName: "swap",
        args: [
          market, wallet, tokenId,
          { isMint, isExactIn: true, amount, minOutOrMaxIn: 11727n },
          "0x", isMint ? guess : "0x", config.integratorAddress, config.integratorFeeBps,
        ],
      });
    });
  }
}

test("approvals grant the Router exactly the requested amount", () => {
  expect(decodeFunctionData({ abi: erc20Abi, data: approveUsdtCalldata(amount) })).toEqual({
    functionName: "approve", args: [ROUTER, amount],
  });
  expect(decodeFunctionData({ abi: marketAbi, data: approveSellCalldata(tokenId, amount) })).toEqual({
    functionName: "approve", args: [ROUTER, tokenId, amount],
  });
});

test("claim pays the wallet for the specified holding", () => {
  expect(decodeFunctionData({ abi: marketAbi, data: claimCalldata(wallet, tokenId, amount) })).toEqual({
    functionName: "claim", args: [wallet, [tokenId], [amount]],
  });
});

test("slippage uses basis points and rounds minimum output down", () => {
  expect(parseSlippage(undefined, 5)).toBe(500n);
  expect(parseSlippage("1.25", 5)).toBe(125n);
  expect(minOut).toBe(11727n);
  for (const raw of ["0", "50", "-1", "NaN"]) {
    expect(() => parseSlippage(raw, 5)).toThrow("slippage");
  }
});

test("rejects fractional token IDs and invalid addresses", () => {
  expect(() => parseTokenId("1.1")).toThrow("tokenId");
  expect(() => addr("0x123", "market")).toThrow("invalid market");
});

test("claims require a positive USDT credit to this wallet", () => {
  const credit = { ...debit, change: "1" };
  for (const balanceChanges of [[], [{ ...credit, owner: market }], [{ ...credit, contractAddress: market }], [{ ...credit, change: 0 }]]) {
    const simulationResult = { ...simulation, balanceChanges };
    const parsedTx = { contractAddress: market };
    expect(cleanPreview({ success: true, data: { ...data, parsedTx, simulationResult } }, claim))
      .toBe("simulation shows no USDT paid to the wallet");
  }
  for (const credit of [1, "1", "2.4171", 2417100000000000000]) expect(checkBalance(credit, claim)).toBeNull();
  expect(checkBalance("0", claim)).toContain("no USDT paid");
});

test("allowances compare exact raw and human amounts", () => {
  for (const [preAmount, postAmount, increases] of [
    ["9007199254740992", "9007199254740993", true],
    ["5", "4000000000000000000", true],
    [5, 4, false],
    ["5", "4.0", false],
    [5000000000000000000, 4000000000000000000, false],
    ["1", "0", false],
    ["0", "0.000001", true],
  ] as const) {
    const simulationResult = { ...simulation, allowanceChanges: [{ preAmount, postAmount }] };
    const result = cleanPreview({ ...preview, data: { ...data, simulationResult } }, mint);
    if (increases) expect(result).toContain("raises an allowance");
    else expect(result).toBeNull();
  }
});

test("an allowance's units never decide how a debit is read", () => {
  function check(change: unknown, allowanceChanges: unknown[]) {
    const simulationResult = { ...simulation, allowanceChanges, balanceChanges: [{ ...debit, change }] };
    return cleanPreview({ ...preview, data: { ...data, simulationResult } }, mint);
  }
  const rawAllowance = [{ preAmount: 1000000000000000000, postAmount: 500000000000000000 }];
  expect(check("-0.5", rawAllowance)).toBeNull(); // 0.5 USDT, within the 1 USDT stake
  expect(check(-2, rawAllowance)).toContain("more than"); // could be 2 USDT
  // Review case: a large unrelated allowance must not turn "-2" into 2 wei
  expect(check("-2", [{ preAmount: "1000000000", postAmount: "0" }])).toContain("more than");
});

test("each allowance entry is read in one format", () => {
  function check(preAmount: unknown, postAmount: unknown) {
    const simulationResult = { ...simulation, allowanceChanges: [{ preAmount, postAmount }] };
    return cleanPreview({ ...preview, data: { ...data, simulationResult } }, mint);
  }
  expect(check("5", "4")).toBeNull(); // decrease under both readings
  expect(check("5", "4000000000000000000")).toContain("raises an allowance"); // raw: 5 wei -> 4 USDT
  expect(check("5", "4.0")).toBeNull(); // human: 5 -> 4 USDT
  expect(check("0.5", "1000000000000000000")).toContain("inconsistent amount units");
});

test("one USDT mint checks raw, decimal and ambiguous whole-token spends", () => {
  for (const change of [-999850000000000000, "-999850000000000000", "-0.99985", -0.99985, "-1.0001",
    -1, -1000000000, -1e-18, "-0.000000000000000001"]) {
    expect(checkBalance(change, mint)).toBeNull();
  }
  for (const change of [-1000200000000000000, "-1.5", -1.5, -2, "-50", -50, -999999999, "-1.000100000000000001"]) {
    expect(checkBalance(change, mint)).toContain("more than");
  }
});

test("aggregate spend is exact at the 0.01% margin", () => {
  const intent = { ...mint, maxUsdtOut: 10n ** 18n };
  expect(checkBalance("-1000100000000000000", intent)).toBeNull();
  expect(checkBalance(-1e18, intent)).toBeNull();
  const balanceChanges = [{ ...debit, change: "-1000100000000000000" }, { ...debit, change: "-1" }];
  const simulationResult = { ...simulation, balanceChanges };
  expect(cleanPreview({ ...preview, data: { ...data, simulationResult } }, intent)).toContain("more than");
});

test("claims allow only the target market burn, never native BNB", () => {
  function check(contractAddress: string, intent: PreviewExpectation) {
    const balanceChanges = [{ ...debit, change: intent === claim ? 1 : -1 }, { ...debit, contractAddress, tokenId: "1" }];
    const parsedTx = { contractAddress: intent.to };
    return cleanPreview({ ...preview, data: { ...data, parsedTx, simulationResult: { ...simulation, balanceChanges } } }, intent);
  }
  expect(check(market, claim)).toBeNull();
  const burn = (tokenId: unknown) => cleanPreview({ ...preview, data: { ...data, parsedTx: { contractAddress: market },
    simulationResult: { ...simulation, balanceChanges: [{ ...debit, change: 1 }, { ...debit, contractAddress: market, change: -1, tokenId }] } } }, claim);
  expect(burn(null)).toBeNull();
  expect(burn(1)).toBeNull();
  expect(burn("2")).toContain("other than USDT");
  expect(burn(2)).toContain("other than USDT");
  expect(check(ROUTER, claim)).toContain("other than USDT");
  expect(check(market, mint)).toContain("other than USDT");
  for (const intent of [claim, mint]) expect(check("0x" + "e".repeat(40), intent)).toContain("native BNB");
});

test("claims use the smallest plausible credit with an inclusive 0.01% margin", () => {
  const intent = { ...claim, minUsdtIn: 10n ** 18n };
  for (const credit of ["0.000000000000000001", "0.999899999999999999", 1, "1", 1e-18]) {
    expect(checkBalance(credit, intent)).toContain("below");
  }
  for (const credit of ["0.9999", "1000000000000000000", "1.0", 1e18]) expect(checkBalance(credit, intent)).toBeNull();
});

test("both optional transaction values must independently be zero", () => {
  expect(cleanPreview(preview, mint)).toBeNull();
  for (const value of [0, "0", "0.00"]) {
    expect(cleanPreview({ ...preview, data: { ...data, value, parsedTx: { ...data.parsedTx, value } } }, mint)).toBeNull();
  }
  for (const value of ["1", 1, null, undefined, "", false, "?", -1e-18]) {
    expect(cleanPreview({ ...preview, data: { ...data, value, parsedTx: { ...data.parsedTx, value: 0 } } }, mint)).toContain("value");
    expect(cleanPreview({ ...preview, data: { ...data, value: 0, parsedTx: { ...data.parsedTx, value } } }, mint)).toContain("value");
  }
});

test("numeric exponents preserve raw integers and exact small decimals", () => {
  expect(checkBalance(1e21, { ...claim, minUsdtIn: 10n ** 21n })).toBeNull();
  expect(checkBalance(-1e21, mint)).toContain("more than");
  expect(checkBalance(-1.25e-7, { ...mint, maxUsdtOut: 125000000000n })).toBeNull();
  expect(checkBalance(-1.25e-7, { ...mint, maxUsdtOut: 124000000000n })).toContain("more than");
  for (const value of ["1e+21", "1e-7", 1e-19]) expect(checkBalance(value, claim)).toContain("unreadable");
});

test("RPC requires HTTPS except for local nodes", () => {
  for (const url of ["https://node.example/api", "http://localhost:8545/", "http://127.0.0.1/"]) {
    expect(validateRpcUrl(url)).toBe(url);
  }
  for (const url of ["", "https://", "https:example.org", "http://node.example", "http://127.1", "http://localhost.evil", "http://localhost@evil", "ws://localhost"]) {
    expect(() => validateRpcUrl(url)).toThrow("BSC_RPC");
  }
});

test("atomic mint preserves each exact swap and leaves single calldata unchanged", () => {
  const config = loadIntegrator({ INTEGRATOR_ADDRESS: "0x3333333333333333333333333333333333333333", INTEGRATOR_FEE_BPS: "73" });
  const unit = 10n ** 18n;
  const legs = [{ token: 1n, stake: 2n * unit, otOut: 100n, minOut: 90n },
    { token: 4n, stake: unit / 2n, otOut: 30n, minOut: 27n }];
  expect(multiMintCalldata(market, wallet, legs.slice(0, 1), config))
    .toBe(mintCalldata(market, wallet, 1n, 2n * unit, 100n, 90n, 2, config));
  const decoded = decodeFunctionData({ abi: routerV2Abi, data: multiMintCalldata(market, wallet, legs, config) });
  if (decoded.functionName !== "multicall") throw new Error("expected multicall");
  expect(decoded.args[0]).toHaveLength(2);
  decoded.args[0].forEach(({ allowFailure, callData }, i) => {
    expect(allowFailure).toBe(false);
    const swap = decodeFunctionData({ abi: routerV2Abi, data: callData });
    if (swap.functionName !== "swap") throw new Error("expected swap");
    const leg = legs[i]!;
    expect(swap.args).toEqual([market, wallet, leg.token,
      { isMint: true, isExactIn: true, amount: leg.stake, minOutOrMaxIn: leg.minOut },
      "0x", expect.any(String), config.integratorAddress, config.integratorFeeBps]);
  });
});

test("atomic sell preserves each exact swap and leaves single calldata unchanged", () => {
  const config = loadIntegrator({ INTEGRATOR_ADDRESS: "0x3333333333333333333333333333333333333333", INTEGRATOR_FEE_BPS: "73" });
  const unit = 10n ** 18n;
  const legs = [{ token: 1n, amount: 2n * unit, minOut: 90n },
    { token: 4n, amount: unit / 2n, minOut: 27n }];
  expect(multiSellCalldata(market, wallet, legs.slice(0, 1), config))
    .toBe(sellCalldata(market, wallet, 1n, 2n * unit, 90n, config));
  expect(() => multiSellCalldata(market, wallet, [], config)).toThrow("Invalid sell legs");
  expect(() => multiSellCalldata(market, wallet, [legs[0]!, legs[0]!], config)).toThrow("Invalid sell legs");
  const decoded = decodeFunctionData({ abi: routerV2Abi, data: multiSellCalldata(market, wallet, legs, config) });
  if (decoded.functionName !== "multicall") throw new Error("expected multicall");
  expect(decoded.args[0]).toHaveLength(2);
  decoded.args[0].forEach(({ allowFailure, callData }, i) => {
    expect(allowFailure).toBe(false);
    const swap = decodeFunctionData({ abi: routerV2Abi, data: callData });
    if (swap.functionName !== "swap") throw new Error("expected swap");
    const leg = legs[i]!;
    expect(swap.args).toEqual([market, wallet, leg.token,
      { isMint: false, isExactIn: true, amount: leg.amount, minOutOrMaxIn: leg.minOut },
      "0x", "0x", config.integratorAddress, config.integratorFeeBps]);
  });
});

test("multicall preview caps the sum regardless of transaction classification", () => {
  const p = { success: true, data: { ...data, parsedTx: { ...data.parsedTx, transactionType: "ContractInteraction" },
    simulationResult: { ...simulation, balanceChanges: [debit, { ...debit, change: "-0.5" }] } } };
  expect(cleanPreview(p, { ...mint, maxUsdtOut: 15n * 10n ** 17n })).toBeNull();
  expect(cleanPreview(p, mint)).toContain("more than");
});

test("a claim rejects a different or malformed outcome burn", () => {
  for (const tokenId of ["2", true, 2.5, "0x1"]) {
    const balanceChanges = [{ ...debit, change: 1 }, { ...debit, contractAddress: market, tokenId }];
    expect(cleanPreview({ success: true, data: { ...data, parsedTx: { contractAddress: market },
      simulationResult: { ...simulation, balanceChanges } } }, claim)).toContain("other than USDT");
  }
});

test("claim payment credits Binance's raw JSON-number payouts, rounded down", () => {
  // Shape and size from a live claim preview (2026-12-20): a raw 18-decimal JSON number above 2^53.
  const change = 1493306862021150079 as number;
  const paid = previewClaimPayment([{ owner: wallet, contractAddress: USDT, change }], wallet);
  expect(paid).toBeGreaterThan(1493306862021150079n - 10n ** 3n * 2n ** 10n);
  expect(paid).toBeLessThan(BigInt(change));
  expect(paid).toBeGreaterThan((1493306862021150079n * 9999n) / 10000n);
  // Safe integers and strings are exact.
  expect(previewClaimPayment([{ owner: wallet, contractAddress: USDT, change: "1493306862021150079" }], wallet)).toBe(1493306862021150079n);
  expect(previewClaimPayment([{ owner: wallet, contractAddress: USDT, change: 5 }], wallet)).toBe(5n);
});

test("decimal parses indexer figures strictly", () => {
  expect(decimal("1.5")).toBe(1.5);
  expect(decimal("-0.25")).toBe(-0.25);
  expect(decimal(2)).toBe(2);
  for (const bad of ["", " ", null, undefined, "0x10", "1,5", "abc", Infinity, NaN]) expect(decimal(bad)).toBeNaN();
});

test("positionLines survives malformed rows and missing figures", () => {
  const good = { marketAddress: "0x2222222222222222222222222222222222222222", tokenId: "1", size: "10", curPrice: "0.5",
    currentValue: "5", costBasis: "4", cashPnl: "1", isWinner: null, market: { status: "live" },
    question: { title: "Q" }, outcome: { name: "A" } };
  const lines = positionLines([null, { ...good, marketAddress: "bad" }, good,
    { ...good, tokenId: "2", currentValue: "", cashPnl: "0x10" }, { ...good, tokenId: "3", market: undefined }] as any);
  const text = lines.join("\n");
  expect(text).toContain("Totals: value 10.00 USDT  cost 8.00 USDT  unrealised PnL 2.00 USDT (excludes 1 position(s) with missing figures)");
  expect(text).toContain("value ? USDT");
  expect(text).toContain("Skipped 2 malformed position row(s)");
});

test("claimCandidates ignores null rows and dedupes addresses", () => {
  const row = (a: string, status: string) => ({ marketAddress: a, market: { status } });
  expect(claimCandidates([null, row("0xAA", "finalised"), row("0xaa", "finalised"), row("0xBB", "live")] as any,
    [null, false, { marketAddress: "0xaa" }, { marketAddress: "0xBB", market: {} }] as any)).toEqual(["0xAA", "0xBB"]);
});

test("safeLines keeps line breaks and indentation but strips control and format characters", () => {
  expect(safeLines("  a\u001b[31m\n  b\u202e\u200bc")).toBe("  a [31m\n  b  c");
  expect(safeLines("x".repeat(5), 3)).toBe("xx…");
});

test("multi-leg mint uses each quoted minimum exactly", () => {
  const config = loadIntegrator({});
  const legs = [90n, 27n].map((minOut, i) => ({
    token: BigInt(i + 1), stake: 10n ** 18n, otOut: 100n, minOut,
  }));
  const decoded = decodeFunctionData({ abi: routerV2Abi, data: multiMintCalldata(market, wallet, legs, config) });
  if (decoded.functionName !== "multicall") throw new Error("expected multicall");
  expect(decoded.args[0]).toHaveLength(2);
  decoded.args[0].forEach(({ callData }, i) => {
    const swap = decodeFunctionData({ abi: routerV2Abi, data: callData });
    if (swap.functionName !== "swap") throw new Error("expected swap");
    expect(swap.args[3].minOutOrMaxIn).toBe(legs[i]!.minOut);
  });
});

test("reconcileOutcomes checks outcomes against the chain and takes status and winner from it", async () => {
  const { reconcileOutcomes } = await import("./lib/baw42-core.ts");
  const api = { question: "q", status: "live", resolvedAnswer: null as string | null,
    outcomes: [{ tokenId: "2", name: "ETH Win" }, { tokenId: "1", name: "BTC Win" }] };
  const chain = { numOutcomes: 2, names: ["OT BTC Win Tether USD", "OT ETH Win Tether USD"], isFinalised: false,
    answer: 0n, timestampStart: 10, timestampEnd: 22 };
  const ok = reconcileOutcomes(market, api, chain);
  expect(ok.outcomes.map(o => o.tokenId)).toEqual(["1", "2"]);
  expect(ok).toMatchObject({ status: "live", resolvedAnswer: null, timestampStart: 10, timestampEnd: 22 });
  // The API cannot declare a result the chain has not finalised, nor hide one it has.
  expect(reconcileOutcomes(market, { ...api, status: "finalised", resolvedAnswer: "2" }, chain))
    .toMatchObject({ status: "pending_resolution", resolvedAnswer: null });
  expect(reconcileOutcomes(market, { ...api, resolvedAnswer: "2" }, { ...chain, isFinalised: true, answer: 1n }))
    .toMatchObject({ status: "finalised", resolvedAnswer: "1" });
  for (const [bad, message] of [
    [{ ...api, outcomes: [{ tokenId: "1", name: "ETH Win" }, { tokenId: "2", name: "BTC Win" }] }, "on-chain"],
    [{ ...api, outcomes: [{ tokenId: "1", name: "BTC Win" }] }, "lists 1 outcomes"],
    [{ ...api, outcomes: [{ tokenId: "1", name: "BTC Win" }, { tokenId: "4", name: "ETH Win" }] }, "unexpected tokenId 4"],
    [{ ...api, outcomes: [{ tokenId: "1", name: "BTC Win" }, { tokenId: "0x2", name: "ETH Win" }] }, "disagree"],
  ] as [typeof api, string][]) expect(() => reconcileOutcomes(market, bad, chain)).toThrow(message);
});
