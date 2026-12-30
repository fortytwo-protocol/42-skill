import { expect, test } from "bun:test";
import type { Address } from "viem";
import { checkChallenge, cmdPoints, parseReply, pointsBase, pointsSummary, postJson, READ_POINTS_ACTION, type PointsDeps } from "./lib/points.ts";

const wallet = "0x1111111111111111111111111111111111111111" as Address;
const other = "0x2222222222222222222222222222222222222222";
const NOW = Date.parse("2026-12-30T05:00:30.000Z");
const issued = "2026-12-30T05:00:00.000Z";
const nonce = "0123456789abcdef0123456789abcdef";

function challenge(patch: (c: any) => void = () => {}) {
  const c: any = {
    wallet,
    typedData: {
      domain: { name: "42 Points", version: "1", chainId: 56 },
      types: { ReadPoints: [
        { name: "action", type: "string" }, { name: "wallet", type: "address" },
        { name: "nonce", type: "string" }, { name: "issued", type: "string" },
      ] },
      primaryType: "ReadPoints",
      message: { action: READ_POINTS_ACTION, wallet, nonce, issued },
    },
    signRequest: "server-built, never used",
    expiresAt: "2026-12-30T05:10:00.000Z",
  };
  patch(c);
  return c;
}

const reply = (patch: (r: any) => void = () => {}) => {
  const r: any = {
    wallet, asOf: "2026-12-30T05:01:00.000Z",
    points: { total: 12.3456, conversion: 10, weekly: 2.3456, empowered: 1, available: 11.3456, publishedThroughWeek: 7,
      weeks: [{ week: 7, points: 2.3456 }],
      currentWeek: { week: 8, start: "2026-12-23T16:00:00.000Z", end: "2026-12-30T16:00:00.000Z" } },
    charge: { balance: 1.25, recent: [{ day: "2026-12-29", kind: "adjust", amount: 1.25 }] },
  };
  patch(r);
  return r;
};

function fixture(opts: { challenge?: any; execute?: any; results?: any[]; read?: { status: number; json: any }; challengeStatus?: number } = {}) {
  const calls: string[][] = [];
  const posts: { url: string; body: any }[] = [];
  const lines: string[] = [];
  let clock = NOW;
  const results = [...(opts.results ?? [])];
  const deps: PointsDeps = {
    wallet: async () => wallet,
    baw: async args => {
      calls.push(args);
      if (args[1] === "preview") return { success: true, data: { requestId: "req_1" } };
      if (args[1] === "execute") return { success: true, data: opts.execute ?? { signature: "0x" + "ab".repeat(64), signatureRecovery: 1 } };
      return { success: true, data: results.shift() };
    },
    post: async (url, body) => {
      posts.push({ url, body });
      if (url.endsWith("/challenge")) return { status: opts.challengeStatus ?? 200, json: opts.challenge ?? challenge() };
      return opts.read ?? { status: 200, json: reply() };
    },
    now: () => clock,
    sleep: async ms => { clock += ms; },
    print: line => lines.push(line),
    note: () => {},
    base: () => "https://points.42.space",
  };
  return { deps, calls, posts, lines };
}

test("points signs only a locally built ReadPoints request and prints the wallet's figures", async () => {
  const f = fixture();
  await cmdPoints([], f.deps);
  expect(f.calls.map(c => c.slice(0, 2).join(" "))).toEqual(["sign-message preview", "sign-message execute"]);
  const signRequest = JSON.parse(f.calls[0]![f.calls[0]!.indexOf("--message") + 1]!);
  expect(signRequest.method).toBe("eth_signTypedData_v4");
  expect(signRequest.params[0]).toBe(wallet);
  const typed = JSON.parse(signRequest.params[1]);
  expect(typed).toMatchObject({ primaryType: "ReadPoints", domain: { name: "42 Points", version: "1", chainId: 56 },
    message: { action: READ_POINTS_ACTION, wallet, nonce, issued } });
  expect(f.posts.map(p => p.url)).toEqual(["https://points.42.space/api/agent/points/challenge", "https://points.42.space/api/agent/points"]);
  expect(f.posts[1]!.body).toEqual({ wallet, nonce, issued, signature: "0x" + "ab".repeat(64), signatureRecovery: 1 });
  expect(f.lines.join("\n")).toContain("12.3456 total (10 conversion + 2.3456 weekly), 1 used on Empower, 11.3456 available");
  expect(f.lines.join("\n")).toContain("2026-12-29     +1.25  correction by 42");

  const raw = fixture();
  await cmdPoints(["--json"], raw.deps);
  // Progress goes to stderr, so --json stdout is exactly one JSON document.
  expect(JSON.parse(raw.lines.join("\n"))).toEqual(reply());
  await expect(cmdPoints(["--verbose"], fixture().deps)).rejects.toThrow("Usage");
});

test("points waits for Binance App approval and stops if it is rejected or times out", async () => {
  const ok = fixture({ execute: { orderId: "o1", status: "PENDING" }, results: [{ status: "PENDING" }, { signature: "0x" + "cd".repeat(65) }] });
  await cmdPoints([], ok.deps);
  expect(ok.calls.filter(c => c[1] === "result").length).toBe(2);
  expect(ok.posts[1]!.body.signature).toBe("0x" + "cd".repeat(65));
  expect(ok.posts[1]!.body.signatureRecovery).toBeUndefined();

  const rejected = fixture({ execute: { orderId: "o1", status: "PENDING" }, results: [{ status: "REJECTED" }] });
  await expect(cmdPoints([], rejected.deps)).rejects.toThrow("Signature was not approved");
  expect(rejected.posts.length).toBe(1);

  const slow = fixture({ execute: { orderId: "o1", status: "PENDING" }, results: Array(200).fill({ status: "PENDING" }) });
  await expect(cmdPoints([], slow.deps)).rejects.toThrow("Timed out");
  // The wait ends 30 s before the challenge expires, even if that is sooner than 5 minutes.
  const short = fixture({ challenge: challenge(c => { c.expiresAt = "2026-12-30T05:02:00.000Z"; }),
    execute: { orderId: "o1", status: "PENDING" }, results: Array(200).fill({ status: "PENDING" }) });
  await expect(cmdPoints([], short.deps)).rejects.toThrow("Timed out");
  expect(short.calls.filter(c => c[1] === "result").length).toBeLessThanOrEqual(31);
  expect(short.posts.length).toBe(1);

  const badRecovery = fixture({ execute: { signature: "0x" + "ab".repeat(64), signatureRecovery: "zz" } });
  await expect(cmdPoints([], badRecovery.deps)).rejects.toThrow("unexpected signature recovery");
  expect(badRecovery.posts.length).toBe(1);
});

test("points refuses any challenge other than the pinned read-only message, before calling baw", async () => {
  const cases: [(c: any) => void, string][] = [
    [c => { c.typedData.primaryType = "LinkWallet"; }, "not a ReadPoints"],
    [c => { c.typedData.domain.chainId = 1; }, "unexpected domain"],
    [c => { c.typedData.domain.verifyingContract = other; }, "unexpected domain"],
    [c => { c.typedData.types.ReadPoints.reverse(); }, "unexpected fields"],
    [c => { c.typedData.types.Extra = []; }, "unexpected fields"],
    [c => { c.typedData.message.amount = "1"; }, "unexpected message"],
    [c => { c.typedData.message.wallet = other; }, "another wallet"],
    [c => { c.typedData.message.action = READ_POINTS_ACTION + " "; }, "unexpected wording"],
    [c => { c.typedData.message.nonce = "ABC"; }, "unexpected nonce"],
    [c => { c.typedData.message.issued = "2026-12-30T05:00:00Z"; }, "unexpected time"],
    [c => { c.typedData.message.issued = "2026-12-30T06:00:00.000Z"; c.expiresAt = "2026-12-30T06:10:00.000Z"; }, "clock is about 60 minutes slow"],
    [c => { c.typedData.message.issued = "2026-13-30T05:00:00.000Z"; }, "unexpected time"],
    [c => { c.expiresAt = "2026-12-30T05:00:30.000Z"; }, "expires too soon"],
    [c => { c.expiresAt = "2026-12-30T06:00:00.000Z"; }, "unexpected expiry"],
  ];
  for (const [patch, message] of cases) {
    const f = fixture({ challenge: challenge(patch) });
    await expect(cmdPoints([], f.deps)).rejects.toThrow(message);
    expect(f.calls).toEqual([]);
  }
  // A clock up to 15 minutes off still works: the challenge is timed by the server's own expiresAt.
  const slow = challenge(c => { c.typedData.message.issued = "2026-12-30T05:09:30.000Z"; c.expiresAt = "2026-12-30T05:19:30.000Z"; });
  expect(checkChallenge(slow, wallet, NOW).validMs).toBe(600_000);
  // The checked values, not the server's signRequest, go to baw.
  expect(checkChallenge(challenge(), wallet, NOW).signRequest).not.toContain("server-built");
});

test("points reports HTTP errors plainly and never trusts a reply for another wallet", async () => {
  const at = async (opts: Parameters<typeof fixture>[0]) => cmdPoints([], fixture(opts).deps);
  await expect(at({ challengeStatus: 429, challenge: null })).rejects.toThrow("Points rate limit reached");
  await expect(at({ read: { status: 401, json: { error: "invalid_signature" } } })).rejects.toThrow("signature did not match). Nothing was read; run the command again");
  await expect(at({ read: { status: 400, json: { error: "bad_request" } } })).rejects.toThrow("bad_request");
  await expect(at({ read: { status: 500, json: { error: "server_error" } } })).rejects.toThrow("answered 500 (server_error)");
  await expect(at({ read: { status: 200, json: reply(r => { r.wallet = other; }) } })).rejects.toThrow("another wallet");
  await expect(at({ read: { status: 200, json: reply(r => { r.points.total = "12"; }) } })).rejects.toThrow("Unexpected points reply");
  const loggedOut = fixture();
  loggedOut.deps.baw = async () => ({ success: false, error: { name: "NOT_LOGGED_IN", message: "Not logged in" } });
  await expect(cmdPoints([], loggedOut.deps)).rejects.toThrow("baw auth signin");
});

test("degraded figures are flagged and reply text is sanitised", () => {
  const r = parseReply(reply(x => { x.degraded = ["empower", "evil"]; x.charge.recent[0].kind = "adj\u001b[31must\nx"; }), wallet);
  expect(r.degraded).toEqual(["empower", "unknown"]);
  const text = pointsSummary(r).join("\n");
  expect(text).toContain("Degraded: empower, unknown");
  expect(text).not.toContain("\u001b");
  expect(pointsSummary(parseReply(reply(x => { x.points.publishedThroughWeek = null; x.points.currentWeek = null; x.charge.recent = []; }), wallet)).join("\n"))
    .toContain("No week published yet");
  expect(pointsSummary(parseReply(reply(x => { x.points.publishedThroughWeek = null; }), wallet)).join("\n"))
    .toContain("No week published yet. Week 8 in progress");
});

test("the Points API base must be one of 42's Points sites", () => {
  expect(pointsBase(undefined)).toBe("https://points.42.space");
  expect(pointsBase("https://ft-point.preview42.space/")).toBe("https://ft-point.preview42.space");
  expect(pointsBase("http://localhost:3000")).toBe("http://localhost:3000");
  expect(pointsBase("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
  for (const bad of ["http://points.42.space", "https://points.42.space.evil.com", "https://evil.com", "http://10.0.0.1",
    "https://user:pw@points.42.space", "https://points.42.space:8443", "https://points.42.space/api", "not a url"])
    expect(() => pointsBase(bad)).toThrow("nothing was signed");
});

test("end to end over HTTP: a local mock server, a tampered challenge, a redirect and a firewall 429", async () => {
  let mode = "ok";
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (mode === "redirect") return Response.redirect("https://evil.example/api/agent/points/challenge", 307);
      if (mode === "firewall") return new Response("Too Many Requests", { status: 429, headers: { "x-vercel-mitigated": "deny" } });
      if (mode === "app429") return Response.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": "17" } });
      if (path === "/api/agent/points/challenge")
        return Response.json(challenge(c => { if (mode === "tampered") c.typedData.message.action = "42 Points: approve everything."; }));
      if (path === "/api/agent/points") return Response.json(reply());
      return new Response("not found", { status: 404 });
    },
  });
  try {
    const base = pointsBase(`http://localhost:${server.port}`);
    const run = async () => {
      const f = fixture();
      f.deps.post = postJson;
      f.deps.base = () => base;
      await cmdPoints([], f.deps);
      return f;
    };
    expect((await run()).lines.join("\n")).toContain("11.3456 available");
    mode = "tampered";
    await expect(run()).rejects.toThrow("unexpected wording");
    mode = "redirect";
    await expect(run()).rejects.toThrow("Could not reach the Points site");
    mode = "firewall";
    await expect(run()).rejects.toThrow("Points rate limit reached. Try again later (within a minute");
    mode = "app429";
    await expect(run()).rejects.toThrow("in about 17 s");
  } finally {
    server.stop(true);
  }
});
