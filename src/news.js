import { fetchJson, log } from './util.js';

const UA = { 'user-agent': 'Mozilla/5.0 (compatible; newsreader/1.0)' };

// Names that appear in headlines without a $TICKER.
const NAMES = {
  bitcoin: 'BTC', btc: 'BTC', ethereum: 'ETH', ether: 'ETH', solana: 'SOL', ripple: 'XRP', xrp: 'XRP', dogecoin: 'DOGE', cardano: 'ADA',
  avalanche: 'AVAX', chainlink: 'LINK', hyperliquid: 'HYPE', 'bnb chain': 'BNB', litecoin: 'LTC', polkadot: 'DOT', sui: 'SUI',
  aptos: 'APT', arbitrum: 'ARB', uniswap: 'UNI', aave: 'AAVE', zcash: 'ZEC', monero: 'XMR', tron: 'TRX', toncoin: 'TON',
  pepe: 'PEPE', shiba: 'SHIB', bonk: 'BONK', ethena: 'ENA', celestia: 'TIA', worldcoin: 'WLD', jupiter: 'JUP',
};
const MACRO = /\b(fed|fomc|powell|cpi|inflation|rate (cut|hike)|interest rate|treasury|sec\b|etf|tariff|white house|trump|congress|senate|binance|coinbase|tether|usdt|usdc|stablecoin|hack|exploit|war|sanction)/i;

const decode = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
  .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();

const norm = s => s.toLowerCase().replace(/https?:\/\/\S+/g, '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90);

/**
 * Real-time news from several sources, de-duplicated into one stream.
 *  - Tree of Alpha websocket: tweets from market-moving accounts, exchange announcements, blogs, government — pushed within seconds
 *  - Binance announcement API: listings / delistings
 *  - RSS (CoinDesk, Cointelegraph, The Block, Decrypt): slower, used as a backstop and for context
 */
export class NewsFeed {
  constructor(cfg, market) {
    this.cfg = cfg.news; this.market = market;
    this.seen = new Map(); // id or normalised title -> ts
    this.recent = [];      // newest first
    this.onItem = null;
    this.stats = { received: 0, sources: {} };
    this.timers = [];
    this.primed = new Set();
    this.health = {};      // source label -> { ok, at, error }
    this.lastItemAt = 0;
  }

  start() {
    if (!this.cfg.enabled) return;
    if (this.cfg.treeOfAlpha) { this.connectToa(); this.every(15000, () => this.pollToa(), true, 'Tree of Alpha API'); }
    if (this.cfg.binanceAnnouncements) this.every(12000, () => this.pollBinance(), true, 'Binance announcements');
    this.cfg.rss.forEach((url, i) => setTimeout(() => this.every(this.cfg.rssPollSec * 1000, () => this.pollRss(url), true, new URL(url).hostname), i * 1500));
    this.every(600e3, () => { const cut = Date.now() - 48 * 3600e3; for (const [k, t] of this.seen) if (t < cut) this.seen.delete(k); }, false);
  }

  stop() { this.stopped = true; this.timers.forEach(clearInterval); try { this.toa?.close(); } catch { /* closed */ } }

  every(ms, fn, now = true, label = 'news') {
    const warned = new Set();
    const run = async () => {
      try { await fn(); if (label !== 'news') this.health[label] = { ok: true, at: Date.now() }; }
      catch (e) { this.health[label] = { ok: false, at: Date.now(), error: e.message.slice(0, 80) }; if (!warned.has(e.message)) { warned.add(e.message); log('news', `${label}: ${e.message.slice(0, 80)} (will keep retrying; other sources unaffected)`, 'warn'); } }
    };
    if (now) run();
    this.timers.push(setInterval(run, ms));
  }

  /** The first batch from a polled source is history, not news: never trade it. */
  first(key) { if (this.primed.has(key)) return false; this.primed.add(key); return true; }

  // ---- Tree of Alpha -------------------------------------------------------
  connectToa() {
    if (this.stopped) return;
    let ws;
    try { ws = new WebSocket('wss://news.treeofalpha.com/ws'); } catch { return setTimeout(() => this.connectToa(), 5000); }
    this.toa = ws;
    ws.onopen = () => { this.toaUp = true; log('news', 'Tree of Alpha push feed connected'); };
    ws.onmessage = ev => { try { const m = JSON.parse(ev.data); if (m && (m.title || m.body)) this.ingestToa(m, true); } catch { /* keep-alive frames */ } };
    ws.onerror = () => {};
    ws.onclose = () => { if (this.toaUp) log('news', 'Tree of Alpha feed dropped, reconnecting', 'warn'); this.toaUp = false; setTimeout(() => this.connectToa(), 3000); };
  }

  async pollToa() {
    const items = await fetchJson('https://news.treeofalpha.com/api/news?limit=30', { headers: UA, timeout: 10000, retries: 0 });
    const first = this.first('toa');
    for (const m of items.reverse()) this.ingestToa(m, false, first);
  }

  ingestToa(m, push, first = false) {
    const text = [m.title, m.body].filter(Boolean).join(' — ');
    const coins = [];
    for (const s of m.suggestions || []) if (s.coin) coins.push(s.coin);
    for (const s of m.symbols || []) coins.push(String(s).split(/[_/]/)[0].replace(/(USDT|USDC|USD)$/, ''));
    this.ingest({
      id: `toa:${m._id ?? m.url ?? norm(text)}`, ts: Number(m.time) || Date.now(), source: m.sourceName || m.source || 'TreeOfAlpha',
      channel: m.source === 'Twitter' ? 'tweet' : (m.source || 'news').toLowerCase(), text, url: m.url || m.link || '', coins,
      kind: m.kind, stale: first || m.old === true || !!m.repeatOf || m.info?.isRetweet === true || m.info?.isReply === true, push,
    });
  }

  // ---- Binance -------------------------------------------------------------
  async pollBinance() {
    const j = await fetchJson('https://www.binance.com/bapi/composite/v1/public/cms/article/list/query?type=1&pageNo=1&pageSize=10', { headers: UA, timeout: 10000, retries: 0 });
    const first = this.first('binance');
    for (const cat of j?.data?.catalogs || []) {
      if (!/listing|delist/i.test(cat.catalogName)) continue;
      for (const a of cat.articles || []) {
        const coins = [...a.title.matchAll(/\(([A-Z0-9]{2,10})\)/g)].map(x => x[1]);
        this.ingest({ id: `binance:${a.code}`, ts: a.releaseDate, source: 'Binance', channel: 'exchanges', text: `BINANCE: ${a.title}`, url: `https://www.binance.com/en/support/announcement/${a.code}`, coins, kind: /delist/i.test(cat.catalogName) ? 'delisting' : 'listing', stale: first });
      }
    }
  }

  // ---- RSS -----------------------------------------------------------------
  async pollRss(url) {
    const xml = await fetchJson(url, { headers: UA, timeout: 12000, retries: 0, asText: true });
    const host = new URL(url).hostname.replace(/^www\./, '').split('.')[0];
    const first = this.first(url);
    for (const m of [...xml.matchAll(/<item[\s>]([\s\S]*?)<\/item>/g)].slice(0, 15).reverse()) {
      const tag = t => { const x = m[1].match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`)); return x ? decode(x[1]) : ''; };
      const title = tag('title');
      if (!title) continue;
      const pub = Date.parse(tag('pubDate'));
      const ts = pub || Date.now();
      this.ingest({ id: `rss:${tag('guid') || tag('link') || title}`, ts, source: host.toUpperCase(), channel: 'blogs', text: `${host.toUpperCase()}: ${title}`, url: tag('link'), coins: [], stale: first || !pub });
    }
  }

  // ---- common --------------------------------------------------------------
  extractCoins(item) {
    const out = new Set();
    const add = s => { const c = this.market.resolve(s); if (c) out.add(c); };
    item.coins.forEach(add);
    for (const m of item.text.matchAll(/\$([A-Za-z][A-Za-z0-9]{1,9})\b/g)) add(m[1]);
    const low = ` ${item.text.toLowerCase()} `;
    for (const [name, sym] of Object.entries(NAMES)) if (low.includes(` ${name} `) || low.includes(` ${name}'`) || low.includes(` ${name},`) || low.includes(` ${name}.`)) add(sym);
    return [...out].slice(0, 6);
  }

  ingest(item) {
    const key2 = `t:${norm(item.text.replace(/^[A-Z0-9 ]{2,20}:\s*/, ''))}`;
    if (this.seen.has(item.id) || (key2.length > 22 && this.seen.has(key2))) return;
    this.seen.set(item.id, Date.now()); this.seen.set(key2, Date.now());
    item.coins = this.extractCoins(item);
    item.macro = MACRO.test(item.text);
    item.receivedAt = Date.now();
    item.ageSec = Math.max(0, Math.round((item.receivedAt - item.ts) / 1000));
    item.fresh = !item.stale && item.ageSec <= this.cfg.maxAgeSec;
    this.lastItemAt = item.receivedAt;
    this.stats.received++; this.stats.sources[item.channel] = (this.stats.sources[item.channel] || 0) + 1;
    this.recent.unshift(item); if (this.recent.length > 150) this.recent.pop();
    if (item.fresh) { try { this.onItem?.(item); } catch (e) { log('news', `handler: ${e.stack || e.message}`, 'error'); } }
  }

  /** Recent headlines for a coin (or market-wide) — context for the decision model. */
  context(coin, minutes = 45, limit = 6) {
    const cut = Date.now() - minutes * 60e3;
    return this.recent.filter(n => n.ts >= cut && (n.coins.includes(coin) || (n.macro && !n.coins.length))).slice(0, limit)
      .map(n => ({ age_min: Math.round((Date.now() - n.ts) / 60e3), source: n.source, text: n.text.slice(0, 220), ai: n.verdict || undefined }));
  }
}

/** Keyword fallback when no AI key is set. Deliberately conservative. */
export function keywordClassify(item) {
  const t = item.text.toLowerCase();
  const bear = /\b(hack(ed)?|exploit(ed)?|drained|delist|will delist|sues|lawsuit|charged|indict|insolven|bankrupt|depeg|halts? withdrawals|rug ?pull|breach)\b/.test(t);
  const bull = /\b(will list|lists|listing|to list|approves?|approved|etf approval|acquires?|strategic reserve|adds .* to (its )?(balance sheet|treasury))\b/.test(t);
  if (bear === bull || item.coins.length !== 1) return { tradeable: false };
  return { tradeable: true, coin: item.coins[0], direction: bear ? 'short' : 'long', confidence: 0.6, impact: 0.85, horizonMin: 45, summary: 'keyword match (no AI)' };
}
