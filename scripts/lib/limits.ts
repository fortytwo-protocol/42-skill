// Auto-send limits: the user's own switch and caps for every transaction the skill sends without a preview
// shown to a person (blitz --yes, blitz auto --live, buy/sell --fast --yes). They live in the skill's state
// folder. Turning auto-send on or raising a limit needs a person at a terminal; turning it off or lowering a
// limit never does. An agent must not change them for the user (SKILL.md rule 3b).
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatUnits, parseUnits } from "viem";
import { secureStateDir, stateDir } from "./blitz-lock.ts";

export type Limits = { autoSend: boolean; perTrade: bigint; dailySpend: bigint; dailyLoss: bigint; updatedAt: string };
export type Usage = { day: string; spent: bigint; returned: bigint };
const LIMITS = "limits.json";
const USAGE = "usage.json";
const fmt = (v: bigint) => formatUnits(v, 18);

function directory() {
  return process.env.FORTYTWO_SKILL_DIR || stateDir();
}

export function utcDay(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function readJson(file: string): any {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

function writeJson(dir: string, name: string, value: unknown) {
  secureStateDir(dir);
  const temp = join(dir, `.${name}.${randomUUID()}`);
  try {
    writeFileSync(temp, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, join(dir, name));
  } finally {
    rmSync(temp, { force: true });
  }
}

const amount = (v: unknown) => {
  if (typeof v !== "string" || !/^\d+(\.\d{1,18})?$/.test(v)) throw new Error("bad amount");
  return parseUnits(v, 18);
};

/** Missing or malformed limits mean auto-send is off. */
export function readLimits(dir = directory()): Limits | null {
  const raw = readJson(join(dir, LIMITS));
  try {
    if (raw?.autoSend !== true && raw?.autoSend !== false) return null;
    return { autoSend: raw.autoSend, perTrade: amount(raw.perTrade), dailySpend: amount(raw.dailySpend),
      dailyLoss: amount(raw.dailyLoss), updatedAt: String(raw.updatedAt ?? "") };
  } catch {
    return null;
  }
}

export function writeLimits(limits: Omit<Limits, "updatedAt">, dir = directory()) {
  writeJson(dir, LIMITS, { autoSend: limits.autoSend, perTrade: fmt(limits.perTrade), dailySpend: fmt(limits.dailySpend),
    dailyLoss: fmt(limits.dailyLoss), updatedAt: new Date().toISOString() });
}

/** Today's (UTC) auto-sent spending and the USDT that came back from claims. No file, or a well-formed record
 * from an earlier day, starts at zero. Anything else (unreadable, malformed, a later day) counts as fully used,
 * so damage can never reset today's usage. */
export function readUsage(dir = directory(), day = utcDay()): Usage {
  const file = join(dir, USAGE);
  if (!existsSync(file)) return { day, spent: 0n, returned: 0n };
  const raw = readJson(file);
  try {
    if (typeof raw?.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw.day)) throw new Error("bad day");
    const spent = amount(raw.spent), returned = amount(raw.returned);
    if (raw.day === day) return { day, spent, returned };
    if (raw.day < day) return { day, spent: 0n, returned: 0n };
  } catch {}
  return { day, spent: 2n ** 128n, returned: 0n };
}

const LOCK_STALE_MS = 10_000;

/** Serialise read-modify-write of usage.json across processes with an exclusive lock file. */
function withUsageLock<T>(dir: string, fn: () => T): T {
  secureStateDir(dir);
  const lock = join(dir, `${USAGE}.lock`);
  const until = Date.now() + 5_000;
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) { rmSync(lock, { force: true }); continue; }
      } catch { continue; }
      if (Date.now() > until) throw new Error(`Could not lock ${lock}; if no skill command is running, delete it`);
      Bun.sleepSync(20);
    }
  }
  try { return fn(); } finally { rmSync(lock, { force: true }); }
}

export function addUsage(kind: "spent" | "returned", value: bigint, dir = directory(), day = utcDay()) {
  withUsageLock(dir, () => {
    const usage = readUsage(dir, day);
    usage[kind] += value;
    writeJson(dir, USAGE, { day, spent: fmt(usage.spent), returned: fmt(usage.returned) });
  });
}

const HOW = "Only the user can change this, in their own terminal: bun scripts/baw-42.ts limits";

/** Why an auto-send of `cost` USDT must not go out, or null if it may. Open positions count as lost until
 * their USDT comes back, so the daily loss limit also caps how much can be at risk at once. */
export function autoSendProblem(limits: Limits | null, usage: Usage, cost: bigint): string | null {
  if (!limits) return `Auto-send has no limits set, so it is off. ${HOW}`;
  if (!limits.autoSend) return `Auto-send is turned off. ${HOW}`;
  // A sell (cost 0) spends nothing and only reduces exposure, so only the switch applies to it.
  if (cost === 0n) return null;
  if (cost > limits.perTrade) return `This trade (${fmt(cost)} USDT) is above the per-trade limit of ${fmt(limits.perTrade)} USDT. ${HOW}`;
  if (usage.spent + cost > limits.dailySpend)
    return `This trade would take today's auto-sent spending to ${fmt(usage.spent + cost)} USDT, above the daily limit of ${fmt(limits.dailySpend)} USDT. ${HOW}`;
  const loss = usage.spent > usage.returned ? usage.spent - usage.returned : 0n;
  if (loss + cost > limits.dailyLoss)
    return `This trade could take today's loss to ${fmt(loss + cost)} USDT, above the daily loss limit of ${fmt(limits.dailyLoss)} USDT. ${HOW}`;
  return null;
}

export type LimitsDeps = {
  read: () => Limits | null;
  write: (limits: Omit<Limits, "updatedAt">) => void;
  usage: () => Usage;
  add: (kind: "spent" | "returned", value: bigint) => void;
  /** Ask a person at a terminal; false when there is no terminal. */
  confirm: (question: string) => boolean;
  print: (line: string) => void;
};

export const fileLimits: LimitsDeps = {
  read: () => readLimits(),
  write: limits => writeLimits(limits),
  usage: () => readUsage(),
  add: (kind, value) => addUsage(kind, value),
  confirm(question) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
    return prompt(`${question}\nType yes to confirm:`)?.trim() === "yes";
  },
  print: line => console.log(line),
};

const FLAGS = { "--per-trade": "perTrade", "--daily-spend": "dailySpend", "--daily-loss": "dailyLoss" } as const;

/** `limits` shows; `limits set …` changes caps; `limits on|off` flips the switch. Loosening needs a terminal. */
export function cmdLimits(argv: string[], d: LimitsDeps = fileLimits) {
  const current = d.read();
  const [action, ...rest] = argv;
  if (!action) {
    const usage = d.usage();
    if (!current) d.print("Auto-send: off (no limits set).");
    else d.print(`Auto-send: ${current.autoSend ? "ON" : "off"}. Per trade ${fmt(current.perTrade)} USDT, daily spend ` +
      `${fmt(current.dailySpend)} USDT, daily loss ${fmt(current.dailyLoss)} USDT.`);
    d.print(`Today (${usage.day} UTC): auto-sent ${fmt(usage.spent)} USDT, ${fmt(usage.returned)} USDT back from claims.`);
    return;
  }
  if (action === "off") {
    if (current) d.write({ ...current, autoSend: false });
    d.print("Auto-send is off.");
    return;
  }
  let next: Omit<Limits, "updatedAt">;
  if (action === "on") {
    if (rest.length) throw new Error("usage: limits on");
    if (!current) throw new Error("Set limits first: limits set --per-trade <usdt> --daily-spend <usdt> --daily-loss <usdt>");
    next = { ...current, autoSend: true };
  } else if (action === "set") {
    const values: Partial<Record<(typeof FLAGS)[keyof typeof FLAGS], bigint>> = {};
    for (let i = 0; i < rest.length; i += 2) {
      const key = FLAGS[rest[i] as keyof typeof FLAGS];
      if (!key || key in values) throw new Error(`Unknown or duplicate flag ${rest[i]}`);
      try { values[key] = amount(rest[i + 1]); } catch { throw new Error(`${rest[i]} requires a USDT amount`); }
      if (values[key] === 0n) throw new Error(`${rest[i]} must be above 0 (use limits off to stop auto-send)`);
    }
    const merged = { ...current, ...values };
    if (merged.perTrade === undefined || merged.dailySpend === undefined || merged.dailyLoss === undefined)
      throw new Error("First time: limits set --per-trade <usdt> --daily-spend <usdt> --daily-loss <usdt>");
    next = { autoSend: current?.autoSend ?? false, perTrade: merged.perTrade, dailySpend: merged.dailySpend, dailyLoss: merged.dailyLoss };
  } else throw new Error("usage: limits | limits set --per-trade <usdt> --daily-spend <usdt> --daily-loss <usdt> | limits on | limits off");

  const looser = !current || (next.autoSend && !current.autoSend) || next.perTrade > current.perTrade ||
    next.dailySpend > current.dailySpend || next.dailyLoss > current.dailyLoss;
  const summary = `Auto-send ${next.autoSend ? "ON" : "off"}: per trade ${fmt(next.perTrade)} USDT, daily spend ` +
    `${fmt(next.dailySpend)} USDT, daily loss ${fmt(next.dailyLoss)} USDT.`;
  if (looser && !d.confirm(`${summary}\nWith auto-send on, the skill sends these trades without showing you a preview.`))
    throw new Error("Not changed: turning auto-send on or raising a limit must be confirmed by you, typing yes in your own terminal " +
      "(not through an agent).");
  d.write(next);
  d.print(summary);
}
