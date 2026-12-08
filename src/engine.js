import { HLInfo } from './hl/info.js';
import { HLWs } from './hl/ws.js';
import { Market, TIMEFRAMES } from './market.js';
import { Journal } from './journal.js';
import { Risk } from './risk.js';
import { PaperExchange } from './exchange/paper.js';
import { StrategyPool } from './strategies/pool.js';
import { signalAt } from './strategies/dsl.js';
import { LLM } from './ai/openrouter.js';
import { Brain } from './ai/brain.js';
import { evolve, evaluateAll, robust, rank, forwardState, fireLosers } from './ai/evolver.js';
import { ShadowBook } from './shadow.js';
import { StrategyLab } from './strategies/lab.js';
import { roundTrip } from './costs.js';
import { runBackup, backupStatus } from './backup.js';
import { NewsFeed, keywordClassify } from './news.js';
import { WalletTracker } from './wallets.js';
import { EconCalendar } from './calendar.js';
import { tradeFacts, diagnose, tally, findings, CAUSES, REMEDY } from './ai/study.js';
import { clamp, log, logBuffer, readJson, writeJson, round, shortAddr } from './util.js';

const BAR_MS = 300e3;
const pick = (o, keys) => (o ? Object.fromEntries(keys.filter(k => o[k] !== undefined && o[k] !== null).map(k => [k, o[k]])) : undefined);

export class Engine {
  constructor(cfg) {
    this.cfg = cfg; this.mode = cfg.mode;
    const testnet = this.mode === 'testnet';
    this.info = new HLInfo({ testnet });
    this.mainInfo = testnet ? new HLInfo({ testnet: false }) : this.info; // whales live on mainnet
    this.ws = new HLWs({ testnet });
    this.market = new Market(cfg, this.info, this.ws);
    this.journal = new Journal();
    this.pool = new StrategyPool();
    this.llm = new LLM(cfg);
    this.brain = new Brain(cfg, this.llm, this.pool);
    this.risk = new Risk(cfg);
    this.news = new NewsFeed(cfg, this.market);
    this.mainWs = testnet ? new HLWs({ testnet: false }) : this.ws; // ...and so do their fill streams
    this.wallets = new WalletTracker(cfg, this.mainInfo, this.market, this.mainWs);
    this.shadow = new ShadowBook(cfg, this.market); // paper forward tests: strategies, whale copies, AI vetoes
    this.wallets.copyStat = address => this.shadow.stat('wallet', address);
    this.lab = new StrategyLab(cfg);                // builds, screens and paper-tests new strategies in the background
    this.calendar = new EconCalendar(cfg);          // scheduled macro releases: entries are held back around them
    this.stateFile = `state.${this.mode}.json`;
    this.state = readJson(this.stateFile, { meta: {}, cooldowns: {}, peakEquity: 0, day: '', dayStartEquity: 0, lossStreak: 0, pausedUntil: 0, halted: null, dayHalted: false, manualPause: false });
    this.state.pending ??= {};                                        // coin -> entry order resting on the book
    this.state.entryStats ??= { placed: 0, filled: 0, missed: 0, chased: 0 };
    this.state.snaps ??= {};                                          // trade id -> what was known at the close, kept until its post-mortem is written
    this.lastReviewAt = Date.now(); this.breakdownCache = null;
    this.jobs = []; this.working = false;
    this.decisions = []; this.seenSignals = new Map();
    this.equityNow = 0; this.startedAt = Date.now(); this.newsInFlight = 0;
    this.timers = [];
    this.sched = {};      // name -> { every, next } for the dashboard
    this.lastScan = null; // what the last bar-close scan looked at
    this.ready = false; this.nextBarAt = 0;
  }

  // ------------------------------------------------------------------ lifecycle
  async start() {
    log('engine', `mode: ${this.mode.toUpperCase()}${this.mode === 'live' ? '  — REAL MONEY' : ''}`);
    if (this.mode === 'paper') this.exchange = new PaperExchange(this.cfg, this.market);
    else { const { LiveExchange } = await import('./exchange/live.js'); this.exchange = new LiveExchange(this.cfg, this.market, { testnet: this.mode === 'testnet' }); }

    log('ai', this.llm.hasKey ? `OpenRouter ready — news: ${this.cfg.ai.fastModel}, decisions: ${this.cfg.ai.decisionModel}, research: ${this.cfg.ai.evolutionModel}` : 'no OPENROUTER_API_KEY — running on rules only (no AI trade approval, no AI news reading, strategies evolve by random mutation)', this.llm.hasKey ? 'info' : 'warn');

    this.ws.start();
    if (this.mainWs !== this.ws) this.mainWs.start();
    log('market', 'loading market data (the first start downloads weeks of history and takes ~2 minutes — Hyperliquid rate limit; later starts are quick)…');
    await this.market.init();
    await this.exchange.init();
    await this.reconcile();
    this.equityNow = await this.exchange.equity();
    this.risk.update(this.state, this.equityNow);

    if (this.cfg.evolution.enabled && (this.pool.generation === 0 || Date.now() - this.pool.lastEvolvedAt > this.cfg.evolution.everyHours * 3600e3)) await this.evolveNow();
    else { evaluateAll(this.pool, this.market, this.cfg); rank({ pool: this.pool, cfg: this.cfg, shadow: this.shadow }); this.pool.save(); }
    log('engine', `active strategies: ${this.pool.active().map(s => s.id).join(', ')}`);

    this.market.onMids = mids => this.onMids(mids);
    this.market.startLive();
    this.news.onItem = item => { this.onNews(item).catch(e => log('news', e.stack || e.message, 'error')); };
    this.wallets.onEvent = ev => { this.onWalletEvent(ev).catch(e => log('wallets', e.stack || e.message, 'error')); };
    this.news.start();
    this.calendar.start();
    this.wallets.start().catch(e => log('wallets', e.message, 'error'));

    this.scheduleBar();
    this.every(60e3, () => this.minute(), true, 'accounting');
    this.every(300e3, () => this.status(), false);
    // Checked often and compared with the setting each time, so changing the interval on the dashboard needs no restart.
    this.every(30e3, () => { const m = this.cfg.ai.reviewMinutes; if (m > 0 && Date.now() - this.lastReviewAt >= m * 60e3) { this.lastReviewAt = Date.now(); return this.review(); } }, false);
    this.every(600e3, () => { if (this.cfg.evolution.enabled && Date.now() - this.pool.lastEvolvedAt > this.cfg.evolution.everyHours * 3600e3) return this.evolveNow(); return this.rerank(); }, false);
    this.every(3600e3, () => { if (this.cfg.backup?.enabled) runBackup(this.journal, this.cfg.backup); }, true);
    this.every(60e3, () => { if (this.lab.due() && !this.evolving) return this.labRound(); }, false);
    setTimeout(() => { if (!this.stopped && this.lab.due()) this.labRound().catch(e => log('lab', e.stack || e.message, 'error')); }, 8000);
    this.status();
    this.ready = true;
  }

  async stop() {
    this.stopped = true;
    this.timers.forEach(clearInterval); clearTimeout(this.barTimer);
    this.news.stop(); this.calendar.stop(); this.wallets.stop(); this.ws.stop(); this.mainWs.stop(); this.market.stop();
    this.market.saveAllCaches();
    this.shadow.save(); this.lab.save();
    this.save();
    const resting = Object.keys(this.state.pending).length;
    if (resting) log('engine', `${resting} entry order(s) still resting — cancelled when the bot starts again`, 'warn');
    const n = this.exchange?.positions().size ?? 0;
    if (n) log('engine', this.mode === 'paper' ? `${n} paper position(s) left open; they are re-checked against the market when the bot restarts` : `${n} position(s) left open — their stop-loss and take-profit orders stay on the exchange`, 'warn');
  }

  every(ms, fn, now = true, name = null) {
    const run = async () => { if (name) this.sched[name] = { every: ms, next: Date.now() + ms }; try { await fn(); } catch (e) { log('engine', e.stack || e.message, 'error'); } };
    if (name) this.sched[name] = { every: ms, next: Date.now() + ms };
    if (now) run();
    this.timers.push(setInterval(run, ms));
  }

  save() { writeJson(this.stateFile, this.state); }

  /** Serialise everything that touches the exchange; higher priority jumps the line (news is urgent). */
  enqueue(fn, priority = 0) {
    return new Promise(resolve => {
      this.jobs.push({ fn, priority, resolve });
      this.jobs.sort((a, b) => b.priority - a.priority);
      this.pump();
    });
  }

  async pump() {
    if (this.working) return;
    this.working = true;
    while (this.jobs.length) {
      const j = this.jobs.shift();
      try { j.resolve(await j.fn()); } catch (e) { log('engine', e.stack || e.message, 'error'); j.resolve(null); }
    }
    this.working = false;
  }

  /** Bring saved bookkeeping in line with what the exchange actually holds. */
  async reconcile() {
    // Entry orders left resting by the previous run: cancel them; adopt whatever filled while we were away.
    for (const o of Object.values(this.state.pending)) {
      let fill = null;
      try { fill = await this.exchange.cancelLimit(o.coin, o.oid); } catch (e) { log('engine', `${o.coin}: could not cancel the old entry order (${e.message})`, 'warn'); }
      delete this.state.pending[o.coin];
      if (fill) { log('engine', `${o.coin}: entry order filled while the bot was offline — adopting the position`, 'warn'); await this.finalizeOpen(o, fill, 'limit'); }
      else log('engine', `${o.coin}: entry order from the previous run cancelled`);
    }
    const pos = this.exchange.positions();
    for (const coin of Object.keys(this.state.meta)) {
      if (pos.has(coin)) continue;
      const m = this.state.meta[coin];
      this.journal.closeTrade(m.tradeId, { exit: this.market.price(coin), pnl: 0, r: 0, fee: 0, reason: 'closed_while_offline' });
      delete this.state.meta[coin];
      log('engine', `${coin}: position was closed while the bot was offline`, 'warn');
    }
    for (const coin of pos.keys()) {
      if (this.state.meta[coin]) continue;
      if (this.mode === 'paper') await this.exchange.close(coin, 'orphan');
      else log('engine', `${coin}: position on the account was not opened by this bot — leaving it alone`, 'warn');
    }
    this.save();
  }

  // ------------------------------------------------------------------ price ticks: triggers + trailing
  onMids(mids) {
    const now = Date.now();
    if (this.ticking || now - (this.lastTick || 0) < 1000) return;
    this.ticking = true; this.lastTick = now;
    this.enqueue(() => this.tick(mids), 5).finally(() => { this.ticking = false; });
  }

  async tick(mids) {
    if (this.mode === 'paper' || Date.now() - (this.lastSync || 0) > 4000) {
      this.lastSync = Date.now();
      let closed = [];
      try { closed = await this.exchange.sync(mids); }
      catch (e) { if (Date.now() - (this.lastSyncWarn || 0) > 60e3) { this.lastSyncWarn = Date.now(); log('engine', `exchange sync failed: ${e.message}`, 'warn'); } }
      for (const c of closed) this.onClosed(c);
    }
    for (const o of Object.values(this.state.pending)) await this.checkPending(o);
    this.shadow.tick(mids);
    const r = this.cfg.risk;
    for (const m of Object.values(this.state.meta)) {
      const px = mids[m.coin];
      if (!px) continue;
      const dir = m.side === 'long' ? 1 : -1;
      const riskDist = m.entry * (m.stopPct / 100);
      const R = (dir * (px - m.entry)) / riskDist;
      m.peakR = Math.max(m.peakR ?? 0, R); m.troughR = Math.min(m.troughR ?? 0, R); m.nowR = R;
      if (Date.now() - m.openedAt > m.maxHoldMs) { await this.closePosition(m.coin, 'time_stop'); continue; }
      let want = m.stop;
      const better = x => dir * (x - want) > 0;
      if (R >= r.breakevenAtR) { const be = m.entry * (1 + dir * 0.0012); if (better(be)) want = be; }
      if (R >= r.trailStartR) { const tr = px - dir * r.trailDistR * riskDist; if (better(tr)) want = tr; }
      if (dir * (want - m.stop) >= 0.15 * riskDist) {
        try { await this.exchange.setStop(m.coin, want); m.stop = want; this.save(); log('trade', `${m.coin} stop → ${fmtPx(want)} (${R.toFixed(1)}R open profit)`); }
        catch (e) { log('trade', `${m.coin} stop update failed: ${e.message}`, 'warn'); }
      }
    }
  }

  // ------------------------------------------------------------------ rule strategies on bar close
  scheduleBar() {
    if (this.stopped) return;
    const next = Math.floor(Date.now() / BAR_MS) * BAR_MS + BAR_MS + 4000;
    this.nextBarAt = next;
    this.barTimer = setTimeout(async () => {
      try { await this.onBarClose(); } catch (e) { log('engine', e.stack || e.message, 'error'); }
      this.scheduleBar();
    }, next - Date.now());
  }

  async onBarClose() {
    const closedT = await this.market.syncClosed();
    const signals = [];
    const scan = { ts: Date.now(), strategies: [], checks: 0, stale: 0, signals: 0 };
    // Around a scheduled release real entries are held back, so the paper tests sit it out too: their record should
    // show what trading the strategy for real would have done.
    const hold = this.calendar.hold();
    if (hold) scan.hold = hold.label;
    // Every rule strategy is evaluated: active ones trade, and all of them (benched included) are forward-tested on paper.
    for (const g of this.pool.rules()) {
      if (g.status === 'retired' || !Market.tfJustClosed(g.timeframe, closedT)) continue;
      const live = g.status === 'active';
      if (live) scan.strategies.push(g.id); else scan.shadowed = (scan.shadowed || 0) + 1;
      const tfMs = TIMEFRAMES[g.timeframe];
      for (const coin of this.market.universe) {
        const f = this.market.features(coin, g.timeframe);
        if (!f || f.n < 220) continue;
        const i = f.n - 1;
        if (f.t[i] + tfMs !== closedT + BAR_MS) { if (live) scan.stale++; continue; } // stale data for this coin
        if (live) scan.checks++;
        const side = signalAt(g, f, i);
        if (!side) continue;
        const stopPct = clamp(g.stopAtr * f.atr_pct[i], this.cfg.risk.minStopPct, this.cfg.risk.maxStopPct);
        const tpPct = stopPct * (g.tpAtr / g.stopAtr);
        // A limit entry waits one bar of the strategy's timeframe — the same rule the backtest uses.
        if (!hold) this.shadow.open({ kind: 'strategy', ref: g.id, coin, side, stopPct, tpPct, maxHoldMs: g.maxHoldBars * tfMs, ttlMs: tfMs - 6000 });
        if (!live) continue;
        signals.push({
          ts: Date.now(), coin, side, strategy: g.id, reason: g.description, stopPct, tpPct, entryTtlMs: tfMs - 6000,
          leverage: g.leverage, maxHoldMs: g.maxHoldBars * tfMs, strength: clamp(0.55 + 0.05 * Math.max(0, robust(g.backtest)), 0.55, 0.8),
        });
      }
    }
    // Strategy-lab candidates: paper only, never real orders.
    if (this.cfg.lab?.enabled && !hold) {
      for (const g of this.lab.candidates) {
        if (!Market.tfJustClosed(g.timeframe, closedT)) continue;
        scan.lab = (scan.lab || 0) + 1;
        const tfMs = TIMEFRAMES[g.timeframe];
        for (const coin of this.market.universe) {
          const f = this.market.features(coin, g.timeframe);
          if (!f || f.n < 220) continue;
          const i = f.n - 1;
          if (f.t[i] + tfMs !== closedT + BAR_MS) continue;
          const side = signalAt(g, f, i);
          if (!side) continue;
          const stopPct = clamp(g.stopAtr * f.atr_pct[i], this.cfg.risk.minStopPct, this.cfg.risk.maxStopPct);
          this.shadow.open({ kind: 'lab', ref: g.id, coin, side, stopPct, tpPct: stopPct * (g.tpAtr / g.stopAtr), maxHoldMs: g.maxHoldBars * tfMs, ttlMs: tfMs - 6000 });
        }
      }
    }
    scan.signals = signals.length; scan.coins = this.market.universe.length; scan.found = signals.slice(0, 8).map(x => `${x.strategy} ${x.side} ${x.coin}`);
    this.lastScan = scan;
    if (!signals.length) return;
    for (const s of signals) {
      s.confluence = signals.filter(o => o !== s && o.coin === s.coin && o.side === s.side).map(o => o.strategy);
      s.strength = Math.min(1, s.strength + 0.12 * s.confluence.length);
      s.rank = s.strength * this.pool.weight(s.strategy);
    }
    signals.sort((a, b) => b.rank - a.rank);
    log('signal', `bar close: ${signals.length} signal(s) — ${signals.slice(0, 6).map(s => `${s.strategy} ${s.side} ${s.coin}`).join(', ')}`);
    // Only the best few go on to (paid) AI review: there are never more free slots than that.
    const budget = Math.max(1, this.cfg.risk.maxOpenPositions - this.book().length + 1);
    const seen = new Set();
    for (const s of signals) {
      if (seen.has(s.coin)) continue;
      seen.add(s.coin);
      if (seen.size > budget) break;
      this.handleSignal(s).catch(e => log('engine', e.stack || e.message, 'error'));
    }
  }

  // ------------------------------------------------------------------ whale copy
  async onWalletEvent(ev) {
    const w = this.cfg.wallets;
    const big = ev.deltaUsd >= w.minNotionalUsd && ev.accountPct >= w.minAccountPct;
    if (big || ev.action === 'close') this.journal.event('whale', ev);

    // The paper copy of this account follows it out, whether or not we hold a real copy.
    if (ev.action === 'close' || ev.action === 'flip') this.shadow.closeByRef('wallet', ev.address, ev.coin, 'whale_exit');
    const held = this.state.meta[ev.coin];
    const resting = this.state.pending[ev.coin];
    if (w.copyExits && resting?.sourceWallet === ev.address && (ev.action === 'close' || (ev.action === 'flip' && ev.side !== resting.side))) await this.enqueue(() => this.cancelPending(ev.coin, 'the account we were copying already left'), 8);
    if (w.copyExits && held?.sourceWallet === ev.address && (ev.action === 'close' || (ev.action === 'flip' && ev.side !== held.side))) {
      log('whale', `${shortAddr(ev.address)} exited ${ev.coin} — closing our copy`);
      await this.enqueue(() => this.closePosition(ev.coin, 'whale_exit'), 8);
      if (ev.action === 'close') return;
    }
    if (!big || !['open', 'flip', 'increase'].includes(ev.action)) return;
    const a = this.market.assets.get(ev.coin);
    if (!a || a.dayVol < this.cfg.universe.eventMinDayVolumeUsd) return;
    log('whale', `${shortAddr(ev.address)} ${ev.action} ${ev.side.toUpperCase()} ${ev.coin} $${(ev.deltaUsd / 1e3).toFixed(0)}k (${ev.accountPct}% of account, ${ev.leverage ?? '?'}x)${ev.lagMs != null ? ` · seen ${(ev.lagMs / 1000).toFixed(1)}s after the fill` : ''}`);
    if (!(await this.market.ensureCoin(ev.coin))) return;
    const copy = this.wallets.copy(ev.address);

    const pos = this.wallets.positioning(ev.coin);
    const agree = ev.side === 'long' ? pos.longs : pos.shorts, against = ev.side === 'long' ? pos.shorts : pos.longs;
    const strength = clamp(0.5 + 0.08 * (agree - 1) - 0.08 * against + Math.min(0.15, ev.accountPct / 200) - (ev.action === 'increase' ? 0.1 : 0) + (copy.proven ? Math.min(0.15, copy.avgR * 0.3) : 0), 0.3, 1);
    const stopPct = clamp(Math.max(1.5 * this.market.atrPct(ev.coin, '1h', 0), 3 * this.market.atrPct(ev.coin, '5m', 0.4)), this.cfg.risk.minStopPct, this.cfg.risk.maxStopPct);
    const ttlMs = this.cfg.entry.timeoutSec * 1000;
    // Every qualifying move is copied on paper, so each account earns a record of what following it is worth.
    if (!this.calendar.hold()) this.shadow.open({ kind: 'wallet', ref: ev.address, coin: ev.coin, side: ev.side, stopPct, tpPct: stopPct * 2.5, maxHoldMs: 24 * 3600e3, ttlMs });
    const sig = {
      ts: Date.now(), coin: ev.coin, side: ev.side, strategy: 'whale_copy', strength, stopPct, tpPct: stopPct * 2.5, maxHoldMs: 24 * 3600e3, entryTtlMs: ttlMs,
      reason: `top account ${shortAddr(ev.address)} (${ev.monthRoi != null ? `+${Math.round(ev.monthRoi * 100)}% month ROI` : 'manual follow'}${copy.n ? `, copying it on paper: ${copy.avgR >= 0 ? '+' : ''}${copy.avgR}R avg over ${copy.n}` : ''}) ${ev.action} ${ev.side} $${Math.round(ev.deltaUsd / 1e3)}k = ${ev.accountPct}% of its account at ${ev.leverage ?? '?'}x`,
      sourceWallet: ev.address,
    };
    if (copy.muted) return this.decision(sig, 'blocked', `copying ${shortAddr(ev.address)} has lost money on paper (${copy.sumR}R over its last ${copy.n} copies) — watching only`);
    if (this.cfg.risk.provenOnly && !copy.proven) return this.decision(sig, 'blocked', `copying ${shortAddr(ev.address)} is not proven on paper yet (${copy.n} of ${w.copyScore?.minTrades ?? 6} paper copies${copy.n ? `, ${copy.avgR >= 0 ? '+' : ''}${copy.avgR}R avg` : ''})`);
    await this.handleSignal(sig);
  }

  // ------------------------------------------------------------------ news
  async onNews(item) {
    if (!item.coins.length && !item.macro) return;
    const minVol = this.cfg.universe.eventMinDayVolumeUsd;
    const names = [...new Set([...item.coins, ...(item.macro || !item.coins.length ? ['BTC'] : [])])]
      .filter(c => (this.market.assets.get(c)?.dayVol ?? 0) >= minVol && !this.cfg.universe.exclude.includes(c));
    if (!names.length) return;
    const candidates = names.map(c => pick(this.market.snapshot(c), ['coin', 'ret_5m_pct', 'ret_1h_pct', 'change_24h_pct', 'volume_24h_usd_m', 'funding_apr_pct']));

    let v;
    if (this.brain.enabled) {
      if (this.newsInFlight >= 5) return; // burst protection
      this.newsInFlight++;
      try { v = await this.brain.classifyNews(item, candidates, this.calendar.releaseNow()); }
      catch (e) { log('news', `classification failed: ${e.message}`, 'warn'); return; }
      finally { this.newsInFlight--; }
    } else if (this.cfg.news.tradeWithoutAI) v = keywordClassify(item);
    else return;

    item.verdict = v.tradeable ? `${v.direction} ${v.coin} conf ${v.confidence} impact ${v.impact}: ${v.summary}` : `not tradeable${v.summary ? `: ${v.summary}` : ''}`;
    if (!v.tradeable) return;
    const coin = this.market.resolve(v.coin);
    const score = round(v.confidence * v.impact, 2);
    this.journal.event('news', { source: item.source, text: item.text.slice(0, 300), url: item.url, ageSec: item.ageSec, verdict: v, score });
    log('news', `[${item.source}] ${item.text.slice(0, 110)} → ${v.direction} ${v.coin} (score ${score}, ${v.ms ?? 0}ms)`);
    if (!coin || !names.includes(coin) || score < this.cfg.news.minScore) return;
    if (Date.now() - item.ts > this.cfg.news.maxAgeSec * 1500) return;
    if (!(await this.market.ensureCoin(coin))) return;

    const stopPct = clamp(3 * this.market.atrPct(coin, '5m', 0.4), Math.max(0.6, this.cfg.risk.minStopPct), Math.max(3, this.cfg.risk.minStopPct));
    // Every tradeable headline is traded on paper too, so the news feed earns a record like everything else.
    this.shadow.open({ kind: 'news', ref: 'all', coin, side: v.direction, stopPct, tpPct: stopPct * 2.5, maxHoldMs: v.horizonMin * 60e3, market: true });
    const rec = this.shadow.stat('news', 'all'), need = this.cfg.news.paper ?? { minTrades: 8, minAvgR: 0 };
    if (this.cfg.risk.provenOnly && !(rec.n >= need.minTrades && rec.avgR > need.minAvgR)) {
      return this.decision({ coin, side: v.direction, strategy: 'news' }, 'blocked', `news trading is not proven on paper yet (${rec.n} of ${need.minTrades} paper trades${rec.n ? `, ${rec.avgR >= 0 ? '+' : ''}${rec.avgR}R avg` : ''}) — ${v.summary || item.text.slice(0, 80)}`);
    }
    await this.handleSignal({
      ts: Date.now(), coin, side: v.direction, strategy: 'news', strength: clamp(score, 0, 1), stopPct, tpPct: stopPct * 2.5,
      maxHoldMs: v.horizonMin * 60e3, reason: `${item.source}: ${v.summary || item.text.slice(0, 120)}`, fast: true, priority: 9, ttlMs: 45e3,
    });
  }

  // ------------------------------------------------------------------ signal → decision → order
  decision(sig, action, detail) {
    this.decisions.unshift({ ts: Date.now(), coin: sig.coin, side: sig.side, strategy: sig.strategy, action, detail });
    if (this.decisions.length > 80) this.decisions.pop();
  }

  precheck(sig) {
    if (this.cfg.universe.exclude.includes(sig.coin)) return 'coin excluded';
    if (this.pool.get(sig.strategy)?.status !== 'active') return 'strategy not active';
    if (Date.now() - sig.ts > (sig.ttlMs ?? 120e3)) return 'signal went stale';
    if (this.state.meta[sig.coin]) return 'already in position';
    if (this.state.pending[sig.coin]) return 'entry order already resting';
    const book = this.book();
    return this.risk.blocked(this.state, sig.coin, book.length) || this.risk.sameSideBlock(sig.side, book) || this.calendar.gate(!!sig.fast)?.block || null;
  }

  /** Everything open or resting, with its notional — what the exposure limits are measured against. */
  book() {
    const out = [];
    for (const m of Object.values(this.state.meta)) out.push({ coin: m.coin, side: m.side, notional: m.size * (this.market.price(m.coin) || m.entry) });
    for (const o of Object.values(this.state.pending)) out.push({ coin: o.coin, side: o.side, notional: o.size * o.limitPx, resting: true });
    return out;
  }

  async handleSignal(sig) {
    const key = `${sig.strategy}:${sig.coin}:${sig.side}`;
    if (Date.now() - (this.seenSignals.get(key) || 0) < 180e3) return;
    this.seenSignals.set(key, Date.now());

    // An opposing signal with conviction closes the existing position instead of opening a new one.
    const held = this.state.meta[sig.coin];
    if (held && held.side !== sig.side && sig.strength >= this.cfg.risk.reverseStrength) {
      this.decision(sig, 'reversal', `closing ${held.side} opened by ${held.strategy}`);
      return this.enqueue(() => this.closePosition(sig.coin, `reversal:${sig.strategy}`), sig.priority ?? 1);
    }
    const resting = this.state.pending[sig.coin];
    if (resting && resting.side !== sig.side && sig.strength >= this.cfg.risk.reverseStrength) return this.enqueue(() => this.cancelPending(sig.coin, `opposite signal from ${sig.strategy}`), sig.priority ?? 1);
    let block = this.precheck(sig);
    if (block) return this.decision(sig, 'blocked', block);

    const asset = this.market.assets.get(sig.coin);
    // Live results scale the size up or down; a strategy without a paper track record yet trades smaller.
    const strat = this.pool.get(sig.strategy);
    // Smaller size while a strategy has no paper record yet, and for a lab graduate's first real trades.
    const onProbation = !!strat?.probation && strat.live.trades < (this.cfg.lab?.probationTrades ?? 5);
    const cal = this.calendar.gate(!!sig.fast); // 'reduce' mode: a scheduled release is close, trade smaller
    const weight = this.pool.weight(sig.strategy) * (strat?.unproven || onProbation ? this.cfg.evolution.forward?.unprovenSizeMult ?? 0.6 : 1) * (cal?.sizeMult ?? 1);
    const d = { sizeMult: weight * (0.6 + 0.8 * sig.strength), leverage: sig.leverage ?? this.cfg.risk.maxLeverage, stopPct: sig.stopPct, tpPct: sig.tpPct, note: '' };

    if (this.cfg.ai.approveTrades && !sig.fast && this.brain.enabled) {
      try {
        const ai = await this.brain.decide(this.context(sig, asset, d));
        if (!ai.open || ai.confidence < this.cfg.ai.minConfidence) {
          log('ai', `veto ${sig.strategy} ${sig.side} ${sig.coin} (conf ${ai.confidence}): ${ai.reason}`);
          this.journal.event('veto', { coin: sig.coin, side: sig.side, strategy: sig.strategy, confidence: ai.confidence, reason: ai.reason, price: this.market.price(sig.coin) });
          // Take the refused trade on paper anyway: its results show whether the AI's vetoes are saving or costing money.
          this.shadow.open({ kind: 'veto', ref: 'all', coin: sig.coin, side: sig.side, stopPct: d.stopPct, tpPct: d.tpPct, maxHoldMs: sig.maxHoldMs ?? 12 * 3600e3, ttlMs: sig.entryTtlMs ?? this.cfg.entry.timeoutSec * 1000 });
          return this.decision(sig, 'vetoed', ai.reason);
        }
        d.sizeMult = weight * ai.sizeMult;
        if (ai.leverage) d.leverage = ai.leverage;
        // A rule strategy is traded the way it was backtested and paper-tested: the AI approves and sizes it but does
        // not move its stop or target. Whale and news trades have no tested plan, so there it may.
        if (strat?.kind !== 'rule') {
          if (ai.stopPct) d.stopPct = clamp(ai.stopPct, sig.stopPct * 0.8, sig.stopPct * 2.5);
          if (ai.tpPct) d.tpPct = clamp(ai.tpPct, d.stopPct * 0.8, d.stopPct * 8);
        }
        d.note = `conf ${ai.confidence}: ${ai.reason}`;
      } catch (e) { log('ai', `decision call failed (${e.message}) — using the strategy's own parameters`, 'warn'); }
    }
    if (cal?.note) d.note = [d.note, cal.note].filter(Boolean).join(' · ');

    return this.enqueue(async () => {
      block = this.precheck(sig);
      if (block) return this.decision(sig, 'blocked', block);
      // News is the one case where seconds matter more than the fee: it always goes in at market.
      const useLimit = this.cfg.entry.mode === 'limit' && !sig.fast;
      const q = this.market.quote(sig.coin);
      const px = useLimit ? (sig.side === 'long' ? q.bid : q.ask) : this.market.price(sig.coin);
      const equity = await this.exchange.equity();
      let openNotional = 0, netNotional = 0;
      for (const b of this.book()) { openNotional += b.notional; netNotional += (b.side === 'long' ? 1 : -1) * b.notional; }
      const plan = this.risk.plan({ equity, asset, px, side: sig.side, stopPct: d.stopPct, tpPct: d.tpPct, leverage: d.leverage, sizeMult: d.sizeMult, openNotional, netNotional });
      if (!plan.ok) return this.decision(sig, 'rejected', plan.reason);
      const o = {
        coin: sig.coin, side: sig.side, strategy: sig.strategy, size: plan.size, leverage: plan.leverage, stopPct: plan.stopPct, tpPct: plan.tpPct, stopPx: plan.stopPx, tpPx: plan.tpPx,
        reason: sig.reason, note: d.note, maxHoldMs: sig.maxHoldMs ?? 12 * 3600e3, sourceWallet: sig.sourceWallet ?? null, confluence: sig.confluence ?? [],
      };

      if (useLimit) {
        try { const r = await this.exchange.placeLimit({ coin: o.coin, side: o.side, size: o.size, px, leverage: o.leverage, asset }); o.limitPx = r.px; o.oid = r.oid; }
        catch (e) { log('trade', `limit entry ${sig.coin} failed: ${e.message}`, 'warn'); return this.decision(sig, 'rejected', e.message); }
        const ttl = sig.entryTtlMs ?? this.cfg.entry.timeoutSec * 1000;
        o.placedAt = Date.now(); o.expiresAt = o.placedAt + ttl;
        this.state.pending[o.coin] = o; this.state.entryStats.placed++;
        this.save();
        this.decision(sig, 'resting', `limit at ${fmtPx(o.limitPx)}, waits up to ${fmtDur(ttl)} · ${o.leverage}x, $${Math.round(o.size * o.limitPx)}`);
        log('trade', `LIMIT ${o.side.toUpperCase()} ${o.coin} resting at ${fmtPx(o.limitPx)} for up to ${fmtDur(ttl)} · ${o.leverage}x · $${Math.round(o.size * o.limitPx)} notional · ${sig.strategy}${o.confluence.length ? ` (+${o.confluence.join(', ')})` : ''}${d.note ? ` · AI ${d.note}` : ''}`);
        return;
      }

      let fill;
      try { fill = await this.exchange.open({ coin: sig.coin, side: sig.side, size: plan.size, leverage: plan.leverage, stopPx: plan.stopPx, tpPx: plan.tpPx, asset }); }
      catch (e) { log('trade', `open ${sig.coin} failed: ${e.message}`, 'error'); return this.decision(sig, 'rejected', e.message); }
      await this.finalizeOpen(o, fill, 'market');
    }, sig.priority ?? 1);
  }

  /** A fill happened (market order, or a resting limit got hit): protect it, journal it, start managing it. */
  async finalizeOpen(o, fill, how) {
    const dir = o.side === 'long' ? 1 : -1;
    // Stop and target are anchored to the real fill price.
    let stop = fill.px * (1 - (dir * o.stopPct) / 100), tp = fill.px * (1 + (dir * o.tpPct) / 100);
    if (this.mode === 'paper' || how === 'limit') {
      try { await this.exchange.protect(o.coin, stop, tp); }
      catch (e) { log('trade', `${o.coin}: ${e.message}`, 'error'); return this.decision(o, 'rejected', e.message); }
    } else { stop = o.stopPx; tp = o.tpPx; } // a live market entry already placed both with the order
    const riskUsd = fill.size * fill.px * (o.stopPct / 100);
    const tradeId = this.journal.openTrade({ mode: this.mode, coin: o.coin, side: o.side, strategy: o.strategy, entry: fill.px, size: fill.size, leverage: o.leverage, stop, tp, riskUsd, reason: o.reason, ai: o.note });
    this.state.meta[o.coin] = {
      tradeId, coin: o.coin, side: o.side, strategy: o.strategy, entry: fill.px, size: fill.size, leverage: o.leverage, stopPct: o.stopPct, stop, tp, riskUsd, entryType: how,
      openedAt: Date.now(), maxHoldMs: o.maxHoldMs, sourceWallet: o.sourceWallet ?? null, peakR: 0, nowR: 0, reason: o.reason, ai: o.note,
    };
    if (how === 'limit') this.state.entryStats.filled++;
    this.save();
    this.decision(o, how === 'limit' ? 'filled' : 'opened', `${how === 'limit' ? 'limit filled, maker fee · ' : ''}${o.leverage}x, $${Math.round(fill.size * fill.px)} notional, risk $${riskUsd.toFixed(2)}`);
    log('trade', `OPEN ${o.side.toUpperCase()} ${o.coin} @ ${fmtPx(fill.px)} (${how === 'limit' ? 'limit fill, maker fee' : 'market'}) · ${o.leverage}x · $${Math.round(fill.size * fill.px)} notional · stop ${o.stopPct.toFixed(2)}% · target ${o.tpPct.toFixed(2)}% · risk $${riskUsd.toFixed(2)} · ${o.strategy}${o.confluence?.length ? ` (+${o.confluence.join(', ')})` : ''}${o.note ? ` · AI ${o.note}` : ''}`);
  }

  /** One look at a resting entry order: filled, gone, expired, or still waiting. */
  async checkPending(o) {
    const coin = o.coin;
    let r;
    try { r = await this.exchange.pollLimit(coin, o.oid); }
    catch (e) { if (Date.now() - (this.lastPollWarn || 0) > 60e3) { this.lastPollWarn = Date.now(); log('trade', `${coin}: could not check the entry order (${e.message})`, 'warn'); } return; }
    const drop = () => { delete this.state.pending[coin]; this.save(); };
    if (r.status === 'filled') {
      let fill = r;
      // On a real exchange a fill can be partial: take back whatever is left and work with what we got.
      if (this.mode !== 'paper') { try { fill = (await this.exchange.cancelLimit(coin, o.oid)) || r; } catch (e) { log('trade', `${coin}: cancel of the unfilled remainder failed (${e.message})`, 'warn'); } }
      drop();
      return this.finalizeOpen(o, fill, 'limit');
    }
    const miss = why => { this.state.entryStats.missed++; this.save(); this.decision(o, 'missed', why); log('trade', `MISSED ${o.side} ${coin}: ${why}`); };
    if (r.status === 'gone') { drop(); return miss(`the exchange cancelled the entry order (${r.why || 'unknown'})`); }
    // A resting order is exactly what a release spike fills at the worst price: pull it when the window opens.
    const halt = this.state.halted || this.state.dayHalted || this.state.manualPause || (this.calendar.hold() ? 'calendar' : null);
    if (Date.now() < o.expiresAt && !halt) return;
    let fill = null;
    try { fill = await this.exchange.cancelLimit(coin, o.oid); }
    catch (e) { log('trade', `${coin}: cancel failed (${e.message}) — trying again`, 'warn'); return; }
    drop();
    if (fill) return this.finalizeOpen(o, fill, 'limit');
    const dir = o.side === 'long' ? 1 : -1, px = this.market.price(coin);
    const ranPct = dir * (px / o.limitPx - 1) * 100;
    // Optional chase: only while the move is still young (less than half a stop away from where we wanted in).
    if (!halt && this.cfg.entry.onTimeout === 'market' && ranPct < o.stopPct / 2 && !this.risk.blocked(this.state, coin, this.book().length)) {
      const asset = this.market.assets.get(coin);
      const stopPx = px * (1 - (dir * o.stopPct) / 100), tpPx = px * (1 + (dir * o.tpPct) / 100);
      try {
        const f = await this.exchange.open({ coin, side: o.side, size: o.size, leverage: o.leverage, stopPx, tpPx, asset });
        this.state.entryStats.chased++;
        return this.finalizeOpen({ ...o, stopPx, tpPx }, f, 'market');
      } catch (e) { log('trade', `market fallback for ${coin} failed: ${e.message}`, 'warn'); }
    }
    miss(halt === 'calendar' ? `entry cancelled ahead of ${this.calendar.hold()?.label ?? 'a scheduled release'}` : halt ? 'entry cancelled because trading is paused' : `limit at ${fmtPx(o.limitPx)} not filled within ${fmtDur(o.expiresAt - o.placedAt)} (price is now ${ranPct >= 0 ? '+' : ''}${ranPct.toFixed(2)}% from it)`);
  }

  /** Pull a resting entry order (dashboard button, opposite signal, whale already out, close-all). */
  async cancelPending(coin, why) {
    const o = this.state.pending[coin];
    if (!o) return;
    let fill = null;
    try { fill = await this.exchange.cancelLimit(coin, o.oid); }
    catch (e) { return log('trade', `${coin}: cancel failed (${e.message})`, 'warn'); }
    delete this.state.pending[coin];
    this.save();
    if (fill) return this.finalizeOpen(o, fill, 'limit');
    this.state.entryStats.missed++;
    this.decision(o, 'cancelled', why);
    log('trade', `CANCELLED ${o.side} ${coin} entry order: ${why}`);
  }

  /** Everything the decision model gets to see about one candidate trade. */
  context(sig, asset, d) {
    const s = this.pool.get(sig.strategy);
    const bt = s?.backtest;
    const dayPnl = this.state.dayStartEquity ? round((this.equityNow / this.state.dayStartEquity - 1) * 100, 2) : 0;
    return {
      candidate: {
        coin: sig.coin, side: sig.side, strategy: sig.strategy, signal: sig.reason, signal_strength: round(sig.strength, 2),
        other_strategies_agreeing: sig.confluence?.length ? sig.confluence : undefined,
        proposed: { stop_pct: round(d.stopPct, 2), tp_pct: round(d.tpPct, 2), leverage: Math.min(d.leverage, asset.maxLeverage, this.cfg.risk.maxLeverage) },
        entry: this.cfg.entry.mode === 'limit' && !sig.fast ? 'resting limit order at the best bid/ask (maker fee); the trade only happens if price comes to it' : 'market order',
        strategy_record: { live_trades: s?.live.trades ?? 0, live_sum_R: s?.live.sumR ?? 0, last_results_R: s?.live.recent.slice(-8), paper_forward_test: this.forwardBrief(sig), backtest: bt ? { trades: bt.all.n, avgR: bt.all.avgR, win_pct: bt.all.winRate, out_of_sample_avgR: bt.oos.avgR } : undefined },
      },
      market: this.market.snapshot(sig.coin),
      btc: sig.coin === 'BTC' ? undefined : pick(this.market.snapshot('BTC'), ['ret_15m_pct', 'ret_1h_pct', 'ret_4h_pct', 'change_24h_pct', 'trend_1h_pct', 'rsi14_1h']),
      tracked_top_accounts: { ...this.wallets.positioning(sig.coin), recent_moves: this.wallets.events.filter(e => e.coin === sig.coin).slice(0, 5).map(e => ({ min_ago: Math.round((Date.now() - e.ts) / 60e3), action: e.action, side: e.side, usd_k: Math.round(e.deltaUsd / 1e3), account_pct: e.accountPct })) },
      recent_news: this.news.context(sig.coin),
      scheduled_macro_events: this.calendar.brief(),
      account: {
        equity: round(this.equityNow, 2), day_pnl_pct: dayPnl, open_positions: Object.values(this.state.meta).map(m => ({ coin: m.coin, side: m.side, strategy: m.strategy, open_R: round(m.nowR ?? 0, 2) })),
        resting_entry_orders: Object.values(this.state.pending).map(o => ({ coin: o.coin, side: o.side, strategy: o.strategy })),
        max_same_side_positions: this.cfg.risk.maxSameSidePositions,
        max_open_positions: this.cfg.risk.maxOpenPositions,
      },
      hard_limits: { max_leverage: Math.min(asset.maxLeverage, this.cfg.risk.maxLeverage), stop_pct_range: [this.cfg.risk.minStopPct, this.cfg.risk.maxStopPct], risk_per_trade_pct_of_equity: this.cfg.risk.riskPerTradePct },
    };
  }

  /** Paper record shown to the decision model: the strategy's own, or for a whale copy the account's. */
  forwardBrief(sig) {
    const f = sig.sourceWallet ? this.shadow.stat('wallet', sig.sourceWallet) : this.shadow.stat('strategy', sig.strategy);
    return f.n ? { paper_trades: f.n, avgR: f.avgR, last_results_R: f.recent.slice(-8) } : undefined;
  }

  // ------------------------------------------------------------------ closing
  async closePosition(coin, reason) {
    if (!this.state.meta[coin]) return;
    try { const res = await this.exchange.close(coin, reason); if (res) this.onClosed(res); }
    catch (e) { log('trade', `close ${coin} failed: ${e.message}`, 'error'); }
  }

  onClosed(c) {
    const m = this.state.meta[c.coin];
    if (!m) return;
    const r = m.riskUsd > 0 ? c.pnl / m.riskUsd : 0;
    this.journal.closeTrade(m.tradeId, { exit: c.px, pnl: c.pnl, r, fee: c.fee, reason: c.reason });
    this.pool.record(m.strategy, r, c.pnl);
    if (this.cfg.study?.enabled) this.state.snaps[m.tradeId] = { peakR: round(Math.max(m.peakR ?? 0, r), 2), troughR: round(Math.min(m.troughR ?? 0, r), 2), stopPct: m.stopPct, entryType: m.entryType };
    delete this.state.meta[c.coin];
    const pause = this.risk.onClose(this.state, c.coin, c.pnl);
    this.save();
    log('trade', `CLOSE ${m.side.toUpperCase()} ${c.coin} @ ${fmtPx(c.px)} · ${c.pnl >= 0 ? '+' : '−'}$${Math.abs(c.pnl).toFixed(2)} (${r >= 0 ? '+' : ''}${r.toFixed(2)}R) · ${c.reason} · ${m.strategy}`, c.reason === 'liquidation' ? 'error' : 'info');
    if (pause) log('risk', pause, 'warn');
  }

  async flatten(reason) {
    for (const coin of Object.keys(this.state.pending)) await this.cancelPending(coin, 'close-all');
    for (const coin of Object.keys(this.state.meta)) await this.closePosition(coin, reason);
  }

  // ------------------------------------------------------------------ periodic work
  async minute() {
    await this.market.refreshMeta().catch(e => log('market', `meta refresh: ${e.message}`, 'warn'));
    this.exchange.applyFunding();
    this.equityNow = await this.exchange.equity();
    this.journal.addEquity(this.mode, this.equityNow);
    this.calendarWatch();
    this.studyDue().catch(e => log('study', e.stack || e.message, 'error'));
    const trip = this.risk.update(this.state, this.equityNow);
    if (trip) {
      log('risk', `CIRCUIT BREAKER: ${trip.reason}${trip.flatten ? ' — closing all positions and halting. Resume from the dashboard.' : ' — no new entries until tomorrow (UTC).'}`, 'error');
      if (trip.flatten) await this.enqueue(() => this.flatten('max_drawdown'), 10);
    }
    this.save();
  }

  // ------------------------------------------------------------------ trade study
  /** Write the post-mortem of closed trades that are old enough to show what price did after the exit. */
  async studyDue() {
    const c = this.cfg.study;
    if (!c?.enabled || this.studyBusy || !this.ready) return 0;
    this.studyBusy = true;
    let done = 0;
    try {
      const due = this.journal.unstudied(this.mode, 30).filter(t => Date.now() - t.closed_at >= c.delayMin * 60e3);
      for (const t of due.slice(0, 3)) { await this.postmortem(t); done++; }
      const open = new Set(this.journal.unstudied(this.mode, 200).map(t => String(t.id)));
      for (const id of Object.keys(this.state.snaps)) if (!open.has(id)) delete this.state.snaps[id];
    } finally { this.studyBusy = false; }
    return done;
  }

  async postmortem(t) {
    const facts = tradeFacts({ trade: t, snap: this.state.snaps[t.id], market: this.market, news: this.news, calendar: this.calendar, afterMin: this.cfg.study.delayMin });
    const reading = diagnose(facts);
    let pm = { ...reading, lesson: null, avoid: null, improve: null }, by = 'rules';
    if (this.cfg.study.useAI && this.brain.enabled) {
      try { pm = await this.brain.postmortem(facts, reading); by = 'ai'; }
      catch (e) { log('study', `post-mortem by the AI failed (${e.message}) — keeping the rule-based reading`, 'warn'); }
    }
    this.journal.savePostmortem(t.id, this.mode, {
      coin: t.coin, side: t.side, strategy: t.strategy, r: round(t.r, 2), pnl: round(t.pnl, 2), exitReason: t.exit_reason, openedAt: t.opened_at, closedAt: t.closed_at, by, ...pm,
      facts: pick(facts, ['best_R_during', 'worst_R_during', 'after_exit', 'at_entry', 'btc_during', 'stop_pct', 'target_R', 'held_min', 'scheduled_releases_during']),
    });
    log('study', `${t.coin} ${t.side} ${t.r >= 0 ? '+' : ''}${round(t.r, 2)}R (${t.strategy}) — ${CAUSES[pm.cause] || pm.cause}: ${pm.what}`);
  }

  /** Turn the post-mortems into lessons, conditions to avoid and ideas for the researcher. */
  async studyNow(force = false) {
    const c = this.cfg.study;
    if (!c?.enabled || !this.brain.enabled || this.studying) return false;
    const posts = this.journal.postmortems(this.mode, 40);
    if (posts.length < (force ? Math.min(3, c.minTrades) : c.minTrades) || (!force && posts[0].tradeId === this.pool.lastReflectedTrade)) return false;
    this.studying = true;
    try {
      const t = tally(posts), bd = this.journal.breakdown(this.mode);
      const out = await this.brain.study({
        post_mortems: posts.map(p => ({ coin: p.coin, side: p.side, strategy: p.strategy, result_R: p.r, exit: p.exitReason, opened_utc: new Date(p.openedAt).toISOString().slice(0, 16), cause: p.cause, decision: p.quality, what_happened: p.what, lesson: p.lesson || undefined, avoid: p.avoid || undefined, improve: p.improve || undefined, ...pick(p.facts, ['best_R_during', 'worst_R_during', 'stop_pct', 'held_min']) })),
        totals: pick(t, ['n', 'wins', 'losses', 'sumR', 'sound', 'flawed', 'soundLosses']), why_by_cause: t.causes, why_by_strategy: t.strategies, patterns_from_counting: findings(posts),
        results: { by_strategy: this.journal.stats(this.mode).byStrategy, by_coin: bd.coin, by_side: bd.side, by_exit: bd.exit, by_hour_utc: bd.hour },
        vetoed_trades_on_paper: (v => (v.n ? { trades: v.n, avgR: v.avgR } : undefined))(this.shadow.stat('veto', 'all')),
      });
      this.pool.lessons = out.lessons;
      this.pool.study = { at: Date.now(), trades: posts.length, summary: out.summary, avoid: out.avoid, ideas: out.ideas };
      this.pool.lastReflectedTrade = posts[0].tradeId;
      this.pool.save();
      this.journal.event('study', this.pool.study);
      log('study', `reviewed ${posts.length} trades: ${out.lessons.length} lessons, ${out.avoid.length} things to avoid, ${out.ideas.length} ideas for the researcher — ${out.summary}`);
      return true;
    } catch (e) { log('study', `review failed: ${e.message}`, 'warn'); return false; }
    finally { this.studying = false; }
  }

  /** Say so in the log when a release window opens or closes. */
  calendarWatch() {
    const w = this.calendar.window(), was = this.calWindow;
    if (w && (!was || was.ts !== w.ts)) log('risk', `${w.label} at ${new Date(w.ts).toISOString().slice(11, 16)}Z — ${w.mode === 'block' ? 'no new entries (news trades excepted) and resting entry orders pulled' : `new entries at ×${this.cfg.calendar.sizeMult} size`} until ${new Date(w.until).toISOString().slice(11, 16)}Z`, 'warn');
    else if (!w && was) log('risk', `${was.label}: the release window is over — entries back to normal`);
    this.calWindow = w;
  }

  async review() {
    const metas = Object.values(this.state.meta);
    if (!metas.length || !this.brain.enabled) return;
    const ctx = {
      scheduled_macro_events: this.calendar.brief(Date.now(), 6, 60),
      positions: metas.map(m => ({
        coin: m.coin, side: m.side, strategy: m.strategy, entry_reason: m.reason, entry: m.entry, price: this.market.price(m.coin), stop: round(m.stop, 6), target: round(m.tp, 6),
        open_R: round(m.nowR ?? 0, 2), peak_R: round(m.peakR ?? 0, 2), held_min: Math.round((Date.now() - m.openedAt) / 60e3), max_hold_min: Math.round(m.maxHoldMs / 60e3),
        market: this.market.snapshot(m.coin), tracked_top_accounts: this.wallets.positioning(m.coin), recent_news: this.news.context(m.coin, 30, 4),
      })),
    };
    let acts;
    try { acts = await this.brain.review(ctx); } catch (e) { return log('ai', `position review failed: ${e.message}`, 'warn'); }
    for (const a of acts) {
      const m = this.state.meta[a.coin];
      if (!m || a.action === 'hold') continue;
      if (a.action === 'close') { log('ai', `review: close ${a.coin} — ${a.reason}`); await this.enqueue(() => this.closePosition(a.coin, 'ai_review'), 6); continue; }
      const dir = m.side === 'long' ? 1 : -1, px = this.market.price(a.coin);
      if (a.newStop && dir * (a.newStop - m.stop) > 0 && dir * (px - a.newStop) > px * 0.001) {
        await this.enqueue(async () => {
          if (!this.state.meta[a.coin]) return;
          try { await this.exchange.setStop(a.coin, a.newStop); m.stop = a.newStop; this.save(); log('ai', `review: ${a.coin} stop → ${fmtPx(a.newStop)} — ${a.reason}`); }
          catch (e) { log('trade', `${a.coin} stop update failed: ${e.message}`, 'warn'); }
        }, 6);
      }
    }
  }

  async evolveNow() {
    if (this.evolving) return;
    this.evolving = true;
    try {
      // Refresh the universe first so research runs on what is liquid now.
      const fresh = this.market.pickUniverse();
      for (const c of fresh) if (!this.market.universe.includes(c)) { try { this.market.candles.delete(`${c}:5m`); await this.market.track(c); } catch (e) { log('market', `track ${c}: ${e.message}`, 'warn'); } }
      this.market.universe = fresh.filter(c => ['5m', '15m', '1h'].every(tf => this.market.has(c, tf)));
      this.market.saveAllCaches();
      this.pool.lastEvolvedAt = Date.now();
      // The study first, so this round's researcher already sees its ideas.
      await this.studyNow();
      const lost = tally(this.journal.postmortems(this.mode, 60)).strategies.filter(x => x.losses).map(x => ({ strategy: x.strategy, losses: x.losses, causes: x.lossCauses }));
      await evolve({ pool: this.pool, market: this.market, brain: this.brain, cfg: this.cfg, journal: this.journal, shadow: this.shadow, lossCauses: lost.length ? lost : null });
    } finally { this.evolving = false; }
  }

  /** Between evolution rounds: promote a strategy as soon as its paper record qualifies, bench it as soon as it fails. */
  rerank() {
    if (this.evolving || !this.ready) return;
    this.labJudge();
    const fired = fireLosers(this.pool, this.cfg);
    if (fired.length) log('evolve', `fired for losing real money: ${fired.join(', ')}`, 'warn');
    const m = rank({ pool: this.pool, cfg: this.cfg, shadow: this.shadow });
    if (!m.promoted.length && !m.benched.length && !fired.length) return;
    this.pool.save();
    this.journal.event('rerank', { ...m, fired });
    if (!m.promoted.length && !m.benched.length) return;
    const why = id => { const f = forwardState(this.shadow, this.cfg, id); return f.state === 'off' ? id : `${id} (${f.avgR >= 0 ? '+' : ''}${f.avgR}R avg over ${f.n} paper trades)`; };
    log('evolve', `forward test:${m.promoted.length ? ` promoted ${m.promoted.map(why).join(', ')}` : ''}${m.benched.length ? ` benched ${m.benched.map(why).join(', ')}` : ''}`);
  }

  /** Build and screen a new batch of lab strategies, then fill the free paper-test slots with the best. */
  async labRound() {
    this.rerank(); // graduates and drops first, so their slots are free for this batch
    const r = await this.lab.round({ market: this.market, pool: this.pool, shadow: this.shadow });
    if (r && r.entered.length) this.journal.event('lab_round', { generated: r.generated, tested: r.tested, passed: r.passed, entered: r.entered, best: r.best });
    return r;
  }

  /** Graduate lab candidates with a convincing paper record into the pool; drop the losers. */
  labJudge() {
    const out = this.lab.judge({ pool: this.pool, shadow: this.shadow });
    for (const g of out.graduated) log('lab', `${g.id} graduated: ${g.why} after ${g.days} days — joins the strategy pool on probation`, 'warn');
    if (out.dropped.length) log('lab', `dropped ${out.dropped.length}: ${out.dropped.slice(0, 4).map(d => `${d.id} (${d.why})`).join('; ')}${out.dropped.length > 4 ? '…' : ''}`);
    if (out.graduated.length) this.journal.event('lab_graduate', { graduated: out.graduated });
    return out;
  }

  status() {
    const st = this.journal.stats(this.mode).total;
    const day = this.state.dayStartEquity ? (this.equityNow / this.state.dayStartEquity - 1) * 100 : 0;
    const pos = Object.values(this.state.meta).map(m => `${m.coin} ${m.side} ${(m.nowR ?? 0) >= 0 ? '+' : ''}${(m.nowR ?? 0).toFixed(1)}R`).join(', ') || 'none';
    log('status', `equity $${this.equityNow.toFixed(2)} (day ${day >= 0 ? '+' : ''}${day.toFixed(2)}%) · positions: ${pos} · closed trades ${st.n} (${st.wins ?? 0} wins, ${st.pnl >= 0 ? '+' : ''}$${st.pnl}) · news seen ${this.news.stats.received} · whales ${this.wallets.state.size}/${this.wallets.wallets.length} · AI $${this.llm.usage.usd.toFixed(3)} today`);
  }

  // ------------------------------------------------------------------ dashboard
  snapshot() {
    const now = Date.now(), cfg = this.cfg;
    const ex = this.exchange?.positions();
    let openNotional = 0, marginUsed = 0, openRisk = 0;
    const positions = Object.values(this.state.meta).map(m => {
      const px = this.market.price(m.coin) || m.entry, dir = m.side === 'long' ? 1 : -1;
      const notional = m.size * px, margin = (m.size * m.entry) / m.leverage;
      openNotional += notional; marginUsed += margin;
      openRisk += Math.max(0, dir * (m.entry - m.stop) * m.size);
      return {
        coin: m.coin, side: m.side, strategy: m.strategy, leverage: m.leverage, entry: m.entry, price: px, stop: m.stop, tp: m.tp, liq: ex?.get(m.coin)?.liqPx ?? null,
        size: m.size, notional: round(notional, 0), margin: round(margin, 2), pnl: round(dir * (px - m.entry) * m.size, 2), r: round(m.nowR ?? 0, 2), peakR: round(m.peakR ?? 0, 2),
        riskUsd: round(m.riskUsd, 2), stopPct: round(m.stopPct, 2), openedAt: m.openedAt, maxHoldMs: m.maxHoldMs, reason: m.reason, ai: m.ai, sourceWallet: m.sourceWallet,
        tradeId: m.tradeId, entryType: m.entryType ?? 'market',
      };
    });
    const pending = Object.values(this.state.pending).map(o => {
      const q = this.market.quote(o.coin);
      return { coin: o.coin, side: o.side, strategy: o.strategy, limitPx: o.limitPx, price: q.mid || o.limitPx, awayPct: q.mid ? round((q.mid / o.limitPx - 1) * 100, 3) : 0, size: o.size, leverage: o.leverage, notional: round(o.size * o.limitPx, 0), stopPct: round(o.stopPct, 2), tpPct: round(o.tpPct, 2), placedAt: o.placedAt, expiresAt: o.expiresAt, reason: o.reason, ai: o.note };
    });
    const ex2 = { longs: 0, shorts: 0, longUsd: 0, shortUsd: 0 };
    for (const b of this.book()) { if (b.side === 'long') { ex2.longs++; ex2.longUsd += b.notional; } else { ex2.shorts++; ex2.shortUsd += b.notional; } }
    const fwd = id => { const f = forwardState(this.shadow, cfg, id); return { state: f.state, n: f.n, total: f.total ?? 0, wins: f.wins ?? 0, avgR: f.avgR, sumR: f.sumR, missed: f.missed ?? 0, need: f.need, recent: (f.recent || []).slice(-20) }; };
    const eq = this.equityNow;
    return {
      mode: this.mode, startedAt: this.startedAt, now, ready: this.ready,
      equity: round(eq, 2), dayStartEquity: round(this.state.dayStartEquity, 2), peakEquity: round(this.state.peakEquity, 2), startingEquity: this.mode === 'paper' ? cfg.paper.startingEquity : null,
      halted: this.state.halted, dayHalted: this.state.dayHalted, manualPause: this.state.manualPause, pausedUntil: this.state.pausedUntil > now ? this.state.pausedUntil : 0,
      doing: {
        queue: this.jobs.length, working: this.working, evolving: !!this.evolving, aiBusy: this.llm.inFlight, newsInFlight: this.newsInFlight,
        nextBarAt: this.nextBarAt, lastScan: this.lastScan, lastTickAt: this.lastTick || 0,
        nextReviewAt: cfg.ai.reviewMinutes > 0 ? this.lastReviewAt + cfg.ai.reviewMinutes * 60e3 : 0, nextAccountingAt: this.sched.accounting?.next ?? 0,
        nextEvolveAt: cfg.evolution.enabled && this.pool.lastEvolvedAt ? this.pool.lastEvolvedAt + cfg.evolution.everyHours * 3600e3 : 0,
      },
      health: {
        exchange: { up: this.ws.ws?.readyState === 1, lastMsgAt: this.ws.lastMsg, subs: this.ws.subs.size, testnet: this.mode === 'testnet' },
        news: { enabled: cfg.news.enabled, pushUp: !!this.news.toaUp, received: this.news.stats.received, lastItemAt: this.news.lastItemAt, channels: this.news.stats.sources, sources: this.news.health },
        wallets: { enabled: cfg.wallets.enabled, following: this.wallets.wallets.length, loaded: this.wallets.state.size, lastPollAt: Math.max(0, ...[...this.wallets.state.values()].map(v => v.at || 0)), stream: this.wallets.streamStats() },
      },
      ai: {
        enabled: this.llm.hasKey, usdToday: this.llm.usage.usd, callsToday: this.llm.usage.calls, usdTotal: this.llm.usage.totalUsd || 0, callsTotal: this.llm.usage.totalCalls || 0, budget: cfg.ai.dailyBudgetUsd,
        failures: this.llm.failures, models: pick(cfg.ai, ['fastModel', 'decisionModel', 'evolutionModel']), settings: pick(cfg.ai, ['minConfidence', 'approveTrades', 'reviewMinutes']), calls: this.llm.calls.slice(0, 50),
      },
      risk: {
        limits: cfg.risk, lossStreak: this.state.lossStreak || 0, openNotional: round(openNotional, 0), marginUsed: round(marginUsed, 2), openRisk: round(openRisk, 2),
        cooldowns: Object.entries(this.state.cooldowns || {}).filter(([, t]) => t > now).map(([coin, until]) => ({ coin, until })),
        exposure: { longs: ex2.longs, shorts: ex2.shorts, longUsd: round(ex2.longUsd, 0), shortUsd: round(ex2.shortUsd, 0), netUsd: round(ex2.longUsd - ex2.shortUsd, 0) },
      },
      positions, pending,
      entry: { mode: cfg.entry.mode, timeoutSec: cfg.entry.timeoutSec, onTimeout: cfg.entry.onTimeout, stats: this.state.entryStats, costs: roundTrip(cfg), marketCosts: roundTrip({ ...cfg, entry: { mode: 'market' } }) },
      breakdown: this.breakdown(),
      shadow: { ...this.shadow.view(), veto: this.shadow.stat('veto', 'all') },
      lab: this.lab.view(this.shadow),
      calendar: this.calendar.view(),
      study: (posts => ({
        enabled: !!cfg.study?.enabled, useAI: !!cfg.study?.useAI && this.llm.hasKey, delayMin: cfg.study?.delayMin ?? 30, minTrades: cfg.study?.minTrades ?? 5, busy: !!this.studying,
        waiting: this.journal.unstudied(this.mode, 200).length, posts: posts.slice(0, 60), tally: tally(posts), findings: findings(posts), conclusions: this.pool.study || null, causes: CAUSES, remedies: REMEDY,
      }))(this.journal.postmortems(this.mode, 120)),
      backup: backupStatus(),
      stats: this.journal.stats(this.mode),
      trades: this.journal.closedTrades(this.mode, 80),
      strategies: this.pool.items.filter(s => s.status !== 'retired').map(s => ({
        id: s.id, kind: s.kind, status: s.status, origin: s.origin, parent: s.parent ?? null, generation: s.generation ?? null, createdAt: s.createdAt, timeframe: s.timeframe, description: s.description,
        rules: s.kind === 'rule' ? pick(s, ['long', 'short', 'stopAtr', 'tpAtr', 'maxHoldBars', 'leverage']) : null, weight: this.pool.weight(s.id), live: s.live,
        forward: s.kind === 'rule' ? fwd(s.id) : null, unproven: !!s.unproven,
        probation: !!s.probation && s.live.trades < (cfg.lab?.probationTrades ?? 5), lab: s.lab ?? null,
        backtest: s.backtest ? { days: s.backtest.days, fillPct: s.backtest.fillPct ?? null, n: s.backtest.all.n, avgR: s.backtest.all.avgR, sumR: s.backtest.all.sumR, win: s.backtest.all.winRate, maxDdR: s.backtest.all.maxDdR, isAvgR: s.backtest.is.avgR, oosAvgR: s.backtest.oos.avgR, robust: robust(s.backtest) } : null,
      })),
      retired: this.pool.items.filter(s => s.status === 'retired').slice(-12).reverse().map(s => ({ id: s.id, why: s.retiredWhy, at: s.retiredAt, live: s.live })),
      generation: this.pool.generation, lastEvolvedAt: this.pool.lastEvolvedAt, evolution: this.pool.history.slice(-8).reverse(), lessons: this.pool.lessons, evolutionCfg: cfg.evolution,
      decisions: this.decisions.slice(0, 80),
      news: this.news.recent.slice(0, 60).map(n => ({ ts: n.ts, source: n.source, channel: n.channel, text: n.text.slice(0, 320), url: n.url, coins: n.coins, macro: n.macro, fresh: n.fresh, ageSec: n.ageSec, verdict: n.verdict })),
      newsCfg: pick(cfg.news, ['maxAgeSec', 'minScore', 'tradeWithoutAI']),
      whales: {
        following: this.wallets.wallets.length, events: this.wallets.events.slice(0, 60), book: this.wallets.book(14), cfg: pick(cfg.wallets, ['minNotionalUsd', 'minAccountPct', 'copyExits', 'pollSeconds', 'copyScore']), stream: this.wallets.streamStats(),
        top: this.wallets.wallets.map(w => {
          const st = this.wallets.state.get(w.address);
          return {
            address: w.address, label: w.label, score: w.score, accountValue: Math.round(st?.accountValue || w.accountValue || 0), monthRoi: w.monthRoi ?? null, weekRoi: w.weekRoi ?? null, monthPnl: w.monthPnl ?? null, polledAt: st?.at ?? 0,
            copy: this.wallets.copy(w.address), live: !!this.wallets.streams.get(w.address)?.ackAt, fills: this.wallets.streams.get(w.address)?.fills ?? 0,
            positions: st ? [...st.positions].map(([coin, p]) => ({ coin, side: p.szi > 0 ? 'long' : 'short', usd: Math.round(p.usd), lev: p.lev, upnl: Math.round(p.upnl || 0) })).filter(p => p.usd >= 1).sort((a, b) => b.usd - a.usd).slice(0, 8) : [],
          };
        }),
      },
      universe: this.market.universe.map(c => {
        const m = pick(this.market.snapshot(c), ['coin', 'price', 'max_leverage', 'change_24h_pct', 'ret_5m_pct', 'ret_1h_pct', 'ret_4h_pct', 'rsi14_1h', 'atr_5m_pct', 'trend_1h_pct', 'funding_apr_pct', 'open_interest_usd_m', 'volume_24h_usd_m']);
        if (!m) return null;
        const w = this.wallets.positioning(c);
        return { ...m, whalesLong: w.longs, whalesShort: w.shorts, spark: (this.market.candles.get(`${c}:5m`) || []).slice(-60).map(b => b.c) };
      }).filter(Boolean),
      regime: this.ready ? this.market.regime() : null,
      settings: { universe: cfg.universe, paper: this.mode === 'paper' ? cfg.paper : undefined },
      logs: logBuffer.slice(-400),
    };
  }

  /** Equity history for the dashboard chart, thinned to at most ~500 points. */
  equityHistory(hours) {
    const rows = this.journal.equitySince(this.mode, hours > 0 ? Date.now() - hours * 3600e3 : 0);
    const step = Math.ceil(rows.length / 500);
    const out = step > 1 ? rows.filter((_, i) => i % step === 0 || i === rows.length - 1) : rows;
    return out.map(r => ({ ts: r.ts, equity: round(r.equity, 2) }));
  }

  /** Closed-trade results sliced by coin, hour of day, exit reason and side (recomputed at most every 20s). */
  breakdown() {
    if (!this.breakdownCache || Date.now() - this.breakdownCache.at > 20e3) this.breakdownCache = { at: Date.now(), data: this.journal.breakdown(this.mode) };
    return this.breakdownCache.data;
  }

  /** Candles around one trade plus its entry / stop / target / exit levels, for the chart on the dashboard. */
  async tradeChart({ id, coin }) {
    let t = id ? this.journal.trade(id) : null;
    if (!t && coin && this.state.meta[coin]) t = this.journal.trade(this.state.meta[coin].tradeId);
    if (!t || t.mode !== this.mode) return null;
    const m = t.closed_at ? null : this.state.meta[t.coin];
    const end = t.closed_at ?? Date.now(), dur = end - t.opened_at;
    const tf = dur <= 10 * 3600e3 ? '5m' : dur <= 40 * 3600e3 ? '15m' : '1h';
    const ms = TIMEFRAMES[tf];
    const from = t.opened_at - 45 * ms, to = Math.min(Date.now(), end + 18 * ms);
    let bars = (this.market.candles.get(`${t.coin}:${tf}`) || []).filter(b => b.t >= from && b.t <= to);
    if (!bars.length || bars[0].t > from + ms) { try { bars = await this.info.candlesRange(t.coin, tf, from, to); } catch (e) { log('dash', `chart candles ${t.coin}: ${e.message}`, 'warn'); } }
    return {
      tf, candles: bars.slice(-600).map(b => [b.t, b.o, b.h, b.l, b.c]),
      trade: {
        id: t.id, coin: t.coin, side: t.side, strategy: t.strategy, leverage: t.leverage, entry: t.entry, stop: t.stop, tp: t.tp, exit: t.exit ?? null, openedAt: t.opened_at, closedAt: t.closed_at ?? null,
        pnl: t.pnl ?? null, r: t.r ?? null, fee: t.fee ?? null, exitReason: t.exit_reason ?? null, reason: t.reason, ai: t.ai, stopNow: m?.stop ?? null, tpNow: m?.tp ?? null, price: this.market.price(t.coin),
      },
      post: t.closed_at ? this.journal.postmortem(t.id) : null,
    };
  }

  /** Everything worth keeping, as one JSON document (downloaded from the dashboard). Contains no keys or passwords. */
  exportData() {
    const eq = this.journal.equitySince(this.mode, 0);
    const step = Math.ceil(eq.length / 5000);
    return {
      exportedAt: new Date().toISOString(), mode: this.mode, equity: round(this.equityNow, 2),
      trades: this.journal.trades(this.mode, 100000), equityCurve: (step > 1 ? eq.filter((_, i) => i % step === 0) : eq).map(r => [r.ts, round(r.equity, 2)]),
      strategies: { generation: this.pool.generation, lessons: this.pool.lessons, items: this.pool.items, history: this.pool.history },
      paperTests: { stats: this.shadow.stats, closed: this.shadow.closed }, lab: { stats: this.lab.stats, candidates: this.lab.candidates, graduates: this.lab.graduates, dropped: this.lab.dropped }, postMortems: this.journal.postmortems(this.mode, 100000), study: this.pool.study, followedAccounts: this.wallets.wallets, state: this.state, settingsOverrides: readJson('settings.json', {}),
    };
  }

  /** A setting was changed on the dashboard. The config object is shared, so most things just pick it up. */
  onSettings(changed) {
    if (changed.some(k => k.startsWith('evolution.') || k.startsWith('lab.') || k === 'risk.provenOnly')) this.rerank();
    this.breakdownCache = null;
  }

  /** Dashboard buttons. */
  async command(cmd, arg) {
    if (cmd === 'pause') { this.state.manualPause = true; log('engine', 'entries paused from dashboard', 'warn'); }
    else if (cmd === 'resume') { this.state.manualPause = false; this.state.pausedUntil = 0; this.state.dayHalted = false; if (this.state.halted) { this.state.halted = null; this.state.peakEquity = this.equityNow; } log('engine', 'entries resumed from dashboard'); }
    else if (cmd === 'flatten') { log('engine', 'closing all positions (dashboard)', 'warn'); await this.enqueue(() => this.flatten('manual'), 10); }
    else if (cmd === 'cancel') { if (!this.state.pending[arg]) return false; await this.enqueue(() => this.cancelPending(arg, 'cancelled from the dashboard'), 10); }
    else if (cmd === 'backup') { runBackup(this.journal, { ...this.cfg.backup, force: true }); }
    else if (cmd === 'close') { if (!this.state.meta[arg]) return false; log('engine', `closing ${arg} (dashboard)`, 'warn'); await this.enqueue(() => this.closePosition(arg, 'manual'), 10); }
    else if (cmd === 'labround') { if (!this.cfg.lab?.enabled || this.lab.running) return false; this.lab.lastRoundAt = 0; this.labRound().catch(e => log('lab', e.stack || e.message, 'error')); }
    else if (cmd === 'study') { if (!this.cfg.study?.enabled) return false; this.studyDue().then(() => this.studyNow(true)).catch(e => log('study', e.stack || e.message, 'error')); }
    else if (cmd === 'evolve') { this.evolveNow().catch(e => log('evolve', e.message, 'error')); }
    else return false;
    this.save();
    return true;
  }
}

function fmtDur(ms) { const s = Math.round(ms / 1000); return s < 120 ? `${s}s` : s < 7200 ? `${Math.round(s / 60)} min` : `${round(s / 3600, 1)} h`; }
function fmtPx(p) { return p >= 1000 ? p.toFixed(1) : p >= 1 ? p.toFixed(3) : p.toPrecision(4); }
