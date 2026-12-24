import { randomInt } from "node:crypto";
import type { JournalRound } from "./blitz-lock.ts";
import { maxUint256, parseUnits, type Address } from "viem";
import { fmt, safeText, parseTokenId } from "./baw42-core.ts";

export type BlitzTiming = { tradingStart: number; raceStart?: number; tradingEnd: number; raceEnd: number };
export type PriceProbe = { t: number; price: bigint };

export function blitzTiming(round: BlitzTiming) {
  const { tradingStart, raceStart, tradingEnd, raceEnd } = round;
  if (raceStart === undefined || ![tradingStart, raceStart, tradingEnd, raceEnd].every(Number.isSafeInteger)
      || !(tradingStart < raceStart && raceStart <= tradingEnd && tradingEnd <= raceEnd)) {
    throw new Error("invalid Blitz round timing: expected safe integers tradingStart < raceStart <= tradingEnd <= raceEnd");
  }
  return { tradingStart, raceStart, tradingEnd, raceEnd };
}

export function blitzSchedule(round: BlitzTiming, probes: PriceProbe[]) {
  const { tradingStart, tradingEnd, raceEnd } = blitzTiming(round);
  const prices = new Map(probes.map(p => [p.t, p.price]));
  function read(t: number) {
    const price = prices.get(t);
    if (typeof price !== "bigint" || price <= 0n) throw new Error(`missing or non-positive Blitz price at ${t}`);
    return price;
  }
  const basePrice = read(tradingStart);
  // A round that already opens above the price just before it has no base-price window we can trust.
  if (read(tradingStart - 1) !== basePrice) throw new Error("Blitz price at trading open differs from the second before; cannot identify the base price");
  let baseEnd = tradingEnd;
  const steps: PriceProbe[] = [];
  for (let t = tradingStart; t < tradingEnd; t++) {
    const price = read(t);
    if (baseEnd === tradingEnd) {
      if (price < basePrice) throw new Error("Blitz price fell before the first premium");
      if (price > basePrice) baseEnd = t;
    }
    if (steps.at(-1)?.price !== price) steps.push({ t, price });
  }
  // The curve's price table ends at raceEnd (reading raceEnd itself reverts), so check its last second.
  const raceEndPrice = read(raceEnd - 1);
  if (raceEndPrice <= basePrice) throw new Error("Blitz price did not rise by the end of the race; BSC_RPC may have ignored the time override");
  return { basePrice, baseEnd, steps, raceEndPrice };
}

export function blitzWindow(round: BlitzTiming, baseEnd: number) {
  const { tradingStart, raceStart, tradingEnd, raceEnd } = blitzTiming(round);
  if (!Number.isSafeInteger(baseEnd) || baseEnd <= tradingStart || baseEnd > tradingEnd)
    throw new Error("invalid Blitz base-price cutoff");
  // Previews start at tradingStart: one simulated on a block from before the round is not clean, and a clean
  // one proves the chain has opened, so execute may follow at once. Keep a second for inclusion at close.
  const entryStart = tradingStart;
  const entryEnd = baseEnd - 1;
  return { baseStart: tradingStart, baseEnd, raceStart, tradingEnd, raceEnd, hasLive: raceStart < tradingEnd,
    entryStart, entryEnd, usable: entryStart < entryEnd };
}

export const ENTRY_LEAD_SECONDS = 8;
export const QUOTE_LEAD_SECONDS = 60;

export function selectBlitzRound<T extends { roundId: string | number; tradingStart: number }>(
  rounds: readonly T[], id: string | undefined, quote: boolean, now: number,
): T | undefined {
  if (id !== undefined) {
    const matches = rounds.filter(r => String(r.roundId) === id);
    if (matches.length > 1) {
      throw new Error(`Blitz round ${id} appears more than once in the 42 API; refusing to guess which one`);
    }
    return matches[0];
  }
  return rounds.find(r => quote ? r.tradingStart >= now + QUOTE_LEAD_SECONDS : r.tradingStart > now + ENTRY_LEAD_SECONDS);
}

export const CLAIM_MARGIN_SECONDS = 15;
export const SWEEP_SECONDS = 300;
// Persistent preview failures (no balance, Developer Mode off, session expired) skip every round;
// stop instead of skipping forever, since skipped rounds don't count toward --max-rounds.
export const MAX_CONSECUTIVE_SKIPS = 3;

function money(value: string, key = "--stake") {
  // Reject rounding, including a confirmation that differs by less than one wei.
  if (!/^(?:\d+|\d*\.\d{1,18}0*)$/.test(value)) throw new Error(`${key} requires a decimal ${key === "--min-bnb" ? "BNB" : "USDT"} amount`);
  const amount = parseUnits(value, 18);
  if (amount <= 0n || amount > maxUint256) throw new Error(`Invalid ${key}`);
  return amount;
}

export type Leg = { token: bigint; stake: bigint; sessionAmount: bigint };
type PickPlan = { kind: "explicit"; picks: { token: bigint; stake: bigint }[]; cost: bigint }
  | { kind: "all" | "random"; count: number; stake: bigint; cost: bigint };

export function parsePicks(raw: string, defaultStake?: string, stakeLabel = "--stake"): PickPlan {
  const fallback = defaultStake === undefined ? undefined : money(defaultStake, stakeLabel);
  function required() {
    if (fallback === undefined) throw new Error("--stake required for picks without a stake");
    return fallback;
  }
  if (raw === "all" || raw === "random" || /^random:\d+$/.test(raw)) {
    const count = raw.includes(":") ? Number(raw.slice(7)) : 1;
    if (!Number.isSafeInteger(count) || count < 1) throw new Error("Invalid random count");
    const stake = required();
    // For all this is a lower bound until the outcome list is known.
    return { kind: raw === "all" ? "all" : "random", count, stake, cost: stake * BigInt(count) };
  }
  const seen = new Set<bigint>();
  const picks = raw.split(",").map(part => {
    const [id, amount, extra] = part.split(":");
    const token = parseTokenId(id);
    if (extra !== undefined || token > maxUint256 || seen.has(token)) throw new Error("Invalid or duplicate tokenId");
    seen.add(token);
    return { token, stake: amount === undefined ? required() : money(amount, `stake for tokenId ${token}`) };
  });
  return { kind: "explicit", picks, cost: picks.reduce((sum, p) => sum + p.stake, 0n) };
}

export function selectLegs(plan: PickPlan, outcomes: { tokenId: string; name: string }[]) {
  const names = new Map<bigint, string>();
  for (const o of outcomes) {
    const token = parseTokenId(o.tokenId);
    if (token > maxUint256 || names.has(token)) throw new Error("invalid tokenId");
    names.set(token, safeText(o.name));
  }
  if (!names.size) throw new Error("no outcomes");
  let picks;
  if (plan.kind === "explicit") {
    picks = plan.picks;
  } else {
    const options = [...names.keys()];
    if (plan.count > options.length) throw new Error("random count exceeds outcomes");
    const tokens = plan.kind === "all" ? options :
      Array.from({ length: plan.count }, () => options.splice(randomInt(options.length), 1)[0]!);
    picks = tokens.map(token => ({ token, stake: plan.stake }));
  }
  const legs = picks.map(({ token, stake }) => {
    if (!names.has(token)) throw new Error(`tokenId absent: ${token}`);
    return { token, stake, name: names.get(token)!, sessionAmount: 0n };
  });
  return { legs, cost: legs.reduce((sum, leg) => sum + leg.stake, 0n) };
}

export function parseAuto(argv: string[]) {
  const args = argv;
  const flags = new Map<string, string>();
  const confirm = "Use --confirm-budget <usdt> equal to --budget to confirm the amount you can lose";
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (flags.has(key) || !["--min-bnb", "--reconciled", "--live", "--confirm-budget", "--pick", "--stake", "--budget", "--max-rounds", "--max-losses",
      "--take-profit", "--max-minutes"].includes(key))
      throw new Error(`Unknown or duplicate flag ${key}`);
    const value = key === "--live" || key === "--reconciled" ? "true" : args[++i];
    if (!value || value.startsWith("--")) throw new Error(key === "--confirm-budget" ? confirm : `Missing value for ${key}`);
    flags.set(key, value);
  }
  function count(key: string) {
    const value = flags.get(key) ?? "";
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1)
      throw new Error(`${key} requires a positive integer`);
    return Number(value);
  }
  const budget = money(flags.get("--budget") ?? "", "--budget");
  const live = flags.has("--live");
  if (live) {
    let acknowledged;
    try { acknowledged = money(flags.get("--confirm-budget") ?? "", "--confirm-budget"); }
    catch { throw new Error(confirm); }
    if (acknowledged !== budget) throw new Error(confirm);
  } else if (flags.has("--confirm-budget")) throw new Error("--confirm-budget requires --live");
  const raw = flags.get("--pick");
  if (!raw) throw new Error("--pick is required");
  const pick = parsePicks(raw, flags.get("--stake"));
  if (pick.cost > budget) throw new Error("round cost exceeds --budget");
  const minBnb = money(flags.get("--min-bnb") ?? "0.001", "--min-bnb");
  const takeProfit = flags.has("--take-profit") ? money(flags.get("--take-profit")!, "--take-profit") : undefined;
  if (takeProfit === 0n) throw new Error("--take-profit must be above 0");
  const maxMinutes = flags.has("--max-minutes") ? count("--max-minutes") : undefined;
  return { minBnb, reconciled: flags.has("--reconciled"), budget, live, pick, maxRounds: count("--max-rounds"),
    maxLosses: count("--max-losses"), takeProfit, maxMinutes } as const;
}

export type Entry = { id: string; market: Address; legs: Leg[]; cost: bigint; raceEnd: number; winner?: Leg };
export function safeToClaim(now: number, nextStart?: number) {
  return nextStart === undefined || nextStart - now > CLAIM_MARGIN_SECONDS;
}

export class Session {
  readonly startedAt: number;
  constructor(readonly config: ReturnType<typeof parseAuto>, readonly clock: () => number = () => 0) {
    this.startedAt = clock();
  }
  readonly markets = new Set<Address>();
  readonly pending: Entry[] = [];
  readonly carriedOver = new Map<Address, JournalRound>();
  readonly carriedPending: Entry[] = [];
  readonly winners = new Set<Entry>();
  readonly attempted = new Set<Entry>();
  lastRaceEnd = 0;
  skipped = 0;
  skipStreak = 0;
  won = 0;
  lost = 0;
  private readonly positions = new Map<Entry, number>();
  private readonly losses = new Set<number>();
  claimed = 0n;
  reason = "";
  get entered() { return this.won + this.lost + this.pending.length; }
  get atRisk() {
    let risk = this.pending.reduce((sum, e) => sum + e.cost, 0n);
    for (const round of this.carriedOver.values()) {
      if (round.settled === "lost" || round.settled === "claimed") continue;
      const cost = round.cost ?? round.stake;
      risk += cost === undefined ? this.config.pick.cost : parseUnits(cost, 18);
    }
    return risk;
  }
  staked = 0n;
  private settledCost = 0n;
  // Floored at 0: winnings never raise the session's exposure above the budget.
  get netLoss() { const loss = this.settledCost - this.claimed; return loss > 0n ? loss : 0n; }
  /** Settled winnings minus settled stakes; pending rounds don't count until they settle. */
  get netProfit() { return this.claimed - this.settledCost; }
  checkLimits(nextCost = this.config.pick.cost) {
    if (this.entered >= this.config.maxRounds) this.reason ||= "max rounds";
    if (this.config.takeProfit !== undefined && this.netProfit >= this.config.takeProfit) this.reason ||= "take profit";
    if (this.config.maxMinutes !== undefined && this.clock() - this.startedAt >= this.config.maxMinutes * 60) this.reason ||= "time limit";
    if (nextCost > this.config.budget || this.netLoss + this.atRisk + nextCost > this.config.budget) this.reason ||= "budget";
    return this.reason;
  }
  skip() {
    this.skipped++;
    if (++this.skipStreak >= MAX_CONSECUTIVE_SKIPS) this.reason ||= "too many skipped rounds";
  }
  restore(r: JournalRound) {
    this.markets.add(r.market);
    if (r.settled === "lost" || r.settled === "claimed") return;
    this.carriedOver.set(r.market, { ...r });
    if (r.raceEnd === undefined) return;
    this.lastRaceEnd = Math.max(this.lastRaceEnd, r.raceEnd);
    const legs = (r.legs ?? [{ token: r.token!, stake: r.stake!, sessionAmount: r.sessionAmount }])
      .map(l => ({ token: BigInt(l.token), stake: parseUnits(l.stake, 18), sessionAmount: BigInt(l.sessionAmount ?? "0") }));
    const entry: Entry = { id: r.roundId, market: r.market, legs, raceEnd: r.raceEnd,
      cost: parseUnits((r.cost ?? r.stake)!, 18) };
    if (!legs.some(l => l.sessionAmount) || !this.config.live) this.attempted.add(entry);
    if (r.settled === "won") {
      const winner = legs.find(l => l.token === BigInt((r.winningToken ?? r.token)!));
      if (!winner) throw new Error("Missing journal winner");
      entry.winner = winner;
      this.winners.add(entry);
    } else this.carriedPending.push(entry);
  }
  claimedWinner(entry: Entry) {
    this.winners.delete(entry);
    const prior = this.carriedOver.get(entry.market);
    if (prior) prior.settled = "claimed";
  }
  enter(entry: Entry) {
    this.staked += entry.cost;
    this.skipStreak = 0;
    this.positions.set(entry, this.entered);
    this.lastRaceEnd = Math.max(this.lastRaceEnd, entry.raceEnd);
    this.pending.push(entry);
  }
  settle(entry: Entry, winningToken: bigint | null, payout: bigint | null) {
    // Claim eligibility survives even when the payout fails to cover the cost.
    const winner = entry.legs.find(l => l.token === winningToken);
    const win = !!winner && payout !== null && payout >= entry.cost;
    const pending = this.carriedOver.has(entry.market) ? this.carriedPending : this.pending;
    const index = pending.indexOf(entry);
    if (index === -1) throw new Error("Round is not pending");
    pending.splice(index, 1);
    if (winner) {
      entry.winner = winner;
      this.winners.add(entry);
    }
    const prior = this.carriedOver.get(entry.market);
    if (prior) {
      prior.settled = winner ? "won" : "lost";
      if (winner) prior.winningToken = String(winner.token);
      return win;
    }
    this.settledCost += entry.cost;
    if (win) {
      this.won++;
    } else {
      this.lost++;
      // Only adjacent entries count. A late result can join two runs of losses,
      // while a win or an unresolved round separates them.
      const position = this.positions.get(entry)!;
      this.losses.add(position);
      let streak = 1;
      for (const step of [-1, 1]) {
        for (let i = position + step; streak < this.config.maxLosses && this.losses.has(i); i += step) streak++;
      }
      if (streak >= this.config.maxLosses) this.reason ||= "losing streak";
    }
    this.positions.delete(entry);
    return win;
  }
  recovery() {
    const manual = ({ id, market }: Entry) => ({ roundId: id, command: `bun scripts/baw-42.ts claim ${market}` });
    const pending = this.pending.map(({ id, market }) => ({ roundId: id, market,
      command: `bun scripts/baw-42.ts market ${market}`, note: "Check the result and claim only if it won." }));
    const carriedOver = [...this.carriedOver.values()].map(r => {
      if (r.settled === "claimed" || r.settled === "lost") return r;
      const claim = `bun scripts/baw-42.ts claim ${r.market}`;
      return r.settled === "won" ? { ...r, command: claim } : { ...r,
        command: `bun scripts/baw-42.ts market ${r.market}`, claim, note: "Claim only if it won." };
    });
    return { pending, unclaimed: [...this.winners].filter(e => !this.carriedOver.has(e.market)).map(manual), carriedOver };
  }
  summary() {
    return { reason: this.reason, entered: this.entered, won: this.won, lost: this.lost, skipped: this.skipped,
      totalStaked: fmt(this.staked), totalClaimed: fmt(this.claimed), netPnL: fmt(this.claimed - this.staked),
      atRisk: fmt(this.atRisk), netLoss: fmt(this.netLoss), ...this.recovery() };
  }
}
