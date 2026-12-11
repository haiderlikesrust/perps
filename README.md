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
- **Positions** — each position with its stop, entry, price and target on one bar, entry orders still waiting to fill, why each was opened, close / cancel buttons, and every closed trade. Click a trade to see it on a candle chart with its entry, stop, target and exit. Results are also broken down by hour of day, market, strategy and how the trade ended.
- **Review** — why trades were won or lost: every closed trade with its cause, whether the decision was sound or a mistake, the most common ways the bot loses, and what the AI concluded (what to avoid, what to add).
- **Strategies** — the pool with backtest, paper-test and live results; click a row to read its rules. The paper trades behind those records, evolution rounds and the AI's lessons.
- **Lab** — the strategy factory: how many strategies were built, how many survived the backtest, every candidate now trading on paper with its record and how close it is to graduating, and what graduated or was dropped.
- **AI** — spend against the daily cap, every model call with its answer, each approve / veto decision, and what the vetoed trades would have made.
- **News**, **Whales**, **Market** — the week's economic calendar and what the bot does around each release, headlines and AI verdicts, followed accounts with their positions and what copying each one has earned on paper, tracked markets.
- **Risk** — what is at risk right now, how close the bot is to each limit, and the rules in force.
- **Settings** — risk limits, entry orders, AI budget, news, whale, strategy and lab thresholds, one group at a time with a search box. Changes apply at once, without a restart. They are saved in `data/settings.json` and override `config.js`; every setting has a fixed allowed range. The trading mode (paper / testnet / live) can only be changed in `config.js`.
- **System** — connection health, backups and the full log.

It always requires the password in `DASHBOARD_PASSWORD`; without one it stays locked. Wrong guesses are rate-limited.
By default it listens on this computer only (`127.0.0.1`).

## Price display for an NZXT Kraken LCD

`/nzxt` is a round 640 × 640 page for the screen on an NZXT Kraken Elite: SOL, BTC and ETH with their 24-hour change
and a one-day sparkline, the time and date, the crypto Fear & Greed index, and the PC's CPU, GPU and liquid
temperatures (those come from NZXT CAM itself). In NZXT CAM: **Lighting → LCD Display → Web Integration**, and paste
the address, for example `https://your-domain/nzxt`.

A second screen takes turns with the prices: **the market pet**, a pixel pill whose mood follows the average
24-hour move of the three coins (over the moon above +5%, happy above +1.5%, calm, worried below −1.5%, wrecked below
−5%) and who says one short line about it. The line is written by `ai.fastModel` through OpenRouter: one request
every ten minutes, only while a display is on, a fraction of a cent each. It counts towards `ai.dailyBudgetUsd` and
stops for the day at 80% of it, so it cannot use up what the trading decisions need; without a key, or when a request
fails, the pet uses its stock lines. Name, timing and the AI switch are in `config.js → display.pet`.

The pet keeps itself busy: every eight seconds it spins away and comes back doing another of 27 things — cleaning,
swimming, hunting a flying coin, investing, fishing, lifting, sleeping, eating, reading, gaming, gardening, painting,
cooking, skating, floating on a balloon, mining, juggling, dancing, stargazing, strumming, kicking a ball, flying,
getting soaked, coding, meditating, saving and skipping — each seen once before any repeats, a few of them only in the
moods they suit. Its screen opens like an iris, the pill drops, rolls, pops or rises in, and its line is typed out.
Add `?screen=prices` or `?screen=pet` to the address to keep one screen up, and `&act=fishing` to keep one activity.

That page and `/api/ticker` are the only things served without the password, because CAM cannot sign in. They carry
public market prices and the pet's line only — nothing about the bot, the account or its trades — and the AI model is
given those same market numbers and nothing a visitor sends.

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
| **Limit entries** | Rule and whale trades go in as post-only limit orders at the best bid / ask: a third of the fee and no slippage. An order that the market does not come back to is cancelled and the trade is skipped. News trades still use market orders, because there seconds matter more than the fee. Take-profits rest on the book as limit orders too; only stops cross the spread. |
| **Evolution** | Every few hours the research model studies the scoreboard and proposes new genomes. Each is backtested with the same entry rule and fees as live trading, on an in-sample and an out-of-sample period; only ones profitable on **both** move on. |
| **Forward test** | A backtest pass is not enough. Every strategy — live or benched — also trades on paper against live prices ("shadow trades", same entries, stops and fees). A strategy gets real money only once that paper record is clearly profitable (at least 15 trades whose average is 1.5 standard errors above zero), and loses it as soon as it is not. Until one qualifies, nothing unproven trades the account (`risk.provenOnly`). Only one strategy per family (same chart and same first condition) trades at a time, so near-copies cannot stack the same bet. |
| **Strategy lab** | In the background the bot builds new rule strategies by the thousand: random combinations of entry triggers and filters, plus mutations and crosses of whatever is working. Each one is backtested; the few with a clearly profitable backtest trade on paper against live prices, dozens side by side. A candidate whose paper record is clearly profitable graduates into the strategy pool and starts trading at reduced size; the rest are thrown away. It uses no AI calls, so it costs nothing. See below. |
| **Whale tracking** | Scans the public leaderboard for consistently profitable, actively trading accounts (filters out market makers) and watches them through a live fill stream, so a move is seen about a second after it happens (a slower full poll runs as a backstop). Large new positions can be copied — and their exits. |
| **Copy scoring** | Every large move of every followed account is also copied on paper. An account is copied with real money only after at least 6 paper copies that made money; one whose copies lose is dropped again (it stays watched and can earn its way back), and at the next leaderboard scan it is replaced. |
| **News** | Tree of Alpha push feed (tweets, exchange announcements, gov, blogs), Binance listing API and RSS. A fast model classifies each fresh headline in about a second. Every tradeable headline is traded on paper; once that record is profitable (8+ trades), strong ones are traded on the account immediately. |
| **AI trade approval** | Before a rule or whale trade opens, the decision model sees the signal, market state, whale positioning, recent headlines, account exposure and its own past lessons, then approves, resizes or vetoes. |
| **AI position review** | Every 10 minutes the model looks at open positions and may close or tighten stops. |
| **Trade review** | Thirty minutes after a trade closes the bot works out why it won or lost, and the AI turns those reviews into lessons, things to avoid and ideas for new strategies. See below. |
| **Risk manager** | Hard limits the AI cannot override — see below. |

AI-written strategies are **data, not code**: they can only compare indicators from a fixed list, so a bad or malicious
model reply can't execute anything. Headlines are treated as untrusted text and every model reply is validated and clamped.

## Why trades win or lose (config.js → `study`)

Half an hour after a trade closes, the bot collects what can be measured about it: the plan (stop, target), how far
price went for and against it, what price did after the exit, the 1-hour trend and the move it entered into, what
Bitcoin did meanwhile, and any headline or scheduled release during it. A few plain rules read those facts into a cause
— stop too tight, fought the trend, entered too late, gave back open profit, never worked, and so on — and into a
verdict: a **sound** decision that lost is variance, a **mistake** is something to fix. With an OpenRouter key the
decision model writes the review instead, with the rule-based reading as a hint.

Before each research round the research model reads the latest 40 reviews and writes three things:

- **Lessons** — given to every later trade decision.
- **Avoid** — specific conditions that have been losing, given to the model that approves trades.
- **Ideas** — given to the strategy researcher, together with how each strategy has been losing.

Strategies that lose real money are fired faster than before: a strategy down 3.5R after 6 or more live trades is
retired at once, without waiting for the next research round.

The Review page shows all of it; **Study now** runs it on demand. Without a key the per-trade reviews and the counts
still work; only the written conclusions need the AI. Reviews of trades made before this feature existed are rebuilt
from 5-minute candles and are less exact.

## The strategy lab (config.js → `lab`)

The AI researcher proposes a handful of strategies every few hours. The lab is the brute-force counterpart: every 30
minutes it builds 1,000 strategies, backtests all of them in about a second, and gives the best survivors one of 60
paper-trading slots. Paper trades use live prices, the same entry orders, stops, targets and fees as real trades, and no
money. Real trading carries on untouched while this runs.

A candidate **graduates** when it has at least 20 paper trades on 3 or more different days, averages +0.1R or better,
and that average is at least 2 standard errors above zero (its "t-score"). It then joins the strategy pool with its
paper record and trades at reduced size for its first 5 real trades. A candidate is **dropped** when it is down 4R
after 8 trades, negative after 20, still unclear after 120, or 14 days old. A graduate that later turns negative on
paper is benched like any other strategy.

Why the bars are this strict: try enough random ideas and some will look brilliant by luck alone. On real data only
about 0.2% of generated strategies pass the backtest bar, which is close to what luck alone would produce. The backtest
therefore only decides who gets a paper slot; the paper test, on prices nobody had seen when the strategy was built, is
what counts. Even so, some graduates will be lucky rather than good, which is why they start small and stay on watch.

```powershell
npm run lab
```
Builds and screens one batch right now and prints what entered the paper test.

Every threshold is on the dashboard's Settings page under **Strategy lab**.

## Risk controls (config.js → `risk`)

The defaults are aggressive on purpose (up to 25x, 2.5% of equity risked per trade, 4 positions at once) but bounded:

- **Risk-based sizing** — the stop distance sets the position size; leverage only decides how much margin backs it.
- **No stops closer than 1%** (`minStopPct`). With risk-based sizing a tight stop means a huge position, and fees are charged on the position: a 0.35% stop at 2.5% risk is a position of 7× equity whose fees eat a quarter of the risk on every losing trade; at 1% it is 2.5× and about 8%. Over 550,000 simulated trades of 1,500 random strategies on real Hyperliquid history, trades with stops under 0.5% lost 0.15R each on average, and ones over 2% broke even. Raising the floor from 0.35% to 1% roughly halved the average loss per trade.
- **Real money only for what is proven** (`provenOnly`) — a strategy, a whale account and the news feed each need a profitable paper record before they trade the account. Turn it off and unproven strategies fill empty slots at reduced size, as before.
- **Stop always inside liquidation** — leverage is reduced automatically if the stop would sit too near the liquidation price.
- **Same-direction limits** — coins move together, so four longs are really one big long. At most `maxSameSidePositions` (3) positions point the same way, and net exposure (longs minus shorts) is capped at `maxNetExposureX` (12×) equity. Resting entry orders count.
- **Break-even and trailing stops**, time stops, per-coin cooldowns.
- **Economic calendar** — no new rule or whale-copy entries around scheduled US releases (see below).
- **Loss-streak pause**, **daily loss limit** (15%), and a **max-drawdown kill switch** (45% from peak: closes everything and halts until you press Resume).
- In testnet/live, stop-loss and take-profit orders rest **on the exchange**, so they survive a crash or power cut. If a stop can't be placed the position is closed immediately.

Want it wilder or tamer? Change `maxLeverage`, `riskPerTradePct` and `maxOpenPositions` — in `config.js`, or on the dashboard's Settings page. `riskPerTradePct` is the one that matters most: at 2.5% it takes ~28 straight losses to halve the account; at 10% it takes 7.

## The economic calendar (config.js → `calendar`)

Fed decisions, CPI and the jobs report move crypto more than most crypto news, and they happen at a minute known days ahead. The rule strategies know nothing about that schedule, and price in those minutes runs through stops in both directions.

The bot reads the week's schedule from [Forex Factory](https://www.forexfactory.com/calendar)'s free calendar export, once an hour. For every high-impact US release:

- **New entries are held back** from 30 minutes before to 15 minutes after (`mode: 'block'`). Resting entry orders are pulled when the window opens. `'reduce'` trades smaller instead; `'off'` only informs the AI.
- **News trades are never held back.** They are the reaction to the release; the number itself reaches the bot through the news feed within seconds.
- **The AI is told** what is coming: the trade-approval and position-review models get the next 24 hours of releases, and the news model gets the forecast while a release is being published, so it can tell a surprise from an in-line number.
- **Paper tests sit the window out too**, so a strategy's paper record shows what trading it for real would have done.

Open positions are not touched: their stops stay where they are.

```powershell
npm run calendar
```
Print this week's watched releases and when entries are held.

The export gives times, forecasts and previous values, not the actual numbers, and it can only be read a couple of times every five minutes. Forex Factory's own pages block automated readers, so nothing else on the site is used.

## Modes (config.js → `mode`)

| Mode | Orders | Needs |
| --- | --- | --- |
| `paper` (default) | Simulated against real mainnet prices, with fees, slippage, funding and liquidation | nothing |
| `testnet` | Real orders on Hyperliquid testnet (fake money) | `HL_PRIVATE_KEY` of a testnet wallet |
| `live` | Real orders, real money | `HL_PRIVATE_KEY`, `HL_ACCOUNT_ADDRESS`, `LIVE_TRADING_CONFIRM=I_ACCEPT_THE_RISK` |

For testnet/live, create an **API wallet** on Hyperliquid (More → API) and use its key: it can trade but cannot withdraw.
The live execution code has been written against the official API but **has not been run with a funded account** — prove
it on testnet first. There is a command for exactly that:

```powershell
npm run selftest
```

It makes one tiny real call to each AI model in `config.js` (if `OPENROUTER_API_KEY` is set), and then — always on
**testnet**, whatever `mode` says — places a post-only order and cancels it, opens a ~$20 BTC position with a stop and a
target on the exchange, moves the stop, closes the position and checks that nothing is left behind. It needs
`HL_PRIVATE_KEY` of a wallet with testnet USDC (free at app.hyperliquid-testnet.xyz/drip). Every step prints ✔ or ✘.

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

## Backups

Once a day the bot saves a snapshot of the trade journal and all state files in `data/backups/<date>/` and keeps the
last 7. The System page has a **Snapshot now** button and **Download everything**, which gives you one JSON file with
every trade, the equity curve, the strategies, the paper-test records and your settings (no keys or passwords).
Snapshots sit on the same disk as the bot, so for real safety download that file now and then, or back up the data
volume from your hosting panel.

## Costs

Trading: with limit entries a round trip costs about 0.03% of the position when the target is hit and 0.08% when the
stop is hit (market orders: 0.08% and 0.13%). At 20× leverage that difference is roughly 1% of margin per trade.

OpenRouter usage is capped by `ai.dailyBudgetUsd` (default $5/day); past that the bot falls back to rules until the next
UTC day. Models are set in `config.js → ai` — any OpenRouter model id works. Cheaper: point all three at a small model.
Smarter: give `decisionModel` a bigger one.

## Files

```
config.js            all settings
.env                 your keys (never commit)
src/engine.js        orchestration: signals → AI → risk → orders
src/strategies/      genome DSL, seeds, backtester, strategy pool, strategy lab (lab.js)
src/ai/              OpenRouter client, prompts, evolver, study.js (why each trade won or lost)
src/news.js          real-time news sources
src/ticker.js        public prices for the NZXT LCD page (src/nzxt.html)
src/pet.js           the LCD page's market pet: mood from the day's move, one AI-written line
src/calendar.js      scheduled economic releases (Forex Factory) and the entry hold around them
src/wallets.js       leaderboard scan + account tracking
src/exchange/        paper simulator and live Hyperliquid execution
src/shadow.js        paper forward tests: strategies, whale copies, AI vetoes
src/risk.js          sizing, exposure limits and circuit breakers
src/settings.js      what the dashboard may change, and within which range
src/selftest.js      the testnet / AI self-check
data/                journal.db (trades), strategies.json (the evolving pool), shadow.json (paper tests), lab.json (lab candidates), calendar.json (this week's releases),
                     settings.json (dashboard changes), backups/, bot.log, candle cache
```

## Honest limits

- Backtests use weeks of data, not years. Passing in- and out-of-sample reduces curve-fitting; it does not remove it.
- News trading competes with firms that react in milliseconds. This bot reacts in ~1–3 seconds — good for stories that take minutes to price in, not for the first tick.
- Copying whales means entering after them, at a worse price, without knowing their hedges on other venues.
- Paper fills are optimistic compared with a real order book, especially on small coins. Limit orders are simulated conservatively (they fill only once the market has traded through their price), but queue position on a real book is still unknowable.
- A random strategy loses a little on every trade after fees (about 0.04R in the simulation above). Moving the stop to entry and trailing it raises the win rate but not the average result — the backtest now simulates both, so it no longer flatters strategies that only looked good without them. The edge has to come from the entries.
- With "proven only" on, the bot can go days without a real trade while paper records build up. That is the intended behaviour, not a fault.
- The trade review explains losses after the fact; with a few dozen trades its patterns can still be coincidence. It steers research, it does not prove anything.
- Limit entries miss trades: the ones that run away without looking back never fill, and those are often the best ones. The backtest and the paper test both account for that, but it is a real cost.
- The strategy lab tests thousands of ideas, so some of what graduates is luck. The strict bars, the paper test and the reduced starting size limit the damage; they do not remove it.
- The calendar hold is a blunt rule: it skips some good trades along with the whipsaws, and it only knows scheduled releases. A surprise announcement is still only caught by the news feed.
- The paper forward test needs time — a 1-hour strategy can take a week or more to collect enough trades to be judged.
