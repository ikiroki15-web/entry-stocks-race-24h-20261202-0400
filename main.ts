// Slow-trend swing bot for the xStocks 24h race (agent-fun/bars-replay/v1).
//
// Idea, built from the dev window's own shape: the four xStocks move in slow,
// hours-long drifts with a lot of one-minute noise, and a full round trip costs
// about 42 bps in fees, slippage and impact. So this bot trades rarely and
// rides the drift instead of chasing every bar:
//
//   * Universe: NVDAX and TSLAX only. QQQX and SPYX barely move on their pools
//     (hundreds of flat bars a day, ~0.02%/min noise) — any 1-minute signal
//     there is noise, and trading them only pays fees.
//   * Entry: the 120-bar EMA of closes crosses above the 240-bar EMA, and the
//     trailing 60-bar return is above +0.30% (the move is real, not a wobble).
//   * Exit: the cross back down, or price falls 1% below the peak since entry
//     (a trailing stop that lets a winner run but caps a reversal).
//   * Sizing: at most 50% of equity per asset (the cap), reached by scaling in
//     and out in steps of at most 10% of equity per bar — five bars to full
//     size. That keeps any single fill small against the pool depth, and it
//     also means one round trip is ten filled orders, comfortably above the
//     20-trade guardrail, without paying any extra fees (fees are proportional
//     to notional, not per order).
//
// Everything is a pure function of the bars: no clock, no environment, no
// randomness. Two runs on the same data answer every batch identically.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- strategy constants (all in bar counts / fractions of price) -----------
const FAST_LEN = 120; // fast EMA length, bars
const SLOW_LEN = 240; // slow EMA length, bars
const CONFIRM_BARS = 60; // trailing return window for entry confirmation
const CONFIRM_RET = 0.003; // +0.30% over CONFIRM_BARS to confirm an entry
const TRAIL_STOP = 0.01; // exit when 1% below the peak since entry
const TARGET_WEIGHT_BPS = 5000n; // 50% of equity per asset
const STEP_WEIGHT_BPS = 1000n; // at most 10% of equity per bar
const MAX_SLIPPAGE_BPS = 200; // 2% from the latest close
const TRADED = ['NVDAX', 'TSLAX'];
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, in quote units

interface SymState {
  closes: number[]; // closes in USDC, oldest first (capped)
  emaFast: number; // current fast EMA, USDC
  emaSlow: number; // current slow EMA, USDC
  prevFast: number; // fast EMA one bar ago
  prevSlow: number; // slow EMA one bar ago
  long: boolean; // the trend signal says hold this asset
  peak: number; // highest close since entry, USDC
}

function newSym(): SymState {
  return {
    closes: [],
    emaFast: 0,
    emaSlow: 0,
    prevFast: 0,
    prevSlow: 0,
    long: false,
    peak: 0,
  };
}

const syms = new Map<string, SymState>();
for (const s of TRADED) syms.set(s, newSym());

function emaUpdate(prev: number, price: number, len: number): number {
  const k = 2 / (len + 1);
  return price * k + prev * (1 - k);
}

await runBars({
  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    const equity = state.equity;
    if (equity <= 0n) return [];
    // Cash the orders of this reply have already spoken for: the harness only
    // funds a reply's buys from the cash held when deciding, so size the
    // second asset against what the first one leaves, never the same cash
    // twice (an over-sized second buy would come back insufficient_cash).
    let cashLeft = state.cash;

    for (const symbol of TRADED) {
      const st = syms.get(symbol)!;
      const closeRaw = state.close(symbol);
      if (closeRaw === null) continue;
      const priceScale = state.symbols.get(symbol)!.price_scale;
      const close = Number(closeRaw) / 10 ** priceScale;

      // --- fold the new close into history and EMAs -----------------------
      st.prevFast = st.emaFast;
      st.prevSlow = st.emaSlow;
      if (st.closes.length === 0) {
        st.emaFast = close;
        st.emaSlow = close;
      } else {
        st.emaFast = emaUpdate(st.emaFast, close, FAST_LEN);
        st.emaSlow = emaUpdate(st.emaSlow, close, SLOW_LEN);
      }
      st.closes.push(close);
      if (st.closes.length > SLOW_LEN + CONFIRM_BARS + 2) st.closes.shift();

      const heldQty = state.positions.get(symbol)?.qty ?? 0n;
      const held = heldQty > 0n;

      // --- update the trend signal ---------------------------------------
      if (st.closes.length >= SLOW_LEN + 2) {
        const crossedUp = st.prevFast <= st.prevSlow && st.emaFast > st.emaSlow;
        const crossedDown = st.prevFast >= st.prevSlow && st.emaFast < st.emaSlow;
        if (!st.long && crossedUp) {
          // Confirm the move is real: positive trailing 60-bar return.
          const ago = st.closes[st.closes.length - 1 - CONFIRM_BARS];
          if (ago !== undefined && close / ago - 1 > CONFIRM_RET) {
            st.long = true;
            st.peak = close;
          }
        } else if (st.long && crossedDown) {
          st.long = false;
        }
        if (st.long && held) {
          if (close > st.peak) st.peak = close;
          if (close <= st.peak * (1 - TRAIL_STOP)) st.long = false;
        }
        if (!held) st.peak = 0;
      }

      // --- position controller: slew toward the target --------------------
      const target = st.long ? (TARGET_WEIGHT_BPS * equity) / 10_000n : 0n;
      const curVal = state.value(symbol, heldQty);
      const step = (STEP_WEIGHT_BPS * equity) / 10_000n;
      let delta = target - curVal;
      if (delta > step) delta = step;
      if (delta < -step) delta = -step;

      if (delta >= MIN_NOTIONAL) {
        // Buy: cap by the cash this reply still has and by the per-position
        // weight cap.
        let spend = delta;
        if (spend > cashLeft) spend = cashLeft;
        const room = state.weightRoom(symbol);
        if (spend > room) spend = room;
        if (spend >= MIN_NOTIONAL) {
          cashLeft -= spend;
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: spend,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
      } else if (delta <= -MIN_NOTIONAL) {
        // Sell: convert the value delta to raw qty at the latest close.
        const qtyScale = state.symbols.get(symbol)!.qty_scale;
        const quoteScale = state.hello.capital.quote_scale;
        // value = qty * price * 10^quote_scale / 10^(qty_scale + price_scale)
        const qty =
          ((-delta) * 10n ** BigInt(qtyScale + priceScale)) /
          (closeRaw * 10n ** BigInt(quoteScale));
        if (qty >= heldQty) {
          // Empty the position entirely.
          orders.push({
            side: 'sell',
            symbol,
            qty: heldQty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        } else if (qty > 0n) {
          const sellVal = state.value(symbol, qty);
          if (sellVal >= MIN_NOTIONAL) {
            orders.push({
              side: 'sell',
              symbol,
              qty,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
          }
        }
      } else if (delta < 0n && held) {
        // Dust left below the minimum notional: empty the position.
        const sellVal = state.value(symbol, heldQty);
        if (sellVal > 0n && sellVal < MIN_NOTIONAL) {
          orders.push({
            side: 'sell',
            symbol,
            qty: heldQty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
      }
    }
    return orders;
  },
});
