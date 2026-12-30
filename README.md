# 42.space trading skill for the Binance Agentic Wallet

An agent skill for trading [42.space](https://42.space) prediction markets on BNB Smart Chain with a
**Binance Agentic Wallet**. The skill finds markets, quotes trades and builds each transaction; the
Agentic Wallet previews (simulates and risk-checks), signs and broadcasts it through the official `baw`
CLI. The skill never holds or asks for a key.

- **Agents:** read [`SKILL.md`](SKILL.md).
- **People:** follow the [step-by-step tutorial](docs/binance-agentic-wallet-tutorial.md).
- **Security reviewers:** read [`SECURITY.md`](SECURITY.md).

## What's in the package

| Path | What it is |
|---|---|
| `SKILL.md` | Agent instructions: rules, workflow, commands, fees, troubleshooting |
| `scripts/baw-42.ts` | The CLI the agent runs (see below) |
| `scripts/lib/baw42-core.ts` | Pure logic: calldata builders, slippage math, the Blitz preview gate |
| `scripts/lib/blitz-auto.ts`, `scripts/lib/blitz-lock.ts` | Automatic Blitz: argument checks, budget and limit accounting, single-session lock and send journal |
| `scripts/integrator.ts` | Optional integrator fee: default (none) and validation |
| `scripts/*.test.ts` | Offline unit tests |
| `scripts/gen-abis.ts` | Dev tool: regenerates `references/abis.ts` from the JSON ABIs |
| `references/` | 42 Router V2, Lens V2 and market ABIs |
| `docs/` | Tutorial and the log of the first end-to-end test run |

## The script: `scripts/baw-42.ts`

**What it does:** reads 42.space market data (REST API) and on-chain state (BSC RPC), quotes trades through
42's Lens contract, and builds the transactions for buying, selling, claiming and approving. For
`buy`, `sell`, `claim` and `approve` it **only prints** the `baw contract-call preview` commands; the user
(or their agent, after asking the user) runs the preview and execute. Only `blitz … --yes` (one round) and
`blitz auto … --live` (round after round, within a required loss budget and round/losing-streak limits)
execute on their own, behind a strict preview check, because Blitz's base-price window lasts only seconds.
A Blitz mint is previewed once, as soon as BSC has a block after trading opens, through the normal `baw` CLI.
Ordinary `buy`/`sell` send on their own only when the user asks for `--fast --yes`.

**Auto-send limits.** Every automatic send also needs the user's own limits: an on/off switch (off by default),
a per-trade cap, a daily spend cap and a daily loss cap, set with `limits` in the user's own terminal. Turning
auto-send on or raising a limit asks the user to type `yes` there, so an agent cannot do it for them. `blitz auto`
also refuses a Router allowance larger than the rest of the session can stake, which makes the allowance an
on-chain cap, and takes optional `--take-profit` and `--max-minutes` stops. See "Auto-send limits" in `SKILL.md`.

**42's API is checked against the chain.** Outcome tokenIds, names and count, a Blitz round's trading window, the
market status and the winner are read from or checked against the market contract before a trade is built or claimed.

### Blitz picks and costs

`SKILL.md` explains how a Blitz (Token Race) round works and the risks. The skill sends only at the
pre-trade base price: it reads each round's price clock from the chain and starts nothing from a second before
the base price ends. A late transaction reverts if buying has closed or the price has moved past its 10%
slippage floor. Buying all three outcomes seeds the round. For points, see [docs.42.space](https://docs.42.space).

`blitz 1:2,4 0.5 --quote` quotes 2 USDT on token 1 and 0.5 on token 4, entered as one atomic Router
multicall. The printed command pins both `--round` and `--market` because round IDs restart daily.
Every Blitz mode (`--quote`, `--dry-run`, `--yes`, `blitz auto`) accepts single IDs, lists, `all`, `random` and `random:N` distinct picks.
Each swap has its own fees and slippage floor. Only the winning leg can be claimed.

`blitz auto --pick 1:2,4:0.5 --budget 5 --max-rounds 2 --max-losses 1` rehearses the same stakes.
Supply `--stake` per outcome unless all IDs have stakes. The full cost must fit the allowance,
balance and remaining budget for live entry. A payout below cost or an unreadable payout counts
as a loss even when a pick wins. Review picks and total costs before authorizing execution.

**How to run it:**

```bash
bun install
bun scripts/baw-42.ts help
bun scripts/baw-42.ts wallet                          # address, BNB, USDT, Router allowance
bun scripts/baw-42.ts market <market>                 # outcomes and tokenIds
bun scripts/baw-42.ts buy <market> <picks> <usdt> [slip%]
bun scripts/baw-42.ts sell <market> <tokenIds> [amount|all] [slip%]
```

Manual trades accept one ID, a list (`8,16`), or `all` on one market. Random picks are Blitz-only.
`buy <market> 8:2,16 0.5` spends 2.5 USDT total. The required default is per outcome.
`sell <market> 8:100,16:all` sells 100 OT of 8 and the sellable balance of 16. Sell amounts default
to the full holding and round down to 0.01 OT. `sell <market> all` skips holdings below one tick or below the requested amount.

Review each quote, its fees and the totals. If needed, approve the exact buy total or each short
sell token's exact amount. Preview and confirm each approval separately and wait for it to mine.
Then preview and confirm one Router transaction. Multiple swaps use an atomic multicall with a
separate minimum per outcome. If one fails, all swaps revert.

**Dependencies:**

| Dependency | Why |
|---|---|
| [Bun](https://bun.sh) 1.3+ | Runs the TypeScript script |
| `viem` (exact version pinned in `package.json` / `bun.lock`) | ABI encoding and read-only RPC calls |
| `baw` CLI, `@binance/agentic-wallet` 1.13.3 (Node 18+) | The Agentic Wallet: preview, sign, broadcast |
| The `binance-agentic-wallet` skill (for agents) | How to sign in and use `baw` |

`points` shows the connected wallet's 42 Points and Charge. It signs one read-only message (no transaction, no
gas) that 42's Points site accepts once, for that wallet only.

No root access, no key material, no telemetry. The only files written are `blitz auto`'s lock and journal, the
Terms acceptance record and the auto-send limits with today's usage, in a per-user 0700 state directory (see
`SECURITY.md`). The script starts only `baw`, plus `npm view` for `check` and `ps` for `blitz auto` lock checks
(argument arrays, no shell).

## Before you trade

- **Prices move with every trade.** Each outcome is priced on a bonding curve. Price is not probability.
- **Slippage is your floor.** Every trade sets a minimum amount out (default 5%, Blitz 10%); past it, the
  transaction reverts instead of filling worse.
- **Selling early can cost far more than the fee.** Sells before resolution pay a redeem tax that is small
  for most of a market's life and rises steeply late in it (the "kink"), up to most of the position's value.
  Every buy prints what selling straight back would return, and warns when that loses 10% or more.
- **Fees.** Each buy and sell pays only 42's protocol fee, shown in every quote; the skill adds no integrator fee by
  default. Every quote prints the fee. An integrator fee can be added with `INTEGRATOR_ADDRESS` /
  `INTEGRATOR_FEE_BPS` in `.env`.
- **Use a small wallet.** Developer Mode, which 42 trades need, is refused above Binance's balance cap anyway.

Nothing here is investment advice. Read the **Known limitations** and **Disclaimer** sections in
[`SKILL.md`](SKILL.md) before trading. Trading is subject to 42.space's
[Terms of Use](https://docs.42.space/legal/terms-of-use); the skill asks the user to agree to them before
their first trade, and refuses to trade until they have. Using this skill or its code to trade on or interact
with 42.space, with or without an agent, means you accept those Terms.

## Environment

All optional. Copy `.env.example` to `.env`.

| Variable | Default | Notes |
|---|---|---|
| `BSC_RPC` | `https://bsc-dataseed.bnbchain.org` | A private RPC is better for heavy use. Must be `https://` (plain `http://` only for localhost) |
| `INTEGRATOR_ADDRESS` | none | Address that receives an optional integrator fee |
| `INTEGRATOR_FEE_BPS` | `0` | Whole basis points, 0–1000 (100 = 1%); above 0 needs `INTEGRATOR_ADDRESS` |

## Development

```bash
bun run typecheck
bun test             # offline: preview gate, calldata, parsers, integrator config
```

CI runs both on every push and pull request.

## License

MIT
