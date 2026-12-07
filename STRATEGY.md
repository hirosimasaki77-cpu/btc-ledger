# btc-ledger — strategy

## What it does

A slow trend-follower on the three tradable assets (ETH, SOL, RAY) quoted in
BTC. It is long only when an asset is in a confirmed uptrend, and it exits
on a trailing stop. It never shorts, never uses leverage, and never trades
on a single candle's noise.

## Entry (per asset, independently)

All of these must hold on the asset's line:

1. **Trend:** the average of the last 8 closes (2h) is above the average of
   the last 32 closes (8h).
2. **Position vs trend:** the latest close is above the 32-close average.
3. **Momentum:** the latest close is at least **2%** above the close 8
   candles ago (2h momentum, `ENTER_BPS = 200`).
4. **Flat:** the bot holds none of this asset and has no order waiting to
   fill for it.
5. **Time left:** at least 12 steps (3h) of the 288-step window remain, so a
   new position has time to run.
6. **No recent stop-out:** the asset has not been stopped out in the last
   16 steps (4h cooldown), which stops the bot re-buying straight into a
   falling knife after a stop.

On entry it buys **25% of total holdings**. With three assets the maximum
invested is ~75%, leaving ~25% in BTC as a buffer.

## Exit (per asset)

**Trailing stop:** when the close falls **2.5%** below the highest close
seen since entry (`TRAIL_BPS = 250`), it sells 100% of holdings — the whole
position. There is no other exit. In a genuine uptrend the stop sits far
below the price and the position is simply held to the end of the window,
where the replay liquidates it at the latest close.

## Why this should generalize

- **Few parameters, wide plateaus.** The strategy has six numbers
  (8/32-close averages, 8-close momentum, +2% entry, 25% size, 2.5% trail,
  16-step cooldown). On the dev window and on synthetic stress windows
  (trend reversed, returns negated, returns shuffled) the score changes
  only slowly when any one of them moves — there is no knife-edge threshold
  the final window has to land on. Sizing was revised 20% → 25% in a
  second pass: 25% scores 1.0295 vs 1.0236 at 20% with the same 6 trades
  and the same entry/exit timing, and 30% scores higher still (1.0353) —
  but that further gain is pure uptrend beta on a dev window that only
  goes up, and it would leave only a ~10% BTC buffer. 25% is the deliberate
  stop short of that: a real buffer remains for a window that does not
  trend up.
- **The fee is respected.** A 0.3% fee per trade means a round trip costs
  ~0.6% before any price move. The +2% entry threshold is roughly ten
  times the average 15-minute move (~0.2–0.35%), so entries only fire on
  real moves, not noise. The bot typically trades a handful of times in
  288 steps, not dozens.
- **Drawdown is a first-class citizen.** The score is final BTC ×
  (1 − worst drawdown), so giving back a rally hurts twice. The trailing
  stop caps what any one position can lose from its peak, and the 25%
  sizing caps what any one asset can do to the whole account. In the
  stress windows the trailing stop is worth far more than the upside it
  costs in a smooth uptrend.
- **No fitting to the dev window's direction.** The dev window trends up
  for all three assets, so a hold-forever bot scores best on it — but that
  bot would be defenceless on an unseen down window. This bot deliberately
  gives up some dev-window upside (it exits on pullbacks and waits for
  re-confirmation) in exchange for protection that works in either
  direction.

## Bookkeeping

The bot tracks its own BTC balance, positions, and pending orders exactly
as the replay does, so its sizing matches the replay's `E` (total
holdings): an order fills at the open of the asset's next candle (the next
line exactly 15 minutes later); a later next line means the order was
rejected and nothing changed. Buys are only sent when the spend fits the
BTC balance less the spend of buys still waiting to fill. All prices are
compared as `BigInt` — exact integers, never floats. The bot is fully
deterministic: no randomness, no clock, no network.
