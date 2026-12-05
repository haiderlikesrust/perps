// Technical features computed over an array of candles [{t,o,h,l,c,v}].
// Every feature is an array aligned with the candles; NaN during warm-up (comparisons with NaN are false).

export const WARMUP = 210;

/** Feature catalogue: the vocabulary rule strategies (and the AI that writes them) may use. */
export const FEATURES = {
  close: 'last price of the bar',
  open: 'open price of the bar',
  high: 'high of the bar',
  low: 'low of the bar',
  ema9: 'EMA(9) of close (price units)',
  ema21: 'EMA(21) of close (price units)',
  ema50: 'EMA(50) of close (price units)',
  ema200: 'EMA(200) of close (price units)',
  donch_hi20: 'highest high of the PREVIOUS 20 bars (price units)',
  donch_lo20: 'lowest low of the PREVIOUS 20 bars (price units)',
  donch_hi55: 'highest high of the PREVIOUS 55 bars (price units)',
  donch_lo55: 'lowest low of the PREVIOUS 55 bars (price units)',
  rsi7: 'RSI(7), 0..100',
  rsi14: 'RSI(14), 0..100',
  atr_pct: 'ATR(14) as % of price (volatility per bar, typically 0.1..2)',
  bb_z: 'z-score of close vs 20-bar mean (Bollinger position, typically -3..3)',
  vol_z: 'z-score of bar volume vs last 50 bars (typically -1..6)',
  ret1: '% return over last 1 bar',
  ret3: '% return over last 3 bars',
  ret12: '% return over last 12 bars',
  ret48: '% return over last 48 bars',
  macd_hist: 'MACD(12,26,9) histogram as % of price (typically -0.5..0.5)',
  range_pos: 'position of close inside the 50-bar high/low range, 0..1',
  trend: '(ema50 - ema200) / close in % (positive = uptrend)',
  body_pct: 'candle body (close-open)/open in % (signed)',
};

/** Features that are price levels — only meaningful compared to each other, not to constants. */
export const PRICE_FEATURES = new Set(['close', 'open', 'high', 'low', 'ema9', 'ema21', 'ema50', 'ema200', 'donch_hi20', 'donch_lo20', 'donch_hi55', 'donch_lo55']);

export function ema(a, n) {
  const out = new Float64Array(a.length);
  const k = 2 / (n + 1);
  let e = a[0];
  for (let i = 0; i < a.length; i++) { e = i === 0 ? a[0] : a[i] * k + e * (1 - k); out[i] = e; }
  return out;
}

function rollMeanStd(a, n) {
  const mean = new Float64Array(a.length).fill(NaN), std = new Float64Array(a.length).fill(NaN);
  let s = 0, s2 = 0;
  for (let i = 0; i < a.length; i++) {
    s += a[i]; s2 += a[i] * a[i];
    if (i >= n) { s -= a[i - n]; s2 -= a[i - n] * a[i - n]; }
    if (i >= n - 1) { const m = s / n; mean[i] = m; std[i] = Math.sqrt(Math.max(0, s2 / n - m * m)); }
  }
  return { mean, std };
}

export function rsi(c, n) {
  const out = new Float64Array(c.length).fill(NaN);
  let up = 0, dn = 0;
  for (let i = 1; i < c.length; i++) {
    const d = c[i] - c[i - 1], u = Math.max(d, 0), w = Math.max(-d, 0);
    if (i <= n) { up += u / n; dn += w / n; } else { up = (up * (n - 1) + u) / n; dn = (dn * (n - 1) + w) / n; }
    if (i >= n) out[i] = dn === 0 ? 100 : 100 - 100 / (1 + up / dn);
  }
  return out;
}

export function atr(h, l, c, n) {
  const out = new Float64Array(c.length).fill(NaN);
  let a = 0;
  for (let i = 0; i < c.length; i++) {
    const tr = i === 0 ? h[i] - l[i] : Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
    if (i < n) { a += tr / n; if (i === n - 1) out[i] = a; } else { a = (a * (n - 1) + tr) / n; out[i] = a; }
  }
  return out;
}

function rollExtPrev(a, n, isMax) {
  const out = new Float64Array(a.length).fill(NaN);
  for (let i = n; i < a.length; i++) {
    let m = a[i - 1];
    for (let j = i - n; j < i - 1; j++) if (isMax ? a[j] > m : a[j] < m) m = a[j];
    out[i] = m;
  }
  return out;
}

const retN = (c, n) => { const o = new Float64Array(c.length).fill(NaN); for (let i = n; i < c.length; i++) o[i] = (c[i] / c[i - n] - 1) * 100; return o; };

export function computeFeatures(candles) {
  const n = candles.length;
  const t = new Float64Array(n), open = new Float64Array(n), high = new Float64Array(n), low = new Float64Array(n), close = new Float64Array(n), volume = new Float64Array(n);
  for (let i = 0; i < n; i++) { const k = candles[i]; t[i] = k.t; open[i] = k.o; high[i] = k.h; low[i] = k.l; close[i] = k.c; volume[i] = k.v; }

  const ema9 = ema(close, 9), ema21 = ema(close, 21), ema50 = ema(close, 50), ema200 = ema(close, 200);
  const atr14 = atr(high, low, close, 14);
  const bb = rollMeanStd(close, 20), vs = rollMeanStd(volume, 50);
  const e12 = ema(close, 12), e26 = ema(close, 26);
  const macd = new Float64Array(n); for (let i = 0; i < n; i++) macd[i] = e12[i] - e26[i];
  const sig = ema(macd, 9);
  const hi50 = rollExtPrev(high, 50, true), lo50 = rollExtPrev(low, 50, false);

  const atr_pct = new Float64Array(n), bb_z = new Float64Array(n), vol_z = new Float64Array(n), macd_hist = new Float64Array(n),
    range_pos = new Float64Array(n), trend = new Float64Array(n), body_pct = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    atr_pct[i] = (atr14[i] / close[i]) * 100;
    bb_z[i] = bb.std[i] > 0 ? (close[i] - bb.mean[i]) / bb.std[i] : NaN;
    vol_z[i] = vs.std[i] > 0 ? (volume[i] - vs.mean[i]) / vs.std[i] : NaN;
    macd_hist[i] = ((macd[i] - sig[i]) / close[i]) * 100;
    const H = Math.max(hi50[i], high[i]), L = Math.min(lo50[i], low[i]);
    range_pos[i] = H > L ? (close[i] - L) / (H - L) : NaN;
    trend[i] = i >= 200 ? ((ema50[i] - ema200[i]) / close[i]) * 100 : NaN;
    body_pct[i] = (close[i] / open[i] - 1) * 100;
  }

  return {
    n, t, open, high, low, close, volume,
    ema9, ema21, ema50, ema200,
    donch_hi20: rollExtPrev(high, 20, true), donch_lo20: rollExtPrev(low, 20, false),
    donch_hi55: rollExtPrev(high, 55, true), donch_lo55: rollExtPrev(low, 55, false),
    rsi7: rsi(close, 7), rsi14: rsi(close, 14),
    atr_pct, bb_z, vol_z,
    ret1: retN(close, 1), ret3: retN(close, 3), ret12: retN(close, 12), ret48: retN(close, 48),
    macd_hist, range_pos, trend, body_pct,
  };
}
