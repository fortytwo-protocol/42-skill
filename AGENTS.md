# AGENTS.md

42.space trading skill (published as `42-skill`) for the Binance Agentic Wallet: builds 42 Router V2 transactions on BSC and hands
them to the `baw` CLI to preview/execute. Packaged for Binance's security review and skills hub.
`SKILL.md` is the skill itself (for agents *using* it); this file is for agents *working on* the repo.

## Commands
- Install: `bun install` (Bun 1.3.14; `bun install --frozen-lockfile` in CI)
- Typecheck: `bun run typecheck`
- Test: `bun test` (offline; no RPC, no `baw`)
- Run: `bun scripts/baw-42.ts help`
- Regenerate ABIs after changing `references/*.json`: `bun run gen-abis` (never hand-edit `references/abis.ts`)

## Layout
- `scripts/baw-42.ts`: CLI; network + `baw` process calls only. Pure logic goes in `scripts/lib/baw42-core.ts` so it can be tested.
- `scripts/integrator.ts`: the only place integrator defaults live.
- `scripts/lib/points.ts`: `points` (42 Points API client, challenge check, the one message the skill signs). Test plan
  in `docs/points-api-testing.md`; live runs are logged in `docs/baw-test-run-<date>.md` without wallet addresses.
- The general 42 toolkit (private-key trading, monitor, EIP-7702) lives in the separate `wenlanbo/wenlanbot` repo. Keep it out of this package.

## Rules (reviewers depend on these)
- Never add code that holds, derives or asks for a private key, mnemonic or PIN. Signing is only via `baw`.
- Approvals are exact amounts, spender is always the 42 Router. Never unlimited.
- Swap/claim receiver is always the user's own wallet. `value` is always 0.
- Only `blitz --yes`, `blitz auto --live` and `buy`/`sell --fast --yes` may execute without a human; all must pass `cleanPreview`,
  which fails closed, and `autoSendProblem` (`scripts/lib/limits.ts`: the user's switch, per-trade, daily spend and
  daily loss caps). Only a person at a terminal may turn auto-send on or raise a limit; never add a flag, env var or
  agent path around that. `blitz auto` money limits (stake, budget, max rounds, max losses) stay required with
  no defaults, it never approves, and live refuses an allowance above rounds left × round cost. Any new
  auto-execute path needs the same gate, the limits check and a line in `SECURITY.md`.
- Outcomes, Blitz timing, status and winner must come from or be checked against the chain (`reconcileOutcomes`,
  `assertRoundOnChain`); API-only data (`listedOutcomes`) is for display only.
- Binance caches failed previews per identical request: never re-preview identical calldata after a failure.
- Every market must pass `Router.isMarketVersion` before a transaction is built for it.
- No new network destinations, telemetry or file writes without updating `SECURITY.md`.
- Dependencies are pinned to exact versions; CI actions are pinned to commit SHAs.
- `points` signs only the pinned ReadPoints message (`READ_POINTS_ACTION` in `scripts/lib/points.ts`). It must equal
  `BAW_READ_POINTS_ACTION` in the 42 Points app (`lib/account/baw.ts`); change both together. Never sign server-built text.
- Integrator default: none (zero address, 0 bps), so users pay only 42's protocol fee. The fee is a per-call
  argument, not a contract setting; changing the default changes what users pay.
- Docs: no promotion of any asset, no personal wallet addresses (Binance skills-hub rules).
  Keep `SKILL.md`, `SECURITY.md`, `README.md` in step with code changes.

## Danger zones
- Anything that changes calldata, approvals, `cleanPreview`, or the integrator default moves real funds. Add or
  update a test in `scripts/*.test.ts` with the change.
- Live checks against BSC are read-only (`eth_call`, Lens simulations). Never broadcast from dev tooling.
