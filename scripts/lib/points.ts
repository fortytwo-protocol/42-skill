// `points`: read the connected Agentic Wallet's 42 Points and Charge from 42's Points API.
// The wallet signs one read-only EIP-712 message (no transaction, no gas). The skill signs only the exact
// ReadPoints message pinned below for this wallet, whatever the server sends, and builds the baw request itself.
import { getAddress, isAddress, type Address } from "viem";
import { safeText } from "./baw42-core.ts";

export const POINTS_SITE = "https://points.42.space";
// Must match BAW_READ_POINTS_ACTION in the 42 Points app (lib/account/baw.ts) exactly.
export const READ_POINTS_ACTION =
  "42 Points: show this wallet's points and Charge balance to the agent that asked. Read-only: nothing is moved or spent. Free, no gas.";
const DOMAIN = { name: "42 Points", version: "1", chainId: 56 } as const;
const FIELDS = [
  { name: "action", type: "string" },
  { name: "wallet", type: "address" },
  { name: "nonce", type: "string" },
  { name: "issued", type: "string" },
];
const TTL_MS = 10 * 60_000;
/** Refuse a challenge valid for less than this, and stop this long before it expires, so the read arrives in time. */
const MIN_LEFT_MS = 60_000;
const SEND_MARGIN_MS = 30_000;
const MAX_CLOCK_SKEW_MS = 15 * 60_000;
const APPROVAL_WAIT_MS = 5 * 60_000;
const POLL_MS = 3_000;
const HTTP_TIMEOUT_MS = 15_000;

/** Only 42's own Points sites: production, its staging previews, or a local server for development. */
export function pointsBase(raw = process.env.FT_POINTS_API_BASE): string {
  const value = raw?.trim() || POINTS_SITE;
  let url: URL | null = null;
  try { url = new URL(value); } catch { /* handled below */ }
  const local = url?.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  const ours = url?.protocol === "https:" && url.port === "" && (url.hostname === "points.42.space" || url.hostname.endsWith(".preview42.space"));
  if (!url || (!local && !ours) || url.username || url.password || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash)
    throw new Error(`FT_POINTS_API_BASE must be ${POINTS_SITE}, an https://*.preview42.space site, http://localhost or http://127.0.0.1; nothing was signed`);
  return url.origin;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const keys = (o: unknown) => (o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o).sort() : []);

export type ReadMessage = { action: string; wallet: string; nonce: string; issued: string };

/** Check the server's challenge field by field and build the baw sign request locally. Throws if anything differs.
 * `validMs` is how long the server says the challenge lasts (expiresAt − issued, both its own clock), so the caller
 * can time it from when it arrived, whatever this computer's clock says. */
export function checkChallenge(challenge: any, wallet: Address, nowMs: number): { message: ReadMessage; signRequest: string; validMs: number } {
  const refuse = (why: string): never => {
    throw new Error(`The Points site asked for something other than the read-only points message (${why}). Nothing was signed.`);
  };
  const typed = challenge?.typedData;
  const message = typed?.message;
  if (!typed || typed.primaryType !== "ReadPoints") refuse("not a ReadPoints message");
  if (!same(keys(typed.domain), ["chainId", "name", "version"]) || typed.domain.name !== DOMAIN.name ||
    String(typed.domain.version) !== DOMAIN.version || Number(typed.domain.chainId) !== DOMAIN.chainId) refuse("unexpected domain");
  if (!same(keys(typed.types), ["ReadPoints"]) || !same(typed.types.ReadPoints, FIELDS)) refuse("unexpected fields");
  if (!same(keys(message), ["action", "issued", "nonce", "wallet"]) || Object.values(message).some(v => typeof v !== "string"))
    refuse("unexpected message");
  if (!isAddress(message.wallet) || getAddress(message.wallet) !== getAddress(wallet)) refuse("it names another wallet");
  if (message.action !== READ_POINTS_ACTION) refuse("unexpected wording");
  if (!/^[0-9a-f]{32}$/.test(message.nonce)) refuse("unexpected nonce");
  const isoMs = (v: unknown) => {
    if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)) return NaN;
    const ms = Date.parse(v);
    return Number.isFinite(ms) && new Date(ms).toISOString() === v ? ms : NaN;
  };
  const issuedMs = isoMs(message.issued);
  if (!Number.isFinite(issuedMs)) refuse("unexpected time");
  const expiresMs = isoMs(challenge?.expiresAt);
  const validMs = Number.isFinite(expiresMs) ? expiresMs - issuedMs : TTL_MS;
  if (validMs > TTL_MS) refuse("unexpected expiry");
  if (validMs < MIN_LEFT_MS) throw new Error("The points challenge expires too soon to sign. Nothing was signed; run the command again.");
  const skew = nowMs - issuedMs;
  if (Math.abs(skew) > MAX_CLOCK_SKEW_MS)
    throw new Error(`This computer's clock is about ${Math.round(Math.abs(skew) / 60_000)} minutes ${skew > 0 ? "fast" : "slow"}. Nothing was signed.`);
  const clean = { action: message.action, wallet: message.wallet, nonce: message.nonce, issued: message.issued };
  const signRequest = JSON.stringify({
    method: "eth_signTypedData_v4",
    params: [
      getAddress(wallet),
      JSON.stringify({
        types: {
          EIP712Domain: [
            { name: "name", type: "string" },
            { name: "version", type: "string" },
            { name: "chainId", type: "uint256" },
          ],
          ReadPoints: FIELDS,
        },
        primaryType: "ReadPoints",
        domain: DOMAIN,
        message: clean,
      }),
    ],
  });
  return { message: clean, signRequest, validMs };
}

const num = (v: unknown, what: string): number => {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`Unexpected points reply (${what})`);
  return v;
};
const iso = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(v)) throw new Error(`Unexpected points reply (${what})`);
  return v;
};
const DEGRADED = new Set(["empower", "charge"]);

export type PointsReply = {
  wallet: string;
  asOf: string;
  points: {
    total: number; conversion: number; weekly: number; empowered: number; available: number;
    publishedThroughWeek: number | null;
    weeks: { week: number; points: number }[];
    currentWeek: { week: number; start: string; end: string } | null;
  };
  charge: { balance: number; recent: { day: string; kind: string; amount: number }[] };
  degraded?: string[];
};

/** Validate the reply and keep only known fields; text is sanitised, since it is printed and relayed. */
export function parseReply(json: any, wallet: Address): PointsReply {
  if (!json || typeof json !== "object") throw new Error("Unexpected points reply");
  if (typeof json.wallet !== "string" || !isAddress(json.wallet) || getAddress(json.wallet) !== getAddress(wallet))
    throw new Error("The points reply names another wallet; ignoring it");
  const p = json.points ?? {};
  const c = json.charge ?? {};
  if (!Array.isArray(p.weeks) || !Array.isArray(c.recent)) throw new Error("Unexpected points reply (lists)");
  const cw = p.currentWeek;
  const degraded = json.degraded === undefined ? undefined : Array.isArray(json.degraded)
    ? json.degraded.map((d: unknown) => (typeof d === "string" && DEGRADED.has(d) ? d : "unknown"))
    : ["unknown"];
  return {
    wallet: getAddress(json.wallet),
    asOf: iso(json.asOf, "asOf"),
    points: {
      total: num(p.total, "total"), conversion: num(p.conversion, "conversion"), weekly: num(p.weekly, "weekly"),
      empowered: num(p.empowered, "empowered"), available: num(p.available, "available"),
      publishedThroughWeek: p.publishedThroughWeek === null ? null : num(p.publishedThroughWeek, "publishedThroughWeek"),
      weeks: p.weeks.slice(0, 520).map((w: any) => ({ week: num(w?.week, "week"), points: num(w?.points, "week points") })),
      currentWeek: cw === null || cw === undefined ? null
        : { week: num(cw.week, "currentWeek"), start: iso(cw.start, "currentWeek.start"), end: iso(cw.end, "currentWeek.end") },
    },
    charge: {
      balance: num(c.balance, "charge balance"),
      recent: c.recent.slice(0, 200).map((e: any) => {
        if (typeof e?.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(e.day)) throw new Error("Unexpected points reply (charge day)");
        return { day: e.day, kind: safeText(e?.kind, 20) || "unknown", amount: num(e?.amount, "charge amount") };
      }),
    },
    ...(degraded?.length ? { degraded } : {}),
  };
}

const signed = (n: number) => (n > 0 ? `+${n}` : String(n));
/** Charge entry kinds (charge.recent[].kind), as 42's Points API defines them. */
export const CHARGE_KINDS: Record<string, string> = {
  trade: "earned from trading",
  x: "earned from X activity",
  grant: "starting grant",
  decay: "daily decay",
  empower: "spent on an Empower",
  adjust: "correction by 42",
};

export function pointsSummary(r: PointsReply): string[] {
  const p = r.points;
  const lines = [
    `42 Points for ${r.wallet} (as of ${r.asOf})`,
    `  Points:  ${p.total} total (${p.conversion} conversion + ${p.weekly} weekly), ${p.empowered} used on Empower, ${p.available} available`,
    (p.publishedThroughWeek === null ? "  No week published yet." : `  Published through week ${p.publishedThroughWeek}.`) +
      (p.currentWeek ? ` Week ${p.currentWeek.week} in progress (ends ${p.currentWeek.end}); not counted until published.` : ""),
  ];
  if (p.weeks.length) lines.push(`  Weeks:   ${p.weeks.slice(0, 8).map(w => `week ${w.week}: ${w.points}`).join(", ")}${p.weeks.length > 8 ? ", …" : ""}`);
  lines.push(`  Charge:  ${r.charge.balance}`);
  if (r.charge.recent.length) {
    lines.push("  Charge entries, last 7 days (UTC), newest first:");
    for (const e of r.charge.recent.slice(0, 20))
      lines.push(`    ${e.day}  ${signed(e.amount).padStart(8)}  ${CHARGE_KINDS[e.kind] ?? `other (${e.kind})`}`);
  } else lines.push("  No Charge entries in the last 7 days.");
  if (r.degraded?.length)
    lines.push(`  Degraded: ${r.degraded.join(", ")}. Those figures are fallbacks (shown as 0 or empty), not real values; tell the user they are unavailable right now.`);
  return lines;
}

export type PointsDeps = {
  wallet: () => Promise<Address>;
  /** `baw <args> --json`, returning the parsed {success, data, error} reply. */
  baw: (args: string[]) => Promise<any>;
  post: (url: string, body: unknown) => Promise<{ status: number; json: any; retryAfter?: number }>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  print: (line: string) => void;
  /** Progress messages: stderr, so `--json` output stays parseable. */
  note: (line: string) => void;
  base: () => string;
};

const DEV_MODE = "If this keeps failing, check that Developer Mode is on in the Binance App (Agentic Wallet → Settings → Developer Mode).";

async function bawData(d: PointsDeps, args: string[]) {
  const res = await d.baw(args);
  if (!res?.success) {
    const e = res?.error ?? {};
    const signIn = /NOT_LOGGED_IN|SESSION|UNAUTHORIZED/i.test(`${e.name} ${e.code}`);
    throw new Error(`baw ${args.slice(0, 2).join(" ")} failed: ${safeText(e.message ?? "unknown error", 200)}${e.name ? ` (${safeText(e.name, 60)})` : ""}. ` +
      (signIn ? "Sign in first: baw auth signin" : DEV_MODE));
  }
  return res.data ?? {};
}

function httpError(status: number, json: any, retryAfter?: number): Error {
  const code = typeof json?.error === "string" ? json.error : "";
  if (status === 429)
    return new Error(`Points rate limit reached. Try again later (${retryAfter ? `in about ${retryAfter} s` : "within a minute; up to 10 minutes if it persists"}).`);
  if (status === 401) return new Error("The Points site did not accept the signature (the challenge expired or was already used, or the signature did not match). Nothing was read; run the command again.");
  if (status === 400) return new Error("The Points site rejected the request as malformed (bad_request). Nothing was read.");
  return new Error(`The Points site answered ${status}${code ? ` (${safeText(code, 40)})` : ""}. Try again in a moment.`);
}

/** `points [--json]`: sign the read-only message with the connected wallet and print its points and Charge. */
export async function cmdPoints(argv: string[], d: PointsDeps) {
  const json = argv.includes("--json");
  if (argv.some(a => a !== "--json")) throw new Error("Usage: bun scripts/baw-42.ts points [--json]");
  const base = d.base();
  const wallet = await d.wallet();
  const challenge = await d.post(`${base}/api/agent/points/challenge`, { wallet });
  if (challenge.status !== 200) throw httpError(challenge.status, challenge.json, challenge.retryAfter);
  const { message, signRequest, validMs } = checkChallenge(challenge.json, wallet, d.now());
  // Timed from arrival on this computer's clock, so a wrong clock can't stretch it.
  const sendBy = d.now() + validMs - SEND_MARGIN_MS;
  d.note(`Signing the read-only 42 Points message with ${wallet} (free: no transaction, no gas)…`);

  const preview = await bawData(d, ["sign-message", "preview", "--binanceChainId", "56", "--signType", "EIP712", "--message", signRequest]);
  if (!preview.requestId) throw new Error(`baw did not return a requestId for the signature. ${DEV_MODE}`);
  let result = await bawData(d, ["sign-message", "execute", "--requestId", String(preview.requestId)]);
  if (!result.signature && result.orderId) {
    const until = Math.min(d.now() + APPROVAL_WAIT_MS, sendBy);
    d.note(`Approve the signature in the Binance App… (waiting up to ${Math.max(1, Math.floor((until - d.now()) / 60_000))} minutes)`);
    while (!result.signature) {
      const status = String(result.status ?? "");
      if (status && !/PENDING|PROCESSING|CONFIRM/i.test(status)) throw new Error(`Signature was not approved (status ${safeText(status, 40)}). Nothing was read.`);
      if (d.now() > until) throw new Error("Timed out waiting for approval in the Binance App (the challenge expires soon). Nothing was read; run the command again.");
      await d.sleep(POLL_MS);
      result = { orderId: result.orderId, ...await bawData(d, ["sign-message", "result", "--order-id", String(result.orderId)]) };
    }
  }
  if (typeof result.signature !== "string" || !result.signature) throw new Error(`baw did not return a signature. ${DEV_MODE}`);
  const recovery = result.signatureRecovery;
  const validRecovery = typeof recovery === "number" ? [0, 1, 27, 28].includes(recovery)
    : typeof recovery === "string" && /^(0x)?[0-9a-f]{1,2}$/i.test(recovery.trim());
  if (recovery !== undefined && recovery !== null && !validRecovery) throw new Error("baw returned an unexpected signature recovery value. Nothing was read.");
  if (d.now() > sendBy) throw new Error("The points challenge expired while signing. Nothing was read; run the command again.");
  const read = await d.post(`${base}/api/agent/points`, {
    wallet: message.wallet, nonce: message.nonce, issued: message.issued, signature: result.signature,
    ...(validRecovery ? { signatureRecovery: recovery } : {}),
  });
  if (read.status !== 200) throw httpError(read.status, read.json, read.retryAfter);
  const reply = parseReply(read.json, wallet);
  if (json) d.print(JSON.stringify(reply, null, 2));
  else for (const line of pointsSummary(reply)) d.print(line);
}

/** POST JSON without following redirects; the status is checked before the body is parsed (a firewall 429 has no JSON). */
export async function postJson(url: string, body: unknown): Promise<{ status: number; json: any; retryAfter?: number }> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (error) {
    const timeout = (error as Error)?.name === "TimeoutError";
    throw new Error(timeout ? `The Points site did not answer within ${HTTP_TIMEOUT_MS / 1000} s. Try again.` : "Could not reach the Points site. Check the connection and try again.");
  }
  const json = res.status === 429 ? null : await res.json().catch(() => null);
  const wait = Number(res.headers.get("retry-after"));
  return { status: res.status, json, ...(Number.isInteger(wait) && wait > 0 && wait <= 3600 ? { retryAfter: wait } : {}) };
}
