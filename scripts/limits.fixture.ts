import type { Limits, LimitsDeps, Usage } from "./lib/limits.ts";

const unit = 10n ** 18n;
/** In-memory limits for tests: auto-send on with generous caps unless overridden. */
export function memoryLimits(limits: Limits | null = { autoSend: true, perTrade: 1000n * unit, dailySpend: 1000n * unit,
  dailyLoss: 1000n * unit, updatedAt: "" }, confirm = false) {
  const state = { limits, usage: { day: "2026-12-24", spent: 0n, returned: 0n } as Usage, printed: [] as string[] };
  const deps: LimitsDeps = {
    read: () => state.limits,
    write: next => { state.limits = { ...next, updatedAt: "now" }; },
    usage: () => ({ ...state.usage }),
    add: (kind, value) => { state.usage[kind] += value; },
    confirm: () => confirm,
    print: line => { state.printed.push(line); },
  };
  return { state, deps };
}
