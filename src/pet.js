import { log, round } from './util.js';

/**
 * The market pet on the NZXT LCD page: a pixel pill whose mood follows the day's move in SOL, BTC and ETH, and who
 * says one short line about it. The line is written by the fast OpenRouter model — a few hundred tokens every ten
 * minutes, and only while a display is actually asking — with stock lines whenever the AI is off, failing or near its
 * daily budget. The model sees public market numbers only, and nothing a visitor sends ever reaches it.
 */
const MOODS = [[5, 'moon'], [1.5, 'happy'], [-1.5, 'calm'], [-5, 'worried'], [-Infinity, 'wrecked']];
const moodOf = score => MOODS.find(([min]) => score >= min)[1];
const EDGE = 0.25;          // the score must clear a boundary by this much before the mood flips, so it cannot flicker
const RETRY_MS = 180e3;     // never more than one request to the model in three minutes, whatever happens

const STOCK = {
  moon: ['Everything is green. I have never done anything wrong.', 'I am vibrating. Is this what wealth feels like?', 'Up only. I have decided this is permanent.', 'Somebody frame today and hang it on the radiator.'],
  happy: ['A green day. I will allow it.', 'Numbers are going the good way. Do not jinx it.', 'Pleasant. I could get used to this.', 'Quietly smug in here today.'],
  calm: ['Nothing is happening and I am at peace.', 'Flat. I am saving my feelings for later.', 'A sideways day. I counted the pixels again.', 'The market is thinking. So am I. About snacks.'],
  worried: ['It is fine. I am fine. The red is decorative.', 'I do not love what the candles are doing.', 'Deep breaths. Small pixels.', 'A little red never hurt anyone. Mostly.'],
  wrecked: ['I have seen the charts. I would like to un-see them.', 'Please do not look at me right now.', 'Everything hurts and it is all red.', 'I am going to lie down inside the pump for a bit.'],
};

const system = name => `You are ${name}, a small pixel pill-shaped creature who lives on the round screen of a PC's liquid cooler and watches crypto prices all day. Your mood follows the market and is given to you. Write the one line you say right now.
- First person, in character: dry, a little dramatic, funny. React to something specific in the numbers — a coin, the size of a move, the fear and greed reading.
- At most 70 characters. Plain text only: no emojis, no hashtags, no quotation marks.
- No advice and no predictions: never tell anyone to buy, sell or hold anything.
- Do not repeat or closely rephrase any of recent_lines.
Reply with one JSON object only: {"line": "..."}`;

/** Whatever the model sends, the page gets one short plain line (it is also only ever set as text, never as markup). */
export function cleanLine(raw) {
  let s = String(raw ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim();
  if (s.length > 90) s = `${s.slice(0, 89).replace(/\s+\S*$/, '')}…`;
  return s;
}

export class Pet {
  constructor(llm = null, cfg = {}) {
    this.llm = llm; this.model = cfg.ai?.fastModel;
    this.c = { name: 'Mochi', useAI: true, lineMinutes: 10, budgetShare: 0.8, ...(cfg.display?.pet || {}) };
    this.mood = null;
    this.line = null;        // { text, mood, at } — the model's latest line and the mood it was written for
    this.recent = [];        // its last few lines, so it does not repeat itself
    this.triedAt = 0; this.busy = false;
  }

  /** `coins` is the ticker's list. Returns null until at least one coin has a 24-hour change. */
  view(coins, fearGreed, now = Date.now()) {
    const chg = coins.map(c => c.change24h).filter(Number.isFinite);
    if (!chg.length) return null;
    const score = round(chg.reduce((a, b) => a + b, 0) / chg.length, 2);
    if (!this.mood || (moodOf(score + EDGE) !== this.mood && moodOf(score - EDGE) !== this.mood)) this.mood = moodOf(score);
    const mood = this.mood, every = Math.max(1, this.c.lineMinutes) * 60e3;
    this.refresh(now, every, { mood, average_change_24h_pct: score, coins: coins.map(c => ({ coin: c.coin, price: c.price, change_24h_pct: c.change24h, change_1h_pct: hourChange(c) })), fear_greed: fearGreed });
    // A line written for another mood would contradict the face, and an old one would contradict the prices.
    const ai = this.line && this.line.mood === mood && now - this.line.at < 3 * every;
    const stock = STOCK[mood];
    return { name: this.c.name, mood, score, line: ai ? this.line.text : stock[Math.floor(now / every) % stock.length], by: ai ? 'ai' : 'stock' };
  }

  refresh(now, every, facts) {
    if (!this.c.useAI || !this.llm || this.busy || now - this.triedAt < RETRY_MS) return;
    if (this.line && this.line.mood === facts.mood && now - this.line.at < every) return;
    // The pet stops asking well before the daily budget is gone: what is left belongs to the trading decisions.
    if (!this.llm.enabled || this.llm.usage.usd >= this.c.budgetShare * this.llm.cfg.dailyBudgetUsd) return;
    this.triedAt = now; this.busy = true;
    this.llm.json({ tag: 'pet', about: facts.mood, model: this.model, system: system(this.c.name), maxTokens: 120, temperature: 1, timeout: 15000, retries: 0, user: { ...facts, recent_lines: [...this.recent] } })
      .then(out => {
        const text = cleanLine(out?.line);
        if (!text) throw new Error('empty line');
        this.line = { text, mood: facts.mood, at: Date.now() };
        this.recent.unshift(text); this.recent.length = Math.min(this.recent.length, 6);
      })
      .catch(e => log('pet', `no new line: ${e.message}`, 'warn'))
      .finally(() => { this.busy = false; });
  }
}

/** The ticker's sparkline has a point every half hour and ends at the live price, so an hour ago is three from the end. */
function hourChange(c) {
  const s = c.spark || [], then = s[s.length - 3];
  return c.price && then ? round((c.price / then - 1) * 100, 2) : null;
}
