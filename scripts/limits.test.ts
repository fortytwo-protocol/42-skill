import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addUsage, autoSendProblem, cmdLimits, readLimits, readUsage, writeLimits } from "./lib/limits.ts";
import { memoryLimits } from "./limits.fixture.ts";

const unit = 10n ** 18n;
const caps = { autoSend: true, perTrade: unit, dailySpend: 3n * unit, dailyLoss: 2n * unit, updatedAt: "" };

test("limits and usage persist privately; missing or damaged files fail closed", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "limits-")), "state");
  try {
    expect(readLimits(dir)).toBeNull();
    writeLimits(caps, dir);
    expect(readLimits(dir)).toMatchObject({ autoSend: true, perTrade: unit, dailySpend: 3n * unit, dailyLoss: 2n * unit });
    expect(statSync(join(dir, "limits.json")).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    addUsage("spent", unit, dir, "2026-12-24");
    addUsage("returned", unit / 2n, dir, "2026-12-24");
    expect(readUsage(dir, "2026-12-24")).toEqual({ day: "2026-12-24", spent: unit, returned: unit / 2n });
    // A new UTC day starts from zero.
    expect(readUsage(dir, "2026-12-25")).toEqual({ day: "2026-12-25", spent: 0n, returned: 0n });
    writeFileSync(join(dir, "usage.json"), JSON.stringify({ day: "2026-12-24", spent: "x", returned: "0" }));
    expect(readUsage(dir, "2026-12-24").spent).toBeGreaterThan(1000n * unit);
    // Unparseable, missing day or a later day: fully used, never a reset to zero.
    for (const body of ['{"day":"2026-12-24","spent":"1"', '{"spent":"0","returned":"0"}', '{"day":"2026-12-25","spent":"0","returned":"0"}']) {
      writeFileSync(join(dir, "usage.json"), body);
      expect(readUsage(dir, "2026-12-24").spent).toBeGreaterThan(1000n * unit);
    }
    // A well-formed earlier day still starts today at zero; the lock is released after each add.
    writeFileSync(join(dir, "usage.json"), JSON.stringify({ day: "2026-12-23", spent: "5", returned: "0" }));
    addUsage("spent", unit, dir, "2026-12-24");
    expect(readUsage(dir, "2026-12-24").spent).toBe(unit);
    expect(() => statSync(join(dir, "usage.json.lock"))).toThrow();
    writeFileSync(join(dir, "limits.json"), JSON.stringify({ autoSend: "yes", perTrade: "1" }));
    expect(readLimits(dir)).toBeNull();
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
});

test("autoSendProblem enforces the switch, per-trade, daily spend and daily loss caps", () => {
  const day = (spent: bigint, returned = 0n) => ({ day: "d", spent, returned });
  expect(autoSendProblem(null, day(0n), unit)).toContain("no limits set");
  expect(autoSendProblem({ ...caps, autoSend: false }, day(0n), unit)).toContain("turned off");
  expect(autoSendProblem(caps, day(0n), unit + 1n)).toContain("per-trade limit");
  expect(autoSendProblem(caps, day(0n), unit)).toBeNull();
  // Open positions count as lost until USDT comes back, so loss trips before spend here.
  expect(autoSendProblem(caps, day(2n * unit), unit)).toContain("daily loss limit");
  expect(autoSendProblem(caps, day(2n * unit, unit), unit)).toBeNull();
  expect(autoSendProblem(caps, day(3n * unit, 3n * unit), unit)).toContain("daily limit of 3");
  // A sell spends nothing and reduces exposure: only the switch applies, even past the caps.
  expect(autoSendProblem(caps, day(9n * unit), 0n)).toBeNull();
  expect(autoSendProblem({ ...caps, autoSend: false }, day(0n), 0n)).toContain("turned off");
  for (const message of [autoSendProblem(null, day(0n), unit), autoSendProblem(caps, day(0n), 2n * unit)])
    expect(message).toContain("Only the user can change this, in their own terminal");
});

test("loosening limits needs a person at a terminal; tightening never does", () => {
  const set = ["set", "--per-trade", "1", "--daily-spend", "3", "--daily-loss", "2"];
  const none = memoryLimits(null, false);
  expect(() => cmdLimits(set, none.deps)).toThrow("typing yes in your own terminal");
  expect(none.state.limits).toBeNull();

  const person = memoryLimits(null, true);
  cmdLimits(set, person.deps);
  expect(person.state.limits).toMatchObject({ autoSend: false, perTrade: unit, dailyLoss: 2n * unit });
  cmdLimits(["on"], person.deps);
  expect(person.state.limits?.autoSend).toBe(true);

  // From here the "terminal" refuses: only changes that tighten may go through.
  person.deps.confirm = () => false;
  expect(() => cmdLimits(["set", "--daily-loss", "5"], person.deps)).toThrow("must be confirmed by you");
  cmdLimits(["set", "--daily-loss", "1"], person.deps);
  expect(person.state.limits?.dailyLoss).toBe(unit);
  cmdLimits(["off"], person.deps);
  expect(person.state.limits?.autoSend).toBe(false);
  expect(() => cmdLimits(["on"], person.deps)).toThrow("must be confirmed by you");

  expect(() => cmdLimits(["set", "--per-trade", "0"], person.deps)).toThrow("must be above 0");
  expect(() => cmdLimits(["set", "--per-trade", "1", "--per-trade", "2"], person.deps)).toThrow("duplicate");
  expect(() => cmdLimits(["set", "--daily-loss"], person.deps)).toThrow("requires a USDT amount");
  expect(() => cmdLimits(["on"], memoryLimits(null, true).deps)).toThrow("Set limits first");
  cmdLimits([], person.deps);
  expect(person.state.printed.at(-2)).toContain("Auto-send: off. Per trade 1 USDT");
});
