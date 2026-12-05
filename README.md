# aiperps

An AI-driven perpetual-futures bot for [Hyperliquid](https://hyperliquid.xyz). It trades with high leverage, follows top
Hyperliquid accounts, reads breaking news within seconds, and keeps inventing, testing and replacing its own strategies.

> **Read this first.** Most leveraged trading bots lose money, and this one can too — fast. Nothing here is a promise of
> profit or financial advice. It starts in **paper mode** (real prices, simulated money). Watch it there for days, then
> on testnet, before you even think about real funds. Only ever fund it with money you can afford to lose entirely.

## Quick start

Requires Node.js 22.13+ (you have it if `node -v` works).

```powershell
npm install
```

```powershell
copy .env.example .env
```

In `.env`, set a dashboard password (`DASHBOARD_PASSWORD=...`) and your OpenRouter key (`OPENROUTER_API_KEY=...`), then:

```powershell
npm start
```

Open **http://localhost:8787** and sign in with your dashboard password. The first start downloads weeks of price history (~2 minutes, rate-limited
by Hyperliquid); later starts take seconds. Stop with `Ctrl+C`.

## Dashboard

The web UI shows everything the bot is doing, live:

- **Overview** — equity, today's result, open positions, a "right now" panel (next scan, feeds, AI, order queue) and a live activity feed.
- **Positions** — each position with its stop, entry, price and target on one bar, why it was opened, a close button, plus every closed trade.
- **Strategies** — the pool with backtest and live results; click a row to read its rules. Evolution rounds and the AI's lessons.
- **AI** — spend against the daily cap, every model call with its answer, and each approve / veto decision.
- **News**, **Whales**, **Market**, **System** — headlines and AI verdicts, followed accounts and their positions, tracked markets, connection health, risk limits in use and the full log.

It always requires the password in `DASHBOARD_PASSWORD`; without one it stays locked. Wrong guesses are rate-limited.
By default it listens on this computer only (`127.0.0.1`).

## Running on a server (Docker / Dokploy)

The repository has a `Dockerfile`. On Dokploy: create an Application from this repository, build type **Dockerfile**, then

1. **Environment** — set `DASHBOARD_PASSWORD` (long and unique) and, if you want the AI, `OPENROUTER_API_KEY`.
2. **Volume** — mount a volume at `/app/data` so trades, strategies and price history survive redeploys.
3. **Domain** — point your domain at container port `8787` with HTTPS on.

Keep it to **one replica**: two copies would trade the same account twice.

Without an OpenRouter key the bot still runs, on rules only: no AI trade approval, no AI news reading, and strategies
evolve by random mutation instead of AI research.

## What it does

| Part | What happens |
| --- | --- |
| **Market data** | Websocket prices + 5m / 15m / 1h candles for the top perps by volume. |
| **Rule strategies** | Small declarative "genomes" (indicator conditions + ATR stop/target) evaluated on every bar close. |
| **Evolution** | Every few hours the research model studies the scoreboard and proposes new genomes. Each is backtested with fees and slippage on an in-sample and an out-of-sample period; only ones profitable on **both** go live. Strategies that lose live get fired. |
| **Whale tracking** | Scans the public leaderboard for consistently profitable, actively trading accounts (filters out market makers), polls their positions every few seconds, and can copy large new positions — and their exits. |
| **News** | Tree of Alpha push feed (tweets, exchange announcements, gov, blogs), Binance listing API and RSS. A fast model classifies each fresh headline in about a second; strong ones are traded immediately. |
| **AI trade approval** | Before a rule or whale trade opens, the decision model sees the signal, market state, whale positioning, recent headlines, account exposure and its own past lessons, then approves, resizes or vetoes. |
| **AI position review** | Every 10 minutes the model looks at open positions and may close or tighten stops. |
| **Self-reflection** | After each evolution round the AI rewrites a short list of lessons from recent trades, which is fed into every later decision. |
| **Risk manager** | Hard limits the AI cannot override — see below. |

AI-written strategies are **data, not code**: they can only compare indicators from a fixed list, so a bad or malicious
model reply can't execute anything. Headlines are treated as untrusted text and every model reply is validated and clamped.

## Risk controls (config.js → `risk`)

The defaults are aggressive on purpose (up to 25x, 2.5% of equity risked per trade, 4 positions at once) but bounded:

- **Risk-based sizing** — the stop distance sets the position size; leverage only decides how much margin backs it.
- **Stop always inside liquidation** — leverage is reduced automatically if the stop would sit too near the liquidation price.
- **Break-even and trailing stops**, time stops, per-coin cooldowns.
- **Loss-streak pause**, **daily loss limit** (15%), and a **max-drawdown kill switch** (45% from peak: closes everything and halts until you press Resume).
- In testnet/live, stop-loss and take-profit orders rest **on the exchange**, so they survive a crash or power cut. If a stop can't be placed the position is closed immediately.

Want it wilder or tamer? Change `maxLeverage`, `riskPerTradePct` and `maxOpenPositions`. `riskPerTradePct` is the one that matters most: at 2.5% it takes ~28 straight losses to halve the account; at 10% it takes 7.

## Modes (config.js → `mode`)

| Mode | Orders | Needs |
| --- | --- | --- |
| `paper` (default) | Simulated against real mainnet prices, with fees, slippage, funding and liquidation | nothing |
| `testnet` | Real orders on Hyperliquid testnet (fake money) | `HL_PRIVATE_KEY` of a testnet wallet |
| `live` | Real orders, real money | `HL_PRIVATE_KEY`, `HL_ACCOUNT_ADDRESS`, `LIVE_TRADING_CONFIRM=I_ACCEPT_THE_RISK` |

For testnet/live, create an **API wallet** on Hyperliquid (More → API) and use its key: it can trade but cannot withdraw.
The live execution code has been written against the official API but **has not been run with a funded account** — prove
it on testnet first.

## Commands

```powershell
npm start
```
Run the bot.

```powershell
npm run backtest
```
Backtest every strategy in the pool on current data.

```powershell
npm run evolve
```
Run one evolution round now and print what was tried.

```powershell
npm run status
```
Trade statistics from the journal.

```powershell
node src/main.js reset-paper
```
Reset the paper account balance.

## Costs

OpenRouter usage is capped by `ai.dailyBudgetUsd` (default $5/day); past that the bot falls back to rules until the next
UTC day. Models are set in `config.js → ai` — any OpenRouter model id works. Cheaper: point all three at a small model.
Smarter: give `decisionModel` a bigger one.

## Files

```
config.js            all settings
.env                 your keys (never commit)
src/engine.js        orchestration: signals → AI → risk → orders
src/strategies/      genome DSL, seeds, backtester, strategy pool
src/ai/              OpenRouter client, prompts, evolver
src/news.js          real-time news sources
src/wallets.js       leaderboard scan + account tracking
src/exchange/        paper simulator and live Hyperliquid execution
src/risk.js          sizing and circuit breakers
data/                journal.db (trades), strategies.json (the evolving pool), bot.log, candle cache
```

## Honest limits

- Backtests use weeks of data, not years. Passing in- and out-of-sample reduces curve-fitting; it does not remove it.
- News trading competes with firms that react in milliseconds. This bot reacts in ~1–3 seconds — good for stories that take minutes to price in, not for the first tick.
- Copying whales means entering after them, at a worse price, without knowing their hedges on other venues.
- Paper fills are optimistic compared with a real order book, especially on small coins.
