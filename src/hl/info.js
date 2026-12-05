import { fetchJson, sleep } from '../util.js';

/** Weight-based limiter. Hyperliquid allows 1200 weight/min per IP on REST; we stay under it. */
class RateLimiter {
  constructor(perMin) { this.cap = perMin; this.tokens = perMin; this.last = Date.now(); this.chain = Promise.resolve(); }
  take(weight) {
    this.chain = this.chain.then(async () => {
      for (;;) {
        const now = Date.now();
        this.tokens = Math.min(this.cap, this.tokens + ((now - this.last) / 60000) * this.cap);
        this.last = now;
        if (this.tokens >= weight) { this.tokens -= weight; return; }
        await sleep(((weight - this.tokens) / this.cap) * 60000 + 25);
      }
    });
    return this.chain;
  }
}

const limiters = new Map();

export const INTERVAL_MS = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '1h': 3600e3 };

export class HLInfo {
  constructor({ testnet = false } = {}) {
    this.testnet = testnet;
    this.url = testnet ? 'https://api.hyperliquid-testnet.xyz/info' : 'https://api.hyperliquid.xyz/info';
    if (!limiters.has(this.url)) limiters.set(this.url, new RateLimiter(1000));
    this.limiter = limiters.get(this.url);
  }

  async post(body, weight = 20, opts = {}) {
    await this.limiter.take(weight);
    return fetchJson(this.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, ...opts });
  }

  metaAndAssetCtxs() { return this.post({ type: 'metaAndAssetCtxs' }, 20); }
  allMids() { return this.post({ type: 'allMids' }, 2); }
  clearinghouseState(user) { return this.post({ type: 'clearinghouseState', user }, 2); }

  /** Candles between two times (the exchange keeps roughly the latest 5000 per timeframe). */
  async candlesRange(coin, interval, startTime, endTime) {
    const bars = Math.ceil((endTime - startTime) / INTERVAL_MS[interval]);
    const raw = await this.post({ type: 'candleSnapshot', req: { coin, interval, startTime: Math.floor(startTime), endTime: Math.ceil(endTime) } }, 20 + Math.ceil(bars / 60), { timeout: 30000 });
    return raw.map(k => ({ t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v }));
  }

  /** Returns [{t,o,h,l,c,v}] oldest first (the last one may still be forming). */
  async candles(coin, interval, bars) {
    const ms = INTERVAL_MS[interval];
    const end = Date.now();
    const raw = await this.post(
      { type: 'candleSnapshot', req: { coin, interval, startTime: end - bars * ms, endTime: end } },
      20 + Math.ceil(bars / 60), { timeout: 30000 },
    );
    return raw.map(k => ({ t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v }));
  }
}
