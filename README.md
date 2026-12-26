# Basket, then rotate to strength

Paper-trading bot for make.fun's `solana-bars-1h` template (1-hour bars, long
only, ranked by net PnL against the equal-weight buy-and-hold baseline).

## Strategy

1. **Blind start, hedged.** On the first tradable bar there is no history to rank
   anything with, so the bot deploys 85% of capital as an equal basket over every
   priced symbol — close to the buy-and-hold baseline — and keeps 15% in reserve.
2. **Protect the blind basket.** A 3.5% trailing stop per position for the first
   28 bars cuts a symbol that is clearly breaking down before the first rotation
   can see it. Afterwards the stop widens to 8% (catastrophe only): tight stops in
   a choppy uptrend mostly sell every dip, so the rotation does the day-to-day
   risk work instead.
3. **Rotate to strength.** Every 8 bars, once 24 bars of history exist, symbols are
   ranked by volatility-normalised 24h log return and the top 4 are held (4 × the
   25% weight cap = full deployment when conditions are good). Total exposure
   scales with the median score across the universe: a broad downtrend (negative
   median) eases exposure toward ~35%, a broad uptrend raises it to 100%. Wide
   no-trade bands keep turnover — and the fee/slippage drag — low.

Sells are sent first; buys they fund go out on the next bar, since a sell's
proceeds never fund a buy in the same reply. The bot is deterministic: no clock,
no environment, no randomness.

## Layout

- `main.ts` — the strategy, run by the grader as `node /bot/main.ts`.
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` SDK shim,
  vendored unchanged.
