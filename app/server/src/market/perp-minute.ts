import { rows } from '../db/pool.js';

/**
 * The BTC perp's price in each of these minutes (epoch ms, on the minute): its
 * average traded price over the minute (`trade_flow_1m.vwap`, the tape), else
 * its mark at the minute (`index_1m.mark`). A minute recorded by neither is
 * absent from the answer -- never filled in from a neighbour.
 *
 * For the perp entry of trades placed before it was kept on the trade
 * (2 Oct 2026); the screens mark these as approximate.
 *
 * `markUpTo`: the mark stands in only for minutes starting at or before it; a later one with no average yet is absent.
 */
export async function perpAtMinutes(minutes: readonly number[], markUpTo = Infinity): Promise<Map<number, number>> {
  const at = [...new Set(minutes.map((m) => Math.floor(m / 60_000) * 60_000))];
  if (!at.length) return new Map();
  const xs = await rows<{ at: string; vwap: number | null; mark: number | null }>(
    `SELECT m.at, f.vwap, i.mark FROM unnest($1::bigint[]) AS m(at)
       LEFT JOIN trade_flow_1m f ON f.at = m.at LEFT JOIN index_1m i ON i.at = m.at`,
    [at],
  );
  return new Map(xs.flatMap((x) => {
    const p = x.vwap ?? (Number(x.at) <= markUpTo ? x.mark : null);
    return p !== null && Number(p) > 0 ? [[Number(x.at), Number(p)] as const] : [];
  }));
}

/** How long after a minute ends its average is waited for: the tape is written every 20 s (`flushTradeFlow`), and a margin. */
export const MINUTE_AVERAGE_WAIT_MS = 30_000;
/**
 * The minutes' averages for the slow move exit (21 Dec 2026): a minute just finished is absent until its average is
 * written, its mark standing in only after `MINUTE_AVERAGE_WAIT_MS`. On 21 Dec, 14:30, accounts 1 and 2 looked in the
 * seconds before the 14:29 average was written, kept that minute's mark (−1.38%) and did not exit; 3 and 4 read the
 * average (−1.56%) and did.
 */
export const perpAverages = (minutes: readonly number[], now = Date.now()): Promise<Map<number, number>> =>
  perpAtMinutes(minutes, now - 60_000 - MINUTE_AVERAGE_WAIT_MS);
