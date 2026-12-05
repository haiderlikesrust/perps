import { FEATURES, PRICE_FEATURES } from '../indicators.js';
import { clamp } from '../util.js';

// A rule strategy ("genome") is plain data, never code:
// {
//   name, description, timeframe: '5m' | '15m' | '1h',
//   long:  [[lhs, op, rhs], ...]   all conditions must hold on the bar that just closed
//   short: [[lhs, op, rhs], ...]
//   stopAtr, tpAtr      stop / target distance in multiples of ATR(14)
//   maxHoldBars         time stop
//   leverage            wish; the risk manager has the final word
// }
// lhs is a feature name; rhs is a feature name or a number.
// That keeps AI-written strategies safe to run: they can only ever compare indicators.

export const OPS = ['>', '<', '>=', '<=', 'cross_above', 'cross_below'];
export const TFS = ['5m', '15m', '1h'];

const val = (x, f, i) => (typeof x === 'number' ? x : f[x][i]);

function holds([l, op, r], f, i) {
  const a = val(l, f, i), b = val(r, f, i);
  switch (op) {
    case '>': return a > b;
    case '<': return a < b;
    case '>=': return a >= b;
    case '<=': return a <= b;
    case 'cross_above': return i > 0 && val(l, f, i - 1) <= val(r, f, i - 1) && a > b;
    case 'cross_below': return i > 0 && val(l, f, i - 1) >= val(r, f, i - 1) && a < b;
    default: return false;
  }
}

const all = (conds, f, i) => conds.length > 0 && conds.every(c => holds(c, f, i));

/** 'long' | 'short' | null for bar i of feature set f. */
export function signalAt(g, f, i) {
  const L = all(g.long, f, i), S = all(g.short, f, i);
  if (L === S) return null; // neither, or contradictory
  return L ? 'long' : 'short';
}

function cleanConds(raw, side, errors) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) { errors.push(`${side} must be an array`); return []; }
  if (raw.length > 6) errors.push(`${side}: at most 6 conditions`);
  const out = [];
  for (const c of raw.slice(0, 6)) {
    if (!Array.isArray(c) || c.length !== 3) { errors.push(`${side}: each condition is [lhs, op, rhs]`); continue; }
    let [l, op, r] = c;
    if (typeof l !== 'string' || !(l in FEATURES)) { errors.push(`${side}: unknown feature "${l}"`); continue; }
    if (!OPS.includes(op)) { errors.push(`${side}: unknown operator "${op}"`); continue; }
    if (typeof r === 'string' && r.trim() !== '' && Number.isFinite(Number(r))) r = Number(r);
    if (typeof r === 'string') {
      if (!(r in FEATURES)) { errors.push(`${side}: unknown feature "${r}"`); continue; }
      if (PRICE_FEATURES.has(l) !== PRICE_FEATURES.has(r)) { errors.push(`${side}: "${l}" and "${r}" are not comparable (price level vs oscillator)`); continue; }
    } else if (typeof r === 'number' && Number.isFinite(r)) {
      if (PRICE_FEATURES.has(l)) { errors.push(`${side}: "${l}" is a price level; compare it to another price feature, not a constant`); continue; }
    } else { errors.push(`${side}: bad right-hand side`); continue; }
    out.push([l, op, r]);
  }
  return out;
}

const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);

/** Validate and normalise an untrusted genome (e.g. from the LLM). */
export function validateGenome(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['not an object'] };
  const name = slug(raw.name);
  if (!name) errors.push('missing name');
  const timeframe = TFS.includes(raw.timeframe) ? raw.timeframe : (errors.push(`timeframe must be one of ${TFS.join(', ')}`), '5m');
  const long = cleanConds(raw.long, 'long', errors), short = cleanConds(raw.short, 'short', errors);
  if (!long.length && !short.length) errors.push('needs at least one long or short condition');
  const n = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? clamp(Number(v), lo, hi) : d);
  const genome = {
    name, description: String(raw.description || '').slice(0, 240), timeframe, long, short,
    stopAtr: n(raw.stopAtr, 0.5, 6, 1.5), tpAtr: n(raw.tpAtr, 0.5, 15, 3),
    maxHoldBars: Math.round(n(raw.maxHoldBars, 3, 600, 48)), leverage: Math.round(n(raw.leverage, 1, 50, 20)),
  };
  return { ok: errors.length === 0, errors, genome };
}

/** Stable fingerprint of the trading logic (ignores name/description) to spot duplicates. */
export const fingerprint = g => JSON.stringify([g.timeframe, g.long, g.short, g.stopAtr, g.tpAtr, g.maxHoldBars]);
