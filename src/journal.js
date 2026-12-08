import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { DATA_DIR } from './util.js';

/** SQLite record of everything the bot does: trades, equity curve and a generic event log. */
export class Journal {
  constructor(file = path.join(DATA_DIR, 'journal.db')) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS trades (
        id INTEGER PRIMARY KEY AUTOINCREMENT, mode TEXT, coin TEXT, side TEXT, strategy TEXT,
        opened_at INTEGER, entry REAL, size REAL, leverage INTEGER, stop REAL, tp REAL, risk_usd REAL,
        reason TEXT, ai TEXT, closed_at INTEGER, exit REAL, pnl REAL, r REAL, fee REAL, exit_reason TEXT
      );
      CREATE TABLE IF NOT EXISTS equity (ts INTEGER PRIMARY KEY, mode TEXT, equity REAL);
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, type TEXT, data TEXT);
      CREATE INDEX IF NOT EXISTS events_type ON events(type, ts);
      CREATE TABLE IF NOT EXISTS postmortems (trade_id INTEGER PRIMARY KEY, ts INTEGER, mode TEXT, data TEXT);
    `);
  }

  openTrade(t) {
    const r = this.db.prepare(`INSERT INTO trades (mode, coin, side, strategy, opened_at, entry, size, leverage, stop, tp, risk_usd, reason, ai)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(t.mode, t.coin, t.side, t.strategy, Date.now(), t.entry, t.size, t.leverage, t.stop, t.tp, t.riskUsd, t.reason ?? '', t.ai ?? '');
    return Number(r.lastInsertRowid);
  }

  closeTrade(id, { exit, pnl, r, fee, reason }) {
    this.db.prepare('UPDATE trades SET closed_at=?, exit=?, pnl=?, r=?, fee=?, exit_reason=? WHERE id=?').run(Date.now(), exit, pnl, r, fee, reason, id);
  }

  trade(id) { return this.db.prepare('SELECT * FROM trades WHERE id=?').get(Number(id)) ?? null; }

  // ---- post-mortems: one per closed trade (see ai/study.js)
  savePostmortem(tradeId, mode, data) { this.db.prepare('INSERT OR REPLACE INTO postmortems (trade_id, ts, mode, data) VALUES (?,?,?,?)').run(Number(tradeId), Date.now(), mode, JSON.stringify(data)); }
  postmortem(tradeId) { const r = this.db.prepare('SELECT ts, data FROM postmortems WHERE trade_id=?').get(Number(tradeId)); return r ? { tradeId: Number(tradeId), at: r.ts, ...JSON.parse(r.data) } : null; }
  postmortems(mode, limit = 60) { return this.db.prepare('SELECT trade_id, ts, data FROM postmortems WHERE mode=? ORDER BY trade_id DESC LIMIT ?').all(mode, limit).map(r => ({ tradeId: r.trade_id, at: r.ts, ...JSON.parse(r.data) })); }
  /** Closed trades that have no post-mortem yet, newest first. */
  unstudied(mode, limit = 30) {
    return this.db.prepare(`SELECT t.* FROM trades t LEFT JOIN postmortems p ON p.trade_id = t.id
      WHERE t.mode=? AND t.closed_at IS NOT NULL AND p.trade_id IS NULL AND t.exit_reason NOT IN ('closed_while_offline', 'orphan') ORDER BY t.closed_at DESC LIMIT ?`).all(mode, limit);
  }

  /** Closed-trade results grouped four ways. Hours are UTC, by the time the trade was opened. */
  breakdown(mode) {
    const by = expr => this.db.prepare(`SELECT ${expr} k, COUNT(*) n, SUM(pnl > 0) wins, ROUND(SUM(pnl), 2) pnl, ROUND(SUM(r), 2) sum_r, ROUND(AVG(r), 3) avg_r
      FROM trades WHERE mode=? AND closed_at IS NOT NULL GROUP BY k`).all(mode);
    return {
      coin: by('coin').sort((a, b) => b.pnl - a.pnl),
      hour: by("CAST(strftime('%H', opened_at / 1000, 'unixepoch') AS INTEGER)").sort((a, b) => a.k - b.k),
      exit: by('exit_reason').sort((a, b) => b.n - a.n),
      side: by('side'),
    };
  }

  /** Consistent copy of the whole database in one file (safe while the bot is running). */
  backupTo(file) { this.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`); }

  trades(mode, limit = 50) { return this.db.prepare('SELECT * FROM trades WHERE mode=? ORDER BY id DESC LIMIT ?').all(mode, limit); }
  closedTrades(mode, limit = 50) { return this.db.prepare('SELECT * FROM trades WHERE mode=? AND closed_at IS NOT NULL ORDER BY closed_at DESC LIMIT ?').all(mode, limit); }

  stats(mode) {
    const rows = this.db.prepare(`SELECT strategy, COUNT(*) n, SUM(pnl > 0) wins, ROUND(SUM(pnl), 2) pnl, ROUND(SUM(r), 2) sum_r, ROUND(AVG(r), 3) avg_r
      FROM trades WHERE mode=? AND closed_at IS NOT NULL GROUP BY strategy ORDER BY pnl DESC`).all(mode);
    const total = this.db.prepare('SELECT COUNT(*) n, SUM(pnl > 0) wins, ROUND(COALESCE(SUM(pnl),0), 2) pnl, ROUND(COALESCE(SUM(r),0), 2) sum_r, ROUND(COALESCE(SUM(fee),0), 2) fees FROM trades WHERE mode=? AND closed_at IS NOT NULL').get(mode);
    return { total, byStrategy: rows };
  }

  addEquity(mode, equity) { this.db.prepare('INSERT OR REPLACE INTO equity (ts, mode, equity) VALUES (?,?,?)').run(Date.now(), mode, equity); }
  equityCurve(mode, limit = 720) { return this.db.prepare('SELECT ts, equity FROM (SELECT ts, equity FROM equity WHERE mode=? ORDER BY ts DESC LIMIT ?) ORDER BY ts').all(mode, limit); }

  equitySince(mode, since = 0) { return this.db.prepare('SELECT ts, equity FROM equity WHERE mode=? AND ts>=? ORDER BY ts').all(mode, since); }

  event(type, data) { this.db.prepare('INSERT INTO events (ts, type, data) VALUES (?,?,?)').run(Date.now(), type, JSON.stringify(data)); }
  events(type, limit = 30) {
    return this.db.prepare('SELECT ts, data FROM events WHERE type=? ORDER BY id DESC LIMIT ?').all(type, limit).map(r => ({ ts: r.ts, ...JSON.parse(r.data) }));
  }
}
