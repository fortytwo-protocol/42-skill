import { expect, mock, test } from "bun:test";
import { checkSession, guardedBaw } from "./baw-42.ts";
import { INSTALL_BAW, REQUIRED_BAW_VERSION as required } from "./lib/baw-version.ts";

test("required baw version matches SKILL.md frontmatter", async () => {
  const skill = await Bun.file(new URL("../SKILL.md", import.meta.url)).text();
  const { metadata } = Bun.YAML.parse(skill.split("---")[1]!) as { metadata: { requiredCliVersion: string } };
  expect(metadata.requiredCliVersion).toBe(required);
});

const missing = (): never => { throw new Error("ENOENT"); };
const current = () => required;
const newer = () => "1.14.0";
const older = () => "1.9.9";
const warning = "WARN baw 1.14.0 is newer than the version this skill is tested with; fast send falls back to normal calls";

async function check(readBawVersion = current, readLatestVersion = current, status = "CONNECTED") {
  const lines: string[] = [];
  const run = mock(async (_args: string[]) => ({ success: true, data: { status } }));
  const code = await checkSession({ readBawVersion, readLatestVersion, run, print: line => lines.push(line) });
  expect(run).toHaveBeenCalledWith(["wallet", "status"]);
  return { lines, code };
}

test("check reports all three items", async () => {
  expect(await check()).toEqual({ code: 0, lines: [
    `OK baw ${required}`, "OK wallet CONNECTED", `latest version: ${required}`,
  ] });
});

test("check fails for an outdated CLI", async () => {
  const { code, lines } = await check(older);
  expect(code).toBe(1);
  expect(lines[0]).toBe(`FAIL baw 1.9.9 is out of date. Run ${INSTALL_BAW} then baw auth signin`);
});

test("check warns for a newer CLI", async () => {
  const { code, lines } = await check(newer);
  expect(code).toBe(0);
  expect(lines[0]).toBe(warning);
});

test("check fails for missing baw", async () => {
  const { code, lines } = await check(missing);
  expect(code).toBe(1);
  expect(lines[0]).toBe(`FAIL could not run baw --version. Install with ${INSTALL_BAW}`);
});

test("check requires a connected wallet", async () => {
  const { code, lines } = await check(current, current, "DISCONNECTED");
  expect(code).toBe(1);
  expect(lines[1]).toBe("FAIL wallet not connected. Please sign in: baw auth signin");
});

test("npm updates are informational", async () => {
  const { code, lines } = await check(current, newer);
  expect(code).toBe(0);
  expect(lines[2]).toBe(`Binance has published 1.14.0; this skill is tested with ${required}. If Binance refuses sign-in or previews, update the skill.`);
});

for (const reason of ["ENOENT", "ETIMEDOUT"]) {
  test(`npm ${reason} is informational`, async () => {
    const { code, lines } = await check(current, () => { throw new Error(reason); });
    expect(code).toBe(0);
    expect(lines[2]).toBe("latest version: unknown");
  });
}

test("guard blocks previews and caches the failure", async () => {
  const read = mock(older);
  const run = mock(async () => ({}));
  const { call } = guardedBaw(read, run);
  for (let i = 0; i < 2; i++)
    await expect(call(["contract-call", "preview"])).rejects.toThrow(INSTALL_BAW + " then baw auth signin");
  expect(read).toHaveBeenCalledTimes(1);
  expect(run).not.toHaveBeenCalled();
});

test("guard checks once and warns once across concurrent calls and warmup", async () => {
  const read = mock(newer);
  const run = mock(async () => ({}));
  const warn = mock(() => {});
  const { call, guard } = guardedBaw(read, run, warn);
  await Promise.all([call(["wallet", "address"]), call(["contract-call", "preview"])]);
  expect(guard()).toBe(false);
  expect(read).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(warning);
});
