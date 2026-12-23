import { rows, query } from '../../db/pool.js';
import { marketRows } from './day-cache.js';

/**
 * Two series the replay reads every day, kept a day at a time (owner, 23 Dec 2026: "replay speed A + B + C", part B):
 *
 *  - `atm_iv_1m`: the at-the-money IV a minute at a time -- the call nearest 0.5 delta (0.35 to 0.65), as the move exit's
 *    guards and the wipe-out skip read it. From `option_snapshots_1m`, the replay's slowest read (3.4 to 6.8 s a day).
 *  - `spot_10s`: BTC at each 10-second bucket of the 10-second book (`option_quotes_10s`, the highest spot of the bucket),
 *    for the fast move exit on the days that book has. 3.5 s a day.
 *
 * Worked out once, by the replay worker, for each session day that is over (`fillSeries`), with the very statement the
 * replay ran (`SERIES_SQL`), and kept in `replay_series`; the days done are in `replay_series_days`. The replay reads them
 * from there (`seriesRows`) only when every session day its span touches is done, else the statement itself, as before.
 * Both columns are double precision at the source and here, so the numbers are the same, not rounded.
 */

export type SeriesKind = 'atm_iv_1m' | 'spot_10s';
export const SERIES_KINDS: readonly SeriesKind[] = ['atm_iv_1m', 'spot_10s'];

/** Each series over [$1, $2), the replay's own statements (replay.ts `readFeeds`, run-one.ts `readings`). */
export const SERIES_SQL: Record<SeriesKind, string> = {
  atm_iv_1m: `SELECT DISTINCT ON (at) at, mark_iv AS v FROM option_snapshots_1m
     WHERE at >= $1 AND at < $2 AND cp = 'C' AND mark_iv > 0 AND delta BETWEEN 0.35 AND 0.65 ORDER BY at, abs(delta - 0.5)`,
  spot_10s: 'SELECT at, max(spot) AS v FROM option_quotes_10s WHERE at >= $1 AND at < $2 AND spot > 0 GROUP BY at ORDER BY at',
};

const DAY_MS = 86_400_000;
/** A session day's span runs 17:30 IST the day before (12:00 UTC) to 17:30 IST; each fill takes this much past its end too. */
export const FILL_TAIL_MS = 10 * 60_000;
/** A day is filled only this long after its end: the last minute's and 10-second records are written by then. */
export const FILL_AFTER_MS = 15 * 60_000;

/** The session day (`YYYY-MM-DD`, the day it ends on) a moment belongs to. */
export const seriesDayOf = (t: number): string => new Date(t + DAY_MS / 2).toISOString().slice(0, 10);
export const spanOfDay = (day: string): { start: number; end: number } => {
  const end = Date.parse(`${day}T12:00:00Z`);
  return { start: end - DAY_MS, end };
};
/** The session days a read over [lo, hi] needs filled (the last day's tail covers a few minutes past its end). */
export function daysNeeded(lo: number, hi: number): string[] {
  const out: string[] = [];
  const last = seriesDayOf(Math.max(lo, hi - FILL_TAIL_MS));
  for (let d = seriesDayOf(lo); d <= last; d = new Date(Date.parse(`${d}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10)) out.push(d);
  return out;
}

/**
 * The series over [lo, hi] (`loOpen`: lo itself left out, as `at > lo`), ordered by time -- or null when a day it needs is
 * not filled, or the tables are not there yet (a desk before this change): the caller runs its own statement then.
 */
export async function seriesRows(kind: SeriesKind, lo: number, hi: number, loOpen: boolean, now = Date.now()): Promise<{ at: number; v: number }[] | null> {
  if (process.env.REPLAY_SERIES === '0') return null;
  const days = daysNeeded(lo, hi);
  try {
    const have = await rows<{ n: number }>('SELECT count(*)::int AS n FROM replay_series_days WHERE kind = $1 AND day = ANY($2::text[])', [kind, days]);
    if ((have[0]?.n ?? 0) !== days.length) return null;
    const got = await marketRows<{ at: string; v: number }>(
      `SELECT at, v FROM replay_series WHERE kind = $1 AND at ${loOpen ? '>' : '>='} $2 AND at <= $3 ORDER BY at`, [kind, lo, hi], hi, now);
    return got.map((r) => ({ at: Number(r.at), v: Number(r.v) }));
  } catch { return null; }
}

/** One session day of one series worked out and kept (the worker's own account: the replay's day process reads only). */
export async function fillSeriesDay(kind: SeriesKind, day: string, now = Date.now()): Promise<number> {
  const { start, end } = spanOfDay(day);
  const r = await query(
    `INSERT INTO replay_series (kind, at, v) SELECT $3, at, v FROM (${SERIES_SQL[kind]}) x ON CONFLICT (kind, at) DO NOTHING`,
    [start, end + FILL_TAIL_MS, kind]);
  await query(
    `INSERT INTO replay_series_days (kind, day, rows, filled_at) VALUES ($1, $2, $3, $4)
      ON CONFLICT (kind, day) DO UPDATE SET rows = EXCLUDED.rows, filled_at = EXCLUDED.filled_at`, [kind, day, r.rowCount ?? 0, now]);
  return r.rowCount ?? 0;
}

const IST_MS = 19_800_000;
const istMin = (t: number) => { const d = new Date(t + IST_MS); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
/** Older days are filled only out of trading hours (17:35 to 07:00 IST), so the backfill never reads beside the desk. */
export const offHours = (t: number): boolean => { const m = istMin(t); return m >= 17 * 60 + 35 || m < 7 * 60; };

/**
 * The days still to fill: the latest day that is over first, at any hour (the nightly replay reads it); older ones, back
 * to a few days before the first recorded minute, `perCall` at a time and only out of trading hours.
 */
export async function fillSeries(now = Date.now(), perCall = 2): Promise<{ kind: SeriesKind; day: string; rows: number }[]> {
  const done: { kind: SeriesKind; day: string; rows: number }[] = [];
  const first = (await rows<{ at: string | null }>('SELECT min(at) AS at FROM option_snapshots_1m'))[0]?.at;
  if (first === null || first === undefined) return done;
  // The newest day whose end (12:00 UTC) + FILL_AFTER_MS has passed.
  const lastDone = new Date(now - FILL_AFTER_MS - DAY_MS / 2).toISOString().slice(0, 10);
  const from = new Date(Number(first) - 5 * DAY_MS).toISOString().slice(0, 10);
  const have = new Set((await rows<{ kind: string; day: string }>('SELECT kind, day FROM replay_series_days')).map((r) => `${r.kind}|${r.day}`));
  const want: string[] = [];
  for (let d = lastDone; d >= from; d = new Date(Date.parse(`${d}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10)) want.push(d);
  let older = 0;
  for (const d of want) {
    const isLatest = d === lastDone;
    if (!isLatest && (!offHours(now) || older >= perCall)) break;
    let any = false;
    for (const k of SERIES_KINDS) {
      if (have.has(`${k}|${d}`)) continue;
      done.push({ kind: k, day: d, rows: await fillSeriesDay(k, d, now) });
      any = true;
    }
    if (any && !isLatest) older++;
  }
  return done;
}
