import test from 'node:test';
import assert from 'node:assert/strict';
import cfg from '../config.js';
import { Risk } from '../src/risk.js';
import { validateGenome, signalAt } from '../src/strategies/dsl.js';
import { computeFeatures } from '../src/indicators.js';
import { simulate, metrics } from '../src/strategies/backtest.js';
import { extractJson } from '../src/util.js';
import { keywordClassify } from '../src/news.js';

const asset = { name: 'TEST', szDecimals: 3, maxLeverage: 40 };

test('risk: loss at the stop equals the configured risk', () => {
  const risk = new Risk(cfg);
  const p = risk.plan({ equity: 1000, asset, px: 100, side: 'long', stopPct: 1, tpPct: 3, leverage: 25, sizeMult: 1 });
  assert.ok(p.ok);
  assert.ok(Math.abs(p.riskUsd - 1000 * cfg.risk.riskPerTradePct / 100) < 0.2, `risk ${p.riskUsd}`);
  assert.ok(p.stopPx < 100 && p.tpPx > 100);
  assert.ok(p.leverage <= cfg.risk.maxLeverage);
});

test('risk: leverage is cut so the stop sits inside the liquidation distance', () => {
  const risk = new Risk(cfg);
  const p = risk.plan({ equity: 1000, asset, px: 100, side: 'short', stopPct: 5, tpPct: 10, leverage: 25, sizeMult: 1 });
  assert.ok(p.ok);
  const liqDistPct = (1 / p.leverage - 1 / (2 * asset.maxLeverage)) * 100;
  assert.ok(p.stopPct < liqDistPct, `stop ${p.stopPct}% vs liquidation ${liqDistPct}% at ${p.leverage}x`);
  assert.ok(p.stopPx > 100);
});

test('risk: exposure caps and minimum size are enforced', () => {
  const risk = new Risk(cfg);
  const capped = risk.plan({ equity: 1000, asset, px: 100, side: 'long', stopPct: 0.4, tpPct: 1, leverage: 25, sizeMult: 1.5 });
  assert.ok(capped.margin <= 1000 * cfg.risk.maxMarginPerTradePct / 100 + 0.01);
  assert.equal(risk.plan({ equity: 20, asset, px: 100, side: 'long', stopPct: 5, tpPct: 10, leverage: 5 }).ok, false);
  assert.equal(risk.plan({ equity: 1000, asset, px: 100, side: 'long', stopPct: 1, tpPct: 2, leverage: 25, openNotional: 1000 * cfg.risk.maxTotalNotionalX }).ok, false);
});

test('risk: circuit breakers', () => {
  const risk = new Risk(cfg);
  const st = {};
  assert.equal(risk.update(st, 1000), null);
  assert.match(risk.update(st, 1000 * (1 - cfg.risk.dailyLossLimitPct / 100) - 1).reason, /daily loss/);
  assert.ok(risk.blocked(st, 'BTC', 0));
  const trip = risk.update(st, 1000 * (1 - cfg.risk.maxDrawdownPct / 100) - 1);
  assert.ok(trip.flatten);
  assert.match(risk.blocked(st, 'BTC', 0), /halted/);
});

test('dsl: rejects unknown features, code-like input and unit mix-ups', () => {
  assert.equal(validateGenome({ name: 'x', timeframe: '5m', long: [['process.exit()', '>', 1]], short: [] }).ok, false);
  assert.equal(validateGenome({ name: 'x', timeframe: '5m', long: [['close', '>', 50]], short: [] }).ok, false);
  assert.equal(validateGenome({ name: 'x', timeframe: '5m', long: [['rsi14', '>', 'ema21']], short: [] }).ok, false);
  assert.equal(validateGenome({ name: 'x', timeframe: '2d', long: [['rsi14', '<', 30]] }).ok, false);
  const v = validateGenome({ name: 'Good One!', timeframe: '15m', long: [['rsi14', '<', '30'], ['close', '>', 'ema200']], short: [], stopAtr: 99, tpAtr: 2, maxHoldBars: 1e9 });
  assert.ok(v.ok, v.errors.join());
  assert.equal(v.genome.name, 'good_one');
  assert.equal(v.genome.stopAtr, 6);
  assert.equal(v.genome.maxHoldBars, 600);
  assert.equal(v.genome.long[0][2], 30);
});

function synthetic(n = 900) {
  // Deterministic wavy uptrend with volume bursts.
  const out = []; let p = 100, seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let i = 0; i < n; i++) {
    const o = p; p *= 1 + 0.0006 + Math.sin(i / 23) * 0.004 + (rnd() - 0.5) * 0.006;
    out.push({ t: i * 300e3, o, h: Math.max(o, p) * (1 + rnd() * 0.002), l: Math.min(o, p) * (1 - rnd() * 0.002), c: p, v: 100 + rnd() * 400 });
  }
  return out;
}

test('features + backtest: runs end to end and costs reduce results', () => {
  const f = computeFeatures(synthetic());
  assert.equal(f.close.length, 900);
  assert.ok(f.rsi14[899] >= 0 && f.rsi14[899] <= 100);
  assert.ok(f.atr_pct[899] > 0);
  assert.ok(f.donch_hi20[899] >= f.close[898] * 0.9);
  const g = validateGenome({ name: 'dip', timeframe: '5m', long: [['rsi14', '<', 40], ['trend', '>', 0]], short: [], stopAtr: 2, tpAtr: 4, maxHoldBars: 50 }).genome;
  const series = new Map([['TEST', f]]);
  const free = metrics(simulate(g, series, { costPct: 0, minStopPct: 0.35, maxStopPct: 6 }));
  const paid = metrics(simulate(g, series, { costPct: 0.13, minStopPct: 0.35, maxStopPct: 6 }));
  assert.ok(free.n > 3, `only ${free.n} trades`);
  assert.equal(free.n, paid.n);
  assert.ok(paid.sumR < free.sumR);
  let fired = 0; for (let i = 210; i < f.n; i++) if (signalAt(g, f, i)) fired++;
  assert.ok(fired >= free.n);
});

test('extractJson handles fences and chatter', () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('Sure!\n```json\n{"a": 2}\n```'), { a: 2 });
  assert.deepEqual(extractJson('Here: {"a": {"b": 3}} done'), { a: { b: 3 } });
  assert.throws(() => extractJson('nope'));
});

test('keyword news fallback only fires on unambiguous single-coin headlines', () => {
  assert.equal(keywordClassify({ text: 'Protocol X hacked, funds drained', coins: ['XYZ'] }).direction, 'short');
  assert.equal(keywordClassify({ text: 'Exchange will list ABC tomorrow', coins: ['ABC'] }).direction, 'long');
  assert.equal(keywordClassify({ text: 'Bitcoin rallies as traders cheer', coins: ['BTC'] }).tradeable, false);
  assert.equal(keywordClassify({ text: 'Exchange hacked', coins: ['A', 'B'] }).tradeable, false);
});
