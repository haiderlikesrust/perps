import { WARMUP } from '../indicators.js';
import { clamp, round } from '../util.js';
import { signalAt } from './dsl.js';
import { legCosts } from '../costs.js';

/**
 * Event-driven backtest of one genome over many coins. Results are in R (multiples of the risk taken),
 * which is exactly how the live bot sizes trades. It mirrors how the bot really enters:
 *
 *   limit mode   a resting order at the signal bar's close, filled only if the NEXT bar trades through that price
 *                (otherwise the trade is missed, as it would be live). Maker fee, no slippage.
 *   market mode  filled at the next bar's open. Taker fee + slippage.
 *
 * Exits: the stop is checked before the target inside a bar (pessimistic). A target is a resting order (maker fee);
 * stops and time exits cross the spread (taker fee + slippage).
 *
 * manage: { breakevenAtR, trailStartR, trailDistR } — the same stop management the live bot applies (stop to entry once
 * the trade is ahead, then trailing). A bar's best price moves the stop for the bars after it, never inside the same bar.
 *
 * series: Map coin -> feature arrays for the genome's timeframe.
 * costs:  { entry, tp, stop } in % of notional (see costs.js); `costPct` is still accepted as one round-trip figure.
 */
export function simulate(g, series, { costs, costPct, limit = false, minStopPct, maxStopPct, manage = null }) {
  const c = costs ?? { entry: (costPct ?? 0) / 2, tp: (costPct ?? 0) / 2, stop: (costPct ?? 0) / 2 };
  const trades = [];
  let signals = 0;
  for (const [coin, f] of series) {
    let i = WARMUP;
    while (i < f.n - 1) {
      const s = signalAt(g, f, i);
      const atrp = f.atr_pct[i];
      if (!s || !(atrp > 0)) { i++; continue; }
      signals++;
      const dir = s === 'long' ? 1 : -1, e = i + 1;
      let entry = f.open[e];
      if (limit) {
        entry = f.close[i];
        // Only a trade through our price fills us: we are assumed to be last in the queue.
        if (!(dir > 0 ? f.low[e] < entry : f.high[e] > entry)) { i++; continue; }
      }
      const stopPct = clamp(g.stopAtr * atrp, minStopPct, maxStopPct);
      const tpPct = stopPct * (g.tpAtr / g.stopAtr);
      const stopPx = entry * (1 - (dir * stopPct) / 100), tpPx = entry * (1 + (dir * tpPct) / 100);
      let exit = null, how = 'stop', j = e, stop = stopPx;
      const riskDist = entry * (stopPct / 100);
      for (; j < f.n; j++) {
        const hitStop = dir > 0 ? f.low[j] <= stop : f.high[j] >= stop;
        // On the bar a limit order fills we cannot know whether the high came before the fill, so only its close counts.
        const hitTp = limit && j === e ? (dir > 0 ? f.close[j] >= tpPx : f.close[j] <= tpPx) : (dir > 0 ? f.high[j] >= tpPx : f.low[j] <= tpPx);
        if (hitStop) { exit = stop; break; }
        if (hitTp) { exit = tpPx; how = 'tp'; break; }
        if (j - i >= g.maxHoldBars) { exit = f.close[j]; break; }
        if (manage) {
          // On the bar a limit order fills, the extreme may have come before the fill: only its close counts.
          const fav = limit && j === e ? f.close[j] : dir > 0 ? f.high[j] : f.low[j], R = (dir * (fav - entry)) / riskDist;
          let want = stop;
          if (R >= manage.breakevenAtR) { const be = entry * (1 + dir * 0.0012); if (dir * (be - want) > 0) want = be; }
          if (R >= manage.trailStartR) { const tr = fav - dir * manage.trailDistR * riskDist; if (dir * (tr - want) > 0) want = tr; }
          stop = want;
        }
      }
      if (exit === null) break; // still open at the end of data
      const retPct = dir * (exit / entry - 1) * 100 - c.entry - (how === 'tp' ? c.tp : c.stop);
      trades.push({ coin, t: f.t[e], tExit: f.t[j], r: retPct / stopPct, stopPct, how });
      i = j + 1;
    }
  }
  trades.sort((x, y) => x.tExit - y.tExit);
  trades.signals = signals;
  return trades;
}

export function metrics(trades) {
  const n = trades.length;
  if (!n) return { n: 0, winRate: 0, sumR: 0, avgR: 0, pf: 0, maxDdR: 0, score: 0, t: 0 };
  let sum = 0, sq = 0, wins = 0, gp = 0, gl = 0, peak = 0, dd = 0;
  for (const t of trades) {
    sum += t.r; sq += t.r * t.r; if (t.r > 0) { wins++; gp += t.r; } else gl -= t.r;
    peak = Math.max(peak, sum); dd = Math.max(dd, peak - sum);
  }
  const avg = sum / n;
  // t-score: how many standard errors the average sits above zero (0 = indistinguishable from luck).
  const sd = n > 1 ? Math.sqrt(Math.max(0, sq / n - avg * avg) * (n / (n - 1))) : 0;
  return { t: sd > 0 ? round((avg * Math.sqrt(n)) / sd, 2) : 0, n, winRate: round((wins / n) * 100, 1), sumR: round(sum, 2), avgR: round(avg, 3), pf: round(gl > 0 ? gp / gl : gp > 0 ? 99 : 0, 2), maxDdR: round(dd, 2), score: round(avg * Math.sqrt(n), 3) };
}

/**
 * Backtest with a time split: the first 60% of history is in-sample, the last 40% out-of-sample.
 * A genome only earns a live slot if it is profitable on BOTH — a cheap guard against curve-fitting.
 * fillPct = share of signals that actually became trades (limit orders that never filled are missed trades).
 */
export function backtest(g, series, cfg) {
  const limit = cfg.entry?.mode === 'limit';
  const trades = simulate(g, series, { costs: legCosts(cfg), limit, minStopPct: cfg.risk.minStopPct, maxStopPct: cfg.risk.maxStopPct, manage: manageOf(cfg) });
  let t0 = Infinity, t1 = -Infinity;
  for (const f of series.values()) { if (f.n) { t0 = Math.min(t0, f.t[Math.min(WARMUP, f.n - 1)]); t1 = Math.max(t1, f.t[f.n - 1]); } }
  const split = t0 + (t1 - t0) * 0.6;
  return {
    at: Date.now(), days: round((t1 - t0) / 864e5, 1), entry: limit ? 'limit' : 'market', fillPct: trades.signals ? round((trades.length / trades.signals) * 100, 0) : null,
    all: metrics(trades), is: metrics(trades.filter(t => t.t < split)), oos: metrics(trades.filter(t => t.t >= split)),
  };
}

/** The live stop-management settings, or null when both are switched off (set far out of reach). */
export const manageOf = cfg => (cfg.risk.breakevenAtR < 50 || cfg.risk.trailStartR < 50 ? { breakevenAtR: cfg.risk.breakevenAtR, trailStartR: cfg.risk.trailStartR, trailDistR: cfg.risk.trailDistR } : null);

/** Feature series for every universe coin on one timeframe. */
export function buildSeries(market, tf) {
  const m = new Map();
  for (const coin of market.universe) { const f = market.features(coin, tf); if (f && f.n > WARMUP + 20) m.set(coin, f); }
  return m;
}
