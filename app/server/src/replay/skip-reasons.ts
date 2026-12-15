import type { SignalReason } from '../strategy/signal-reasons.js';

/**
 * A replayed signal not taken, said in the live screen's words (owner, 15 Dec 2026: "not taken filter skip count type
 * wise ... real, replay"): the engine's own reason (`BtSkip`, `replay/engine/backtest.ts`), made finer by the word the
 * rule that fired left (`noteSkip`: 'sl-min', 'momentum', 'flow-skip', ...), read into the keys the Strategies screen
 * counts the desk's signals by (`strategy/signal-reasons.ts`), so the two sides line up row for row.
 *
 * `outside`: a signal outside the strategy's own hours or days. The desk does not write those down at all, so they are
 * kept apart and left out of the replay's "all" -- else the replay would show thousands more signals than the desk.
 */
export type ReplayReason = SignalReason | 'outside';

const BY_SKIP: Record<string, ReplayReason> = {
  'outside-window': 'outside', 'no-entry-window': 'no-entry', 'at-limit': 'own-max', 'desk-limit': 'desk-max', 'side-limit': 'side-max',
  'strike-limit': 'strike-max', 'no-board': 'no-board', 'no-strike': 'no-strike', 'session-limit': 'loss-limit',
};
const NOTES: ReadonlySet<string> = new Set<SignalReason>([
  'sl-min', 'sl-max', 'tgt-min', 'tgt-max', 'momentum', 'iv-spike', 'thin-bid', 'spread', 'distance-skip', 'flow-skip', 'trend-guard', 'wipe-skip', 'no-strike', 'other',
]);

export function replayReason(why: string, note: string | null): ReplayReason {
  if (why === 'distance' || why === 'guard') return note !== null && NOTES.has(note) ? note as SignalReason : 'other';
  return BY_SKIP[why] ?? 'other';
}

/** One account-day's signals in the replay: taken (sold), not taken by reason, and those outside the strategies' hours. */
export type ReplaySkips = { taken: number; swaps: number; byReason: Partial<Record<ReplayReason, number>> };

/** One side's signals over some account-days, in one shape for both: what the Replay screen's table shows. */
export type SignalSide = {
  all: number; taken: number;
  /** How the taken ones entered: on their own signal, by swapping out an open sale, as a re-entry after an SL or a target. */
  takenBy: { signal: number; swap: number; sl: number; tgt: number };
  notTaken: number; byReason: Partial<Record<SignalReason, number>>;
};
/** Both sides over the same account-days; `outside`: the replay's signals outside the strategies' hours (not in its "all"). */
export type SignalCompare = { accountDays: number; uncounted: number; real: SignalSide; replay: SignalSide | null; outside: number };

const emptySide = (): SignalSide => ({ all: 0, taken: 0, takenBy: { signal: 0, swap: 0, sl: 0, tgt: 0 }, notTaken: 0, byReason: {} });
const addTo = (into: Partial<Record<string, number>>, from: Partial<Record<string, number>>) => { for (const [k, n] of Object.entries(from)) into[k] = (into[k] ?? 0) + (n ?? 0); };

/** The desk's counts (`signalCounts`) added up. */
export function sumReal(xs: readonly { all: number; taken: number; takenBy: SignalSide['takenBy']; notTaken: number; byReason: SignalSide['byReason'] }[]): SignalSide {
  const out = emptySide();
  for (const x of xs) {
    out.all += x.all; out.taken += x.taken; out.notTaken += x.notTaken;
    for (const k of ['signal', 'swap', 'sl', 'tgt'] as const) out.takenBy[k] += x.takenBy[k];
    addTo(out.byReason, x.byReason);
  }
  return out;
}

/** The replay's counts added up, said as the desk's: "all" is what the desk would have written down (no `outside`). */
export function sumReplay(xs: readonly ReplaySkips[]): { side: SignalSide; outside: number } {
  const out = emptySide();
  let outside = 0;
  for (const x of xs) {
    out.taken += x.taken; out.takenBy.swap += x.swaps; out.takenBy.signal += x.taken - x.swaps;
    for (const [k, n] of Object.entries(x.byReason)) {
      if (k === 'outside') { outside += n ?? 0; continue; }
      out.notTaken += n ?? 0; out.byReason[k as SignalReason] = (out.byReason[k as SignalReason] ?? 0) + (n ?? 0);
    }
  }
  out.all = out.taken + out.notTaken;
  return { side: out, outside };
}
