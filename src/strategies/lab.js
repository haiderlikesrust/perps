import { readJson, writeJson, round, log } from '../util.js';
import { validateGenome, fingerprint, TFS } from './dsl.js';
import { backtest, buildSeries } from './backtest.js';

const FILE = 'lab.json';
const rnd = (a, b) => a + Math.random() * (b - a);
const pickOne = a => a[Math.floor(Math.random() * a.length)];
const r2 = x => Math.round(x * 100) / 100;
const yieldLoop = () => new Promise(r => setImmediate(r));

/**
 * The strategy lab: a factory that keeps inventing rule strategies, far more than the AI researcher could, for free.
 *
 *   1. generate   hundreds of genomes per round: random combinations of building blocks (one entry trigger plus up to
 *                 three filters), mutations of what is working, and crosses between two parents
 *   2. screen     each one is backtested with the live entry rule and fees; only a few percent survive
 *   3. paper      survivors trade on paper against live prices, dozens side by side, with no money involved
 *   4. graduate   a candidate whose paper record is clearly profitable joins the real strategy pool — with its paper
 *                 record — where the usual ranking decides whether it gets real money. Losers are thrown away and
 *                 their slot goes to the next candidate.
 *
 * The danger of testing this many ideas is luck: try 1000 coin-flips and some look like geniuses. Three things guard
 * against it: the backtest must be profitable on two separate periods, the paper test happens on prices nobody had
 * seen when the strategy was built, and graduation needs a statistically clear paper result (a t-score), not just a
 * positive one. A graduate then starts on probation at reduced size.
 */

// ---------------------------------------------------------------------------------------------------- building blocks
// Every block makes a mirrored pair: [condition for longs, condition for shorts].
const mirror = (f, opL, opS, v) => [[f, opL, v], [f, opS, typeof v === 'number' ? r2(-v) : v]];
const TRIGGERS = [
  // --- breakout / momentum
  { fam: 'breakout20', label: '20-bar breakout', make: () => [['close', '>', 'donch_hi20'], ['close', '<', 'donch_lo20']] },
  { fam: 'breakout55', label: '55-bar breakout', make: () => [['close', '>', 'donch_hi55'], ['close', '<', 'donch_lo55']] },
  { fam: 'ema9x21', label: 'EMA 9/21 cross', make: () => [['ema9', 'cross_above', 'ema21'], ['ema9', 'cross_below', 'ema21']] },
  { fam: 'ema21x50', label: 'EMA 21/50 cross', make: () => [['ema21', 'cross_above', 'ema50'], ['ema21', 'cross_below', 'ema50']] },
  { fam: 'px_x_ema21', label: 'price crossing EMA 21', make: () => [['close', 'cross_above', 'ema21'], ['close', 'cross_below', 'ema21']] },
  { fam: 'px_x_ema50', label: 'price crossing EMA 50', make: () => [['close', 'cross_above', 'ema50'], ['close', 'cross_below', 'ema50']] },
  { fam: 'macd_zero', label: 'MACD histogram crossing zero', make: () => [['macd_hist', 'cross_above', 0], ['macd_hist', 'cross_below', 0]] },
  { fam: 'impulse', label: '3-bar impulse', make: () => mirror('ret3', '>', '<', r2(rnd(0.4, 1.6))) },
  { fam: 'big_bar', label: 'one large candle', make: () => mirror('body_pct', '>', '<', r2(rnd(0.3, 1.2))) },
  { fam: 'rsi_mom', label: 'RSI pushing through the middle', make: () => { const x = Math.round(rnd(50, 60)); return [['rsi14', 'cross_above', x], ['rsi14', 'cross_below', 100 - x]]; } },
  // --- mean reversion
  { fam: 'rsi14_dip', label: 'RSI(14) stretched', make: () => { const x = Math.round(rnd(22, 38)); return [['rsi14', '<', x], ['rsi14', '>', 100 - x]]; } },
  { fam: 'rsi7_dip', label: 'RSI(7) stretched', make: () => { const x = Math.round(rnd(10, 28)); return [['rsi7', '<', x], ['rsi7', '>', 100 - x]]; } },
  { fam: 'band_fade', label: 'outside the Bollinger band', make: () => { const x = r2(rnd(1.8, 3)); return [['bb_z', '<', -x], ['bb_z', '>', x]]; } },
  { fam: 'range_edge', label: 'at the edge of the 50-bar range', make: () => { const x = r2(rnd(0.04, 0.2)); return [['range_pos', '<', x], ['range_pos', '>', r2(1 - x)]]; } },
  { fam: 'flush', label: '12-bar flush', make: () => { const x = r2(rnd(1, 4)); return [['ret12', '<', -x], ['ret12', '>', x]]; } },
  { fam: 'rsi_recover', label: 'RSI turning back from an extreme', make: () => { const x = Math.round(rnd(25, 35)); return [['rsi14', 'cross_above', x], ['rsi14', 'cross_below', 100 - x]]; } },
  { fam: 'band_reentry', label: 'coming back inside the band', make: () => { const x = r2(rnd(1.6, 2.4)); return [['bb_z', 'cross_above', -x], ['bb_z', 'cross_below', x]]; } },
];
const FILTERS = [
  { fam: 'trend_with', label: 'with the trend', make: () => mirror('trend', '>', '<', r2(rnd(0, 0.6))) },
  { fam: 'trend_ok', label: 'no strong trend against it', make: () => { const x = r2(rnd(0.2, 0.8)); return [['trend', '>', -x], ['trend', '<', x]]; } },
  { fam: 'ema200', label: 'right side of EMA 200', make: () => [['close', '>', 'ema200'], ['close', '<', 'ema200']] },
  { fam: 'stack', label: 'fast averages aligned', make: () => [['ema21', '>', 'ema50'], ['ema21', '<', 'ema50']] },
  { fam: 'slow_stack', label: 'slow averages aligned', make: () => [['ema50', '>', 'ema200'], ['ema50', '<', 'ema200']] },
  { fam: 'mom48', label: '48-bar momentum', make: () => mirror('ret48', '>', '<', r2(rnd(0, 3))) },
  { fam: 'mom12', label: '12-bar momentum', make: () => mirror('ret12', '>', '<', r2(rnd(0, 1.5))) },
  { fam: 'vol_spike', label: 'volume spike', make: () => { const c = ['vol_z', '>', r2(rnd(0.5, 2.5))]; return [c, c]; } },
  { fam: 'vol_quiet', label: 'quiet volume', make: () => { const c = ['vol_z', '<', r2(rnd(0.3, 1))]; return [c, c]; } },
  { fam: 'volatile', label: 'market is moving', make: () => { const c = ['atr_pct', '>', r2(rnd(0.15, 0.6))]; return [c, c]; } },
  { fam: 'calm', label: 'market is calm', make: () => { const c = ['atr_pct', '<', r2(rnd(0.3, 0.9))]; return [c, c]; } },
  { fam: 'room', label: 'not already stretched', make: () => { const x = Math.round(rnd(65, 80)); return [['rsi14', '<', x], ['rsi14', '>', 100 - x]]; } },
  { fam: 'range_side', label: 'right half of the range', make: () => { const x = r2(rnd(0.5, 0.8)); return [['range_pos', '>', x], ['range_pos', '<', r2(1 - x)]]; } },
  { fam: 'macd_side', label: 'MACD agrees', make: () => [['macd_hist', '>', 0], ['macd_hist', '<', 0]] },
];
export const BLOCKS = { triggers: TRIGGERS.length, filters: FILTERS.length };
const HOLD = { '5m': [12, 96], '15m': [8, 64], '1h': [6, 36] };
const tag = () => Math.random().toString(36).slice(2, 6);

/** One random genome built from the blocks above. */
export function randomGenome() {
  const trig = pickOne(TRIGGERS), tf = pickOne(TFS);
  const k = pickOne([0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3]);
  const filters = [...FILTERS].sort(() => Math.random() - 0.5).slice(0, k);
  const pairs = [trig.make(), ...filters.map(f => f.make())];
  const stopAtr = round(rnd(1, 3), 1), rr = rnd(1.2, 3.5);
  return {
    name: `lab_${trig.fam}_${tf}_${tag()}`, timeframe: tf,
    description: `Lab-built: ${trig.label}${filters.length ? `, ${filters.map(f => f.label).join(', ')}` : ''}.`,
    long: pairs.map(p => p[0]), short: pairs.map(p => p[1]),
    stopAtr, tpAtr: round(Math.min(15, stopAtr * rr), 1), maxHoldBars: Math.round(rnd(...HOLD[tf])), leverage: pickOne([10, 15, 20]),
  };
}

const baseName = n => String(n).replace(/^lab_/, '').replace(/_(m|x)?[a-z0-9]{4}$/, '').slice(0, 26);

/** A parent with its numbers nudged. */
export function mutateGenome(g) {
  const j = (x, amt) => r2(x * (1 + (Math.random() * 2 - 1) * amt));
  const conds = cs => cs.map(([l, op, r]) => [l, op, typeof r === 'number' && r !== 0 && Math.random() < 0.7 ? j(r, 0.25) : r]);
  // Nudge long and short the same way so the strategy stays symmetric when the parent was.
  const long = conds(g.long);
  const short = g.short.map(([l, op, r], i) => { const L = g.long[i], NL = long[i]; return L && typeof r === 'number' && typeof L[2] === 'number' && L[2] !== 0 && L[0] === l ? [l, op, r2(r * (NL[2] / L[2]))] : [l, op, r]; });
  return {
    name: `lab_${baseName(g.name)}_m${tag()}`, description: g.description, timeframe: Math.random() < 0.2 ? pickOne(TFS) : g.timeframe,
    long, short, stopAtr: round(j(g.stopAtr, 0.25), 1), tpAtr: round(j(g.tpAtr, 0.3), 1), maxHoldBars: Math.round(j(g.maxHoldBars, 0.35)), leverage: g.leverage,
  };
}

/** The entry trigger of one parent with the filters of another. */
export function crossGenomes(a, b) {
  if (a.long.length !== a.short.length || b.long.length !== b.short.length || !a.long.length || b.long.length < 2) return null;
  const key = c => `${c[0]} ${c[1]}`;
  const extraL = [], extraS = [];
  b.long.forEach((c, i) => { if (i > 0 && key(c) !== key(a.long[0]) && extraL.length < 3) { extraL.push(c); extraS.push(b.short[i]); } });
  if (!extraL.length) return null;
  return {
    name: `lab_${baseName(a.name).slice(0, 14)}_x${tag()}`, description: `Lab cross of ${a.name} (entry) and ${b.name} (filters).`, timeframe: a.timeframe,
    long: [a.long[0], ...extraL], short: [a.short[0], ...extraS],
    stopAtr: a.stopAtr, tpAtr: b.tpAtr >= a.stopAtr ? b.tpAtr : a.tpAtr, maxHoldBars: a.maxHoldBars, leverage: a.leverage,
  };
}

const robustOf = bt => (bt && bt.all.n ? Math.min(bt.is.avgR, bt.oos.avgR) * Math.sqrt(bt.all.n) : -99);
const familyOf = g => `${g.timeframe}:${(g.long[0] || g.short[0] || []).slice(0, 2).join(' ')}`;
const genomeOf = c => ({ name: c.name, description: c.description, timeframe: c.timeframe, long: c.long, short: c.short, stopAtr: c.stopAtr, tpAtr: c.tpAtr, maxHoldBars: c.maxHoldBars, leverage: c.leverage });
const blank = () => ({ rounds: 0, generated: 0, tested: 0, passed: 0, entered: 0, graduated: 0, culled: 0 });

export class StrategyLab {
  constructor(cfg) {
    this.cfg = cfg;
    const st = readJson(FILE, null);
    this.candidates = st?.candidates ?? [];
    this.stats = { ...blank(), ...(st?.stats ?? {}) };
    this.graduates = st?.graduates ?? [];
    this.dropped = st?.dropped ?? [];
    this.rounds = st?.rounds ?? [];
    this.lastRoundAt = st?.lastRoundAt ?? 0;
    this.tried = new Set(this.candidates.map(fingerprint));
    this.running = false;
  }

  get conf() { return this.cfg.lab; }
  save() { writeJson(FILE, { lastRoundAt: this.lastRoundAt, stats: this.stats, candidates: this.candidates, graduates: this.graduates.slice(0, 40), dropped: this.dropped.slice(0, 40), rounds: this.rounds.slice(0, 20) }); }
  get(id) { return this.candidates.find(c => c.id === id); }
  due() { return !!this.conf?.enabled && !this.running && Date.now() - this.lastRoundAt >= this.conf.everyMinutes * 60e3; }

  /** Does a backtest earn a place in the paper test? Stricter than the pool's own bar, because so many are tried. */
  passes(bt) {
    const e = this.cfg.evolution, l = this.conf;
    return !!bt && bt.all.n >= e.minTrades && bt.is.avgR > 0 && bt.oos.avgR >= Math.max(e.minOosAvgR, 0) && bt.oos.n >= Math.max(5, Math.floor(e.minTrades / 4)) && bt.all.t >= l.minBacktestT && bt.oos.t >= l.minBacktestT / 3;
  }

  /**
   * One round: build a batch, backtest all of it, and put the best survivors into the free paper-test slots.
   * Runs in slices so the trading loop is never held up for more than a few milliseconds.
   */
  async round({ market, pool, shadow }) {
    const l = this.conf;
    if (!l?.enabled || this.running) return null;
    this.running = true;
    const t0 = Date.now();
    const report = { at: t0, generated: 0, tested: 0, passed: 0, entered: [], free: Math.max(0, l.maxPaper - this.candidates.length), best: null, ms: 0 };
    try {
      this.lastRoundAt = t0;
      if (report.free > 0) {
        const cache = {}, series = tf => (cache[tf] ??= buildSeries(market, tf));
        // Parents: what is winning on paper in the lab, plus the strategies trading for real.
        const paperGood = this.candidates.map(c => ({ c, st: shadow.full('lab', c.id) })).filter(x => x.st.n >= 5 && x.st.avgR > 0).sort((a, b) => b.st.t - a.st.t).slice(0, 8).map(x => x.c);
        const parents = [...paperGood, ...pool.rules('active')];
        const have = new Set([...this.candidates.map(fingerprint), ...pool.rules().map(fingerprint)]);
        const survivors = [];
        for (let i = 0; i < l.batchSize; i++) {
          const roll = Math.random();
          let raw = null, origin = 'random', parent = null;
          if (parents.length && roll < 0.25) { const p = pickOne(parents); raw = mutateGenome(p); origin = 'mutation'; parent = p.id; }
          else if (parents.length > 1 && roll < 0.4) { const a = pickOne(parents), b = pickOne(parents); raw = a !== b ? crossGenomes(a, b) : null; origin = 'cross'; parent = raw ? `${a.id} × ${b.id}` : null; }
          if (!raw) { raw = randomGenome(); origin = 'random'; parent = null; }
          report.generated++;
          const v = validateGenome(raw);
          if (!v.ok) continue;
          const fp = fingerprint(v.genome);
          if (have.has(fp) || this.tried.has(fp)) continue;
          this.tried.add(fp);
          const s = series(v.genome.timeframe);
          if (!s.size) continue;
          const bt = backtest(v.genome, s, this.cfg);
          report.tested++;
          if (this.passes(bt)) survivors.push({ genome: v.genome, bt, origin, parent, score: robustOf(bt) });
          if (i % 12 === 11) await yieldLoop();
        }
        if (this.tried.size > 60000) this.tried = new Set(this.candidates.map(fingerprint));
        report.passed = survivors.length;
        survivors.sort((a, b) => b.score - a.score);
        // Keep the cohort varied: many near-copies of one idea would just be the same bet tested many times.
        const perFamily = Math.max(2, Math.ceil(l.maxPaper / 15)), count = {};
        for (const c of this.candidates) count[c.family] = (count[c.family] || 0) + 1;
        for (const s of survivors) {
          if (report.entered.length >= report.free) break;
          const fam = familyOf(s.genome);
          if ((count[fam] || 0) >= perFamily) continue;
          count[fam] = (count[fam] || 0) + 1;
          let id = s.genome.name, k = 2;
          while (this.get(id) || pool.get(id)) id = `${s.genome.name}_${k++}`;
          this.candidates.push({ ...s.genome, id, name: id, family: fam, origin: s.origin, parent: s.parent, createdAt: Date.now(), backtest: s.bt });
          report.entered.push(id);
        }
        if (survivors[0]) report.best = { name: survivors[0].genome.name, t: survivors[0].bt.all.t, avgR: survivors[0].bt.all.avgR, n: survivors[0].bt.all.n };
      }
      this.stats.rounds++; this.stats.generated += report.generated; this.stats.tested += report.tested; this.stats.passed += report.passed; this.stats.entered += report.entered.length;
      report.ms = Date.now() - t0;
      this.rounds.unshift({ at: report.at, generated: report.generated, tested: report.tested, passed: report.passed, entered: report.entered.length, free: report.free, best: report.best, ms: report.ms });
      this.save();
      if (report.free > 0) log('lab', `round ${this.stats.rounds}: built ${report.generated} strategies, ${report.passed} passed the backtest, ${report.entered.length} entered the paper test (${this.candidates.length}/${l.maxPaper} slots in use, ${report.ms} ms)`);
      return report;
    } finally { this.running = false; }
  }

  /** Where one candidate stands in its paper test. */
  verdict(c, st) {
    const l = this.conf, ageDays = (Date.now() - c.createdAt) / 864e5;
    if (st.n >= l.earlyCullTrades && st.sumR <= l.earlyCullSumR) return { state: 'drop', why: `lost ${st.sumR}R in its first ${st.n} paper trades` };
    if (st.n >= l.minPaperTrades) {
      if (st.avgR >= l.minAvgR && st.t >= l.minT && st.days >= l.minDays) return { state: 'graduate', why: `+${st.avgR}R avg over ${st.n} paper trades on ${st.days} days (t ${st.t})` };
      if (st.avgR <= 0) return { state: 'drop', why: `${st.avgR}R avg over ${st.n} paper trades` };
      if (st.n >= l.maxPaperTrades) return { state: 'drop', why: `${st.n} paper trades without a clear edge (+${st.avgR}R avg, t ${st.t})` };
    }
    if (ageDays >= l.maxAgeDays) return { state: 'drop', why: st.n ? `${Math.round(ageDays)} days old with only ${st.n} paper trades` : `no paper trade in ${Math.round(ageDays)} days` };
    return { state: 'testing', why: '' };
  }

  /**
   * Graduate the candidates whose paper record is convincing and drop the ones that lost.
   * A graduate moves into the strategy pool together with its paper record, on probation.
   */
  judge({ pool, shadow }) {
    const out = { graduated: [], dropped: [] };
    if (!this.conf?.enabled) return out;
    for (const c of [...this.candidates]) {
      const st = shadow.full('lab', c.id);
      const v = this.verdict(c, st);
      if (v.state === 'testing') continue;
      this.candidates.splice(this.candidates.indexOf(c), 1);
      const rec = { id: c.id, timeframe: c.timeframe, origin: c.origin, at: Date.now(), days: round((Date.now() - c.createdAt) / 864e5, 1), paper: { n: st.n, avgR: st.avgR, sumR: st.sumR, t: st.t, wins: st.wins, days: st.days }, why: v.why };
      if (v.state === 'graduate' && !pool.has(c)) {
        const item = pool.add(genomeOf(c), { origin: 'lab', status: 'benched', parent: c.parent, backtest: c.backtest });
        item.probation = true; item.lab = { paper: rec.paper, days: rec.days, graduatedAt: rec.at };
        shadow.adopt('lab', c.id, 'strategy', item.id);
        rec.poolId = item.id;
        this.graduates.unshift(rec); this.stats.graduated++;
        out.graduated.push(rec);
      } else {
        shadow.forget('lab', c.id);
        this.dropped.unshift(rec); this.stats.culled++;
        out.dropped.push(rec);
      }
    }
    if (out.graduated.length || out.dropped.length) { this.graduates = this.graduates.slice(0, 40); this.dropped = this.dropped.slice(0, 40); this.save(); pool.save(); }
    return out;
  }

  /** For the dashboard. */
  view(shadow) {
    const l = this.conf || {};
    const openBy = {};
    for (const t of shadow.trades) if (t.kind === 'lab') openBy[t.ref] = (openBy[t.ref] || 0) + 1;
    const candidates = this.candidates.map(c => {
      const st = shadow.full('lab', c.id), bt = c.backtest;
      return {
        id: c.id, timeframe: c.timeframe, origin: c.origin, parent: c.parent ?? null, createdAt: c.createdAt, description: c.description,
        rules: { long: c.long, short: c.short, stopAtr: c.stopAtr, tpAtr: c.tpAtr, maxHoldBars: c.maxHoldBars, leverage: c.leverage },
        bt: bt ? { n: bt.all.n, avgR: bt.all.avgR, isAvgR: bt.is.avgR, oosAvgR: bt.oos.avgR, win: bt.all.winRate, fillPct: bt.fillPct ?? null, t: bt.all.t ?? null, robust: round(robustOf(bt), 2) } : null,
        paper: { n: st.n, wins: st.wins, avgR: st.avgR, sumR: st.sumR, t: st.t, days: st.days, missed: st.missed, recent: st.recent.slice(-20) }, open: openBy[c.id] || 0,
      };
    }).sort((a, b) => (b.paper.n ? 1 : 0) - (a.paper.n ? 1 : 0) || b.paper.sumR - a.paper.sumR || b.bt.robust - a.bt.robust);
    return {
      enabled: !!l.enabled, running: this.running, slots: l.maxPaper, stats: this.stats, blocks: BLOCKS, lastRoundAt: this.lastRoundAt,
      nextRoundAt: l.enabled && this.lastRoundAt ? this.lastRoundAt + l.everyMinutes * 60e3 : 0,
      rules: { batchSize: l.batchSize, everyMinutes: l.everyMinutes, minBacktestT: l.minBacktestT, minPaperTrades: l.minPaperTrades, maxPaperTrades: l.maxPaperTrades, minAvgR: l.minAvgR, minT: l.minT, minDays: l.minDays, maxAgeDays: l.maxAgeDays, probationTrades: l.probationTrades },
      candidates, graduates: this.graduates.slice(0, 15), dropped: this.dropped.slice(0, 15), rounds: this.rounds.slice(0, 8),
    };
  }
}
