export const WARM_SEND_LEAD_MS = 200;
export const COLD_SEND_LEAD_MS = 1000;
export const FAST_WARNING = "Fast send is off: each preview and execute opens a new connection to Binance (about 1 s each on a typical network), so the mint lands later. Under the Live clock it can miss the base price (the mint reverts and gas is spent) or, if sent in the premium or Live seconds, pay a higher premium.";

export function fastOptions(argv: string[], env = process.env.BAW_42_FAST) {
  const flags = argv.filter(a => a === "--fast" || a === "--no-fast");
  if (flags.length > 1) throw new Error("Specify --fast or --no-fast only once");
  const setting = flags[0] ? flags[0] === "--fast" : env === "on" ? true : env === "off" ? false : undefined;
  return { args: argv.filter(a => a !== "--fast" && a !== "--no-fast"), mintFast: setting ?? true, fast: setting ?? false };
}

type Run = (args: string[], timeout?: number) => Promise<any>;
export type WarmHandle = { alive(): boolean; send: Run; discard(): void };
export type Transport = { baw: Run; warm?: () => WarmHandle | undefined };

export class SendPool {
  private idle: WarmHandle[] = [];
  private unavailable = false;
  mode: "off" | "warm" | "cold";
  constructor(private deps: Transport, enabled: boolean, private mint = true) {
    this.mode = enabled ? "cold" : "off";
  }

  prepare() {
    if (this.mode === "off") return;
    this.prune();
    while (!this.unavailable && this.idle.length < (this.mint ? 4 : 1)) {
      const handle = this.deps.warm?.();
      if (!handle) this.unavailable = true;
      else this.idle.push(handle);
    }
    this.mode = this.idle.length ? "warm" : "cold";
  }

  private prune() {
    this.idle = this.idle.filter(handle => {
      if (handle.alive()) return true;
      handle.discard();
      return false;
    });
  }

  get lead() {
    if (this.mode === "off") return 0;
    return this.idle.length > 1 ? WARM_SEND_LEAD_MS : COLD_SEND_LEAD_MS;
  }

  run: Run = (args, timeout) => {
    const preview = args[1] === "preview";
    if (preview && !this.mint) {
      this.prepare();
      return this.deps.baw(args, timeout);
    }
    this.prune();
    // Reserve the oldest connection for execute even through a long preview burst.
    // Remove a handle before handing it a command so cleanup only sees unused children.
    const handle = preview ? this.idle.splice(1, 1)[0] : this.idle.shift();
    if (this.mode !== "off") this.mode = handle ? "warm" : "cold";
    const result = handle ? handle.send(args, timeout) : this.deps.baw(args, timeout);
    if (preview) this.prepare();
    else this.dispose();
    return result;
  };

  dispose() {
    for (const h of this.idle.splice(0)) h.discard();
  }
  [Symbol.dispose]() { this.dispose(); }
}
