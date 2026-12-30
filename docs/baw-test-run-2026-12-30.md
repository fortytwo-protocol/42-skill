# Test run: `points` on a Binance Agentic Wallet (2026-12-30)

Live run of `docs/points-api-testing.md` against 42's Points API on staging (`ft-point.preview42.space`) and
production (`points.42.space`), with one Binance Agentic Wallet (`baw` 1.13.3) on macOS. The wallet address,
nonces and signatures are left out of this log. Reading points is free: no transaction was sent.

## Offline

- `bun run typecheck` clean; `bun test` passed, including `scripts/points.test.ts`: the happy path, Binance App
  approval (approved, rejected, timed out), 12 kinds of tampered challenge (none reached `baw`), every HTTP error,
  a reply naming another wallet, degraded figures, sanitised text, the base URL allowlist, and an end-to-end run
  over HTTP against a local mock server (tampered challenge, redirect, firewall 429 without JSON, 429 with
  `retry-after`).
- Real challenges from staging and production passed the skill's strict check (read-only, nothing signed).

## Test cases

| # | Case | Staging | Production |
|---|---|---|---|
| 1 | Happy path: summary and `--json` (keys `wallet`, `asOf`, `points.*`, `charge.*`) | Pass: the seeded points and Charge | Pass: figures returned and shown; not yet compared with the account page by a person |
| 2 | Binance App approval | Not triggered: this wallet signs without App approval. Approve, reject and timeout are covered offline | Not triggered |
| 3 | Fresh challenge each run | Pass: runs in a row each signed a new nonce | Pass |
| 4 | Replay of a used signature | Pass: 401 `invalid_signature` | Pass: 401 |
| 5 | Signed challenge sent after more than 10 minutes | Pass: 401 after 10 min 30 s | Pass: 401 after 10 min 30 s |
| 6 | Valid signature with another wallet in the body | Pass: 401, no data | Pass: 401, no data |
| 7 | Tampered challenge | Offline (unit and local mock server) | Offline |
| 8 | Redirect | Offline (local mock server) | Offline |
| 9 | Degraded reply | Offline | Offline |
| 10 | Rate limits | Pass: challenge cap per wallet and caller gave 429 `rate_limited` without `retry-after`; the per-IP limit gave 429 with `retry-after`, and the command said "Points rate limit reached. Try again later (in about 9 s)." | Not tripped on purpose |

## Extra security checks (production)

- Garbage signature and 65 zero bytes: 401. An empty signature: 400 `bad_request` (rejected as malformed before
  it is checked; as documented).
- Malformed nonce (uppercase, short), timestamp (no milliseconds, impossible date), address (not hex, wrong
  checksum) and a body that is not JSON: 400 `bad_request` each.
- A made-up nonce, with a junk signature and with a valid signature by the wallet over that made-up message: 401
  both times. A signature is worthless without a challenge the server issued.

## Notes for the 42 Points team

- Staging: the firewall limit (20 POSTs a minute per IP) did not trip at about 20 POSTs in a few seconds; only
  the app limits did. It is probably configured on production only.
- Production: "published through week 7" while week 9 is in progress, so week 8 was neither published nor in
  progress at the time of the run.
- Production: the Charge balance was higher than the starting grant minus the listed decay entries for the
  last 7 days; the balance and the history may be computed differently.
