import { extractJson, fetchJson, log, readJson, writeJson, utcDay, round } from '../util.js';

const URL = `${(process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, '')}/chat/completions`;
const FILE = 'ai_usage.json';

/** Thin OpenRouter client: JSON-only replies, per-day spend cap, usage accounting. */
export class LLM {
  constructor(cfg) {
    this.cfg = cfg.ai;
    this.key = process.env.OPENROUTER_API_KEY || '';
    this.usage = readJson(FILE, { day: utcDay(), usd: 0, calls: 0, totalUsd: 0, totalCalls: 0 });
    this.failures = 0;
    this.warnedBudget = null;
    this.calls = [];   // newest first — shown on the dashboard
    this.inFlight = 0;
  }

  roll() { const d = utcDay(); if (this.usage.day !== d) { this.usage.day = d; this.usage.usd = 0; this.usage.calls = 0; } }

  get hasKey() { return !!this.key; }

  get enabled() {
    if (!this.key) return false;
    this.roll();
    if (this.usage.usd >= this.cfg.dailyBudgetUsd) {
      if (this.warnedBudget !== this.usage.day) { this.warnedBudget = this.usage.day; log('ai', `daily AI budget of $${this.cfg.dailyBudgetUsd} reached — running on rules only until tomorrow (UTC)`, 'warn'); }
      return false;
    }
    return true;
  }

  /** Ask a model for a JSON object. Throws on transport / parse failure — callers fall back to rules. */
  async json({ model, system, user, maxTokens = 900, temperature = 0.3, timeout = 25000, retries = 1, tag = 'ai', about = '' }) {
    if (!this.enabled) throw new Error('AI unavailable (no key or budget reached)');
    const t0 = Date.now();
    const call = { ts: t0, tag, about: String(about).slice(0, 80), model, pending: true };
    this.calls.unshift(call); if (this.calls.length > 60) this.calls.pop();
    this.inFlight++;
    try {
      const res = await fetchJson(URL, {
        method: 'POST', timeout, retries,
        headers: { authorization: `Bearer ${this.key}`, 'content-type': 'application/json' },
        body: {
          model, temperature, max_tokens: maxTokens,
          messages: [{ role: 'system', content: system }, { role: 'user', content: typeof user === 'string' ? user : JSON.stringify(user) }],
          response_format: { type: 'json_object' },
          usage: { include: true },
        },
      });
      if (res.error) throw new Error(res.error.message || JSON.stringify(res.error));
      const cost = Number(res.usage?.cost) || 0;
      this.roll();
      this.usage.usd = round(this.usage.usd + cost, 6); this.usage.calls++;
      this.usage.totalUsd = round((this.usage.totalUsd || 0) + cost, 6); this.usage.totalCalls = (this.usage.totalCalls || 0) + 1;
      writeJson(FILE, this.usage);
      this.failures = 0;
      Object.assign(call, { cost, tokensIn: res.usage?.prompt_tokens ?? null, tokensOut: res.usage?.completion_tokens ?? null });
      const out = extractJson(res.choices?.[0]?.message?.content);
      call.reply = JSON.stringify(out).slice(0, 600); call.ok = true;
      Object.defineProperty(out, '_ms', { value: Date.now() - t0, enumerable: false });
      return out;
    } catch (e) {
      call.ok = false; call.error = String(e.message).slice(0, 200);
      if (++this.failures === 3) log('ai', `3 AI calls in a row failed (${e.message}) — check OPENROUTER_API_KEY, credits and model ids in config.js`, 'error');
      throw e;
    } finally { call.pending = false; call.ms = Date.now() - t0; this.inFlight--; }
  }
}
