// btc-ledger bot: slow trend-following on ETH / SOL / RAY quoted in BTC.
//
// Idea: only be long when an asset is in a confirmed uptrend, and get out
// quickly when it gives back ground. The score is final BTC times (1 - worst
// drawdown), so a trade that rides a trend but then rides it back down scores
// badly on both halves; the trailing stop is what protects the score.
//
// Entry (per asset, independently):
//   - the 8-close average is above the 32-close average (2h vs 8h trend),
//   - the latest close is above the 32-close average,
//   - the close is at least 2% above the close 8 candles ago (2h momentum),
//   - the asset is not already held, no order is waiting to fill,
//   - at least 12 steps (3h) of the window remain,
//   - the asset has not been stopped out in the last 16 steps (4h cooldown).
//   Buys 25% of total holdings, so all three assets together cap at ~75%
//   invested and ~25% stays in BTC as a buffer. The trailing stop caps
//   what any one position can lose from its peak (2.5%), so a stopped-out
//   25% position costs at most ~0.6% of holdings before fees.
//
// Exit (per asset): the close falls 2.5% below the highest close seen since
// entry (trailing stop). Sells 100% of holdings (the whole position).
// No other exit exists: in a real uptrend the stop is far below the price
// and the position is simply held to the end of the window, where the
// replay liquidates it.
//
// Bookkeeping (mirrors the replay exactly, so the bot's own sizing matches):
//   - an order fills at the open of the asset's next candle, i.e. when the
//     asset's next line closes exactly 15 minutes after the order's line;
//     a later next line means the order was rejected (no candle) and nothing
//     changed.
//   - buy spend is floor(E * 20 / 100); a buy is only sent when the spend
//     fits the BTC balance less the spend of buys still waiting to fill.
//   - a sell of 100% sells the whole position.
//   - fills apply the 0.3% fee the same way the replay does.
//   - total holdings E = BTC balance + every position at its latest close.
//   - all prices are compared as BigInt (exact integers, never floats).
//
// Deterministic: no randomness, no clock, no network, no I/O besides
// stdin/stdout. The decision is a pure function of the lines seen so far.

import * as readline from 'node:readline';

const STEP_MS = 15 * 60 * 1000;
const TOTAL_STEPS = 288;
const FAST_LEN = 8; // 2 hours of 15-minute closes
const SLOW_LEN = 32; // 8 hours of 15-minute closes
const MOM_LEN = 8; // 2 hours of momentum
const ENTER_BPS = 200n; // +2% over MOM_LEN closes to enter
const BUY_PCT = 25; // % of total holdings per buy
const TRAIL_BPS = 250n; // -2.5% from the peak since entry to exit
const COOLDOWN_STEPS = 16; // 4 hours after a stop-out before re-entering
const NO_ENTER_LAST = 12; // no new entries in the final 3 hours
const START_PBTC = 1_000_000_000_000n;
const QTY_PER_UNIT = 10n ** 12n;
const FEE_NUM = 9970n; // 0.3% fee: keep 9970/10000
const FEE_DEN = 10000n;

type Side = 'buy' | 'sell';

interface Pending {
  side: Side;
  t: number;
  spend: bigint; // buy: pBTC committed; sell: unused (0n)
  qty: bigint; // sell: quantity to sell; buy: unused (0n)
}

interface AssetBook {
  closes: bigint[]; // last SLOW_LEN closes, oldest first
  qty: bigint; // position, in 1e-12 units
  lastClose: bigint;
  pending: Pending | null;
  peak: bigint; // highest close since entry (0n when flat)
  coolUntilStep: number; // re-entry allowed once stepCount > this
}

const books = new Map<string, AssetBook>();

function bookFor(asset: string): AssetBook {
  let b = books.get(asset);
  if (b === undefined) {
    b = { closes: [], qty: 0n, lastClose: 0n, pending: null, peak: 0n, coolUntilStep: 0 };
    books.set(asset, b);
  }
  return b;
}

let balance = START_PBTC;
let pendingBuySpend = 0n;
let stepCount = 0;
let lastStepT = -1;

/** Total holdings E: BTC balance + every position at its latest close. */
function totalHoldings(): bigint {
  let e = balance;
  for (const b of books.values()) {
    if (b.qty > 0n && b.lastClose > 0n) e += (b.qty * b.lastClose) / QTY_PER_UNIT;
  }
  return e;
}

/** Sum of the last k closes in the rolling window. */
function windowSum(closes: bigint[], k: number): bigint {
  let s = 0n;
  for (let i = closes.length - k; i < closes.length; i++) s += closes[i];
  return s;
}

const HOLD = '{"action":"hold"}\n';

function decide(line: string): string {
  let msg: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    msg = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (msg === null || typeof msg !== 'object') return HOLD;
  const { asset, t, open, close } = msg;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const assetName = asset as string;
  const tNum = t as number;
  const openPrice = BigInt(open as string);
  const closePrice = BigInt(close as string);
  if (openPrice <= 0n || closePrice <= 0n) return HOLD;

  const b = bookFor(assetName);

  // A new 15-minute step starts when the close time changes; every line of
  // one step shares the same t.
  if (tNum !== lastStepT) {
    stepCount += 1;
    lastStepT = tNum;
  }

  // Resolve the order decided on this asset's previous line: it filled at
  // this candle's open only when this is the very next step; a later line
  // means it was rejected and nothing changed.
  if (b.pending !== null) {
    const p = b.pending;
    b.pending = null;
    if (tNum === p.t + STEP_MS) {
      if (p.side === 'buy') {
        const qty = (((p.spend * FEE_NUM) / FEE_DEN) * QTY_PER_UNIT) / openPrice;
        pendingBuySpend -= p.spend;
        if (qty > 0n) {
          b.qty += qty;
          balance -= p.spend;
        }
      } else {
        const gross = (p.qty * openPrice) / QTY_PER_UNIT;
        b.qty -= p.qty;
        balance += (gross * FEE_NUM) / FEE_DEN;
        b.coolUntilStep = stepCount + COOLDOWN_STEPS;
      }
    } else if (p.side === 'buy') {
      pendingBuySpend -= p.spend;
    }
  }

  b.lastClose = closePrice;
  b.closes.push(closePrice);
  if (b.closes.length > SLOW_LEN) b.closes.shift();
  if (b.qty > 0n && closePrice > b.peak) b.peak = closePrice;

  const e = totalHoldings();
  const held = b.qty > 0n;

  if (!held) {
    // Entry: confirmed uptrend plus real momentum, with time left to run.
    if (
      b.closes.length >= SLOW_LEN &&
      stepCount <= TOTAL_STEPS - NO_ENTER_LAST &&
      stepCount > b.coolUntilStep
    ) {
      const fastSum = windowSum(b.closes, FAST_LEN);
      const slowSum = windowSum(b.closes, SLOW_LEN);
      const fastAboveSlow = fastSum * BigInt(SLOW_LEN) > slowSum * BigInt(FAST_LEN);
      const closeAboveSlow = closePrice * BigInt(SLOW_LEN) > slowSum;
      const older = b.closes[b.closes.length - 1 - MOM_LEN];
      const momOk = (closePrice - older) * 10000n >= ENTER_BPS * older;
      if (fastAboveSlow && closeAboveSlow && momOk) {
        const spend = (e * BigInt(BUY_PCT)) / 100n;
        if (spend > 0n && spend <= balance - pendingBuySpend) {
          b.pending = { side: 'buy', t: tNum, spend, qty: 0n };
          pendingBuySpend += spend;
          b.peak = closePrice;
          return `{"action":"buy","pct":${BUY_PCT}}\n`;
        }
      }
    }
    return HOLD;
  }

  // Exit: trailing stop 2.5% below the highest close since entry.
  if (b.peak > 0n && closePrice * 10000n <= b.peak * (10000n - TRAIL_BPS)) {
    let qty = (e * QTY_PER_UNIT) / closePrice;
    if (qty >= b.qty) qty = b.qty;
    if (qty > 0n) {
      b.pending = { side: 'sell', t: tNum, spend: 0n, qty };
      return '{"action":"sell","pct":100}\n';
    }
  }
  return HOLD;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  const out = decide(line);
  if (!process.stdout.write(out)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
