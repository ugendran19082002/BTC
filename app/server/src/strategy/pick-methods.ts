/**
 * The methods that won a share of their trades, on enough of them: the replay engine's win % sweep reads it. (The daily
 * update that set a strategy's list from it was removed on 19 Dec 2026.)
 */

/** The methods that won `winPct`% or more of `minTrades` trades or more, best net first. */
export function pickMethods(records: readonly { method: string; trades: number; wins: number; net: number }[], a: { winPct: number; minTrades: number }): string[] {
  return records
    .filter((r) => r.trades >= a.minTrades && (r.wins / r.trades) * 100 >= a.winPct - 1e-9)
    .sort((x, y) => y.net - x.net)
    .map((r) => r.method);
}
