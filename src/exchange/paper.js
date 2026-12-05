import { readJson, writeJson, log } from '../util.js';

const FILE = 'paper.json';

/**
 * Simulated exchange on real prices: taker fees, slippage, hourly funding,
 * stop / take-profit triggers and isolated-margin liquidation.
 */
export class PaperExchange {
  constructor(cfg, market) {
    this.cfg = cfg; this.market = market;
    this.fee = cfg.paper.takerFeeBps / 1e4;
    this.slip = cfg.paper.slippageBps / 1e4;
    const st = readJson(FILE, null);
    this.balance = st?.balance ?? cfg.paper.startingEquity;
    this.pos = new Map(Object.entries(st?.positions ?? {}));
    this.lastFunding = st?.lastFunding ?? Date.now();
    this.name = 'paper';
  }

  async init() { log('paper', `balance $${this.balance.toFixed(2)}, ${this.pos.size} open position(s) restored`); }

  save() { writeJson(FILE, { balance: this.balance, positions: Object.fromEntries(this.pos), lastFunding: this.lastFunding }); }

  static reset(cfg) { writeJson(FILE, { balance: cfg.paper.startingEquity, positions: {}, lastFunding: Date.now() }); }

  upnl(p, px) { return (p.side === 'long' ? 1 : -1) * (px - p.entry) * p.size; }

  async equity() {
    let eq = this.balance;
    for (const p of this.pos.values()) eq += this.upnl(p, this.market.price(p.coin) || p.entry);
    return eq;
  }

  positions() { return this.pos; }
  async refresh() { /* state is local */ }

  async open({ coin, side, size, leverage, stopPx, tpPx, asset }) {
    if (this.pos.has(coin)) throw new Error(`already in ${coin}`);
    const mid = this.market.price(coin);
    if (!mid) throw new Error(`no price for ${coin}`);
    const dir = side === 'long' ? 1 : -1;
    const px = mid * (1 + dir * this.slip);
    const notional = px * size, fee = notional * this.fee;
    const mmr = 1 / (2 * asset.maxLeverage); // maintenance margin rate
    const p = {
      coin, side, size, entry: px, leverage, margin: notional / leverage, stop: stopPx, tp: tpPx,
      liqPx: px * (1 - dir * (1 / leverage - mmr)), openedAt: Date.now(), fees: fee, funding: 0,
    };
    this.balance -= fee;
    this.pos.set(coin, p);
    this.save();
    return { px, size, fee };
  }

  finish(p, px, reason) {
    const fee = px * p.size * this.fee;
    let gross = this.upnl(p, px);
    if (reason === 'liquidation') gross = -p.margin; // isolated margin is gone
    this.balance += gross - (reason === 'liquidation' ? 0 : fee);
    this.pos.delete(p.coin);
    this.save();
    const fees = p.fees + (reason === 'liquidation' ? 0 : fee);
    return { coin: p.coin, px, reason, fee: fees, pnl: gross - fees + p.funding };
  }

  async close(coin, reason = 'manual') {
    const p = this.pos.get(coin);
    if (!p) return null;
    const mid = this.market.price(coin) || p.entry;
    const dir = p.side === 'long' ? 1 : -1;
    return this.finish(p, mid * (1 - dir * this.slip), reason);
  }

  async setStop(coin, stopPx) { const p = this.pos.get(coin); if (p) { p.stop = stopPx; this.save(); } }
  async setTp(coin, tpPx) { const p = this.pos.get(coin); if (p) { p.tp = tpPx; this.save(); } }

  /** Check triggers against current mids. Returns positions that were closed. */
  async sync(mids) {
    const closed = [];
    for (const p of [...this.pos.values()]) {
      const px = mids[p.coin];
      if (!px) continue;
      const dir = p.side === 'long' ? 1 : -1;
      // The stop is checked before liquidation: the risk manager always places it inside the liq price.
      if (p.stop && dir * (px - p.stop) <= 0) {
        const fill = (dir > 0 ? Math.min(px, p.stop) : Math.max(px, p.stop)) * (1 - dir * this.slip);
        closed.push(this.finish(p, fill, 'stop'));
      } else if (dir * (px - p.liqPx) <= 0) closed.push(this.finish(p, p.liqPx, 'liquidation'));
      else if (p.tp && dir * (px - p.tp) >= 0) closed.push(this.finish(p, p.tp * (1 - dir * this.slip), 'take_profit'));
    }
    return closed;
  }

  /** Hyperliquid pays funding hourly: longs pay shorts when the rate is positive. */
  applyFunding() {
    const hours = Math.floor((Date.now() - this.lastFunding) / 3600e3);
    if (hours < 1) return;
    this.lastFunding += hours * 3600e3;
    for (const p of this.pos.values()) {
      const a = this.market.assets.get(p.coin);
      if (!a) continue;
      const pay = -(p.side === 'long' ? 1 : -1) * p.size * this.market.price(p.coin) * a.funding * Math.min(hours, 3);
      p.funding += pay; this.balance += pay;
    }
    this.save();
  }
}
