import { REQUIRED_BAW_VERSION } from "./lib/baw-version.ts";
import { test, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseExactPreview, resolveBawEntry, spawnWarm } from "./baw-42.ts";
import { fastOptions, SendPool } from "./lib/fast-send.ts";

const dir = mkdtempSync(join(tmpdir(), "warm-baw-"));
const entry = join(dir, "fake entry.mjs");
writeFileSync(entry, "console.log(JSON.stringify(process.argv.slice(2)))");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const preview = ["contract-call", "preview", "--binanceChainId", "56", "--from", "0x" + "1".repeat(40),
  "--to", "0x" + "2".repeat(40), "--value", "0", "--inputData", "0x1234"];
const execute = ["contract-call", "execute", "--requestId", "test_1234"];
const change = (a: string[], i: number, v: string) => a.map((x, j) => j === i ? v : x);
for (const [input, code] of [
  [JSON.stringify(preview), 0], [JSON.stringify(execute), 0], ["", 0],
  ["bad", 2], ['["wallet","address"]', 2], ['["contract-call","preview",1]', 2],
  [JSON.stringify([...execute, "--yes"]), 2], ['["contract-call","execute","--other","x"]', 2],
  [JSON.stringify([...preview, "--gasLimit", "1"]), 2], [JSON.stringify(change(preview, 3, "1")), 2],
  [JSON.stringify(change(preview, 9, "1")), 2], ['["contract-call","preview","--inputData","0x1234"]', 2],
  [JSON.stringify(change(execute, 3, " test_1234")), 2], [JSON.stringify(change(execute, 3, "-x")), 2],
] as const) test(`offline launcher: ${input || "EOF"}`, async () => {
  const child = Bun.spawn(["node", join(import.meta.dir, "lib/baw-warm.mjs"), entry], {
    env: { ...process.env, BAW_42_WARM_OFFLINE: "1" }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  if (input) child.stdin.write(input + "\n");
  child.stdin.end();
  expect(await child.exited).toBe(code);
  expect(await new Response(child.stdout).text()).toBe(input && !code ? JSON.stringify([...JSON.parse(input), "--json"]) + "\n" : "");
  expect(Boolean(await new Response(child.stderr).text())).toBe(code === 2);
});

test("discard after send leaves the execute process running", async () => {
  const previous = process.env.BAW_42_WARM_OFFLINE;
  process.env.BAW_42_WARM_OFFLINE = "1";
  try {
    const handle = spawnWarm(entry);
    expect(handle.alive()).toBe(true);
    const result = handle.send(execute);
    handle.discard();
    expect(await result).toEqual([...execute, "--json"]);
    await expect(handle.send(execute)).rejects.toThrow("already used");
  } finally {
    if (previous === undefined) delete process.env.BAW_42_WARM_OFFLINE;
    else process.env.BAW_42_WARM_OFFLINE = previous;
  }
});

test("ordinary previews stay cold and only the execute uses the waiting handle", async () => {
  const calls: string[] = [];
  using pool = new SendPool({
    warm() {
      calls.push("spawn");
      return { alive: () => true, send: async a => calls.push("warm " + a[1]), discard: () => calls.push("discard") };
    },
    baw: async a => calls.push("cold " + a[1]),
  }, true, false);
  await pool.run(preview);
  await pool.run(execute);
  expect(calls).toEqual(["spawn", "cold preview", "warm execute"]);
});

test("flags override environment and only Blitz mints default on", () => {
  for (const cmd of ["buy", "sell"]) {
    expect(fastOptions([cmd], "")).toEqual({ args: [cmd], mintFast: true, fast: false });
    expect(fastOptions([cmd, "--fast"], "off").fast).toBe(true);
  }
  expect(fastOptions([], "on").fast).toBe(true);
  expect(fastOptions([], "off").mintFast).toBe(false);
  expect(fastOptions(["--no-fast"], "on").mintFast).toBe(false);
  expect(() => fastOptions(["--fast", "--no-fast"])).toThrow();
});

test("only the pinned baw package at the real dist entry qualifies", () => {
  const file = join(dir, "dist/index.js");
  const bin = join(dir, "baw");
  mkdirSync(join(dir, "dist"));
  writeFileSync(file, "");
  symlinkSync(file, bin);
  expect(() => resolveBawEntry(entry)).toThrow("entry path");
  for (const [name, version] of [["wrong", REQUIRED_BAW_VERSION], ["@binance/agentic-wallet", "1.12.0"]]) {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version }));
    expect(() => resolveBawEntry(bin)).toThrow("@binance/agentic-wallet@" + REQUIRED_BAW_VERSION);
  }
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@binance/agentic-wallet", version: REQUIRED_BAW_VERSION }));
  expect(resolveBawEntry(bin)).toBe(realpathSync(file));
});

test("expired warm handle falls back to exactly one cold execute", async () => {
  const calls: string[] = [];
  let alive = true;
  using pool = new SendPool({
    warm: () => ({ alive: () => alive, send: async () => calls.push("warm"), discard() {} }),
    baw: async a => calls.push(a[1]!),
  }, true, false);
  await pool.run(preview);
  alive = false;
  await pool.run(execute);
  expect(calls).toEqual(["preview", "execute"]);
  expect(pool.mode).toBe("cold");
});

test("an unavailable launcher uses the cold lead and never retries execute on error", async () => {
  const calls: string[] = [];
  using pool = new SendPool({
    warm: () => undefined,
    async baw(args) {
      calls.push(args[1]!);
      if (args[1] === "execute") throw new Error("unknown broadcast status");
    },
  }, true);
  pool.prepare();
  expect(pool.lead).toBe(1000);
  await pool.run(preview);
  await expect(pool.run(execute)).rejects.toThrow("unknown broadcast status");
  expect(calls).toEqual(["preview", "execute"]);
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
    JSON.parse = (text, revive) => parse(text, revive && function (key, value) {
      return revive.call(this, key, value);
    });
    expect(() => parseExactPreview('{"change":-1.000000000000000001}')).toThrow("exact JSON number parsing unavailable");
  } finally {
    JSON.parse = parse;
  }
});

test("launcher expires a hung preview but lets execute finish beyond 15 seconds", async () => {
  const slow = join(dir, "slow.mjs");
  writeFileSync(slow, `
    console.log(process.argv[3]);
    if (process.argv[3] === "preview") setInterval(() => {}, 1000);
    else setTimeout(() => console.log("finished"), 15500);
  `);
  async function launch(args: string[]) {
    const child = Bun.spawn(["node", join(import.meta.dir, "lib/baw-warm.mjs"), slow], {
      env: { ...process.env, BAW_42_WARM_OFFLINE: "1" }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
      timeout: 22000,
    });
    child.stdin.write(JSON.stringify(args) + "\n");
    child.stdin.end();
    const code = await child.exited;
    return { code, stdout: await new Response(child.stdout).text(), stderr: await new Response(child.stderr).text() };
  }
  const start = performance.now();
  const [hung, completed] = await Promise.all([launch(preview).then(result => {
    expect(performance.now() - start).toBeGreaterThanOrEqual(14900);
    return result;
  }), launch(execute)]);
  expect(hung).toEqual({ code: 1, stdout: "preview\n", stderr: "" });
  expect(completed).toEqual({ code: 0, stdout: "execute\nfinished\n", stderr: "" });
}, 25000);

test("SendPool never retries a rejected warm execute cold", async () => {
  const calls: string[] = [];
  using pool = new SendPool({
    warm: () => ({
      alive: () => true, discard() {},
      async send(args) {
        calls.push("warm " + args[1]);
        throw new Error("invalid execute output");
      },
    }),
    baw: async args => calls.push("cold " + args[1]),
  }, true, false);
  await pool.run(preview);
  await expect(pool.run(execute)).rejects.toThrow("invalid execute output");
  expect(calls).toEqual(["cold preview", "warm execute"]);
});
