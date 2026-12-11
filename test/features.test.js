import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// These modules write state files: point them at a throwaway folder before anything is imported.
process.env.AIPERPS_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'aiperps-test-'));
const { default: baseCfg } = await import('../config.js');
const { Market } = await import('../src/market.js');
const { PaperExchange } = await import('../src/exchange/paper.js');
const { ShadowBook } = await import('../src/shadow.js');
const { Risk } = await import('../src/risk.js');
const { legCosts } = await import('../src/costs.js');
const { validate, applyOverrides, updateSettings, describe } = await import('../src/settings.js');
const { simulate } = await import('../src/strategies/backtest.js');
const { validateGenome } = await import('../src/strategies/dsl.js');
const { computeFeatures } = await import('../src/indicators.js');
const { rank, forwardState } = await import('../src/ai/evolver.js');

const clone = o => structuredClone(o);
const asset = { name: 'X', idx: 0, szDecimals: 3, maxLeverage: 40, funding: 0 };

/** A market whose prices the test sets by hand. */
function fakeMarket(cfg, mid = 100) {
  const m = new Market(cfg, { testnet: false }, {});
  m.assets.set('X', asset);
  m.set = (bid, ask) => { m.mids.X = (bid + ask) / 2; m.bbo.set('X', { bid, ask, t: Date.now() }); };
  m.set(mid - 0.01, mid + 0.01);
  return m;
}

/** A paper account that starts empty (state is saved to disk, so each test resets it). */
const freshPaper = (cfg, m) => { PaperExchange.reset(cfg); return new PaperExchange(cfg, m); };

test('paper: a limit entry rests until the market trades through it, then fills at its own price for the maker fee', async () => {
  const cfg = clone(baseCfg), m = fakeMarket(cfg), ex = freshPaper(cfg, m);
  const bal0 = ex.balance;
  await ex.placeLimit({ coin: 'X', side: 'long', size: 1, px: 99.99, leverage: 10, asset });
  assert.equal((await ex.pollLimit('X')).status, 'resting');
  assert.equal(ex.positions().size, 0);
  m.set(99.98, 99.995); // ask still above our bid: the level has not traded out
  assert.equal((await ex.pollLimit('X')).status, 'resting');
  m.set(99.97, 99.99);  // ask reaches our price: filled
  const f = await ex.pollLimit('X');
  assert.equal(f.status, 'filled');
  assert.equal(f.px, 99.99);
  assert.ok(Math.abs(f.fee - 99.99 * cfg.paper.makerFeeBps / 1e4) < 1e-9);
  assert.ok(Math.abs(bal0 - ex.balance - f.fee) < 1e-9);
  assert.equal((await ex.pollLimit('X')).status, 'gone');
});

test('paper: a market entry pays taker fee and slippage; a target exit pays the maker fee, a stop the taker fee', async () => {
  const cfg = clone(baseCfg), m = fakeMarket(cfg), ex = freshPaper(cfg, m);
  const f = await ex.open({ coin: 'X', side: 'long', size: 1, leverage: 10, asset });
  assert.ok(f.px > 100, 'buys above mid');
  assert.ok(Math.abs(f.fee - f.px * cfg.paper.takerFeeBps / 1e4) < 1e-9);
  await ex.protect('X', 99, 102);
  m.set(101.9, 101.95);
  assert.equal((await ex.sync(m.mids)).length, 0, 'bid has not reached the target');
  m.set(102, 102.02);
  const [tp] = await ex.sync(m.mids);
  assert.equal(tp.reason, 'take_profit');
  assert.equal(tp.px, 102);
  assert.ok(Math.abs(tp.fee - (f.fee + 102 * cfg.paper.makerFeeBps / 1e4)) < 1e-9);

  m.set(99.99, 100.01);
  const g = await ex.open({ coin: 'X', side: 'short', size: 1, leverage: 10, asset });
  await ex.protect('X', 101, 98);
  m.set(101.2, 101.22);
  const [sl] = await ex.sync(m.mids);
  assert.equal(sl.reason, 'stop');
  assert.ok(sl.px >= 101.2, 'a stop fills at the market or worse');
  assert.ok(sl.fee > g.fee + 101 * cfg.paper.makerFeeBps / 1e4, 'stop exit costs more than a maker exit');
  assert.ok(sl.pnl < 0);
});

test('paper: cancelling a resting entry leaves nothing behind', async () => {
  const cfg = clone(baseCfg), m = fakeMarket(cfg), ex = freshPaper(cfg, m);
  await ex.placeLimit({ coin: 'X', side: 'short', size: 2, px: 100.01, leverage: 5, asset });
  assert.equal(await ex.cancelLimit('X'), null);
  m.set(100.5, 100.6);
  assert.equal((await ex.pollLimit('X')).status, 'gone');
  assert.equal(ex.positions().size, 0);
});

test('shadow book: scores a paper trade in R after costs, and counts entries that never fill', () => {
  const cfg = clone(baseCfg); cfg.entry.mode = 'limit';
  const m = fakeMarket(cfg), sb = new ShadowBook(cfg, m);
  const t = sb.open({ kind: 'strategy', ref: 's1', coin: 'X', side: 'long', stopPct: 1, tpPct: 2, ttlMs: 60e3 });
  assert.equal(t.state, 'resting');
  assert.equal(sb.open({ kind: 'strategy', ref: 's1', coin: 'X', side: 'long', stopPct: 1, tpPct: 2 }), null, 'one test per strategy and coin at a time');
  sb.tick(m.mids);
  assert.equal(t.state, 'resting');
  m.set(99.9, 99.99); sb.tick(m.mids);
  assert.equal(t.state, 'open');
  assert.equal(t.entry, 99.99);
  m.set(102.1, 102.12); sb.tick(m.mids); // through the target
  const s = sb.stat('strategy', 's1'), c = legCosts(cfg);
  assert.equal(s.n, 1);
  assert.ok(Math.abs(s.avgR - (2 - c.entryLimit - c.tp)) < 0.002, `avgR ${s.avgR}`);

  const miss = sb.open({ kind: 'strategy', ref: 's2', coin: 'X', side: 'short', stopPct: 1, tpPct: 2, ttlMs: -1 });
  assert.ok(miss);
  sb.tick(m.mids);
  assert.equal(sb.stat('strategy', 's2').missed, 1);
  assert.equal(sb.stat('strategy', 's2').n, 0);

  // A whale copy is closed when the whale leaves, at the current price.
  cfg.entry.mode = 'market';
  sb.open({ kind: 'wallet', ref: '0xabc', coin: 'X', side: 'short', stopPct: 2, tpPct: 5 });
  m.set(101.0, 101.02); sb.tick(m.mids);
  sb.closeByRef('wallet', '0xabc', 'X', 'whale_exit');
  const w = sb.stat('wallet', '0xabc');
  assert.equal(w.n, 1);
  assert.ok(w.avgR > 0, 'short from ~102 closed at ~101 is a win');
});

test('risk: same-direction and net-exposure limits', () => {
  const cfg = clone(baseCfg); cfg.risk.maxSameSidePositions = 2; cfg.risk.maxNetExposureX = 5; cfg.risk.minStopPct = 0.35;
  const risk = new Risk(cfg);
  assert.equal(risk.sameSideBlock('long', [{ side: 'long' }, { side: 'short' }]), null);
  assert.match(risk.sameSideBlock('long', [{ side: 'long' }, { side: 'long' }]), /same-direction/);
  assert.equal(risk.sameSideBlock('short', [{ side: 'long' }, { side: 'long' }]), null);
  const base = { equity: 1000, asset, px: 100, stopPct: 0.5, tpPct: 1, leverage: 25, sizeMult: 1 };
  const free = risk.plan({ ...base, side: 'long' });
  const capped = risk.plan({ ...base, side: 'long', netNotional: 3000 });
  assert.ok(free.notional > 2500);
  assert.ok(capped.ok && capped.notional <= 2000.01, `capped to the room left: ${capped.notional}`);
  assert.equal(risk.plan({ ...base, side: 'long', netNotional: 5000 }).ok, false);
  const hedge = risk.plan({ ...base, side: 'short', netNotional: 5000 });
  assert.ok(hedge.ok && Math.abs(hedge.notional - free.notional) < 1, 'a hedge is not limited by the net cap');
});

test('settings: only whitelisted keys inside their range; all-or-nothing; changes reach the live config', () => {
  assert.equal(validate('mode', 'live').ok, false);
  assert.equal(validate('ai.fastModel', 'x').ok, false);
  assert.equal(validate('risk.maxLeverage', 500).ok, false);
  assert.equal(validate('risk.maxLeverage', '12').value, 12);
  assert.equal(validate('risk.maxLeverage', 'abc').ok, false);
  assert.equal(validate('ai.approveTrades', 'yes').ok, false);
  assert.equal(validate('entry.mode', 'limit').ok, true);
  assert.equal(validate('entry.mode', 'yolo').ok, false);

  const cfg = clone(baseCfg);
  applyOverrides(cfg);
  const lev0 = cfg.risk.maxLeverage;
  const bad = updateSettings(cfg, { changes: { 'risk.maxLeverage': 10, 'risk.riskPerTradePct': 99 } });
  assert.equal(bad.ok, false);
  assert.equal(cfg.risk.maxLeverage, lev0, 'nothing applied when one value is invalid');
  assert.equal(updateSettings(cfg, { changes: { 'risk.minStopPct': 2, 'risk.maxStopPct': 1.5 } }).ok, false);
  const ok = updateSettings(cfg, { changes: { 'risk.maxLeverage': 10, 'evolution.forward.minTrades': 20, 'ai.approveTrades': false } });
  assert.deepEqual(ok.changed.sort(), ['ai.approveTrades', 'evolution.forward.minTrades', 'risk.maxLeverage']);
  assert.equal(cfg.risk.maxLeverage, 10);
  assert.equal(cfg.evolution.forward.minTrades, 20);
  const item = describe(cfg).flatMap(g => g.items).find(i => i.key === 'risk.maxLeverage');
  assert.equal(item.value, 10); assert.equal(item.default, lev0);

  const fresh = clone(baseCfg); // a restart re-reads config.js, then layers the saved changes on top
  assert.deepEqual(applyOverrides(fresh).sort(), ['ai.approveTrades', 'evolution.forward.minTrades', 'risk.maxLeverage']);
  assert.equal(fresh.risk.maxLeverage, 10);
  updateSettings(fresh, { reset: ['risk.maxLeverage', 'evolution.forward.minTrades', 'ai.approveTrades'] });
  assert.equal(fresh.risk.maxLeverage, lev0);
  assert.deepEqual(applyOverrides(clone(baseCfg)), []);
});

test('backtest: a limit entry only trades when the next bar comes back through the signal close', () => {
  // Every bar opens above the previous close and never dips back: a market order gets in, a resting bid never fills.
  const bars = []; let p = 100;
  for (let i = 0; i < 600; i++) { const o = p * 1.0005; p = o * 1.002; bars.push({ t: i * 300e3, o, h: p * 1.0005, l: o, c: p, v: 100 }); }
  const f = computeFeatures(bars);
  const g = validateGenome({ name: 'up', timeframe: '5m', long: [['close', '>', 'ema21']], short: [], stopAtr: 2, tpAtr: 3, maxHoldBars: 20 }).genome;
  const opts = { costs: { entry: 0.015, tp: 0.015, stop: 0.065 }, minStopPct: 0.35, maxStopPct: 6 };
  const series = new Map([['X', f]]);
  const market = simulate(g, series, { ...opts, limit: false }), limit = simulate(g, series, { ...opts, limit: true });
  assert.ok(market.length > 3, `market trades: ${market.length}`);
  assert.equal(limit.length, 0);
  assert.ok(limit.signals > 0);
});

test('forward test: real money needs a profitable paper record; a failed one never trades', () => {
  const cfg = clone(baseCfg);
  cfg.risk.provenOnly = false;
  Object.assign(cfg.evolution, { maxActive: 3, minActive: 2, minTrades: 25, minOosAvgR: 0.05, forward: { enabled: true, minTrades: 3, minAvgR: 0.03, unprovenSizeMult: 0.6 } });
  const bt = avgR => ({ all: { n: 100, avgR, score: avgR * 10 }, is: { n: 60, avgR }, oos: { n: 40, avgR } });
  const mk = (id, avgR, status = 'benched') => ({ id, kind: 'rule', status, backtest: bt(avgR), live: { trades: 0, sumR: 0 } });
  const items = [mk('proven', 0.1), mk('failed', 0.4, 'active'), mk('untested_good', 0.3), mk('untested_ok', 0.2), mk('bad_backtest', -0.2, 'active')];
  const pool = { rules: st => items.filter(s => !st || s.status === st) };
  const recs = { proven: [1, 0.5, -0.2], failed: [-1, -1, 0.2] };
  const shadow = { stat: (k, id) => { const r = recs[id] || []; const sum = r.reduce((a, b) => a + b, 0); return { n: r.length, total: r.length, wins: r.filter(x => x > 0).length, sumR: sum, avgR: r.length ? sum / r.length : 0, missed: 0, recent: r }; } };
  assert.equal(forwardState(shadow, cfg, 'proven').state, 'proven');
  assert.equal(forwardState(shadow, cfg, 'failed').state, 'failed');
  assert.equal(forwardState(shadow, cfg, 'untested_good').state, 'testing');
  const moved = rank({ pool, cfg, shadow });
  const active = items.filter(s => s.status === 'active').map(s => s.id).sort();
  assert.deepEqual(active, ['proven', 'untested_good'], 'the proven one first, then the best untested backtest fills the minimum');
  assert.equal(items.find(s => s.id === 'proven').unproven, false);
  assert.equal(items.find(s => s.id === 'untested_good').unproven, true);
  assert.deepEqual(moved.benched.sort(), ['bad_backtest', 'failed']);

  // "Only trade what is proven": nothing untested is given a slot just to keep the bot busy.
  cfg.risk.provenOnly = true;
  rank({ pool, cfg, shadow });
  assert.deepEqual(items.filter(s => s.status === 'active').map(s => s.id), ['proven']);

  // A positive paper average that is still inside the noise is not proof.
  cfg.evolution.forward.minT = 1.5;
  recs.noisy = [3, -1, -1, -1, 3, -1, -1, 1]; recs.steady = [0.6, 0.4, -0.3, 0.7, 0.5, 0.6, -0.2, 0.5];
  cfg.evolution.forward.minTrades = 8;
  assert.equal(forwardState(shadow, cfg, 'noisy').state, 'testing', 'avg +0.25R but t well under 1.5');
  assert.equal(forwardState(shadow, cfg, 'steady').state, 'proven');

  // Three mutants of one idea are one bet: only the best of a family gets a live slot.
  const fam = (id, lhs) => ({ ...mk(id, 0.2), timeframe: '15m', long: [[lhs, '>', 'donch_hi55']], short: [] });
  const twins = [fam('a', 'close'), fam('b', 'close'), fam('c', 'rsi14')];
  for (const t of twins) recs[t.id] = recs.steady;
  recs.a = [0.9, 0.8, -0.2, 0.9, 0.7, 0.8, -0.1, 0.9];
  const pool2 = { rules: st => twins.filter(s => !st || s.status === st) };
  rank({ pool: pool2, cfg, shadow });
  assert.deepEqual(twins.filter(s => s.status === 'active').map(s => s.id), ['a', 'c']);
  cfg.evolution.oneFamily = false;
  rank({ pool: pool2, cfg, shadow });
  assert.equal(twins.filter(s => s.status === 'active').length, 3);
});

test('backtest: the stop management the live bot applies is simulated too', () => {
  // 300 flat bars, one jump that is the only signal, then: up 1.7R, and all the way back through the original stop.
  const bars = []; let px = 100;
  const add = c => { bars.push({ t: bars.length * 300e3, o: px, h: Math.max(px, c), l: Math.min(px, c), c, v: 100 }); px = c; };
  for (let i = 0; i < 300; i++) add(100 + (i % 2 ? 0.05 : -0.05));
  add(100.6); // the signal bar: the only 3-bar return above 0.4%
  const entryT = bars.length * 300e3;
  add(100.7); add(102.3); add(101.2); add(100.0); add(99.0); add(98.5); add(98.5);
  const f = computeFeatures(bars);
  const g = { long: [['ret3', '>', 0.4]], short: [], stopAtr: 1, tpAtr: 3, maxHoldBars: 50, timeframe: '5m' };
  const sim = manage => simulate(g, new Map([['X', f]]), { costs: { entry: 0, tp: 0, stop: 0 }, limit: false, minStopPct: 1, maxStopPct: 1, manage }).find(t => t.t === entryT);
  const raw = sim(null), managed = sim({ breakevenAtR: 1, trailStartR: 1.5, trailDistR: 1 });
  assert.ok(raw && managed, 'the trade entered at the open after the signal bar');
  assert.ok(Math.abs(raw.r + 1) < 0.02, `without management it rides back to the full stop: ${raw.r}R`);
  assert.ok(managed.r > 0.5 && managed.r < 0.8, `with it, the stop trailing one R behind the +1.7R high keeps about +0.7R: ${managed.r}R`);
});

test('engine: signal → resting limit order → fill → managed position → target; unfilled orders expire; limits hold', async () => {
  const { Engine } = await import('../src/engine.js');
  const cfg = clone(baseCfg);
  Object.assign(cfg.entry, { mode: 'limit', timeoutSec: 60, onTimeout: 'cancel' });
  Object.assign(cfg.risk, { maxOpenPositions: 4, maxSameSidePositions: 1, coinCooldownMin: 0 });
  PaperExchange.reset(cfg);
  const eng = new Engine(cfg); // nothing is started: no network, no timers
  const m = eng.market;
  for (const c of ['X', 'Y']) m.assets.set(c, { ...asset, name: c });
  const set = (c, bid, ask) => { m.mids[c] = (bid + ask) / 2; m.bbo.set(c, { bid, ask, t: Date.now() }); };
  set('X', 99.99, 100.01); set('Y', 49.99, 50.01);
  eng.exchange = new PaperExchange(cfg, m);
  eng.equityNow = 1000; eng.risk.update(eng.state, 1000);
  const sig = (coin, side, extra = {}) => ({ ts: Date.now(), coin, side, strategy: 'whale_copy', strength: 0.7, stopPct: 1, tpPct: 2, maxHoldMs: 3600e3, entryTtlMs: 60e3, reason: 'test signal', ...extra });

  await eng.handleSignal(sig('X', 'long'));
  const o = eng.state.pending.X;
  assert.ok(o, 'an entry order is resting');
  assert.equal(o.limitPx, 99.99, 'it joins the best bid');
  assert.equal(eng.decisions[0].action, 'resting');
  assert.equal(eng.exchange.positions().size, 0);

  // While it rests it counts as a long: a second long is refused, on any coin.
  await eng.handleSignal(sig('Y', 'long'));
  assert.equal(eng.decisions[0].action, 'blocked');
  assert.match(eng.decisions[0].detail, /same-direction/);

  set('X', 99.95, 99.98); // the market trades through our bid
  await eng.tick(m.mids);
  const meta = eng.state.meta.X;
  assert.ok(meta && !eng.state.pending.X, 'the order became a position');
  assert.equal(meta.entry, 99.99);
  assert.equal(meta.entryType, 'limit');
  assert.ok(Math.abs(meta.stop - 99.99 * 0.99) < 1e-9 && Math.abs(meta.tp - 99.99 * 1.02) < 1e-9, 'stop and target hang off the fill price');
  assert.equal(eng.state.entryStats.filled, 1);

  set('X', 102.0, 102.02); // bid reaches the target
  await eng.tick(m.mids);
  assert.equal(eng.state.meta.X, undefined);
  const [t] = eng.journal.closedTrades('paper', 1);
  assert.equal(t.exit_reason, 'take_profit');
  const c = legCosts(cfg);
  assert.ok(Math.abs(t.r - (2 - c.entryLimit - c.tp)) < 0.01, `both legs paid the maker fee: ${t.r}R`);
  assert.equal(eng.pool.get('whale_copy').live.trades, 1);

  // An order the market never comes back to is cancelled and recorded as missed.
  set('Y', 49.99, 50.01);
  await eng.handleSignal(sig('Y', 'short', { entryTtlMs: -1 }));
  assert.ok(eng.state.pending.Y);
  await eng.tick(m.mids);
  assert.equal(eng.state.pending.Y, undefined);
  assert.equal(eng.decisions[0].action, 'missed');
  assert.equal(eng.state.entryStats.missed, 1);
  assert.equal(eng.exchange.orders.size, 0);

  // News skips the queue: straight in at market, taker fee.
  await eng.handleSignal(sig('Y', 'short', { strategy: 'news', fast: true }));
  assert.equal(eng.state.meta.Y?.entryType, 'market');
  assert.ok(eng.state.meta.Y.entry < 50, 'a market sell fills below mid');

  // Close-all cancels resting orders too.
  set('X', 99.99, 100.01);
  await eng.handleSignal(sig('X', 'long', { ts: Date.now() + 1, strategy: 'news', fast: false }));
  assert.ok(eng.state.pending.X);
  await eng.flatten('manual');
  assert.deepEqual([Object.keys(eng.state.pending), Object.keys(eng.state.meta)], [[], []]);
  eng.journal.db.close();
});

// ------------------------------------------------------------------------------------------------ strategy lab
const { StrategyLab, randomGenome, mutateGenome, crossGenomes } = await import('../src/strategies/lab.js');
const { StrategyPool } = await import('../src/strategies/pool.js');
const { fingerprint } = await import('../src/strategies/dsl.js');

/** Put a finished paper record into the shadow book, as if those trades had closed. */
function inject(shadow, kind, ref, rs, days) {
  shadow.stats[`${kind}:${ref}`] = { n: rs.length, wins: rs.filter(r => r > 0).length, sumR: rs.reduce((a, b) => a + b, 0), sumR2: rs.reduce((a, b) => a + b * b, 0), missed: 0, days, recent: rs.slice(-40) };
}

test('lab: every generated, mutated and crossed genome is valid, and longs mirror shorts', () => {
  const made = [];
  for (let i = 0; i < 400; i++) {
    const g = randomGenome(), v = validateGenome(g);
    assert.ok(v.ok, `${g.name}: ${v.errors.join('; ')}`);
    assert.equal(g.long.length, g.short.length);
    assert.ok(g.tpAtr >= g.stopAtr, 'target is never closer than the stop');
    made.push(v.genome);
  }
  for (let i = 0; i < 200; i++) {
    const m = validateGenome(mutateGenome(made[i]));
    assert.ok(m.ok, m.errors.join('; '));
    const x = crossGenomes(made[i], made[i + 200]);
    if (x) { const v = validateGenome(x); assert.ok(v.ok, v.errors.join('; ')); assert.deepEqual(v.genome.long[0], made[i].long[0], 'a cross keeps the first parent\'s entry trigger'); }
  }
  assert.ok(new Set(made.map(fingerprint)).size > 380, 'the generator does not keep producing the same strategy');
});

test('shadow book: the full record gives a t-score, and can be handed over or forgotten', () => {
  const cfg = clone(baseCfg), m = fakeMarket(cfg), sh = new ShadowBook(cfg, m);
  assert.equal(sh.full('lab', 'none').n, 0);
  inject(sh, 'lab', 'a', [1, 1, 1, -1], 2);
  const f = sh.full('lab', 'a');
  assert.equal(f.n, 4); assert.equal(f.avgR, 0.5); assert.equal(f.days, 2);
  assert.ok(Math.abs(f.t - 1) < 0.01, `mean 0.5, sd 1, n 4 → t = 1 (got ${f.t})`);
  sh.open({ kind: 'lab', ref: 'a', coin: 'X', side: 'long', stopPct: 1, tpPct: 2, market: true });
  sh.adopt('lab', 'a', 'strategy', 'a_live');
  assert.equal(sh.full('lab', 'a').n, 0);
  assert.equal(sh.stat('strategy', 'a_live').n, 4);
  assert.ok(sh.find('strategy', 'a_live', 'X'), 'open paper trades move with the record');
  sh.forget('strategy', 'a_live');
  assert.equal(sh.trades.length, 0); assert.equal(sh.stat('strategy', 'a_live').n, 0);
  // closing a lab trade counts the day and lands in the lab's own list
  const t = sh.open({ kind: 'lab', ref: 'b', coin: 'X', side: 'long', stopPct: 1, tpPct: 2, market: true });
  sh.close(t, t.tp, 'take_profit');
  assert.equal(sh.full('lab', 'b').days, 1);
  assert.equal(sh.labClosed[0].ref, 'b'); assert.ok(!sh.closed.some(c => c.ref === 'b'));
  assert.equal(sh.view().lab.closed.length, 1);
});

test('lab: a batch is built, backtested, and only the survivors take the free paper slots', async () => {
  const cfg = clone(baseCfg);
  Object.assign(cfg.lab, { enabled: true, batchSize: 250, maxPaper: 12, minBacktestT: 2 });
  // A steadily rising market: buying dips and breakouts pays, so plenty of generated strategies pass.
  const series = seed => { let px = 100, x = seed; const rand = () => { x = (x * 16807) % 2147483647; return x / 2147483647 - 0.5; }; return Array.from({ length: 900 }, (_, i) => { const o = px; px = o * (1 + 0.0012 + rand() * 0.004); return { t: i * 300e3, o, h: Math.max(o, px) * 1.001, l: Math.min(o, px) * 0.999, c: px, v: 100 + (rand() + 0.5) * 100 }; }); };
  const feats = { A: computeFeatures(series(7)), B: computeFeatures(series(99)) };
  const market = { universe: ['A', 'B'], features: c => feats[c] };
  const pool = { rules: () => [], get: () => null };
  const shadow = { full: () => ({ n: 0, avgR: 0, t: 0, sumR: 0, wins: 0, days: 0, missed: 0, recent: [] }), trades: [] };
  const lab = new StrategyLab(cfg);
  lab.candidates = []; lab.stats = { rounds: 0, generated: 0, tested: 0, passed: 0, entered: 0, graduated: 0, culled: 0 };
  const r = await lab.round({ market, pool, shadow });
  assert.equal(r.generated, 250);
  assert.ok(r.tested > 200 && r.tested <= 250, `duplicates are skipped (${r.tested})`);
  assert.ok(r.passed > 0, 'some strategies pass in a market this kind');
  assert.equal(lab.candidates.length, Math.min(12, r.entered.length));
  assert.ok(lab.candidates.length <= 12);
  for (const c of lab.candidates) { assert.ok(lab.passes(c.backtest), `${c.id} passed the bar`); assert.ok(c.backtest.all.t >= 2); }
  const perFamily = {}; for (const c of lab.candidates) perFamily[c.family] = (perFamily[c.family] || 0) + 1;
  assert.ok(Math.max(...Object.values(perFamily)) <= 2, 'no more than two near-copies of one idea');
  assert.equal(lab.stats.tested, r.tested);
  // a full cohort: the next round builds nothing
  cfg.lab.maxPaper = lab.candidates.length;
  const r2 = await lab.round({ market, pool, shadow });
  assert.equal(r2.free, 0); assert.equal(r2.tested, 0);
  assert.equal(lab.due(), false, 'not due again right after a round');
  assert.equal(lab.view(shadow).candidates.length, lab.candidates.length);
});

test('lab: only a clear paper record graduates — into the pool, on probation, with its record; losers are dropped', () => {
  const cfg = clone(baseCfg), m = fakeMarket(cfg), sh = new ShadowBook(cfg, m);
  Object.assign(cfg.lab, { enabled: true, minPaperTrades: 20, maxPaperTrades: 120, minAvgR: 0.1, minT: 2, minDays: 3, earlyCullTrades: 8, earlyCullSumR: -4, maxAgeDays: 14 });
  Object.assign(cfg.evolution, { maxActive: 8, minActive: 0, forward: { enabled: true, minTrades: 12, minAvgR: 0.03, unprovenSizeMult: 0.6 } });
  const bt = { at: 0, days: 30, fillPct: 90, all: { n: 120, avgR: 0.3, t: 3.5, score: 3, winRate: 50, sumR: 36, maxDdR: 4 }, is: { n: 70, avgR: 0.3, t: 2.5 }, oos: { n: 50, avgR: 0.3, t: 2.4 } };
  const lab = new StrategyLab(cfg);
  lab.candidates = []; lab.graduates = []; lab.dropped = [];
  const add = (id, ageDays = 1) => { const g = validateGenome({ ...randomGenome(), name: id }).genome; lab.candidates.push({ ...g, id, name: id, family: id, origin: 'random', parent: null, createdAt: Date.now() - ageDays * 864e5, backtest: bt }); };
  const good = Array.from({ length: 25 }, (_, i) => (i % 3 === 2 ? -0.6 : 1.4));   // +0.73R avg, clearly above zero
  add('winner'); inject(sh, 'lab', 'winner', good, 4);
  add('one_day_wonder'); inject(sh, 'lab', 'one_day_wonder', good, 1);              // same numbers, but all on one day
  add('loser'); inject(sh, 'lab', 'loser', Array.from({ length: 22 }, (_, i) => (i % 4 === 0 ? 1 : -0.7)), 5);
  add('crashed'); inject(sh, 'lab', 'crashed', [-1, -1, -1, -1, 0.3, -1, -1, -1], 2);
  add('unclear'); inject(sh, 'lab', 'unclear', Array.from({ length: 24 }, (_, i) => (i % 2 ? 1.2 : -1)), 6); // +0.1R avg, t ≈ 0.4
  add('young');                                                                     // no trades yet
  add('stale', 20);                                                                 // never traded, too old
  sh.open({ kind: 'lab', ref: 'loser', coin: 'X', side: 'long', stopPct: 1, tpPct: 2, market: true });
  const pool = new StrategyPool();
  const out = lab.judge({ pool, shadow: sh });
  assert.deepEqual(out.graduated.map(g => g.id), ['winner']);
  assert.deepEqual(out.dropped.map(d => d.id).sort(), ['crashed', 'loser', 'stale']);
  assert.deepEqual(lab.candidates.map(c => c.id).sort(), ['one_day_wonder', 'unclear', 'young'], 'the rest keep testing');
  const item = pool.get(out.graduated[0].poolId);
  assert.equal(item.origin, 'lab'); assert.equal(item.probation, true); assert.equal(item.status, 'benched');
  assert.equal(sh.full('lab', 'winner').n, 0, 'the lab record is gone …');
  assert.equal(sh.stat('strategy', item.id).n, 25, '… because the strategy took it along');
  assert.equal(sh.full('lab', 'loser').n, 0); assert.ok(!sh.find('lab', 'loser', 'X'), 'a dropped candidate leaves no paper trade behind');
  assert.equal(forwardState(sh, cfg, item.id).state, 'proven');
  rank({ pool, cfg, shadow: sh });
  assert.equal(pool.get(item.id).status, 'active', 'a graduate with a proven record gets a live slot');
  assert.equal(pool.get(item.id).unproven, false);
  assert.equal(lab.stats.graduated >= 1, true);
  // judging again changes nothing
  const again = lab.judge({ pool, shadow: sh });
  assert.equal(again.graduated.length + again.dropped.length, 0);
});

// ------------------------------------------------------------------------------------------------ economic calendar
const { EconCalendar } = await import('../src/calendar.js');

test('calendar: watched releases open a window that blocks or shrinks rule entries, but never news trades', () => {
  const cfg = clone(baseCfg);
  Object.assign(cfg.calendar, { enabled: true, mode: 'block', beforeMin: 30, afterMin: 15, currencies: ['USD'], impact: 'High', sizeMult: 0.5 });
  const cal = new EconCalendar(cfg);
  const T = Date.parse('2026-12-09T19:00:00Z'), min = 60e3, iso = ms => new Date(ms).toISOString();
  const n = cal.ingest([
    { title: 'Federal Funds Rate', country: 'USD', date: '2026-12-09T14:00:00-05:00', impact: 'High', forecast: '4.25%', previous: '4.00%' },
    { title: 'FOMC Statement', country: 'USD', date: iso(T), impact: 'High', forecast: '', previous: '' },
    { title: 'FOMC Press Conference', country: 'USD', date: iso(T + 30 * min), impact: 'High', forecast: '', previous: '' },
    { title: 'Crude Oil Inventories', country: 'USD', date: iso(T - 60 * min), impact: 'Low', forecast: '', previous: '' },
    { title: 'Cash Rate', country: 'AUD', date: iso(T - 10 * min), impact: 'High', forecast: '', previous: '' },
    { title: 'Italian Bank Holiday', country: 'EUR', date: iso(T), impact: 'Holiday', forecast: '', previous: '' },
    { title: 'Broken row', country: 'USD', date: 'not a date', impact: 'High' },
  ]);
  assert.equal(n, 5, 'holidays and rows without a time are dropped');
  const rel = cal.releases();
  assert.deepEqual(rel.map(r => [r.label, r.items.length]), [['USD Fed rate decision', 2], ['USD Fed press conference', 1]], 'same-minute lines are one release; other currencies and low impact are not watched');

  assert.equal(cal.window(T - 31 * min), null, 'nothing before the window opens');
  const w = cal.window(T - 20 * min);
  assert.equal(w.phase, 'before');
  assert.equal(w.until, T + 45 * min, 'the press conference starts inside the first window, so they run together');
  assert.match(cal.gate(false, T - 20 * min).block, /Fed rate decision in 20 min — no new entries until 19:45Z/);
  assert.equal(cal.gate(true, T - 20 * min), null, 'a news trade is the reaction to the release: never held back');
  assert.equal(cal.window(T + 10 * min).label, 'USD Fed press conference', 'the release still ahead names the window');
  assert.ok(cal.hold(T + 40 * min) && !cal.hold(T + 46 * min), 'entries resume when the last window closes');

  cfg.calendar.mode = 'reduce';
  assert.equal(cal.hold(T), null);
  assert.equal(cal.gate(false, T + 5 * min).sizeMult, 0.5);
  cfg.calendar.mode = 'off';
  assert.equal(cal.gate(false, T), null);
  cfg.calendar.mode = 'block'; cfg.calendar.enabled = false;
  assert.equal(cal.gate(false, T), null);
  assert.equal(cal.brief(T), undefined);
  cfg.calendar.enabled = true;

  // What the models are told.
  const brief = cal.brief(T - 90 * min);
  assert.deepEqual(brief[0], { event: 'USD Federal Funds Rate', impact: 'high', in_min: 90, forecast: '4.25%', previous: '4.00%' });
  assert.equal(brief.length, 3);
  assert.equal(cal.releaseNow(T - 90 * min), undefined);
  assert.equal(cal.releaseNow(T + 2 * min).length, 2, 'the news model is told a print is out right now');
  assert.throws(() => cal.ingest('<html>rate limited</html>'), /not a list/);
  assert.equal(cal.events.length, 5, 'a bad reply keeps the last good copy');
  assert.equal(new EconCalendar(cfg).events.length, 5, 'the schedule survives a restart');
});

test('engine: inside a release window a rule signal is refused, a resting order is pulled, and news still trades', async () => {
  const { Engine } = await import('../src/engine.js');
  const cfg = clone(baseCfg);
  Object.assign(cfg.entry, { mode: 'limit', timeoutSec: 60, onTimeout: 'cancel' });
  Object.assign(cfg.risk, { coinCooldownMin: 0 });
  Object.assign(cfg.calendar, { enabled: true, mode: 'block', beforeMin: 30, afterMin: 15 });
  PaperExchange.reset(cfg);
  const eng = new Engine(cfg);
  const m = eng.market;
  for (const c of ['X', 'Y']) m.assets.set(c, { ...asset, name: c });
  const set = (c, bid, ask) => { m.mids[c] = (bid + ask) / 2; m.bbo.set(c, { bid, ask, t: Date.now() }); };
  set('X', 99.99, 100.01); set('Y', 49.99, 50.01);
  eng.exchange = new PaperExchange(cfg, m);
  eng.equityNow = 1000; eng.risk.update(eng.state, 1000);
  const sig = (coin, side, extra = {}) => ({ ts: Date.now(), coin, side, strategy: 'whale_copy', strength: 0.7, stopPct: 1, tpPct: 2, maxHoldMs: 3600e3, entryTtlMs: 60e3, reason: 'test signal', ...extra });
  const cpi = inMin => eng.calendar.ingest([{ title: 'CPI y/y', country: 'USD', date: new Date(Date.now() + inMin * 60e3).toISOString(), impact: 'High', forecast: '3.7%', previous: '3.7%' }]);

  cpi(120); // two hours away: business as usual
  await eng.handleSignal(sig('X', 'long'));
  assert.ok(eng.state.pending.X, 'an entry order rests while the release is far off');

  cpi(10); // the window is open
  await eng.tick(m.mids);
  assert.equal(eng.state.pending.X, undefined, 'the resting order is pulled');
  assert.match(eng.decisions[0].detail, /cancelled ahead of USD CPI inflation/);
  await eng.handleSignal(sig('Y', 'short'));
  assert.equal(eng.decisions[0].action, 'blocked');
  assert.match(eng.decisions[0].detail, /USD CPI inflation in 10 min/);
  assert.equal(eng.context(sig('Y', 'short'), m.assets.get('Y'), { stopPct: 1, tpPct: 2, leverage: 10 }).scheduled_macro_events[0].event, 'USD CPI y/y');

  await eng.handleSignal(sig('Y', 'short', { strategy: 'news', fast: true }));
  assert.equal(eng.state.meta.Y?.entryType, 'market', 'a news trade goes through');

  cfg.calendar.mode = 'reduce';
  await eng.handleSignal(sig('X', 'long', { ts: Date.now() + 1, strategy: 'news', fast: false }));
  assert.ok(eng.state.pending.X, 'reduce mode lets the entry through');
  assert.match(eng.state.pending.X.note, /size ×0\.5/);
  eng.journal.db.close();
});

// ------------------------------------------------------------------------------------------------ trade study
const { tradeFacts, diagnose, tally, findings } = await import('../src/ai/study.js');

test('study: the facts of a trade and a rule-based reading of why it won or lost', () => {
  const cfg = clone(baseCfg);
  const m = fakeMarket(cfg);
  const bar = 300e3, T0 = Math.floor((Date.now() - 400 * bar) / bar) * bar; // in the past: only closed candles count
  // 300 quiet bars, then: entry bar, a dip that stops a long out, and a rally to the target within half an hour.
  const bars = []; let px = 100;
  const add = (c, h, l) => { bars.push({ t: T0 + bars.length * bar, o: px, h: h ?? Math.max(px, c), l: l ?? Math.min(px, c), c, v: 100 }); px = c; };
  for (let i = 0; i < 300; i++) add(100 + (i % 2 ? 0.1 : -0.1));
  const openedAt = T0 + 300 * bar + 1000;
  add(100.2); add(99.4, 100.3, 98.9); // stopped on this bar (stop at 99)
  const closedAt = T0 + 302 * bar - 1000;
  add(100.5); add(101.6); add(102.4); add(102.2);
  m.candles.set('X:5m', bars);
  const trade = { id: 1, coin: 'X', side: 'long', strategy: 's1', leverage: 10, entry: 100, stop: 99, tp: 102, risk_usd: 25, r: -1.05, pnl: -26.2, fee: 1.2, exit_reason: 'stop', opened_at: openedAt, closed_at: closedAt, reason: 'breakout', ai: '' };
  const f = tradeFacts({ trade, snap: { peakR: 0.3, troughR: -1.05, stopPct: 1, entryType: 'limit' }, market: m, afterMin: 30 });
  assert.equal(f.target_R, 2);
  assert.equal(f.best_R_during, 0.3);
  assert.equal(f.after_exit.reached_target, true);
  assert.ok(f.after_exit.best_R >= 2.3, `price ran to +2.4R after we were out: ${f.after_exit.best_R}`);
  assert.ok(f.at_entry.stop_in_atr_5m > 0);
  const d = diagnose(f);
  assert.equal(d.cause, 'stop_too_tight');
  assert.equal(d.quality, 'flawed');
  assert.match(d.what, /went on to the target/);

  // The same loss with nothing after it, against the hourly trend.
  assert.equal(diagnose({ ...f, after_exit: undefined, at_entry: { trend_1h_pct: -1.2, trend_agreed_with_trade: false } }).cause, 'against_trend');
  assert.equal(diagnose({ result_R: -1, best_R_during: 1.4, worst_R_during: -1, exit: 'stop' }).cause, 'gave_back');
  assert.equal(diagnose({ result_R: -1, best_R_during: 0.1, exit: 'stop', scheduled_releases_during: ['USD CPI y/y'] }).cause, 'news_or_event');
  assert.equal(diagnose({ result_R: -1, best_R_during: 0.1, exit: 'stop', btc_during: { in_trade_direction_pct: -1.1 } }).cause, 'market_move');
  assert.equal(diagnose({ result_R: -1, best_R_during: 0.1, exit: 'stop' }).cause, 'bad_signal');
  assert.equal(diagnose({ result_R: 2, best_R_during: 2, worst_R_during: -0.2, exit: 'take_profit' }).cause, 'worked_as_planned');
  assert.equal(diagnose({ result_R: 0.4, best_R_during: 0.5, worst_R_during: -0.9, exit: 'time_stop' }).cause, 'lucky');

  const posts = [
    ...[1, 2, 3, 4].map(() => ({ strategy: 's1', r: -1, cause: 'stop_too_tight', quality: 'flawed' })),
    { strategy: 's1', r: 2, cause: 'worked_as_planned', quality: 'sound' }, { strategy: 's2', r: -1, cause: 'market_move', quality: 'sound' },
  ];
  const t = tally(posts);
  assert.deepEqual([t.n, t.wins, t.losses, t.sumR, t.soundLosses], [6, 1, 5, -3, 1]);
  assert.equal(t.causes[0].cause, 'stop_too_tight');
  assert.equal(t.strategies[0].strategy, 's1');
  const found = findings(posts);
  assert.match(found[0], /s1: 4 of its 4 losses were “stop too tight” — try a wider stop/);
  assert.match(found[1], /most common way to lose is “stop too tight”: 4 of 5/);
});

test('engine: a closed trade gets a post-mortem; whales and news must be proven on paper first', async () => {
  const { Engine } = await import('../src/engine.js');
  const cfg = clone(baseCfg);
  Object.assign(cfg.entry, { mode: 'market' });
  Object.assign(cfg.risk, { coinCooldownMin: 0, provenOnly: true });
  Object.assign(cfg.study, { enabled: true, delayMin: 0, useAI: true });
  cfg.calendar.enabled = false;
  PaperExchange.reset(cfg);
  const eng = new Engine(cfg);
  const m = eng.market;
  m.assets.set('X', { ...asset, name: 'X', dayVol: 1e9 });
  const set = (bid, ask) => { m.mids.X = (bid + ask) / 2; m.bbo.set('X', { bid, ask, t: Date.now() }); };
  set(99.99, 100.01);
  eng.exchange = new PaperExchange(cfg, m);
  eng.equityNow = 1000; eng.risk.update(eng.state, 1000); eng.ready = true;
  eng.state.pending = {}; eng.state.meta = {}; eng.state.snaps = {}; // the state file is shared with the tests above
  while (await eng.studyDue()) { /* so is the journal: clear the trades those tests closed */ }
  const before = eng.snapshot().study;

  // A followed account with no paper record yet is watched, not copied.
  eng.wallets.copy = () => ({ n: 2, avgR: 0.4, sumR: 0.8, muted: false, proven: false });
  eng.wallets.positioning = () => ({ longs: 1, shorts: 0 });
  m.ensureCoin = async () => true;
  const ev = { address: '0xabc0000000000000000000000000000000000001', coin: 'X', action: 'open', side: 'long', deltaUsd: 1e6, accountPct: 50, leverage: 5 };
  await eng.onWalletEvent(ev);
  assert.equal(eng.decisions[0].action, 'blocked');
  assert.match(eng.decisions[0].detail, /not proven on paper yet \(2 of 6 paper copies, \+0\.4R avg\)/);
  assert.equal(eng.exchange.positions().size, 0);
  eng.wallets.copy = () => ({ n: 8, avgR: 0.4, sumR: 3.2, muted: false, proven: true });
  await eng.onWalletEvent({ ...ev, action: 'increase' });
  assert.ok(eng.state.meta.X, 'a proven account is copied');

  // Stop it out and study it.
  set(98.0, 98.02);
  await eng.tick(m.mids);
  assert.equal(eng.state.meta.X, undefined);
  const [t] = eng.journal.closedTrades('paper', 1);
  assert.ok(eng.state.snaps[t.id].troughR <= -1, 'the worst point was remembered for the post-mortem');
  assert.equal(await eng.studyDue(), 1);
  const pm = eng.journal.postmortem(t.id);
  assert.equal(pm.by, 'rules', 'no AI key: the rule-based reading is kept');
  assert.equal(pm.cause, 'bad_signal');
  assert.ok(pm.what.length > 20 && pm.r < -1);
  assert.equal(eng.state.snaps[t.id], undefined);
  assert.equal(await eng.studyDue(), 0, 'each trade is studied once');
  const snap = eng.snapshot();
  assert.equal(snap.study.posts[0].tradeId, t.id, 'newest first');
  assert.equal(snap.study.posts.length, before.posts.length + 1);
  assert.equal(snap.study.tally.losses, before.tally.losses + 1);
  assert.equal((await eng.tradeChart({ id: t.id })).post.cause, 'bad_signal');

  // News: every tradeable headline is paper-traded, real trades wait for that record.
  set(99.99, 100.01);
  eng.brain = { enabled: true, classifyNews: async () => ({ tradeable: true, coin: 'X', direction: 'short', confidence: 0.9, impact: 0.9, horizonMin: 60, summary: 'test headline' }) };
  m.resolve = c => c; m.snapshot = () => ({ coin: 'X' }); m.atrPct = () => 0.4;
  const item = { coins: ['X'], macro: false, source: 'T', text: 'X hacked', url: '', ts: Date.now(), ageSec: 1 };
  await eng.onNews(item);
  assert.equal(eng.decisions[0].action, 'blocked');
  assert.match(eng.decisions[0].detail, /news trading is not proven on paper yet \(0 of 8/);
  assert.ok(eng.shadow.find('news', 'all', 'X'), 'the headline is traded on paper');
  cfg.risk.provenOnly = false;
  await eng.onNews({ ...item, text: 'X hacked again' });
  assert.equal(eng.state.meta.X?.strategy, 'news', 'with the gate off it trades at once');
  assert.ok(eng.state.meta.X.stopPct >= cfg.risk.minStopPct);
  eng.journal.db.close();
});

test('nzxt display: the price page and its ticker are public, carry market prices only, and the dashboard stays locked', async () => {
  const { startDashboard } = await import('../src/dashboard.js');
  const { Ticker } = await import('../src/ticker.js');
  const T0 = Date.now() - 300 * 300e3;
  const bars = Array.from({ length: 300 }, (_, i) => ({ t: T0 + i * 300e3, o: 100 + i, h: 101 + i, l: 99 + i, c: 100.5 + i }));
  const market = { price: c => ({ SOL: 150.123456, BTC: 104250.4, ETH: 3412.55 }[c] ?? 0), assets: new Map([['SOL', { prevDayPx: 140 }], ['BTC', { prevDayPx: 105000 }]]), candles: new Map([['SOL:5m', bars]]) };
  let asked = 0;
  const ticker = new Ticker(market, async () => { asked++; return { data: [{ value: '34', value_classification: 'Fear<script>' }] }; });
  const v = ticker.view(1e12);
  assert.deepEqual(v.coins.map(c => c.coin), ['SOL', 'BTC', 'ETH']);
  assert.deepEqual([v.coins[0].price, v.coins[0].change24h, v.coins[1].change24h, v.coins[2].change24h], [150.123, 7.23, -0.71, null]);
  assert.equal(v.coins[0].spark.length, 49, 'one point every half hour for a day, plus the live price');
  assert.equal(v.coins[0].spark.at(-1), 150.123);
  assert.deepEqual(v.coins[1].spark, [], 'a coin without history still has a price');
  assert.equal(ticker.view(1e12 + 500), v, 'rebuilt at most once a second');
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(ticker.view(Date.now()).fearGreed, { value: 34, label: 'Fearscript' });
  ticker.view(Date.now() + 5000);
  assert.equal(asked, 1, 'the index is read once an hour, not on every request');

  const server = startDashboard({ market, snapshot: () => ({ secret: 'account data' }) }, { port: 0, host: '127.0.0.1', ticker });
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await fetch(`${base}/nzxt?kraken=1`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('x-frame-options'), null, 'NZXT CAM shows the page inside its own window');
    assert.match(await page.text(), /onMonitoringDataUpdate/);
    const tick = await fetch(`${base}/api/ticker`);
    assert.equal(tick.status, 200);
    const body = await tick.json();
    assert.deepEqual(Object.keys(body).sort(), ['coins', 'fearGreed', 'pet', 't']);
    assert.deepEqual([body.pet.mood, body.pet.by, body.pet.score], ['happy', 'stock', 3.26], 'no AI client here, so the pet speaks its stock lines');
    assert.equal((await fetch(`${base}/api/state`)).status, 401, 'everything else still needs the password');
    assert.equal((await fetch(`${base}/`, { redirect: 'manual' })).status, 302);
    assert.equal((await fetch(`${base}/login`)).headers.get('x-frame-options'), 'DENY');
  } finally { server.close(); }
});

test('market pet: the mood follows the day, the AI writes its line within limits, stock lines cover every failure', async () => {
  const { Pet, cleanLine } = await import('../src/pet.js');
  const coins = (a, b, c) => [{ coin: 'SOL', price: 100, change24h: a, spark: [98, 99, 100] }, { coin: 'BTC', price: 1, change24h: b, spark: [] }, { coin: 'ETH', price: 1, change24h: c, spark: [] }];
  const wait = () => new Promise(r => setTimeout(r, 5));
  const MIN = 60e3, T = Date.now();

  assert.equal(new Pet().view(coins(null, null, null), null, T), null, 'nothing to feel before the first prices');
  for (const [day, mood] of [[7, 'moon'], [2, 'happy'], [-0.5, 'calm'], [-3, 'worried'], [-9, 'wrecked']]) {
    const v = new Pet().view(coins(day, day, day), null, T);
    assert.deepEqual([v.mood, v.by, v.name, typeof v.line], [mood, 'stock', 'Mochi', 'string']);
  }
  const steady = new Pet();
  assert.equal(steady.view(coins(1.6, 1.6, 1.6), null, T).mood, 'happy');
  assert.equal(steady.view(coins(1.4, 1.4, 1.4), null, T).mood, 'happy', 'a hair under the line does not flip the mood');
  assert.equal(steady.view(coins(1, 1, 1), null, T).mood, 'calm');

  const asked = [];
  const llm = { enabled: true, usage: { usd: 0 }, cfg: { dailyBudgetUsd: 5 }, json: async q => { asked.push(q); return { line: '  "SOL is <b>up</b> six percent and I feel\n nothing"  ' }; } };
  const pet = new Pet(llm, { ai: { fastModel: 'fast-model' }, display: { pet: { name: 'Bit' } } });
  assert.equal(pet.view(coins(6, 7, 8), { value: 80, label: 'Greed' }, T).by, 'stock', 'a stock line while the first one is being written');
  await wait();
  const said = pet.view(coins(6, 7, 8), null, T + 1000);
  assert.deepEqual([said.name, said.mood, said.by, said.line], ['Bit', 'moon', 'ai', 'SOL is b up /b six percent and I feel nothing'], 'markup and quotes never reach the page');
  assert.deepEqual([asked.length, asked[0].model, asked[0].tag, asked[0].retries], [1, 'fast-model', 'pet', 0]);
  assert.ok(asked[0].maxTokens <= 150, 'a line is a few words, not an essay');
  assert.deepEqual(Object.keys(asked[0].user).sort(), ['average_change_24h_pct', 'coins', 'fear_greed', 'mood', 'recent_lines'], 'the model sees market numbers only');
  assert.equal(asked[0].user.coins[0].change_1h_pct, 2.04);

  pet.view(coins(6, 7, 8), null, T + 5 * MIN); await wait();
  assert.equal(asked.length, 1, 'one line every ten minutes, however often the display asks');
  pet.view(coins(6, 7, 8), null, T + 11 * MIN); await wait();
  assert.equal(asked.length, 2);
  assert.deepEqual(asked[1].user.recent_lines, ['SOL is b up /b six percent and I feel nothing'], 'it is shown what it said before');
  const turned = pet.view(coins(-6, -7, -8), null, T + 12 * MIN); await wait();
  assert.deepEqual([turned.mood, turned.by, asked.length], ['wrecked', 'stock', 2], 'a line written for another mood is dropped, and the model is not asked again within three minutes');
  pet.view(coins(-6, -7, -8), null, T + 15 * MIN); await wait();
  assert.equal(asked.length, 3, 'a change of mood gets a new line without waiting the full ten minutes');

  const spent = new Pet({ ...llm, usage: { usd: 4.1 } }, {});
  spent.view(coins(6, 7, 8), null, T); await wait();
  assert.equal(asked.length, 3, 'past 80% of the daily AI budget the pet stops asking');
  const off = new Pet(llm, { display: { pet: { useAI: false } } });
  off.view(coins(6, 7, 8), null, T); await wait();
  assert.equal(asked.length, 3);
  const broken = new Pet({ ...llm, json: async () => { throw new Error('model down'); } }, {});
  broken.view(coins(6, 7, 8), null, T); await wait();
  assert.equal(broken.view(coins(6, 7, 8), null, T + 1000).by, 'stock');
  const silent = new Pet({ ...llm, json: async () => ({ line: ' <> ' }) }, {});
  silent.view(coins(6, 7, 8), null, T); await wait();
  assert.equal(silent.view(coins(6, 7, 8), null, T + 1000).by, 'stock', 'an empty reply is not a line');
  assert.ok(cleanLine('word '.repeat(60)).length <= 90);
});
