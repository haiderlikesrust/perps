import fs from 'node:fs';
import path from 'node:path';
import { ROOT, log } from './util.js';

// Load .env before anything reads process.env.
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const { default: cfg } = await import('../config.js');
const { applyOverrides } = await import('./settings.js');
applyOverrides(cfg); // settings changed on the dashboard win over config.js
const cmd = process.argv[2] || 'run';

function checkMode() {
  if (!['paper', 'testnet', 'live'].includes(cfg.mode)) throw new Error(`config.mode must be paper, testnet or live (got "${cfg.mode}")`);
  if (cfg.mode !== 'paper' && !process.env.HL_PRIVATE_KEY) throw new Error(`mode "${cfg.mode}" needs HL_PRIVATE_KEY in .env`);
  if (cfg.mode === 'live' && process.env.LIVE_TRADING_CONFIRM !== 'I_ACCEPT_THE_RISK') {
    throw new Error('Live trading is locked. It trades real money with high leverage and can lose all of it.\n  To unlock, add this line to .env:  LIVE_TRADING_CONFIRM=I_ACCEPT_THE_RISK');
  }
}

const table = rows => console.table(rows);

async function loadMarket() {
  const { HLInfo } = await import('./hl/info.js');
  const { HLWs } = await import('./hl/ws.js');
  const { Market } = await import('./market.js');
  const ws = new HLWs(); // not started: one-shot commands only need REST history
  const market = new Market(cfg, new HLInfo(), ws);
  await market.init();
  return market;
}

const btRow = (s, robust) => ({
  strategy: s.id, status: s.status, tf: s.timeframe, trades: s.backtest.all.n, 'fill%': s.backtest.fillPct, 'win%': s.backtest.all.winRate, avgR: s.backtest.all.avgR, sumR: s.backtest.all.sumR,
  'in-sample avgR': s.backtest.is.avgR, 'out-of-sample avgR': s.backtest.oos.avgR, maxDD_R: s.backtest.all.maxDdR, robust: robust(s.backtest),
});

try {
  if (cmd === 'run') {
    checkMode();
    const { Engine } = await import('./engine.js');
    const { startDashboard } = await import('./dashboard.js');
    const engine = new Engine(cfg);
    let server;
    const shutdown = async sig => {
      log('engine', `${sig} — shutting down`);
      try { await engine.stop(); } catch (e) { log('engine', e.message, 'error'); }
      server?.close();
      setTimeout(() => process.exit(0), 300);
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('unhandledRejection', e => log('engine', `unhandled: ${e?.stack || e}`, 'error'));
    process.on('uncaughtException', e => log('engine', `uncaught: ${e?.stack || e}`, 'error'));
    if (cfg.dashboard.enabled) server = startDashboard(engine, { port: Number(process.env.PORT) || cfg.dashboard.port, host: process.env.DASHBOARD_HOST || cfg.dashboard.host || '127.0.0.1' });
    await engine.start();
  } else if (cmd === 'backtest' || cmd === 'evolve') {
    const { StrategyPool } = await import('./strategies/pool.js');
    const { evaluateAll, evolve, robust } = await import('./ai/evolver.js');
    const market = await loadMarket();
    const pool = new StrategyPool();
    if (cmd === 'evolve') {
      const { LLM } = await import('./ai/openrouter.js');
      const { Brain } = await import('./ai/brain.js');
      const { Journal } = await import('./journal.js');
      pool.lastEvolvedAt = Date.now();
      const { ShadowBook } = await import('./shadow.js');
      const report = await evolve({ pool, market, brain: new Brain(cfg, new LLM(cfg), pool), cfg, journal: new Journal(), shadow: new ShadowBook(cfg, market) });
      if (report.notes) console.log(`\nResearcher notes: ${report.notes}`);
      if (report.rejected.length) { console.log('\nRejected candidates:'); table(report.rejected.map(r => ({ name: r.name, why: r.why, trades: r.backtest?.trades, avgR: r.backtest?.avgR, 'in-sample': r.backtest?.in_sample_avgR, 'out-of-sample': r.backtest?.out_of_sample_avgR }))); }
    } else { evaluateAll(pool, market, cfg); pool.save(); }
    const rows = pool.rules().filter(s => s.status !== 'retired' && s.backtest).sort((a, b) => robust(b.backtest) - robust(a.backtest));
    console.log(`\nBacktest over ~${rows[0]?.backtest.days ?? '?'} days, ${market.universe.length} coins, ${cfg.entry.mode} entries, after fees + slippage. R = profit ÷ risk per trade. fill% = signals whose entry order would have filled.`);
    table(rows.map(s => btRow(s, robust)));
    process.exit(0);
  } else if (cmd === 'status') {
    const { Journal } = await import('./journal.js');
    const j = new Journal();
    const st = j.stats(cfg.mode);
    console.log(`Mode: ${cfg.mode}`);
    table([st.total]);
    if (st.byStrategy.length) table(st.byStrategy);
    const open = j.trades(cfg.mode, 20).filter(t => !t.closed_at);
    if (open.length) { console.log('Open:'); table(open.map(t => ({ coin: t.coin, side: t.side, lev: t.leverage, entry: t.entry, stop: t.stop, tp: t.tp, strategy: t.strategy }))); }
    process.exit(0);
  } else if (cmd === 'reset-paper') {
    const { PaperExchange } = await import('./exchange/paper.js');
    const { writeJson } = await import('./util.js');
    PaperExchange.reset(cfg);
    writeJson('state.paper.json', { meta: {}, pending: {}, cooldowns: {}, peakEquity: 0, day: '', dayStartEquity: 0, lossStreak: 0, pausedUntil: 0, halted: null, dayHalted: false, manualPause: false });
    console.log(`Paper account reset to $${cfg.paper.startingEquity}. (Trade history in data/journal.db is kept.)`);
    process.exit(0);
  } else if (cmd === 'selftest') {
    const { selftest } = await import('./selftest.js');
    process.exit((await selftest(cfg)) ? 0 : 1);
  } else {
    console.log('Usage: node src/main.js [run | backtest | evolve | status | selftest | reset-paper]');
    process.exit(1);
  }
} catch (e) {
  console.error(`\n${e.message}\n`);
  process.exit(1);
}
