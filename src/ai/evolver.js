import { backtest, buildSeries } from '../strategies/backtest.js';
import { validateGenome, TFS } from '../strategies/dsl.js';
import { log, round } from '../util.js';

/** Worse of in-sample / out-of-sample expectancy, scaled by sample size. Rewards strategies that hold up on both. */
export const robust = bt => (bt && bt.all.n ? round(Math.min(bt.is.avgR, bt.oos.avgR) * Math.sqrt(bt.all.n), 3) : -99);

const brief = bt => (bt ? { trades: bt.all.n, avgR: bt.all.avgR, win_pct: bt.all.winRate, in_sample_avgR: bt.is.avgR, out_of_sample_avgR: bt.oos.avgR, oos_trades: bt.oos.n, max_dd_R: bt.all.maxDdR } : null);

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
export async function evolve({ pool, market, brain, cfg, journal }) {
  const e = cfg.evolution;
  const series = evaluateAll(pool, market, cfg);
  pool.generation++;
  const report = { generation: pool.generation, source: 'mutation', proposed: 0, invalid: 0, promoted: [], benched: [], retired: [], rejected: [], notes: '' };

  // 2. live performance is the final judge
  for (const s of pool.rules('active')) {
    if (s.live.trades >= e.retireMinTrades && s.live.sumR <= e.retireSumR) { pool.retire(s.id, `live result ${s.live.sumR}R over ${s.live.trades} trades`); report.retired.push(s.id); }
  }

  // 3. candidates
  const alive = pool.rules().filter(s => s.status !== 'retired');
  let raw = [];
  if (brain.enabled) {
    try {
      const lastRejected = pool.history.slice(-2).flatMap(h => h.rejected || []).slice(-14);
      const res = await brain.propose({
        task: `Propose ${e.candidatesPerRound} new genomes.`,
        requirements: { min_trades_total: e.minTrades, min_out_of_sample_avgR: e.minOosAvgR, in_sample_avgR_must_be: '> 0', universe: market.universe, history_days: alive[0]?.backtest?.days ?? null, stop_pct_is_clamped_to: [cfg.risk.minStopPct, cfg.risk.maxStopPct] },
        market_regime: market.regime(),
        scoreboard: alive.map(s => ({ genome: { name: s.name, timeframe: s.timeframe, long: s.long, short: s.short, stopAtr: s.stopAtr, tpAtr: s.tpAtr, maxHoldBars: s.maxHoldBars }, status: s.status, backtest: brief(s.backtest), live: { trades: s.live.trades, sumR: s.live.sumR } })),
        rejected_recently: lastRejected,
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
  const passes = bt => bt.all.n >= e.minTrades && bt.is.avgR > 0 && bt.oos.avgR >= e.minOosAvgR && bt.oos.n >= Math.max(5, Math.floor(e.minTrades / 4));
  for (const r of raw) {
    const v = validateGenome(r);
    if (!v.ok) { report.invalid++; report.rejected.push({ name: v.genome?.name || String(r?.name), why: `invalid: ${v.errors.slice(0, 2).join('; ')}` }); continue; }
    if (pool.has(v.genome)) { report.rejected.push({ name: v.genome.name, why: 'duplicate of an existing genome' }); continue; }
    const bt = backtest(v.genome, series(v.genome.timeframe), cfg);
    if (passes(bt)) pool.add(v.genome, { origin: report.source === 'mutation' ? 'mutation' : 'ai', status: 'benched', backtest: bt });
    else report.rejected.push({ name: v.genome.name, timeframe: v.genome.timeframe, long: v.genome.long, short: v.genome.short, stopAtr: v.genome.stopAtr, tpAtr: v.genome.tpAtr, why: 'failed backtest', backtest: brief(bt) });
  }

  // rank: everything that passes competes for the active slots
  const before = new Set(pool.rules('active').map(s => s.id));
  const contenders = pool.rules().filter(s => s.status !== 'retired');
  const good = contenders.filter(s => passes(s.backtest) || (s.live.trades >= 5 && s.live.sumR > 0)).sort((a, b) => robust(b.backtest) - robust(a.backtest));
  let chosen = good.slice(0, e.maxActive);
  if (chosen.length < e.minActive) {
    // Nothing fully qualifies: keep the least-bad profitable ones trading rather than going dark.
    const filler = contenders.filter(s => !chosen.includes(s) && s.backtest.all.avgR > 0 && s.backtest.all.n >= 10).sort((a, b) => b.backtest.all.score - a.backtest.all.score);
    chosen = chosen.concat(filler.slice(0, e.minActive - chosen.length));
  }
  for (const s of contenders) {
    const on = chosen.includes(s);
    if (on && !before.has(s.id)) report.promoted.push(s.id);
    if (!on && before.has(s.id)) report.benched.push(s.id);
    s.status = on ? 'active' : 'benched';
  }
  // keep the bench from growing forever
  const bench = pool.rules('benched').filter(s => s.origin !== 'seed').sort((a, b) => robust(b.backtest) - robust(a.backtest));
  for (const s of bench.slice(20)) pool.items.splice(pool.items.indexOf(s), 1);

  report.active = pool.rules('active').map(s => ({ id: s.id, tf: s.timeframe, robust: robust(s.backtest), avgR: s.backtest.all.avgR, n: s.backtest.all.n }));
  pool.note({ generation: report.generation, source: report.source, promoted: report.promoted, benched: report.benched, retired: report.retired, rejected: report.rejected.slice(0, 12), notes: report.notes });
  pool.save();
  journal?.event('evolution', { ...report, rejected: report.rejected.length });
  log('evolve', `gen ${report.generation} via ${report.source}: ${report.proposed} proposed, ${report.promoted.length} promoted [${report.promoted.join(', ')}], ${report.benched.length} benched, ${report.retired.length} retired → ${report.active.length} active rule strategies`);
  if (!report.active.length) log('evolve', 'no rule strategy currently passes the backtest — only event strategies (news, whale copy) will trade until one does', 'warn');
  return report;
}

/** Turn recent closed trades into lessons for the decision model. */
export async function reflect({ pool, brain, journal, mode }) {
  if (!brain.enabled) return;
  const trades = journal.closedTrades(mode, 30);
  if (trades.length < 5 || trades[0].id === pool.lastReflectedTrade) return;
  try {
    pool.lessons = await brain.reflect(trades.map(t => ({ coin: t.coin, side: t.side, strategy: t.strategy, leverage: t.leverage, result_R: round(t.r, 2), pnl_usd: round(t.pnl, 2), exit: t.exit_reason, held_min: Math.round((t.closed_at - t.opened_at) / 60e3), entry_reason: t.reason, ai_note: t.ai })));
    pool.lastReflectedTrade = trades[0].id;
    pool.save();
    log('ai', `lessons updated (${pool.lessons.length})`);
  } catch (err) { log('ai', `reflection failed: ${err.message}`, 'warn'); }
}
