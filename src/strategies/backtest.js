import { WARMUP } from '../indicators.js';
import { clamp, round } from '../util.js';
import { signalAt } from './dsl.js';

/**
 * Event-driven backtest of one genome over many coins.
 * Entry at the next bar's open, stop checked before target inside a bar (pessimistic),
 * fees + slippage charged on both sides. Results are in R (multiples of the risk taken),
 * which is exactly how the live bot sizes trades.
 *
 * series: Map coin -> feature arrays for the genome's timeframe.
 */
export function simulate(g, series, { costPct, minStopPct, maxStopPct }) {
  const trades = [];
  for (const [coin, f] of series) {
    let i = WARMUP;
    while (i < f.n - 1) {
      const s = signalAt(g, f, i);
      const atrp = f.atr_pct[i];
      if (!s || !(atrp > 0)) { i++; continue; }
      const dir = s === 'long' ? 1 : -1;
      const entry = f.open[i + 1];
      const stopPct = clamp(g.stopAtr * atrp, minStopPct, maxStopPct);
      const tpPct = stopPct * (g.tpAtr / g.stopAtr);
      const stopPx = entry * (1 - (dir * stopPct) / 100), tpPx = entry * (1 + (dir * tpPct) / 100);
      let exit = null, j = i + 1;
      for (; j < f.n; j++) {
        const hitStop = dir > 0 ? f.low[j] <= stopPx : f.high[j] >= stopPx;
        const hitTp = dir > 0 ? f.high[j] >= tpPx : f.low[j] <= tpPx;
        if (hitStop) { exit = stopPx; break; }
        if (hitTp) { exit = tpPx; break; }
        if (j - i >= g.maxHoldBars) { exit = f.close[j]; break; }
      }
      if (exit === null) break; // still open at the end of data
      const retPct = dir * (exit / entry - 1) * 100 - costPct;
      trades.push({ coin, t: f.t[i + 1], tExit: f.t[j], r: retPct / stopPct });
      i = j + 1;
    }
  }
  return trades.sort((a, b) => a.tExit - b.tExit);
}

export function metrics(trades) {
  const n = trades.length;
  if (!n) return { n: 0, winRate: 0, sumR: 0, avgR: 0, pf: 0, maxDdR: 0, score: 0 };
  let sum = 0, wins = 0, gp = 0, gl = 0, peak = 0, dd = 0;
  for (const t of trades) {
    sum += t.r; if (t.r > 0) { wins++; gp += t.r; } else gl -= t.r;
    peak = Math.max(peak, sum); dd = Math.max(dd, peak - sum);
  }
  const avg = sum / n;
  return { n, winRate: round((wins / n) * 100, 1), sumR: round(sum, 2), avgR: round(avg, 3), pf: round(gl > 0 ? gp / gl : gp > 0 ? 99 : 0, 2), maxDdR: round(dd, 2), score: round(avg * Math.sqrt(n), 3) };
}

/**
 * Backtest with a time split: the first 60% of history is in-sample, the last 40% out-of-sample.
 * A genome only earns a live slot if it is profitable on BOTH — a cheap guard against curve-fitting.
 */
export function backtest(g, series, cfg) {
  const costPct = (2 * (cfg.paper.takerFeeBps + cfg.paper.slippageBps)) / 100;
  const trades = simulate(g, series, { costPct, minStopPct: cfg.risk.minStopPct, maxStopPct: cfg.risk.maxStopPct });
  let t0 = Infinity, t1 = -Infinity;
  for (const f of series.values()) { if (f.n) { t0 = Math.min(t0, f.t[Math.min(WARMUP, f.n - 1)]); t1 = Math.max(t1, f.t[f.n - 1]); } }
  const split = t0 + (t1 - t0) * 0.6;
  return {
    at: Date.now(), days: round((t1 - t0) / 864e5, 1),
    all: metrics(trades), is: metrics(trades.filter(t => t.t < split)), oos: metrics(trades.filter(t => t.t >= split)),
  };
}

/** Feature series for every universe coin on one timeframe. */
export function buildSeries(market, tf) {
  const m = new Map();
  for (const coin of market.universe) { const f = market.features(coin, tf); if (f && f.n > WARMUP + 20) m.set(coin, f); }
  return m;
}
