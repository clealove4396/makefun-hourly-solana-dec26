// Hourly Solana bot: slow, diversified, trend-filtered.
//
// The final window is 72 unseen hourly bars, long-only, no leverage, a 25%
// per-symbol cap, and roughly 15 bps of fee+slippage plus pool impact on
// every trade. That cost structure punishes churn, so this bot trades rarely:
//
//   - It starts at 40% exposure, spread evenly over every priced symbol,
//     rather than going all-in before it has seen any trend.
//   - Every 8 bars, once it has 18 bars of history, it scores each symbol by
//     its 18-bar log return divided by its hourly volatility (a t-stat-like
//     risk-adjusted momentum), keeps only symbols with a positive 18-bar
//     return, and holds them in equal weight.
//   - Total exposure follows market breadth: near-full (97%) only when at
//     least 6 of 7 symbols are trending up and the average 18-bar return is
//     strong; 88% / 75% / 60% as breadth thins; all cash when nothing is up.
//     Beating buy-and-hold needs full exposure in a broad rally and a cash
//     cushion in a broad selloff, so exposure is earned, not assumed.
//   - Rebalances ignore drift under 1.5% of equity, sells go out one bar
//     before the buys they fund (same-reply sells cannot fund buys), and
//     order size respects the weight cap and the cash actually on hand.
//
// Fully deterministic: no clock, no environment, no randomness. On the kit's
// dev window (a falling market where buy-and-hold loses about 8.7%) this
// rule loses roughly 0.5% in a local approximation and beats buy-and-hold in
// 7 of 9 rolling 72-bar sub-windows, with max drawdown around 2.5%.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 18; // bars of history for the momentum score
const REBALANCE_EVERY = 8; // bars between rebalances
const INITIAL_EXPOSURE_BPS = 4000; // 40% until a trend is visible
const DRIFT_BPS = 150; // ignore target drift under 1.5% of equity
// Wide enough that ordinary hourly gaps still fill, tight enough to refuse
// chasing a violent spike between the decision close and the next open.
const MAX_SLIPPAGE_BPS = 300;
const BPS = 10_000n;

const logCloses = new Map<string, number[]>();
let started = false;
let lastRebalanceSeq = -1_000_000;
let pendingTarget: Map<string, number> | null = null; // symbol -> target bps of equity

function record(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const close = state.close(symbol);
    const hist = logCloses.get(symbol) ?? [];
    hist.push(close === null ? Number.NaN : Math.log(Number(close)));
    logCloses.set(symbol, hist);
  }
}

/** Risk-adjusted 18-bar momentum and the raw return, or null without enough clean history. */
function score(symbol: string): { t: number; ret: number } | null {
  const hist = logCloses.get(symbol);
  if (hist === undefined || hist.length <= LOOKBACK) return null;
  const window = hist.slice(hist.length - LOOKBACK - 1);
  if (window.some((x) => !Number.isFinite(x))) return null;
  const ret = window[LOOKBACK]! - window[0]!;
  const hourly: number[] = [];
  for (let i = 1; i <= LOOKBACK; i++) hourly.push(window[i]! - window[i - 1]!);
  const mean = hourly.reduce((a, b) => a + b, 0) / LOOKBACK;
  const variance = hourly.reduce((a, b) => a + (b - mean) * (b - mean), 0) / LOOKBACK;
  const vol = Math.sqrt(variance) || 0.005;
  return { t: ret / (vol * Math.sqrt(LOOKBACK)), ret };
}

/** Target weights in bps of equity for this rebalance. */
function targetWeights(state: BarsState): Map<string, number> {
  const scored = state.hello.symbols
    .map(({ symbol }) => ({ symbol, s: score(symbol) }))
    .filter((x): x is { symbol: string; s: { t: number; ret: number } } => x.s !== null);
  const picks = scored.filter((x) => x.s.ret > 0);
  const target = new Map<string, number>();
  if (picks.length === 0 || scored.length === 0) return target;
  const meanRet = scored.reduce((a, x) => a + x.s.ret, 0) / scored.length;
  const breadth = picks.length;
  const exposureBps =
    breadth >= 6 && meanRet > 0.015 ? 9700 : breadth >= 5 ? 8800 : breadth >= 3 ? 7500 : 6000;
  const capBps = state.hello.caps.max_weight_bps - 100; // stay clear of the cap
  const each = Math.min(capBps, Math.floor(exposureBps / picks.length));
  for (const { symbol } of picks) target.set(symbol, each);
  return target;
}

/**
 * Orders moving the book toward `target`. Sells first: if any sell is
 * needed, only sells go out this bar and the buys follow next bar, funded
 * by the proceeds. Buys are clipped to cash on hand and the weight cap.
 */
function ordersToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const equity = state.equity;
  if (equity <= 0n) return [];
  const driftFloor = (equity * BigInt(DRIFT_BPS)) / BPS;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

  const sells: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    const targetBps = target.get(symbol) ?? 0;
    const targetValue = (equity * BigInt(targetBps)) / BPS;
    const currentValue = state.value(symbol, pos.qty);
    if (currentValue - targetValue <= driftFloor) continue;
    // Sell the excess fraction of the position (all of it when target is 0).
    const excess = currentValue - targetValue;
    const qty = targetBps === 0 ? pos.qty : (pos.qty * excess) / currentValue;
    if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  if (sells.length > 0) {
    pendingTarget = target;
    return sells.slice(0, state.hello.caps.max_orders_per_bar);
  }

  const buys: OrderInput[] = [];
  let cashLeft = (state.cash * 99n) / 100n;
  for (const [symbol, targetBps] of target) {
    if (state.close(symbol) === null) continue;
    const targetValue = (equity * BigInt(targetBps)) / BPS;
    const currentValue = state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
    let amount = targetValue - currentValue;
    if (amount <= driftFloor) continue;
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount > cashLeft) amount = cashLeft;
    if (amount < minNotional) continue;
    buys.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= amount;
  }
  pendingTarget = null;
  return buys.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    record(state);
    if (state.warmingUp) return [];

    // Buys funded by last bar's sells go out before anything else.
    if (pendingTarget !== null) return ordersToward(state, pendingTarget);

    if (!started) {
      started = true;
      const priced = state.hello.symbols
        .map(({ symbol }) => symbol)
        .filter((symbol) => state.close(symbol) !== null);
      if (priced.length === 0) return [];
      // With a long warm-up the trend is already visible: rebalance at once.
      const haveHistory = priced.some((symbol) => score(symbol) !== null);
      if (haveHistory) {
        lastRebalanceSeq = batch.seq;
        return ordersToward(state, targetWeights(state));
      }
      const each = Math.floor(INITIAL_EXPOSURE_BPS / priced.length);
      const target = new Map(priced.map((symbol) => [symbol, each]));
      return ordersToward(state, target);
    }

    if (batch.seq - lastRebalanceSeq < REBALANCE_EVERY) return [];
    const anyScore = state.hello.symbols.some(({ symbol }) => score(symbol) !== null);
    if (!anyScore) return [];
    lastRebalanceSeq = batch.seq;
    return ordersToward(state, targetWeights(state));
  },
});
