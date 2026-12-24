import { one } from '../db/pool.js';

/**
 * BTC's spot at a moment: the newest 10-second quote with a spot in the minute up to it, or null. Moved out of the burst
 * sell (trading/burst-sell.ts, removed 24 Dec 2026): the desk's margin and lots screens read it.
 */
export async function spotNow(at: number): Promise<number | null> {
  const r = await one<{ spot: number | null }>('SELECT spot FROM option_quotes_10s WHERE at > $1 AND at <= $2 AND spot IS NOT NULL ORDER BY at DESC LIMIT 1', [at - 60_000, at]).catch(() => null);
  return r?.spot ?? null;
}
