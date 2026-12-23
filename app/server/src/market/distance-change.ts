import { readingAt, sideDistance } from '../strategy/distance-delta.js';
import { PRICE_WINDOWS_MIN } from './price-change.js';

/**
 * Distance changes (owner, 23 Dec 2026: "price changes mobile side irukalaa, athu maari 0.14 delta changes CE side PE side
 * time wise, delta distance changes venum, mobile side only"): how far the 0.14-delta strike sits from BTC on each side
 * now, and where it sat at the start of each window the Price changes screen shows (1 min to 12 h back).
 *
 * Each reading is the desk's own minute record (`option_snapshots_1m`), the strike at the delta found between the two
 * around it (`sideDistance`, as the distance rule and the distance skip read it), the nearest expiry still to come at
 * that minute -- so a window that reaches back before the last 17:30 reads the day before's contract, said by `expiry`.
 * Points are the per cent of that minute's BTC. Read-only. The desk's marks as Price changes has them: since the first
 * entry of what is held, and since the last 17:30 settlement (the new contract's first minute).
 */
export type SideReading = { ce: number | null; pe: number | null; cePts: number | null; pePts: number | null; spot: number | null };
/** A window back (`minutes`) or a desk mark (`mark`: the first entry of what is held, the last 17:30 settlement); `asked`: the moment read. */
export type DistanceRow = SideReading & { minutes: number | null; mark: 'entry' | 'dayStart' | null; asked: number; at: number | null; expiry: string | null };
export type DistanceChange = { at: number; ref: number; expiry: string | null; now: SideReading & { at: number | null }; rows: DistanceRow[] };

/** One minute's reading from its strikes: each side's distance in per cent and in points of that minute's BTC. */
export function sidesOf(xs: readonly { cp: 'C' | 'P'; strike: number; delta: number; spot: number }[], ref: number): SideReading {
  const spot = xs.find((x) => x.spot > 0)?.spot ?? null;
  const ce = sideDistance(xs.filter((x) => x.cp === 'C'), ref), pe = sideDistance(xs.filter((x) => x.cp === 'P'), ref);
  const pts = (d: number | null) => (d === null || spot === null ? null : Math.round((d / 100) * spot));
  return { ce, pe, cePts: pts(ce), pePts: pts(pe), spot };
}

type Read = typeof readingAt;
/** Now, each window back and the desk's marks. `read` is the minute record (a test gives its own). */
export async function distanceChangeNow(nowMs: number, ref = 0.14, marks: { entryMs?: number | null; dayStartMs?: number | null } = {}, read: Read = readingAt): Promise<DistanceChange> {
  const now = await read(nowMs);
  // Windows count back from the minute "now" read, not the clock: the newest minute is written a little late, and
  // "1 min back" from the clock could land on the same minute as now.
  const base = now?.at ?? nowMs;
  const asks: { minutes: number | null; mark: DistanceRow['mark']; asked: number }[] = [
    ...PRICE_WINDOWS_MIN.map((m) => ({ minutes: m, mark: null, asked: base - m * 60_000 })),
    ...(marks.entryMs && marks.entryMs < nowMs ? [{ minutes: null, mark: 'entry' as const, asked: marks.entryMs }] : []),
    // The settlement's own minute still reads the contract that ended; a minute on, the new one's first.
    ...(marks.dayStartMs && marks.dayStartMs < nowMs ? [{ minutes: null, mark: 'dayStart' as const, asked: marks.dayStartMs + 60_000 }] : []),
  ];
  // One read at a time: twelve small queries, and the desk's pool stays free for the trading side.
  const back: Awaited<ReturnType<Read>>[] = [];
  for (const a of asks) back.push(await read(a.asked).catch(() => null));
  const empty: SideReading = { ce: null, pe: null, cePts: null, pePts: null, spot: null };
  return {
    at: nowMs, ref, expiry: now?.expiry ?? null,
    now: { ...(now ? sidesOf(now.xs, ref) : empty), at: now?.at ?? null },
    rows: asks.map((a, i) => {
      const r = back[i] ?? null;
      return { ...a, at: r?.at ?? null, expiry: r?.expiry ?? null, ...(r ? sidesOf(r.xs, ref) : empty) };
    }),
  };
}
