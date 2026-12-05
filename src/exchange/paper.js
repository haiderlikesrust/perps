import { readJson, writeJson, log } from '../util.js';

const FILE = 'paper.json';

/**
 * Simulated exchange on real prices: maker / taker fees, slippage on market fills, resting limit entries,
 * hourly funding, stop / take-profit triggers and isolated-margin liquidation.
 */
export class PaperExchange {
  constructor(cfg, market) {
    this.cfg = cfg; this.market = market;
    const st = readJson(FILE, null);
    this.balance = st?.balance ?? cfg.paper.startingEquity;
    this.pos = new Map(Object.entries(st?.positions ?? {}));
    this.orders = new Map(Object.entries(st?.orders ?? {})); // resting entry orders, one per coin
    this.lastFunding = st?.lastFunding ?? Date.now();
    this.name = 'paper';
  }

  // Read from the config on every use, so a change made on the dashboard applies at once.
  get taker() { return this.cfg.paper.takerFeeBps / 1e4; }
  get maker() { return (this.cfg.paper.makerFeeBps ?? this.cfg.paper.takerFeeBps) / 1e4; }
  get slip() { return this.cfg.paper.slippageBps / 1e4; }

  async init() { log('paper', `balance $${this.balance.toFixed(2)}, ${this.pos.size} open position(s) restored`); }

  save() { writeJson(FILE, { balance: this.balance, positions: Object.fromEntries(this.pos), orders: Object.fromEntries(this.orders), lastFunding: this.lastFunding }); }

  static reset(cfg) { writeJson(FILE, { balance: cfg.paper.startingEquity, positions: {}, orders: {}, lastFunding: Date.now() }); }

  upnl(p, px) { return (p.side === 'long' ? 1 : -1) * (px - p.entry) * p.size; }

  async equity() {
    let eq = this.balance;
    for (const p of this.pos.values()) eq += this.upnl(p, this.market.price(p.coin) || p.entry);
    return eq;
  }

  positions() { return this.pos; }
  async refresh() { /* state is local */ }

  enter({ coin, side, size, leverage, stopPx, tpPx, asset }, px, feeRate) {
    const dir = side === 'long' ? 1 : -1;
    const notional = px * size, fee = notional * feeRate;
    const mmr = 1 / (2 * asset.maxLeverage); // maintenance margin rate
    const p = {
      coin, side, size, entry: px, leverage, margin: notional / leverage, stop: stopPx ?? null, tp: tpPx ?? null,
      liqPx: px * (1 - dir * (1 / leverage - mmr)), openedAt: Date.now(), fees: fee, funding: 0,
    };
    this.balance -= fee;
    this.pos.set(coin, p);
    this.save();
    return { px, size, fee };
  }

  /** Market entry: crosses the spread, pays the taker fee and slippage. */
  async open(o) {
    if (this.pos.has(o.coin)) throw new Error(`already in ${o.coin}`);
    const mid = this.market.price(o.coin);
    if (!mid) throw new Error(`no price for ${o.coin}`);
    return this.enter(o, mid * (1 + (o.side === 'long' ? 1 : -1) * this.slip), this.taker);
  }

  /** Post-only entry resting at `px`. Nothing is paid until it fills. */
  async placeLimit({ coin, side, size, px, leverage, asset }) {
    if (this.pos.has(coin)) throw new Error(`already in ${coin}`);
    if (this.orders.has(coin)) throw new Error(`an entry order is already resting on ${coin}`);
    if (!(px > 0)) throw new Error(`no price for ${coin}`);
    this.orders.set(coin, { coin, side, size, px, leverage, maxLeverage: asset.maxLeverage, placedAt: Date.now() });
    this.save();
    return { px, oid: null };
  }

  /** Has the resting entry filled? It fills at its own price, at the maker fee, once the market trades through it. */
  async pollLimit(coin) {
    const o = this.orders.get(coin);
    if (!o) return { status: 'gone' };
    if (!this.market.through(coin, o.side, o.px)) return { status: 'resting' };
    this.orders.delete(coin);
    const fill = this.enter({ ...o, asset: { maxLeverage: o.maxLeverage } }, o.px, this.maker);
    return { status: 'filled', ...fill };
  }

  /** Cancel a resting entry. Returns the fill if it turned out to be (partly) filled — never the case on paper. */
  async cancelLimit(coin) {
    if (this.orders.delete(coin)) this.save();
    return null;
  }

  /** Attach the stop-loss and take-profit to a freshly filled position. */
  async protect(coin, stopPx, tpPx) { const p = this.pos.get(coin); if (p) { p.stop = stopPx; p.tp = tpPx; this.save(); } }

  finish(p, px, reason) {
    // A take-profit is a resting limit order (maker); every other exit crosses the spread (taker).
    const fee = px * p.size * (reason === 'take_profit' ? this.maker : this.taker);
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

  /** Check triggers against current prices. Returns positions that were closed. */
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
      else if (p.tp && this.tpHit(p, px)) closed.push(this.finish(p, p.tp, 'take_profit'));
    }
    return closed;
  }

  /** The target is a resting order on the far side: it fills once the opposite best price reaches it. */
  tpHit(p, px) {
    const q = this.market.quote(p.coin);
    if (!q.live) return (p.side === 'long' ? 1 : -1) * (px - p.tp) >= 0;
    return p.side === 'long' ? q.bid >= p.tp : q.ask <= p.tp;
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
