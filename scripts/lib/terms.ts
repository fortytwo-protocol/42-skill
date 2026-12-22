import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address } from "viem";
import { secureStateDir, stateDir } from "./blitz-lock.ts";

export const TERMS_URL = "https://docs.42.space/legal/terms-of-use";
// Applies however the code is run, including directly without an agent and without `terms accept`.
export const TERMS_NOTICE = `Using this skill or its code to trade on or interact with 42.space means you accept 42.space's Terms of Use: ${TERMS_URL}`;
const filename = "terms-accepted.json";

// Same per-user state folder as blitz auto's lock and journal; FORTYTWO_SKILL_DIR overrides it (tests).
function directory() {
  return process.env.FORTYTWO_SKILL_DIR || stateDir();
}

export function readTerms(dir = directory()) {
  try {
    const record = JSON.parse(readFileSync(join(dir, filename), "utf8"));
    if (record?.url === TERMS_URL) {
      return { acceptedAt: typeof record.acceptedAt === "string" ? record.acceptedAt : null };
    }
  } catch {
    // Missing, unreadable and malformed records all require acceptance.
  }
  return null;
}

export function termsAccepted(dir = directory()): boolean {
  return readTerms(dir) !== null;
}

export function acceptTerms(wallet: Address | null = null, dir = directory()) {
  const record = { url: TERMS_URL, acceptedAt: new Date().toISOString(), wallet };
  secureStateDir(dir);
  const temp = join(dir, `.${filename}.${randomUUID()}`);
  try {
    writeFileSync(temp, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, join(dir, filename));
  } finally {
    rmSync(temp, { force: true });
  }
  return record;
}
