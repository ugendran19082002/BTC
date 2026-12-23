import { rows } from '../db/pool.js';
import { expiryTsOf } from '../market/chain.js';

/**
 * The distance rule (owner, 30 Nov 2026: "enable", "build" -- the strike-distance R&D of 29 Nov): while the strike at the
 * reference delta (0.14) sits close to BTC, or is closing in fast, a new sale takes a smaller delta -- a strike further
 * out -- and at every other minute the strategy's own.
 *
 * The rule is on at a minute when the reference delta's distance from BTC (per cent; the strike at that delta found
 * between the two around it, the call's and the put's averaged, the nearest expiry still to come) is
 *   A. inside the zone `zoneLo`–`zoneHi` (0.5–0.8%: strikes ~450–750 points out, where 289 of 50 days' 326 stops of
 *      600% or more fell), or
 *   B. under `near` (1.1%) and `fall` (0.10 points of a per cent) or more lower than an hour before (the minutes before
 *      29 Nov's crash).
 * Each has its own delta (30 Nov 2026, the 24-variant grid's first: the zone 0.08, the fall 0.10). Replayed over 50 days
 * (10 Oct – 29 Nov 2026, every live setting): +₹4,630, losses ₹23,754 fewer, stops 419 fewer, 600%+ stops 326 → 124, win
 * 92.21% → 92.43%, the worst day −₹9,141 → −₹3,820 (docs/research/2026-11-29-delta-distance-halfhour.xlsx).
 *
 * Read from the desk's own minute record (`option_snapshots_1m`), as the replay read it. Kept per account
 * (`DISTANCE_DELTA_KEY`); off until it is switched on.
 */
export type DistanceDelta = { on: boolean; ref: number; zoneLo: number; zoneHi: number; near: number; fall: number; zoneDelta: number; fallDelta: number };
export const DISTANCE_DELTA_KEY = 'signal_distance_delta';
/** The numbers the replay chose, offered when it is switched on. */
export const DISTANCE_DELTA_DEFAULT: DistanceDelta = { on: false, ref: 0.14, zoneLo: 0.5, zoneHi: 0.8, near: 1.1, fall: 0.1, zoneDelta: 0.08, fallDelta: 0.1 };

const num = (n: unknown, lo: number, hi: number): n is number => typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi;
/** What is wrong with a setting, in words; empty when it can be kept. */
export function distanceDeltaProblems(x: unknown): string[] {
  if (!x || typeof x !== 'object') return ['Give the switch and the rule\'s numbers.'];
  const v = x as Partial<DistanceDelta>;
  const bad: string[] = [];
  if (typeof v.on !== 'boolean') bad.push('The switch is on or off.');
  if (!num(v.ref, 0.02, 0.5)) bad.push('The reference delta is 0.02 to 0.5.');
  if (!num(v.zoneLo, 0, 5) || !num(v.zoneHi, 0, 5) || !(v.zoneLo! < v.zoneHi!)) bad.push('The zone is two distances, 0% to 5%, the first under the second.');
  if (!num(v.near, 0.1, 5)) bad.push('Near is 0.1% to 5%.');
  if (!num(v.fall, 0.01, 2)) bad.push('The fall is 0.01 to 2 points of a per cent over the hour.');
  if (!num(v.zoneDelta, 0.02, 0.5)) bad.push('The zone\'s delta is 0.02 to 0.5.');
  if (!num(v.fallDelta, 0.02, 0.5)) bad.push('The fall\'s delta is 0.02 to 0.5.');
  return bad;
}
/** A kept setting, read: anything that will not read is off, with the replay's numbers. */
export function parseDistanceDelta(raw: string | null | undefined): DistanceDelta {
  if (!raw) return DISTANCE_DELTA_DEFAULT;
  try {
    // One delta for both, as kept before 30 Nov 2026 (`delta`): read as each's own.
    const raw0 = JSON.parse(raw) as DistanceDelta & { delta?: number };
    const v = raw0.zoneDelta === undefined && raw0.fallDelta === undefined && typeof raw0.delta === 'number' ? { ...raw0, zoneDelta: raw0.delta, fallDelta: raw0.delta } : raw0;
    return distanceDeltaProblems(v).length ? DISTANCE_DELTA_DEFAULT
      : { on: v.on, ref: v.ref, zoneLo: v.zoneLo, zoneHi: v.zoneHi, near: v.near, fall: v.fall, zoneDelta: v.zoneDelta, fallDelta: v.fallDelta };
  } catch {
    return DISTANCE_DELTA_DEFAULT;
  }
}

/** The reference delta's distance from BTC (per cent) on one side's reading: interpolated between the two strikes around it. */
export function sideDistance(xs: readonly { strike: number; delta: number; spot: number }[], ref: number): number | null {
  type R = { strike: number; delta: number; spot: number };
  let lo: R | null = null, hi: R | null = null;
  for (const r of xs) {
    const d = Math.abs(r.delta);
    if (!(d > 0) || !(r.spot > 0)) continue;
    if (d <= ref) { if (lo === null || d > Math.abs(lo.delta)) lo = r; } else if (hi === null || d < Math.abs(hi.delta)) hi = r;
  }
  if (!lo || !hi) return null;
  const a = Math.abs(lo.delta), b = Math.abs(hi.delta);
  const k = b === a ? lo.strike : lo.strike + ((hi.strike - lo.strike) * (ref - a)) / (b - a);
  return (Math.abs(k - lo.spot) / lo.spot) * 100;
}
/** The call's and the put's distance averaged (either alone where the other has no strike around the delta). */
export function readingDistance(xs: readonly { cp: 'C' | 'P'; strike: number; delta: number; spot: number }[], ref: number): number | null {
  const ds = (['C', 'P'] as const).map((cp) => sideDistance(xs.filter((x) => x.cp === cp), ref)).filter((d): d is number => d !== null);
  return ds.length ? ds.reduce((a, d) => a + d, 0) / ds.length : null;
}

/**
 * Whether the rule is on, which of its two, the delta it sells then, and why in words, for a distance now and an hour
 * before (null: not known). The zone first: a strike already close is moved furthest.
 */
export function distanceRuleOn(s: DistanceDelta, now: number | null, hourAgo: number | null): { on: boolean; by: 'zone' | 'fall' | null; delta: number | null; why: string } {
  if (!s.on || now === null) return { on: false, by: null, delta: null, why: now === null ? 'no reading' : 'off' };
  const f = (x: number) => `${x.toFixed(2)}%`;
  if (now >= s.zoneLo && now < s.zoneHi) return { on: true, by: 'zone', delta: s.zoneDelta, why: `${s.ref} delta ${f(now)} from BTC, inside ${f(s.zoneLo)}–${f(s.zoneHi)}` };
  if (now < s.near && hourAgo !== null && hourAgo - now >= s.fall - 1e-9) {
    return { on: true, by: 'fall', delta: s.fallDelta, why: `${s.ref} delta ${f(now)} from BTC, under ${f(s.near)} and ${(hourAgo - now).toFixed(2)} closer than an hour ago (${f(hourAgo)})` };
  }
  return { on: false, by: null, delta: null, why: `${s.ref} delta ${f(now)} from BTC${hourAgo !== null ? ` (${f(hourAgo)} an hour ago)` : ''}` };
}

/** How old the minute record may be for a reading to count. */
const READING_FRESH_MS = 3 * 60_000;
type Row = { at: string; expiry: string; cp: 'C' | 'P'; strike: number; delta: number; spot: number };
/** The newest recorded minute at or before `ms` (fresh enough), the nearest expiry still to come: its strikes, both sides. */
async function readingRowsAt(ms: number): Promise<{ cp: 'C' | 'P'; strike: number; delta: number; spot: number }[]> {
  return (await readingAt(ms))?.xs ?? [];
}
/** `readingRowsAt` with the minute it read and that minute's nearest expiry; null where there is no fresh record. */
export async function readingAt(ms: number): Promise<{ at: number; expiry: string; xs: { cp: 'C' | 'P'; strike: number; delta: number; spot: number }[] } | null> {
  const r = await rows<Row>(
    `SELECT at, expiry, cp, strike, delta, spot FROM option_snapshots_1m
      WHERE at = (SELECT max(at) FROM option_snapshots_1m WHERE at <= $1 AND at > $2)
        AND abs(delta) BETWEEN 0.001 AND 0.7 AND spot > 0`,
    [ms, ms - READING_FRESH_MS]);
  if (!r.length) return null;
  const at = Number(r[0]!.at);
  const next = [...new Set(r.map((x) => x.expiry))].filter((e) => expiryTsOf(e) * 1000 > at).sort((a, b) => expiryTsOf(a) - expiryTsOf(b))[0];
  if (!next) return null;
  return { at, expiry: next, xs: r.filter((x) => x.expiry === next).map((x) => ({ cp: x.cp, strike: Number(x.strike), delta: Number(x.delta), spot: Number(x.spot) })) };
}
/** The reference delta's distance at the newest recorded minute at or before `ms` (fresh enough), the nearest expiry still to come. */
export async function distanceAt(ms: number, ref: number): Promise<number | null> {
  return readingDistance(await readingRowsAt(ms), ref);
}
/**
 * The same reading, the call's and the put's each on its own (owner, 7 Dec 2026: "CE distance, PE distance separately" -- the
 * 7 Dec study found the two sides stop out at different distances). For the screens only: the rule still reads the average.
 */
export async function sideDistancesAt(ms: number, ref: number): Promise<{ ce: number | null; pe: number | null }> {
  const xs = await readingRowsAt(ms);
  return { ce: sideDistance(xs.filter((x) => x.cp === 'C'), ref), pe: sideDistance(xs.filter((x) => x.cp === 'P'), ref) };
}
/** `sideDistancesAt`, asked once a minute however many screens poll it; a failed read is no reading. */
const sideCache = new Map<string, Promise<{ ce: number | null; pe: number | null }>>();
export function sideReadings(ms: number, ref: number): Promise<{ ce: number | null; pe: number | null }> {
  const key = `${Math.floor(ms / 60_000)}|${ref}`;
  let p = sideCache.get(key);
  if (!p) {
    p = sideDistancesAt(ms, ref).catch(() => ({ ce: null, pe: null }));
    sideCache.set(key, p);
    if (sideCache.size > 30) sideCache.delete(sideCache.keys().next().value!);
  }
  return p;
}

/** The rule's two readings for a moment, asked once a minute whatever the number of signals in it. */
const cache = new Map<string, Promise<{ now: number | null; hourAgo: number | null }>>();
export function distanceReadings(ms: number, ref: number, read: (ms: number, ref: number) => Promise<number | null> = distanceAt): Promise<{ now: number | null; hourAgo: number | null }> {
  const key = `${Math.floor(ms / 60_000)}|${ref}`;
  let p = cache.get(key);
  if (!p) {
    p = Promise.all([read(ms, ref), read(ms - 3_600_000, ref)]).then(([now, hourAgo]) => ({ now, hourAgo }), () => ({ now: null, hourAgo: null }));
    cache.set(key, p);
    if (cache.size > 30) cache.delete(cache.keys().next().value!);
  }
  return p;
}
/** For a test: the readings forgotten. */
export function resetDistanceCacheForTest(): void { cache.clear(); sideCache.clear(); }
