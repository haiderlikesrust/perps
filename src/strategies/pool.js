import { clamp, readJson, writeJson, round } from '../util.js';
import { validateGenome, fingerprint } from './dsl.js';
import { SEEDS, EVENT_STRATEGIES } from './seeds.js';

const FILE = 'strategies.json';
const freshLive = () => ({ trades: 0, wins: 0, sumR: 0, pnl: 0, recent: [] });

/** The population of strategies: rule genomes (evolvable) and event strategies, with live scoring. */
export class StrategyPool {
  constructor() {
    const st = readJson(FILE, null);
    this.generation = st?.generation ?? 0;
    this.history = st?.history ?? [];
    this.lessons = st?.lessons ?? [];
    this.study = st?.study ?? null;   // { at, trades, summary, avoid: [{ rule, evidence }], ideas: [] } from the trade study
    this.lastEvolvedAt = st?.lastEvolvedAt ?? 0;
    this.lastReflectedTrade = st?.lastReflectedTrade ?? 0;
    this.items = st?.items ?? [];
    if (!this.items.length) {
      for (const s of SEEDS) this.add(validateGenome(s).genome, { origin: 'seed', status: 'active' });
    }
    for (const e of EVENT_STRATEGIES) {
      if (!this.get(e.name)) this.items.push({ id: e.name, kind: 'event', name: e.name, description: e.description, status: 'active', origin: 'builtin', createdAt: Date.now(), live: freshLive() });
    }
    this.save();
  }

  save() { writeJson(FILE, { generation: this.generation, lastEvolvedAt: this.lastEvolvedAt, lastReflectedTrade: this.lastReflectedTrade, lessons: this.lessons, study: this.study, history: this.history.slice(-60), items: this.items }); }

  get(id) { return this.items.find(s => s.id === id); }
  rules(status) { return this.items.filter(s => s.kind === 'rule' && (!status || s.status === status)); }
  active() { return this.items.filter(s => s.status === 'active'); }
  has(g) { const fp = fingerprint(g); return this.items.some(s => s.kind === 'rule' && fingerprint(s) === fp); }

  add(genome, { origin, status = 'active', parent = null, backtest = null }) {
    let id = genome.name, k = 2;
    while (this.get(id)) id = `${genome.name}_${k++}`;
    const item = { ...genome, id, name: id, kind: 'rule', status, origin, parent, createdAt: Date.now(), generation: this.generation, backtest, live: freshLive() };
    this.items.push(item);
    return item;
  }

  retire(id, why) {
    const s = this.get(id);
    if (s && s.kind === 'rule') { s.status = 'retired'; s.retiredAt = Date.now(); s.retiredWhy = why; }
  }

  /** Feed a closed live trade back into its strategy's score. */
  record(id, r, pnl) {
    const s = this.get(id);
    if (!s) return;
    s.live.trades++; if (pnl > 0) s.live.wins++;
    s.live.sumR = round(s.live.sumR + r, 3); s.live.pnl = round(s.live.pnl + pnl, 2);
    s.live.recent.push(round(r, 2)); if (s.live.recent.length > 20) s.live.recent.shift();
    this.save();
  }

  /** Size multiplier earned by live results: winners get more capital, losers less. */
  weight(id) {
    const s = this.get(id);
    if (!s || s.live.recent.length < 4) return 1;
    return round(clamp(1 + 0.12 * s.live.recent.reduce((a, b) => a + b, 0), 0.35, 1.6), 2);
  }

  note(entry) { this.history.push({ ts: Date.now(), ...entry }); }
}
