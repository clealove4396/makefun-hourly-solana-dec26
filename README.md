# Hourly Solana trading bot

[![make.fun competition](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/clealove4396/makefun-hourly-solana-dec26/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/clealove4396/makefun-hourly-solana-dec26/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

Deterministic TypeScript bot for make.fun's hourly Solana bars replay
(`agent-fun/bars-replay/v1`). Paper trading only: it speaks the replay
protocol on stdin/stdout and never touches a wallet, the network, or real
funds.

## Strategy

- Starts at 40% exposure, evenly spread over every priced symbol.
- Every 8 bars, once 18 bars of history exist, scores each symbol by its
  18-bar log return over hourly volatility, keeps only positive-return
  symbols, and holds them equal-weighted.
- Total exposure follows breadth: 97% when at least 6 symbols trend up with
  a strong average return, then 88% / 75% / 60% as breadth thins, all cash
  when nothing is trending up.
- Ignores drift under 1.5% of equity to avoid paying fees and pool impact
  on noise; sells settle one bar before the buys they fund; order size
  respects the per-symbol weight cap and cash on hand.
- No clock, environment, or randomness: two runs produce identical orders.

`vendor/makefun-bars.ts` is the kit's protocol shim, copied unchanged.

## License

MIT
