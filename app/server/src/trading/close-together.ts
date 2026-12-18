/**
 * Stops closed together (owner, 18 Dec 2026: "all fixes build panu", from the full check of 15-18 Dec).
 *
 * On 16 Dec 2026 at 14:48 BTC fell some 500 points in half a minute and the P-BTC-43400's mark went from 95 to 202 between
 * two looks -- past the limit of every stop resting at Delta. The desk's fallback then bought back some 200 one-lot trades
 * one by one, each with its own look-ups, cancels, reads and order; Delta left most of them unanswered for ten seconds, and
 * the trades closed half a minute late.
 *
 * With this on, when the desk itself has to close `min` trades or more of one contract on one look, they go as **one**
 * reduce-only buy for all of them (`TradeEngine.closeTogether`). Each trade owns a fixed part of that order -- lots
 * `offset` to `offset + size` -- so what any trade got is read off the order alone, after a restart too. Anything the one
 * order cannot be sure of goes the way it always went, trade by trade.
 *
 * Only the desk's own stop closes. Delta's stops, the targets, the BTC-move exit and the square-offs are as they were.
 * Kept per account (`CLOSE_TOGETHER_KEY`); off until switched on.
 */
export type CloseTogether = { on: boolean; min: number };
export const CLOSE_TOGETHER_KEY = 'stop_close_together';
export const CLOSE_TOGETHER_DEFAULT: CloseTogether = { on: false, min: 3 };

/** What is wrong with a setting, in words; empty when it can be kept. */
export function closeTogetherProblems(x: unknown): string[] {
  if (!x || typeof x !== 'object') return ['Give the switch and from how many trades.'];
  const v = x as Partial<CloseTogether>;
  const bad: string[] = [];
  if (typeof v.on !== 'boolean') bad.push('The switch is on or off.');
  if (typeof v.min !== 'number' || !Number.isInteger(v.min) || v.min < 2 || v.min > 50) bad.push('The number of trades is a whole number, 2 to 50.');
  return bad;
}
export const keptCloseTogether = (v: CloseTogether): CloseTogether => ({ on: v.on, min: v.min });
/** A kept setting, read: anything that will not read is off. */
export function parseCloseTogether(raw: string | null | undefined): CloseTogether {
  if (!raw) return CLOSE_TOGETHER_DEFAULT;
  try {
    const v = JSON.parse(raw) as CloseTogether;
    return closeTogetherProblems(v).length ? CLOSE_TOGETHER_DEFAULT : keptCloseTogether(v);
  } catch {
    return CLOSE_TOGETHER_DEFAULT;
  }
}
