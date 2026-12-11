// aiperps configuration. Edit and restart the bot.
// Secrets (OpenRouter key, wallet key) go in .env — never in this file.

export default {
  // 'paper'   = real mainnet market data, simulated fills (default, no key needed)
  // 'testnet' = real orders on Hyperliquid testnet (needs HL_PRIVATE_KEY of a testnet wallet)
  // 'live'    = real orders, real money on mainnet (needs HL_PRIVATE_KEY + LIVE_TRADING_CONFIRM)
  mode: 'paper',

  paper: {
    startingEquity: 1000, // USDC
    takerFeeBps: 4.5,     // Hyperliquid base taker fee = 0.045% (market orders, stop-losses)
    makerFeeBps: 1.5,     // Hyperliquid base maker fee = 0.015% (resting limit orders, take-profits)
    slippageBps: 2,       // assumed slippage per market fill
  },

  entry: {
    // 'limit'  = rest a post-only order at the best bid / ask: a third of the fee and no slippage, but it only
    //            fills if the market comes to it. Rule strategies wait one bar of their timeframe, exactly as backtested.
    // 'market' = cross the spread at once (always used for news, where seconds matter).
    mode: 'limit',
    timeoutSec: 90,       // how long a whale-copy limit order may rest before it is cancelled
    onTimeout: 'cancel',  // 'cancel' = skip the trade; 'market' = chase it with a market order (backtests assume cancel)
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
    maxSameSidePositions: 3,  // crypto moves together: at most this many longs (or shorts) at once
    maxNetExposureX: 12,      // |long notional − short notional| may not exceed equity × this
    maxMarginPerTradePct: 30, // max % of equity posted as margin on one trade
    maxTotalNotionalX: 25,    // sum of position notionals may not exceed equity × this
    // Fees are a fixed share of the position, and a tighter stop means a bigger position for the same risk. Measured over
    // 1,500 random strategies (550,000 simulated trades): stops under 0.5% lose 0.15R per trade to costs alone, 0.5–0.8%
    // lose 0.09R, above 2% break even. Raising this floor from 0.35% to 1% halved the average loss per trade.
    minStopPct: 1.0,
    // Only trade what has earned it: a rule strategy, a whale account or the news feed gets real money only once its own
    // paper record is profitable. false = also trade the best untested ones (smaller) so the bot is never idle.
    provenOnly: true,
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
    // Every tradeable headline is also traded on paper. With risk.provenOnly, real news trades wait for that record.
    paper: { minTrades: 8, minAvgR: 0 },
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
    instant: true,           // live fill stream per account: a move is seen in about a second instead of one poll later
    // Every large move of every followed account is also copied on paper ("shadow") and scored.
    // An account is only copied with real money while copying it has not proven unprofitable.
    copyScore: { minTrades: 6, minAvgR: 0 },
  },

  evolution: {
    enabled: true,
    everyHours: 6,
    candidatesPerRound: 8,
    maxActive: 8,
    minActive: 3,
    minTrades: 25,           // backtest trades needed before a genome can go live
    minOosAvgR: 0.05,        // out-of-sample expectancy (in R, after fees) needed to go live
    retireMinTrades: 6,      // live trades before a strategy can be fired ...
    retireSumR: -3.5,        // ... if its live total is at or below this many R
    oneFamily: true,         // near-copies of one idea (same timeframe and trigger) share a single live slot
    // Forward test: every strategy, live or benched, also trades on paper against live prices. A backtest pass is
    // not enough — a strategy must also be profitable there to earn (and keep) a live slot. While too few have a
    // forward record, the best backtested ones fill in at reduced size so the bot is never idle.
    // minT: the paper average must also sit this many standard errors above zero — with dozens of strategies on test,
    // a small positive average over a dozen trades is what luck looks like.
    forward: { enabled: true, minTrades: 15, minAvgR: 0.05, minT: 1.5, unprovenSizeMult: 0.6 },
  },

  // Strategy lab: in the background the bot keeps building new rule strategies by the hundred (random combinations of
  // entry triggers and filters, plus mutations and crosses of whatever is working), backtests every one, and lets the
  // best survivors trade on paper against live prices, dozens side by side. Only a candidate whose paper record is
  // clearly profitable graduates into the real strategy pool; the rest are thrown away. No AI calls, so it is free.
  lab: {
    enabled: true,
    everyMinutes: 30,        // how often a new batch is built and screened (only empty paper slots are refilled)
    batchSize: 1000,         // strategies built and backtested per round
    maxPaper: 60,            // candidates trading on paper at the same time
    minBacktestT: 3,         // backtest bar: the average result must sit this many standard errors above zero
    minPaperTrades: 20,      // paper trades before a candidate can graduate ...
    minDays: 3,              // ... spread over at least this many different days (one lucky afternoon is not a record)
    maxPaperTrades: 120,     // still no clear edge after this many: dropped
    minAvgR: 0.1,            // paper result needed to graduate (R per trade, after fees) ...
    minT: 2,                 // ... and it must be this many standard errors above zero, so luck alone rarely passes
    earlyCullTrades: 8,      // a candidate down earlyCullSumR after this many paper trades is dropped at once
    earlyCullSumR: -4,
    maxAgeDays: 14,          // dropped if it has not decided itself by then
    probationTrades: 5,      // a graduate trades at reduced size (evolution.forward.unprovenSizeMult) for its first real trades
  },

  // Economic calendar: the week's scheduled macro releases (Fed decisions, CPI, jobs) from Forex Factory's free
  // calendar export. Crypto whipsaws through stops in the minutes around them and the rule strategies know nothing
  // about the schedule, so around a watched release new entries are held back. News trades are not: they are the
  // reaction to the release. The export has forecasts but not the actual numbers; those arrive through the news feed.
  calendar: {
    enabled: true,
    url: 'https://nfs.faireconomy.media/ff_calendar_thisweek.json',
    pollMinutes: 60,         // the schedule changes rarely, and the feed limits how often it can be read
    currencies: ['USD'],     // whose releases matter; crypto trades off the dollar
    impact: 'High',          // 'High' = only the big ones (rates, CPI, jobs); 'Medium' also covers the second tier
    mode: 'block',           // 'block' = no new entries in the window; 'reduce' = smaller size; 'off' = only tell the AI
    beforeMin: 30,           // the window opens this long before a release ...
    afterMin: 15,            // ... and closes this long after it
    sizeMult: 0.5,           // size multiplier in 'reduce' mode
  },

  // Trade study: half an hour after a trade closes the bot works out why it won or lost — how far it went for and
  // against us, what price did after the exit, the trend it entered into, what Bitcoin, headlines and scheduled releases
  // did meanwhile. Plain rules give a first reading; with an AI key a model writes the post-mortem. After every research
  // round the post-mortems are turned into lessons, conditions to avoid (given to the trade-approval model) and ideas
  // to add (given to the strategy researcher, who has to get them through the backtest and the paper test).
  study: {
    enabled: true,
    delayMin: 30,            // wait this long after the close, to see what price did once we were out
    useAI: true,             // false = rule-based reading only (free)
    minTrades: 5,            // post-mortems needed before lessons are drawn from them
  },

  // The NZXT LCD page (/nzxt). Its pet says one line about the market, written by ai.fastModel: a fraction of a cent
  // each, at most one every lineMinutes and only while a display is on. It stops for the day once AI spending reaches
  // budgetShare of ai.dailyBudgetUsd, so the pet can never use up what the trading decisions need.
  display: {
    pet: { name: 'Mochi', useAI: true, lineMinutes: 10, budgetShare: 0.8 },
  },

  backup: { enabled: true, keepDays: 7 }, // daily snapshot of the journal and state files in data/backups/

  // The dashboard always asks for the password in DASHBOARD_PASSWORD (.env). host '127.0.0.1' = this computer only;
  // on a server set the environment variable DASHBOARD_HOST=0.0.0.0 (the Docker image does this for you).
  dashboard: { enabled: true, port: 8787, host: '127.0.0.1' },
};
