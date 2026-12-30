# Testing the `points` command against the live 42 Points API

Status on 30 Dec 2026: the API is **live in production** (`https://points.42.space`) and on staging
(`https://ft-point.preview42.space`). The client is the skill's `points` command. Release it only after the
tests below pass.

The full API contract is `docs/AGENT_POINTS_API.md` in the points app repo. This file covers only what the
skill needs to test.

## How the command works

1. `POST /api/agent/points/challenge` with `{ "wallet": "<BAW address>" }`. The reply holds EIP-712
   `ReadPoints` typed data (domain `{ name: "42 Points", version: "1", chainId: 56 }`), the server's
   `signRequest` and `expiresAt` (10 minutes).
2. The skill checks every field (see "Pinned values") and builds its own sign request from the checked values
   (it never uses the server's `signRequest`). It refuses a challenge the server says lasts under a minute, or a clock off by more than
   15 minutes, and times the challenge from when it arrived (the server's `expiresAt` − `issued`), so it stops
   waiting for approval in time. Then it signs with
   `baw sign-message preview --binanceChainId 56 --signType EIP712 --message <its request>`, then
   `baw sign-message execute --requestId <id>`. If `execute` returns an `orderId`, the user approves in the
   Binance App and the skill polls `baw sign-message result --order-id <id>` (up to 5 minutes).
3. `POST /api/agent/points` with `wallet`, `nonce`, `issued`, `signature` and, when baw gives it,
   `signatureRecovery`. The server recovers the signer and answers only if it is the wallet asked about.
   The reply holds only that wallet's points and Charge.

## Pinned values (must match the server exactly)

- Action text:
  `42 Points: show this wallet's points and Charge balance to the agent that asked. Read-only: nothing is moved or spent. Free, no gas.`
  The server side is `BAW_READ_POINTS_ACTION` in the 42 Points app (`lib/account/baw.ts`); the skill side is
  `READ_POINTS_ACTION` in `scripts/lib/points.ts`. If either side changes, both must change together.
- Fields, in order: `action` (string), `wallet` (address), `nonce` (string, 32 lowercase hex), `issued` (string, ISO UTC with milliseconds).
- Nothing else may be signed. The skill must refuse any other type, domain, chain or wording.

## Where to test

| Target | How | Wallet with data |
| --- | --- | --- |
| Staging (do this first) | `FT_POINTS_API_BASE=https://ft-point.preview42.space bun scripts/baw-42.ts points` | a staging wallet seeded with points and Charge (ask the 42 Points team) |
| Production | `bun scripts/baw-42.ts points` (default base) | your own BAW |

Staging and production have separate databases, so the numbers differ between them. To check production figures,
compare with the account page on `https://points.42.space`.

## Test cases

Run with a connected BAW (`baw wallet status --json` shows the address).

1. **Happy path.** `points` prints a summary. `points --json` prints the raw reply: `wallet`, `asOf`,
   `points.{total, conversion, weekly, empowered, available, publishedThroughWeek, weeks[], currentWeek}`,
   `charge.{balance, recent[]}`. The totals match the account page on the site.
2. **Binance App approval.** If baw asks for approval in the app, approve it. The command finishes. If you reject
   it, the command stops with "Signature was not approved" and reads nothing.
3. **Fresh challenge each run.** Two runs in a row both succeed. Each run uses a new nonce.
4. **Replay is refused.** Send the same `{wallet, nonce, issued, signature}` body to `/api/agent/points` a
   second time. Expect 401 `{"error":"invalid_signature"}`. The command never resends, so test this with a
   small script that signs once and posts twice.
5. **Expiry.** Sign a challenge, wait more than 10 minutes, then send. Expect 401. The skill says "Run the command
   again". It also stops waiting for App approval 30 s before the challenge would expire.
6. **Wrong wallet.** Send a valid signature with a different `wallet` in the body. Expect 401. No data comes back.
7. **Tampered challenge.** Point `FT_POINTS_API_BASE` at a local mock (`http://localhost:<port>`) that changes
   the action text, domain or wallet. The skill must refuse before calling baw. `scripts/points.test.ts` covers
   this without a wallet, including over HTTP against a local mock server.
8. **Redirects refused.** A base URL that redirects must fail. The skill uses `redirect: "error"` and only accepts
   `https://points.42.space`, `https://*.preview42.space` (default port) or `http://localhost` / `http://127.0.0.1` as the base (tested offline).
9. **Degraded reply.** If the reply has `degraded: ["empower"]` or `["charge"]`, the summary prints a
   `Degraded: …` line. The figures it names are fallbacks: with `empower`, `empowered` shows 0 and `available`
   equals `total`; with `charge`, the balance shows 0 and the history is empty. The agent should tell the user
   those figures are unavailable rather than report them as real.
10. **Rate limits.** See below. The skill reports 429 as "Points rate limit reached. Try again later (…)", with the
    `retry-after` wait when the server gives one.

## Limits

| Limit | Scope | 429 reply |
| --- | --- | --- |
| Vercel firewall: 20 POSTs per minute | per IP, across `/api/agent/points*` and the BAW sign-in and Empower endpoints | No JSON body. Header `x-vercel-mitigated: deny`. Clears within a minute |
| In-app: 30 calls per minute | per IP, per server instance | `{"error":"rate_limited"}` with `retry-after` (seconds) |
| Challenges: 20 per 10 minutes | per wallet **and** caller IP, used ones included | `{"error":"rate_limited"}`, no `retry-after`. Wait up to 10 minutes |

One `points` run makes 2 POSTs, so a single IP can do about 10 runs a minute. The challenge cap is per caller,
so someone else requesting challenges for your wallet cannot lock you out.

The firewall's 429 has no JSON body. Check the status code before parsing the body (the skill already does this).

## Errors

| Status | Body | Meaning |
| --- | --- | --- |
| 400 | `{"error":"bad_request"}` | Malformed body, bad address or checksum, bad nonce or timestamp format, or an empty/missing signature (rejected as malformed before it is checked) |
| 401 | `{"error":"invalid_signature"}` | A syntactically valid but wrong signature, or an unknown, mismatched, expired or already used challenge |
| 429 | see Limits | Rate limited |
| 500 | `{"error":"server_error"}` | Server failure. Retry with a new challenge |

## Charge entry kinds

Charge is **蓄力值** in Chinese.

`charge.recent[].kind` is one of: `trade` (earned from trading), `x` (earned from X activity; not live yet),
`grant` (one-off starting grant), `decay` (daily decay, negative), `empower` (spent on an Empower, negative)
and `adjust` (manual correction by 42).

## Done means

- Cases 1–6 and 10 pass on staging, then 1–3 pass on production with a real BAW. Record the run in
  `docs/baw-test-run-<date>.md` (no wallet addresses or signatures).
- `bun test` passes.
- Then release the command (version 1.3.0).
