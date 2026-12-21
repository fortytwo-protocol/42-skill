# Test run: v1.3.0 on a Binance Agentic Wallet (2026-12-20 to 2026-12-21)

> Version numbers in this report refer to development builds made before the public 1.0.0 release.

Two live test sessions on BSC with a Binance Agentic Wallet (`baw` 1.12.0), run from a second machine
following the test steps for PR #11. Stakes were 0.5 USDT per outcome. The wallet address and tx hashes are
left out of this log.

## Setup and read-only commands

- `bun test` passed on the tested commits. `baw cli-check` against `requiredCliVersion` reported no update needed.
- `markets` (list, `--search`, `--category`, `--status finalised`) printed full addresses, one-line
  names and volumes. An unknown category listed the valid ones.
- `positions` and `claim all` on a wallet with nothing open printed "No open positions." and
  "0 claim transactions".

## Automatic Blitz stops (nothing sent)

- **Gas floor:** with `--min-bnb 100`, the dry run warned `low_gas` and kept going. The live run stopped
  with `low_gas` (balance and floor shown) before any preview. `--min-bnb abc` was rejected at startup.
- **Session end:** `baw auth signout` during a dry run. The next preview failed with
  `10003000: Not logged in`, and the run stopped with `session_expired` and the sign-in message. It was not
  counted as a skipped round.

## `claim all` with a Blitz winner

Backed all three outcomes of a Blitz round (1.5 USDT), then pressed Ctrl-C right after the mint so the
script would not claim.

- **First session: found a bug.** `positions` and `claim all` did not see the finalised, unclaimed
  Blitz winner for 13 minutes. 42's open-positions endpoint had dropped it. `claim <market>` claimed it
  normally. Fix: both commands now also read 42's claimable-positions endpoint
  (`/market-data/closed-positions?claimed=false`), which includes Blitz.
- **Second session, after the fix: passed.**
  - Ctrl-C printed the new "Stopped before claiming" hint with the `claim <market>` command, and exited 130.
  - `positions` showed the winning pick as `CLAIMABLE` within 40 seconds of entry.
  - `claim all` printed one claim. The preview was clean (`ContractInteraction`, USDT in, no risks), and the
    claim succeeded. A second `claim all` found nothing.
- In a non-interactive shell, background jobs start with SIGINT ignored. To test Ctrl-C there, restore
  the default handler (or run in a normal terminal).
- Known gap: `blitz … --dry-run` waits for its round's trading window, so that round has started before the
  printed `--round … --yes` command can run. A fix (a dry run that quotes without waiting) is planned.

Allowance was revoked to 0 afterwards. Typecheck passes; 222 offline tests pass.

## v1.3.1: `blitz --quote` (2026-12-21)

- Invalid flag combinations (`--quote --yes`, `--quote --dry-run`, no mode, `--yes` without `--round`)
  gave usage errors.
- `blitz random 0.5 --quote` returned in 3 s with a round 88 s away. The random pick was printed as an explicit
  tokenId in the exact `--round … --yes` command.
- Running that command about 14 s later entered the quoted round with the quoted pick. The pick lost, so
  there was nothing to claim (claims were covered by the v1.3.0 tests above).
- A dry run with `--round` printed the warning not to reuse its round. It no longer prints a runnable `--yes` line.
- Blitz round IDs restarted from single digits on 2026-12-21 (they were in the 2200s the day before).

Allowance was revoked to 0 afterwards. 229 offline tests pass.

## v1.3.2: Blitz rounds identified by market (2026-12-21)

- `--quote` printed `--round <id> --market <address> --yes`.
- The same command with a wrong `--market` was refused before anything was sent (no mint in
  `baw wallet tx-history`). `--market` without `--round` gave a usage error.
- The printed command, run exactly as printed, entered the quoted round.
- A 1-round `blitz auto --live` started with an existing auto record from the previous day. It selected a round
  within seconds, minted, won, claimed, and reported the received amount correctly. All earlier
  record entries were kept (none were older than 7 days), and the new one was added with its market.
- The earlier record's round IDs did not happen to match the day's IDs, so the reused-ID case itself is
  covered by the offline tests.

Allowance was revoked to 0 afterwards. 245 offline tests pass.
