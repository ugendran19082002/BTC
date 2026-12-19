import { rows } from '../db/pool.js';
import { methodsSchema } from '../entry/catalogue.js';
import { DEFAULT_PARAMS, type SignalBacktest } from '../report/signal-backtest.js';
import { signalBacktest } from '../report/backtest-run.js';
import type { Strategy, StrategyConfig } from './types.js';

/**
 * Every method's record under a strategy's rules: what the form's Win column reads. (The methods' daily update, which
 * picked a strategy's list from it, was removed on 19 Dec 2026 at the owner's word: a list is the owner's own.)
 */
export type MethodRec = { method: string; trades: number; wins: number; net: number; byTf: { tf: string; trades: number; wins: number; net: number }[] };
export type MethodRecordResult = { from: string; to: string; priced: SignalBacktest['priced']; signals: number; trades: number; methods: MethodRec[] };

/**
 * Every method's record as options under a strategy's rules, `from` to `to` (expiry days): each method on every
 * one of its signals, none taking another's place (`draft`). Read-only.
 */
export async function methodRecord(config: StrategyConfig, o: { from: string; to: string; now: number; spot: number | null }): Promise<MethodRecordResult> {
  await methodsSchema();
  const every = (await rows<{ id: string }>('SELECT id FROM entry_methods ORDER BY id')).map((m) => m.id);
  const draft: Strategy = {
    id: 'draft', name: 'draft', enabled: false, accountId: null, createdAt: o.now, updatedAt: o.now,
    config: { ...config, signal: { ...config.signal!, methods: every } },
  };
  const r = await signalBacktest({ from: o.from, to: o.to, now: o.now, params: { ...DEFAULT_PARAMS }, tfs: null, methods: null, strategy: draft, draft: true, spot: o.spot });
  const by = new Map<string, MethodRec>();
  for (const p of r.pairs) {
    // A pair's key is its method, its way and its timeframe; with the chain the timeframe is the chain itself.
    const [method, mode, tf] = p.key.split('|') as [string, string, string];
    let m = by.get(method);
    if (!m) { m = { method, trades: 0, wins: 0, net: 0, byTf: [] }; by.set(method, m); }
    m.trades += p.n; m.wins += p.wins; m.net += p.net;
    m.byTf.push({ tf: mode === 'mtf' ? 'chain' : tf, trades: p.n, wins: p.wins, net: p.net });
  }
  return { from: o.from, to: o.to, priced: r.priced, signals: r.signals, trades: r.total.n, methods: [...by.values()].sort((a, b) => b.net - a.net) };
}
