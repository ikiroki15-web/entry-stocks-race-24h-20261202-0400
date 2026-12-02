[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/ikiroki15-web/entry-stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/ikiroki15-web/entry-stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)

# Slow-Trend xStocks Bot

A trading bot for the make.fun bounty **Race a tokenized stock trading bot live for 24 hours** ([stocks-race-24h-20261202-0400](https://make.fun/c/stocks-race-24h-20261202-0400)). It trades the tokenized stocks NVDAX and TSLAX against USDC on 1-minute on-chain prices, with $1,000 of paper money — nothing is traded for real.

## Strategy

The four xStocks drift slowly over hours with a lot of one-minute noise, and a full round trip costs about 42 bps in fees, slippage and impact — so this bot trades rarely and rides the drift:

- **Universe:** NVDAX and TSLAX only. QQQX and SPYX barely move on their pools (hundreds of flat bars a day), so any 1-minute signal there is noise that only pays fees.
- **Entry:** the 120-bar EMA of closes crosses above the 240-bar EMA, confirmed by a trailing 60-bar return above +0.30%.
- **Exit:** the cross back down, or price falling 1% below the peak since entry (trailing stop).
- **Sizing:** at most 50% of equity per asset, scaled in and out in steps of at most 10% of equity per bar (five bars to full size), keeping each fill small against pool depth. One round trip is ten filled orders, above the 20-trade guardrail, at no extra cost — fees are proportional to notional, not per order.

Fully deterministic: every decision is a pure function of the bars. No clock, no environment, no randomness.

## Files

- `main.ts` — the bot (Node 22, `agent-fun/bars-replay/v1`)
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte-for-byte
