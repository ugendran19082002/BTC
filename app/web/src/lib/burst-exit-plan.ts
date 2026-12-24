import type { BurstBuyRow, BurstLeg } from '@/api/desk';

/**
 * An open burst buy's exits, said plainly (24 Dec 2026, owner: "mobile and desk position buy card la SL and trailing etc
 * elam theriyanum user friendly"): the stop that sells it now, each trail step (reached or not, at what bid, locking what),
 * the late trail, the target and the session's end. The same rules as the desk's own watcher (server strategy/burst-buy.ts
 * `burstStopAt`, `burstExitAt`): a stop never moves down, the higher of the row's stop and its late trail's sells it.
 */
export type BurstStep = {
  /** The bid that sets it off, and its % over the price bought. */
  at: number; movePct: number;
  /** What the stop goes to, and its % over the price bought (negative: under it). Null on a peak trail (it follows the best bid). */
  lock: number | null; lockPct: number | null;
  /** Said in words, e.g. "SL to entry +20%" or "SL 20% under the best bid". */
  words: string;
  reached: boolean;
  /** The bid still to go, $ (0 when reached; null with no bid). */
  toGo: number | null;
};

export type BurstPlan = {
  entry: number;
  /** The stop that sells it now (the higher of its own, trailed, and the late trail's), its % over entry, and whether profit is locked. */
  stop: number | null; stopPct: number | null; locked: boolean;
  /** Which stop that is: its first one, a trail step, or the late trail. */
  stopFrom: 'base' | 'trail' | 'late' | null;
  /** Money if it sells at the stop now, ₹ after charges (from the server; null when not known). */
  stopNetInr: number | null;
  /** The first stop, % under entry (e.g. 60). */
  basePct: number | null;
  steps: BurstStep[];
  /** For a repeating trail ("every +10% the SL +5%"): said once, with the next step. */
  every: { words: string; next: BurstStep | null } | null;
  late: { from: number; pct: number; started: boolean; peak: number | null; stop: number | null } | null;
  target: number | null; targetPct: number | null;
  /** Held at most this long (minutes) from the buy; null: no limit. */
  holdMin: number | null;
  best: number; bestPct: number;
  bid: number | null; bidPct: number | null;
  endAt: number | null;
};

const pctOf = (v: number, entry: number) => (v / entry - 1) * 100;
const signedPct = (p: number) => `${p >= 0 ? '+' : '−'}${Math.abs(Math.round(p))}%`;
export const lockWords = (byPct: number) => (byPct === 0 ? 'SL to entry' : `SL to entry ${signedPct(byPct)}`);

/** The plan for an open row, or null when it is not open or has no price bought. `bid`: the live bid, if the caller has a newer one. */
export function burstExitPlan(row: BurstBuyRow, now: number, bid?: number | null): BurstPlan | null {
  if ((row.status !== 'open' && row.status !== 'closing') || row.entry === null || !(row.entry > 0)) return null;
  const entry = row.entry;
  const leg: BurstLeg | null = row.rule;
  const b = bid ?? row.bidNow ?? null;
  const best = Math.max(row.peak ?? entry, entry, b ?? entry);
  const base = leg?.stopPct != null ? entry * (1 - leg.stopPct / 100) : null;
  const t = leg?.trail ?? null;
  const steps: BurstStep[] = [];
  let every: BurstPlan['every'] = null;
  const toGo = (at: number) => (best >= at - 1e-9 ? 0 : b === null ? null : Math.max(0, at - b));
  if (t && (t.unit === 'entry' || t.unit === 'peak')) {
    for (const st of [{ move: t.move, by: t.by }, ...(t.unit === 'entry' ? t.more ?? [] : [])]) {
      const at = entry * (1 + st.move / 100);
      const lock = t.unit === 'entry' ? entry * (1 + st.by / 100) : null;
      steps.push({
        at, movePct: st.move, lock, lockPct: lock === null ? null : st.by,
        words: t.unit === 'entry' ? lockWords(st.by) : `SL ${st.by}% under the best bid`,
        reached: best >= at - 1e-9, toGo: toGo(at),
      });
    }
  } else if (t && (t.unit === 'pct' || t.unit === 'pt')) {
    const step = t.unit === 'pct' ? entry * t.move / 100 : t.move, up = t.unit === 'pct' ? entry * t.by / 100 : t.by;
    const n = Math.floor((best - entry) / step + 1e-9);
    const at = entry + (Math.max(0, n) + 1) * step;
    const lock = base === null ? null : base + (Math.max(0, n) + 1) * up;
    every = {
      words: t.unit === 'pct' ? `every +${t.move}% the SL goes up ${t.by}%` : `every +${t.move} the SL goes up ${t.by}`,
      next: { at, movePct: pctOf(at, entry), lock, lockPct: lock === null ? null : pctOf(lock, entry), words: 'next step', reached: false, toGo: toGo(at) },
    };
  }
  const late = row.late
    ? { from: row.late.from, pct: row.late.pct, started: now >= row.late.from, peak: row.late.peak, stop: row.late.stop }
    : null;
  const own = row.stopNow ?? base;
  const lateStop = late?.started ? late.stop : null;
  const stop = own === null ? lateStop : lateStop !== null && lateStop > own ? lateStop : own;
  const stopFrom: BurstPlan['stopFrom'] = stop === null ? null
    : lateStop !== null && stop === lateStop && (own === null || lateStop > own) ? 'late'
      : base !== null && Math.abs(stop - base) < 1e-9 ? 'base' : 'trail';
  return {
    entry, stop, stopPct: stop === null ? null : pctOf(stop, entry), locked: stop !== null && stop >= entry - 1e-9, stopFrom,
    stopNetInr: row.stopNetInr ?? null, basePct: leg?.stopPct ?? null, steps, every, late,
    target: leg?.targetPct != null ? entry * (1 + leg.targetPct / 100) : null, targetPct: leg?.targetPct ?? null,
    holdMin: leg?.holdMin ?? null,
    best, bestPct: pctOf(best, entry), bid: b, bidPct: b === null ? null : pctOf(b, entry),
    endAt: row.endAt ?? null,
  };
}

/** Today's open burst buys by their trade on the desk. */
export const openBurstByTrade = (rows: readonly BurstBuyRow[] | null | undefined): Map<string, BurstBuyRow> =>
  new Map((rows ?? []).filter((r) => r.tradeId && (r.status === 'open' || r.status === 'closing')).map((r) => [r.tradeId!, r]));
