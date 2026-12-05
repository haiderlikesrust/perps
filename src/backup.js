import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, log, utcDay } from './util.js';

const DIR = path.join(DATA_DIR, 'backups');
// Never copied: the dashboard signing secret, logs, the candle cache (re-downloadable) and the backups themselves.
const SKIP = new Set(['dashboard.secret', 'bot.log', 'bot.log.old']);

/**
 * One snapshot per UTC day in data/backups/<date>/: a consistent copy of the trade journal plus every state file.
 * Old snapshots beyond `keepDays` are removed. These live on the same disk as the data, so they protect against
 * a bad write or a mistake — not against losing the disk; for that, copy the folder (or the export) elsewhere.
 */
export function runBackup(journal, { keepDays = 7, force = false } = {}) {
  const dir = path.join(DIR, utcDay());
  try {
    if (fs.existsSync(dir) && !force) return null;
    const tmp = `${dir}.tmp`;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    journal.backupTo(path.join(tmp, 'journal.db'));
    let files = 1;
    for (const f of fs.readdirSync(DATA_DIR)) {
      if (!f.endsWith('.json') || SKIP.has(f)) continue;
      fs.copyFileSync(path.join(DATA_DIR, f), path.join(tmp, f)); files++;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
    const all = fs.readdirSync(DIR).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
    for (const old of all.slice(0, Math.max(0, all.length - Math.max(1, keepDays)))) fs.rmSync(path.join(DIR, old), { recursive: true, force: true });
    log('backup', `snapshot saved: data/backups/${utcDay()} (${files} files)`);
    return dir;
  } catch (e) { log('backup', `snapshot failed: ${e.message}`, 'warn'); return null; }
}

export function backupStatus() {
  try {
    const all = fs.readdirSync(DIR).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
    return { count: all.length, last: all[all.length - 1] ?? null, lastAt: all.length ? fs.statSync(path.join(DIR, all[all.length - 1])).mtimeMs : 0 };
  } catch { return { count: 0, last: null, lastAt: 0 }; }
}
