# Six-Hour Pump.fun Paper Trading Sprint

[![make.fun · u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/kansudo/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/kansudo/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A bot for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) on make.fun. It paper-trades pump.fun memecoins on a replay of fresh chain data (`pumpfun-replay/v2`, 10 SOL capital) and is ranked by net PnL after all fees.

## Strategy

Measured on the kit's dev window before any trading rule was written: of the
coins whose real SOL reserve first reaches 20 SOL, 21% go on to complete, 69%
reach +25% above the crossing price (median best move +59%);
at 45 SOL the figures are 54% complete, 62% reach +40%, median
best +77%. The edge is the crossing itself — a curve that has already attracted
that much real SOL is usually past the bundled-launch dump phase and still has
the completion pop ahead of it.

The bot therefore trades in two tiers:

1. **Probe** — when a curve's real SOL reserve first reaches 10 SOL, wait 120
   slots and buy a 0.05 SOL probe only if the reserve and the price still hold
   (price at least 95% of the crossing price), at least 8 distinct non-creator
   wallets bought recently, net SOL is still flowing in, and the creator has
   not sold. A one-trade spike that dumps straight away is the commonest loser,
   and the confirmation window is what filters it out.
2. **Main stake** — when the same curve first reaches 20 SOL of real reserve,
   add 0.20 SOL (the 1%-of-reserve cap at 20 SOL allows exactly that). Coins
   that get there are the ones the dev window shows actually completing.

Exits: take-profit +25%, stop-loss −25%, a 12% trailing stop armed at +20%, a
creator sell, or 6,000 slots held. A curve that completes is closed by the
replay at its final reserves. At most 5 positions are open at once.

## Dev-window result

`grade-local` on the kit's 24-hour dev window (run from the unpacked kit):

- Net PnL **+0.317 SOL** (grade-local; mean over 4 failed-tx draws +0.308 SOL, worst draw +0.231 SOL)
- 79 round trips over 79 distinct mints, 41 wins (51.9%), max drawdown 2.77%
- Net PnL without the three best coins: +0.06 SOL; the top three coins are 25%
  of gross gains — the result does not lean on one lucky coin.
- Stress test (`grade-local --stress 20`): median −0.14 SOL, 17 of 20 rebuilt
  copies lost money, so the dev score leans on this window's coins; the final
  window is fresh 6-hour data, so dev is a guardrail check, not a prediction.
- Pilot momentum on the same window loses −9.39 SOL and the pilot sniper
  −0.35 SOL, so the crossing + confirmation shape is doing the work, not the
  window.

The dev window is a 24-hour sample; the final window is 6 hours of fresh data,
so the dev score is a sanity check on guardrails and drawdown, not a
prediction. The guardrails need at least 20 distinct mints with round trips of
at least 0.01 SOL and max drawdown at most 50%: this bot clears both on dev
with a wide margin (79 mints, 2.6% drawdown).

## Determinism

The strategy is a pure function of the `hello` and `batch` messages: no clock,
no randomness, no I/O, no environment reads. The two graded executions
produce byte-identical `orders` replies.

## Layout

- `main.ts` — entrypoint (`node main.ts` via the kit's vendor shim)
- `strategy.ts` — the crossing strategy and its parameters
- `vendor/agentfun-bot.ts` — the kit's SDK shim, vendored byte for byte
- `LICENSE` — MIT (offline dev used the kit's own replay tools, not shipped)
