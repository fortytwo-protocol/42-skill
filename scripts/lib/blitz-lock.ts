import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { getAddress, maxUint256, parseUnits, type Address } from "viem";
import type { Leg } from "./blitz-auto.ts";
import { fmt } from "./baw42-core.ts";

export function journalLegs(legs: Leg[]) {
  return legs.map(l => ({ token: String(l.token), stake: fmt(l.stake), sessionAmount: String(l.sessionAmount) }));
}

export function stateDir() {
  const base = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  if (!isAbsolute(base)) throw new Error("Expected an absolute state directory");
  return join(base, "42space-binance-skill");
}

type Round = { roundId: string; market: Address };
export type JournalRound = Round & {
  legs?: ReturnType<typeof journalLegs>; cost?: string; winningToken?: string;
  token?: string; raceEnd?: number; stake?: string; sessionAmount?: string;
  settled?: "won" | "lost" | "claimed";
};
type Intent = Round & { action: "mint" | "claim"; stake: string; requestId: string; hash?: string;
  result: "sending" | "unconfirmed" | "success" | "reverted" | "rejected" };
type State = { entered: JournalRound[]; intent: Intent | null };

function load(path: string): State {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return { entered: [], intent: null };
  if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o600)
    throw new Error("Unsafe Blitz journal");
  const state: State = JSON.parse(readFileSync(path, "utf8"));
  const valid = (r: Round) => typeof r.roundId === "string" && /^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(r.roundId)
    && getAddress(r.market) === r.market;
  const invalid = new Error("Invalid Blitz journal");
  const uint = (v: unknown) => typeof v === "string" && /^\d{1,78}$/.test(v) && BigInt(v) <= maxUint256;
  const markets = new Set<Address>();
  if (!Array.isArray(state.entered)) throw invalid;
  for (const r of state.entered) {
    if (!valid(r) || markets.has(r.market)) throw invalid;
    markets.add(r.market);
    if (r.settled !== undefined && !["won", "lost", "claimed"].includes(r.settled)) throw invalid;
    if (r.legs !== undefined || r.cost !== undefined) {
      if (!Array.isArray(r.legs) || !r.legs.length || !Number.isSafeInteger(r.raceEnd) || r.raceEnd! <= 0 ||
          r.token !== undefined || r.stake !== undefined || r.sessionAmount !== undefined) throw invalid;
      const tokens = new Set<bigint>();
      let cost = 0n;
      for (const leg of r.legs) {
        if (!leg || !uint(leg.token) || tokens.has(BigInt(leg.token)) || !uint(leg.sessionAmount) ||
            typeof leg.stake !== "string" || !/^\d{1,78}(?:\.\d{1,18})?$/.test(leg.stake)) throw invalid;
        tokens.add(BigInt(leg.token));
        const amount = parseUnits(leg.stake, 18);
        if (amount <= 0n) throw invalid;
        cost += amount;
      }
      if (cost > maxUint256 || fmt(cost) !== r.cost ||
          (r.settled === "won" || r.settled === "claimed"
            ? !r.legs.some(l => l.token === r.winningToken) : r.winningToken !== undefined)) throw invalid;
      continue;
    }
    if (r.winningToken !== undefined && r.winningToken !== r.token) throw invalid;
    if (r.token === undefined && r.raceEnd === undefined && r.stake === undefined && r.sessionAmount === undefined) continue;
    if (!uint(r.token) || !Number.isSafeInteger(r.raceEnd) || r.raceEnd! <= 0 ||
      typeof r.stake !== "string" || !/^\d{1,78}(?:\.\d{1,18})?$/.test(r.stake) ||
      parseUnits(r.stake, 18) <= 0n || parseUnits(r.stake, 18) > maxUint256 ||
      (r.sessionAmount !== undefined && !uint(r.sessionAmount))) throw invalid;
  }
  const i = state.intent;
  if (i === null) return state;
  if (!i || !valid(i) || !["mint", "claim"].includes(i.action) ||
    typeof i.requestId !== "string" || !/^[0-9a-zA-Z_-]{8,128}$/.test(i.requestId) ||
    typeof i.stake !== "string" || !/^\d+(?:\.\d+)?$/.test(i.stake) ||
    !["sending", "unconfirmed", "success", "reverted", "rejected"].includes(i.result)) throw invalid;
  if (i.hash !== undefined && (typeof i.hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(i.hash))) throw invalid;
  if ((i.result === "success" || i.result === "reverted") && !i.hash) throw invalid;
  const matches = (r: Round) => r.market === i.market;
  // Older journals retained a reverted mint. Only the matching receipt proves it can be dropped.
  if (i.action === "mint" && (i.result === "rejected" || i.result === "reverted"))
    state.entered = state.entered.filter(r => !matches(r));
  else if (!state.entered.some(matches)) throw invalid;
  return state;
}

function processStart(pid: number) {
  try {
    const ps = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], {
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" },
    });
    const line = ps.stdout.toString().trim();
    if (!/^[A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(line)) return null;
    const value = Date.parse(line + " UTC");
    return ps.success && Number.isFinite(value) ? value : null;
  } catch { return null; }
}

// Creates the per-user state folder and refuses one that is not a 0700 directory owned by the user.
export function secureStateDir(dir = stateDir()) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o7777) !== 0o700)
    throw new Error(`Unsafe state directory ${dir} (requires owner and mode 0700)`);
}

const PRUNE_AFTER_SECONDS = 7 * 24 * 3600;

export function lockWallet(wallet: Address, dir = stateDir(), reconciled = false,
  beforeTakeover?: () => void, start = processStart, afterUnlink?: () => void,
  now = () => Math.floor(Date.now() / 1000)) {
  secureStateDir(dir);
  const base = join(dir, `42space-blitz-auto-${wallet.toLowerCase()}`);
  const path = base + ".lock", journal = base + ".json";
  const guard = path + ".recover";
  const manual = (file: string) => new Error(`Another blitz auto session may be running (busy). Only after checking no session is running, manually delete ${file}`);
  const busy = manual(path);
  if (lstatSync(guard, { throwIfNoEntry: false })) throw manual(guard);
  const identity = JSON.stringify({ pid: process.pid, start: start(process.pid), nonce: randomUUID() });
  let state: State;
  let blocked = false;
  function save(next: State) {
    // Keep release disabled even if persistence fails partway through.
    blocked = true;
    const tmp = journal + "." + randomUUID() + ".tmp";
    const fd = openSync(tmp, "wx", 0o600);
    try { writeFileSync(fd, JSON.stringify(next)); fsyncSync(fd); }
    finally { closeSync(fd); }
    renameSync(tmp, journal);
    const parent = openSync(dir, "r");
    try { fsyncSync(parent); } finally { closeSync(parent); }
    state = next;
    blocked = next.intent?.result === "sending" || next.intent?.result === "unconfirmed";
  }
  function checkJournal() {
    const loaded = load(journal);
    const i = loaded.intent;
    if (!reconciled && i && (i.result === "sending" || i.result === "unconfirmed")) {
      throw new Error(`Unresolved ${i.action} round ${i.roundId} market ${i.market} ${i.hash || i.requestId}. Check baw wallet tx-history --json before rerunning with --reconciled`);
    }
    return loaded;
  }
  function snapshot() {
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || !stat.size || stat.size > 512) throw busy;
      return { ino: stat.ino, raw: readFileSync(path, "utf8") };
    } catch { throw busy; }
  }
  function requireStale(raw: string) {
    let owner;
    try { owner = JSON.parse(raw); } catch { throw busy; }
    // Legacy PID-only locks are recoverable only after the process dies.
    const legacy = typeof owner === "number";
    const pid = legacy ? owner : owner?.pid;
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) throw busy;
    if (!legacy && (typeof owner.nonce !== "string" || !owner.nonce ||
      (owner.start !== null && (!Number.isSafeInteger(owner.start) || owner.start <= 0)))) throw busy;
    try { process.kill(pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw busy;
    }
    if (legacy || owner.start === null) throw busy;
    const current = start(pid);
    if (current === null || current === owner.start) throw busy;
  }
  function acquire() {
    try { return openSync(path, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw busy;
    }
    const old = snapshot();
    requireStale(old.raw);
    beforeTakeover?.();
    // Serialize stale removals with an exclusive guard. Revalidate under it:
    // a delayed recoverer cannot unlink a successor, even after inode reuse.
    // A fresh entrant racing the unlink must still win wx.
    try { closeSync(openSync(guard, "wx", 0o600)); } catch { throw manual(guard); }
    try {
      const current = snapshot();
      if (current.ino !== old.ino || current.raw !== old.raw) throw busy;
      requireStale(current.raw);
      checkJournal();
      unlinkSync(path);
      afterUnlink?.();
      try { return openSync(path, "wx", 0o600); } catch { throw busy; }
    } finally {
      try { unlinkSync(guard); }
      catch (error) { console.warn(`Could not remove Blitz recovery guard ${guard}: ${error}`); }
    }
  }
  const fd = acquire();
  const inode = fstatSync(fd).ino;
  function ownsLock() {
    try {
      const current = snapshot();
      return current.ino === inode && current.raw === identity;
    }
    catch { return false; }
  }
  function release() {
    if (!blocked && ownsLock()) unlinkSync(path);
  }
  try {
    writeFileSync(fd, identity);
    state = checkJournal();
    if (state.intent?.result === "sending" || state.intent?.result === "unconfirmed") {
      if (!ownsLock()) throw busy;
      save({ entered: state.entered, intent: null });
    } else {
      const cutoff = now() - PRUNE_AFTER_SECONDS;
      const entered = state.entered.filter(r =>
        r.market === state.intent?.market || r.raceEnd === undefined || r.raceEnd >= cutoff ||
        (r.settled !== "lost" && r.settled !== "claimed"));
      if (entered.length !== state.entered.length) {
        if (!ownsLock()) throw busy;
        save({ ...state, entered });
      }
    }
  } finally { closeSync(fd); }
  let active = false;
  function currentIntent() {
    if (!active || !blocked || !ownsLock() || state.intent?.result !== "sending") throw busy;
    return state.intent;
  }
  return {
    release, ownsLock, get entered() { return state.entered; },
    begin(i: Omit<Intent, "result">, mint?: { legs: Leg[]; raceEnd: number }) {
      if (blocked || !ownsLock()) throw busy;
      if (i.action === "mint" && state.entered.some(r => r.market === i.market))
        throw new Error("Market already entered");
      const entered = i.action === "mint" ? [...state.entered, {
        roundId: i.roundId, market: i.market,
        ...(mint && { legs: journalLegs(mint.legs), raceEnd: mint.raceEnd, cost: i.stake }),
      }] : state.entered;
      save({ entered, intent: { ...i, result: "sending" } });
      active = true;
    },
    update(market: Address, patch: { legs: ReturnType<typeof journalLegs> } | { settled: "won"; winningToken: string } | { settled: "lost" }) {
      if (blocked || !ownsLock()) throw busy;
      const entered = [...state.entered];
      const index = entered.findIndex(r => r.market === market);
      if (index === -1) throw new Error("Missing Blitz journal round");
      entered[index] = { ...entered[index]!, ...patch };
      save({ ...state, entered });
    },
    broadcast(hash: string) {
      save({ ...state, intent: { ...currentIntent(), hash } });
    },
    finish(result: Exclude<Intent["result"], "sending">) {
      const i = currentIntent();
      active = false;
      let entered = state.entered;
      if (i.action === "mint" && (result === "rejected" || result === "reverted"))
        entered = entered.filter(r => r.market !== i.market);
      if (i.action === "claim" && result === "success")
        entered = entered.map(r => r.market === i.market ? { ...r, settled: "claimed" } : r);
      save({ entered, intent: { ...i, result } });
    },
  };
}
