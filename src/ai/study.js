import { round } from '../util.js';

/**
 * Post-trade study: why did a trade win or lose?
 *
 * For every closed trade the bot collects the facts (the plan, how far price went for and against it, what price did
 * after the exit, the trend and the move it entered into, what Bitcoin did meanwhile, headlines and scheduled releases
 * during it), reads them with a few plain rules, and — when an AI key is set — has a model write the post-mortem.
 * The post-mortems are tallied per cause and per strategy; a research model later turns them into lessons, conditions
 * to avoid (given to the trade-approval model) and ideas to add (given to the strategy researcher).
 */

export const CAUSES = {
  worked_as_planned: 'Worked as planned',
  lucky: 'Won, but nearly stopped first',
  gave_back: 'Gave back open profit',
  stop_too_tight: 'Stop too tight',
  against_trend: 'Fought the trend',
  late_entry: 'Entered too late',
  market_move: 'Whole market moved against it',
  news_or_event: 'News or a scheduled release',
  bad_signal: 'Never worked',
  chop: 'Choppy, no follow-through',
  ran_out_of_time: 'Ran out of time',
  other: 'Other',
};

// What to try for each cause — used for the plain-counting findings; the AI writes its own.
export const REMEDY = {
  gave_back: 'take profit sooner or trail the stop closer',
  stop_too_tight: 'try a wider stop (more ATR)',
  against_trend: 'add a 1-hour trend filter',
  late_entry: 'skip entries after the coin has already run',
  market_move: 'check what Bitcoin is doing before entering',
  news_or_event: 'stand aside around headlines and releases',
  bad_signal: 'the entry rule itself is the problem',
  chop: 'skip ranging markets',
  ran_out_of_time: 'shorten the target or lengthen the hold',
};

const BAR = 300e3;
/** Index of the last element whose time is <= ts (times ascending), or -1. */
function lastAt(times, ts) {
  let lo = 0, hi = times.length - 1, ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (times[mid] <= ts) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans;
}
const r2 = x => (Number.isFinite(x) ? round(x, 2) : undefined);

/** Everything measurable about one closed trade. `t` is the journal row, `snap` what the engine remembered at the close. */
export function tradeFacts({ trade: t, snap = {}, market, news = null, calendar = null, afterMin = 30 }) {
  const dir = t.side === 'long' ? 1 : -1;
  const stopPct = snap.stopPct ?? Math.abs(t.stop / t.entry - 1) * 100;
  const riskDist = (t.entry * stopPct) / 100 || t.entry * 0.01;
  const R = px => (dir * (px - t.entry)) / riskDist;
  const f = {
    coin: t.coin, side: t.side, strategy: t.strategy, leverage: t.leverage,
    entry_reason: String(t.reason || '').slice(0, 260) || undefined, ai_note_at_entry: String(t.ai || '').slice(0, 220) || undefined, entry_type: snap.entryType,
    result_R: r2(t.r), pnl_usd: r2(t.pnl), fees_R: t.risk_usd > 0 ? r2(t.fee / t.risk_usd) : undefined, exit: t.exit_reason,
    held_min: Math.round((t.closed_at - t.opened_at) / 60e3), opened_utc: new Date(t.opened_at).toISOString().slice(0, 16).replace('T', ' '),
    stop_pct: r2(stopPct), target_R: r2(Math.abs(t.tp - t.entry) / riskDist),
  };

  // How far it went for and against us while open: from ticks when the engine tracked them, else from 5-minute candles.
  const bars = market.candles.get(`${t.coin}:5m`) || [];
  const during = bars.filter(b => b.t + BAR > t.opened_at && b.t < t.closed_at);
  if (Number.isFinite(snap.peakR)) { f.best_R_during = r2(snap.peakR); f.worst_R_during = r2(snap.troughR ?? Math.min(0, t.r)); }
  else if (during.length) {
    // The candles of the entry and the exit also hold prices from before and after the trade, so the best point only
    // counts candles that lie wholly inside it: a profit the trade never saw must not be reported as given back.
    const inside = during.filter(b => b.t >= t.opened_at && b.t + BAR <= t.closed_at);
    const hi = Math.max(...during.map(b => b.h)), lo = Math.min(...during.map(b => b.l));
    const best = inside.length ? R(dir > 0 ? Math.max(...inside.map(b => b.h)) : Math.min(...inside.map(b => b.l))) : 0;
    f.best_R_during = r2(Math.max(t.r, 0, best)); f.worst_R_during = r2(Math.max(-1.3, Math.min(t.r, 0, R(dir > 0 ? lo : hi))));
    f.excursions_are = 'approximate (from candles)';
  }

  // What price did once we were out. Measured from our entry, in the same R.
  const after = bars.filter(b => b.t >= t.closed_at && b.t < t.closed_at + afterMin * 60e3);
  if (after.length) {
    const hi = Math.max(...after.map(b => b.h)), lo = Math.min(...after.map(b => b.l));
    f.after_exit = {
      minutes: Math.round((after.at(-1).t + BAR - t.closed_at) / 60e3), best_R: r2(R(dir > 0 ? hi : lo)), worst_R: r2(R(dir > 0 ? lo : hi)),
      reached_target: dir > 0 ? hi >= t.tp : lo <= t.tp, reached_original_stop: dir > 0 ? lo <= t.stop : hi >= t.stop,
    };
  }

  // The market it entered into.
  const f5 = market.features(t.coin, '5m'), f1 = market.features(t.coin, '1h');
  const at = {};
  if (f5) {
    const j = lastAt(f5.t, t.opened_at - BAR);
    if (j >= 0) {
      const ret = n => (j - n >= 0 ? (f5.close[j] / f5.close[j - n] - 1) * 100 : NaN);
      at.atr_5m_pct = r2(f5.atr_pct[j]); at.stop_in_atr_5m = f5.atr_pct[j] > 0 ? r2(stopPct / f5.atr_pct[j]) : undefined;
      at.move_1h_before_pct = r2(ret(12)); at.move_4h_before_pct = r2(ret(48));
      at.move_1h_in_trade_direction_pct = r2(dir * ret(12));
    }
  }
  if (f1) {
    const i = lastAt(f1.t, t.opened_at - 3600e3);
    if (i >= 0) { at.trend_1h_pct = r2(f1.trend[i]); at.rsi14_1h = Number.isFinite(f1.rsi14[i]) ? round(f1.rsi14[i], 0) : undefined; if (Number.isFinite(f1.trend[i])) at.trend_agreed_with_trade = dir * f1.trend[i] > 0; }
  }
  if (Object.keys(at).length) f.at_entry = at;

  if (t.coin !== 'BTC') {
    const btc = market.candles.get('BTC:5m') || [];
    const a = lastAt(btc.map(b => b.t), t.opened_at), z = lastAt(btc.map(b => b.t), t.closed_at);
    if (a >= 0 && z >= a) { const mv = (btc[z].c / btc[a].o - 1) * 100; f.btc_during = { move_pct: r2(mv), in_trade_direction_pct: r2(dir * mv) }; }
  }

  const heads = (news?.recent || []).filter(n => n.ts >= t.opened_at - 600e3 && n.ts <= t.closed_at + 120e3 && (n.coins?.includes(t.coin) || (n.macro && !n.coins?.length))).slice(0, 4);
  if (heads.length) f.headlines_during = heads.reverse().map(n => ({ min_after_entry: Math.round((n.ts - t.opened_at) / 60e3), text: String(n.text).slice(0, 170) }));
  const rel = (calendar?.events || []).filter(e => calendar.watched(e) && e.ts >= t.opened_at - 900e3 && e.ts <= t.closed_at + 300e3).slice(0, 3);
  if (rel.length) f.scheduled_releases_during = rel.map(e => `${e.currency} ${e.title}`);
  return f;
}

/** A first reading of the facts with plain rules. Used as is when there is no AI key, and as a hint when there is. */
export function diagnose(f) {
  const r = f.result_R ?? 0, best = f.best_R_during ?? Math.max(0, r), worst = f.worst_R_during ?? Math.min(0, r);
  const at = f.at_entry || {}, after = f.after_exit, btc = f.btc_during?.in_trade_direction_pct;
  const sgn = x => `${x >= 0 ? '+' : ''}${x}`;
  const out = (cause, quality, what) => ({ cause, quality, what });
  const event = f.scheduled_releases_during?.length ? f.scheduled_releases_during[0] : null;

  if (r > 0) {
    if (worst <= -0.8) return out('lucky', 'unclear', `Won ${sgn(r)}R, but it was ${worst}R against us first — one tick from the stop.`);
    if (best - r >= 1 && r < best * 0.5) return out('gave_back', 'sound', `Was up ${sgn(best)}R and closed at ${sgn(r)}R: most of the move was given back before the exit.`);
    return out('worked_as_planned', 'sound', f.exit === 'take_profit' ? `Ran to the target for ${sgn(r)}R${worst < -0.4 ? ` after dipping to ${worst}R` : ' without much heat'}.` : `Closed ${sgn(r)}R ahead (${String(f.exit).replace(/_/g, ' ')}); best point was ${sgn(best)}R.`);
  }
  if (event) return out('news_or_event', 'flawed', `${event} was published while the trade was open; it lost ${r}R.`);
  if (best >= 1) return out('gave_back', 'flawed', `Was up ${sgn(best)}R and still lost ${r}R: the open profit was not protected.`);
  if (f.exit === 'time_stop') return out('ran_out_of_time', 'unclear', `Closed at ${r}R when the holding time ran out; it never got further than ${sgn(best)}R.`);
  if (after && (after.reached_target || after.best_R >= 1) && !['manual', 'max_drawdown'].includes(f.exit)) return out('stop_too_tight', 'flawed', `Stopped out at ${r}R, then price ${after.reached_target ? 'went on to the target' : `ran to ${sgn(after.best_R)}R`} within ${after.minutes} minutes: the idea was right, the stop${at.stop_in_atr_5m ? ` (${at.stop_in_atr_5m}× the 5m ATR)` : ''} was too close.`);
  if (at.trend_agreed_with_trade === false && Math.abs(at.trend_1h_pct) >= 0.3) return out('against_trend', 'flawed', `A ${f.side} against a 1-hour ${at.trend_1h_pct > 0 ? 'uptrend' : 'downtrend'} (${sgn(at.trend_1h_pct)}%); it lost ${r}R.`);
  if (at.move_1h_in_trade_direction_pct >= Math.max(1.5, 3 * (at.atr_5m_pct || 0.5)) && best < 0.5) return out('late_entry', 'flawed', `The coin had already moved ${sgn(at.move_1h_in_trade_direction_pct)}% our way in the hour before the entry; the move was spent and it lost ${r}R.`);
  if (btc != null && btc <= -0.6) return out('market_move', 'sound', `Bitcoin moved ${Math.abs(btc)}% against the trade while it was open and took the coin with it; lost ${r}R.`);
  if (f.headlines_during?.length && best < 0.5) return out('news_or_event', 'unclear', `A headline landed during the trade (“${f.headlines_during[0].text.slice(0, 70)}…”); lost ${r}R.`);
  if (best < 0.3) return out('bad_signal', 'flawed', `Went against us almost from the entry (best point ${sgn(best)}R) and lost ${r}R.`);
  return out('chop', 'unclear', `Got to ${sgn(best)}R, then drifted back and lost ${r}R: no follow-through.`);
}

/** Counts per cause and per strategy. */
export function tally(posts) {
  const causes = {}, strategies = {};
  const t = { n: posts.length, wins: 0, losses: 0, sound: 0, flawed: 0, soundLosses: 0, flawedWins: 0, sumR: 0 };
  for (const p of posts) {
    const win = p.r > 0;
    t[win ? 'wins' : 'losses']++; t.sumR += p.r;
    if (p.quality === 'sound') { t.sound++; if (!win) t.soundLosses++; } else if (p.quality === 'flawed') { t.flawed++; if (win) t.flawedWins++; }
    const c = (causes[p.cause] ??= { cause: p.cause, label: CAUSES[p.cause] || p.cause, n: 0, wins: 0, losses: 0, sumR: 0, winR: 0, lossR: 0 });
    c.n++; c[win ? 'wins' : 'losses']++; c.sumR += p.r; c[win ? 'winR' : 'lossR'] += p.r;
    const s = (strategies[p.strategy] ??= { strategy: p.strategy, n: 0, wins: 0, losses: 0, sumR: 0, lossCauses: {} });
    s.n++; s[win ? 'wins' : 'losses']++; s.sumR += p.r;
    if (!win) s.lossCauses[p.cause] = (s.lossCauses[p.cause] || 0) + 1;
  }
  t.sumR = round(t.sumR, 2);
  const fix = o => ({ ...o, sumR: round(o.sumR, 2), ...(o.winR != null ? { winR: round(o.winR, 2), lossR: round(o.lossR, 2) } : {}) });
  return { ...t, causes: Object.values(causes).map(fix).sort((a, b) => b.n - a.n), strategies: Object.values(strategies).map(fix).sort((a, b) => a.sumR - b.sumR) };
}

/** Patterns that plain counting can see: a strategy, or the account, losing the same way again and again. */
export function findings(posts) {
  const t = tally(posts), out = [];
  for (const s of t.strategies) {
    if (s.losses < 3) continue;
    const [cause, k] = Object.entries(s.lossCauses).sort((a, b) => b[1] - a[1])[0];
    if (k >= 3 && k / s.losses >= 0.5 && cause !== 'other') out.push(`${s.strategy}: ${k} of its ${s.losses} losses were “${CAUSES[cause].toLowerCase()}”${REMEDY[cause] ? ` — ${REMEDY[cause]}` : ''}.`);
    else if (s.n >= 5 && s.wins === 0) out.push(`${s.strategy}: ${s.n} trades, none won (${s.sumR}R).`);
  }
  const top = t.causes.filter(c => c.losses).sort((a, b) => b.losses - a.losses)[0];
  if (top && top.losses >= 3 && top.losses / t.losses >= 0.4) out.push(`Across all strategies the most common way to lose is “${top.label.toLowerCase()}”: ${top.losses} of ${t.losses} losses${REMEDY[top.cause] ? ` — ${REMEDY[top.cause]}` : ''}.`);
  if (t.soundLosses >= 3 && t.soundLosses / Math.max(1, t.losses) >= 0.5) out.push(`${t.soundLosses} of ${t.losses} losses were sound decisions that did not work out — that part is variance, not a mistake to fix.`);
  return out.slice(0, 8);
}
