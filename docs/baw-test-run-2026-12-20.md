# Test run: v1.0.0 and multi-outcome Blitz on a Binance Agentic Wallet (2026-12-19 to 2026-12-20)

> Version numbers in this report refer to development builds made before the public 1.0.0 release.

Two live test sessions on BSC with a Binance Agentic Wallet (`baw` 1.12.0), run from a second machine
following the test steps. The first covered v1.0.0; the second covered several outcomes per Blitz round
(released in v1.1.0). Stakes were 0.5–1 USDT. The wallet address and tx hashes are left out of this log.

## Setup and sign-in

- `bun test` passed on the tested commits.
- Sign-in took several attempts:
  - The sign-in page (`urlForWeb`) showed **403 Forbidden**, and `baw` hit `50001001` (connection reset),
    `50001002` (connect timeout) and `NETWORK_ERROR`. Plain HTTPS to Binance worked from the same machine,
    and several tunnel interfaces were up, so a VPN or security tool was the likely cause. It worked after
    the network changed.
  - A QR code expired while `baw` retried. Every new attempt needs a fresh `auth signin`.
  - The `pairingCode` field printed by `auth signin --json` is **not** the code to type. Type the one
    the App shows.
  - Running sign-in in the background with output piped through `head` hid its progress. Run it in a
    normal terminal.
- **Developer Mode was off** (`devMode.enabled: false`). The first preview failed with
  `351801 Developer mode is not enabled`. It worked once Developer Mode was turned on in the App.

The tutorial's Step 4, Step 5 and Troubleshooting now cover all of this.

## Regular market (v1.0.0)

Approve 1 USDT, buy 1 USDT of one outcome, approve the outcome token, sell it all. All four previews
were clean and all four transactions succeeded. The round trip cost about 0.03 USDT in fees and curve
spread, plus about 0.0001 BNB gas. The quote showed both fees, and the integrator fee was 40 bps.

**Preview amount units:** `balanceChanges[].change`, `allowanceChanges[].preAmount/postAmount` and
`parsedTx.amount` are **raw 18-decimal integers sent as JSON numbers**, for example
`"change": -999825006071149400`. JSON numbers above 2^53 lose a little precision (note the trailing `00`).
`cleanPreview` already reads amounts every plausible way, and it accepted every real preview.

Binance labels both buy and sell as `"transactionType": "sale"`. The ERC-6909 outcome-token approve
preview has empty `balanceChanges`, `allowanceChanges` and `tokenInfos`.

## Blitz, one outcome (v1.0.0)

- A dry run was clean and sent nothing.
- A live round with one outcome waited about 97 s for its window, minted, then lost. Nothing to claim.
- To exercise a win, three `blitz` processes were run in parallel on BTC, ETH and SOL in one round.
  - Some executes were rejected with `351716 … already in progress`, because the wallet sends one
    transaction at a time. The script retried, and all three mints landed.
  - The winning pick claimed 2.8626 USDT for a 1 USDT stake. "Could not verify the expected payout" did
    not appear, and the claim paid at least the expected payout. That payout may have come from the
    simulated `claim()` return or from the `simPayout` fallback; this run doesn't tell which.

## `blitz auto` (v1.0.0)

- The dry run was clean. It simulated losses and stopped on the losing streak.
- A live run of 2 rounds minted both and lost both, then stopped on `max rounds`. The summary was correct.
- A live run stopped with SIGINT after the first `sent`: the next round was `skipped` with reason
  `signal`, followed by `stop` and `summary`. The process exited cleanly and entered nothing after the
  signal.

## Several outcomes per round (v1.1.0 branch)

- **Dry runs:** `blitz 1:1,4 0.5` (two outcomes, different stakes) and
  `blitz auto --pick all --stake 0.5` previewed clean. Binance's preview accepts the combined
  `Router.multicall`. `blitz 1,1 0.5` was refused as a duplicate.
- **Live single round, `blitz 1,2 0.5`:** **one** transaction minted both outcomes. The third outcome won,
  so nothing was claimed and the round net was −1 USDT.
- **Live `blitz auto --pick all --stake 0.5`, 2 rounds:**
  - Each round was one 3-leg mint costing 1.5 USDT.
  - Each round had a winner. The expected payouts were 1.4933 and 1.4108, so each round counted as a
    loss (payout below cost).
  - Both claims went through on-chain, about 2.904 USDT in total. That makes the real net about
    −0.10 USDT.
- **Bug found:** the `claim` events said `received: "0"` and the summary said `totalClaimed: "0"`.
  - Cause: the claim parser skipped JSON-number credits above 2^53, and every real payout is that large.
    The bug had been in place since v1.0.0.
  - It under-credited only, so it never loosened the budget.
  - Fixed in v1.1.0: such credits are now counted rounded down by more than JSON's maximum rounding
    error. A test uses this run's real payout.

## Several outcomes in one regular-market trade (v1.2.0 branch)

On the crypto-race market, 0.5 USDT each on two outcomes:

- `buy <market> random 0.5` and `buy <market> 8,8 0.5` were refused.
- **Buy:** one exact 1 USDT approval, then **one** Router multicall buying both outcomes (662,845 gas).
  The preview was clean (−0.9998 USDT, no risks), and Binance labelled it `ContractInteraction`.
- **Sell:** one exact ERC-6909 approval per outcome, then **one** multicall selling both (495,919 gas).
  The preview was clean (+0.9712 USDT, no risks), also labelled `ContractInteraction`.
- **Cost:** the round trip cost 0.0286 USDT, the same as a single-outcome round trip, plus about
  0.00008 BNB gas.
- An execute run long after its preview failed with `351806 Preview has expired`. Nothing was sent;
  previewing again fixed it.

## Not yet exercised live

- Ctrl-C while the round in flight is a winner.
- A claim of a round carried over after a restart.
