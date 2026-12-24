import {
  encodeAbiParameters, encodeFunctionData, erc20Abi, formatUnits, getAddress,
  isAddress, parseUnits, type Address, type Hex,
} from "viem";
import { marketAbi, routerV2Abi } from "../../references/abis.ts";
import type { IntegratorConfig } from "../integrator.ts";

export const ROUTER: Address = getAddress("0x888888886619275d33c00D3BC62DF94D700DCD42");
export const USDT: Address = getAddress("0x55d398326f99059fF775485246999027B3197955");
const NATIVE_BNB = getAddress("0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee");
export const fmt = (v: bigint) => formatUnits(v, 18);

export function validateRpcUrl(raw: string): string {
  const url = URL.parse(raw);
  if (url?.protocol === "https:" && /^https:\/\/[^/\\\s]/i.test(raw)) return url.href;
  const local = /^http:\/\/(localhost|127\.0\.0\.1)(?=[:/?#]|$)/i.exec(raw);
  if (local && url?.hostname === local[1]!.toLowerCase()) return url.href;
  throw new Error("BSC_RPC must use HTTPS or HTTP on localhost or 127.0.0.1");
}

export function smartEps(usdt: number): bigint {
  // dataGuess uses this tolerance for the curve solver's search. Even at 20%,
  // minOutOrMaxIn independently enforces the user's slippage limit.
  if (usdt < 5) return 200000000000000000n; // 20% for tiny trades
  if (usdt <= 3000) return 1000000000000000n; // 0.1% normal
  return BigInt(Math.floor((1 / usdt) * 1e18));
}

export function encodeDataGuess(guess: bigint, maxIter: bigint, eps: bigint): Hex {
  return encodeAbiParameters(
    [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
    [guess, maxIter, eps],
  );
}

export function parseSlippage(raw: string | undefined, fallback: number): bigint {
  const pct = raw === undefined ? fallback : Number(raw);
  if (!Number.isFinite(pct) || pct <= 0 || pct >= 50) {
    throw new Error("slippage% must be > 0 and < 50 (e.g. 5)");
  }
  return BigInt(Math.round(pct * 100));
}

export function parseTokenId(raw: string | undefined): bigint {
  if (!raw || !/^\d+$/.test(raw)) throw new Error(`tokenId must be a non-negative integer (got ${safeText(raw, 40) || "nothing"}); list them with: market <market>`);
  return BigInt(raw);
}

// The resolved answer is a bitmask of winning outcome IDs (1, 2, 4, ...), so a tie sets several bits. Ties have not
// happened yet; until their payout is verified, anything but exactly one outcome stops rather than reading as
// "lost" or "nothing to claim".
export function resolvedWinner(m: { resolvedAnswer: string | null; outcomes?: { tokenId: unknown }[] }): bigint {
  const raw = String(m.resolvedAnswer ?? "");
  const ids = (m.outcomes ?? []).map(o => String(o?.tokenId));
  if (/^\d+$/.test(raw) && ids.includes(String(BigInt(raw)))) return BigInt(raw);
  throw new Error(`the market resolved to "${safeText(raw, 40)}", which is not one of its outcomes (several winning outcomes, a tie, which this version cannot claim). Nothing was claimed; check the market on 42.space before doing anything else`);
}

/** What the market contract itself says. Outcome token names read "OT <outcome> Tether USD". */
export type ChainMarket = {
  numOutcomes: number; names: string[]; isFinalised: boolean; answer: bigint; timestampStart: number; timestampEnd: number;
};
type ApiMarket = { status: string; resolvedAnswer: string | null; outcomes: { tokenId: string; name: string }[] };

/** Checks 42's API against the chain and takes the result from the chain. Outcomes must be the market's own
 * tokens (1 << index, all of them) with the names the contract gives them; the status and winner come from
 * readState, so a wrong or compromised API can neither relabel outcomes nor declare a result. */
export function reconcileOutcomes<T extends ApiMarket>(market: string, api: T, chain: ChainMarket):
  T & { timestampStart: number; timestampEnd: number } {
  const fail = (detail: string) => {
    throw new Error(`42's API and the chain disagree about ${market} (${detail}); nothing was sent. Check the market on 42.space`);
  };
  for (const o of api.outcomes) if (!/^\d+$/.test(String(o.tokenId))) fail(`unexpected tokenId ${safeText(String(o.tokenId), 40)}`);
  const outcomes = [...api.outcomes].sort((a, b) => (BigInt(a.tokenId) < BigInt(b.tokenId) ? -1 : 1));
  if (outcomes.length !== chain.numOutcomes) fail(`the API lists ${outcomes.length} outcomes, the contract has ${chain.numOutcomes}`);
  outcomes.forEach((o, i) => {
    if (!/^\d+$/.test(o.tokenId) || BigInt(o.tokenId) !== 1n << BigInt(i)) fail(`unexpected tokenId ${safeText(o.tokenId, 40)}`);
    if (chain.names[i] !== `OT ${o.name} Tether USD`)
      fail(`tokenId ${o.tokenId} is "${safeText(o.name, 60)}" in the API but "${safeText(chain.names[i] ?? "", 80)}" on-chain`);
  });
  const finalised = chain.isFinalised;
  return {
    ...api,
    outcomes,
    status: finalised ? "finalised" : api.status === "finalised" ? "pending_resolution" : api.status,
    resolvedAnswer: finalised ? String(chain.answer) : null,
    timestampStart: chain.timestampStart,
    timestampEnd: chain.timestampEnd,
  };
}

/** A Blitz round's trading window must match the market contract's own start and end. */
export function assertRoundOnChain(market: string, round: { tradingStart: number; tradingEnd: number },
  chain: { timestampStart?: number; timestampEnd?: number }) {
  if (chain.timestampStart === undefined) return;
  if (round.tradingStart !== chain.timestampStart || round.tradingEnd !== chain.timestampEnd)
    throw new Error(`42's API and the chain disagree about ${market} (trading ${round.tradingStart}-${round.tradingEnd} in the API, ` +
      `${chain.timestampStart}-${chain.timestampEnd} on-chain); nothing was sent`);
}

export function assertSupportedMarketVersion(version: number | bigint, market: Address): void {
  if (version !== 2 && version !== 2n) {
    throw new Error(`${market} has unsupported market version ${version} (only V2 is supported)`);
  }
}

export function addr(raw: string | undefined, what: string): Address {
  if (!raw || !isAddress(raw)) throw new Error(`invalid ${what}: ${safeText(raw, 60) || "nothing"}`);
  return getAddress(raw);
}

export function minimumOut(quote: bigint, slipBps: bigint): bigint {
  return (quote * (10000n - slipBps)) / 10000n;
}

export function approveUsdtCalldata(amount: bigint): Hex {
  return encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [ROUTER, amount] });
}

export function approveSellCalldata(tokenId: bigint, amount: bigint): Hex {
  return encodeFunctionData({ abi: marketAbi, functionName: "approve", args: [ROUTER, tokenId, amount] });
}

export function claimCalldata(wallet: Address, tokenId: bigint, holding: bigint): Hex {
  return encodeFunctionData({ abi: marketAbi, functionName: "claim", args: [wallet, [tokenId], [holding]] });
}

export function sellCalldata(
  market: Address, wallet: Address, tokenId: bigint, amount: bigint,
  minOut: bigint, integrator: IntegratorConfig,
): Hex {
  return swapCalldata(market, wallet, tokenId, amount, minOut, integrator, false, "0x");
}

export function mintCalldata(
  market: Address, wallet: Address, tokenId: bigint, amount: bigint,
  otOut: bigint, minOut: bigint, usdt: number, integrator: IntegratorConfig,
): Hex {
  const guess = encodeDataGuess(otOut, 50n, smartEps(usdt));
  return swapCalldata(market, wallet, tokenId, amount, minOut, integrator, true, guess);
}

export function multiMintCalldata(market: Address, wallet: Address,
  legs: readonly { token: bigint; stake: bigint; otOut: bigint; minOut: bigint }[], integrator: IntegratorConfig): Hex {
  if (!legs.length || new Set(legs.map(l => l.token)).size !== legs.length) throw new Error("Invalid mint legs");
  const calls = legs.map(({ token, stake, otOut, minOut }) => ({
    allowFailure: false,
    callData: mintCalldata(market, wallet, token, stake, otOut, minOut, Number(fmt(stake)), integrator),
  }));
  return calls.length === 1 ? calls[0]!.callData :
    encodeFunctionData({ abi: routerV2Abi, functionName: "multicall", args: [calls] });
}

export function multiSellCalldata(market: Address, wallet: Address,
  legs: readonly { token: bigint; amount: bigint; minOut: bigint }[], integrator: IntegratorConfig): Hex {
  if (!legs.length || new Set(legs.map(l => l.token)).size !== legs.length) throw new Error("Invalid sell legs");
  const calls = legs.map(({ token, amount, minOut }) => ({
    allowFailure: false,
    callData: sellCalldata(market, wallet, token, amount, minOut, integrator),
  }));
  return calls.length === 1 ? calls[0]!.callData :
    encodeFunctionData({ abi: routerV2Abi, functionName: "multicall", args: [calls] });
}

export function manualPicks(raw: string | undefined) {
  if (!raw) throw new Error("Specify token IDs or all");
  if (/(^|,)random(:|,|$)/.test(raw)) throw new Error("Manual trades do not support random picks. Specify token IDs or all.");
  return raw;
}

export function parseSellPicks(raw: string, fallback = "all") {
  function quantity(value: string) {
    if (value === "all") return null;
    if (!/^(?:\d+|\d*\.\d{1,18}0*)$/.test(value)) throw new Error("Invalid sell amount");
    const amount = parseUnits(value, 18);
    if (amount <= 0n) throw new Error("sell amount must be > 0");
    return amount;
  }
  const amount = quantity(fallback);
  if (raw === "all") return { all: true as const, amount };
  const seen = new Set<bigint>();
  const picks = raw.split(",").map(part => {
    const [id, override, extra] = part.split(":");
    const token = parseTokenId(id);
    if (extra !== undefined || seen.has(token)) throw new Error("Invalid or duplicate tokenId");
    seen.add(token);
    return { token, amount: override === undefined ? amount : quantity(override) };
  });
  return { all: false as const, picks };
}

export function validateOutcomes(outcomes: { tokenId: string; name: string }[], picks: { token: bigint }[]) {
  const names = new Map<bigint, string>();
  for (const o of outcomes) {
    const token = parseTokenId(o.tokenId);
    if (names.has(token)) throw new Error("duplicate tokenId in market");
    names.set(token, safeText(o.name));
  }
  for (const { token } of picks) {
    if (!names.has(token)) {
      const valid = outcomes.map(o => `${o.tokenId}=${safeText(o.name)}`).join(", ");
      throw new Error(`tokenId ${token} is not an outcome of this market (valid: ${valid})`);
    }
  }
  return names;
}

function swapCalldata(
  market: Address, wallet: Address, tokenId: bigint, amount: bigint,
  minOut: bigint, integrator: IntegratorConfig, isMint: boolean, guess: Hex,
): Hex {
  return encodeFunctionData({
    abi: routerV2Abi,
    functionName: "swap",
    args: [
      market,
      wallet,
      tokenId,
      { isMint, amount, isExactIn: true, minOutOrMaxIn: minOut },
      "0x",
      guess,
      integrator.integratorAddress,
      integrator.integratorFeeBps,
    ],
  });
}

// What the simulated transaction may do to the wallet's USDT: a mint may spend at most
// `maxUsdtOut`; a claim (maxUsdtOut = 0) must not spend any.
export type PreviewExpectation = { wallet: Address; to: Address; maxUsdtOut: bigint; minUsdtIn?: bigint; claimToken?: bigint;
  trade?: "buy" | { market: Address; amounts: ReadonlyMap<bigint, bigint> };
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

type Amount = { int: bigint } | { dec: string };

function parseAmount(value: unknown): Amount | null {
  if (typeof value === "string") {
    if (/^-?\d+$/.test(value)) return { int: BigInt(value) };
    return /^-?\d+\.\d+$/.test(value) ? { dec: value } : null;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  // Preserve the received integer even when String(value) uses e+ notation.
  if (Number.isInteger(value)) return { int: BigInt(value) };

  // Only negative exponents occur for non-integer JSON numbers. Keep strings
  // restricted to plain decimals and never pass an exponent to parseUnits.
  const literal = String(value);
  const match = /^(-?)(\d)(?:\.(\d+))?e-(\d+)$/.exec(literal);
  if (!match) return literal.includes("e") ? null : { dec: literal };
  const [, sign, first, rest = "", exponent] = match;
  return { dec: sign + "0." + "0".repeat(Number(exponent) - 1) + first + rest };
}

const WHOLE_TOKEN = 10n ** 18n;
const RAW_MIN = 1_000_000_000n;

// More than 18 fractional digits can't be converted exactly; reject instead of rounding.
function tooPrecise(a: Amount): boolean {
  return "dec" in a && a.dec.length - a.dec.indexOf(".") - 1 > 18;
}

// The amount in raw units (wei) if it was meant as human-readable (`human`) or as raw; null if it can't
// have been meant that way. JSON numbers above 2^53 were already rounded by JSON.parse, so an allowance
// change smaller than that rounding (about 1e-16 relative) can't be seen.
function inUnits(a: Amount, human: boolean): bigint | null {
  if ("dec" in a) return human ? parseUnits(a.dec, 18) : null;
  const big = a.int >= RAW_MIN || a.int <= -RAW_MIN;
  if (human) return big ? null : a.int * WHOLE_TOKEN;
  return a.int;
}

// Only for a clean claim preview. An integer could be raw wei, so credit the
// smaller reading. An unsafe JSON integer may have rounded up before parsing.
export function previewClaimPayment(changes: { owner: string; contractAddress: string; change: unknown }[], wallet: Address) {
  let paid = 0n;
  for (const c of changes) {
    if (getAddress(c.owner) !== wallet || getAddress(c.contractAddress) !== USDT) continue;
    const amount = parseAmount(c.change);
    if (!amount || tooPrecise(amount)) return 0n;
    let credit = inUnits(amount, false) ?? inUnits(amount, true) ?? 0n;
    // Binance sends raw 18-decimal amounts as JSON numbers, so every real payout is above 2^53 and
    // was rounded by JSON.parse, by at most half a unit in the last place (<= 2^-53 relative).
    // Credit it rounded down by more than that, never the possibly rounded-up value.
    if (typeof c.change === "number" && Number.isInteger(c.change) && !Number.isSafeInteger(c.change))
      credit = credit > 0n ? credit - (credit >> 52n) - 1n : credit;
    paid += credit;
  }
  return paid;
}

// Binance's preview does not echo the calldata back, so the auto-execute gate binds the
// preview to our intent through what it can check: target contract, simulated balance
// changes, and the shape of the ids it returns. Anything missing or unexpected fails closed.
export function cleanPreview(p: any, expect: PreviewExpectation): string | null {
  if (p?.success !== true) return `preview error ${p?.error?.code}: ${p?.error?.message}`;
  const d = p.data;
  if (typeof d?.requestId !== "string" || !/^[0-9a-zA-Z_-]{8,128}$/.test(d.requestId)) return "missing or malformed requestId";
  if (d.simulationResult?.simulationCode !== "000000000") return `simulation ${d.simulationResult?.simulationCode}`;
  const risks = d.risks;
  if (!isPlainObject(risks) || !Array.isArray(risks.riskDetails) || !isPlainObject(risks.addresses)) {
    return "preview has no risk assessment";
  }
  if (risks.riskDetails.length) return `risks: ${JSON.stringify(risks.riskDetails)}`;
  if (Object.keys(risks.addresses).length) return `address risks: ${JSON.stringify(risks.addresses)}`;
  if (d.requireConfirmation !== false) return "requires confirmation in the Binance App";
  const target = d.parsedTx?.contractAddress;
  if (typeof target !== "string" || !isAddress(target) || getAddress(target) !== expect.to) {
    return `preview targets ${target ?? "no contract"}, expected ${expect.to}`;
  }

  for (const source of [d.parsedTx, d]) {
    // Binance doesn't document value and we always preview with --value 0.
    // Allow omission only. Any reported value must be readable and zero.
    if (!Object.hasOwn(source, "value")) continue;
    const value = parseAmount(source.value);
    // Zero is invariant under unit conversion. Check digits before any rounding.
    if (!value || ("int" in value ? value.int !== 0n : /[1-9]/.test(value.dec))) {
      return "transaction value must be zero";
    }
  }

  const sim = d.simulationResult;
  if (!Array.isArray(sim.balanceChanges) || !Array.isArray(sim.allowanceChanges) || !Array.isArray(sim.authorityChanges)) {
    return "simulation result is missing balance, allowance or authority changes";
  }

  // Binance's docs don't say whether preview amounts are raw token units (USDT has 18 decimals) or
  // human-readable decimals, so each amount is read in every way it could be meant:
  //   - a decimal ("-0.99985") can only be human-readable;
  //   - an integer of 10^9 or more can only be raw (no wallet holds 10^9 USDT);
  //   - a smaller integer is ambiguous ("-2" = 2 wei or 2 USDT) and is read both ways.
  // Debits are judged by their largest reading. Each allowance entry is assumed to use one format for
  // both its amounts, and must pass under every format that fits both.
  const isAddr = (v: unknown): v is string => typeof v === "string" && isAddress(v);
  const sell = typeof expect.trade === "object" ? expect.trade : undefined;
  const remaining = new Map(sell?.amounts);
  // A trade spends the wallet's own allowance to the Router: USDT for a buy, the sold outcome tokens for a
  // sell. Only that may change (and only downwards: the loop below refuses any raise).
  if (expect.trade) {
    const token = sell ? sell.market : USDT;
    for (const a of sim.allowanceChanges) {
      const address = a?.tokenAddress ?? a?.contractAddress;
      const id = a?.tokenId;
      if (!isAddr(a?.owner) || !isAddr(a?.spender) || !isAddr(address)
        || getAddress(a.owner) !== getAddress(expect.wallet) || getAddress(a.spender) !== getAddress(expect.to)
        || getAddress(address) !== token
        || (sell && id != null && !(/^\d+$/.test(String(id)) && sell.amounts.has(BigInt(String(id)))))
        || (!sell && id != null)) {
        return `simulation changes an allowance other than the trade's own: ${JSON.stringify(a)}`;
      }
    }
  }
  let usdtOut = 0n;
  let usdtIn = 0n;
  for (const c of sim.balanceChanges) {
    const amount = parseAmount(c?.change);
    if (!isAddr(c?.owner) || !isAddr(c?.contractAddress) || amount === null) {
      return `unreadable balance change ${JSON.stringify(c)}`;
    }
    if (getAddress(c.owner) !== expect.wallet) continue;
    const token = getAddress(c.contractAddress);
    if (token !== USDT) {
      // Other tokens: only the sign matters, at any precision.
      const negative = "int" in amount ? amount.int < 0n : /^-.*[1-9]/.test(amount.dec);
      if (!negative) continue;
      if (token === NATIVE_BNB) return "simulation spends native BNB";
      if (sell) {
        const id = c.tokenId;
        if (token !== sell.market || tooPrecise(amount) ||
            !(typeof id === "string" && /^\d+$/.test(id) || Number.isSafeInteger(id)))
          return "unexpected or unidentified outcome token debit";
        const tokenId = BigInt(id);
        const limit = remaining.get(tokenId);
        const debit = -(inUnits(amount, true) ?? inUnits(amount, false)!);
        if (limit === undefined || debit > limit) return "unexpected or excessive outcome token debit";
        remaining.set(tokenId, limit - debit);
        continue;
      }
      // A claim may burn the claimed outcome token. Binance may omit the tokenId (the calldata names
      // only the winning token), but a burn that names a different token fails.
      if (expect.maxUsdtOut === 0n && token === expect.to && expect.claimToken !== undefined &&
          (c.tokenId == null || ((typeof c.tokenId === "string" || Number.isSafeInteger(c.tokenId)) &&
            String(c.tokenId) === String(expect.claimToken)))) continue;
      return `simulation spends a token other than USDT: ${JSON.stringify(c)}`;
    }
    if (tooPrecise(amount)) return `unreadable balance change ${JSON.stringify(c)}`;
    // For ambiguous integers the human reading has the largest magnitude.
    const largest = inUnits(amount, true) ?? inUnits(amount, false)!;
    if (largest < 0n) usdtOut -= largest;
    else {
      // Count ambiguous credits as wei. A genuine whole-token payout may
      // require a manual claim, but a tiny credit cannot satisfy the floor.
      usdtIn += inUnits(amount, false) ?? largest;
    }
  }
  // Ordinary trades retain exact preview digits. Only Blitz uses the JSON rounding margin.
  if (sell && (usdtOut !== 0n || !expect.minUsdtIn || usdtIn < expect.minUsdtIn))
    return "sell spends USDT or pays less than the minimum";
  if (expect.trade === "buy" && usdtOut > expect.maxUsdtOut) return "buy exceeds the quoted USDT total";
  if (usdtOut * 10000n > expect.maxUsdtOut * 10001n) {
    return `simulation spends ${formatUnits(usdtOut, 18)} USDT, more than the ${fmt(expect.maxUsdtOut)} expected`;
  }
  if (expect.maxUsdtOut === 0n) {
    if (usdtIn === 0n) return "simulation shows no USDT paid to the wallet";
    if (expect.minUsdtIn !== undefined && usdtIn * 10000n < expect.minUsdtIn * 9999n) {
      return `simulation pays ${fmt(usdtIn)} USDT, below the expected ${fmt(expect.minUsdtIn)} USDT payout`;
    }
  }
  if (expect.maxUsdtOut > 0n && usdtOut === 0n) return "simulation shows no USDT being spent, which doesn't match a mint";

  for (const a of sim.allowanceChanges) {
    const pre = parseAmount(a?.preAmount);
    const post = parseAmount(a?.postAmount);
    if (pre === null || post === null || tooPrecise(pre) || tooPrecise(post)) {
      return `unreadable allowance change ${JSON.stringify(a)}`;
    }
    const formats = [false, true].filter((human) => inUnits(pre, human) !== null && inUnits(post, human) !== null);
    if (!formats.length) return `inconsistent amount units in allowance change ${JSON.stringify(a)}`;
    for (const human of formats) {
      const before = inUnits(pre, human)!;
      const after = inUnits(post, human)!;
      if (before < 0n || after < 0n) return `unreadable allowance change ${JSON.stringify(a)}`;
      if (after > before) return `simulation raises an allowance: ${JSON.stringify(a)}`;
    }
  }
  if (sim.authorityChanges.length) return `simulation changes wallet authority: ${JSON.stringify(sim.authorityChanges)}`;
  return null;
}

export function safeText(s: unknown, max = 120): string {
  if (typeof s !== "string" || max <= 0) return "";
  const clean = s.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  const chars = Array.from(clean); // code points, so astral characters count once
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : clean;
}

// For terminal log lines built from CLI, RPC or server text: keeps line breaks and indentation, but
// replaces every other control or format character and caps each line.
export function safeLines(s: unknown, max = 2000): string {
  return String(s).split(/\r?\n/).map(line => {
    const chars = Array.from(line.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").trimEnd());
    return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : chars.join("");
  }).join("\n");
}

export function marketOptions(args: string[]) {
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!, value = args[i + 1];
    if (!["--status", "--category", "--search", "--limit"].includes(key) ||
        options.has(key) || !value?.trim() || value.startsWith("--")) throw new Error(`Invalid markets option: ${key}`);
    options.set(key, value);
  }
  const status = options.get("--status") ?? "live";
  if (!["live", "ended", "finalised"].includes(status)) throw new Error("--status requires live, ended or finalised");
  const limit = options.get("--limit") ?? "20";
  if (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 50) throw new Error("--limit must be 1 to 50");
  const terms = options.get("--search")?.trim().toLowerCase().split(/\s+/) ?? [];
  return { status, limit: Number(limit), category: options.get("--category")?.trim(), terms };
}

type MarketListing = {
  address: string; question: string; status: string; endDate: string; isFlagged: boolean;
  volume: number; outcomes: { name: string }[];
};

// Strict decimal parse for indexer figures: "", null, "0x10" and other junk give NaN, not a number.
export function decimal(x: unknown): number {
  if (typeof x === "number") return Number.isFinite(x) ? x : NaN;
  return typeof x === "string" && /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(x) ? Number(x) : NaN;
}

export function marketBlock(m: MarketListing, terms: string[]) {
  if (!Array.isArray(m.outcomes)) throw new Error("market without outcomes");
  if (terms.length) {
    const text = [m.question, ...m.outcomes.map(o => o?.name)].map(s => safeText(s, Infinity)).join(" ").toLowerCase();
    if (!terms.every(term => text.includes(term))) return;
  }
  return `${addr(m.address, "market")}  ${safeText(m.question)}${m.isFlagged === true ? "  FLAGGED by 42" : ""}
  ${safeText(m.status)}  ends ${safeText(m.endDate)}  volume ${Number.isFinite(decimal(m.volume)) ? decimal(m.volume).toFixed(2) : "?"} USDT  ${m.outcomes.length} outcomes`;
}

export type Position = {
  marketAddress: string; market: { status: string }; isWinner: boolean | null; tokenId: string;
  size: string; curPrice: string; currentValue: string; costBasis: string; cashPnl: string;
  question: { title: string }; outcome: { name: string };
  dispute?: { isWindowOpen: boolean; deadlineAt: string | null };
};

type ClaimablePosition = Pick<Position, "marketAddress" | "tokenId" | "size" | "question" | "outcome">;

export function claimCandidates(rows: Position[], closed: ClaimablePosition[] = []) {
  const markets = new Map<string, string>();
  const add = (p: ClaimablePosition) => {
    if (typeof p !== "object" || p === null) return;
    const key = String(p.marketAddress).toLowerCase();
    if (!markets.has(key)) markets.set(key, p.marketAddress);
  };
  for (const p of rows) if (p?.market?.status === "finalised") add(p);
  for (const p of closed) add(p);
  return [...markets.values()];
}

const usd = (n: number) => (Math.abs(n) < 0.005 ? 0 : n).toFixed(2);

export function positionLines(positions: Position[], closed: ClaimablePosition[] = []) {
  if (!positions.length && !closed.length) return ["No open positions."];
  const groups = new Map<Address, string[]>();
  const winners = new Set<string>();
  let value = 0, cost = 0, pnl = 0, malformed = 0, incomplete = 0;
  for (const p of positions) {
    let market: Address, token: bigint;
    try {
      if (typeof p !== "object" || p === null) throw new Error("not an object");
      market = addr(p.marketAddress, "market");
      token = parseTokenId(p.tokenId);
    } catch { malformed++; continue; }
    const status = p.market?.status;
    const lines = groups.get(market) ?? [`${market}  ${safeText(p.question?.title) || "?"}  ${safeText(status) || "?"}`];
    const win = status === "finalised" && p.isWinner === true;
    if (win) winners.add(`${market.toLowerCase()}:${token}`);
    const v = decimal(p.currentValue), c = decimal(p.costBasis), gain = decimal(p.cashPnl);
    const size = decimal(p.size), price = decimal(p.curPrice);
    if ([v, c, gain].every(Number.isFinite)) { value += v; cost += c; pnl += gain; } else incomplete++;
    const show = (n: number, f: (n: number) => string) => Number.isFinite(n) ? f(n) : "?";
    lines.push(`  ${safeText(p.outcome?.name) || "?"} (tokenId ${token})  ${show(size, n => n.toFixed(2))} OT` +
      `  price ${show(price, n => n.toPrecision(4))} USDT  value ${show(v, usd)} USDT  cost ${show(c, usd)} USDT  cash PnL ${show(gain, usd)} USDT` +
      (win ? "  CLAIMABLE" : "") + (p.dispute?.isWindowOpen === true ? `  dispute window open until ${safeText(p.dispute.deadlineAt)}` : ""));
    groups.set(market, lines);
  }
  const extra: string[] = [];
  for (const p of closed) {
    let market: Address, token: bigint;
    try {
      market = addr(p.marketAddress, "market");
      token = parseTokenId(p.tokenId);
    } catch { malformed++; continue; }
    if (winners.has(`${market.toLowerCase()}:${token}`)) continue;
    const size = decimal(p.size);
    extra.push(`${market}  ${safeText(p.question?.title) || "?"}  ${safeText(p.outcome?.name) || "?"} (tokenId ${token})` +
      `  ${Number.isFinite(size) ? size.toFixed(2) : "?"} OT  CLAIMABLE`);
  }
  const open = positions.length ? [...Array.from(groups.values()).flat(),
    `Totals: value ${usd(value)} USDT  cost ${usd(cost)} USDT  unrealised PnL ${usd(pnl)} USDT` +
      (incomplete ? ` (excludes ${incomplete} position(s) with missing figures)` : "")] : [];
  return [...open,
    ...(extra.length ? ["Claimable (finalised winners not yet claimed):", ...extra] : []),
    ...(malformed ? [`Skipped ${malformed} malformed position row(s) from the indexer.`] : []),
    "Figures are from 42's indexer and may lag; sell and claim re-check balances on-chain.",
    ...(winners.size || extra.length ? ["claim all"] : [])];
}
