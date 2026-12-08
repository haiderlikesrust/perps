import { backtest, buildSeries } from '../strategies/backtest.js';
import { validateGenome, TFS } from '../strategies/dsl.js';
import { log, round } from '../util.js';
import { legCosts } from '../costs.js';

/** Worse of in-sample / out-of-sample expectancy, scaled by sample size. Rewards strategies that hold up on both. */
export const robust = bt => (bt && bt.all.n ? round(Math.min(bt.is.avgR, bt.oos.avgR) * Math.sqrt(bt.all.n), 3) : -99);

const brief = bt => (bt ? { trades: bt.all.n, avgR: bt.all.avgR, win_pct: bt.all.winRate, in_sample_avgR: bt.is.avgR, out_of_sample_avgR: bt.oos.avgR, oos_trades: bt.oos.n, max_dd_R: bt.all.maxDdR } : null);

const passesBacktest = (bt, e) => !!bt && bt.all.n >= e.minTrades && bt.is.avgR > 0 && bt.oos.avgR >= e.minOosAvgR && bt.oos.n >= Math.max(5, Math.floor(e.minTrades / 4));

/**
 * Where a strategy stands in the forward test (paper trades on live prices, see shadow.js):
 *   testing  too few paper trades to judge      proven  enough trades and profitable
 *   failed   enough trades and not profitable   off     forward testing is switched off
 */
export function forwardState(shadow, cfg, id) {
  const fw = cfg.evolution.forward;
  if (!fw?.enabled || !shadow) return { state: 'off', n: 0, avgR: 0, sumR: 0, need: 0 };
  const st = shadow.stat('strategy', id);
  // t-score of the rolling record: a positive average that is still within the noise stays "testing", not "proven".
  const n = st.recent.length, mean = n ? st.recent.reduce((a, b) => a + b, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(st.recent.reduce((a, r) => a + (r - mean) ** 2, 0) / (n - 1)) : 0;
  const t = sd > 0 ? round((mean * Math.sqrt(n)) / sd, 2) : 0;
  const state = st.n < fw.minTrades ? 'testing' : st.avgR < fw.minAvgR ? 'failed' : t >= (fw.minT ?? 0) ? 'proven' : 'testing';
  return { n: st.n, total: st.total, wins: st.wins, avgR: st.avgR, sumR: st.sumR, t, missed: st.missed, recent: st.recent, need: fw.minTrades, state };
}

/** Near-copies of one idea: same timeframe and the same trigger (the first entry condition, ignoring its threshold). */
export const family = s => (s.timeframe && (s.long?.[0] || s.short?.[0]) ? `${s.timeframe}:${(s.long?.[0] || s.short[0]).slice(0, 2).join(' ')}` : s.id);

/** Fire rule strategies whose real results are clearly bad. Returns the ids fired. */
export function fireLosers(pool, cfg) {
  const e = cfg.evolution, out = [];
  for (const s of pool.rules('active')) {
    if (s.live.trades >= e.retireMinTrades && s.live.sumR <= e.retireSumR) { pool.retire(s.id, `live result ${s.live.sumR}R over ${s.live.trades} trades`); out.push(s.id); }
  }
  return out;
}

/**
 * Decide which rule strategies trade real money. Runs after every evolution round and every few minutes in between,
 * so a strategy is promoted the moment its paper record qualifies and benched the moment it stops qualifying.
 *
 * With forward testing on, a live slot needs BOTH a passing backtest and a profitable paper record. When fewer than
 * `minActive` strategies have that, the best backtested ones still being tested fill in ("unproven", traded smaller),
 * and after those the least-bad profitable backtests. A strategy with a failed paper record never trades.
 */
export function rank({ pool, cfg, shadow }) {
  const e = cfg.evolution, fwOn = !!(e.forward?.enabled && shadow);
  const fwd = s => forwardState(shadow, cfg, s.id);
  // With provenOnly nothing untested is given a slot just to keep the bot busy.
  const minActive = fwOn && cfg.risk?.provenOnly ? 0 : e.minActive;
  // One live slot per family: three mutants of one breakout are one bet taken three times.
  const taken = new Set();
  const diverse = (list, max) => { const out = []; for (const s of list) { if (out.length >= max) break; const f = family(s); if (e.oneFamily !== false && taken.has(f)) continue; taken.add(f); out.push(s); } return out; };
  const before = new Set(pool.rules('active').map(s => s.id));
  const contenders = pool.rules().filter(s => s.status !== 'retired' && s.backtest);
  const btOk = s => passesBacktest(s.backtest, e) || (s.live.trades >= 5 && s.live.sumR > 0);
  const byRobust = (a, b) => robust(b.backtest) - robust(a.backtest);
  let chosen;
  if (fwOn) {
    const score = s => { const f = fwd(s); return f.avgR * Math.sqrt(f.n); };
    chosen = diverse(contenders.filter(s => btOk(s) && fwd(s).state === 'proven').sort((a, b) => score(b) - score(a)), e.maxActive);
    if (chosen.length < minActive) {
      const untested = contenders.filter(s => !chosen.includes(s) && btOk(s) && fwd(s).state === 'testing').sort(byRobust);
      chosen = chosen.concat(diverse(untested, minActive - chosen.length));
    }
    if (chosen.length < minActive) {
      // Still short: the least-bad backtests that have not failed on paper keep the bot trading (at reduced size).
      const filler = contenders.filter(s => !chosen.includes(s) && fwd(s).state !== 'failed' && s.backtest.all.avgR > 0 && s.backtest.all.n >= 10).sort((a, b) => b.backtest.all.score - a.backtest.all.score);
      chosen = chosen.concat(diverse(filler, minActive - chosen.length));
    }
  } else {
    chosen = diverse(contenders.filter(btOk).sort(byRobust), e.maxActive);
    if (chosen.length < e.minActive) {
      // Nothing fully qualifies: keep the least-bad profitable ones trading rather than going dark.
      const filler = contenders.filter(s => !chosen.includes(s) && s.backtest.all.avgR > 0 && s.backtest.all.n >= 10).sort((a, b) => b.backtest.all.score - a.backtest.all.score);
      chosen = chosen.concat(filler.slice(0, e.minActive - chosen.length));
    }
  }
  const promoted = [], benched = [];
  for (const s of contenders) {
    const on = chosen.includes(s);
    if (on && !before.has(s.id)) promoted.push(s.id);
    if (!on && before.has(s.id)) benched.push(s.id);
    s.status = on ? 'active' : 'benched';
    s.unproven = on && fwOn && fwd(s).state !== 'proven';
  }
  return { promoted, benched };
}

function seriesCache(market) {
  const c = {};
  return tf => (c[tf] ??= buildSeries(market, tf));
}

/** Re-run the backtest of every non-retired rule genome on the latest data. */
export function evaluateAll(pool, market, cfg) {
  const series = seriesCache(market);
  for (const g of pool.rules()) if (g.status !== 'retired') g.backtest = backtest(g, series(g.timeframe), cfg);
  return series;
}

/** Random parameter mutation — the fallback "researcher" when no AI key is configured. */
function mutate(g) {
  const j = (x, amt) => round(x * (1 + (Math.random() * 2 - 1) * amt), 2);
  const conds = cs => cs.map(([l, op, r]) => [l, op, typeof r === 'number' && r !== 0 && Math.random() < 0.7 ? j(r, 0.3) : r]);
  const tf = Math.random() < 0.25 ? TFS[Math.floor(Math.random() * TFS.length)] : g.timeframe;
  return {
    name: `${g.name.replace(/_m\d+$/, '')}_m${Math.floor(Math.random() * 900 + 100)}`, description: g.description, timeframe: tf,
    long: conds(g.long), short: conds(g.short), stopAtr: j(g.stopAtr, 0.3), tpAtr: j(g.tpAtr, 0.35),
    maxHoldBars: Math.round(j(g.maxHoldBars, 0.4)), leverage: g.leverage,
  };
}

/**
 * One evolution round:
 *   1. re-test the whole pool on fresh data
 *   2. fire strategies that lost money live
 *   3. get new candidate genomes (AI research model, or random mutation without a key)
 *   4. backtest candidates; the best performers on both data halves take the active slots
 */
export async function evolve({ pool, market, brain, cfg, journal, shadow = null, lossCauses = null }) {
  const e = cfg.evolution;
  const series = evaluateAll(pool, market, cfg);
  pool.generation++;
  const report = { generation: pool.generation, source: 'mutation', proposed: 0, invalid: 0, promoted: [], benched: [], retired: [], rejected: [], notes: '' };

  // 2. live performance is the final judge
  report.retired.push(...fireLosers(pool, cfg));

  // 3. candidates
  const alive = pool.rules().filter(s => s.status !== 'retired');
  let raw = [];
  if (brain.enabled) {
    try {
      const lastRejected = pool.history.slice(-2).flatMap(h => h.rejected || []).slice(-14);
      const res = await brain.propose({
        task: `Propose ${e.candidatesPerRound} new genomes.`,
        requirements: {
          min_trades_total: e.minTrades, min_out_of_sample_avgR: e.minOosAvgR, in_sample_avgR_must_be: '> 0', universe: market.universe, history_days: alive[0]?.backtest?.days ?? null, stop_pct_is_clamped_to: [cfg.risk.minStopPct, cfg.risk.maxStopPct],
          entry: cfg.entry?.mode === 'limit' ? 'limit order at the signal bar close; fills only if the next bar trades through that price, otherwise the trade is missed' : 'market order at the next bar open',
          costs_pct_of_notional: legCosts(cfg),
          forward_test: e.forward?.enabled ? `after the backtest a genome trades on paper against live prices; it needs ${e.forward.minTrades} paper trades averaging at least ${e.forward.minAvgR}R before it gets real money` : undefined,
        },
        market_regime: market.regime(),
        scoreboard: alive.map(s => ({ genome: { name: s.name, timeframe: s.timeframe, long: s.long, short: s.short, stopAtr: s.stopAtr, tpAtr: s.tpAtr, maxHoldBars: s.maxHoldBars }, status: s.status, backtest: brief(s.backtest), forward_test: (f => (f.state === 'off' ? undefined : { paper_trades: f.n, avgR: f.avgR, verdict: f.state }))(forwardState(shadow, cfg, s.id)), live: { trades: s.live.trades, sumR: s.live.sumR } })),
        rejected_recently: lastRejected,
        analyst_ideas: pool.study?.ideas?.length ? pool.study.ideas : undefined,
        why_live_trades_lost: lossCauses || undefined,
      });
      raw = res.genomes; report.notes = res.notes; report.source = cfg.ai.evolutionModel;
    } catch (err) { log('evolve', `AI proposal failed (${err.message}); using random mutation this round`, 'warn'); }
  }
  if (!raw.length) {
    const parents = [...alive].sort((a, b) => robust(b.backtest) - robust(a.backtest)).slice(0, 4);
    for (let i = 0; i < e.candidatesPerRound && parents.length; i++) raw.push(mutate(parents[i % parents.length]));
  }
  report.proposed = raw.length;

  // 4. test candidates
  const passes = bt => passesBacktest(bt, e);
  for (const r of raw) {
    const v = validateGenome(r);
    if (!v.ok) { report.invalid++; report.rejected.push({ name: v.genome?.name || String(r?.name), why: `invalid: ${v.errors.slice(0, 2).join('; ')}` }); continue; }
    if (pool.has(v.genome)) { report.rejected.push({ name: v.genome.name, why: 'duplicate of an existing genome' }); continue; }
    const bt = backtest(v.genome, series(v.genome.timeframe), cfg);
    if (passes(bt)) pool.add(v.genome, { origin: report.source === 'mutation' ? 'mutation' : 'ai', status: 'benched', backtest: bt });
    else report.rejected.push({ name: v.genome.name, timeframe: v.genome.timeframe, long: v.genome.long, short: v.genome.short, stopAtr: v.genome.stopAtr, tpAtr: v.genome.tpAtr, why: 'failed backtest', backtest: brief(bt) });
  }

  // everything that qualifies competes for the active slots
  const moved = rank({ pool, cfg, shadow });
  report.promoted = moved.promoted; report.benched = moved.benched;
  // keep the bench from growing forever
  const failed = s => (forwardState(shadow, cfg, s.id).state === 'failed' ? 1 : 0);
  const bench = pool.rules('benched').filter(s => s.origin !== 'seed').sort((a, b) => failed(a) - failed(b) || robust(b.backtest) - robust(a.backtest));
  for (const s of bench.slice(20)) pool.items.splice(pool.items.indexOf(s), 1);

  report.active = pool.rules('active').map(s => ({ id: s.id, tf: s.timeframe, robust: robust(s.backtest), avgR: s.backtest.all.avgR, n: s.backtest.all.n, unproven: !!s.unproven }));
  pool.note({ generation: report.generation, source: report.source, promoted: report.promoted, benched: report.benched, retired: report.retired, rejected: report.rejected.slice(0, 12), notes: report.notes });
  pool.save();
  journal?.event('evolution', { ...report, rejected: report.rejected.length });
  log('evolve', `gen ${report.generation} via ${report.source}: ${report.proposed} proposed, ${report.promoted.length} promoted [${report.promoted.join(', ')}], ${report.benched.length} benched, ${report.retired.length} retired → ${report.active.length} active rule strategies${report.active.some(a => a.unproven) ? ` (${report.active.filter(a => a.unproven).length} still unproven on paper, traded smaller)` : ''}`);
  if (!report.active.length) log('evolve', 'no rule strategy currently passes the backtest — only event strategies (news, whale copy) will trade until one does', 'warn');
  return report;
}
