import { rows } from '../db/pool.js';
import type { TradeRecord } from './engine.js';

/**
 * The delta a signal trade was sold at, for the screens' delta tag and the history's delta filter (owner, 30 Nov 2026:
 * "SELL × 2 pakkathula delta tag, order history strike pakkathula delta tag, filter delta 0.14 / 0.13 / 0.12").
 *
 * A trade sold since then keeps it on its signal (`TradeSignal.delta`, the strike's delta as the rule picked it). One
 * from before is read here, never written: the option's own delta in the minute record (`option_snapshots_1m`) at the
 * minute it filled, or the nearest of the three before, as a size -- said as `deltaApprox`. Read once per trade and kept:
 * nothing about a past minute changes.
 */

/** One trade's lookup: its contract and the minute its first entry filled. */
export type DeltaAsk = { symbol: string; minute: number };
type Read = (asks: readonly DeltaAsk[]) => Promise<Map<string, number>>;
const keyOf = (a: DeltaAsk) => `${a.symbol}@${a.minute}`;

/** The record's delta for each (contract, minute): at the minute or up to three before, newest first. */
export async function readEntryDeltas(asks: readonly DeltaAsk[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!asks.length) return out;
  const got = await rows<{ symbol: string; at: string; delta: number }>(
    `SELECT q.symbol, q.at, d.delta
       FROM unnest($1::text[], $2::bigint[]) AS q(symbol, at)
       CROSS JOIN LATERAL (
         SELECT s.delta FROM option_snapshots_1m s
          WHERE s.symbol = q.symbol AND s.at <= q.at AND s.at >= q.at - 180000 AND s.delta IS NOT NULL
          ORDER BY s.at DESC LIMIT 1) d`,
    [asks.map((a) => a.symbol), asks.map((a) => a.minute)],
  );
  for (const r of got) out.set(`${r.symbol}@${Number(r.at)}`, Math.round(Math.abs(Number(r.delta)) * 1000) / 1000);
  return out;
}

/** Kept per trade once read (null: the record had none): a past minute never changes. */
const held = new Map<string, number | null>();
const HELD_MAX = 200_000;
/** For a test: forget what was read. */
export const resetEntryDeltasForTest = (): void => { held.clear(); };

const entryMinute = (r: TradeRecord): number | null => {
  const ts = r.state.fills.filter((f) => f.role === 'entry').map((f) => f.ts).filter((t) => t > 0);
  return ts.length ? Math.floor(Math.min(...ts) / 60_000) * 60_000 : null;
};

/** The trades with each signal trade's entry delta: its own where kept, else the record's (`deltaApprox`), else none. */
export async function withEntryDeltas(recs: TradeRecord[], read: Read = readEntryDeltas): Promise<TradeRecord[]> {
  const asks = new Map<string, DeltaAsk>();
  for (const r of recs) {
    const sig = r.plan.signal;
    if (!sig || typeof sig.delta === 'number' || held.has(r.state.tradeId)) continue;
    const minute = entryMinute(r);
    if (minute === null) continue;
    const a = { symbol: r.plan.symbol, minute };
    asks.set(keyOf(a), a);
  }
  if (asks.size) {
    let found: Map<string, number>;
    try { found = await read([...asks.values()]); } catch { found = new Map(); }
    if (held.size + recs.length > HELD_MAX) held.clear();
    for (const r of recs) {
      const sig = r.plan.signal;
      if (!sig || typeof sig.delta === 'number' || held.has(r.state.tradeId)) continue;
      const minute = entryMinute(r);
      if (minute === null) continue;
      const d = found.get(keyOf({ symbol: r.plan.symbol, minute }));
      // Not found on a trade still open today may be a minute not yet written: asked again next time.
      if (d !== undefined || r.state.position === 0) held.set(r.state.tradeId, d ?? null);
    }
  }
  return recs.map((r) => {
    const sig = r.plan.signal;
    if (!sig || typeof sig.delta === 'number') return r;
    const d = held.get(r.state.tradeId);
    return d == null ? r : { ...r, plan: { ...r.plan, signal: { ...sig, delta: d, deltaApprox: true } } };
  });
}
