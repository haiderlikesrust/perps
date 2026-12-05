import { log } from '../util.js';

/** Hyperliquid websocket with auto-reconnect, resubscribe, heartbeat and stale detection. */
export class HLWs {
  constructor({ testnet = false } = {}) {
    this.url = testnet ? 'wss://api.hyperliquid-testnet.xyz/ws' : 'wss://api.hyperliquid.xyz/ws';
    this.subs = new Map(); // key -> { sub, handler }
    this.ws = null;
    this.lastMsg = 0;
    this.backoff = 1000;
    this.closed = false;
    this.onReconnect = null;
  }

  static key(sub) {
    if (sub.type === 'candle') return `candle:${sub.coin}:${sub.interval}`;
    if (sub.user) return `${sub.type}:${sub.user.toLowerCase()}`;
    if (sub.coin) return `${sub.type}:${sub.coin}`;
    return sub.type;
  }

  start() {
    this.connect();
    this.timer = setInterval(() => {
      if (this.ws?.readyState === 1) {
        this.ws.send(JSON.stringify({ method: 'ping' }));
        if (Date.now() - this.lastMsg > 45000) { log('ws', 'stale connection, reconnecting', 'warn'); this.ws.close(); }
      }
    }, 15000);
  }

  stop() { this.closed = true; clearInterval(this.timer); try { this.ws?.close(); } catch { /* already closed */ } }

  connect() {
    if (this.closed) return;
    let ws;
    try { ws = new WebSocket(this.url); } catch (e) { log('ws', `connect failed: ${e.message}`, 'warn'); return this.retry(); }
    this.ws = ws;
    let wasOpen = false;
    ws.onopen = () => {
      wasOpen = true;
      this.lastMsg = Date.now();
      for (const { sub } of this.subs.values()) ws.send(JSON.stringify({ method: 'subscribe', subscription: sub }));
      if (this.backoff > 1000 || this.everOpened) { log('ws', 'reconnected'); this.onReconnect?.(); }
      this.everOpened = true;
      this.backoff = 1000;
    };
    ws.onmessage = ev => {
      this.lastMsg = Date.now();
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      const d = m.data;
      if (m.channel === 'error') { this.errors = (this.errors || 0) + 1; if (Date.now() - (this.lastErrLog || 0) > 60e3) { this.lastErrLog = Date.now(); log('ws', `server rejected a request: ${String(d).slice(0, 200)}`, 'warn'); } return; }
      let key = m.channel;
      if (m.channel === 'candle') key = `candle:${d.s}:${d.i}`;
      else if (m.channel === 'userFills') key = `userFills:${String(d.user).toLowerCase()}`;
      else if (d && typeof d === 'object' && typeof d.coin === 'string') key = `${m.channel}:${d.coin}`;
      const entry = this.subs.get(key);
      if (entry) { try { entry.handler(d); } catch (e) { log('ws', `handler ${key}: ${e.stack || e.message}`, 'error'); } }
    };
    ws.onerror = () => { /* onclose follows */ };
    ws.onclose = () => { if (this.ws === ws) { this.ws = null; if (wasOpen) log('ws', 'disconnected', 'warn'); this.retry(); } };
  }

  retry() {
    if (this.closed) return;
    setTimeout(() => this.connect(), this.backoff);
    this.backoff = Math.min(this.backoff * 2, 30000);
  }

  subscribe(sub, handler) {
    const key = HLWs.key(sub);
    if (this.subs.has(key)) { this.subs.get(key).handler = handler; return; }
    this.subs.set(key, { sub, handler });
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify({ method: 'subscribe', subscription: sub }));
  }

  unsubscribe(sub) {
    const key = HLWs.key(sub);
    if (!this.subs.delete(key)) return;
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify({ method: 'unsubscribe', subscription: sub }));
  }
}
