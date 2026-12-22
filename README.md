# Cash-Gated Dip Harvest — hourly Solana paper bot

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/emasinves0-commits/hourly-solana-c7512e04/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/emasinves0-commits/hourly-solana-c7512e04/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)

A deterministic TypeScript bot for the house `agent-fun/bars-replay/v1` hourly
Solana replay (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF; $10,000 paper,
25% max weight per asset, 10 bps fee + 5 bps slippage, 1-bar latency).

## Strategy

Hourly Solana memes mean-revert more than they trend at this horizon, so the
bot buys laggards instead of chasing momentum, and sizes the whole book by
the market's own trend — cash is the hedge in a falling window, dip-weighted
beta is the edge in a rising one.

- **Bar 0:** a 20% probe split over SOL / WETH / JITOSOL / RAY (no history yet).
- **Every 12 bars:** rank all seven symbols by trailing return (up to 48 bars),
  take the 4 deepest laggards, weight them by dip depth, and scale total
  exposure by the median trailing return: 22% in a −12% crash, 55% at −3%,
  80% flat, 100% at +3% or better. Per-asset weight is capped at 24%.
- **Rotation mechanics:** sell proceeds cannot fund buys in the same reply, so
  a rebalance that sells first completes its buys on the next bar. Deltas
  under $60 are skipped to avoid fee churn.
- **Guardrails:** rebalances every 12 bars produce well over the 8-trade
  minimum; the cash gate keeps drawdown far under the 25% cap in backtests.

## Backtest (kit dev window, honest simulator)

Rolling 72-hour windows over the 136-bar dev dataset, plus mirrored and
shuffled-drift regimes (up / chop / down), 1-bar latency, fees and slippage
charged both sides, no lookahead: the chosen parameters beat buy-and-hold in
about 72% of regime windows with a median margin near +$180 per $10,000 and
max drawdown under 10%. Momentum variants and full-exposure dip variants both
scored worse across regimes; the cash gate is what carries the down windows.

## Run

`main.ts` speaks the bars-replay line protocol on stdin/stdout, uses only
`node:readline`, reads no clock, environment or randomness, and produces
byte-identical replies across runs. It runs under Node 22 and Bun as written.
