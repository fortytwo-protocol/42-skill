import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdTerms, dispatch } from "./baw-42.ts";
import { acceptTerms, termsAccepted, TERMS_URL } from "./lib/terms.ts";

const refusal = "Before the first trade, the user must agree to 42.space's Terms of Use: https://docs.42.space/legal/terms-of-use . Ask them to agree and to confirm they meet its eligibility requirements (age and location); only after they say yes to both, run: bun scripts/baw-42.ts terms accept";
let root: string, dir: string, file: string;
let previous: string | undefined;

beforeEach(() => {
  previous = process.env.FORTYTWO_SKILL_DIR;
  root = mkdtempSync(join(tmpdir(), "42-terms-"));
  dir = join(root, "skill");
  file = join(dir, "terms-accepted.json");
  process.env.FORTYTWO_SKILL_DIR = dir;
});

afterEach(() => {
  if (previous === undefined) delete process.env.FORTYTWO_SKILL_DIR;
  else process.env.FORTYTWO_SKILL_DIR = previous;
  rmSync(root, { recursive: true, force: true });
});

for (const line of [
  "buy", "sell", "buy --fast --yes", "sell --fast --yes", "claim", "claim all", "approve",
  "blitz", "blitz 1 2 --quote", "blitz 1 2 --dry-run", "blitz 1 2 --yes", "blitz auto", "blitz auto --live",
]) {
  test(`${line} requires acceptance before entering the handler`, async () => {
    const [cmd, ...args] = line.split(" ");
    const run = mock(async () => {});
    await expect(dispatch(cmd!, args, run)).rejects.toThrow(refusal);
    expect(run).not.toHaveBeenCalled();
    acceptTerms();
    await dispatch(cmd!, args, run);
    expect(run).toHaveBeenCalledTimes(1);
  });
}

test("read-only commands skip the acceptance check", async () => {
  const accepted = mock(() => false);
  const run = mock(async () => {});
  const lines = ["help", "check", "wallet", "markets", "market", "positions", "blitz rounds", "wait", "terms"];
  for (const line of lines) {
    const [cmd, ...args] = line.split(" ");
    await dispatch(cmd!, args, run, accepted);
  }
  expect(run).toHaveBeenCalledTimes(lines.length);
  expect(accepted).not.toHaveBeenCalled();
});

function cli(...args: string[]) {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "baw-42.ts"), ...args], {
    env: { ...process.env, PATH: "", FORTYTWO_SKILL_DIR: dir },
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

test("CLI refuses before argument validation and reports local acceptance without baw", () => {
  expect(cli("help").out).toContain("terms [accept]");
  expect(cli("terms").out).toContain("Not accepted");
  const denied = cli("buy");
  expect(denied.code).toBe(1);
  expect(denied.err.trim()).toBe(refusal);
  expect(cli("terms", "accept").code).toBe(0);
  const record = JSON.parse(readFileSync(file, "utf8"));
  expect(record).toEqual({ url: TERMS_URL, wallet: null, acceptedAt: new Date(record.acceptedAt).toISOString() });
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const status = cli("terms");
  expect(status.out).toContain(TERMS_URL);
  expect(status.out).toContain(record.acceptedAt);
});

test("terms accept atomically replaces the record with the connected address", async () => {
  acceptTerms();
  const original = statSync(file).ino;
  const wallet = "0x1111111111111111111111111111111111111111" as const;
  await cmdTerms(["accept"], async () => wallet);
  expect(statSync(file).ino).not.toBe(original);
  expect(JSON.parse(readFileSync(file, "utf8")).wallet).toBe(wallet);
  expect(readdirSync(dir)).toEqual(["terms-accepted.json"]);
});

test("only valid JSON matching the current URL counts", () => {
  acceptTerms();
  for (const value of ["{", "null", "{}", JSON.stringify({ url: TERMS_URL + "/old" })]) {
    writeFileSync(file, value);
    expect(termsAccepted()).toBe(false);
  }
  writeFileSync(file, JSON.stringify({ url: TERMS_URL }));
  expect(termsAccepted()).toBe(true);
});

test("terms accept refuses a state folder that is not mode 0700", () => {
  mkdirSync(dir, { mode: 0o755 });
  chmodSync(dir, 0o755);
  expect(() => acceptTerms()).toThrow("requires owner and mode 0700");
  expect(termsAccepted()).toBe(false);
});
