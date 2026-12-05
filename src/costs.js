/**
 * Cost of each leg of a trade, in % of notional.
 * Maker legs rest on the book (lower fee, no slippage); taker legs cross the spread (higher fee + slippage).
 */
export function legCosts(cfg) {
  const maker = (cfg.paper.makerFeeBps ?? 1.5) / 100;
  const taker = (cfg.paper.takerFeeBps + cfg.paper.slippageBps) / 100;
  const limit = cfg.entry?.mode === 'limit';
  return { entry: limit ? maker : taker, entryLimit: maker, entryMarket: taker, tp: maker, stop: taker };
}

/** Round-trip cost of a typical losing and winning trade, for display. */
export function roundTrip(cfg) {
  const c = legCosts(cfg);
  return { win: +(c.entry + c.tp).toFixed(4), loss: +(c.entry + c.stop).toFixed(4) };
}
