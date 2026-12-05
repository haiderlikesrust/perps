import { sleep } from './util.js';

/**
 * `npm run selftest` — proves the two things paper mode can never prove:
 *   1. the AI models answer (one tiny real call to each model in config.js, a fraction of a cent in total)
 *   2. real order handling works: post-only entry, cancel, market entry, stop + target on the book, stop move, close
 *
 * The order test ALWAYS runs on Hyperliquid TESTNET (fake money), whatever config.mode says. It needs
 * HL_PRIVATE_KEY of a wallet that has testnet USDC. It trades about $20 of BTC and leaves nothing behind.
 */
export async function selftest(cfg) {
  let failed = 0;
  const line = (mark, name, detail = '') => console.log(`  ${mark} ${name}${detail ? ` — ${detail}` : ''}`);
  const step = async (name, fn) => {
    try { line('✔', name, await fn()); return true; }
    catch (e) { failed++; line('✘', name, e.message); return false; }
  };
  const must = (cond, msg) => { if (!cond) throw new Error(msg); };

  // ---------------------------------------------------------------- 1. AI
  console.log('\nAI models (OpenRouter)');
  if (!process.env.OPENROUTER_API_KEY) line('–', 'skipped', 'OPENROUTER_API_KEY is not set');
  else {
    const { LLM } = await import('./ai/openrouter.js');
    const llm = new LLM({ ...cfg, ai: { ...cfg.ai, dailyBudgetUsd: Infinity } });
    for (const [role, model] of [['news', cfg.ai.fastModel], ['decisions', cfg.ai.decisionModel], ['research', cfg.ai.evolutionModel]]) {
      await step(`${role}: ${model}`, async () => {
        const out = await llm.json({ model, system: 'Reply with one JSON object only: {"ok": true, "answer": <the sum as a number>}', user: 'What is 17 + 25?', maxTokens: 60, temperature: 0, timeout: 60000, retries: 0, tag: 'selftest' });
        must(out.ok === true && Number(out.answer) === 42, `unexpected reply ${JSON.stringify(out)}`);
        return `answered in ${out._ms} ms, cost $${(llm.calls[0].cost || 0).toFixed(5)}`;
      });
    }
  }

  // ---------------------------------------------------------------- 2. orders
  console.log('\nOrder handling (Hyperliquid TESTNET — fake money)');
  if (!process.env.HL_PRIVATE_KEY) {
    line('–', 'skipped', 'HL_PRIVATE_KEY is not set. Put the key of a TESTNET wallet in .env (get test USDC at app.hyperliquid-testnet.xyz/drip) and run this again');
  } else {
    const { HLInfo } = await import('./hl/info.js');
    const { HLWs } = await import('./hl/ws.js');
    const { Market } = await import('./market.js');
    const { LiveExchange } = await import('./exchange/live.js');
    const info = new HLInfo({ testnet: true });
    const market = new Market(cfg, info, new HLWs({ testnet: true })); // websocket not started: REST prices are enough here
    const coin = 'BTC';
    const price = async () => { const m = await info.allMids(); for (const [k, v] of Object.entries(m)) market.mids[k] = +v; return market.mids[coin]; };
    let ex, asset, size;
    const mine = async () => (await ex.openOrders()).filter(o => o.coin === coin);

    const ready = await step('connect and read the account', async () => {
      await market.refreshMeta();
      asset = market.assets.get(coin);
      must(asset, `${coin} is not listed on testnet`);
      ex = new LiveExchange(cfg, market, { testnet: true });
      await ex.refresh();
      must(!ex.positions().has(coin), `the account already holds a ${coin} position — close it first; the self-test will not touch it`);
      must(ex.eq >= 15, `account ${ex.address.slice(0, 8)}… has $${ex.eq.toFixed(2)} on testnet; at least $15 is needed (app.hyperliquid-testnet.xyz/drip)`);
      const px = await price();
      size = +(Math.ceil((20 / px) * 10 ** asset.szDecimals) / 10 ** asset.szDecimals).toFixed(asset.szDecimals);
      return `account ${ex.address.slice(0, 8)}…, equity $${ex.eq.toFixed(2)}, ${coin} at ${px}`;
    });

    if (ready) {
      try {
        let oid;
        await step('post-only limit entry rests on the book', async () => {
          const px = (await price()) * 0.97; // far below the market: it must not fill
          const r = await ex.placeLimit({ coin, side: 'long', size, px, leverage: 3, asset });
          oid = r.oid;
          await sleep(1500);
          must((await mine()).some(o => o.oid === oid), 'the order is not on the book');
          must((await ex.pollLimit(coin, oid)).status === 'resting', 'the order is not reported as resting');
          return `order ${oid} at ${r.px}`;
        });
        await step('cancel the resting entry', async () => {
          const fill = await ex.cancelLimit(coin, oid);
          must(!fill, 'the far-away order unexpectedly filled');
          await sleep(1000);
          must(!(await mine()).some(o => o.oid === oid), 'the order is still on the book');
          return 'gone, nothing filled';
        });
        let entry;
        await step('market entry with stop-loss and take-profit on the exchange', async () => {
          const px = await price();
          const fill = await ex.open({ coin, side: 'long', size, leverage: 3, stopPx: px * 0.97, tpPx: px * 1.03, asset });
          entry = fill.px;
          await sleep(1500);
          const orders = await mine();
          must(orders.some(o => o.reduceOnly && o.isTrigger), 'no stop-loss trigger on the book');
          must(orders.some(o => o.reduceOnly && !o.isTrigger), 'no take-profit limit on the book');
          return `long ${fill.size} ${coin} at ${fill.px}; stop and target resting`;
        });
        await step('move the stop', async () => {
          await ex.setStop(coin, entry * 0.98);
          await sleep(1500);
          const stops = (await mine()).filter(o => o.reduceOnly && o.isTrigger);
          must(stops.length === 1, `expected exactly one stop on the book, found ${stops.length}`);
          return `one stop, now at ${stops[0].triggerPx}`;
        });
        await step('close the position and clear its orders', async () => {
          const r = await ex.close(coin, 'selftest');
          must(r, 'nothing was closed');
          await sleep(1500);
          await ex.refresh();
          must(!ex.positions().has(coin) || ex.gone.includes(coin), 'the position is still open');
          must(!(await mine()).length, 'orders were left on the book');
          return `closed at ${r.px}, result $${r.pnl.toFixed(4)} after $${r.fee.toFixed(4)} fees`;
        });
      } finally {
        // Whatever happened above, leave the test account clean.
        try {
          await ex.refresh();
          if (ex.positions().has(coin) && !ex.gone.includes(coin)) { await ex.close(coin, 'selftest_cleanup'); line('!', 'cleanup', 'a leftover test position was closed'); }
          await ex.cancelTriggers(coin);
          for (const o of await mine()) await ex.cancel(coin, o.oid);
        } catch (e) { line('!', 'cleanup', `could not verify the account is clean: ${e.message} — check it on app.hyperliquid-testnet.xyz`); }
      }
    }
  }
  console.log(failed ? `\n${failed} check(s) failed.\n` : '\nAll checks that ran passed.\n');
  return !failed;
}
