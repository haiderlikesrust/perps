// Starting population. The evolver tests, re-weights, replaces and extends these over time.
export const SEEDS = [
  {
    name: 'breakout_volume', timeframe: '5m',
    description: 'Donchian-20 breakout confirmed by a volume spike, only in the direction of the larger trend.',
    long: [['close', '>', 'donch_hi20'], ['vol_z', '>', 1.5], ['trend', '>', 0]],
    short: [['close', '<', 'donch_lo20'], ['vol_z', '>', 1.5], ['trend', '<', 0]],
    stopAtr: 1.5, tpAtr: 4, maxHoldBars: 60, leverage: 20,
  },
  {
    name: 'trend_pullback', timeframe: '15m',
    description: 'Buy oversold dips inside an established uptrend (and the mirror for downtrends).',
    long: [['trend', '>', 0.3], ['rsi14', '<', 38], ['close', '>', 'ema200']],
    short: [['trend', '<', -0.3], ['rsi14', '>', 62], ['close', '<', 'ema200']],
    stopAtr: 1.6, tpAtr: 3.2, maxHoldBars: 40, leverage: 20,
  },
  {
    name: 'band_fade', timeframe: '5m',
    description: 'Fade stretched moves outside the Bollinger bands when there is no strong trend against the fade.',
    long: [['bb_z', '<', -2.3], ['rsi7', '<', 18], ['trend', '>', -0.4]],
    short: [['bb_z', '>', 2.3], ['rsi7', '>', 82], ['trend', '<', 0.4]],
    stopAtr: 1.8, tpAtr: 2.2, maxHoldBars: 24, leverage: 15,
  },
  {
    name: 'momentum_burst', timeframe: '5m',
    description: 'Join a sudden high-volume impulse while it is still above/below the fast average.',
    long: [['ret3', '>', 0.9], ['vol_z', '>', 2], ['close', '>', 'ema21'], ['rsi14', '<', 80]],
    short: [['ret3', '<', -0.9], ['vol_z', '>', 2], ['close', '<', 'ema21'], ['rsi14', '>', 20]],
    stopAtr: 1.4, tpAtr: 3.5, maxHoldBars: 36, leverage: 20,
  },
  {
    name: 'macd_turn_1h', timeframe: '1h',
    description: 'Hourly MACD histogram crossing zero in the direction of the hourly trend.',
    long: [['macd_hist', 'cross_above', 0], ['trend', '>', 0]],
    short: [['macd_hist', 'cross_below', 0], ['trend', '<', 0]],
    stopAtr: 1.5, tpAtr: 3, maxHoldBars: 24, leverage: 12,
  },
  {
    name: 'channel_trend', timeframe: '15m',
    description: 'Donchian-55 channel breakout with fast averages aligned — classic trend following.',
    long: [['close', '>', 'donch_hi55'], ['ema21', '>', 'ema50']],
    short: [['close', '<', 'donch_lo55'], ['ema21', '<', 'ema50']],
    stopAtr: 2, tpAtr: 5, maxHoldBars: 96, leverage: 15,
  },
];

// Event-driven strategies are code (they react to whale fills and headlines, not candles).
// They live in the same pool so they get the same live scoring and weighting.
export const EVENT_STRATEGIES = [
  { name: 'whale_copy', description: 'Follow large position opens by top leaderboard accounts.' },
  { name: 'news', description: 'Trade fresh headlines classified by the fast AI model.' },
];
