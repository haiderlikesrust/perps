import { clamp, utcDay } from './util.js';

/**
 * Hard limits the AI and the strategies cannot override.
 * Sizing is risk-based: the stop distance decides the notional, leverage is only how that notional is margined.
 */
export class Risk {
  constructor(cfg) { this.cfg = cfg.risk; }

  /** Turn an idea (stop %, wanted leverage, size multiplier) into an executable, bounded order. */
  plan({ equity, asset, px, side, stopPct, tpPct, leverage, sizeMult = 1, openNotional = 0, netNotional = 0 }) {
    const r = this.cfg;
    if (!(px > 0) || !(equity > 0)) return { ok: false, reason: 'no price or equity' };
    const dir = side === 'long' ? 1 : -1;
    stopPct = clamp(stopPct, r.minStopPct, r.maxStopPct);
    tpPct = clamp(tpPct, stopPct * 0.5, stopPct * 12);
    sizeMult = clamp(sizeMult, 0.2, 1.5);

    let lev = Math.floor(clamp(leverage || r.maxLeverage, 1, Math.min(r.maxLeverage, asset.maxLeverage)));
    // The stop must sit well inside the liquidation distance, otherwise we get liquidated instead of stopped.
    const mmr = 1 / (2 * asset.maxLeverage);
    const maxLevForStop = Math.floor(1 / (stopPct / 100 / 0.75 + mmr));
    lev = Math.max(1, Math.min(lev, maxLevForStop));

    const riskUsd = equity * (r.riskPerTradePct / 100) * sizeMult;
    let notional = riskUsd / (stopPct / 100);
    notional = Math.min(notional, equity * (r.maxMarginPerTradePct / 100) * lev);
    notional = Math.min(notional, equity * r.maxTotalNotionalX - openNotional);
    // Net directional exposure: longs minus shorts (netNotional is signed, + = net long). A hedge gets more room.
    if (r.maxNetExposureX > 0 && notional > equity * r.maxNetExposureX - dir * netNotional) {
      notional = equity * r.maxNetExposureX - dir * netNotional;
      if (notional < 11) return { ok: false, reason: `net ${side} exposure limit reached (${r.maxNetExposureX}× equity)` };
    }
    if (notional < 11) return { ok: false, reason: `size too small ($${notional.toFixed(2)} notional; exchange minimum is $10)` };

    const step = 10 ** -asset.szDecimals;
    const size = Math.floor(notional / px / step + 1e-9) * step;
    if (size * px < 10.5) return { ok: false, reason: 'size rounds below exchange minimum' };

    return {
      ok: true, size: +size.toFixed(asset.szDecimals), notional: size * px, leverage: lev, margin: (size * px) / lev,
      stopPct, tpPct, stopPx: px * (1 - (dir * stopPct) / 100), tpPx: px * (1 + (dir * tpPct) / 100),
      riskUsd: size * px * (stopPct / 100),
    };
  }

  /** Roll the daily baseline and track the equity peak. Returns a halt reason when a circuit breaker trips. */
  update(state, equity) {
    const day = utcDay();
    if (state.day !== day) { state.day = day; state.dayStartEquity = equity; state.dayHalted = false; }
    state.peakEquity = Math.max(state.peakEquity || 0, equity);
    const dd = (1 - equity / state.peakEquity) * 100;
    const dayPnlPct = (equity / state.dayStartEquity - 1) * 100;
    if (!state.halted && dd >= this.cfg.maxDrawdownPct) { state.halted = `max drawdown hit (${dd.toFixed(1)}% from peak $${state.peakEquity.toFixed(0)})`; return { flatten: true, reason: state.halted }; }
    if (!state.dayHalted && dayPnlPct <= -this.cfg.dailyLossLimitPct) { state.dayHalted = true; return { flatten: false, reason: `daily loss limit hit (${dayPnlPct.toFixed(1)}%)` }; }
    return null;
  }

  /** Why a new entry is not allowed right now, or null if it is. */
  blocked(state, coin, openCount) {
    if (state.halted) return `halted: ${state.halted}`;
    if (state.dayHalted) return 'daily loss limit reached';
    if (state.manualPause) return 'paused by user';
    if (state.pausedUntil > Date.now()) return `loss-streak pause until ${new Date(state.pausedUntil).toISOString().slice(11, 16)}Z`;
    if (openCount >= this.cfg.maxOpenPositions) return 'max open positions';
    if ((state.cooldowns?.[coin] ?? 0) > Date.now()) return `${coin} on cooldown`;
    return null;
  }

  /**
   * Coins move together, so four longs are closer to one big long than to four trades.
   * book: [{ side }] of everything open or resting. Returns a reason when one more on `side` is too many.
   */
  sameSideBlock(side, book) {
    const max = this.cfg.maxSameSidePositions;
    if (!(max > 0)) return null;
    const n = book.filter(b => b.side === side).length;
    return n >= max ? `already ${n} ${side}s open (same-direction limit is ${max})` : null;
  }

  /** Bookkeeping after a trade closes. */
  onClose(state, coin, pnl) {
    state.cooldowns ??= {};
    state.cooldowns[coin] = Date.now() + this.cfg.coinCooldownMin * 60e3;
    state.lossStreak = pnl < 0 ? (state.lossStreak || 0) + 1 : 0;
    const p = this.cfg.lossStreakPause;
    if (p && state.lossStreak >= p.losses) { state.pausedUntil = Date.now() + p.minutes * 60e3; state.lossStreak = 0; return `paused ${p.minutes} min after ${p.losses} straight losses`; }
    return null;
  }
}
