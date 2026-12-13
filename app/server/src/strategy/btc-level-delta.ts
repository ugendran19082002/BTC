import { rows } from '../db/pool.js';

/**
 * The BTC-level delta (owner, 11 Dec 2026; reworked 13 Dec 2026): the delta a new sale takes is read from a table by time
 * sessions, in place of the strategy's own -- the further BTC has fallen, the further out the strike. A blank cell keeps
 * the strategy's own delta.
 *
 * 13 Dec 2026 (owner: "btc level thookitu replace this"): the table's rows are no longer BTC prices but how far BTC is
 * below its own high of the last `windowDays` (30 unless set): `(1 − BTC now ÷ the high) × 100`. Price levels fitted only
 * the Oct–Dec 2026 range; the fall from the high adjusts itself to any range. The 11 Dec price table is gone (no account
 * had it on). Replayed 13 Oct – 10 Dec 2026 with the afternoon flow skip: net ₹101,786 against ₹99,595 for the price table,
 * the same worst day (−₹4,417), losing days 11 → 12. No uptrend guard: the top row is the most in any market.
 *
 * The high is the most `perp_snapshots.spot` (every 5 minutes) over the window, read at most every 10 minutes. Under 5/6
 * of the window's days on record, or no read: the strategy's own delta, said so ("30-day high unavailable").
 *
 * Owner's limits: a session starting 13:00–17:30 takes deltas 0.07–0.11; any other 0.08–0.13. Lower only (`lowerOnly`):
 * a cell above the strategy's own delta is not taken. The distance rule (distance-delta.ts), where it fires, is read after
 * this one and wins. Kept per account (`BTC_LEVEL_DELTA_KEY`); off until switched on. Open trades are not touched.
 */
export type BtcLevelSession = { from: string; to: string };
/** A row: from this % below the high (at or over), until the next row's. */
export type BtcLevel = { from: number; deltas: (number | null)[] };
export type BtcLevelDelta = { on: boolean; lowerOnly: boolean; windowDays: number; sessions: BtcLevelSession[]; levels: BtcLevel[] };
export const BTC_LEVEL_DELTA_KEY = 'signal_btc_level_delta';

export const BTC_LEVEL_WINDOW_MIN = 15;
export const BTC_LEVEL_WINDOW_MAX = 60;
/** The owner's limits: [lowest, highest] delta for a morning session and for an afternoon one (starting 13:00–17:30). */
export const BTC_LEVEL_AM_LIMITS: readonly [number, number] = [0.08, 0.13];
export const BTC_LEVEL_PM_LIMITS: readonly [number, number] = [0.07, 0.11];

const MORNING: BtcLevelSession = { from: '07:00', to: '13:00' };
const AFTERNOON: BtcLevelSession = { from: '13:00', to: '17:30' };
/** The owner's table of 13 Dec 2026: [% below the high, from; morning; afternoon]. */
const TABLE: [number, number, number][] = [[0, 0.13, 0.11], [17.5, 0.12, 0.1], [25, 0.11, 0.09], [32, 0.09, 0.08], [40, 0.08, 0.07]];
export const BTC_LEVEL_DELTA_DEFAULT: BtcLevelDelta = {
  on: false, lowerOnly: false, windowDays: 30, sessions: [MORNING, AFTERNOON],
  levels: TABLE.map(([from, am, pm]) => ({ from, deltas: [am, pm] })),
};
export const BTC_LEVEL_MAX_SESSIONS = 4;
export const BTC_LEVEL_MAX_LEVELS = 20;

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const mins = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
const num = (n: unknown, lo: number, hi: number): n is number => typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi;
/** A session starting 13:00 up to 17:30 is the afternoon, held to its own limits; any other is the morning's. */
export const isAfternoon = (s: BtcLevelSession): boolean => mins(s.from) >= 13 * 60 && mins(s.from) < 17 * 60 + 30;
export const sessionLimits = (s: BtcLevelSession): readonly [number, number] => (isAfternoon(s) ? BTC_LEVEL_PM_LIMITS : BTC_LEVEL_AM_LIMITS);

/** What is wrong with a setting, in words; empty when it can be kept. */
export function btcLevelDeltaProblems(x: unknown): string[] {
  if (!x || typeof x !== 'object') return ['Give the switch, the window, the sessions and the rows.'];
  const v = x as Partial<BtcLevelDelta>;
  const bad: string[] = [];
  if (typeof v.on !== 'boolean') bad.push('The switch is on or off.');
  if (typeof v.lowerOnly !== 'boolean') bad.push('Lower only is on or off.');
  if (!Number.isInteger(v.windowDays) || !num(v.windowDays, BTC_LEVEL_WINDOW_MIN, BTC_LEVEL_WINDOW_MAX)) {
    bad.push(`The high is over ${BTC_LEVEL_WINDOW_MIN} to ${BTC_LEVEL_WINDOW_MAX} days, a whole number.`);
  }
  if (!Array.isArray(v.sessions) || v.sessions.length < 1 || v.sessions.length > BTC_LEVEL_MAX_SESSIONS) {
    bad.push(`Give 1 to ${BTC_LEVEL_MAX_SESSIONS} time sessions.`);
    return bad;
  }
  let sessionsOk = true;
  v.sessions.forEach((s, i) => {
    const n = `Session ${i + 1}`;
    if (!s || typeof s !== 'object' || typeof s.from !== 'string' || typeof s.to !== 'string' || !HM.test(s.from) || !HM.test(s.to)) { bad.push(`${n} is a start and an end, HH:MM.`); sessionsOk = false; }
    else if (s.from === s.to) bad.push(`${n} starts and ends at different times.`);
  });
  if (!Array.isArray(v.levels) || v.levels.length < 1 || v.levels.length > BTC_LEVEL_MAX_LEVELS) {
    bad.push(`Give 1 to ${BTC_LEVEL_MAX_LEVELS} rows.`);
    return [...new Set(bad)];
  }
  let prev: number | null = null;
  v.levels.forEach((l, i) => {
    const n = `Row ${i + 1}`;
    if (!l || typeof l !== 'object' || !num(l.from, 0, 100)) { bad.push(`${n} starts at a % below the high, 0 to 100.`); return; }
    if (i === 0 && l.from !== 0) bad.push('The first row starts at 0%.');
    if (prev !== null && !(l.from > prev)) bad.push(`${n} starts above the row before it.`);
    prev = l.from;
    if (!Array.isArray(l.deltas) || l.deltas.length !== v.sessions!.length) { bad.push(`${n} has one delta for each session.`); return; }
    l.deltas.forEach((d, j) => {
      if (d === null) return;
      const s = v.sessions![j]!;
      const [lo, hi] = sessionsOk ? sessionLimits(s) : BTC_LEVEL_AM_LIMITS;
      if (!num(d, lo - 1e-9, hi + 1e-9)) bad.push(`${n}, session ${j + 1}${sessionsOk ? ` (${s.from}–${s.to})` : ''}: a delta is ${lo} to ${hi}, or blank for the strategy's own.`);
    });
  });
  return [...new Set(bad)];
}
/** Only the setting's own fields, as kept. */
export const keptBtcLevelDelta = (v: BtcLevelDelta): BtcLevelDelta => ({
  on: v.on, lowerOnly: v.lowerOnly, windowDays: v.windowDays,
  sessions: v.sessions.map((s) => ({ from: s.from, to: s.to })),
  levels: v.levels.map((l) => ({ from: l.from, deltas: l.deltas.map((d) => (d === null ? null : d)) })),
});
/** A kept setting, read: anything that will not read (the 11 Dec price table among them) is off, with the owner's table. */
export function parseBtcLevelDelta(raw: string | null | undefined): BtcLevelDelta {
  if (!raw) return BTC_LEVEL_DELTA_DEFAULT;
  try {
    const v = JSON.parse(raw) as BtcLevelDelta;
    return btcLevelDeltaProblems(v).length ? BTC_LEVEL_DELTA_DEFAULT : keptBtcLevelDelta(v);
  } catch {
    return BTC_LEVEL_DELTA_DEFAULT;
  }
}

/** Whether a session covers an IST minute of the day; one that ends at or before it starts runs over midnight. */
export const sessionCovers = (s: BtcLevelSession, istMin: number): boolean => {
  const a = mins(s.from), b = mins(s.to);
  return a < b ? istMin >= a && istMin < b : istMin >= a || istMin < b;
};
/** The first session covering the minute, or null. */
export const btcSessionAt = (s: BtcLevelDelta, istMin: number): number | null => {
  const i = s.sessions.findIndex((x) => sessionCovers(x, istMin));
  return i < 0 ? null : i;
};
/** The row a fall is in: the highest whose start it is at or over, or null under the first. */
export const btcLevelAt = (s: BtcLevelDelta, below: number): number | null => {
  let k: number | null = null;
  s.levels.forEach((l, i) => { if (below >= l.from) k = i; });
  return k;
};
/** How far BTC is below the high, in %, rounded to a millionth so a row's edge (32 = 1 − 0.68) is met; never under 0. */
export const belowHigh = (btc: number, high: number): number => Math.max(0, Math.round((1 - btc / high) * 100 * 1e6) / 1e6);
const money = (n: number) => Math.round(n).toLocaleString('en-IN');
export const pctWords = (n: number) => `${Math.round(n * 10) / 10}%`;
export const sessionSpan = (x: BtcLevelSession): string => `${x.from}–${x.to}`;

/** The window's high and how many of its days are on record; `high` null when it cannot be read or too few days are. */
export type HighReading = { high: number | null; days: number; windowDays: number };
const HIGH_CACHE_MS = 10 * 60_000;
const highCache = new Map<string, HighReading>();
/** For tests: forget the highs read. */
export const resetBtcHighCacheForTest = () => highCache.clear();
/** Days of the window that must be on record: 5/6 of it (25 of 30). */
export const highDaysNeeded = (windowDays: number) => Math.ceil((windowDays * 5) / 6);

/** BTC's high over the `windowDays` before `nowMs`, from the desk's perp record (every 5 minutes); read every 10 minutes. */
export async function btcHighAt(nowMs: number, windowDays: number): Promise<HighReading> {
  const key = `${windowDays}:${Math.floor(nowMs / HIGH_CACHE_MS)}`;
  const got = highCache.get(key);
  if (got) return got;
  let r: HighReading = { high: null, days: 0, windowDays };
  try {
    const [x] = await rows<{ hi: number | null; days: string | number }>(
      'SELECT max(spot) AS hi, count(DISTINCT at / 86400000) AS days FROM perp_snapshots WHERE at > $1 AND at <= $2 AND spot > 0',
      [Math.floor(nowMs) - windowDays * 86_400_000, Math.floor(nowMs)]);
    const days = Number(x?.days ?? 0);
    const hi = x?.hi === null || x?.hi === undefined ? null : Number(x.hi);
    r = { high: hi !== null && hi > 0 && days >= highDaysNeeded(windowDays) ? hi : null, days, windowDays };
  } catch {
    // No record (a desk with no flow tables yet): the strategy's own delta.
  }
  if (highCache.size > 50) highCache.clear();
  highCache.set(key, r);
  return r;
}

/**
 * The delta a sale takes now, and why in words; `delta` null: the strategy's own (off, no BTC price, no high, no session,
 * a blank cell, or lower only and the table's above the strategy's own). `below` is how far BTC is under the high.
 */
export function btcLevelPick(s: BtcLevelDelta, btc: number | null, high: number | null, istMin: number, own: number | null):
  { delta: number | null; session: number | null; level: number | null; below: number | null; why: string } {
  const none = { delta: null, session: null, level: null, below: null };
  if (!s.on) return { ...none, why: 'off' };
  if (btc === null || !(btc > 0)) return { ...none, why: 'no BTC price' };
  const hd = `${s.windowDays}-day high`;
  if (high === null || !(high > 0)) return { ...none, why: `${hd} unavailable: the strategy's own` };
  const below = belowHigh(btc, high);
  const session = btcSessionAt(s, istMin);
  const level = btcLevelAt(s, below);
  const head = `${pctWords(below)} below ${hd} (${money(high)})`;
  if (session === null) return { delta: null, session, level, below, why: `${head}, no session now: the strategy's own` };
  if (level === null) return { delta: null, session, level, below, why: `${head}, under the first row: the strategy's own` };
  const where = `${head}, row ${s.levels[level]!.from}%, ${sessionSpan(s.sessions[session]!)}`;
  const cell = s.levels[level]!.deltas[session] ?? null;
  if (cell === null) return { delta: null, session, level, below, why: `${where}: blank, the strategy's own` };
  if (s.lowerOnly && own !== null && cell >= own - 1e-9) return { delta: null, session, level, below, why: `${where}: ${cell} not under the strategy's own ${own} (lower only)` };
  return { delta: cell, session, level, below, why: `${where} → delta ${cell}` };
}
