import { rows } from '../db/pool.js';
import type { PnlTrade } from '../trading/pnl-history.js';

/**
 * The journal's trades over a range of days, for the reports -- every one of them, and quickly (owner, 4 Nov 2026: "fix
 * all, best practice").
 *
 * The P&L calendar, its spreadsheet and the trade statistics (P&L, Home, Strategies' 30 days) read the trades saved in
 * the range and two days either side, at most 5,000, newest first. That held while the desk traded a few hundred a day;
 * by November it was 1,000-2,600 a day across four accounts -- 18,368 in 32 days -- so a week silently lost its older
 * half and thirty days three quarters, while today, the newest, read right. And each read took 0.5-1.2 s (the slow log,
 * 92 in a day), every trade's plan and state parsed, on the screens' polls.
 *
 * Now every trade, up to `RANGE_MAX` -- the ceiling `/api/trade/closed` has, said as `truncated` -- read a day at a
 * time by when it was last saved. A day before yesterday is kept once read: nothing on it changes but by being saved
 * again, which stamps it today. Each read checks the days it keeps against the journal in one small query -- how many
 * trades each day holds, and the sum of their save times -- and reads again any that moved: a trade saved since, one
 * deleted, a restore. Today and yesterday are read every time. At most `HELD_MAX` trades kept, the least recently asked
 * for let go first.
 *
 * From 19 Dec 2026 a trade is read as the figures need it (`PnlTrade`: its fills, and what it is counted under), and every account's
 * together -- an account's is the same read, narrowed -- so ninety days, 135,000 trades by then, are all kept: with 30,000
 * kept, each open of them read the other 100,000 again. Worked in the reports' thread (`pnl-run.ts`).
 */

/** The most trades one range reads: as `/api/trade/closed` (`CLOSED_MAX`). */
export const RANGE_MAX = 100_000;
/** The most trades kept between reads: under a kilobyte each. */
export const HELD_MAX = 250_000;
const DAY_MS = 86_400_000;
const IST_MS = 5.5 * 3_600_000;
/** The IST midnight on or before a moment. */
export const dayOf = (ms: number) => Math.floor((ms + IST_MS) / DAY_MS) * DAY_MS - IST_MS;

/** A trade as the reports keep it, with the broker account it was placed on. */
export type RangeTrade = PnlTrade & { account: number | null };
type Day = { size: number; savedSum: number; records: RangeTrade[]; truncated: boolean };
const held = new Map<number, Day>();
let heldCount = 0;

export type RangeDeps = {
  /** The journal's trades saved in [from, to), newest first, at most `limit`. */
  read: (fromMs: number, toMs: number, limit: number) => Promise<RangeTrade[]>;
  /** Each IST day's count and sum of save times in [from, to): what a kept day is checked against. */
  fingerprints: (fromMs: number, toMs: number) => Promise<Map<number, { size: number; savedSum: number }>>;
  /** Another ceiling than `HELD_MAX`, for a test. */
  heldMax?: number;
};

type Row = {
  id: string; account: number | null; sid: string | null; sname: string | null; pacc: number | null;
  method: string | null; mode: 'mtf' | 'single'; tf: string; n: number; name: string;
  side: RangeTrade['state']['optionSide']; cv: number | null; position: number | null; fills: RangeTrade['state']['fills'] | null;
};
/** The same few hundred names on every trade, kept once each. */
const names = new Map<string, string>();
const once = <T extends string>(s: T): T => { const k = names.get(s); if (k !== undefined) return k as T; if (names.size < 5_000) names.set(s, s); return s; };
const tradeOf = (r: Row): RangeTrade => ({
  account: r.account,
  plan: {
    ...(r.sid === null ? {} : { strategyId: once(r.sid) }),
    ...(r.sname === null ? {} : { strategyName: once(r.sname) }),
    ...(r.pacc === null ? {} : { accountId: r.pacc }),
    ...(r.method === null ? {} : { signal: { method: once(r.method), mode: once(r.mode), tf: once(r.tf), n: r.n, name: once(r.name) } }),
  } as RangeTrade['plan'],
  state: {
    tradeId: r.id, optionSide: once(r.side), position: r.position ?? 0,
    ...(r.cv === null ? {} : { contractValue: r.cv }),
    fills: (r.fills ?? []).map((f) => ({ role: once(f.role), side: once(f.side), size: f.size, price: f.price, ts: f.ts })),
  } as RangeTrade['state'],
});

const defaultDeps: RangeDeps = {
  read: async (from, to, limit) => (await rows<Row>(
    `SELECT trade_id AS id, broker_account_id AS account, plan->>'strategyId' AS sid, plan->>'strategyName' AS sname, plan->'accountId' AS pacc,
            plan->'signal'->>'method' AS method, plan->'signal'->>'mode' AS mode, plan->'signal'->>'tf' AS tf, plan->'signal'->'n' AS n, plan->'signal'->>'name' AS name,
            state->>'optionSide' AS side, state->'contractValue' AS cv, state->'position' AS position, state->'fills' AS fills
       FROM trades WHERE updated_at >= $1 AND updated_at < $2 ORDER BY updated_at DESC LIMIT $3`, [from, to, limit])).map(tradeOf),
  fingerprints: async (from, to) => {
    const found = await rows<{ day: string; n: string; s: string }>(
      // The save times within their day, summed: a day's sum of whole epoch times would pass 2^53 in Number.
      `SELECT floor((updated_at + $3) / $4) * $4 - $3 AS day, count(*) AS n, sum((updated_at + $3) % $4) AS s FROM trades
        WHERE updated_at >= $1 AND updated_at < $2 GROUP BY 1`,
      [from, to, IST_MS, DAY_MS]);
    return new Map(found.map((r) => [Number(r.day), { size: Number(r.n), savedSum: Number(r.s) }]));
  },
};

/** Forget every kept day: a test that empties the journal, or a restore. */
export function clearTradesRange(): void { held.clear(); heldCount = 0; }

/**
 * Every trade saved in [from, to) -- of one account, or all of them with none -- newest day first, and whether any
 * day held more than `RANGE_MAX`.
 */
export async function tradesSavedBetween(fromMs: number, toMs: number, account: number | null, now = Date.now(), deps: RangeDeps = defaultDeps): Promise<{ records: RangeTrade[]; truncated: boolean }> {
  // Kept: whole days that ended before yesterday began. Everything from yesterday on is read as it is now.
  const keepBefore = Math.min(toMs, dayOf(now) - DAY_MS);
  const days: number[] = [];
  for (let d = dayOf(fromMs); d + DAY_MS <= keepBefore; d += DAY_MS) if (d >= fromMs) days.push(d);
  // A part day at the front of the range is read as it is, not kept: only whole days are. No whole day: all of it is.
  const keptFrom = days.length ? days[0]! : fromMs;
  const liveFrom = days.length ? days[days.length - 1]! + DAY_MS : fromMs;

  const kept: Day[] = [];
  if (days.length) {
    const marks = await deps.fingerprints(days[0]!, days[days.length - 1]! + DAY_MS);
    for (const d of days) {
      const mark = marks.get(d) ?? { size: 0, savedSum: 0 };
      let day = held.get(d);
      if (!day || day.size !== mark.size || day.savedSum !== mark.savedSum) {
        if (day) { heldCount -= day.records.length; held.delete(d); }
        const records = mark.size === 0 ? [] : await deps.read(d, d + DAY_MS, RANGE_MAX);
        // Marked with what was asked: a trade saved between the two reads makes the next read read the day again.
        day = { size: mark.size, savedSum: mark.savedSum, records, truncated: records.length >= RANGE_MAX };
        heldCount += records.length;
      } else {
        held.delete(d); // to the back of the line: the most recently asked for is let go last
      }
      held.set(d, day);
      kept.push(day);
    }
    for (const [k, d] of held) {
      if (heldCount <= (deps.heldMax ?? HELD_MAX)) break;
      if (days.includes(k)) continue;
      held.delete(k); heldCount -= d.records.length;
    }
  }
  const live = fromMs < keptFrom ? await deps.read(fromMs, keptFrom, RANGE_MAX) : [];
  const recent = liveFrom < toMs ? await deps.read(liveFrom, toMs, RANGE_MAX) : [];
  // Newest first, as the journal answers: the days from yesterday on, then the kept days newest first, then any part day.
  const records: RangeTrade[] = [];
  const take = (found: readonly RangeTrade[]) => { for (const r of found) if (account === null || r.account === account) records.push(r); };
  take(recent);
  for (let i = kept.length - 1; i >= 0; i--) take(kept[i]!.records);
  take(live);
  return { records, truncated: recent.length >= RANGE_MAX || live.length >= RANGE_MAX || kept.some((d) => d.truncated) };
}
