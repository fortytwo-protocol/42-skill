import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";

const entry = process.argv[2];
async function ping() {
  try {
    const res = await fetch("https://www.binance.com/bapi/defi/v1/public/wallet-direct/mgmt/agent/networks/active",
      { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(5000) });
    await res.arrayBuffer();
  } catch { /* Warming is best effort. */ }
}

let interval;
if (process.env.BAW_42_WARM_OFFLINE !== "1") {
  void ping();
  interval = setInterval(ping, 2000);
}
const timeout = setTimeout(() => process.exit(0), 30000);
const input = createInterface({ input: process.stdin });
const { value: line, done } = await input[Symbol.asyncIterator]().next();
input.close();
clearTimeout(timeout);
clearInterval(interval);
if (done) process.exit(0);

let args;
try { args = JSON.parse(line); } catch { /* rejected below */ }
const addr = /^0x[0-9a-fA-F]{40}$/;
// Exactly the argument lists the skill builds: previewArgs() and an execute of one request id.
const preview = a => a.length === 12 && a[1] === "preview" && a[2] === "--binanceChainId" && a[3] === "56" &&
  a[4] === "--from" && addr.test(a[5]) && a[6] === "--to" && addr.test(a[7]) && a[8] === "--value" && a[9] === "0" &&
  a[10] === "--inputData" && /^0x[0-9a-fA-F]*$/.test(a[11]);
const execute = a => a.length === 4 && a[1] === "execute" && a[2] === "--requestId" && /^[0-9a-zA-Z_-]{8,128}$/.test(a[3]);
if (!Array.isArray(args) || !args.every(a => typeof a === "string") || args[0] !== "contract-call" ||
    !(preview(args) || execute(args))) {
  console.error("Invalid warm baw command");
  process.exit(2);
}
// A preview may be abandoned if the skill dies, so it keeps a lifetime limit. An execute never does: it may
// have broadcast.
if (args[1] === "preview") setTimeout(() => process.exit(1), 15000).unref();
process.argv = [process.execPath, entry, ...args, "--json"];
await import(pathToFileURL(entry).href);
