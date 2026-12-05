import { INTERVAL_MS } from './hl/info.js';
import fs from 'node:fs';
import path from 'node:path';
import { computeFeatures } from './indicators.js';
import { DATA_DIR, log, round } from './util.js';

const BASE = '5m';
const BASE_MS = INTERVAL_MS[BASE];
export const TIMEFRAMES = { '5m': 300e3, '15m': 900e3, '1h': 3600e3 };
const ALL_TFS = Object.keys(TIMEFRAMES);
const CACHE_DIR = path.join(DATA_DIR, 'candles');
fs.mkdirSync(CACHE_DIR, { recursive: true });
const cacheFile = (coin, tf) => path.join(CACHE_DIR, `${coin.replace(/[^A-Za-z0-9]/g, '_')}_${tf}.json`);

/** Live view of Hyperliquid perps: asset metadata, mid prices, candles and derived features. */
export class Market {
  constructor(cfg, info, ws) {
    this.cfg = cfg; this.info = info; this.ws = ws;
    this.assets = new Map();   // coin -> { name, idx, szDecimals, maxLeverage, funding, oiUsd, dayVol, markPx, prevDayPx }
    this.mids = {};            // coin -> number
    this.universe = [];        // coins with full history + rule strategies
    this.candles = new Map();  // "coin:tf" -> [{t,o,h,l,c,v}] oldest first (the last bar may still be forming)
    this.testnet = info.testnet;
    this.featCache = new Map();
    this.bbo = new Map();      // coin -> { bid, ask, t } best bid / ask of tracked coins
    this.onMids = null;
  }

  async refreshMeta() {
    const [meta, ctxs] = await this.info.metaAndAssetCtxs();
    meta.universe.forEach((u, idx) => {
      const c = ctxs[idx] || {};
      if (u.isDelisted) { this.assets.delete(u.name); return; }
      const markPx = +c.markPx || +c.midPx || 0;
      this.assets.set(u.name, {
        name: u.name, idx, szDecimals: u.szDecimals, maxLeverage: u.maxLeverage,
        funding: +c.funding || 0, oiUsd: (+c.openInterest || 0) * markPx, dayVol: +c.dayNtlVlm || 0,
        markPx, prevDayPx: +c.prevDayPx || markPx,
      });
      if (this.mids[u.name] === undefined && markPx) this.mids[u.name] = +c.midPx || markPx;
    });
  }

  pickUniverse() {
    const u = this.cfg.universe;
    const ex = new Set(u.exclude);
    const ranked = [...this.assets.values()].filter(a => !ex.has(a.name) && a.dayVol >= u.minDayVolumeUsd)
      .sort((a, b) => b.dayVol - a.dayVol).slice(0, u.maxCoins).map(a => a.name);
    for (const c of u.include) if (this.assets.has(c) && !ranked.includes(c) && !ex.has(c)) ranked.push(c);
    return ranked;
  }

  async init() {
    await this.refreshMeta();
    this.universe = this.pickUniverse();
    log('market', `universe: ${this.universe.join(', ')}`);
    this.ws.subscribe({ type: 'allMids' }, d => {
      for (const [k, v] of Object.entries(d.mids)) if (k[0] !== '@') this.mids[k] = +v;
      this.onMids?.(this.mids);
    });
    this.ws.onReconnect = () => this.patchAll().catch(e => log('market', `patch after reconnect: ${e.message}`, 'warn'));
    let done = 0;
    await Promise.all(this.universe.map(async coin => {
      await this.track(coin);
      log('market', `history ${++done}/${this.universe.length}: ${coin} (${ALL_TFS.map(tf => `${this.candles.get(`${coin}:${tf}`)?.length ?? 0}×${tf}`).join(', ')})`);
    }));
  }

  bars(tf) { return this.cfg.data.bars[tf]; }

  /**
   * Live prices. Tracked coins get a ~1/second push (price, funding, open interest);
   * every other perp is refreshed by a light REST poll, since the all-coins websocket feed only updates every ~10s.
   */
  onCtx(d) {
    const c = d.ctx || {};
    const px = +c.midPx || +c.markPx;
    if (!px) return;
    this.mids[d.coin] = px;
    const a = this.assets.get(d.coin);
    if (a) { a.markPx = +c.markPx || px; if (c.funding !== undefined) a.funding = +c.funding; if (c.openInterest) a.oiUsd = +c.openInterest * a.markPx; if (c.dayNtlVlm) a.dayVol = +c.dayNtlVlm; }
    this.onMids?.(this.mids);
  }

  startLive() {
    this.midTimer = setInterval(() => {
      this.info.allMids().then(m => { for (const [k, v] of Object.entries(m)) if (k[0] !== '@' && !this.candles.has(`${k}:${BASE}`)) this.mids[k] = +v; this.onMids?.(this.mids); }).catch(() => { /* next poll */ });
    }, 3000);
  }

  stop() { clearInterval(this.midTimer); }

  /** Start tracking a coin on the given timeframes: load history (disk cache + REST for the gap), then follow it live. */
  async track(coin, tfs = ALL_TFS, barsOverride = null) {
    await Promise.all(tfs.map(async tf => {
      const key = `${coin}:${tf}`;
      if (this.candles.has(key)) return;
      this.candles.set(key, []);
      try {
        const want = barsOverride ?? this.bars(tf), ms = TIMEFRAMES[tf];
        let cached = [];
        if (!this.testnet) { try { cached = JSON.parse(fs.readFileSync(cacheFile(coin, tf), 'utf8')).map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v })); } catch { /* no cache */ } }
        const lastT = cached.length ? cached[cached.length - 1].t : 0;
        const gap = Math.ceil((Date.now() - lastT) / ms) + 3;
        // Only reuse the cache when it joins up with what we can still download.
        const fresh = await this.info.candles(coin, tf, cached.length && gap < want ? gap : want);
        let arr = fresh;
        if (cached.length && gap < want && fresh.length) arr = cached.filter(k => k.t < fresh[0].t).concat(fresh);
        this.candles.set(key, arr.slice(-want));
        this.saveCache(coin, tf);
      } catch (e) { this.candles.delete(key); throw e; }
      this.ws.subscribe({ type: 'candle', coin, interval: tf }, k => this.onCandle(k));
      if (tf === BASE) {
        this.ws.subscribe({ type: 'activeAssetCtx', coin }, d => this.onCtx(d));
        this.ws.subscribe({ type: 'bbo', coin }, d => { const [b, a] = d.bbo || []; if (b && a) this.bbo.set(d.coin, { bid: +b.px, ask: +a.px, t: Date.now() }); });
      }
    }));
  }

  saveCache(coin, tf) {
    if (this.testnet) return;
    const arr = this.candles.get(`${coin}:${tf}`);
    if (arr?.length > 400) { try { fs.writeFileSync(cacheFile(coin, tf), JSON.stringify(arr.map(k => [k.t, k.o, k.h, k.l, k.c, k.v]))); } catch { /* cache is optional */ } }
  }

  saveAllCaches() { for (const key of this.candles.keys()) { const [coin, tf] = key.split(':'); this.saveCache(coin, tf); } }

  /** Make a non-universe coin tradeable for event strategies (light 5m history, enough for ATR). */
  async ensureCoin(coin) {
    if (!this.assets.has(coin)) return false;
    try { await this.track(coin, ['5m'], 320); return true; } catch (e) { log('market', `ensure ${coin}: ${e.message}`, 'warn'); return false; }
  }

  onCandle(k) {
    const arr = this.candles.get(`${k.s}:${k.i}`);
    if (!arr) return;
    const c = { t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v };
    const last = arr[arr.length - 1];
    if (last && last.t === c.t) arr[arr.length - 1] = c;
    else if (!last || c.t > last.t) { arr.push(c); const max = (this.bars(k.i) ?? 4000) + 50; if (arr.length > max) arr.splice(0, arr.length - max + 50); }
  }

  /**
   * After a 5m boundary: make sure every series whose bar just closed actually has that bar; repair gaps via REST.
   * Returns the open time of the 5m bar that just closed.
   */
  async syncClosed() {
    const boundary = Math.floor(Date.now() / BASE_MS) * BASE_MS;
    const jobs = [];
    for (const [key, arr] of this.candles) {
      const [coin, tf] = key.split(':'), ms = TIMEFRAMES[tf];
      if (boundary % ms !== 0) continue;
      const want = boundary - ms, n = arr.length;
      const have = arr.slice(-3).some(k => k.t === want);
      const contiguous = n < 3 || arr[n - 2].t - arr[n - 3].t === ms;
      if (!have || !contiguous) jobs.push(this.patch(coin, tf).catch(e => log('market', `patch ${key}: ${e.message}`, 'warn')));
    }
    if (jobs.length) await Promise.all(jobs);
    return boundary - BASE_MS;
  }

  async patch(coin, tf, bars = 40) {
    const key = `${coin}:${tf}`;
    const fresh = await this.info.candles(coin, tf, bars);
    const arr = this.candles.get(key);
    if (!arr || !fresh.length) return;
    this.candles.set(key, arr.filter(k => k.t < fresh[0].t).concat(fresh));
  }

  async patchAll() { await Promise.allSettled([...this.candles.keys()].map(key => { const [coin, tf] = key.split(':'); return this.patch(coin, tf); })); }

  /** True when the coin has usable history on a timeframe. */
  has(coin, tf = BASE) { return (this.candles.get(`${coin}:${tf}`)?.length ?? 0) > 0; }

  price(coin) { return this.mids[coin] ?? this.assets.get(coin)?.markPx ?? 0; }

  /** Best bid / ask. live=false means no fresh order-book feed for this coin: bid and ask are then both the mid. */
  quote(coin) {
    const q = this.bbo.get(coin), mid = this.price(coin);
    if (q && Date.now() - q.t < 5000 && q.bid > 0 && q.ask >= q.bid) return { bid: q.bid, ask: q.ask, mid: (q.bid + q.ask) / 2, live: true };
    return { bid: mid, ask: mid, mid, live: false };
  }

  /** Has the market traded through a resting order at `px`? (Conservative: we are assumed last in the queue.) */
  through(coin, side, px) {
    const q = this.quote(coin);
    if (!(q.mid > 0)) return false;
    if (side === 'long') return q.live ? q.ask <= px : q.mid <= px * (1 - 5e-5);
    return q.live ? q.bid >= px : q.mid >= px * (1 + 5e-5);
  }

  /** Closed candles of a coin on a timeframe (5m, 15m or 1h). */
  closed(coin, tf = BASE) {
    const arr = this.candles.get(`${coin}:${tf}`) || [];
    const ms = TIMEFRAMES[tf], now = Date.now();
    let n = arr.length;
    while (n > 0 && arr[n - 1].t + ms > now) n--;
    return n === arr.length ? arr : arr.slice(0, n);
  }

  /** Feature arrays for a coin/timeframe over closed bars; cached until the next bar closes. */
  features(coin, tf = BASE) {
    const bars = this.closed(coin, tf);
    if (!bars.length) return null;
    const key = `${coin}:${tf}`, lastT = bars[bars.length - 1].t;
    const hit = this.featCache.get(key);
    const lastC = bars[bars.length - 1].c; // a late websocket correction of the closed bar must invalidate the cache
    if (hit && hit.lastT === lastT && hit.n === bars.length && hit.lastC === lastC) return hit.f;
    const f = computeFeatures(bars);
    this.featCache.set(key, { lastT, lastC, n: bars.length, f });
    return f;
  }

  /** True when a bar of timeframe `tf` closed exactly at the base-bar boundary that just passed. */
  static tfJustClosed(tf, closedBaseT) { return (closedBaseT + BASE_MS) % TIMEFRAMES[tf] === 0; }

  /** Resolve a ticker from news/text to a Hyperliquid perp name (handles kPEPE-style names). */
  resolve(sym) {
    if (!sym) return null;
    const s = String(sym).toUpperCase().replace(/[-_/]?(USDT|USDC|USD|PERP)$/, '');
    if (this.assets.has(s)) return s;
    if (this.assets.has('k' + s)) return 'k' + s;
    return null;
  }

  /** Compact market summary for one coin — what the AI sees. */
  snapshot(coin) {
    const a = this.assets.get(coin);
    if (!a) return null;
    const px = this.price(coin);
    const out = {
      coin, price: px, max_leverage: a.maxLeverage,
      change_24h_pct: round((px / a.prevDayPx - 1) * 100, 2),
      funding_hourly_pct: round(a.funding * 100, 4), funding_apr_pct: round(a.funding * 24 * 365 * 100, 1),
      open_interest_usd_m: round(a.oiUsd / 1e6, 1), volume_24h_usd_m: round(a.dayVol / 1e6, 1),
    };
    const f5 = this.features(coin, '5m');
    if (f5 && f5.n > 50) {
      const i = f5.n - 1;
      Object.assign(out, {
        ret_5m_pct: round(f5.ret1[i], 2), ret_15m_pct: round(f5.ret3[i], 2), ret_1h_pct: round(f5.ret12[i], 2), ret_4h_pct: round(f5.ret48[i], 2),
        atr_5m_pct: round(f5.atr_pct[i], 3), rsi14_5m: round(f5.rsi14[i], 1), bb_z_5m: round(f5.bb_z[i], 2), vol_z_5m: round(f5.vol_z[i], 2),
      });
    }
    const f1 = this.features(coin, '1h');
    if (f1 && f1.n > 30) {
      const i = f1.n - 1;
      Object.assign(out, { rsi14_1h: round(f1.rsi14[i], 1), atr_1h_pct: round(f1.atr_pct[i], 2), trend_1h_pct: Number.isFinite(f1.trend[i]) ? round(f1.trend[i], 2) : null, ret_24h_bars_pct: round(f1.n > 24 ? (f1.close[i] / f1.close[i - 24] - 1) * 100 : 0, 2) });
    }
    return out;
  }

  /** ATR in % on a timeframe, with a fallback when history is short. */
  atrPct(coin, tf = '5m', fallback = 0.5) {
    const f = this.features(coin, tf);
    const v = f ? f.atr_pct[f.n - 1] : NaN;
    return Number.isFinite(v) && v > 0 ? v : fallback;
  }

  /** One-paragraph regime summary used by the strategy evolver. */
  regime() {
    const rows = this.universe.map(c => this.snapshot(c)).filter(Boolean);
    const up = rows.filter(r => (r.trend_1h_pct ?? 0) > 0).length;
    const avg = k => round(rows.reduce((s, r) => s + (r[k] ?? 0), 0) / Math.max(1, rows.length), 3);
    const btc = rows.find(r => r.coin === 'BTC');
    return { coins: rows.length, coins_in_1h_uptrend: up, avg_atr_5m_pct: avg('atr_5m_pct'), avg_change_24h_pct: avg('change_24h_pct'), avg_funding_apr_pct: avg('funding_apr_pct'), btc_change_24h_pct: btc?.change_24h_pct, btc_ret_4h_pct: btc?.ret_4h_pct };
  }
}
