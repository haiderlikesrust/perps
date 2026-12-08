import { fetchJson, log, readJson, writeJson } from './util.js';

const FILE = 'calendar.json';
const UA = { 'user-agent': 'Mozilla/5.0 (compatible; newsreader/1.0)' };
const RANK = { Low: 1, Medium: 2, High: 3 };
// Plain names for the releases that move crypto most; anything else keeps the calendar's own title.
const NICK = [
  [/federal funds rate|fomc statement/i, 'Fed rate decision'], [/fomc press/i, 'Fed press conference'], [/fomc meeting minutes/i, 'Fed minutes'],
  [/\bcpi\b/i, 'CPI inflation'], [/\bpce\b/i, 'PCE inflation'], [/\bppi\b/i, 'PPI inflation'], [/non-farm/i, 'Jobs report'], [/\bgdp\b/i, 'GDP'],
];
const hhmm = ts => `${new Date(ts).toISOString().slice(11, 16)}Z`;
const mins = ms => { const m = Math.max(1, Math.round(Math.abs(ms) / 60e3)); return m < 120 ? `${m} min` : `${Math.round(m / 60)} h`; };

/**
 * Scheduled economic releases (Fed decisions, CPI, jobs…) from Forex Factory's weekly calendar export.
 *
 * The export lists each release with its time, currency, impact and forecast — not the actual number, which only
 * exists after the release. So this module answers "when is the next landmine", not "what did the print say":
 *  - around a watched release, new entries from rule strategies and whale copies are held back (or cut in size),
 *    because price whipsaws through stops in those minutes and the strategies know nothing about the schedule;
 *  - the decision and review models are told what is coming and when;
 *  - the news model is told a release is happening right now, with its forecast, so it can judge a headline that
 *    carries the actual number. News trades are never held back: they are the reaction to the release.
 */
export class EconCalendar {
  constructor(cfg) {
    this.cfg = cfg.calendar;
    const saved = readJson(FILE, null);
    this.events = Array.isArray(saved?.events) ? saved.events : [];
    this.fetchedAt = saved?.fetchedAt || 0;
    this.health = { ok: null, at: 0, error: '' };
    this.lastTryAt = 0;
  }

  start() {
    const run = () => { if (this.cfg.enabled) this.poll().catch(() => {}); };
    // The feed allows only a couple of reads every five minutes, so a restart reuses a copy that is still fresh.
    if (this.events.length && Date.now() - this.fetchedAt < this.cfg.pollMinutes * 60e3) { this.health = { ok: true, at: this.fetchedAt, error: '' }; this.lastTryAt = this.fetchedAt; this.announce(this.events.length, ', saved copy'); }
    else run();
    // Checked every minute against the setting, so switching it on or changing the interval needs no restart.
    this.timer = setInterval(() => { if (Date.now() - this.lastTryAt >= (this.health.ok ? this.cfg.pollMinutes : 10) * 60e3) run(); }, 60e3);
  }

  stop() { clearInterval(this.timer); }

  async poll() {
    this.lastTryAt = Date.now();
    try {
      const text = await fetchJson(this.cfg.url, { headers: UA, timeout: 15000, retries: 0, asText: true });
      let raw;
      try { raw = JSON.parse(text); } catch { throw new Error('the feed did not return JSON (it limits how often it can be read)'); }
      const first = !this.health.ok;
      const n = this.ingest(raw);
      this.health = { ok: true, at: Date.now(), error: '' };
      if (first) this.announce(n);
    } catch (e) {
      const was = this.health.ok;
      const why = /HTTP 429/.test(e.message) ? 'read too often (the feed allows a couple of reads every five minutes)' : String(e.message).slice(0, 100);
      this.health = { ok: false, at: Date.now(), error: why };
      if (was !== false) log('calendar', `Forex Factory calendar: ${why} — ${this.events.length ? 'keeping the last copy' : 'no schedule yet'}, trying again in 10 minutes`, 'warn');
    }
  }

  announce(n, from = '') {
    const nx = this.next();
    log('calendar', `${n} scheduled releases this week (Forex Factory${from})${nx ? ` · next watched: ${nx.label} in ${mins(nx.ts - Date.now())}` : ' · none left that the bot watches'}${this.cfg.mode === 'block' ? ` · new entries pause ${this.cfg.beforeMin} min before to ${this.cfg.afterMin} min after` : ''}`);
  }

  /** Replace the schedule with a fresh copy of the feed. Returns how many usable events it held. */
  ingest(raw) {
    if (!Array.isArray(raw)) throw new Error('unexpected reply (not a list of events)');
    const out = [];
    for (const e of raw) {
      const ts = Date.parse(e?.date);
      if (!Number.isFinite(ts) || !RANK[e.impact] || !e.title) continue; // bank holidays and malformed rows
      out.push({ ts, currency: String(e.country || '').toUpperCase().slice(0, 4), impact: e.impact, title: String(e.title).slice(0, 80), forecast: String(e.forecast ?? '').slice(0, 16), previous: String(e.previous ?? '').slice(0, 16) });
    }
    if (!out.length) throw new Error('the feed held no events');
    out.sort((a, b) => a.ts - b.ts);
    this.events = out; this.fetchedAt = Date.now();
    writeJson(FILE, { fetchedAt: this.fetchedAt, events: out });
    return out.length;
  }

  watched(e) { return this.cfg.currencies.includes(e.currency) && RANK[e.impact] >= (RANK[this.cfg.impact] || 3); }

  /** Watched events, with those published at the same minute folded into one release (CPI is four lines, one event). */
  releases() {
    const out = [];
    for (const e of this.events) {
      if (!this.watched(e)) continue;
      const last = out.at(-1);
      if (last && last.ts === e.ts && last.currency === e.currency) { last.items.push(e); continue; }
      out.push({ ts: e.ts, currency: e.currency, impact: e.impact, items: [e] });
    }
    for (const r of out) {
      const nick = NICK.find(([re]) => r.items.some(i => re.test(i.title)));
      r.label = `${r.currency} ${nick ? nick[1] : r.items[0].title}`;
    }
    return out;
  }

  next(now = Date.now()) { return this.releases().find(r => r.ts > now) || null; }

  /** The release whose danger window we are inside right now, or null. Overlapping windows run together. */
  window(now = Date.now()) {
    const c = this.cfg;
    if (!c.enabled || c.mode === 'off') return null;
    const b = c.beforeMin * 60e3, a = c.afterMin * 60e3;
    let hit = null, until = 0;
    for (const r of this.releases()) {
      const inside = now >= r.ts - b && now <= r.ts + a;
      if (inside) { if (!hit || (hit.ts <= now && r.ts > now)) hit = r; until = Math.max(until, r.ts + a); }
      else if (hit && r.ts - b <= until) until = Math.max(until, r.ts + a); // the next one starts before this one ends
    }
    return hit ? { label: hit.label, ts: hit.ts, from: hit.ts - b, until, phase: hit.ts > now ? 'before' : 'after', mode: c.mode } : null;
  }

  /** The window, but only when it stops entries outright. */
  hold(now = Date.now()) { const w = this.window(now); return w && w.mode === 'block' ? w : null; }

  /** What the calendar says about one new entry: { block: reason }, { sizeMult, note }, or null for "go ahead". */
  gate(fast = false, now = Date.now()) {
    const w = this.window(now);
    if (!w || fast) return null;
    const what = w.phase === 'before' ? `${w.label} in ${mins(w.ts - now)}` : `${w.label} came out ${mins(now - w.ts)} ago`;
    if (w.mode === 'block') return { block: `${what} — no new entries until ${hhmm(w.until)}` };
    return { sizeMult: this.cfg.sizeMult, note: `${what}: size ×${this.cfg.sizeMult}` };
  }

  /** Recent and coming watched releases, for the decision and review models. */
  brief(now = Date.now(), aheadHours = 24, backMin = 120) {
    if (!this.cfg.enabled) return undefined;
    const out = this.events.filter(e => this.watched(e) && e.ts > now - backMin * 60e3 && e.ts < now + aheadHours * 3600e3).slice(0, 10).map(e => ({
      event: `${e.currency} ${e.title}`, impact: e.impact.toLowerCase(), ...(e.ts > now ? { in_min: Math.round((e.ts - now) / 60e3) } : { min_ago: Math.round((now - e.ts) / 60e3) }),
      forecast: e.forecast || undefined, previous: e.previous || undefined,
    }));
    return out.length ? out : undefined;
  }

  /** A watched release scheduled within a few minutes of now — the news model may be looking at its headline. */
  releaseNow(now = Date.now(), withinMin = 10) { return this.brief(now, withinMin / 60, withinMin); }

  view(now = Date.now()) {
    const c = this.cfg, nx = this.next(now);
    return {
      enabled: c.enabled, mode: c.mode, beforeMin: c.beforeMin, afterMin: c.afterMin, sizeMult: c.sizeMult, currencies: c.currencies, impact: c.impact,
      fetchedAt: this.fetchedAt, health: this.health, total: this.events.length, window: this.window(now), next: nx ? { label: nx.label, ts: nx.ts } : null,
      releases: this.releases().filter(r => r.ts > now - 6 * 3600e3).slice(0, 20).map(r => ({ ts: r.ts, label: r.label, items: r.items.map(i => ({ title: i.title, forecast: i.forecast, previous: i.previous })) })),
      others: this.events.filter(e => !this.watched(e) && RANK[e.impact] >= 3 && e.ts > now - 6 * 3600e3).slice(0, 40).map(e => ({ ts: e.ts, currency: e.currency, title: e.title, forecast: e.forecast, previous: e.previous })),
    };
  }
}
