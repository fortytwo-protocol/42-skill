import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address } from "viem";
import { stateDir } from "./blitz-lock.ts";

export const TERMS_URL = "https://docs.42.space/legal/terms-of-use";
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
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.${filename}.${randomUUID()}`);
  try {
    writeFileSync(temp, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, join(dir, filename));
  } finally {
    rmSync(temp, { force: true });
  }
  return record;
}
