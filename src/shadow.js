import { readJson, writeJson, round, utcDay } from './util.js';
import { legCosts } from './costs.js';

const FILE = 'shadow.json';
const WINDOW = 40; // results are judged on the most recent trades only, so an old lucky streak fades

/**
 * Forward tests on live prices with no money involved.
 * A "shadow trade" is entered, managed (break-even, trailing stop, time stop) and closed exactly like a real one,
 * charged the same fees, and scored in R. Four things are tested this way:
 *   strategy:<id>   every signal of every rule strategy, live or benched — its unfiltered real-time record
 *   lab:<id>        every signal of every strategy-lab candidate (see strategies/lab.js)
 *   wallet:<addr>   what copying each followed account would have earned
 *   veto:all        trades the AI refused — did the veto help?
 */
export class ShadowBook {
  constructor(cfg, market) {
    this.cfg = cfg; this.market = market;
    const st = readJson(FILE, null);
    this.trades = st?.trades ?? [];   // resting or open
    this.closed = st?.closed ?? [];   // newest first (strategies, whale copies, vetoes)
    this.labClosed = st?.labClosed ?? []; // newest first (lab candidates — kept apart so they do not crowd the others out)
    this.stats = st?.stats ?? {};     // "kind:ref" -> { n, wins, sumR, sumR2, missed, recent[] }
    this.seq = st?.seq ?? 0;
    this.dirty = false; this.savedAt = Date.now();
  }

  save() { writeJson(FILE, { seq: this.seq, trades: this.trades, closed: this.closed.slice(0, 200), labClosed: this.labClosed.slice(0, 200), stats: this.stats }); this.dirty = false; this.savedAt = Date.now(); }

  bucket(kind, ref) { return (this.stats[`${kind}:${ref}`] ??= { n: 0, wins: 0, sumR: 0, sumR2: 0, missed: 0, recent: [] }); }

  /** Rolling record of one tested thing. n / avgR / sumR cover the last WINDOW trades; total is all-time. */
  stat(kind, ref) {
    const s = this.stats[`${kind}:${ref}`];
    if (!s) return { n: 0, total: 0, wins: 0, sumR: 0, avgR: 0, missed: 0, recent: [] };
    const sum = s.recent.reduce((a, b) => a + b, 0), n = s.recent.length;
    return { n, total: s.n, wins: s.recent.filter(r => r > 0).length, sumR: round(sum, 2), avgR: n ? round(sum / n, 3) : 0, missed: s.missed || 0, recent: s.recent };
  }

  /**
   * The whole record of one tested thing (not just the rolling window), with a t-score: how many standard errors the
   * average result sits above zero. Near 0 = could easily be luck; 2 or more = unlikely to be luck.
   */
  full(kind, ref) {
    const s = this.stats[`${kind}:${ref}`];
    if (!s || !s.n) return { n: 0, wins: 0, sumR: 0, avgR: 0, sd: 0, t: 0, days: 0, missed: s?.missed || 0, recent: [] };
    const avg = s.sumR / s.n;
    // Records from before sumR2 was kept fall back to the rolling window for the spread.
    const sq = s.sumR2 > 0 ? s.sumR2 / s.n : s.recent.reduce((a, r) => a + r * r, 0) / Math.max(1, s.recent.length);
    const sd = s.n > 1 ? Math.sqrt(Math.max(0, sq - avg * avg) * (s.n / (s.n - 1))) : 0;
    return { n: s.n, wins: s.wins, sumR: round(s.sumR, 2), avgR: round(avg, 3), sd: round(sd, 2), t: sd > 0 ? round((avg * Math.sqrt(s.n)) / sd, 2) : 0, days: s.days || 0, missed: s.missed || 0, recent: s.recent };
  }

  /** Stop testing something: drop its open trades and its record. */
  forget(kind, ref) {
    const before = this.trades.length;
    this.trades = this.trades.filter(t => !(t.kind === kind && t.ref === ref));
    if (this.trades.length !== before || this.stats[`${kind}:${ref}`]) this.dirty = true;
    delete this.stats[`${kind}:${ref}`];
  }

  /** Hand a record (and any open trades) over to a new name — a lab candidate graduating into the strategy pool. */
  adopt(kind, ref, toKind, toRef) {
    const s = this.stats[`${kind}:${ref}`];
    if (s) { this.stats[`${toKind}:${toRef}`] = s; delete this.stats[`${kind}:${ref}`]; }
    for (const t of this.trades) if (t.kind === kind && t.ref === ref) { t.kind = toKind; t.ref = toRef; }
    this.dirty = true;
  }

  find(kind, ref, coin) { return this.trades.find(t => t.kind === kind && t.ref === ref && t.coin === coin); }

  /** Start a shadow trade. One per (kind, ref, coin) at a time. Uses the same entry style as real trades. */
  open({ kind, ref, coin, side, stopPct, tpPct, maxHoldMs = 12 * 3600e3, ttlMs = 90e3, market = false }) {
    if (!(stopPct > 0) || !(tpPct > 0) || this.find(kind, ref, coin) || this.trades.length >= 2000) return null;
    const q = this.market.quote(coin);
    if (!(q.mid > 0)) return null;
    const now = Date.now(), limit = this.cfg.entry?.mode === 'limit' && !market;
    const t = { id: ++this.seq, kind, ref, coin, side, stopPct: round(stopPct, 4), tpPct: round(tpPct, 4), maxHoldMs, createdAt: now, state: 'resting', limitPx: side === 'long' ? q.bid : q.ask, expiresAt: now + ttlMs };
    if (!limit) this.fill(t, q.mid, false);
    this.trades.push(t); this.dirty = true;
    return t;
  }

  fill(t, px, maker) {
    const dir = t.side === 'long' ? 1 : -1;
    Object.assign(t, { state: 'open', entry: px, maker, openedAt: Date.now(), stop: px * (1 - (dir * t.stopPct) / 100), tp: px * (1 + (dir * t.tpPct) / 100), peakR: 0, nowR: 0 });
    this.dirty = true;
  }

  drop(t) { const i = this.trades.indexOf(t); if (i >= 0) this.trades.splice(i, 1); this.dirty = true; }

  close(t, px, reason) {
    const c = legCosts(this.cfg), dir = t.side === 'long' ? 1 : -1;
    const cost = (t.maker ? c.entryLimit : c.entryMarket) + (reason === 'take_profit' ? c.tp : c.stop);
    const r = round((dir * (px / t.entry - 1) * 100 - cost) / t.stopPct, 3);
    this.drop(t);
    const b = this.bucket(t.kind, t.ref);
    b.n++; if (r > 0) b.wins++; b.sumR = round(b.sumR + r, 3); b.sumR2 = round((b.sumR2 || 0) + r * r, 4);
    const day = utcDay(); if (b.lastDay !== day) { b.lastDay = day; b.days = (b.days || 0) + 1; } // on how many different days it has traded
    b.recent.push(r); if (b.recent.length > WINDOW) b.recent.shift();
    const list = t.kind === 'lab' ? this.labClosed : this.closed;
    list.unshift({ id: t.id, kind: t.kind, ref: t.ref, coin: t.coin, side: t.side, entry: t.entry, exit: px, r, reason, openedAt: t.openedAt, closedAt: Date.now() });
    if (list.length > 200) list.pop();
    return r;
  }

  /** The thing being followed closed its own position (a whale exit): close the shadow with it. */
  closeByRef(kind, ref, coin, reason) {
    const t = this.find(kind, ref, coin);
    if (!t) return;
    if (t.state === 'resting') return this.drop(t);
    const px = this.market.price(coin);
    if (px > 0) this.close(t, px, reason);
  }

  tick(mids) {
    const now = Date.now(), r = this.cfg.risk;
    for (const t of [...this.trades]) {
      const px = mids[t.coin];
      if (!(px > 0)) continue;
      const dir = t.side === 'long' ? 1 : -1;
      if (t.state === 'resting') {
        // A resting order only counts as filled once the market has traded through its price.
        if (this.market.through(t.coin, t.side, t.limitPx)) this.fill(t, t.limitPx, true);
        else if (now >= t.expiresAt) { this.drop(t); this.bucket(t.kind, t.ref).missed = (this.bucket(t.kind, t.ref).missed || 0) + 1; }
        continue;
      }
      const riskDist = t.entry * (t.stopPct / 100), R = (dir * (px - t.entry)) / riskDist;
      t.peakR = Math.max(t.peakR ?? 0, R); t.nowR = round(R, 2);
      if (dir * (px - t.stop) <= 0) { this.close(t, dir > 0 ? Math.min(px, t.stop) : Math.max(px, t.stop), 'stop'); continue; }
      if (dir * (px - t.tp) >= 0) { this.close(t, t.tp, 'take_profit'); continue; }
      if (now - t.openedAt > t.maxHoldMs) { this.close(t, px, 'time_stop'); continue; }
      // Same stop management as a real position.
      let want = t.stop;
      const better = x => dir * (x - want) > 0;
      if (R >= r.breakevenAtR) { const be = t.entry * (1 + dir * 0.0012); if (better(be)) want = be; }
      if (R >= r.trailStartR) { const tr = px - dir * r.trailDistR * riskDist; if (better(tr)) want = tr; }
      t.stop = want;
    }
    if (this.dirty && now - this.savedAt > 30e3) this.save();
  }

  /** For the dashboard. */
  view() {
    return {
      open: this.trades.filter(t => t.kind !== 'lab').slice(0, 150).map(t => ({ kind: t.kind, ref: t.ref, coin: t.coin, side: t.side, state: t.state, entry: t.entry ?? t.limitPx, r: t.nowR ?? 0, openedAt: t.openedAt ?? t.createdAt })),
      closed: this.closed.slice(0, 60),
      lab: { open: this.trades.filter(t => t.kind === 'lab').length, closed: this.labClosed.slice(0, 40) },
    };
  }
}
