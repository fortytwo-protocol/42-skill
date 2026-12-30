#!/usr/bin/env bun
// 42.space helper for the Binance Agentic Wallet (`baw` CLI).
//
// baw signs; this script never holds a key. It reads 42 state, quotes trades through
// Lens V2 and builds the calldata, then prints the exact `baw contract-call` commands
// to preview and execute. Only `blitz --yes`, `blitz auto --live` and `buy`/`sell --fast --yes` execute
// without a human, because a Blitz base-price window lasts seconds and there is no time to ask. They refuse
// unless the user has turned auto-send on and set limits in their own terminal (`limits`).
//
// Using this skill or its code to trade on or interact with 42.space means you accept 42.space's Terms of Use:
// https://docs.42.space/legal/terms-of-use
//
// Usage: bun scripts/baw-42.ts help

import { EXIT_COST_WARN_BPS, exitCostBps, parseRoundTrip, roundTripRequest } from "./lib/exit-cost.ts";
import { acceptTerms, readTerms, termsAccepted, TERMS_NOTICE, TERMS_URL } from "./lib/terms.ts";
import { execFileSync } from "node:child_process";
import { assessVersion, BawVersionError, INSTALL_BAW, latestInfo, REQUIRED_BAW_VERSION, versionFrom } from "./lib/baw-version.ts";
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient, decodeFunctionResult, encodeFunctionData, numberToHex,
  erc20Abi,
  formatUnits,
  getAddress,
  http,
  maxUint256, parseUnits,
  type Address,
  type Hex,
} from "viem";
import { setTimeout as delay } from "node:timers/promises";
import { blitzSchedule, blitzTiming, type BlitzTiming, type PriceProbe, blitzWindow, ENTRY_LEAD_SECONDS, selectBlitzRound, SWEEP_SECONDS, Session, parseAuto, parsePicks, selectLegs, type Leg, safeToClaim, type Entry } from "./lib/blitz-auto.ts";
import { journalLegs, lockWallet } from "./lib/blitz-lock.ts";
import { autoSendProblem, cmdLimits, fileLimits } from "./lib/limits.ts";
import { cmdPoints, pointsBase, postJson } from "./lib/points.ts";
import { bsc } from "viem/chains";
import { lensV2Abi, marketAbi, routerV2Abi } from "../references/abis.ts";
import {
  safeText, safeLines, reconcileOutcomes, assertRoundOnChain, type ChainMarket, marketOptions, marketBlock, positionLines, claimCandidates, type Position,
  ROUTER, USDT, addr, approveSellCalldata, approveUsdtCalldata, assertSupportedMarketVersion, claimCalldata,
  cleanPreview, previewClaimPayment, encodeDataGuess, fmt, minimumOut, mintCalldata, multiMintCalldata, parseSlippage,
  manualPicks, multiSellCalldata, parseSellPicks, validateOutcomes, parseTokenId, resolvedWinner, sellCalldata, smartEps, validateRpcUrl, type PreviewExpectation,
} from "./lib/baw42-core.ts";
import { describeIntegrator, loadIntegrator } from "./integrator.ts";

// === ADDRESSES (BSC Mainnet) ===
const LENS: Address = getAddress("0x4AAd5A856941FB64df10362024e3Ece24023d4d1");
const API = "https://rest.ft.42.space/api/v1";
const BINANCE_CHAIN_ID = "56";
const TICK = 10n ** 16n; // 0.01 OT
const DEFAULT_SLIPPAGE_PCT = 5;
const BLITZ_SLIPPAGE_PCT = 10;
function createRpcClient(raw: string) {
  return createPublicClient({ chain: bsc, transport: http(validateRpcUrl(raw)) });
}

// Cached per URL, so a changed BSC_RPC is always validated before use.
let client: { raw: string; rpc: ReturnType<typeof createRpcClient> } | undefined;
function rpc() {
  const raw = process.env.BSC_RPC ?? "https://bsc-dataseed.bnbchain.org";
  if (client?.raw !== raw) client = { raw, rpc: createRpcClient(raw) };
  return client.rpc;
}

type Tx = { step: string; to: Address; inputData: Hex };
type Outcome = { tokenId: string; name: string };

// === HELPERS ===
const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function getJson(url: string, signal?: AbortSignal, timeoutMs = 10_000): Promise<any> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const res = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res.json();
}

function readBawVersion() {
  return execFileSync("baw", ["--version"], { encoding: "utf8", stdio: "pipe" });
}

function readLatestVersion() {
  return execFileSync("npm", ["view", "@binance/agentic-wallet", "version"], {
    encoding: "utf8", stdio: "pipe", timeout: 5000, killSignal: "SIGKILL",
  });
}

export async function checkSession(deps = { readBawVersion, readLatestVersion, run: runBaw, print: console.log }) {
  const { level, message } = assessVersion(versionFrom(deps.readBawVersion));
  deps.print(`${level} ${message}`);
  // Report status independently even when the installed version needs upgrading.
  const ready = await connected(deps.run);
  deps.print(ready ? "OK wallet CONNECTED" : "FAIL wallet not connected. Please sign in: baw auth signin");
  deps.print(latestInfo(versionFrom(deps.readLatestVersion)));
  return level === "FAIL" || !ready ? 1 : 0;
}

export function guardedBaw(read: () => string, run = runBaw, warn = console.error) {
  let cached: ReturnType<typeof assessVersion> | undefined;
  function guard() {
    if (!cached) {
      cached = assessVersion(versionFrom(read));
      if (cached.level === "WARN") warn(`WARN ${cached.message}`);
    }
    if (cached.level === "FAIL") throw new BawVersionError(cached.message);
    return cached.level === "OK";
  }
  const call: typeof runBaw = async (...args) => {
    guard();
    return run(...args);
  };
  return { call, guard };
}

const installed = guardedBaw(readBawVersion);
export const baw = installed.call;

async function runBaw(args: string[], previewTimeoutMs?: number, exact = false): Promise<any> {
  let proc;
  try {
    proc = Bun.spawn(["baw", ...args, "--json"], { stdout: "pipe", stderr: "pipe" });
  } catch {
    throw new Error("could not run `baw`; install it with: " + INSTALL_BAW);
  }
  return bawResult(proc, args, previewTimeoutMs, exact);
}

// Keeps a numeric `change` as its original digits (raw amounts can exceed 2^53); exponent forms stay numbers.
export function parseExactPreview(out: string) {
  return JSON.parse(out, (key, value, context?: { source?: string }) => {
    if (key !== "change" || typeof value !== "number") return value;
    // Fail closed if the runtime can't give the source digits: a rounded amount must never reach the gate.
    if (typeof context?.source !== "string") throw new Error("exact JSON number parsing unavailable; not sending automatically");
    return /^-?\d+(\.\d+)?$/.test(context.source) ? context.source : value;
  });
}

async function bawResult(proc: Bun.Subprocess<"ignore" | "pipe", "pipe", "pipe">, args: string[], previewTimeoutMs?: number, exact = false) {
  const output = Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const [out, err, code] = previewTimeoutMs !== undefined && args[1] === "preview"
    ? await Promise.race([output, new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("baw preview timed out"));
        try { proc.kill("SIGKILL"); } catch { /* Child may already have exited. */ }
      }, previewTimeoutMs);
    })]).finally(() => clearTimeout(timer))
    : await output;
  // baw reports most failures as {"success":false,...} JSON, so parse stdout first
  try {
    // Keep the original digits for ordinary trades, including raw amounts above 2^53.
    if (exact && args[1] === "preview") return parseExactPreview(out);
    return JSON.parse(out);
  } catch {
    const detail = (err.trim() || out.trim() || "no output").split("\n").slice(0, 3).join(" | ");
    throw new Error(`baw ${args.slice(0, 2).join(" ")} failed (exit ${code}): ${detail}`);
  }
}

// The connected Agentic Wallet's BSC address
async function bawWallet(): Promise<Address> {
  const res = await baw(["wallet", "address"]);
  const entry = (res.data?.addresses ?? []).find((a: any) => a.binanceChainId === BINANCE_CHAIN_ID);
  if (!res.success || !entry) {
    throw new Error("could not read the Agentic Wallet address; run `baw wallet status --json` and sign in first");
  }
  return getAddress(entry.address);
}

function previewCommand(wallet: Address, tx: Tx): string {
  return `baw ${previewArgs(tx.inputData, { wallet, to: tx.to }).join(" ")} --json`;
}

function printTxs(wallet: Address, txs: Tx[]): void {
  console.log("\nTransactions (run in order; wait for each to be mined before previewing the next):");
  txs.forEach((tx, i) => {
    console.log(`\n  ${i + 1}. ${tx.step}`);
    console.log(`     ${previewCommand(wallet, tx)}`);
  });
  console.log(
    "\nFor each one: run the preview, read parsedTx / simulationResult / risks, and only then run\n" +
      "  baw contract-call execute --requestId <requestId> --json\n" +
      "then wait for it to be mined:\n" +
      "  bun scripts/baw-42.ts wait <txHash>",
  );
}

async function readVersion(market: Address): Promise<number | bigint> {
  return rpc().readContract({
    address: ROUTER,
    abi: routerV2Abi,
    functionName: "isMarketVersion",
    args: [market],
  });
}

async function verifyMarket(market: Address, read: typeof readVersion): Promise<void> {
  let version: number | bigint;
  try {
    version = await read(market);
  } catch (error) {
    if (error instanceof BaseError && error.walk((cause) => cause instanceof ContractFunctionRevertedError)) {
      throw new Error(`${market} is not a 42 market (Router.isMarketVersion reverted)`);
    }
    throw error;
  }
  assertSupportedMarketVersion(version, market);
}

// The market contract's own view: outcome count and names, trading window, and result.
async function chainMarket(market: Address): Promise<ChainMarket> {
  const state = await rpc().readContract({ address: market, abi: marketAbi, functionName: "readState" });
  const numOutcomes = Number(state.numOutcomes);
  if (!Number.isSafeInteger(numOutcomes) || numOutcomes < 1 || numOutcomes > 64) throw new Error(`unexpected outcome count on ${market}`);
  const names = await rpc().multicall({ allowFailure: false, contracts: Array.from({ length: numOutcomes }, (_, i) =>
    ({ address: market, abi: marketAbi, functionName: "name", args: [1n << BigInt(i)] }) as const) });
  return { numOutcomes, names: names as string[], isFinalised: state.isFinalised, answer: state.answer,
    timestampStart: Number(state.timestampStart), timestampEnd: Number(state.timestampEnd) };
}

// 42's API alone: for display only (blitz rounds), never for building or claiming a trade.
async function listedOutcomes(market: Address, signal?: AbortSignal) {
  const m = await getJson(`${API}/markets/${market}`, signal);
  return {
    question: m.question as string,
    status: m.status as string,
    // String() so a numeric 0 winner stays truthy and parses like every other tokenId
    resolvedAnswer: m.resolvedAnswer == null ? null : String(m.resolvedAnswer),
    outcomes: (m.outcomes ?? []).map((o: any) => ({ tokenId: String(o.tokenId), name: String(o.name) })) as Outcome[],
  };
}

// 42's API supplies the question and outcome list; the chain confirms the outcomes and supplies status and winner.
async function marketOutcomes(market: Address, signal?: AbortSignal): Promise<{ question: string; status: string;
  resolvedAnswer: string | null; outcomes: Outcome[]; timestampStart?: number; timestampEnd?: number }> {
  const [m, chain] = await Promise.all([listedOutcomes(market, signal), chainMarket(market)]);
  return reconcileOutcomes(market, m, chain);
}

async function quoteMint(market: Address, tokenId: bigint, amount: bigint, usdt: number, feeBps: bigint) {
  const { result } = await rpc().simulateContract({
    address: LENS,
    abi: lensV2Abi,
    functionName: "simulateMint",
    args: [market, tokenId, amount, true, "0x", encodeDataGuess(0n, 100n, smartEps(usdt)), feeBps],
  });
  const [pre, post, quote] = result;
  return { priceBefore: pre.price, priceAfter: post.price, otOut: quote.otToUser, fee: quote.collateralToTreasury, integratorFee: quote.collateralToIntegrator };
}

// === COMMANDS ===
async function cmdWallet(): Promise<void> {
  const wallet = await bawWallet();
  const [bnb, usdt, allowance] = await Promise.all([
    rpc().getBalance({ address: wallet }),
    rpc().readContract({ address: USDT, abi: erc20Abi, functionName: "balanceOf", args: [wallet] }),
    rpc().readContract({ address: USDT, abi: erc20Abi, functionName: "allowance", args: [wallet, ROUTER] }),
  ]);
  console.log(`Agentic Wallet (BSC): ${wallet}`);
  console.log(`  BNB (gas):                 ${fmt(bnb)}`);
  console.log(`  USDT:                      ${fmt(usdt)}`);
  console.log(`  USDT approved to Router:   ${fmt(allowance)}`);
  if (bnb === 0n) console.log("  ! No BNB: you need a little BNB on BSC to pay gas.");
}

// Sets the Router's USDT allowance to exactly <usdt> (it replaces the current allowance, it does not add)
function manualArgs(argv: string[]) {
  if (argv.includes("--fast") || argv.includes("--yes"))
    throw new Error("auto-send applies to Blitz mints and to buy/sell with --fast --yes");
  return argv;
}

export async function cmdApprove(argv: string[], deps = marketDeps): Promise<void> {
  const args = manualArgs(argv);
  const usdtStr = args[0];
  if (!usdtStr) throw new Error("usage: approve <usdt>   (use 0 to revoke)");
  const amount = parseUnits(usdtStr, 18);
  if (amount < 0n) throw new Error("usdt must be >= 0");
  const wallet = await deps.bawWallet();
  const current = await deps.usdtAllowance(wallet);
  console.log(`USDT allowance for the 42 Router: ${fmt(current)} -> ${usdtStr} (this replaces the current allowance)`);
  printTxs(wallet, [
    {
      step: amount === 0n ? "revoke the 42 Router's USDT allowance" : `approve the 42 Router to spend up to ${usdtStr} USDT in total`,
      to: USDT,
      inputData: approveUsdtCalldata(amount),
    },
  ]);
}

async function priceSchedule(market: Address, token: bigint, round: BlitzTiming) {
  const { tradingStart, tradingEnd, raceEnd } = blitzTiming(round);
  const data = encodeFunctionData({ abi: lensV2Abi, functionName: "simulateMint",
    args: [market, token, parseUnits("1", 18), true, "0x", "0x", 0n] });
  async function probe(t: number) {
    const result = await rpc().request({ method: "eth_call",
      params: [{ to: LENS, data }, "latest", {}, { time: numberToHex(t) }] });
    const [pre] = decodeFunctionResult({ abi: lensV2Abi, functionName: "simulateMint", data: result });
    return { t, price: pre.price };
  }
  const probes: PriceProbe[] = [await probe(tradingStart - 1)];
  for (let t = tradingStart; t <= tradingEnd; t += 4) {
    const batch = Array.from({ length: Math.min(4, tradingEnd - t + 1) }, (_, i) =>
      probe(t + i === tradingEnd ? raceEnd - 1 : t + i));
    // Drain failed batches before auto or rounds starts another market.
    for (const result of await Promise.allSettled(batch)) {
      if (result.status === "rejected") throw result.reason;
      probes.push(result.value);
    }
  }
  return probes;
}

async function priceClock(read: typeof priceSchedule, market: Address, tokens: bigint[], round: BlitzTiming & { roundId: unknown }) {
  // Bound RPC work from untrusted API timestamps.
  if (round.tradingEnd - round.tradingStart > 60) throw new Error("Blitz trading interval exceeds probe limit (60 s)");
  // Read every picked outcome's clock at once (each outcome has its own curve) so a slow RPC
  // costs one batch of round trips, not one per outcome.
  const results = await Promise.allSettled(tokens.map(token => read(market, token, round)));
  if (results.some(r => r.status === "rejected")) {
    throw new Error(`could not read Blitz round ${safeText(String(round.roundId), 40)}'s price clock from BSC_RPC (it must support eth_call block overrides); nothing was sent`);
  }
  const schedules = [];
  let baseEnd = round.tradingEnd;
  for (const [i, token] of tokens.entries()) {
    const schedule = blitzSchedule(round, (results[i] as PromiseFulfilledResult<PriceProbe[]>).value);
    baseEnd = Math.min(baseEnd, schedule.baseEnd);
    schedules.push({ tokenId: String(token), baseEnd: schedule.baseEnd,
      steps: schedule.steps.map(({ t, price }) => ({ t, price: formatUnits(price, 18) })),
      raceEndPrice: formatUnits(schedule.raceEndPrice, 18) });
  }
  return { ...blitzWindow(round, baseEnd), schedules };
}

const baseDeps = {
  simulateRoundTrip: async (request: ReturnType<typeof roundTripRequest>, wallet: Address) => {
    const result = await rpc().request(request);
    return parseRoundTrip(result, wallet);
  },
  priceSchedule,
  getJson,
  bnbBalance: (address: Address) => rpc().getBalance({ address }),
  gasPrice: () => rpc().getGasPrice(),
  receipt: (hash: Hex): Promise<{ status: "success" | "reverted"; blockNumber: bigint; gasUsed: bigint }> =>
    rpc().waitForTransactionReceipt({ hash, timeout: 120_000 }),
  sellAllowance: (market: Address, wallet: Address, tokenId: bigint) =>
    rpc().readContract({ address: market, abi: marketAbi, functionName: "allowance", args: [wallet, ROUTER, tokenId] }),
  sleep,
  usdtAllowance: (wallet: Address) => rpc().readContract({ address: USDT, abi: erc20Abi, functionName: "allowance", args: [wallet, ROUTER] }),
  usdtBalance: (wallet: Address) => rpc().readContract({ address: USDT, abi: erc20Abi, functionName: "balanceOf", args: [wallet] }),
  holding: (market: Address, wallet: Address, tokenId: bigint) => rpc().readContract({ address: market, abi: marketAbi, functionName: "balanceOf", args: [wallet, tokenId] }),
  simulateClaim: async (market: Address, wallet: Address, tokenId: bigint, holding: bigint) => {
    const { result } = await rpc().simulateContract({
      address: market, abi: marketAbi, functionName: "claim", account: wallet,
      args: [wallet, [tokenId], [holding]],
    });
    return result;
  },
  simPayout: (market: Address, answer: bigint, holding: bigint) => rpc().readContract({
    address: market, abi: marketAbi, functionName: "simPayout", args: [answer, holding],
  }),
  blockTime: async () => Number((await rpc().getBlock({ blockTag: "latest" })).timestamp),
  limits: fileLimits,
  readVersion, bawWallet, marketOutcomes, listedOutcomes, quoteMint, upcomingRounds,
  mintCalldata, sellCalldata, claimCalldata, approveSellCalldata, approveUsdtCalldata,
  get simulateRedeem() { return rpc().simulateContract; }, baw,
};

const marketDeps = baseDeps;

export async function cmdMarkets(args: string[], deps: Pick<typeof marketDeps, "getJson"> = marketDeps) {
  const { status, limit, category, terms } = marketOptions(args);
  if (category) {
    const { data } = await deps.getJson(`${API}/markets/categories`);
    if (!Array.isArray(data)) throw new Error("Invalid categories response");
    const slugs: string[] = data.map((c: { slug?: unknown }) => c?.slug).filter((x): x is string => typeof x === "string");
    if (!slugs.includes(category)) throw new Error(`Valid categories: ${slugs.map(s => safeText(s)).join(", ")}`);
  }
  let shown = 0, skipped = 0, malformed = 0;
  for (let offset = 0, page = 0; ; page++) {
    const query = new URLSearchParams({ status, order: "volume", limit: "100", offset: String(offset) });
    if (category) query.set("category", category);
    const { data, pagination } = await deps.getJson(`${API}/markets?${query}`);
    if (!Array.isArray(data)) throw new Error("Invalid markets response");
    for (const m of data) {
      if (m?.contractVersion !== 2) { skipped++; continue; }
      let block;
      try { block = marketBlock(m, terms); } catch { malformed++; continue; }
      if (block && shown < limit) { console.log(block); shown++; }
    }
    const more = typeof pagination?.hasMore === "boolean" ? pagination.hasMore : data.length === 100;
    if (!more || !data.length || shown >= limit) break;
    offset += data.length;
    // At most 5 requests and 500 rows, however the server pages.
    if (offset >= 500 || page >= 4) { console.log(`More markets exist. Only the first ${offset} were checked.`); break; }
  }
  if (!shown) console.log("No matching markets.");
  if (skipped && shown < limit) console.log(`Skipped ${skipped} markets on an older contract version (not supported).`);
  if (malformed) console.log(`Skipped ${malformed} malformed market rows from the API.`);
  if (shown) console.log("For details: market <address>");
}

function positions(wallet: Address, read: typeof getJson) {
  return readPositions(read, `${API}/market-data/positions?user=${wallet}&limit=1000`, 10_000, 30);
}

function claimable(wallet: Address, read: typeof getJson) {
  return readPositions(read, `${API}/market-data/closed-positions?user=${wallet}&claimed=false&limit=500`, 100_000, 300);
}

async function readPositions(read: typeof getJson, url: string, maxOffset: number, maxPages: number) {
  const rows: Position[] = [];
  // Short pages advance by their actual length. Fail at either bound so claim all never silently truncates.
  for (let offset = 0, page = 0; offset <= maxOffset && page < maxPages; page++) {
    const { data, pagination } = await read(`${url}&offset=${offset}`);
    if (!Array.isArray(data)) throw new Error("Invalid positions response");
    rows.push(...data);
    if (typeof pagination?.hasMore !== "boolean") throw new Error("Invalid positions pagination");
    if (!pagination.hasMore) return rows;
    if (!data.length) throw new Error("Invalid positions pagination: empty page with more to come");
    offset += data.length;
  }
  throw new Error("Too many positions; the positions API cannot list them all");
}

export async function cmdPositions(args: string[], deps: Pick<typeof marketDeps, "getJson" | "bawWallet"> = marketDeps) {
  if (args.length > 1) throw new Error("usage: positions [wallet]");
  const wallet = args.length ? addr(args[0], "wallet") : await deps.bawWallet();
  for (const line of positionLines(await positions(wallet, deps.getJson), await claimable(wallet, deps.getJson))) console.log(line);
}

export async function cmdMarket(argv: string[], deps = marketDeps): Promise<void> {
  const market = addr(argv[0], "market");
  await verifyMarket(market, deps.readVersion);
  const m = await deps.marketOutcomes(market);
  const prices = await deps.getJson(`${API}/markets/tokens?market_address=${market}`);
  const byId = new Map<string, any>((prices.data ?? []).map((t: any) => [String(t.tokenId), t]));
  console.log(`${safeText(m.question)}\n  status: ${safeText(m.status)}${m.resolvedAnswer ? `, resolved: ${safeText(m.resolvedAnswer, 40)}` : ""}\n`);
  for (const o of m.outcomes) {
    const t = byId.get(o.tokenId);
    console.log(`  tokenId ${String(parseTokenId(o.tokenId)).padEnd(3)} ${safeText(o.name).padEnd(28)} price ${safeText(String(t?.price ?? "?"))}  marketCap ${safeText(String(t?.marketCap ?? "?"))}`);
  }
}

function tradeArgs(argv: string[]) {
  // Auto-send needs both flags typed out.
  if (argv.includes("--no-fast")) throw new Error("--no-fast was removed: trades always use plain baw calls");
  const args = argv.filter(arg => arg !== "--fast");
  const send = args.includes("--yes");
  if (send && !argv.includes("--fast")) throw new Error("--yes requires --fast (buy/sell --fast --yes)");
  const accept = args.includes("--accept-exit-cost");
  return { args: args.filter(arg => arg !== "--yes" && arg !== "--accept-exit-cost"), send, accept };
}

function exitPercent(bps: number) {
  return (bps / 100).toFixed(2) + "%";
}

function checkExitCost(bps: number | null, accept: boolean) {
  if (!accept && (bps === null || bps >= EXIT_COST_WARN_BPS)) {
    throw new Error(`Refusing auto-send: exit cost is ${bps === null ? "unknown" : exitPercent(bps)}. To proceed, add --accept-exit-cost.`);
  }
}

async function sendTrade(label: "buy" | "sell", txs: Tx[], expect: PreviewExpectation, deps: typeof marketDeps) {
  // A sell spends no USDT, so it needs only the switch; a buy also counts against the caps.
  const spend = label === "buy" ? expect.maxUsdtOut : 0n;
  const problem = autoSendProblem(deps.limits.read(), deps.limits.usage(), spend);
  if (problem) throw new Error(`${problem}. Nothing was sent; without --fast --yes this prints the transactions for review.`);
  if (txs.length > 1) {
    printTxs(expect.wallet, txs.slice(0, -1));
    throw new Error("Run approve first, then re-run with --fast --yes.");
  }
  const result = await previewExecute(txs[0]!.inputData, expect, label, (args, timeout) => deps.baw(args, timeout, true),
    undefined, deps.receipt);
  if (result.sent && result.status !== "reverted" && spend) deps.limits.add("spent", spend);
  if (!result.sent || result.status !== "success") throw new Error(`${label}: ${result.sent ? result.status : "not sent"}`);
}

export async function cmdBuy(argv: string[], deps = marketDeps): Promise<void> {
  const { args, send, accept } = tradeArgs(argv);
  const integrator = loadIntegrator();
  const market = addr(args[0], "market");
  const raw = manualPicks(args[1]);
  const fallback = args[2];
  if (!fallback) throw new Error("usage: buy <market> <picks> <usdt> [slippage%]");
  const plan = parsePicks(raw, fallback, "<usdt>");
  const slipBps = parseSlippage(args[3], DEFAULT_SLIPPAGE_PCT);

  await verifyMarket(market, deps.readVersion);
  const wallet = await deps.bawWallet();
  const { outcomes } = await deps.marketOutcomes(market);
  if (plan.kind === "explicit") validateOutcomes(outcomes, plan.picks);
  const { legs, cost } = selectLegs(plan, outcomes);
  if (cost >= maxUint256) throw new Error("Total USDT stake is too large");
  const multi = legs.length > 1;
  const usdtStr = multi ? fmt(cost) : raw.split(":")[1] ?? fallback;
  const [balance, allowance] = await Promise.all([deps.usdtBalance(wallet), deps.usdtAllowance(wallet)]);
  if (balance < cost) throw new Error(`USDT balance ${fmt(balance)} < ${usdtStr}`);

  const quotes = await Promise.all(legs.map(async leg => {
    const q = await deps.quoteMint(market, leg.token, leg.stake, Number(fmt(leg.stake)), integrator.integratorFeeBps);
    if (q.otOut <= 0n) throw new Error("mint quote returned zero outcome tokens");
    const minOut = minimumOut(q.otOut, slipBps);
    // A zero floor would remove the slippage protection entirely.
    if (minOut <= 0n) throw new Error(`quote too small for tokenId ${leg.token}: the slippage minimum rounds to 0`);
    return { ...leg, ...q, minOut };
  }));
  let fees = 0n;
  for (const q of quotes) {
    const { token: tokenId, stake: amount, name, minOut } = q;
    fees += q.fee + q.integratorFee;
    const avgPrice = (amount * 10n ** 18n) / q.otOut;

    console.log(`Buy ${name} (tokenId ${tokenId}) with ${multi ? fmt(amount) : usdtStr} USDT`);
    console.log(`  expected:        ${fmt(q.otOut)} OT`);
    console.log(`  minimum (slip):  ${fmt(minOut)} OT  (${Number(slipBps) / 100}% slippage; below this the tx reverts)`);
    console.log(`  price:           ${fmt(q.priceBefore)} -> ${fmt(q.priceAfter)} (your buy moves the curve)`);
    console.log(`  avg paid per OT: ${fmt(avgPrice)} incl. fee`);
    console.log(`  fee:             ${fmt(q.fee)} USDT protocol + ${fmt(q.integratorFee)} USDT integrator (${describeIntegrator(integrator)})`);
  }
  if (multi) console.log(`TOTAL: ${usdtStr} USDT, fees ${fmt(fees)} USDT`);

  const txs: Tx[] = [];
  if (allowance < cost) {
    txs.push({
      step: `approve the 42 Router to spend exactly ${usdtStr} USDT`,
      to: USDT,
      inputData: deps.approveUsdtCalldata(cost),
    });
  }
  const first = quotes[0]!;
  txs.push({
    step: multi ? `buy ${legs.length} outcomes in one transaction. Binance labels this "ContractInteraction"; that is expected`
      : `buy ${first.name} with ${usdtStr} USDT (min ${fmt(first.minOut)} OT). Binance labels this "sale"; that is expected`,
    to: ROUTER,
    inputData: multi ? multiMintCalldata(market, wallet, quotes, integrator)
      : deps.mintCalldata(market, wallet, first.token, cost, first.otOut, first.minOut, Number(usdtStr), integrator),
  });
  const request = roundTripRequest(market, wallet, cost + fees, txs.at(-1)!.inputData, quotes, integrator);
  const trip = await deps.simulateRoundTrip(request, wallet).catch(() => null);
  const bps = trip && exitCostBps(trip.cost, trip.back);
  if (trip && bps !== null) {
    console.log(`  sell straight back: ${fmt(trip.back)} USDT (${exitPercent(bps)} exit cost; includes both fees and the redeem tax)`);
    if (bps >= EXIT_COST_WARN_BPS) console.log(`  WARNING: selling this position before the market resolves would currently lose ${exitPercent(bps)} of it (the redeem tax rises steeply late in a market). Plan to hold it to resolution.`);
  } else {
    console.log("  sell straight back: unknown (the RPC could not simulate it)");
  }
  if (send) checkExitCost(bps, accept);
  if (send) return sendTrade("buy", txs, {
    wallet, to: ROUTER, maxUsdtOut: cost + fees, trade: "buy",
  }, deps);
  printTxs(wallet, txs);
  if (txs.length > 1) {
    console.log("\nNote: the buy cannot be previewed until the approval is mined. Re-run this command after it is.");
  }
}

export async function cmdSell(argv: string[], deps = marketDeps): Promise<void> {
  const { args, send, accept } = tradeArgs(argv);
  const integrator = loadIntegrator();
  const market = addr(args[0], "market");
  const plan = parseSellPicks(manualPicks(args[1]), args[2]);
  const slipBps = parseSlippage(args[3], DEFAULT_SLIPPAGE_PCT);

  await verifyMarket(market, deps.readVersion);
  const wallet = await deps.bawWallet();
  const { outcomes } = await deps.marketOutcomes(market);
  const names = validateOutcomes(outcomes, plan.all ? [] : plan.picks);
  const picks = plan.all ? [...names.keys()].map(token => ({ token, amount: plan.amount })) : plan.picks;
  const legs = [];
  const txs: Tx[] = [];
  let worstExit: number | null = 0;
  let expected = 0n, minimum = 0n, fees = 0n;
  for (const pick of picks) {
    const tokenId = pick.token;
    const name = names.get(tokenId)!;
    const [holding, allowance] = await Promise.all([
      deps.holding(market, wallet, tokenId),
      deps.sellAllowance(market, wallet, tokenId),
    ]);
    if (plan.all && holding < TICK) {
      if (holding > 0n) console.log(`Skipping ${name} (tokenId ${tokenId}): holding ${fmt(holding)} OT is below the 0.01 OT tick`);
      continue;
    }
    const wanted = pick.amount ?? holding;
    const amount = (wanted / TICK) * TICK;
    // Compare the tick-aligned amount, as before: a request that rounds down to the holding is valid.
    // With `all`, an outcome that can't cover the requested amount is skipped, not fatal for the rest.
    if (plan.all && amount > holding) {
      console.log(`Skipping ${name} (tokenId ${tokenId}): holding ${fmt(holding)} OT < requested ${fmt(amount)}`);
      continue;
    }
    if (amount <= 0n || holding < TICK) throw new Error(`nothing to sell (holding ${fmt(holding)} OT) for tokenId ${tokenId}`);
    if (amount > holding) throw new Error(`amount ${fmt(amount)} > holding ${fmt(holding)} for tokenId ${tokenId}`);

    const { result } = await deps.simulateRedeem({
      address: LENS,
      abi: lensV2Abi,
      functionName: "simulateRedeem",
      args: [market, tokenId, amount, true, "0x", "0x", integrator.integratorFeeBps],
    });
    const [pre, post, quote] = result;
    const minOut = minimumOut(quote.collateralToUser, slipBps);
    if (minOut <= 0n) throw new Error(`quote too small for tokenId ${tokenId}: the slippage minimum rounds to 0`);
    const marketValue = (amount * pre.price) / 10n ** 18n;

    console.log(`Sell ${fmt(amount)} ${name} (tokenId ${tokenId})`);
    console.log(`  expected:        ${fmt(quote.collateralToUser)} USDT`);
    console.log(`  minimum (slip):  ${fmt(minOut)} USDT  (${Number(slipBps) / 100}% slippage; below this the tx reverts)`);
    console.log(`  amount x price:  ${fmt(marketValue)} USDT; the gap to "expected" is the redeem tax + fee`);
    console.log(`  price:           ${fmt(pre.price)} -> ${fmt(post.price)}`);
    console.log(`  fee:             ${fmt(quote.collateralToTreasury)} USDT protocol + ${fmt(quote.collateralToIntegrator)} USDT integrator (${describeIntegrator(integrator)})`);

    const bps = exitCostBps(amount * pre.price, quote.collateralToUser * 10n ** 18n);
    worstExit = bps === null || worstExit === null ? null : Math.max(worstExit, bps);
    console.log(`  exit cost:       ${bps === null ? "unknown" : exitPercent(bps)} of the position's market value (fees, redeem tax and price impact)`);
    if (bps !== null && bps >= EXIT_COST_WARN_BPS) console.log(`  WARNING: this sell loses ${exitPercent(bps)} to fees and the redeem tax.`);

    if (allowance < amount) {
      txs.push({
        step: `approve the 42 Router to move exactly ${fmt(amount)} ${name} (ERC-6909)`,
        to: market,
        inputData: deps.approveSellCalldata(tokenId, amount),
      });
    }
    legs.push({ token: tokenId, name, amount, minOut });
    expected += quote.collateralToUser;
    minimum += minOut;
    fees += quote.collateralToTreasury + quote.collateralToIntegrator;
  }
  const first = legs[0];
  if (!first) throw new Error("nothing to sell");
  const multi = legs.length > 1;
  if (multi) console.log(`TOTAL: expected ${fmt(expected)} USDT, minimum ${fmt(minimum)} USDT, fees ${fmt(fees)} USDT`);
  txs.push({
    step: multi ? `sell ${legs.length} outcomes in one transaction. Binance labels this "ContractInteraction"; that is expected`
      : `sell ${fmt(first.amount)} ${first.name} (min ${fmt(first.minOut)} USDT). Binance labels this "sale"`,
    to: ROUTER,
    inputData: multi ? multiSellCalldata(market, wallet, legs, integrator)
      : deps.sellCalldata(market, wallet, first.token, first.amount, first.minOut, integrator),
  });
  if (send) checkExitCost(worstExit, accept);
  if (send) return sendTrade("sell", txs, {
    wallet, to: ROUTER, maxUsdtOut: 0n, minUsdtIn: minimum,
    trade: { market, amounts: new Map(legs.map(leg => [leg.token, leg.amount])) },
  }, deps);
  printTxs(wallet, txs);
  if (txs.length > 1) console.log("\nNote: the sell cannot be previewed until the approval(s) are mined.");
}

export async function cmdClaim(input: string[], deps = marketDeps): Promise<void> {
  const argv = manualArgs(input);
  if (argv[0] !== "all") {
    await claimOne(addr(argv[0], "market"), deps);
    return;
  }
  const wallet = await deps.bawWallet();
  const candidates = claimCandidates(await positions(wallet, deps.getJson), await claimable(wallet, deps.getJson));
  let printed = 0;
  for (const address of candidates) {
    let market: Address | undefined;
    try {
      market = addr(address, "market");
      await claimOne(market, deps, wallet);
      printed++;
    } catch (error) {
      console.log(`Skipped ${market ?? "invalid address"}: ${safeText(String(error))}`);
    }
  }
  console.log(`${printed} claim transactions, ${candidates.length - printed} skipped. Each needs its own preview, yes and wait, one at a time.`);
}

async function claimOne(market: Address, deps: typeof marketDeps, knownWallet?: Address) {
  await verifyMarket(market, deps.readVersion);
  const wallet = knownWallet ?? await deps.bawWallet();
  const m = await deps.marketOutcomes(market);
  if (m.status !== "finalised" || m.resolvedAnswer === null) {
    throw new Error(`market is "${safeText(m.status)}", not finalised yet; claim after it is`);
  }
  const winnerId = resolvedWinner(m);
  const winner = safeText(m.outcomes.find(o => String(o.tokenId) === String(winnerId))?.name) || `tokenId ${winnerId}`;
  const holding = await readHolding(deps.holding, market, wallet, winnerId);
  if (holding === null) throw new Error("could not read your holding after 3 tries; try again");
  if (knownWallet && holding === 0n) throw new Error("nothing held");
  console.log(`${safeText(m.question)}\n  winner: ${winner} (tokenId ${winnerId}); you hold ${fmt(holding)}`);
  if (holding === 0n) {
    console.log("  Nothing to claim.");
    return;
  }
  printTxs(wallet, [
    {
      step: `claim ${fmt(holding)} ${winner}. Binance labels this "ContractInteraction" and shows the USDT coming in`,
      to: market,
      inputData: deps.claimCalldata(wallet, winnerId, holding),
    },
  ]);
}

export async function cmdWait(argv: string[], deps: Pick<typeof marketDeps, "receipt"> = marketDeps): Promise<void> {
  const hash = argv[0];
  if (!hash || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error("usage: wait <txHash>");
  const r = await deps.receipt(hash as Hex);
  console.log(`${r.status} | block ${r.blockNumber} | gas ${r.gasUsed} | https://bscscan.com/tx/${hash}`);
  if (r.status !== "success") process.exit(1);
}

// === BLITZ / TOKEN RACE ===
async function upcomingRounds(): Promise<any[]> {
  const res = await getJson(`${API}/token-races?limit=100`);
  if (!Array.isArray(res?.data)) throw new Error("42 API returned no rounds");
  return (res.data as any[]).filter((r) => r.tradingStart > now()).sort((a, b) => a.tradingStart - b.tradingStart);
}

async function cmdBlitzRounds(deps: typeof marketDeps): Promise<void> {
  const rounds = (await deps.upcomingRounds()).slice(0, 5);
  for (const r of rounds) {
    let timing;
    try { timing = blitzTiming(r); } catch { continue; }
    const { tradingStart: baseStart, raceStart, tradingEnd, raceEnd } = timing;
    let market = "?";
    const symbols = Array.isArray(r.symbols) ? r.symbols.map((x: unknown) => safeText(x)).join(" / ") : "?";
    const utc = (seconds: number) => new Date((seconds % 86400) * 1000).toISOString().slice(11, 19);
    let clock = "clock unavailable";
    try {
      const address = addr(r.marketAddress, "market");
      market = address;
      const { outcomes } = await deps.listedOutcomes(address);
      const { baseEnd } = await priceClock(deps.priceSchedule, address, [parseTokenId(outcomes[0]?.tokenId)], r);
      clock = `base ${utc(baseStart)}-${utc(baseEnd)} (first outcome; --quote checks your picks)`;
    } catch { /* Still show the API phases. */ }
    const live = raceStart < tradingEnd ? `  live -${utc(tradingEnd)}` : "";
    console.log(`round ${safeText(String(r.roundId), 40)}  ${market}  ${clock}  race starts ${utc(raceStart)}${live}  race ends ${utc(raceEnd)} UTC (in ${baseStart - now()}s)  ${symbols}`);
  }
}

// Execute errors that Binance raises before anything is signed, so retrying cannot double-send:
// another tx still pending, simulation failed, risk-blocked, Developer Mode expired or over the cap
const EXECUTE_REJECTED_BEFORE_BROADCAST = new Set([351716, 953401, 351805, 351803, 351802, 351804]);

// "not-sent": nothing was broadcast, safe to retry. Once broadcast, never retry: the tx may still land.
type SendResult =
  | { sent: false }
  | { sent: true; hash: Hex; status: "success" | "reverted" | "unconfirmed" };

async function receiptStatus(hash: Hex) {
  return (await rpc().waitForTransactionReceipt({ hash, timeout: 120_000 })).status;
}

function previewArgs(data: Hex, expect: Pick<PreviewExpectation, "wallet" | "to">) {
  return ["contract-call", "preview", "--binanceChainId", BINANCE_CHAIN_ID, "--from", expect.wallet,
    "--to", expect.to, "--value", "0", "--inputData", data];
}

const PREVIEW_TIMEOUT_MS = 5000;
const NO_CLEAN_PREVIEW = "no clean preview before the cutoff";
const THREE_REJECTIONS = "three executes rejected before broadcast";
type PreviewHit = { preview: unknown; arrived: number; previewMs: number; previews: number };
type ExecuteTiming = { executeMs?: number; broadcastAt?: number | null };

const OPEN_BLOCK_POLL_MS = 100;
const OPEN_BLOCK_READ_TIMEOUT_MS = 1000;
// Start watching blocks shortly before the open; stop waiting for one this long after it.
export const OPEN_BLOCK_WATCH_LEAD_MS = 500;
export const OPEN_BLOCK_FALLBACK_MS = 1500;

/** Wait until the chain has a block at or after the round's trading start, so the first preview can pass and
 * Binance never caches an expected "not open yet" failure. Returns the time the block was seen, the fallback time
 * if no such block was seen by then (RPC down or behind), or null once the deadline or a stop arrives. */
export async function waitForOpenBlock(tradingStart: number, deadline: number, blockTime: () => Promise<number>,
  now: () => number, sleep: (ms: number) => Promise<unknown>, stopped?: () => boolean): Promise<{ at: number; seen: boolean } | null> {
  const watchFrom = tradingStart * 1000 - OPEN_BLOCK_WATCH_LEAD_MS;
  if (now() < watchFrom) await sleep(watchFrom - now());
  const fallback = tradingStart * 1000 + OPEN_BLOCK_FALLBACK_MS;
  while (!stopped?.() && now() < deadline) {
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const time = await Promise.race([blockTime(), new Promise<number>(r => { timer = setTimeout(() => r(-1), OPEN_BLOCK_READ_TIMEOUT_MS); })])
        .finally(() => clearTimeout(timer));
      if (time >= tradingStart) return { at: now(), seen: true };
    } catch {}
    if (now() >= fallback) return now() < deadline ? { at: now(), seen: false } : null;
    await sleep(Math.min(OPEN_BLOCK_POLL_MS, Math.max(0, deadline - now())));
  }
  return null;
}

/** One preview of the exact mint. Binance caches a failed simulation per identical request, so a failed preview
 * is never repeated: the attempt ends and the caller skips the round. */
export async function previewOnce(data: Hex, expect: PreviewExpectation, runBaw: typeof baw,
  { deadline, now, missed }: { deadline: number; now: () => number; missed?: (reason: string, count: number) => void }): Promise<PreviewHit | null> {
  const at = now();
  let reason = "window closed";
  if (at < deadline) {
    try {
      const preview = await runBaw(previewArgs(data, expect), PREVIEW_TIMEOUT_MS);
      const arrived = now();
      const bad = arrived >= deadline ? "window closed" : cleanPreview(preview, expect);
      if (!bad) return { preview, arrived, previewMs: arrived - at, previews: 1 };
      reason = bad;
    } catch (error) {
      reason = String(error);
    }
  }
  missed?.(reason, at < deadline ? 1 : 0);
  return null;
}

function timedExecute(run: typeof baw, now: () => number, start: number,
  timing: ExecuteTiming) {
  return async (args: string[]) => {
    const began = now();
    timing.broadcastAt = null;
    try {
      const response = await run(args);
      if (response?.success === true && response.data?.status === "BROADCASTED")
        timing.broadcastAt = Number(((now() - start) / 1000).toFixed(1));
      return response;
    } finally {
      timing.executeMs = now() - began;
    }
  };
}

// Preview, execute only if the preview is clean, then wait for the receipt
export async function previewExecute(data: Hex, expect: PreviewExpectation, label: string, runBaw = baw,
  hooks?: { log?: (message: string) => void; beforeExecute: (preview: any) => boolean; receipt?: typeof receiptStatus },
  receipt = marketDeps.receipt, previewed?: PreviewHit,
): Promise<SendResult> {
  const log = hooks?.log ?? ((message: string) => console.log(safeLines(message)));
  let p: any;
  try {
    p = previewed ? previewed.preview : await runBaw(previewArgs(data, expect));
  } catch (err) {
    log(`  ${label}: preview failed (${(err as Error).message}); not sending`);
    return { sent: false };
  }
  const bad = cleanPreview(p, expect);
  if (bad) {
    log(`  ${label}: preview not clean (${bad}); not sending`);
    return { sent: false };
  }

  if (hooks && !hooks.beforeExecute(p)) return { sent: false };
  let e;
  try {
    e = await runBaw(["contract-call", "execute", "--requestId", p.data.requestId]);
  } catch (err) {
    // The CLI died mid-execute: we can't tell whether it broadcast, so stop rather than retry
    log(`  ${label}: execute failed (${(err as Error).message}). Check \`baw wallet tx-history --json\` before trying again.`);
    return { sent: true, hash: "0x" as Hex, status: "unconfirmed" };
  }
  if (e?.success !== true || e.data?.status !== "BROADCASTED") {
    if (e?.data?.status === "PENDING_CONFIRMATION") {
      log(`  ${label}: waiting for confirmation in the Binance App (order ${e.data.orderId}); not retrying`);
      return { sent: true, hash: "0x" as Hex, status: "unconfirmed" };
    }
    if (e?.success === false && EXECUTE_REJECTED_BEFORE_BROADCAST.has(Number(e.error?.code))) {
      log(`  ${label}: execute rejected before broadcast ${JSON.stringify(e.error)}`);
      return { sent: false };
    }
    // Anything else might have been submitted, so stop instead of risking a second send
    log(
      `  ${label}: execute returned an unrecognised result ${JSON.stringify(e?.error ?? e?.data)}; not retrying.` +
        " Check `baw wallet tx-history --json`.",
    );
    return { sent: true, hash: "0x" as Hex, status: "unconfirmed" };
  }
  const hash = e.data.txHash;
  if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
    log(`  ${label}: broadcast reported a malformed txHash ${JSON.stringify(hash)}; not retrying`);
    return { sent: true, hash: "0x" as Hex, status: "unconfirmed" };
  }
  try {
    const status = hooks?.receipt ? await hooks.receipt(hash as Hex) : (await receipt(hash as Hex)).status;
    log(`  ${label}: ${status} https://bscscan.com/tx/${hash}`);
    return { sent: true, hash: hash as Hex, status };
  } catch {
    log(`  ${label}: broadcast but not confirmed within 120s: https://bscscan.com/tx/${hash}`);
    return { sent: true, hash: hash as Hex, status: "unconfirmed" };
  }
}

// REST read that survives transient failures; returns null if it keeps failing
export async function marketOutcomesRetry(market: Address, read: typeof marketOutcomes = marketOutcomes, log = console.log, signal?: AbortSignal, pause = sleep) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await read(market, signal);
    } catch (err) {
      if (signal?.aborted) {
        log(`  (42 API aborted: ${safeText(String(err), 500)})`);
        return null;
      }
      if (signal && attempt === 2) {
        log(`  (42 API error: ${safeText(String(err), 500)})`);
        return null;
      }
      log(`  (42 API error: ${safeText((err as Error)?.message, 500)}; retrying)`);
      if (!signal) await pause(2000);
      else {
        try { await delay(2000, undefined, { signal }); }
        catch (error) {
          if (!signal.aborted) throw error;
          return null;
        }
      }
    }
  }
  return null;
}

// Round IDs are also printed as arguments in the copyable dry-run command.
const ROUND_ID = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;

// Legs are quoted independently. In 42 markets each outcome token has its own bonding curve, so earlier
// legs of the multicall do not move a later leg's price: a read-only eth_call of a 3-leg multicall at
// 200 USDT per leg with floors 0.01% under these independent quotes filled (BSC, 2026-12-20), and Lens
// simulateMints returns the same per-leg quotes. The 10% Blitz floor is therefore per leg, not cumulative.
// This depends on separate curves per outcome: a market type that shares a curve across outcomes would
// need sequential quotes (Lens simulateMints) before multi-leg mints are allowed on it.
async function quoteLegs(market: Address, wallet: Address, legs: ReturnType<typeof selectLegs>["legs"],
  integrator: ReturnType<typeof loadIntegrator>, quote: typeof quoteMint) {
  const quotes = await Promise.all(legs.map(async leg => {
    const q = await quote(market, leg.token, leg.stake, Number(fmt(leg.stake)), integrator.integratorFeeBps);
    if (q.otOut <= 0n) throw new Error("mint quote returned zero outcome tokens");
    const minOut = minimumOut(q.otOut, BigInt(BLITZ_SLIPPAGE_PCT * 100));
    if (minOut <= 0n) throw new Error("quote too small");
    return { ...leg, ...q, minOut };
  }));
  const data = multiMintCalldata(market, wallet, quotes, integrator);
  const details = quotes.map(q => ({ tokenId: String(q.token), outcome: q.name, stake: fmt(q.stake),
    otOut: fmt(q.otOut), minimum: fmt(q.minOut), protocolFee: fmt(q.fee), integratorFee: fmt(q.integratorFee) }));
  return { data, details };
}

// A transient RPC error must not leave a leg unmeasured (an unmeasured winner is never auto-claimed),
// so each read is retried a few times before it is given up as unknown.
async function readBalance(read: () => Promise<bigint>) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await read(); } catch {}
  }
  return null;
}

function readHolding(read: typeof marketDeps.holding, market: Address, wallet: Address, token: bigint) {
  return readBalance(() => read(market, wallet, token));
}

function holdings(legs: Leg[], market: Address, wallet: Address, read: typeof marketDeps.holding) {
  return Promise.all(legs.map(l => readHolding(read, market, wallet, l.token)));
}

async function measureMint(legs: Leg[], market: Address, wallet: Address, read: typeof marketDeps.holding,
  before: Awaited<ReturnType<typeof holdings>>) {
  const after = await holdings(legs, market, wallet, read);
  legs.forEach((leg, i) => {
    const a = after[i], b = before[i];
    if (a != null && b != null && a > b) leg.sessionAmount = a - b;
  });
}

async function expectedPayout(d: Pick<AutoDeps, "simulateClaim" | "simPayout">, market: Address,
  wallet: Address, token: bigint, amount: bigint, safe = () => true) {
  if (amount <= 0n || !safe()) return null;
  let payout = await d.simulateClaim(market, wallet, token, amount).catch(() => 0n);
  if ((typeof payout !== "bigint" || payout <= 0n) && safe())
    payout = await d.simPayout(market, token, amount).catch(() => 0n);
  return typeof payout === "bigint" && payout > 0n ? payout : null;
}

export async function cmdBlitz(argv: string[], deps: typeof marketDeps & { exit?: (code: number) => void } = marketDeps): Promise<void> {
  if (argv[0] === "auto") return cmdAuto(argv.slice(1), deps);
  if (argv[0] === "rounds") return cmdBlitzRounds(deps);
  const integrator = loadIntegrator();
  const pickRaw = argv[0];
  const usdtStr = argv[1];
  const yes = argv.includes("--yes");
  const dryRun = argv.includes("--dry-run");
  const quote = argv.includes("--quote");
  if (argv.includes("--no-fast")) throw new Error("--no-fast was removed: Blitz always uses plain baw calls");
  const modes = argv.filter(arg => ["--yes", "--dry-run", "--quote"].includes(arg));
  if (!pickRaw || !usdtStr || modes.length !== 1) {
    throw new Error(
      "usage: blitz <picks> <usdt> [--round <roundId> --market <address>] (--yes | --quote | --dry-run)\n" +
        "  --yes requires --round and --market, as --quote prints them. It sends the mint (and the claim if a pick wins)\n" +
        "  without asking, because a Blitz base-price window lasts only seconds.\n" +
        "  --quote prints the quote and the command without waiting. --dry-run waits for the window and previews but never sends.",
    );
  }
  const index = argv.indexOf("--round");
  const id = index < 0 ? undefined : argv[index + 1];
  if ((yes || index >= 0) && (!id || !ROUND_ID.test(id) || index !== argv.lastIndexOf("--round"))) {
    throw new Error("specify one --round <roundId> from blitz rounds or --quote");
  }
  const marketIndex = argv.indexOf("--market");
  if (marketIndex >= 0 && (!id || marketIndex !== argv.lastIndexOf("--market")))
    throw new Error("specify --market <address> only once and only with --round");
  // Round IDs restart daily, so --yes must also pin the market the user was quoted.
  if (yes && marketIndex < 0) throw new Error("--yes requires --market <address>; run the command exactly as --quote printed it");
  const pinnedMarket = marketIndex < 0 ? undefined : addr(argv[marketIndex + 1], "market");
  const plan = parsePicks(pickRaw, usdtStr, "<usdt>");
  const rounds = await deps.upcomingRounds();
  const current = now();
  const round = selectBlitzRound(rounds, id, quote, current);
  if (!round) throw new Error(id === undefined ? "no upcoming Blitz round" : `Blitz round ${id} not found or already started`);
  const market = addr(round.marketAddress, "market");
  if (pinnedMarket && market !== pinnedMarket)
    throw new Error(`Blitz round ${id} is market ${market}, not the given ${pinnedMarket}; nothing was sent. Quote again`);
  const { tradingStart, tradingEnd } = blitzTiming(round);
  if (!(round.tradingStart > current + ENTRY_LEAD_SECONDS)) throw new Error("Blitz round needs more than 8 seconds before trading starts");
  if (typeof round.roundId === "string" ? !ROUND_ID.test(round.roundId) : !Number.isSafeInteger(round.roundId) || round.roundId < 0) {
    throw new Error("invalid Blitz round ID");
  }
  const roundId = safeText(String(round.roundId), Infinity);
  await verifyMarket(market, deps.readVersion);
  const wallet = await deps.bawWallet();

  const listed = await deps.marketOutcomes(market);
  assertRoundOnChain(market, round, listed);
  const { outcomes } = listed;
  const { legs, cost: amount } = selectLegs(plan, outcomes);
  const allowance = await deps.usdtAllowance(wallet);
  const short: string[] = [];
  if (allowance < amount) short.push(`Router allowance ${fmt(allowance)} < ${fmt(amount)} USDT. Approve ahead of time: bun scripts/baw-42.ts approve ${fmt(amount)}`);
  if (await deps.usdtBalance(wallet) < amount) short.push(`USDT balance below round cost ${fmt(amount)}`);
  if (!dryRun) {
    const problem = autoSendProblem(deps.limits.read(), deps.limits.usage(), amount);
    if (problem && quote) short.push(problem);
    else if (problem) throw new Error(`${problem}. Nothing was sent.`);
  }
  // A quote sends nothing, so it only warns; --yes and --dry-run stop before the round.
  if (short.length && !quote) throw new Error(short[0]);
  const { data, details } = await quoteLegs(market, wallet, legs, integrator, deps.quoteMint);
  const { baseEnd, entryStart, entryEnd, usable, schedules } =
    await priceClock(deps.priceSchedule, market, legs.map(l => l.token), round);
  if (!usable) throw new Error("no base-price window");
  for (const q of details) {
    console.log(`Round ${roundId} (${market}): ${q.tokenId}=${q.outcome}, ${q.stake} USDT -> ~${q.otOut} OT (min ${q.minimum}, ${BLITZ_SLIPPAGE_PCT}% slippage), fee ${q.protocolFee} USDT protocol + ${q.integratorFee} USDT integrator (${describeIntegrator(integrator)})`);
  }
  if (legs.length === outcomes.length) {
    console.log(`Picks cover all ${legs.length} outcomes: this seeds the round (one of them must win, but fees and later buyers decide whether the payout beats the cost).`);
  }
  for (const { tokenId, steps, raceEndPrice } of schedules) {
    const prices = steps.length === 1
      ? `${steps[0]!.price} for the whole trading window`
      : steps.map(p => `${p.price} from +${p.t - tradingStart}s`).join(", ");
    console.log(`  Price clock (on-chain) token ${tokenId} (USDT/token): ${prices}. At race end: ${raceEndPrice}.`);
  }
  const seconds = tradingStart - now();
  console.log(`  Round cost ${fmt(amount)} USDT locked until settlement. Base-price window opens in ${seconds}s and lasts ${baseEnd - tradingStart}s. Trading closes +${tradingEnd - tradingStart}s. Sending stops at +${entryEnd - tradingStart}s.`);
  if (quote || dryRun) {
    const picks = legs.map(l => `${l.token}:${fmt(l.stake)}`).join(",");
    const command = `bun scripts/baw-42.ts blitz ${picks} ${usdtStr} --round ${roundId} --market ${market} --yes`;
    if (quote) {
      console.log(command);
      console.log(`Run it before trading starts in ${seconds}s (8s cutoff). Nothing was sent.`);
      for (const problem of short) console.log(`  WARNING: ${problem}. --yes will refuse until this is fixed.`);
      return;
    }
    // No runnable --yes line here: this round's window is used by the dry run itself.
    console.log(`  Picks: ${picks}`);
    console.log("This dry run uses that round's window; to enter, quote a later round with --quote.");
  }

  const start = tradingStart * 1000;
  const retryDeadline = entryEnd * 1000;
  const mintExpect: PreviewExpectation = { wallet, to: ROUTER, maxUsdtOut: amount };
  // Preview only once the chain has a block at or after the open: an earlier preview would fail, and Binance
  // caches that failure for the identical request.
  let opened: Awaited<ReturnType<typeof waitForOpenBlock>> | undefined;
  const burst = async () => {
    if (opened === undefined) {
      opened = await waitForOpenBlock(tradingStart, retryDeadline, deps.blockTime, Date.now, deps.sleep);
      if (opened) console.log(`  timing: ${opened.seen ? "open block seen" : "no block after the open seen yet; previewing anyway"} at +${((opened.at - start) / 1000).toFixed(1)}s`);
    }
    if (!opened) {
      console.log(`  timing: ${NO_CLEAN_PREVIEW} (0 previews, no block after the open before the cutoff)`);
      return null;
    }
    return previewOnce(data, mintExpect, deps.baw, {
      deadline: retryDeadline, now: Date.now,
      missed: (reason, count) => console.log(safeLines(`  timing: ${NO_CLEAN_PREVIEW} (${count} preview${count === 1 ? "" : "s"}, ${reason})`)),
    });
  };
  const describe = (hit: PreviewHit) => `first clean preview at ${hit.arrived >= start ? "+" : ""}${((hit.arrived - start) / 1000).toFixed(1)}s` +
    ` (took ${(hit.previewMs / 1000).toFixed(1)}s)`;
  if (dryRun) {
    const hit = await burst();
    if (hit) console.log(`  timing: ${describe(hit)}`);
    if (hit) console.log("  dry run: preview clean");
    console.log(`  dry run result: ${hit ? "clean" : NO_CLEAN_PREVIEW}; nothing sent`);
    return;
  }

  // Read the baseline close to the round, without spending the opening seconds on RPC.
  const prepareIn = start - 2000 - Date.now();
  if (prepareIn > 0) await deps.sleep(prepareIn);

  // Every exit from here says how to recover. Ctrl-C prints a message for the stage it interrupts:
  // a mint or claim in flight may or may not land, so those messages say how to check.
  const recovery = `When the round is finalised, check and claim with: bun scripts/baw-42.ts claim ${market}`;
  let stage: "mint" | "settle" | "claim" = "mint";
  const stop = () => {
    console.log(safeLines({
      mint: `Stopped while sending the mint; it may or may not have been sent. Check baw wallet tx-history --json. If it was sent:\n${recovery}`,
      settle: `Stopped before claiming; your stake stays in the round.\n${recovery}`,
      claim: `Stopped while claiming; the claim may still land. Check with: bun scripts/baw-42.ts claim ${market} (it says "Nothing to claim" if it landed).`,
    }[stage]));
    (deps.exit ?? process.exit)(130);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    // Retry only while nothing has been broadcast, so a slow receipt never causes a second mint
    const baseline = await holdings(legs, market, wallet, deps.holding);
    let mint: SendResult = { sent: false };
    let rejected = 0;
    while (!mint.sent && Date.now() < retryDeadline) {
      const hit = await burst();
      if (!hit) break;
      if (Date.now() < start) await deps.sleep(start - Date.now());
      const timing: ExecuteTiming = {};
      mint = await previewExecute(data, mintExpect, "mint", timedExecute(deps.baw, Date.now, start, timing), {
        beforeExecute: () => Date.now() >= entryStart * 1000 && Date.now() < retryDeadline,
      }, deps.receipt, hit);
      console.log(`  timing: ${describe(hit)}` +
        (timing.executeMs === undefined ? ", execute skipped" : `, execute took ${(timing.executeMs / 1000).toFixed(1)}s`) +
        (timing.broadcastAt == null ? "" : `, broadcast at +${timing.broadcastAt.toFixed(1)}s`));
      if (!mint.sent && timing.executeMs !== undefined && ++rejected >= 3) {
        console.log(`  ${THREE_REJECTIONS}; nothing was bought.`);
        return;
      }
      if (!mint.sent && Date.now() < retryDeadline) await deps.sleep(Math.min(250, retryDeadline - Date.now()));
    }
    if (!mint.sent) {
      console.log("  Missed the window; nothing was bought.");
      return;
    }
    if (mint.status === "reverted") {
      console.log("  The mint reverted on-chain (only gas was spent); nothing was bought.");
      return;
    }
    deps.limits.add("spent", amount);
    stage = "settle";
    if (mint.status === "unconfirmed") {
      console.log(`  Mint unconfirmed. Check baw wallet tx-history --json. ${recovery}`);
      return;
    }
    await measureMint(legs, market, wallet, deps.holding, baseline);

    // Settlement: Lens getUserState reverts on ended Blitz markets, so use REST + balanceOf.
    // Rounds settled about 15s after raceEnd in testing; give up after 5 minutes.
    const deadline = round.raceEnd + 300;
    let m = await marketOutcomesRetry(market, deps.marketOutcomes, console.log, undefined, deps.sleep);
    while (m?.status !== "finalised" && now() < deadline) {
      await deps.sleep(4000);
      m = (await marketOutcomesRetry(market, deps.marketOutcomes, console.log, undefined, deps.sleep)) ?? m;
    }
    if (!m || m.status !== "finalised" || m.resolvedAnswer === null) {
      console.log(`  Round not finalised after 5 minutes (status: ${safeText(m?.status) || "unknown"}).\n  ${recovery}`);
      return;
    }
    let winnerId: bigint;
    try { winnerId = resolvedWinner(m); } catch (error) {
      console.log(`  ${safeText(String(error), 500)}\n  ${recovery}`);
      return;
    }
    const winner = outcomes.find((o) => parseTokenId(o.tokenId) === winnerId)?.name ?? `tokenId ${winnerId}`;
    console.log(`  Winner: ${safeText(winner)}.`);
    for (const l of legs) console.log(`  ${l.token}=${l.name} (${fmt(l.stake)} USDT): ${l.token === winnerId ? "won" : "lost"}`);
    const leg = legs.find(l => l.token === winnerId);
    if (!leg) {
      console.log(`  Nothing to claim. Round net ${fmt(-amount)} USDT.`);
      return;
    }
    const unclaimed = `Round net so far ${fmt(-amount)} USDT before any claim. ${recovery}`;
    try {
      const { token: tokenId, sessionAmount: holding } = leg;
      if (!holding || await deps.holding(market, wallet, tokenId) < holding) {
        console.log(`  Session winning balance unavailable. ${unclaimed}`);
        return;
      }
      const payout = await expectedPayout(deps, market, wallet, tokenId, holding);
      if (!payout) {
        console.log(`  Could not verify the expected payout. ${unclaimed}`);
        return;
      }
      const before = await deps.usdtBalance(wallet);
      const claimData = deps.claimCalldata(wallet, tokenId, holding);
      stage = "claim";
      const claim = await previewExecute(claimData, { wallet, to: market, maxUsdtOut: 0n, minUsdtIn: payout, claimToken: tokenId }, "claim", deps.baw, undefined, deps.receipt);
      if (!claim.sent || claim.status !== "success") {
        console.log(`  Claim not completed. ${recovery}`);
        return;
      }
      const after = await deps.usdtBalance(wallet);
      const received = after > before ? after - before : 0n;
      deps.limits.add("returned", received < payout ? received : payout);
      console.log(`  Claimed ${fmt(after - before)} USDT. Round net ${fmt(after - before - amount)} USDT.`);
    } catch (err) {
      console.log(safeLines(`  Error while claiming: ${(err as Error).message}\n  ${recovery}`));
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

const autoDeps = {
  ...marketDeps, now, nowMs: () => Date.now(), sleep,
  autoReceipt: (hash: Hex, deadline?: number) => {
    if (deadline === undefined) return receiptStatus(hash);
    const timeout = Math.min(120_000, deadline * 1000 - Date.now());
    if (timeout <= 0) throw new Error("Sweep deadline reached");
    return rpc().waitForTransactionReceipt({ hash, timeout }).then(r => r.status);
  },
  outcomes: (market: Address, deadline?: number) => {
    const remaining = deadline === undefined ? 30_000 : deadline * 1000 - Date.now();
    if (remaining <= 0) return Promise.resolve(null);
    return marketOutcomesRetry(market, marketOutcomes, console.error, AbortSignal.timeout(Math.min(30_000, remaining)));
  },
  allowance: (wallet: Address) => rpc().readContract({
    address: USDT, abi: erc20Abi, functionName: "allowance", args: [wallet, ROUTER],
  }),
  balance: (wallet: Address) => rpc().readContract({
    address: USDT, abi: erc20Abi, functionName: "balanceOf", args: [wallet],
  }),
  emit: (event: Record<string, unknown>) => console.log(JSON.stringify(event)),
  signals(handler: () => void) {
    process.on("SIGINT", handler);
    process.on("SIGTERM", handler);
    return () => {
      process.off("SIGINT", handler);
      process.off("SIGTERM", handler);
    };
  },
  exit: () => process.exit(130),
};

const CONTRACT_ERROR = /^(35180[1-6]|351716|953401)$/;
const sessionMessage = "Binance Agentic Wallet session ended; sign in again, then restart";

async function connected(run: typeof baw) {
  try {
    const response = await run(["wallet", "status"]);
    return response?.success !== false && (response?.data?.status ?? response?.status) === "CONNECTED";
  } catch { return false; }
}

async function cmdAuto(args: string[], deps: typeof marketDeps) {
  const config = parseAuto(args);
  let wallet: Address;
  try { wallet = await deps.bawWallet(); }
  catch (error) {
    if (error instanceof BawVersionError || await connected(deps.baw)) throw error;
    autoDeps.emit({ event: "stop", live: config.live, reason: "session_expired", message: sessionMessage });
    return;
  }
  await withAutoLock(config, wallet, { ...autoDeps, ...deps });
}

export async function withAutoLock(config: ReturnType<typeof parseAuto>, wallet: Address,
  deps: Omit<AutoDeps, "journal" | "ownsLock">, acquire = lockWallet) {
  let interrupted = false;
  let handle = () => { interrupted = true; };
  const unsubscribe = deps.signals(() => handle());
  try {
    let journal;
    try { journal = acquire(wallet, undefined, config.reconciled); }
    catch (error) {
      deps.emit({ event: "start_refused", live: config.live, message: safeText(String(error), 500) });
      throw error;
    }
    const { release, ownsLock } = journal;
    process.once("exit", release);
    try {
      return await runAuto(config, wallet, { ...deps, ownsLock, journal, signals(handler) {
        handle = handler;
        if (interrupted) handler();
        return () => {};
      } });
    } finally {
      process.off("exit", release);
      release();
    }
  } finally { unsubscribe(); }
}

export type AutoDeps = Pick<typeof autoDeps, "nowMs" | "now" | "sleep" | "autoReceipt" | "outcomes" | "allowance" |
  "bnbBalance" | "gasPrice" | "balance" | "holding" | "simulateClaim" | "simPayout" | "emit" | "signals" | "exit" | "upcomingRounds" | "readVersion" | "quoteMint" | "priceSchedule" | "baw" | "blockTime" | "limits"> & { ownsLock: () => boolean; journal: ReturnType<typeof lockWallet> };

export async function runAuto(config: ReturnType<typeof parseAuto>, wallet: Address, d: AutoDeps) {
  const sessionStart = d.now();
  const s = new Session(config, d.now);
  const { live } = config;
  let maxCost = config.pick.cost;
  const approve = () => `bun scripts/baw-42.ts approve ${fmt(BigInt(config.maxRounds) * maxCost)}`;
  const readFailures = new Map<Entry, number>();
  const expired = (deadline?: number) => deadline !== undefined && d.now() >= deadline;
  const integrator = loadIntegrator();
  const emit = (event: string, fields: Record<string, unknown>) => d.emit({ event, live, ...fields });
  for (const r of d.journal.entered) s.restore(r);
  let halted = false;
  let reconcile = false;
  let exitAfterSend = false;
  let interrupted = false;
  let sending: Entry | undefined;
  const unsubscribe = d.signals(() => {
    if (interrupted) {
      if (sending) {
        exitAfterSend = true;
        emit("exit_after_send", { roundId: sending.id, market: sending.market, message: "Exiting when current send resolves" });
        return;
      }
      emit("stop", { reason: "second signal", ...s.recovery() });
      d.exit();
    }
    interrupted = true;
    s.reason ||= "signal";
  });

  let sweeping = false;
  let stopDetails: Record<string, unknown> = {};
  async function checkGas() {
    // Both reads retry; if either still fails the floor is unknown and live mode stops (fail closed).
    const [balance, price] = await Promise.all([
      readBalance(() => d.bnbBalance(wallet)),
      readBalance(() => d.gasPrice()),
    ]);
    const estimate = 2n * (price ?? 0n) * 1_500_000n;
    const floor = estimate > config.minBnb ? estimate : config.minBnb;
    if (balance !== null && price !== null && balance >= floor) return;
    const reason = balance === null || price === null ? "gas_unknown" : "low_gas";
    const details = { balance: balance === null ? null : fmt(balance), floor: price === null ? null : fmt(floor), unit: "BNB" };
    if (!live) emit("warning", { reason, ...details });
    else if (!s.reason) {
      s.reason = reason;
      stopDetails = details;
    }
  }

  type SendOptions =
    | { action: "mint"; tradingStart: number; entryStart: number; entryEnd: number }
    | { action: "claim"; minUsdtIn: bigint; deadline: number | undefined };

  async function send(entry: Entry, data: Hex, allowed: () => boolean, options: SendOptions) {
    const { action } = options;
    const mint = options.action === "mint";
    const deadline = mint ? undefined : options.deadline;
    const expect: PreviewExpectation = { wallet, to: mint ? ROUTER : entry.market, maxUsdtOut: mint ? entry.cost : 0n,
      ...(!mint && { minUsdtIn: options.minUsdtIn, claimToken: entry.winner!.token }) };
    const fields = { roundId: entry.id, action } as const;
    const timing: ExecuteTiming & { previewMs?: number; previews?: number } = {};
    let clean = false;
    let deferred = false;
    let payment = 0n;
    let requestId = "";
    let journalBegun = false;
    let intentFailure = "an error occurred after recording intent";
    let executeAttempted = false;
    let result: SendResult = { sent: false };
    try {
      let failed = false;
      // Keep any session failure through the winner and execute, including overlapping replies.
      const run = async (args: string[], previewTimeoutMs?: number) => {
        try {
          const response = await d.baw(args, previewTimeoutMs);
          // Contract-level rejections (reverts, limits, one-at-a-time) are not session problems; skip the
          // extra status call for them so a retry inside the 10 s window stays quick.
          failed ||= response?.success !== true && !CONTRACT_ERROR.test(String(response?.error?.code ?? response?.code ?? ""));
          return response;
        } catch (error) {
          failed = true;
          throw error;
        }
      };
      let hit: PreviewHit | null = null;
      let execute = run;
      if (mint) {
        const start = options.tradingStart * 1000;
        // See cmdBlitz: wait for a block after the open, then preview the exact mint once.
        const opened = await waitForOpenBlock(options.tradingStart, options.entryEnd * 1000, d.blockTime, d.nowMs, d.sleep,
          () => !!s.reason);
        if (!opened) emit("preview", { ...fields, clean: false, previews: 0, message: "no block after the open before the cutoff" });
        else hit = await previewOnce(data, expect, run, {
          deadline: options.entryEnd * 1000, now: d.nowMs,
          missed(reason, previews) {
            emit("preview", { ...fields, clean: false, previews, message: safeText(reason, 500) });
          },
        });
        if (hit) {
          if (d.nowMs() < start) await d.sleep(start - d.nowMs());
          timing.previewMs = hit.previewMs;
          timing.previews = hit.previews;
          execute = timedExecute(run, d.nowMs, start, timing);
        }
      }
      if (!mint || hit) result = await previewExecute(data, expect, action, execute, {
        receipt(hash) {
          d.journal.broadcast(hash);
          if (expired(deadline)) throw new Error("Sweep deadline reached");
          return d.autoReceipt(hash, deadline);
        },
        log(message) {
          if (!clean) emit("preview", { ...fields, clean, message: safeText(message, 500) });
          else console.error(safeLines(message));
        },
        beforeExecute(p) {
          clean = true;
          emit("preview", { ...fields, clean });
          deferred = !allowed();
          if (!live || deferred || reconcile) return false;
          if (!d.ownsLock()) throw new Error("Lost wallet lock");
          requestId = p.data.requestId;
          if (!mint) payment = previewClaimPayment(p.data.simulationResult.balanceChanges, wallet);
          d.journal.begin({ ...fields, market: entry.market, stake: fmt(entry.cost), requestId },
            mint ? entry : undefined);
          journalBegun = true;
          if (!d.ownsLock()) {
            intentFailure = "the lock was lost after recording intent";
            throw new Error("Lost lock while recording intent");
          }
          // Fsync and lock verification can consume the remaining window.
          deferred = !allowed();
          if (deferred) {
            d.journal.finish("rejected");
            return false;
          }
          executeAttempted = true;
          sending = entry;
          return true;
        },
      }, undefined, hit ?? undefined);
      if (sending) {
        const status = !result.sent ? "rejected" : result.status === "success" || result.status === "reverted"
          ? result.status : "unconfirmed";
        d.journal.finish(status);
        reconcile = status === "unconfirmed";
      }
      if ((failed || (result.sent && result.hash === "0x")) && !await connected(d.baw) && !reconcile) {
        halted = true;
        s.reason = "session_expired";
        stopDetails = { message: sessionMessage };
        if (sweeping) emit("stop", { reason: s.reason, ...stopDetails });
      }
    } catch (error) {
      reconcile = journalBegun;
      halted = true;
      s.reason = "error";
      emit("send_error", { ...fields, message: safeText(String(error), 500) });
      result = executeAttempted ? { sent: true, hash: result.sent ? result.hash : "0x", status: "unconfirmed" } : { sent: false };
    }
    sending = undefined;
    if (reconcile) {
      s.reason = "unconfirmed";
      emit("reconcile_required", { ...fields, market: entry.market, requestId, executeAttempted,
        ...(!executeAttempted && {
          message: intentFailure + "; no execute was attempted for this request. Confirm in `baw wallet tx-history --json`, then re-run with `--reconciled`.",
        }),
        hash: result.sent ? result.hash : undefined, command: "baw wallet tx-history --json" });
    }
    if (result.sent) emit("sent", { ...fields, ...result, ...timing });
    if (exitAfterSend) {
      if (mint && result.sent && result.status !== "reverted") s.enter(entry);
      if (!mint && result.sent && result.status === "success") s.claimedWinner(entry);
      emit("stop", { reason: "second signal", ...s.recovery() });
      d.exit();
    }
    return { result, payment, clean, simulated: !live && clean && !deferred, deferred };
  }

  async function claim(entry: Entry, nextStart?: number, deadline?: number) {
    let preparing = true;
    const safe = () => !expired(deadline) && safeToClaim(d.now(), nextStart);
    if (halted || reconcile || s.attempted.has(entry) || !safe()) return;
    const { id: roundId, market } = entry;
    const { token, sessionAmount: amount } = entry.winner!;
    try {
      await verifyMarket(entry.market, d.readVersion);
      if (!safe()) return;
      if (amount <= 0n || await d.holding(market, wallet, token) < amount)
        throw new Error("Session winning balance unavailable");
      // Same payout floor as single-round Blitz: no verifiable expected payout, no automatic claim.
      if (!safe()) return;
      const expected = await expectedPayout(d, market, wallet, token, amount, safe);
      if (!safe()) return;
      if (!expected) throw new Error("Could not verify the expected payout");
      const before = await d.balance(wallet);
      if (!safe()) return;
      const receiptDeadline = nextStart === undefined ? deadline : Math.min(nextStart - 2, deadline ?? Infinity);
      preparing = false;
      const { result, deferred, payment } = await send(entry, claimCalldata(wallet, token, amount), safe, { action: "claim", minUsdtIn: expected, deadline: receiptDeadline });
      if (deferred) return;
      if (!result.sent || result.status !== "success") throw new Error("Claim not confirmed");
      s.claimedWinner(entry);
      // Unrelated deposits can inflate the delta, and simulation can overstate actual proceeds.
      const after = expired(deadline) ? before : await d.balance(wallet).catch(() => before);
      const delta = after - before;
      const received = delta <= 0n ? 0n : delta < payment ? delta : payment;
      if (!s.carriedOver.has(market) && received > 0n) s.claimed += received;
      // Credit only rounds this session sent, so an earlier day's stake can't loosen today's loss cap.
      if (!s.carriedOver.has(market) && received > 0n) d.limits.add("returned", received);
      emit("claim", { roundId, received: fmt(received), success: true });
    } catch (error) {
      if (exitAfterSend) throw error;
      if (preparing) {
        const failures = (readFailures.get(entry) ?? 0) + 1;
        readFailures.set(entry, failures);
        if (failures >= 3) s.attempted.add(entry);
        emit("claim", { roundId, success: false, message: safeText(String(error), 500), readFailures: failures, retryable: failures < 3 });
        return;
      }
      // Even a lost execute response may mean a successful claim. Leave recovery to the user.
      s.attempted.add(entry);
      emit("claim", { roundId, success: false, message: safeText(String(error), 500) });
    }
  }

  async function poll(nextStart?: number, deadline?: number) {
    // Poll independently so a delayed API result cannot hide subsequent losses or wins.
    for (const entry of [...s.pending, ...s.carriedPending]) {
      if (expired(deadline)) return;
      if (d.now() < entry.raceEnd) continue;
      let winningToken;
      try {
        const m = await d.outcomes(entry.market, deadline);
        if (m?.status !== "finalised" || m.resolvedAnswer == null) continue;
        // An unknown or tied winner keeps the round unsettled (reported at the end), never counted as lost.
        winningToken = resolvedWinner(m);
      } catch (error) {
        console.error(safeText(String(error), 500));
        continue;
      }
      const winner = entry.legs.find(l => l.token === winningToken);
      let payout: bigint | null = winner ? null : 0n;
      if (winner && !expired(deadline)) {
        try {
          if (s.carriedOver.has(entry.market)) await verifyMarket(entry.market, d.readVersion);
          payout = await expectedPayout(d, entry.market, wallet, winningToken, winner.sessionAmount, () => !expired(deadline));
        } catch (error) { console.error(safeText(String(error), 500)); }
      }
      const win = s.settle(entry, winningToken, payout);
      emit("settled", { roundId: entry.id, win, pickWon: !!winner, winningToken: String(winningToken),
        picked: entry.legs.map(l => String(l.token)), cost: fmt(entry.cost), expectedPayout: payout === null ? null : fmt(payout) });
      if (live && !halted && !reconcile) {
        try { d.journal.update(entry.market, winner ? { settled: "won", winningToken: String(winningToken) } : { settled: "lost" }); }
        catch (error) {
          halted = true;
          s.reason = "error";
          console.error(safeText(String(error), 500));
          return;
        }
      }
    }
    for (const entry of s.winners) {
      if (expired(deadline)) return;
      await claim(entry, nextStart, deadline);
    }
  }

  const invalidMarkets = new Set<string>();
  // A round ID once listed with two markets stays refused for the session, even after one sibling drops out.
  const ambiguousIds = new Set<string>();
  async function enterNext() {
    const rounds = await d.upcomingRounds();
    const cutoff = d.now() + ENTRY_LEAD_SECONDS;
    const r = rounds.find(r => {
      if (!(r?.tradingStart > cutoff) || invalidMarkets.has(r.marketAddress) || ambiguousIds.has(String(r.roundId))) return false;
      try { return !s.markets.has(addr(r.marketAddress, "market")); }
      catch { return true; } // Report a malformed address once below.
    });
    if (!r) { s.checkLimits(); s.reason ||= "no upcoming round"; return; }
    const rawId = String(r.roundId);
    const id = safeText(rawId, Infinity);
    const skip = (reason: string) => {
      s.skip();
      emit("skipped", { roundId: safeText(id), reason: safeText(reason, 240) });
    };
    let market: Address;
    try { market = addr(r.marketAddress, "market"); }
    catch (error) { invalidMarkets.add(r.marketAddress); return skip(String(error)); }
    s.markets.add(market);
    if (!(typeof r.roundId === "string" ? ROUND_ID.test(rawId) : Number.isSafeInteger(r.roundId) && r.roundId >= 0)) return skip("Invalid Blitz round");
    let timing;
    try { timing = blitzTiming(r); } catch { return skip("Invalid Blitz round"); }
    const { tradingStart, raceEnd } = timing;
    if (rounds.some(x => x && String(x.roundId) === rawId && x.marketAddress !== r.marketAddress)) {
      ambiguousIds.add(rawId);
      return skip("ambiguous round (one round ID, two markets)");
    }
    await poll(tradingStart);
    if (s.checkLimits()) return;
    emit("round_selected", { roundId: id, market, tradingStart });
    // Fail closed on this round, but a bad listing need not block unrelated V2 markets.
    try { await verifyMarket(market, d.readVersion); }
    catch (error) { return skip(String(error)); }
    if (s.reason) return;
    let selected, quoted, seeds, clock;
    try {
      const m = await d.outcomes(market);
      if (s.reason) return;
      if (!m) return skip("outcomes fetch failed");
      assertRoundOnChain(market, timing, m);
      selected = selectLegs(config.pick, m.outcomes);
      const { cost, legs } = selected;
      seeds = legs.length === m.outcomes.length;
      if (s.checkLimits(cost)) return;
      if (live) {
        const problem = autoSendProblem(d.limits.read(), d.limits.usage(), cost);
        if (problem) { s.reason ||= "limits"; stopDetails = { message: problem }; return; }
      }
      if (cost > maxCost) maxCost = cost;
      const allowance = await d.allowance(wallet);
      // The allowance must not exceed what the rest of the session can stake, so it is also the on-chain cap.
      const cap = BigInt(config.maxRounds - s.entered) * cost;
      if (live && allowance > cap) {
        s.reason ||= "allowance_above_cap";
        stopDetails = { message: `The Router allowance (${fmt(allowance)} USDT) is above what the rest of this session can stake ` +
          `(${fmt(cap)} USDT = rounds left × round cost). Set it to exactly that, so the allowance is also the on-chain cap.`,
          command: `bun scripts/baw-42.ts approve ${fmt(cap)}` };
        return;
      }
      if (allowance < cost) {
        if (live) { s.reason ||= "allowance"; return; }
        emit("warning", { roundId: id, reason: "allowance", message: "Live run would stop here. Approve USDT first.", command: approve() });
      }
      if (await d.balance(wallet) < cost) {
        if (live) { s.reason ||= "balance"; return; }
        emit("warning", { roundId: id, reason: "balance", message: "Live run would stop here. Fund the wallet with USDT." });
      }
      if (s.reason) return;
      quoted = await quoteLegs(market, wallet, legs, integrator, d.quoteMint);
      if (s.reason) return;
      clock = await priceClock(d.priceSchedule, market, legs.map(l => l.token), r);
      if (!clock.usable) return skip("no base-price window");
    } catch (error) { return skip(error instanceof Error ? error.message : String(error)); }
    const { legs, cost } = selected;
    const { data, details } = quoted;
    const entry: Entry = { id, market, legs, cost, raceEnd };
    const { entryStart, entryEnd, baseEnd, schedules } = clock;
    emit("quote", { roundId: id, baseEnd, schedules, legs: details, cost: fmt(cost), ...(seeds && { seeds: true }), ...(details.length === 1 && details[0]) });
    let nextPoll = d.now();
    // Leave the last two seconds for gas and holdings reads before previews open.
    while (!s.reason && d.now() < tradingStart - 2) {
      if (d.now() >= nextPoll) {
        await poll(tradingStart);
        nextPoll = d.now() + 3;
        if (s.checkLimits(cost)) return;
      }
      await d.sleep(250);
    }
    if (!s.reason) await checkGas();
    if (s.reason === "low_gas" || s.reason === "gas_unknown") return;
    const open = () => !s.reason && d.now() >= entryStart && d.now() < entryEnd;
    let rejected = 0;
    while (!s.reason && d.now() < entryEnd) {
      const before = live ? await holdings(legs, market, wallet, d.holding) : null;
      if (s.reason || d.now() >= entryEnd) break;
      const { result, simulated, clean, deferred } = await send(entry, data, open, { action: "mint", tradingStart, entryStart, entryEnd });
      if (simulated) {
        s.enter(entry);
        s.settle(entry, null, 0n);
        emit("settled", { roundId: id, win: false, simulated: true, winningToken: null,
          picked: legs.map(l => String(l.token)), cost: fmt(cost), expectedPayout: "0" });
        return;
      }
      if (result.sent) {
        if (result.status === "reverted") return skip("reverted");
        d.limits.add("spent", cost);
        s.enter(entry);
        if (result.status === "success" && before !== null) {
          await measureMint(legs, market, wallet, d.holding, before);
          try { d.journal.update(market, { legs: journalLegs(legs) }); }
          catch (error) { halted = true; throw error; }
        }
        return;
      }
      if (s.reason || deferred) break;
      if (!clean) return skip(NO_CLEAN_PREVIEW);
      if (++rejected >= 3) return skip(THREE_REJECTIONS);
      if (open()) await d.sleep(250);
    }
    if (s.reason !== "session_expired") skip(s.reason || (rejected ? "execute rejected before broadcast" : "window closed"));
  }

  try {
    emit("start", { wallet, budget: fmt(config.budget), mode: live ? "live" : "dry run, simulating all entries as losses",
      ...(config.takeProfit !== undefined && { takeProfit: fmt(config.takeProfit) }),
      ...(config.maxMinutes !== undefined && { maxMinutes: config.maxMinutes }) });
    try {
      // Live sessions need the user's own auto-send limits (checked again with each round's real cost).
      const problem = autoSendProblem(d.limits.read(), d.limits.usage(), config.pick.cost);
      if (live && problem) { s.reason = "limits"; stopDetails = { message: problem }; }
      else if (!live && problem) emit("warning", { reason: "limits", message: `A live run would not start: ${problem}` });
      if (!s.reason) await checkGas();
      while (!s.reason && s.entered < config.maxRounds) await enterNext();
      s.checkLimits();
    } catch (error) {
      if (exitAfterSend) throw error;
      s.reason ||= "error";
      console.error(safeText(String(error), 500));
    }
    emit("stop", { reason: s.reason, ...stopDetails, ...(s.reason === "allowance" && { command: approve() }) });
    sweeping = true;
    const deadline = Math.max(s.lastRaceEnd, sessionStart) + SWEEP_SECONDS;
    do {
      await poll(undefined, deadline);
      const retry = !halted && !reconcile && [...s.winners].some(entry => !s.attempted.has(entry));
      if ((!s.pending.length && !s.carriedPending.length && !retry) || expired(deadline)) break;
      await d.sleep(Math.min(4000, (deadline - d.now()) * 1000));
    } while (true);
    const summary = s.summary();
    emit("summary", summary);
    return summary;
  } finally {
    unsubscribe();
  }
}

function help(): void {
  const defaults = describeIntegrator(loadIntegrator({}));
  let current: string;
  try {
    current = describeIntegrator(loadIntegrator());
  } catch (error) {
    current = `invalid (${(error as Error).message})`;
  }
  const config = current === defaults ? current : `${current}, default ${defaults}`;
  console.log(`42.space x Binance Agentic Wallet helper (signing is done by the baw CLI)
${TERMS_NOTICE}

Usage:
  bun scripts/baw-42.ts terms [accept]                          show or record acceptance of the Terms of Use
  bun scripts/baw-42.ts limits                                  show auto-send limits and today's auto-sent spending
  bun scripts/baw-42.ts limits set --per-trade <usdt> --daily-spend <usdt> --daily-loss <usdt>
  bun scripts/baw-42.ts limits on|off                           auto-send switch (off by default). Turning it on or raising a
                                                                limit needs the user to type yes in their own terminal
  bun scripts/baw-42.ts check                                   check baw version, wallet status and latest npm release
  bun scripts/baw-42.ts wallet                                  Agentic Wallet address, BNB, USDT, Router allowance
  bun scripts/baw-42.ts approve <usdt>                          set the Router's USDT allowance to exactly <usdt> (0 = revoke)
  bun scripts/baw-42.ts markets [--status live|ended|finalised] [--category <slug>] [--search <text>] [--limit <n>]
                                                                by volume (default live, 20 results, max 50)
  bun scripts/baw-42.ts positions [wallet]                      open positions and totals
  bun scripts/baw-42.ts points [--json]                         the connected wallet's 42 Points and Charge (signs one
                                                                read-only message: no transaction, no gas)
  bun scripts/baw-42.ts market <market>                         outcomes, tokenIds and prices
  bun scripts/baw-42.ts buy <market> <picks> <usdt> [slip%]   quote + baw commands to buy (default slippage ${DEFAULT_SLIPPAGE_PCT}%)
  bun scripts/baw-42.ts sell <market> <tokenIds> [amount|all] [slip%]
                                                                quote + baw commands to sell
  buy/sell --fast --yes sends once after a clean preview, within the auto-send limits, and requires prior approval.
  Add --accept-exit-cost on buy/sell to allow auto-send when exit cost is at least 10% or unknown.
  bun scripts/baw-42.ts claim <market>|all                      claim commands for finalised markets
  bun scripts/baw-42.ts wait <txHash>                           wait until a tx is mined
  bun scripts/baw-42.ts blitz auto --pick <picks> [--stake <usdt>] --budget <usdt> --max-rounds <n> --max-losses <n>
                                [--take-profit <usdt>] [--max-minutes <n>] [--min-bnb <bnb>] [--live --confirm-budget <usdt>] [--reconciled]
                                dry run assumes losses by default; live sends automatically within the auto-send limits and
                                needs the Router allowance at most rounds left × round cost
                                --take-profit stops once settled winnings minus settled stakes reach it; --max-minutes stops entering after that time
                                --min-bnb sets a positive gas reserve (default 0.001 BNB, raised for current gas prices)
                                --reconciled clears an unresolved send after checking baw wallet tx-history --json, preserving entered rounds
  bun scripts/baw-42.ts blitz rounds                            next Blitz / Token Race rounds
  bun scripts/baw-42.ts blitz <picks> <usdt> --round <roundId> --market <address> --yes       enter the specified Blitz round, claim if a pick wins (SENDS without asking, within the auto-send limits)
  bun scripts/baw-42.ts blitz <picks> <usdt> [--round <roundId> [--market <address>]] --quote   quote a round at least 60s away or the given round and print the --yes command with --round and --market without waiting or sending
  bun scripts/baw-42.ts blitz <picks> <usdt> [--round <roundId> [--market <address>]] --dry-run wait for the specified or next window and preview, never sends

Manual picks: one ID (8), a list (8,16) or all. Override per outcome with 8:2,16 (USDT) or 8:100,16:all (OT).
Blitz picks: 2, 1,4, all, random, random:N (distinct), or 1:2,4:0.5 (tokenId:USDT).
Picks without amounts use the per-outcome default. Auto requires --stake for all/random and for any ID without its own stake.
One atomic mint per round. A payout below total cost or an unknown payout counts as a loss.

Environment: BSC_RPC (optional, defaults to https://bsc-dataseed.bnbchain.org)
             FT_POINTS_API_BASE (optional; https://points.42.space, an https://*.preview42.space site, http://localhost or http://127.0.0.1)
             INTEGRATOR_ADDRESS / INTEGRATOR_FEE_BPS (optional; current ${config})
Tutorial: docs/binance-agentic-wallet-tutorial.md`);
}

export async function cmdTerms(args: string[], wallet = bawWallet) {
  if (args.length === 1 && args[0] === "accept") {
    const record = acceptTerms(await wallet().catch(() => null));
    console.log(`Accepted 42.space's Terms of Use at ${record.acceptedAt} (${TERMS_URL})`);
    return;
  }
  if (args.length) throw new Error("Usage: bun scripts/baw-42.ts terms [accept]");
  const record = readTerms();
  console.log(`42.space's Terms of Use: ${TERMS_URL}`);
  console.log(record ? `Accepted at ${record.acceptedAt ?? "unknown time"}` : "Not accepted");
  console.log(TERMS_NOTICE);
}

// === MAIN ===
const commands: Record<string, (argv: string[]) => Promise<void>> = {
  terms: cmdTerms,
  limits: async (args: string[]) => cmdLimits(args),
  check: async () => { process.exitCode = await checkSession(); },
  wallet: () => cmdWallet(),
  approve: cmdApprove,
  markets: cmdMarkets,
  positions: cmdPositions,
  points: (args: string[]) => cmdPoints(args, {
    wallet: bawWallet, baw: (args: string[]) => baw(args), post: postJson, now: () => Date.now(), sleep: async (ms: number) => { await sleep(ms); },
    print: console.log, note: console.error, base: () => pointsBase(),
  }),
  market: cmdMarket,
  buy: cmdBuy,
  sell: cmdSell,
  claim: cmdClaim,
  wait: cmdWait,
  blitz: cmdBlitz,
};

const TERMS_REFUSAL = `Before the first trade, the user must agree to 42.space's Terms of Use: ${TERMS_URL} . Ask them to agree and to confirm they meet its eligibility requirements (age and location); only after they say yes to both, run: bun scripts/baw-42.ts terms accept`;

export async function dispatch(cmd: string, args: string[], run: (args: string[]) => Promise<void>, accepted = termsAccepted) {
  const trade = ["buy", "sell", "claim", "approve"].includes(cmd)
    || (cmd === "blitz" && args[0] !== "rounds");
  if (trade && !accepted()) {
    throw new Error(TERMS_REFUSAL);
  }
  await run(args);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (rest.some(arg => arg.startsWith("--accept-exit-cost="))) {
    console.error("--accept-exit-cost takes no value");
    process.exit(1);
  }
  if (cmd !== "buy" && cmd !== "sell" && rest.includes("--accept-exit-cost")) {
    console.error("--accept-exit-cost applies only to buy and sell");
    process.exit(1);
  }
  const run = cmd ? commands[cmd] : undefined;
  if (!cmd || !run) {
    help();
    process.exit(cmd && cmd !== "help" ? 1 : 0);
  }
  try {
    await dispatch(cmd, rest, run);
  } catch (e) {
    if (e instanceof Error && e.message === TERMS_REFUSAL) console.error(TERMS_REFUSAL);
    else console.error(`Error: ${String((e as Error)?.message ?? e).split("\n").slice(0, 6).map(line => safeText(line, 500)).join("\n")}`);
    process.exit(1);
  }
}

if (import.meta.main) await main();

export { cleanPreview, type PreviewExpectation };
