// aiperps configuration. Edit and restart the bot.
// Secrets (OpenRouter key, wallet key) go in .env — never in this file.

export default {
  // 'paper'   = real mainnet market data, simulated fills (default, no key needed)
  // 'testnet' = real orders on Hyperliquid testnet (needs HL_PRIVATE_KEY of a testnet wallet)
  // 'live'    = real orders, real money on mainnet (needs HL_PRIVATE_KEY + LIVE_TRADING_CONFIRM)
  mode: 'paper',

  paper: {
    startingEquity: 1000, // USDC
    takerFeeBps: 4.5,     // Hyperliquid base taker fee = 0.045%
    slippageBps: 2,       // assumed slippage per fill
  },

  universe: {
    maxCoins: 12,            // top-N perps by 24h volume get full candle tracking + rule strategies
    minDayVolumeUsd: 20e6,   // ...and must trade at least this much per day
    eventMinDayVolumeUsd: 3e6, // news / whale trades may hit any perp above this volume
    include: [],             // always track these, e.g. ['HYPE']
    exclude: [],             // never trade these
  },

  data: {
    // Candles kept per coin and timeframe — used for signals and for backtesting new strategies.
    // 5m ≈ 14 days, 15m ≈ 31 days, 1h ≈ 83 days. (Hyperliquid serves at most 5000 per timeframe.)
    bars: { '5m': 4000, '15m': 3000, '1h': 2000 },
  },

  risk: {
    maxLeverage: 25,          // hard cap; also capped by each asset's own max leverage
    riskPerTradePct: 2.5,     // % of equity lost if the stop is hit (before the size multiplier)
    maxOpenPositions: 4,
    maxMarginPerTradePct: 30, // max % of equity posted as margin on one trade
    maxTotalNotionalX: 25,    // sum of position notionals may not exceed equity × this
    minStopPct: 0.35,         // stops tighter than this get eaten by fees + noise
    maxStopPct: 6,
    breakevenAtR: 1.0,        // move stop to entry once the trade is +1R
    trailStartR: 1.5,         // start trailing once +1.5R ...
    trailDistR: 1.0,          // ... keeping the stop 1R behind price
    coinCooldownMin: 20,      // no re-entry on a coin for this long after closing it
    lossStreakPause: { losses: 4, minutes: 45 }, // pause new entries after N straight losses
    dailyLossLimitPct: 15,    // stop opening trades for the rest of the UTC day
    maxDrawdownPct: 45,       // from equity peak: flatten everything and halt until you resume
    reverseStrength: 0.7,     // opposite signal this strong closes an open position
  },

  ai: {
    // Any OpenRouter model id works. https://openrouter.ai/models
    fastModel: 'anthropic/claude-haiku-5.5',      // news classification — latency matters
    decisionModel: 'anthropic/claude-sonnet-5.5', // trade approval + position review
    evolutionModel: 'anthropic/claude-fable-5.2', // strategy invention + reflection (runs rarely)
    dailyBudgetUsd: 5,       // AI calls stop for the day past this spend; bot falls back to rules
    minConfidence: 0.55,     // AI must be at least this confident to approve a trade
    approveTrades: true,     // false = rule signals trade without asking the AI
    reviewMinutes: 10,       // AI reviews open positions this often (0 = off)
  },

  news: {
    enabled: true,
    treeOfAlpha: true,       // push feed: tweets, exchange announcements, blogs, gov — seconds old
    binanceAnnouncements: true,
    rss: [
      'https://cointelegraph.com/rss',
      'https://www.coindesk.com/arc/outboundfeeds/rss/',
      'https://decrypt.co/feed',
      'https://www.theblock.co/rss.xml',
    ],
    rssPollSec: 30,
    maxAgeSec: 120,          // never trade on news older than this
    minScore: 0.5,           // confidence × impact needed to trade
    tradeWithoutAI: false,   // keyword-only classification is weak; off by default
  },

  wallets: {
    enabled: true,
    autoDiscover: 15,        // follow this many top leaderboard accounts (0 = only the list below)
    addresses: [],           // extra accounts to follow: ['0x...']
    minAccountValue: 100_000,
    pollSeconds: 6,          // full sweep of all followed accounts
    minNotionalUsd: 50_000,  // ignore position changes smaller than this ...
    minAccountPct: 8,        // ... or smaller than this % of the whale's account
    copyExits: true,         // close our copy when the whale closes
    rediscoverHours: 12,
  },

  evolution: {
    enabled: true,
    everyHours: 6,
    candidatesPerRound: 8,
    maxActive: 8,
    minActive: 3,
    minTrades: 25,           // backtest trades needed before a genome can go live
    minOosAvgR: 0.05,        // out-of-sample expectancy (in R, after fees) needed to go live
    retireMinTrades: 10,     // live trades before a strategy can be fired ...
    retireSumR: -5,          // ... if its live total is at or below this many R
  },

  // The dashboard always asks for the password in DASHBOARD_PASSWORD (.env). host '127.0.0.1' = this computer only;
  // on a server set the environment variable DASHBOARD_HOST=0.0.0.0 (the Docker image does this for you).
  dashboard: { enabled: true, port: 8787, host: '127.0.0.1' },
};
