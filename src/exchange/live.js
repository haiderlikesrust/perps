import { ExchangeClient, HttpTransport, InfoClient } from '@nktkas/hyperliquid';
import { formatPrice, formatSize } from '@nktkas/hyperliquid/utils';
import { privateKeyToAccount } from 'viem/accounts';
import { log, sleep } from '../util.js';

const SLIPPAGE = 0.01; // IOC "market" orders may cross up to 1% through mid

/**
 * Real Hyperliquid execution (testnet or mainnet), isolated margin.
 * Entries are post-only limit orders (maker fee) or IOC market orders. Every position gets a reduce-only
 * stop-loss trigger and a reduce-only take-profit limit ON THE EXCHANGE, so protection survives a bot crash.
 * If the stop cannot be placed, the position is closed at once.
 */
export class LiveExchange {
  constructor(cfg, market, { testnet }) {
    this.cfg = cfg; this.market = market; this.testnet = testnet;
    this.name = testnet ? 'testnet' : 'live';
    let key = process.env.HL_PRIVATE_KEY;
    if (!key) throw new Error('HL_PRIVATE_KEY is not set in .env');
    if (!key.startsWith('0x')) key = '0x' + key;
    const wallet = privateKeyToAccount(key);
    // With an API (agent) wallet the key signs, but funds and positions live on the main account address.
    this.address = (process.env.HL_ACCOUNT_ADDRESS || wallet.address).toLowerCase();
    const transport = new HttpTransport({ isTestnet: testnet, timeout: 15000 });
    this.info = new InfoClient({ transport });
    this.ex = new ExchangeClient({ transport, wallet });
    this.pos = new Map();
    this.triggers = new Map(); // coin -> { sl: oid, tp: oid }
    this.orders = new Map();   // coin -> { oid, checkedAt } resting entry orders
    this.gone = [];
    this.eq = 0;
  }

  async init() {
    await this.refresh();
    log(this.name, `account ${this.address.slice(0, 8)}… equity $${this.eq.toFixed(2)}, ${this.pos.size} open position(s)`);
  }

  async refresh() {
    const st = await this.info.clearinghouseState({ user: this.address });
    this.eq = +st.marginSummary.accountValue;
    const seen = new Set();
    for (const { position: p } of st.assetPositions) {
      const szi = +p.szi;
      if (!szi) continue;
      seen.add(p.coin);
      const prev = this.pos.get(p.coin) || {};
      this.pos.set(p.coin, {
        ...prev, coin: p.coin, side: szi > 0 ? 'long' : 'short', size: Math.abs(szi), entry: +p.entryPx,
        leverage: p.leverage?.value ?? prev.leverage, margin: +p.marginUsed, liqPx: p.liquidationPx ? +p.liquidationPx : null,
        upnl: +p.unrealizedPnl, openedAt: prev.openedAt ?? Date.now(),
      });
    }
    this.gone = [...this.pos.keys()].filter(c => !seen.has(c));
  }

  async equity() { return this.eq; }
  positions() { return this.pos; }

  px(coin, price) { return formatPrice(price, this.market.assets.get(coin).szDecimals); }
  sz(coin, size) { return formatSize(size, this.market.assets.get(coin).szDecimals); }

  async place(order) {
    const res = await this.ex.order({ orders: [order], grouping: 'na' });
    return res.response.data.statuses[0];
  }

  async ioc(coin, isBuy, size, reduceOnly) {
    const a = this.market.assets.get(coin);
    const mid = this.market.price(coin);
    const st = await this.place({ a: a.idx, b: isBuy, p: this.px(coin, mid * (1 + (isBuy ? 1 : -1) * SLIPPAGE)), s: this.sz(coin, size), r: reduceOnly, t: { limit: { tif: 'Ioc' } } });
    if (!st?.filled) throw new Error(`order not filled: ${JSON.stringify(st)}`);
    return { px: +st.filled.avgPx, size: +st.filled.totalSz };
  }

  /** Reduce-only stop: a market trigger, so it always gets out. */
  async trigger(coin, side, size, triggerPx, tpsl = 'sl') {
    const a = this.market.assets.get(coin);
    const closeIsBuy = side === 'short';
    // The limit price only bounds slippage once triggered.
    const limit = triggerPx * (1 + (closeIsBuy ? 1 : -1) * 0.05);
    const st = await this.place({ a: a.idx, b: closeIsBuy, p: this.px(coin, limit), s: this.sz(coin, size), r: true, t: { trigger: { isMarket: true, triggerPx: this.px(coin, triggerPx), tpsl } } });
    return st?.resting?.oid ?? null;
  }

  /** Reduce-only take-profit resting on the book: fills at its price for the maker fee. */
  async limitTp(coin, side, size, px) {
    const a = this.market.assets.get(coin);
    const st = await this.place({ a: a.idx, b: side === 'short', p: this.px(coin, px), s: this.sz(coin, size), r: true, t: { limit: { tif: 'Gtc' } } });
    return st?.resting?.oid ?? null;
  }

  async cancel(coin, oid) {
    if (!oid) return;
    try { await this.ex.cancel({ cancels: [{ a: this.market.assets.get(coin).idx, o: oid }] }); }
    catch (e) { /* already filled or cancelled */ }
  }

  /** Remove every exit order (stop and target) of a coin. */
  async cancelTriggers(coin) {
    const t = this.triggers.get(coin);
    if (t) { await this.cancel(coin, t.sl); await this.cancel(coin, t.tp); this.triggers.delete(coin); }
    // Sweep anything left over (e.g. from a previous run).
    try {
      const open = await this.info.frontendOpenOrders({ user: this.address });
      for (const o of open) if (o.coin === coin && o.reduceOnly) await this.cancel(coin, o.oid);
    } catch (e) { log(this.name, `exit-order sweep ${coin}: ${e.message}`, 'warn'); }
  }

  /** Put the stop-loss and take-profit on the exchange for a position that just filled. */
  async protect(coin, stopPx, tpPx) {
    const p = this.pos.get(coin);
    if (!p) throw new Error(`no ${coin} position to protect`);
    let sl = null, tp = null;
    try { sl = await this.trigger(coin, p.side, p.size, stopPx, 'sl'); }
    catch (e) { log(this.name, `stop placement failed on ${coin}: ${e.message}`, 'error'); }
    if (!sl) {
      log(this.name, `${coin}: no stop on the book — closing the position immediately`, 'error');
      await this.ioc(coin, p.side !== 'long', p.size, true).catch(e => log(this.name, `EMERGENCY CLOSE FAILED ${coin}: ${e.message}`, 'error'));
      throw new Error('could not place stop-loss; position closed');
    }
    try { tp = await this.limitTp(coin, p.side, p.size, tpPx); }
    catch (e) { log(this.name, `take-profit placement failed on ${coin}: ${e.message}`, 'warn'); }
    this.triggers.set(coin, { sl, tp });
    p.stop = stopPx; p.tp = tpPx;
  }

  /** Market entry. */
  async open({ coin, side, size, leverage, stopPx, tpPx, asset }) {
    await this.refresh();
    if (this.pos.has(coin)) throw new Error(`already in ${coin}`);
    await this.ex.updateLeverage({ asset: asset.idx, isCross: false, leverage });
    const fill = await this.ioc(coin, side === 'long', size, false);
    this.pos.set(coin, { coin, side, size: fill.size, entry: fill.px, leverage, margin: (fill.px * fill.size) / leverage, openedAt: Date.now() });
    await this.protect(coin, stopPx, tpPx);
    return { px: fill.px, size: fill.size, fee: fill.px * fill.size * 0.00045 };
  }

  /** Post-only entry at `px`: rejected by the exchange rather than ever taking liquidity. */
  async placeLimit({ coin, side, size, px, leverage, asset }) {
    await this.refresh();
    if (this.pos.has(coin)) throw new Error(`already in ${coin}`);
    await this.ex.updateLeverage({ asset: asset.idx, isCross: false, leverage });
    const p = this.px(coin, px);
    const st = await this.place({ a: asset.idx, b: side === 'long', p, s: this.sz(coin, size), r: false, t: { limit: { tif: 'Alo' } } });
    const oid = st?.resting?.oid ?? st?.filled?.oid ?? null;
    if (!oid) throw new Error(`limit order rejected: ${st?.error || JSON.stringify(st)}`);
    this.orders.set(coin, { oid, checkedAt: Date.now() });
    return { px: +p, oid };
  }

  /**
   * State of a resting entry. A fill shows up as a position (the account is re-read every few seconds by sync());
   * the order itself is looked up every 10 seconds to notice a cancel or reject.
   */
  async pollLimit(coin, oid) {
    const filled = () => { const p = this.pos.get(coin); return p && !this.gone.includes(coin) ? { status: 'filled', px: p.entry, size: p.size, fee: p.entry * p.size * 0.00015 } : null; };
    let f = filled();
    if (f) return f;
    const o = this.orders.get(coin) ?? { oid, checkedAt: 0 };
    this.orders.set(coin, o);
    if (Date.now() - o.checkedAt < 10e3) return { status: 'resting' };
    o.checkedAt = Date.now();
    const st = await this.info.orderStatus({ user: this.address, oid });
    const status = st?.order?.status;
    if (!status || status === 'open') return { status: 'resting' };
    await this.refresh();
    f = filled();
    if (f) return f;
    this.orders.delete(coin);
    return { status: 'gone', why: status };
  }

  /** Cancel a resting entry (or what is left of it). Returns the fill if any of it was executed. */
  async cancelLimit(coin, oid) {
    await this.cancel(coin, oid ?? this.orders.get(coin)?.oid);
    this.orders.delete(coin);
    await this.refresh();
    const p = this.pos.get(coin);
    return p && !this.gone.includes(coin) ? { px: p.entry, size: p.size, fee: p.entry * p.size * 0.00015 } : null;
  }

  async setStop(coin, stopPx) {
    const p = this.pos.get(coin);
    if (!p) return;
    const t = this.triggers.get(coin) || {};
    // Place the new stop first, then remove the old one — never be without a stop.
    const oid = await this.trigger(coin, p.side, p.size, stopPx, 'sl');
    if (!oid) throw new Error('new stop rejected');
    await this.cancel(coin, t.sl);
    this.triggers.set(coin, { ...t, sl: oid });
    p.stop = stopPx;
  }

  async setTp(coin, tpPx) {
    const p = this.pos.get(coin);
    if (!p) return;
    const t = this.triggers.get(coin) || {};
    await this.cancel(coin, t.tp);
    const oid = await this.limitTp(coin, p.side, p.size, tpPx);
    this.triggers.set(coin, { ...t, tp: oid });
    p.tp = tpPx;
  }

  /** Realised result of a position from the exchange's own fill records. */
  async result(coin, since) {
    await sleep(800);
    const fills = await this.info.userFillsByTime({ user: this.address, startTime: Math.max(0, since - 5000) });
    let pnl = 0, fee = 0, qty = 0, val = 0;
    for (const f of fills) {
      if (f.coin !== coin) continue;
      fee += +f.fee; pnl += +f.closedPnl;
      if (String(f.dir).startsWith('Close')) { qty += +f.sz; val += +f.sz * +f.px; }
    }
    return { px: qty ? val / qty : this.market.price(coin), pnl: pnl - fee, fee };
  }

  async close(coin, reason = 'manual') {
    await this.refresh();
    const p = this.pos.get(coin);
    if (!p || this.gone.includes(coin)) return null;
    await this.ioc(coin, p.side !== 'long', p.size, true);
    await this.cancelTriggers(coin);
    const r = await this.result(coin, p.openedAt);
    this.pos.delete(coin);
    return { coin, reason, ...r };
  }

  /** Detect positions closed by exchange-side orders (stop, take-profit, liquidation). */
  async sync() {
    await this.refresh();
    const closed = [];
    for (const coin of this.gone) {
      const p = this.pos.get(coin);
      this.pos.delete(coin);
      await this.cancelTriggers(coin);
      const r = await this.result(coin, p.openedAt).catch(() => ({ px: this.market.price(coin), pnl: 0, fee: 0 }));
      const dir = p.side === 'long' ? 1 : -1;
      const reason = p.stop && dir * (r.px - p.stop) <= p.entry * 0.002 ? 'stop' : p.tp && dir * (r.px - p.tp) >= -p.entry * 0.002 ? 'take_profit' : 'exchange_close';
      closed.push({ coin, reason, ...r });
    }
    this.gone = [];
    return closed;
  }

  /** Orders currently on the book for this account (used by the self-test). */
  async openOrders() { return this.info.frontendOpenOrders({ user: this.address }); }

  applyFunding() { /* the exchange does this for real */ }
}
