import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = process.env.AIPERPS_DATA_DIR || path.join(ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
export const num = (x, d = 0) => { const n = Number(x); return Number.isFinite(n) ? n : d; };
export const round = (x, d = 2) => { const m = 10 ** d; return Math.round(x * m) / m; };
export const utcDay = (ts = Date.now()) => new Date(ts).toISOString().slice(0, 10);

const LOG_FILE = path.join(DATA_DIR, 'bot.log');
try { if (fs.statSync(LOG_FILE).size > 20e6) fs.renameSync(LOG_FILE, LOG_FILE + '.old'); } catch { /* no log yet */ }
export const logBuffer = [];

export function log(tag, msg, level = 'info') {
  const d = new Date(), ts = d.toISOString();
  const line = `${d.toTimeString().slice(0, 8)} ${level === 'info' ? ' ' : level === 'warn' ? '!' : 'X'} [${tag}] ${msg}`;
  (level === 'error' ? console.error : console.log)(line);
  logBuffer.push({ ts: Date.now(), tag, level, msg: String(msg) });
  if (logBuffer.length > 800) logBuffer.shift();
  try { fs.appendFileSync(LOG_FILE, `${ts.slice(0, 10)} ${line}\n`); } catch { /* disk full etc. */ }
}

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf8')); } catch { return fallback; }
}

export function writeJson(file, obj) {
  const p = path.join(DATA_DIR, file);
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1));
  fs.renameSync(tmp, p);
}

/** fetch with timeout + retries on network errors / 429 / 5xx. Returns parsed JSON (or text if asText). */
export async function fetchJson(url, { method = 'GET', headers = {}, body, timeout = 15000, retries = 2, asText = false } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        method, headers,
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        const e = new Error(`HTTP ${res.status}: ${t.slice(0, 300)}`); e.fatal = true; throw e;
      }
      return asText ? await res.text() : await res.json();
    } catch (e) {
      lastErr = e;
      if (e.fatal || attempt === retries) break;
      await sleep(400 * 2 ** attempt + Math.random() * 300);
    }
  }
  throw lastErr;
}

/** Pull the first JSON object out of an LLM reply (handles code fences and chatter). */
export function extractJson(text) {
  if (text && typeof text === 'object') return text;
  const s = String(text ?? '').trim();
  try { return JSON.parse(s); } catch { /* fall through */ }
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) { try { return JSON.parse(fenced[1].trim()); } catch { /* fall through */ } }
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch { /* fall through */ } }
  throw new Error('no JSON found in model reply');
}

export const shortAddr = a => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');
