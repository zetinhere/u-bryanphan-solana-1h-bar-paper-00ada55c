// Solana 1H Bar Paper Sprint entry: "Basket, then rotate to strength".
//
// Idea, in three parts:
//   1. Blind start, hedged: on the first tradable bar there is no history to rank
//      anything with, so deploy 85% of capital as an equal basket over every priced
//      symbol (close to the buy-and-hold baseline) and keep 15% cash in reserve.
//   2. Protect the blind basket: a 4.5% trailing stop per position for the first
//      28 bars cuts a symbol that is clearly breaking down before the first
//      rotation can see it. After that the stop widens to 8% (catastrophe only);
//      the rotation, not the stop, does the day-to-day risk work, because tight
//      stops in a choppy uptrend just sell every dip.
//   3. Rotate to strength every 8 bars once 24 bars of history exist: rank symbols
//      by volatility-normalised 24h log return, hold the top 4 (4 x the 25% weight
//      cap = full deployment when conditions are good), and scale total exposure
//      with the median score across the universe (0.55 + 0.45*tanh(median),
//      clamped to [0.25, 1]): in a broad downtrend the median score is negative
//      and exposure eases toward 25%; in a broad uptrend it rises to 100%. Wide
//      no-trade bands (buy only below ~67% of target, trim only above ~220% of
//      target) and rank hysteresis (a held symbol ranked 5th-6th stays) keep
//      turnover, and therefore the 10bps fee + slippage drag, low.
//
// Deterministic: no clock, no environment, no randomness. Sells are sent first and
// the buys they fund go out on the next bar, since a sell's proceeds never fund a
// buy in the same reply.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const INIT_FRACTION = 0.85;
const LOOKBACK = 24;
const REBALANCE_EVERY = 8;
const TOP_K = 4;
const STOP_EARLY = 0.045;
const STOP_EARLY_BARS = 28;
const STOP_LATE = 0.08;
const BUY_BAND = 1.5; // buy when target > current * BUY_BAND
const SELL_BAND = 0.45; // trim when target < current * SELL_BAND
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 1000;

/** Close history (float USDC price) per symbol, one entry per batch seen. */
const closes = new Map<string, number[]>();
/** Highest close seen since the current position was opened, per symbol. */
const peaks = new Map<string, number>();
/** Target weights whose buys wait for the next bar (funded by this bar's sells). */
let pendingTargets: Map<string, number> | null = null;
let started = false;

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (bar === undefined || meta === undefined) return null;
  return Number(bar.c) / 10 ** meta.price_scale;
}

function quoteScale(state: BarsState): number {
  return 10 ** state.hello.capital.quote_scale;
}

/** Volatility-normalised LOOKBACK-bar log return, or null without enough history. */
function score(symbol: string): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length <= LOOKBACK) return null;
  const now = h[h.length - 1]!;
  const then = h[h.length - 1 - LOOKBACK]!;
  if (now <= 0 || then <= 0) return null;
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - LOOKBACK); i < h.length; i++) {
    if (h[i]! > 0 && h[i - 1]! > 0) rets.push(Math.log(h[i]! / h[i - 1]!));
  }
  if (rets.length < 8) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  const denom = Math.max(vol * Math.sqrt(LOOKBACK), 1e-6);
  return Math.log(now / then) / denom;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Buy orders that move held weights toward `targets`, respecting cash and caps. */
function buysToward(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const scale = quoteScale(state);
  const equity = Number(state.equity) / scale;
  let cashLeft = Number(state.cash) / scale;
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units)) / scale;
  for (const [symbol, weight] of targets) {
    const px = priceOf(state, symbol);
    if (px === null || px <= 0) continue;
    const held = state.positions.get(symbol);
    const current = held === undefined ? 0 : Number(state.value(symbol, held.qty)) / scale;
    const target = weight * equity;
    if (target <= current * BUY_BAND) continue;
    const room = Number(state.weightRoom(symbol)) / scale;
    const amount = Math.min(target - current, cashLeft, room);
    if (amount < Math.max(minNotional, 1)) continue;
    cashLeft -= amount;
    peaks.set(symbol, Math.max(peaks.get(symbol) ?? px, px));
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(amount * scale)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    // Record history first: every symbol's latest close as of this batch.
    for (const { symbol } of state.hello.symbols) {
      const px = priceOf(state, symbol);
      const h = closes.get(symbol) ?? [];
      if (px !== null) h.push(px);
      closes.set(symbol, h);
      if (px !== null && state.positions.has(symbol)) {
        peaks.set(symbol, Math.max(peaks.get(symbol) ?? px, px));
      }
    }
    if (state.warmingUp) return [];
    const t = batch.seq - state.warmupBars;
    const scale = quoteScale(state);
    const equity = Number(state.equity) / scale;

    // 1) Blind start: equal basket, 85% deployed.
    if (!started) {
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => priceOf(state, s) !== null);
      if (priced.length === 0) return [];
      started = true;
      const targets = new Map(priced.map((s) => [s, INIT_FRACTION / priced.length]));
      return buysToward(state, targets);
    }

    // 2) Trailing stops.
    const stopPct = t < STOP_EARLY_BARS ? STOP_EARLY : STOP_LATE;
    const sells: OrderInput[] = [];
    const stopped = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const px = priceOf(state, symbol);
      const peak = peaks.get(symbol);
      if (px !== null && peak !== undefined && px < peak * (1 - stopPct)) {
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        stopped.add(symbol);
        peaks.delete(symbol);
      }
    }

    // 3) Rotation every REBALANCE_EVERY bars once the lookback exists.
    let targets: Map<string, number> | null = null;
    if (t >= LOOKBACK && t % REBALANCE_EVERY === 0) {
      const scored: { symbol: string; s: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        const s = score(symbol);
        if (s !== null) scored.push({ symbol, s });
      }
      if (scored.length > 0) {
        scored.sort((a, b) => b.s - a.s || (a.symbol < b.symbol ? -1 : 1));
        const med = median(scored.map((x) => x.s));
        const exposure = Math.max(0.25, Math.min(1, 0.55 + 0.45 * Math.tanh(med)));
        // Hysteresis: a held symbol ranked just outside the top K stays, so a
        // one-place rank shuffle does not churn a whole position in and out.
        const want = scored.slice(0, TOP_K);
        for (const x of scored.slice(TOP_K, TOP_K + 2)) {
          if (state.positions.has(x.symbol) && want.length < TOP_K + 1) want.push(x);
        }
        const weightCap = state.hello.caps.max_weight_bps / 10_000;
        targets = new Map(want.map((x) => [x.symbol, Math.min(weightCap, exposure / want.length)]));
        for (const [symbol, pos] of state.positions) {
          if (stopped.has(symbol)) continue;
          const target = (targets.get(symbol) ?? 0) * equity;
          const current = Number(state.value(symbol, pos.qty)) / scale;
          if (target === 0) {
            sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
            peaks.delete(symbol);
          } else if (target < current * SELL_BAND) {
            const frac = 1 - target / current;
            const qty = (pos.qty * BigInt(Math.floor(frac * 1_000_000))) / 1_000_000n;
            if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
          }
        }
      }
    }

    if (sells.length > 0) {
      // Buys funded by these sells must wait a bar; remember the targets.
      if (targets !== null) pendingTargets = targets;
      return sells.slice(0, state.hello.caps.max_orders_per_bar);
    }
    if (targets !== null) {
      pendingTargets = null;
      return buysToward(state, targets);
    }
    if (pendingTargets !== null) {
      const pending = pendingTargets;
      pendingTargets = null;
      return buysToward(state, pending);
    }
    return [];
  },
});
