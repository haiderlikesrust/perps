import { log, readJson, writeJson } from './util.js';

const FILE = 'settings.json';

// Everything that may be changed from the dashboard, with the range it is allowed to take.
// Anything not listed here — the trading mode above all — can only be changed in config.js on the machine itself.
const N = (key, label, min, max, step, unit, help) => ({ key, label, type: 'number', min, max, step, unit, help });
const B = (key, label, help) => ({ key, label, type: 'bool', help });
const E = (key, label, options, help) => ({ key, label, type: 'enum', options, help });

export const SPEC = [
  { group: 'Risk per trade', desc: 'How much one trade can lose, and how large it can be.', items: [
    N('risk.riskPerTradePct', 'Risk per trade', 0.1, 10, 0.1, '% of equity', 'Lost if the stop is hit. The single most important number.'),
    N('risk.maxLeverage', 'Max leverage', 1, 50, 1, 'x', 'Also capped by each coin\'s own limit.'),
    N('risk.maxMarginPerTradePct', 'Max margin per trade', 5, 100, 1, '% of equity'),
    N('risk.minStopPct', 'Tightest stop', 0.1, 3, 0.05, '%', 'Tighter stops mean bigger positions and more fees per unit of risk. Below 0.8% fees alone cost about 0.1R per trade.'),
    N('risk.maxStopPct', 'Widest stop', 1, 15, 0.5, '%'),
  ] },
  { group: 'What gets real money', desc: 'How much proof a strategy, a whale account or the news feed needs before it trades the account.', items: [
    B('risk.provenOnly', 'Only trade what is proven on paper', 'On = nothing trades the account until its own paper record is profitable. Off = the best untested ones also trade, smaller.'),
    N('evolution.forward.minTrades', 'Paper trades needed', 5, 60, 1, ''),
    N('evolution.forward.minAvgR', 'Min paper result', -0.1, 0.5, 0.01, 'R avg'),
    N('evolution.forward.minT', 'Min t-score', 0, 3, 0.1, '', 'How clearly the paper result must beat luck. 0 = any positive average counts.'),
    N('wallets.copyScore.minTrades', 'Paper copies before a whale is judged', 3, 40, 1, ''),
    N('news.paper.minTrades', 'Paper news trades needed', 3, 40, 1, ''),
    N('evolution.retireMinTrades', 'Fire a strategy after', 3, 30, 1, 'real trades'),
    N('evolution.retireSumR', '… if its real total is at or below', -15, -1, 0.5, 'R'),
  ] },
  { group: 'Exposure', desc: 'How much can be open at the same time.', items: [
    N('risk.maxOpenPositions', 'Max open positions', 1, 12, 1, '', 'Resting entry orders count.'),
    N('risk.maxSameSidePositions', 'Max same direction', 1, 12, 1, '', 'Longs (or shorts) at once.'),
    N('risk.maxNetExposureX', 'Max net exposure', 1, 50, 0.5, '× equity', 'Long minus short notional.'),
    N('risk.maxTotalNotionalX', 'Max total exposure', 1, 50, 0.5, '× equity'),
    N('risk.coinCooldownMin', 'Coin cooldown', 0, 240, 5, 'min', 'No re-entry on a coin after closing it.'),
  ] },
  { group: 'Stops and circuit breakers', desc: 'When stops move, and when the bot stops trading by itself.', items: [
    N('risk.breakevenAtR', 'Move stop to entry at', 0.3, 5, 0.1, 'R'),
    N('risk.trailStartR', 'Start trailing at', 0.5, 10, 0.1, 'R'),
    N('risk.trailDistR', 'Trail distance', 0.3, 5, 0.1, 'R'),
    N('risk.dailyLossLimitPct', 'Daily loss limit', 1, 50, 1, '%', 'No new trades for the rest of the UTC day.'),
    N('risk.maxDrawdownPct', 'Max drawdown', 5, 90, 1, '%', 'From the equity peak: closes everything and halts.'),
    N('risk.reverseStrength', 'Reversal strength', 0.3, 1, 0.05, '', 'An opposite signal this strong closes a position.'),
  ] },
  { group: 'Order entry', desc: 'How trades are put on the book.', items: [
    E('entry.mode', 'Entry orders', ['limit', 'market'], 'Limit = resting order, a third of the fee, may not fill. News always uses market.'),
    N('entry.timeoutSec', 'Whale-copy limit wait', 15, 600, 5, 's', 'Rule strategies wait one bar of their timeframe.'),
    E('entry.onTimeout', 'If a limit does not fill', ['cancel', 'market'], 'Market = chase it (backtests assume cancel).'),
  ] },
  { group: 'AI', desc: 'The daily budget and how much say the AI has.', items: [
    N('ai.dailyBudgetUsd', 'Daily AI budget', 0, 100, 0.5, '$', 'Past this the bot runs on rules until tomorrow (UTC).'),
    B('ai.approveTrades', 'AI approves trades', 'Off = rule signals trade without asking.'),
    N('ai.minConfidence', 'Min AI confidence', 0.3, 0.95, 0.05, ''),
    N('ai.reviewMinutes', 'Position review every', 0, 120, 1, 'min', '0 = off.'),
  ] },
  { group: 'Trade review', desc: 'The post-mortem written after every closed trade, and the lessons drawn from them.', items: [
    B('study.enabled', 'Study every closed trade', 'Why it won or lost: cause, what happened, what to avoid, what to change.'),
    B('study.useAI', 'AI writes the post-mortem', 'Off = a rule-based reading only, which costs nothing. About half a cent per trade when on.'),
    N('study.delayMin', 'Wait after the close', 5, 240, 5, 'min', 'So the study can see what price did after the exit.'),
    N('study.minTrades', 'Trades before drawing lessons', 3, 50, 1, ''),
  ] },
  { group: 'News', desc: 'Which headlines are strong and fresh enough to trade.', items: [
    N('news.minScore', 'Min news score', 0.2, 1, 0.05, '', 'Confidence × impact needed to trade.'),
    N('news.maxAgeSec', 'Max news age', 10, 600, 10, 's'),
    B('news.tradeWithoutAI', 'Trade news without AI', 'Keyword matching only — weak.'),
  ] },
  { group: 'Economic calendar', desc: 'What happens around scheduled releases such as Fed decisions and CPI (schedule from Forex Factory).', items: [
    B('calendar.enabled', 'Use the economic calendar', 'Off = the bot ignores scheduled releases completely.'),
    E('calendar.mode', 'Around a release', ['block', 'reduce', 'off'], 'Block = no new entries. Reduce = smaller size. Off = only the AI is told. News trades are never held back.'),
    E('calendar.impact', 'Which releases', ['High', 'Medium'], 'High = rates, CPI, jobs. Medium adds the second tier.'),
    N('calendar.beforeMin', 'Window opens', 0, 240, 5, 'min before'),
    N('calendar.afterMin', 'Window closes', 0, 240, 5, 'min after'),
    N('calendar.sizeMult', 'Size in reduce mode', 0.1, 1, 0.05, '×'),
  ] },
  { group: 'Whale copying', desc: 'Which moves by followed accounts get copied.', items: [
    N('wallets.minNotionalUsd', 'Min move size', 1000, 5e6, 1000, '$'),
    N('wallets.minAccountPct', 'Min share of their account', 0.5, 50, 0.5, '%'),
    B('wallets.copyExits', 'Follow them out', 'Close our copy when the account closes.'),
    N('wallets.copyScore.minAvgR', 'Min paper result to copy', -0.5, 0.5, 0.01, 'R avg'),
  ] },
  { group: 'Strategies', desc: 'What a strategy needs before it trades the account.', items: [
    B('evolution.forward.enabled', 'Paper-test strategies', 'Every strategy also trades on paper against live prices.'),
    B('evolution.oneFamily', 'One live slot per idea', 'Near-copies of one strategy (same chart, same trigger) do not all trade at once.'),
    N('evolution.forward.unprovenSizeMult', 'Size while unproven', 0.2, 1, 0.05, '×'),
    N('evolution.maxActive', 'Max live strategies', 1, 16, 1, ''),
    N('evolution.minActive', 'Min live strategies', 0, 8, 1, '', 'Filled with unproven ones if needed — only when “Only trade what is proven” is off.'),
    N('evolution.everyHours', 'Research round every', 1, 48, 1, 'h'),
  ] },
  { group: 'Strategy lab', desc: 'The background factory that builds new strategies and tests them on paper.', items: [
    B('lab.enabled', 'Run the strategy lab', 'Builds and paper-tests new strategies in the background. Free: no AI calls.'),
    N('lab.batchSize', 'Strategies built per round', 50, 2000, 50, ''),
    N('lab.everyMinutes', 'New round every', 5, 720, 5, 'min'),
    N('lab.maxPaper', 'Paper-test slots', 5, 150, 5, '', 'Candidates trading on paper at once.'),
    N('lab.minBacktestT', 'Backtest bar (t-score)', 1, 6, 0.1, '', 'Higher = fewer, stronger candidates reach the paper test.'),
    N('lab.minPaperTrades', 'Paper trades to graduate', 8, 60, 1, ''),
    N('lab.minAvgR', 'Min paper result to graduate', 0, 1, 0.01, 'R avg'),
    N('lab.minT', 'Min t-score to graduate', 0.5, 4, 0.1, '', 'How clearly the result beats luck. 1.5 is lenient, 2.5 strict.'),
    N('lab.minDays', 'Trading days to graduate', 1, 14, 1, 'days'),
    N('lab.maxAgeDays', 'Give up on a candidate after', 2, 60, 1, 'days'),
    N('lab.probationTrades', 'Probation trades', 0, 30, 1, '', 'First real trades of a graduate, at reduced size.'),
  ] },
];

const ITEMS = new Map(SPEC.flatMap(g => g.items).map(i => [i.key, i]));
const get = (o, key) => key.split('.').reduce((x, k) => x?.[k], o);
const set = (o, key, v) => { const ks = key.split('.'); const last = ks.pop(); ks.reduce((x, k) => (x[k] ??= {}), o)[last] = v; };

/** Check one value against its spec. Returns { ok, value } or { ok: false, error }. */
export function validate(key, raw) {
  const it = ITEMS.get(key);
  if (!it) return { ok: false, error: `${key} cannot be changed here` };
  if (it.type === 'bool') return typeof raw === 'boolean' ? { ok: true, value: raw } : { ok: false, error: `${it.label}: must be on or off` };
  if (it.type === 'enum') return it.options.includes(raw) ? { ok: true, value: raw } : { ok: false, error: `${it.label}: must be one of ${it.options.join(', ')}` };
  const v = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(v)) return { ok: false, error: `${it.label}: not a number` };
  if (v < it.min || v > it.max) return { ok: false, error: `${it.label}: must be between ${it.min} and ${it.max}` };
  return { ok: true, value: Number.isInteger(it.step) ? Math.round(v) : v };
}

let defaults = null; // config.js values, remembered before any override is applied

/** At startup: layer the saved dashboard changes over config.js. Invalid or outdated entries are ignored. */
export function applyOverrides(cfg) {
  defaults = Object.fromEntries([...ITEMS.keys()].map(k => [k, get(cfg, k)]));
  const saved = readJson(FILE, {});
  const applied = [];
  for (const [k, raw] of Object.entries(saved)) {
    const v = validate(k, raw);
    if (v.ok && v.value !== get(cfg, k)) { set(cfg, k, v.value); applied.push(k); }
  }
  if (applied.length) log('settings', `${applied.length} setting(s) changed on the dashboard are in effect: ${applied.join(', ')}`);
  return applied;
}

/** What the dashboard shows: every editable setting with its current value and the config.js default. */
export function describe(cfg) {
  return SPEC.map(g => ({ group: g.group, desc: g.desc, items: g.items.map(i => ({ ...i, value: get(cfg, i.key), default: defaults ? defaults[i.key] : get(cfg, i.key) })) }));
}

/**
 * Apply changes from the dashboard: { key: value } to set, and/or a list of keys to put back to the config.js value.
 * All-or-nothing: if any value is invalid, nothing changes. The config object is mutated in place, so the running
 * bot uses the new values on its next decision.
 */
export function updateSettings(cfg, { changes = {}, reset = [] } = {}) {
  if (!defaults) applyOverrides(cfg);
  const next = {}, errors = [];
  for (const [k, raw] of Object.entries(changes || {})) { const v = validate(k, raw); if (v.ok) next[k] = v.value; else errors.push(v.error); }
  for (const k of Array.isArray(reset) ? reset : []) { if (ITEMS.has(k)) next[k] = defaults[k]; else errors.push(`${k} cannot be changed here`); }
  const after = k => (k in next ? next[k] : get(cfg, k));
  if (after('risk.minStopPct') >= after('risk.maxStopPct')) errors.push('Tightest stop must be smaller than the widest stop');
  if (after('evolution.minActive') > after('evolution.maxActive')) errors.push('Min live strategies cannot exceed the max');
  if (after('lab.minPaperTrades') > (cfg.lab?.maxPaperTrades ?? 120)) errors.push(`Paper trades to graduate cannot exceed ${cfg.lab?.maxPaperTrades ?? 120}`);
  if (after('risk.maxSameSidePositions') > after('risk.maxOpenPositions')) next['risk.maxSameSidePositions'] = after('risk.maxOpenPositions');
  if (errors.length) return { ok: false, errors, changed: [] };
  const saved = readJson(FILE, {}), changed = [];
  for (const [k, v] of Object.entries(next)) {
    const was = get(cfg, k);
    if (was !== v) { set(cfg, k, v); changed.push(k); log('settings', `${ITEMS.get(k).label}: ${was} → ${v} (dashboard)`, 'warn'); }
    if (v === defaults[k]) delete saved[k]; else saved[k] = v;
  }
  writeJson(FILE, saved);
  return { ok: true, errors: [], changed };
}
