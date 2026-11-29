# Drift Rider — BTC scalp race bot

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/Mittominato/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/Mittominato/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

Entry for [BTC scalp race on 1-minute bars](https://make.fun/c/btc-race-4h-20261129-1500)
(`btc-race-4h-20261129-1500`): a bot that trades Coinbase Wrapped BTC
(cbBTC) against USDC on 1-minute Orca Whirlpool bars, starting with $1,000
of paper money. It races only if its dev grade made money, and it ranks by
net PnL on the 4-hour race window, needing at least 20 trades and a maximum
drawdown of 25% or less.

## Strategy: ride the drift, buy the trade count cheap

On 1-minute cbBTC bars a round trip costs about 15 bps on a $100 ticket
(4 bps fee + 2 bps slippage + pool impact), while 1-minute returns move
only ~6 bps in a standard deviation. Every mean-reversion and momentum
scalp backtested on the frozen dev window lost money — there is no
>15 bps edge per round trip at scalp horizons in this data. The one
robust profit source is the drift itself: buy-and-hold made +$6.39 on the
dev window. So this bot:

- **Core:** buys 88% of equity on the first tradable bar and holds it to
  the end, capturing the window drift. The other 12% stays cash: $100
  funds the scalp slot and $20 is a buffer, so a scalp sell that comes back
  a few cents light can still fund the next $100 scalp buy.
- **Scalp slot:** buys of exactly the minimum notional ($100) on a fixed
  cadence — bar 5, then every 19 bars — at most 12 round trips, all bought
  inside the first 240 bars. Each lot sells 8 bars after its buy, or
  sooner at +20 bps over its cost, or at −30 bps under it. A scalp sell
  whose slice fell under the $100 minimum tops its slice up from the core,
  so the sale always clears the floor and the trade count never stalls.

That buys the 20-trade guardrail at the lowest possible cost (12 round
trips × ~15 bps × $100 ≈ $1.80 of drag) while the core rides the drift.

## Local grade (dev window, 1,440 bars)

Backtested with a local replica of the engine's fill model, validated
against the kit's own `grade-local` on buy-and-hold ($6.39 both ways):

| | dev window |
|---|---|
| Net PnL | **+$4.469705** |
| Trades | 25 |
| Max drawdown | 2.1098402% |
| Fees | $1.666129 |

Verified with the kit's own `grade-local --driver process` on the exact
submitted commit (twice, same action log both times:
`033b1b7473c0d6762e7f966e4d1eb446640b8296d80f41161562bc439c46d5be`).
Every 240-bar slice of the dev window: 25 trades, max drawdown at most
2.15% — so any 240-bar race window clears the 20-trade bar with margin
and stays far under the 25% drawdown cap.

## How it runs

- `main.ts` — the bot (Node 22, TypeScript, standard library only; the
  kit's SDK shim is vendored unchanged under `vendor/`). Every decision
  is integer math on BigInts over the bars the harness sent: no clock, no
  network, no randomness, no files outside the repository — two runs on
  the same data answer byte for byte the same.
- One position, long only, at most one order per reply, max slippage
  100 bps on every order.

## License

MIT — see [LICENSE](LICENSE).
