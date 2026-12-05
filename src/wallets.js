import { fetchJson, log, readJson, writeJson, round, shortAddr, sleep } from './util.js';

const LEADERBOARD = 'https://stats-data.hyperliquid.xyz/Mainnet/leaderboard';
const FILE = 'wallets.json';

/**
 * Follows Hyperliquid accounts: picks consistently profitable, actively trading accounts from the
 * public leaderboard (plus any you list), polls their positions and reports every change.
 */
export class WalletTracker {
  constructor(cfg, info, market) {
    this.cfg = cfg.wallets; this.info = info; this.market = market;
    this.wallets = [];        // [{ address, label, score, accountValue, monthRoi, weekRoi, monthPnl }]
    this.state = new Map();   // address -> { accountValue, positions: Map coin -> { szi, entry, lev, usd } }
    this.events = [];         // newest first
    this.onEvent = null;
  }

  async start() {
    if (!this.cfg.enabled) return;
    const saved = readJson(FILE, null);
    if (saved?.wallets?.length && Date.now() - saved.at < this.cfg.rediscoverHours * 3600e3) this.wallets = saved.wallets;
    else await this.discover().catch(e => { log('wallets', `leaderboard fetch failed: ${e.message}`, 'warn'); this.wallets = saved?.wallets || []; });
    this.mergeManual();
    if (!this.wallets.length) { log('wallets', 'no accounts to follow', 'warn'); return; }
    log('wallets', `following ${this.wallets.length} accounts (top: ${this.wallets.slice(0, 3).map(w => `${shortAddr(w.address)} ${w.monthRoi != null ? `+${round(w.monthRoi * 100, 0)}%/mo` : 'manual'}`).join(', ')})`);
    this.loop();
    this.timer = setInterval(() => this.discover().then(() => this.mergeManual()).catch(e => log('wallets', `rediscover: ${e.message}`, 'warn')), this.cfg.rediscoverHours * 3600e3);
  }

  stop() { this.stopped = true; clearInterval(this.timer); }

  mergeManual() {
    for (const a of this.cfg.addresses) {
      const address = String(a).toLowerCase();
      if (/^0x[0-9a-f]{40}$/.test(address) && !this.wallets.some(w => w.address === address)) this.wallets.unshift({ address, label: 'manual', score: 1 });
    }
  }

  /** Rank the public leaderboard for accounts worth copying. */
  async discover() {
    if (!this.cfg.autoDiscover) return;
    const data = await fetchJson(LEADERBOARD, { timeout: 90000, retries: 1 });
    const picks = [];
    for (const row of data.leaderboardRows || []) {
      const av = +row.accountValue;
      if (av < this.cfg.minAccountValue) continue;
      const w = Object.fromEntries(row.windowPerformances.map(([k, v]) => [k, { pnl: +v.pnl, roi: +v.roi, vlm: +v.vlm }]));
      if (!w.month || !w.week || !w.allTime) continue;
      if (w.month.pnl <= 0 || w.week.pnl <= 0 || w.allTime.pnl <= 0 || w.month.roi < 0.1) continue;
      const turnover = w.month.vlm / av;
      // Too little = not actively trading; too much = market maker / HFT whose fills are not directional bets.
      if (turnover < 3 || turnover > 250 || w.week.vlm <= 0) continue;
      const score = (Math.min(w.month.roi, 3) * 0.55 + Math.min(w.week.roi, 1) * 0.45 + (w.day.pnl > 0 ? 0.05 : 0)) * (Math.log10(av) / 6);
      picks.push({ address: row.ethAddress.toLowerCase(), label: row.displayName || '', score: round(score, 4), accountValue: Math.round(av), monthRoi: round(w.month.roi, 3), weekRoi: round(w.week.roi, 3), monthPnl: Math.round(w.month.pnl) });
    }
    picks.sort((a, b) => b.score - a.score);
    this.wallets = picks.slice(0, this.cfg.autoDiscover);
    writeJson(FILE, { at: Date.now(), wallets: this.wallets });
    const keep = new Set(this.wallets.map(w => w.address));
    for (const a of this.state.keys()) if (!keep.has(a)) this.state.delete(a);
    log('wallets', `leaderboard scan: ${picks.length} qualifying accounts, following top ${this.wallets.length}`);
  }

  async loop() {
    while (!this.stopped) {
      const list = [...this.wallets];
      const gap = Math.max(250, (this.cfg.pollSeconds * 1000) / Math.max(1, list.length));
      for (const w of list) {
        if (this.stopped) return;
        const t0 = Date.now();
        try { this.diff(w, await this.info.clearinghouseState(w.address)); }
        catch (e) { if (!this.warned) { this.warned = true; log('wallets', `poll error: ${e.message}`, 'warn'); } }
        await sleep(Math.max(50, gap - (Date.now() - t0)));
      }
      if (!list.length) await sleep(5000);
    }
  }

  diff(w, st) {
    // Accounts on unified / portfolio margin report 0 here; fall back to the leaderboard figure.
    const accountValue = +st.marginSummary.accountValue || w.accountValue || 0;
    const next = new Map();
    for (const { position: p } of st.assetPositions) {
      const szi = +p.szi;
      if (szi) next.set(p.coin, { szi, entry: +p.entryPx, lev: p.leverage?.value ?? null, usd: Math.abs(+p.positionValue), upnl: +p.unrealizedPnl });
    }
    const prev = this.state.get(w.address);
    this.state.set(w.address, { accountValue, positions: next, at: Date.now() });
    if (!prev) return; // first look is the baseline

    for (const coin of new Set([...prev.positions.keys(), ...next.keys()])) {
      const a = prev.positions.get(coin), b = next.get(coin);
      const s0 = a?.szi ?? 0, s1 = b?.szi ?? 0;
      if (s0 === s1) continue;
      let action;
      if (!s0) action = 'open';
      else if (!s1) action = 'close';
      else if (Math.sign(s0) !== Math.sign(s1)) action = 'flip';
      else if (Math.abs(s1) > Math.abs(s0) * 1.15) action = 'increase';
      else if (Math.abs(s1) < Math.abs(s0) * 0.85) action = 'reduce';
      else continue;
      const px = this.market.price(coin) || b?.entry || a?.entry || 0;
      const deltaUsd = Math.abs(s1 - s0) * px;
      const ev = {
        ts: Date.now(), address: w.address, score: w.score, monthRoi: w.monthRoi ?? null, coin, action,
        side: s1 ? (s1 > 0 ? 'long' : 'short') : (s0 > 0 ? 'long' : 'short'),
        deltaUsd: Math.round(deltaUsd), positionUsd: Math.round(b?.usd ?? 0), leverage: b?.lev ?? a?.lev ?? null,
        accountPct: accountValue > 0 ? round((deltaUsd / accountValue) * 100, 1) : 0, accountValue: Math.round(accountValue),
      };
      this.events.unshift(ev); if (this.events.length > 120) this.events.pop();
      try { this.onEvent?.(ev); } catch (e) { log('wallets', `handler: ${e.stack || e.message}`, 'error'); }
    }
  }

  /** How the followed accounts are positioned on a coin right now. */
  positioning(coin) {
    let longs = 0, shorts = 0, longUsd = 0, shortUsd = 0;
    for (const s of this.state.values()) {
      const p = s.positions.get(coin);
      if (!p) continue;
      if (p.szi > 0) { longs++; longUsd += p.usd; } else { shorts++; shortUsd += p.usd; }
    }
    return { tracked_accounts: this.state.size, longs, shorts, long_usd_m: round(longUsd / 1e6, 2), short_usd_m: round(shortUsd / 1e6, 2) };
  }

  /** Aggregate book of all followed accounts, biggest exposures first (for the dashboard). */
  book(limit = 12) {
    const m = new Map();
    for (const s of this.state.values()) for (const [coin, p] of s.positions) {
      const r = m.get(coin) || { coin, longs: 0, shorts: 0, netUsd: 0, grossUsd: 0 };
      if (p.szi > 0) { r.longs++; r.netUsd += p.usd; } else { r.shorts++; r.netUsd -= p.usd; }
      r.grossUsd += p.usd; m.set(coin, r);
    }
    return [...m.values()].sort((a, b) => b.grossUsd - a.grossUsd).slice(0, limit).map(r => ({ ...r, netUsd: Math.round(r.netUsd), grossUsd: Math.round(r.grossUsd) }));
  }
}
