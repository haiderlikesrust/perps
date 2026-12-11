import { fetchJson, log, round } from './util.js';
import { Pet } from './pet.js';

/**
 * Public market ticker for the NZXT Kraken LCD page (/nzxt): prices the bot already streams from Hyperliquid, plus the
 * crypto Fear & Greed index and the market pet (src/pet.js). Nothing about the bot, its account or its trades goes out through here — the page and
 * this endpoint are reachable without the dashboard password, because NZXT CAM cannot sign in.
 */
const COINS = ['SOL', 'BTC', 'ETH'];
const FNG_URL = 'https://api.alternative.me/fng/?limit=1';
const sig = x => Number(Number(x).toPrecision(6));

export class Ticker {
  constructor(market, fetcher = fetchJson, pet = new Pet()) {
    this.market = market; this.fetcher = fetcher; this.pet = pet;
    this.cache = null; this.cacheAt = 0;
    this.fng = null; this.fngTriedAt = 0;
  }

  /** At most one rebuild a second, however many displays are asking. */
  view(now = Date.now()) {
    if (this.cache && now - this.cacheAt < 1000) return this.cache;
    this.refreshFng(now);
    const m = this.market;
    const coins = COINS.map(coin => {
      const price = Number(m.price(coin)) || 0, prev = m.assets.get(coin)?.prevDayPx;
      // The last 24 hours, one point every half hour, ending at the live price.
      const bars = (m.candles.get(`${coin}:5m`) || []).slice(-288), spark = [];
      for (let i = bars.length - 1; i >= 0; i -= 6) spark.unshift(sig(bars[i].c));
      if (spark.length && price) spark.push(sig(price));
      return { coin, price: price ? sig(price) : null, change24h: price && prev ? round((price / prev - 1) * 100, 2) : null, spark };
    });
    const fearGreed = this.fng && now - this.fng.at < 36 * 3600e3 ? { value: this.fng.value, label: this.fng.label } : null;
    this.cache = { t: now, coins, fearGreed, pet: this.pet.view(coins, fearGreed, now) };
    this.cacheAt = now;
    return this.cache;
  }

  /** Read once an hour, and only while a display is actually asking; a failure is retried after ten minutes. */
  refreshFng(now) {
    const fresh = this.fng && now - this.fng.at < 3600e3;
    if (fresh || now - this.fngTriedAt < 600e3) return;
    this.fngTriedAt = now;
    this.fetcher(FNG_URL, { timeout: 10000, retries: 0 }).then(d => {
      const row = d?.data?.[0], value = Math.round(Number(row?.value));
      if (!Number.isFinite(value) || value < 0 || value > 100) throw new Error('unexpected reply');
      this.fng = { value, label: String(row.value_classification || '').replace(/[^A-Za-z ]/g, '').slice(0, 20), at: Date.now() };
    }).catch(e => log('ticker', `fear & greed index: ${e.message}`, 'warn'));
  }
}
