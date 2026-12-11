import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { ROOT, DATA_DIR, log, utcDay } from './util.js';
import { describe, updateSettings } from './settings.js';
import { Ticker } from './ticker.js';
import { Pet } from './pet.js';

const COOKIE = 'perpy_session';
const SESSION_MS = 7 * 24 * 3600e3;
const b64 = buf => Buffer.from(buf).toString('base64url');
const sha = s => crypto.createHash('sha256').update(s).digest();

/** Random secret kept on disk so sessions survive restarts. Changing the password invalidates every session. */
function signingKey(password) {
  const file = path.join(DATA_DIR, 'dashboard.secret');
  let secret;
  try { secret = fs.readFileSync(file); } catch { secret = crypto.randomBytes(32); try { fs.writeFileSync(file, secret, { mode: 0o600 }); } catch { /* read-only disk: sessions end on restart */ } }
  return crypto.createHmac('sha256', secret).update(password).digest();
}

const isPrivate = ip => /^(::1|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|f[cd])/i.test(String(ip || '').replace(/^::ffff:/, ''));

/**
 * Password-protected status page + JSON API.
 * Binds to 127.0.0.1 unless DASHBOARD_HOST says otherwise (the Docker image sets 0.0.0.0).
 * Without DASHBOARD_PASSWORD nothing is served except a page saying so.
 */
export function startDashboard(engine, { port, host, ticker = new Ticker(engine.market, undefined, new Pet(engine.llm, engine.cfg)) }) {
  const password = process.env.DASHBOARD_PASSWORD || '';
  const key = password ? signingKey(password) : null;
  const page = name => fs.readFileSync(path.join(ROOT, 'src', name));
  // The LCD page is shown inside NZXT CAM's own window, so unlike every other page it may be framed.
  const LCD = { 'x-frame-options': null, 'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'", 'x-robots-tag': 'noindex' };
  const fails = new Map(); // ip -> { n, until }
  const recentFails = [];  // timestamps, all clients

  const sign = exp => `${exp}.${b64(crypto.createHmac('sha256', key).update(String(exp)).digest())}`;
  const authed = req => {
    if (!key) return false;
    const m = /(?:^|;\s*)perpy_session=([^;]+)/.exec(req.headers.cookie || '');
    if (!m) return false;
    const [exp, sig] = m[1].split('.');
    if (!(Number(exp) > Date.now()) || !sig) return false;
    const want = Buffer.from(sign(exp)), got = Buffer.from(`${exp}.${sig}`);
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  };
  const clientIp = req => {
    const direct = req.socket.remoteAddress || '';
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean).pop();
    return fwd && isPrivate(direct) ? fwd : direct; // only believe the header when a local reverse proxy added it
  };
  const isHttps = req => req.headers['x-forwarded-proto'] === 'https';
  const cookie = (req, value, maxAgeSec) => `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${isHttps(req) ? '; Secure' : ''}`;

  function send(req, res, status, body, headers = {}) {
    const h = {
      'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      ...(isHttps(req) ? { 'strict-transport-security': 'max-age=15552000' } : {}), ...headers,
    };
    for (const k of Object.keys(h)) if (h[k] == null) delete h[k];
    if (body !== null && typeof body === 'object' && !Buffer.isBuffer(body)) { body = JSON.stringify(body); h['content-type'] = 'application/json'; }
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''));
    if (buf.length > 1400 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      return zlib.gzip(buf, { level: 4 }, (err, gz) => {
        if (err) { res.writeHead(status, h); return res.end(buf); }
        res.writeHead(status, { ...h, 'content-encoding': 'gzip', vary: 'accept-encoding' }); res.end(gz);
      });
    }
    res.writeHead(status, h); res.end(buf);
  }

  const readBody = req => new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > 4096) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

  /** Other websites must not be able to send requests with the visitor's cookie. */
  const sameOrigin = req => {
    if (req.headers['x-requested-by'] !== 'perpy') return false;
    if (!req.headers.origin) return true;
    try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; }
  };

  async function login(req, res) {
    if (!sameOrigin(req)) return send(req, res, 403, { error: 'forbidden' });
    if (!key) return send(req, res, 503, { error: 'No password is set on the server yet. Add DASHBOARD_PASSWORD to the bot\'s environment and restart it.' });
    const ip = clientIp(req), now = Date.now();
    const f = fails.get(ip);
    while (recentFails.length && recentFails[0] < now - 600e3) recentFails.shift();
    const wait = Math.max(f?.until > now ? f.until - now : 0, recentFails.length >= 40 ? 60e3 : 0);
    if (wait > 0) return send(req, res, 429, { error: `Too many wrong attempts. Try again in ${Math.ceil(wait / 1000)}s.` }, { 'retry-after': String(Math.ceil(wait / 1000)) });
    let given = '';
    try { given = String(JSON.parse(await readBody(req)).password ?? ''); } catch { return send(req, res, 400, { error: 'bad request' }); }
    const ok = crypto.timingSafeEqual(sha(given), sha(password));
    if (!ok) {
      const n = (f?.n || 0) + 1;
      fails.set(ip, { n, until: n >= 5 ? now + Math.min(3600e3, 30e3 * 2 ** (n - 5)) : 0 });
      recentFails.push(now);
      if (fails.size > 5000) for (const [k, v] of fails) if (v.until < now) fails.delete(k);
      if (n === 5) log('dash', `5 wrong dashboard passwords from ${ip} — that address is now slowed down`, 'warn');
      await new Promise(r => setTimeout(r, 350));
      return send(req, res, 401, { error: 'Wrong password.' });
    }
    fails.delete(ip);
    log('dash', `dashboard login from ${ip}`);
    send(req, res, 200, { ok: true }, { 'set-cookie': cookie(req, sign(Date.now() + SESSION_MS), SESSION_MS / 1000) });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const p = url.pathname, GET = req.method === 'GET', POST = req.method === 'POST';
      if (GET && p === '/healthz') return send(req, res, 200, 'ok', { 'content-type': 'text/plain' });
      if (POST && p === '/api/login') return await login(req, res);
      if (POST && p === '/api/logout') return send(req, res, 200, { ok: true }, { 'set-cookie': cookie(req, 'x', 0) });

      // Public on purpose: market prices for the NZXT Kraken LCD. Nothing about the bot or the account is in either.
      if (GET && p === '/nzxt') return send(req, res, 200, page('nzxt.html'), { ...LCD, 'content-type': 'text/html; charset=utf-8' });
      if (GET && p === '/api/ticker') return send(req, res, 200, ticker.view(), { 'x-robots-tag': 'noindex' });

      const ok = authed(req);
      if (GET && p === '/login') {
        if (ok) return send(req, res, 302, '', { location: '/' });
        return send(req, res, 200, page('login.html').toString().replace('__CONFIGURED__', key ? '1' : '0'), { 'content-type': 'text/html; charset=utf-8' });
      }
      if (!ok) return p.startsWith('/api/') ? send(req, res, 401, { error: 'sign in first' }) : send(req, res, 302, '', { location: '/login' });

      if (GET && p === '/') return send(req, res, 200, page('dashboard.html'), { 'content-type': 'text/html; charset=utf-8' });
      if (GET && p === '/api/state') return send(req, res, 200, engine.snapshot());
      if (GET && p === '/api/equity') return send(req, res, 200, engine.equityHistory(Math.max(0, Number(url.searchParams.get('hours')) || 0)));
      if (GET && p === '/api/chart') {
        const chart = await engine.tradeChart({ id: Number(url.searchParams.get('trade')) || 0, coin: url.searchParams.get('coin') || '' });
        return chart ? send(req, res, 200, chart) : send(req, res, 404, { error: 'no such trade' });
      }
      if (GET && p === '/api/settings') return send(req, res, 200, { groups: describe(engine.cfg), mode: engine.mode });
      if (POST && p === '/api/settings') {
        if (!sameOrigin(req)) return send(req, res, 403, { error: 'forbidden' });
        let body;
        try { body = JSON.parse(await readBody(req)); } catch { return send(req, res, 400, { error: 'bad request' }); }
        const out = updateSettings(engine.cfg, body);
        if (out.ok && out.changed.length) { engine.journal.event('settings', { changed: out.changed, by: clientIp(req) }); engine.onSettings(out.changed); }
        return send(req, res, out.ok ? 200 : 400, { ...out, groups: describe(engine.cfg) });
      }
      if (GET && p === '/api/backup') {
        log('dash', `data export downloaded from ${clientIp(req)}`);
        return send(req, res, 200, engine.exportData(), { 'content-disposition': `attachment; filename="perpy-${engine.mode}-${utcDay()}.json"` });
      }
      if (POST && p.startsWith('/api/cmd/')) {
        if (!sameOrigin(req)) return send(req, res, 403, { error: 'forbidden' });
        const done = await engine.command(p.split('/').pop(), url.searchParams.get('coin') || undefined);
        return send(req, res, done ? 200 : 404, { ok: !!done });
      }
      send(req, res, 404, 'not found', { 'content-type': 'text/plain' });
    } catch (e) { log('dash', `request failed: ${e.message}`, 'warn'); try { send(req, res, 500, { error: 'internal error' }); } catch { /* socket gone */ } }
  });
  server.on('error', e => log('dash', `dashboard disabled: ${e.message}`, 'warn'));
  server.listen(port, host, () => {
    log('dash', `dashboard → http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
    if (!password) log('dash', 'DASHBOARD_PASSWORD is not set — the dashboard stays locked until you add it to .env (or the server environment) and restart', 'warn');
    else if (password.length < 10) log('dash', 'DASHBOARD_PASSWORD is short — use at least 10 characters if this dashboard is reachable from the internet', 'warn');
  });
  return server;
}
