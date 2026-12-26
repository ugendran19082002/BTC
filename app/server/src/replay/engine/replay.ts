import { distanceSkipWhy } from '../../strategy/distance-skip.js';
import { btcLevelPick, highDaysNeeded, type BtcLevelDelta } from '../../strategy/btc-level-delta.js';
import { clusterDayOn, clusterMinutes, type ClusterLots } from '../../strategy/cluster-lots.js';
import { LOT_DAYS } from '../../strategy/weekday-lots.js';
import { rows } from '../../db/pool.js';
import { marketRows } from './day-cache.js';
import { seriesRows } from './series.js';
import { perpSamplesBetween } from '../../market/perp-samples.js';
import { liveCheckHere, noteSkip, setStudyFlip, setStudySlMin, studySlMinStats, studyFloorOf, type AccountExtras, type BoardRow, type BtTrade } from './backtest.js';
import { marketGuardWhy, type ExitStep, type MomentumGuard, type Strategy } from '../../strategy/types.js';
import { trendGuardHours, trendGuardWhy } from '../../strategy/trend-guard.js';
import { fundsRequiredPerContract } from '../../trading/margin.js';
import { DEFAULT_LEVERAGE } from '../../trading/order-plan.js';
import { saleLeverage, type LeverageByPrice } from '../../strategy/leverage-price.js';
import { USDINR } from '../../domain/score.js';
import { writeFileSync, readFileSync } from 'node:fs';
// STUDY (11 Dec): XBLOCK = file of 'minute|side' keys to skip (precomputed, past data only).
const xLow: Set<string> | null = process.env.XLOW ? new Set(JSON.parse(readFileSync(process.env.XLOW, 'utf8')) as string[]) : null;
const xLowD = Number(process.env.XLOWD ?? 0.05);
const xBlock: Set<string> | null = process.env.XBLOCK ? new Set(JSON.parse(readFileSync(process.env.XBLOCK, 'utf8')) as string[]) : null;

/**
 * The replay (owner, 29 Nov 2026: "backtest maari new menu venum, replay menu desk-la ... strick distance base pani check
 * pana, R&D pana"): the desk's own rules -- every account's strategies with their perp SL-min and methods untouched,
 * caps, the most on one strike, both swaps, the session loss limit with its early square-off, the entry guards, the
 * BTC-move exit, the stop at Delta -- played again on the recorded bid/ask (`option_snapshots_1m`) over a range of days,
 * with any of the settings changed. Every trade the replay makes is counted.
 *
 * And the strike distance (the R&D it was asked for): the 0.13-delta strike's distance from BTC at each half hour, the
 * day put in one of five categories by it, and -- where the distance rule is on -- the delta, the swap, the target and
 * the most on one strike set by the category of the half hour a sale is made in.
 *
 * Everything here is data or worked from data: the settings come in whole (the screen starts them from the live ones,
 * `replay-defaults.ts`), with the strategies frozen as they were when the run was asked for, so a run can be read
 * again later and means the same.
 */

/** The half hours shown on a day's row, 07:00 to 15:00 IST (owner's table). */
export const REPLAY_SLOTS: readonly string[] = ['07:00', '07:30', '08:00', '08:30', '09:00', '09:30', '10:00', '10:30', '11:00', '11:30', '12:00', '12:30', '13:00', '13:30', '14:00', '14:30', '15:00'];
export type CatKey = 'c1' | 'c2' | 'c3' | 'c4' | 'c5';
/** The five categories of the reference delta's distance from BTC, per cent (29 Nov 2026 study). */
export const DIST_CATS: readonly { key: CatKey; label: string; lo: number; hi: number }[] = [
  { key: 'c1', label: '< 0.65%', lo: 0, hi: 0.65 },
  { key: 'c2', label: '0.65–0.85%', lo: 0.65, hi: 0.85 },
  { key: 'c3', label: '0.85–1.0%', lo: 0.85, hi: 1.0 },
  { key: 'c4', label: '1.0–1.3%', lo: 1.0, hi: 1.3 },
  { key: 'c5', label: '≥ 1.3%', lo: 1.3, hi: Number.POSITIVE_INFINITY },
];
// STUDY copy (29 Nov 2026, owner: "0.14 distance 1.1% below varum podhu ... 1m check"): NEAR_PCT -- two categories only,
// c1 under it ("near") and c5 at or over it.
const NEAR_PCT = process.env.NEAR_PCT ? Number(process.env.NEAR_PCT) : null;
export const catOf = (pct: number | null | undefined): CatKey | null => NEAR_PCT !== null ? (pct === null || pct === undefined || !Number.isFinite(pct) ? null : pct < NEAR_PCT ? 'c1' : 'c5') :
  pct === null || pct === undefined || !Number.isFinite(pct) ? null : DIST_CATS.find((c) => pct >= c.lo && pct < c.hi)!.key;

export type ReplayAccount = {
  id: number; name: string | null;
  /** Off: this account is not replayed. */
  on: boolean;
  maxOpen: number; cePct: number; pePct: number;
  /** The most open on one strike, a fixed number (Delta takes at most 48 orders a contract). */
  strikeMax: number; strikeFull: 'next' | 'skip';
  /** The strike's delta: from the day's start, then each step's from its time (IST). */
  delta: { start: number; steps: ExitStep[] };
  /** The BTC-level delta as the live desk reads it (strategy/btc-level-delta.ts); null or off: not applied. */
  level?: BtcLevelDelta | null;
  everySwap: { on: boolean; pct: number; perMin: number };
  capSwap: { on: boolean; pct: number; perMin: number };
  /** The session loss limit (one session), rupees or per cent of the margin at most open; off is null. */
  session: { from: string; to: string; limit: number; unit: 'inr' | 'pct' } | null;
  soft: { at: number; share: number } | null;
  /** The entry guards as the account keeps them (`MomentumGuard`). */
  guard: MomentumGuard;
  moveExit: { on: boolean; pct: number; minutes: number; nearPct: number; from: string | null; to: string | null };
  /** The leverage by option price (strategy/leverage-price.ts, 17 Dec 2026); null or off: 200x for all. */
  leverage?: LeverageByPrice | null;
  /** The sell burst lots (strategy/cluster-lots.ts, 21 Dec 2026); null or off: not applied. */
  clusterLots?: ClusterLots | null;
};
export type DistanceCat = { delta: number | null; swap: number | null; tgtShift: number | null; strikeMax: number | null };
export type ReplaySettings = {
  from: string; to: string;
  accounts: ReplayAccount[];
  /** The option stop for every strategy: its share and its steps by the clock. */
  stop: { pct: number; steps: ExitStep[] };
  /** Where the stop is worked: at Delta on the mark (live since 29 Nov 2026), or by the desk on the offer. */
  stopMode: 'exchange' | 'offer';
  /** Mark readings in a row through the stop before Delta's trigger counts (1: at once, as live). */
  stopConfirmN: number;
  /** The target for every strategy: its share and its steps (the ladder). */
  tgt: { pct: number; steps: ExitStep[] };
  /** The least premium sold, USD. */
  minPremium: number;
  /** The distance rule: the reference delta, and each category's settings over the account's own (null keeps it). */
  distance: { on: boolean; refDelta: number; cats: Record<CatKey, DistanceCat> };
};
/** The strategies as they stood when the run was asked for: the methods, perp SL-min and hours are theirs. */
export type ReplaySnapshot = { accounts: { id: number; name: string | null; strategies: Strategy[] }[] };
/** `skipSchema`: the tables are known to be there (a read-only session, a script); the server's runs never set it. */
export type ReplayAsk = { settings: ReplaySettings; snapshot: ReplaySnapshot; now: number; skipSchema?: boolean };

/** One account's (or all accounts') day, rupees. */
export type ReplayMoney = { net: number; profit: number; loss: number; trades: number; sl: number; j600: number; byExit: Record<string, { n: number; inr: number }> };
export type ReplayDay = {
  day: string;
  /** The reference delta's distance from BTC (per cent) at each half hour, 07:00 to 17:00. */
  dist: Record<string, number | null>;
  cat07: CatKey | null;
  acc: Record<string, ReplayMoney & { sessionHitAt: number | null }>;
  all: ReplayMoney;
};
export type ReplayCat = ReplayMoney & { halfHours: number; acc: Record<string, ReplayMoney> };
/**
 * Where a day's prices came from (owner, 29 Nov 2026: "ask bid entha date irunthu iruku mention, ila date-ku mark vachu
 * replay pandra-nu sollu"): the desk's own minute record of the bid and ask (`option_snapshots_1m`), or, for the minutes it
 * has none, Delta's mark with the spread of the desk's last reading around it -- an estimate.
 */
export type ReplaySource = 'bid/ask' | 'partly mark' | 'mark';
export type ReplayCoverage = { firstRecorded: string | null; days: Record<string, { minutes: number; of: number; source: ReplaySource }> };
/** A day with this share of its minutes recorded counts as on the bid/ask; under the lower one, on the mark. */
export const COVERAGE_FULL = 0.9, COVERAGE_SOME = 0.1;
export const sourceOf = (minutes: number, of: number): ReplaySource => (minutes >= of * COVERAGE_FULL ? 'bid/ask' : minutes >= of * COVERAGE_SOME ? 'partly mark' : 'mark');
export type ReplayResult = {
  from: string; to: string; refDelta: number;
  /** Study statistics per day (the study copy's), when it kept them. */
  dayStat?: unknown;
  jumps?: unknown; peak?: unknown; slots?: unknown; slotPL?: unknown; btc?: unknown; meth?: unknown; prem?: unknown;
  coverage: ReplayCoverage;
  days: ReplayDay[];
  /** By the category of the half hour each sale was made in. */
  cats: Record<CatKey, ReplayCat>;
  totals: { acc: Record<string, ReplayMoney>; all: ReplayMoney };
  ms: number;
};
export type ReplayProgress = { step: string; done: number; of: number };

const IST = 19_800_000;
const HALF = 1_800_000;
export const atIst = (day: string, hhmm: string) => Date.parse(`${day}T${hhmm}:00Z`) - IST;
/** The desk's day runs 17:30 to the 17:30 expiry: a clock time placed in it by minutes since 17:30. */
const OPEN = 17 * 60 + 30;
const istMin = (ms: number) => Math.floor(((ms + IST) % 86_400_000) / 60_000);
const sinceOpen = (m: number) => (m - OPEN + 1440) % 1440;
const hmOf = (x: string) => Number(x.slice(0, 2)) * 60 + Number(x.slice(3, 5));
const atOrAfter = (ms: number, hhmm: string) => sinceOpen(istMin(ms)) >= sinceOpen(hmOf(hhmm));
const slotLabel = (ms: number) => { const m = istMin(ms); return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };

const money = (): ReplayMoney => ({ net: 0, profit: 0, loss: 0, trades: 0, sl: 0, j600: 0, byExit: {} });
const isStop = (t: BtTrade) => t.by === 'option-sl' || t.by === 'option-tsl';
const jump = (t: BtTrade) => (t.entry > 0 ? (t.exit / t.entry - 1) * 100 : 0);
/** One trade added to a tally, in rupees (rounded at the end, `rounded`). */
export function addTrade(m: ReplayMoney, t: BtTrade): void {
  const inr = t.netUsd * USDINR;
  m.net += inr; m.trades++; if (inr > 0) (m as any).wins = ((m as any).wins ?? 0) + 1;
  // STUDY copy (2 Dec 2026, "trades count, charges"): the fees + GST on both fills, rupees.
  (m as any).charges = ((m as any).charges ?? 0) + t.chargesUsd * USDINR;
  if (inr > 0) m.profit += inr; else m.loss += inr;
  if (isStop(t)) { m.sl++; if (jump(t) >= 600) m.j600++; }
  const e = (m.byExit[t.by] ??= { n: 0, inr: 0 });
  e.n++; e.inr += inr;
}
const rounded = <T extends ReplayMoney>(m: T): T => ({
  ...m, net: Math.round(m.net), profit: Math.round(m.profit), loss: Math.round(m.loss), charges: Math.round((m as any).charges ?? 0),
  byExit: Object.fromEntries(Object.entries(m.byExit).map(([k, v]) => [k, { n: v.n, inr: Math.round(v.inr) }])),
});

/**
 * The account's strategies with the run's settings laid on: the stop and its steps, the target and its ladder, the
 * delta and its steps (each strategy's first strike block kept for its step and premium floor), the least premium.
 * Their methods, perp SL-min, hours and lots are left as they are.
 */
export function strategiesFor(xs: readonly Strategy[], s: ReplaySettings, a: ReplayAccount): Strategy[] {
  return xs.map((st) => {
    const c = st.config;
    const tmpl = (c.strikeBlocks ?? [])[0] ?? { at: '00:00', strikeRule: 'delta' as const, strikeStep: c.strikeStep, premium: c.premium, delta: c.delta ?? null };
    return {
      ...st,
      config: {
        ...c,
        stopLossPct: s.stop.pct, stopSteps: s.stop.steps.map((x) => ({ ...x })),
        takeProfitPct: s.tgt.pct, targetSteps: s.tgt.steps.map((x) => ({ ...x })),
        strikeRule: 'delta', delta: { ...(c.delta ?? {}), max: a.delta.start },
        strikeBlocks: a.delta.steps.map((x) => ({ ...tmpl, at: x.at, strikeRule: 'delta' as const, delta: { ...(tmpl.delta ?? {}), max: x.value } })),
        minPremiumUsd: s.minPremium,
      },
    } as Strategy;
  });
}

/** The market's own series for the guards and the move exit: BTC a minute at a time, and the at-the-money IV. */
export type Feeds = { px: (ms: number) => number | null; move: (ms: number, min: number) => number | null; ivMove: (ms: number, min: number) => number | null; iv?: (ms: number) => number | null };
const lastAtOrBefore = (arr: number[], ms: number) => { let lo = 0, hi = arr.length - 1, k = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (arr[m]! <= ms) { k = m; lo = m + 1; } else hi = m - 1; } return k; };
export function feedsOf(index: { at: number; price: number }[], iv: { at: number; iv: number }[]): Feeds {
  const ia = index.map((x) => x.at), ip = index.map((x) => x.price);
  const va = iv.map((x) => x.at), vv = iv.map((x) => x.iv);
  // STUDY (9 Dec): NOLA=1 -- a minute row is known only once its minute is over (index_1m at 12:38:00 holds ~12:38:59's price).
  const LAG = process.env.NOLA ? 60_000 : 0;
  const px = (ms: number) => { const k = lastAtOrBefore(ia, ms - LAG); return k >= 0 && ms - LAG - ia[k]! < 5 * 60_000 ? ip[k]! : null; };
  const move = (ms: number, min: number) => { const a = px(ms), b = px(ms - min * 60_000); return a === null || b === null ? null : ((a - b) / b) * 100; };
  const near = (ms: number) => { const k = lastAtOrBefore(va, ms); return k >= 0 && ms - va[k]! <= 10 * 60_000 ? vv[k]! : null; };
  const ivMove = (ms: number, min: number) => { const a = near(ms), b = near(ms - min * 60_000); return a === null || b === null ? null : a - b; };
  // STUDY (11 Dec, owner: "iv koriya koriya delta increase, iv increase aaka delta decrease"): ATM IV smoothed = median of the last 15 minutes.
  const ivS = (ms: number) => { const xs: number[] = []; for (let k = 0; k < 15; k++) { const v = near(ms - k * 60_000); if (v !== null) xs.push(v); } if (!xs.length) return null; xs.sort((p, q) => p - q); return xs[xs.length >> 1]!; };
  return { px, move, ivMove, iv: ivS };
}
async function readFeeds(from: string, to: string): Promise<Feeds> {
  const since = atIst(from, '00:00') - 3 * 86_400_000, until = atIst(to, '17:31');
  const [idx, iv] = await Promise.all([
    marketRows<{ at: string; price: number; mark: number | null }>('SELECT at, price, mark FROM index_1m WHERE at > $1 AND at <= $2 ORDER BY at', [since, until], until),
    // ATM IV a minute at a time, from the options themselves: the call nearest 0.5 delta -- the kept series where every
    // day it needs is done (series.ts), else the statement itself.
    seriesRows('atm_iv_1m', since, until, true).then((kept): Promise<{ at: string | number; iv: number }[]> | { at: string | number; iv: number }[] => kept?.map((x) => ({ at: x.at, iv: x.v })) ?? marketRows<{ at: string | number; iv: number }>(`SELECT DISTINCT ON (at) at, mark_iv AS iv FROM option_snapshots_1m
       WHERE at > $1 AND at <= $2 AND cp = 'C' AND mark_iv > 0 AND delta BETWEEN 0.35 AND 0.65 ORDER BY at, abs(delta - 0.5)`, [since, until], until)),
  ]);
  // STUDY (14 Dec 2026, move-exit "fake move" study): the perp's open interest (perp_snapshots.oi_usd) when MVSKIP asks for oiOver.
  if (process.env.MVSKIP && (JSON.parse(process.env.MVSKIP) as { oiOver?: number }).oiOver !== undefined) {
    const oi = await marketRows<{ at: string; oi: number }>('SELECT at, oi_usd AS oi FROM perp_snapshots WHERE at > $1 AND at <= $2 AND oi_usd > 0 ORDER BY at', [since, until], until);
    oiAtArr = oi.map((x) => Number(x.at)); oiValArr = oi.map((x) => Number(x.oi));
  }
  // The move exit's own perp samples where the day has them (22 Dec 2026); none before the deploy that writes them.
  const ps = await perpSamplesBetween(atIst(from, '00:00') - 86_400_000, until);
  // The 10-second book's BTC (the perp's last trade at each 10-second bucket) on the days it has (Q10, from 30 Nov 2026;
  // owner, 22 Dec 2026: "10 s ilana 1m eduthuko"): the fast exit's next best after the desk's own samples.
  if (process.env.Q10) {
    const lo = atIst(from, '00:00') - 86_400_000;
    const sp = (await seriesRows('spot_10s', lo, until, true))?.map((x) => ({ at: x.at, px: x.v }))
      ?? await marketRows<{ at: string; px: number }>('SELECT at, max(spot) AS px FROM option_quotes_10s WHERE at > $1 AND at <= $2 AND spot > 0 GROUP BY at ORDER BY at', [lo, until], until);
    spot10 = { at: sp.map((x) => Number(x.at)), px: sp.map((x) => Number(x.px)) };
  } else spot10 = { at: [], px: [] };
  perpS = { at: ps.map((x) => x.at), px: ps.map((x) => x.px) };
  idxMark = { at: idx.map((x) => Number(x.at)), px: idx.map((x) => (x.mark === null ? NaN : Number(x.mark))) };
  // STUDY copy (1 Dec 2026, "move exit with pressure confirm"): the perp's taker flow a minute at a time, as running sums.
  if (process.env.STUDY_FLOW === '1') {
    const fl = await marketRows<{ at: string; b: number; s: number; v: number | null }>('SELECT at, buy_volume AS b, sell_volume AS s, vwap AS v FROM trade_flow_1m WHERE at > $1 AND at <= $2 ORDER BY at', [since, until], until);
    flowAt = fl.map((x) => Number(x.at)); let cb = 0, cs = 0;
    flowVwap = fl.map((x) => (x.v === null || !(Number(x.v) > 0) ? null : Number(x.v)));
    flowCumB = fl.map((x) => (cb += Number(x.b) || 0)); flowCumS = fl.map((x) => (cs += Number(x.s) || 0));
  }
  return feedsOf(idx.map((x) => ({ at: Number(x.at), price: Number(x.price) })), iv.map((x) => ({ at: Number(x.at), iv: Number(x.iv) })));
}
let oiAtArr: number[] = [], oiValArr: number[] = [];
/** STUDY (14 Dec): the perp's open interest at or before `ms` (within 10 minutes), null when unknown. */
export function oiAtMs(ms: number): number | null {
  let lo = 0, hi = oiAtArr.length - 1, k = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (oiAtArr[m]! <= ms) { k = m; lo = m + 1; } else hi = m - 1; }
  return k >= 0 && ms - oiAtArr[k]! <= 600_000 ? oiValArr[k]! : null;
}
let flowAt: number[] = [], flowCumB: number[] = [], flowCumS: number[] = [], flowVwap: (number | null)[] = [];
/*
 * The move exit's own perp samples (owner, 22 Dec 2026: "replay calculation correct irukanum, best practice";
 * market/perp-samples.ts): the desk judges the fast exit every 5 s on the perp's last trade against its own sample from up
 * to 10 minutes before; the replay read the last FINISHED minute's average, up to ~1.5 minutes behind -- on 22 Dec at
 * 10:56:03 the desk bought back ~54 sales an account, the replay 17, the rest 30 s to 2 min later, which moved the burst
 * buy's count and changed its answer. Where a day has the samples (from the 22 Dec deploy on), the fast exit is judged at
 * each sample since the last look, on those same prices; elsewhere, on the minute's average, as before.
 */
export type PerpSamples = { at: number[]; px: number[] };
let perpS: PerpSamples = { at: [], px: [] };
/**
 * The 10-second book's BTC (`option_quotes_10s.spot`, the perp's last trade at each 10-second bucket; 22 Dec 2026): read
 * where a day has no samples of the desk's own -- the newest at or before the moment, at most 20 s old; the finished
 * minute's average only where there is neither.
 */
let spot10: PerpSamples = { at: [], px: [] };
const SPOT10_STALE_MS = 20_000;
/** The newest sample at or before `ms`, at most `staleMs` old; null where there is none. */
export function sampleAt(s: PerpSamples, ms: number, staleMs: number): number | null {
  let lo = 0, hi = s.at.length - 1, k = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (s.at[m]! <= ms) { k = m; lo = m + 1; } else hi = m - 1; }
  return k >= 0 && ms - s.at[k]! <= staleMs ? s.px[k]! : null;
}
/** As the desk (`MOVE_PERP_FRESH_MS`, `MoveExitWatch.sampleAt`): "now" at most 15 s old, "then" at most a minute. */
const SAMPLE_NOW_MS = 15_000, SAMPLE_THEN_MS = 60_000;
/**
 * The fast move exit judged on the desk's samples (pure): at each sample in (`at` − `lookMs`, `at`] -- the looks since the
 * replay's last row -- the sale's strike within `nearPct`% of that sample, and BTC against the sale by `pct`% since
 * `max(sample − minutes, entry)`. Null where the samples do not reach this moment: the caller judges it as before.
 */
export function sampledMoveHit(s: PerpSamples, at: number, lookMs: number, entryAt: number, side: 'CE' | 'PE', strike: number, m: { pct: number; minutes: number; nearPct: number }): boolean | null {
  if (sampleAt(s, at, SAMPLE_NOW_MS) === null) return null;
  let lo = 0, hi = s.at.length - 1, k = s.at.length;
  while (lo <= hi) { const mm = (lo + hi) >> 1; if (s.at[mm]! > at - lookMs) { k = mm; hi = mm - 1; } else lo = mm + 1; }
  const looks: number[] = [];
  for (let i = k; i < s.at.length && s.at[i]! <= at; i++) looks.push(s.at[i]!);
  if (!looks.length) looks.push(at);
  for (const t of looks) {
    const now = sampleAt(s, t, SAMPLE_NOW_MS);
    if (now === null || (Math.abs(strike - now) / now) * 100 > m.nearPct) continue;
    const then = sampleAt(s, Math.max(t - m.minutes * 60_000, entryAt), SAMPLE_THEN_MS);
    if (then === null || !(then > 0)) continue;
    const move = ((now - then) / then) * 100;
    if (side === 'CE' ? move >= m.pct : move <= -m.pct) return true;
  }
  return false;
}
/** The index's mark a minute at a time (`index_1m.mark`): the live desk's stand-in for a minute the perp's tape has no average for. */
let idxMark: PerpSamples = { at: [], px: [] };
/**
 * The perp as the live desk's entry guards read it (owner, 26 Dec 2026: "replay bugs fix best pratice and i want perfect
 * calcultion"). The momentum guard, its 15-minute check and the trend guard judge the perp's last trade as the socket
 * heard it (runner.ts `perpNow`) against the average of the minute `n` minutes before (`perpAtMinutes`: the tape's
 * average, else the index's mark). The replay read the last FINISHED minute's average for "now" -- on 26 Dec at 08:36:02
 * the desk read 49,577.5 against 49,977 at 07:36, down 399, over the 0.8% line (397 pts), and sold no put; the 08:35
 * average (49,580.5) read 396 and the replay sold 18, all bought back by the move exit.
 *
 * "Now": the desk's own 5-second samples (perp_samples, from 22 Dec 2026) at most 15 s old, else the 10-second book's
 * BTC at most 20 s old, else the last finished minute's average -- the fast move exit's order.
 */
export function perpNowAt(ms: number): number | null {
  return sampleAt(perpS, ms, SAMPLE_NOW_MS) ?? sampleAt(spot10, ms, SPOT10_STALE_MS) ?? flowVwapAt(ms);
}
/** The perp for the minute that starts `minutes` before `ms`, as `perpAtMinutes` reads it: the tape's average, else the index's mark. */
export function perpMinutesBefore(ms: number, minutes: number): number | null {
  const minute = Math.floor((ms - minutes * 60_000) / 60_000) * 60_000;
  const v = flowBarAt(minute);
  if (v !== null && v > 0) return v;
  let lo = 0, hi = idxMark.at.length - 1;
  while (lo <= hi) { const m = (lo + hi) >> 1; const a = idxMark.at[m]!; if (a === minute) { const x = idxMark.px[m]!; return x > 0 ? x : null; } if (a < minute) lo = m + 1; else hi = m - 1; }
  return null;
}
/** For a test: the perp records the guards read, as `readFeeds` would leave them (minute averages stamped at the minute). */
export function setPerpReadsForTest(o: { samples?: PerpSamples; spot10?: PerpSamples; minutes?: PerpSamples; idxMark?: PerpSamples }): void {
  perpS = o.samples ?? { at: [], px: [] }; spot10 = o.spot10 ?? { at: [], px: [] }; idxMark = o.idxMark ?? { at: [], px: [] };
  flowAt = o.minutes?.at ?? []; flowVwap = o.minutes?.px ?? []; flowCumB = flowAt.map(() => 0); flowCumS = flowAt.map(() => 0);
}
/** The trend guard (strategy/trend-guard.ts) as the live desk reads it, on the perp: true holds the sale back. */
export function trendGuardHolds(g: { pct: number; minutes: number; from?: string }, at: number, side: 'CE' | 'PE'): boolean {
  const s = { on: true, pct: g.pct, minutes: g.minutes, ...(g.from ? { from: g.from } : {}) };
  if (!trendGuardHours(s, Math.floor((((at + 19_800_000) % 86_400_000) + 86_400_000) % 86_400_000 / 60_000))) return false;
  return trendGuardWhy(s, side, perpNowAt(at), perpMinutesBefore(at, g.minutes)) !== null;
}
/** STUDY copy (1 Dec 2026, "15:05 false alarm"): the perp's traded vwap for the minute at or before `ms` (within a minute), null when unknown. */
/** STUDY (9 Dec): the perp bar stamped exactly `minute` (a finished one when it is in the past), its vwap. */
export function flowBarAt(minute: number): number | null {
  let lo = 0, hi = flowAt.length - 1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (flowAt[m]! === minute) return flowVwap[m] ?? null; if (flowAt[m]! < minute) lo = m + 1; else hi = m - 1; }
  return null;
}
export function flowVwapAt(ms: number): number | null {
  let lo = 0, hi = flowAt.length - 1, k = -1;
  if (process.env.NOLA) ms -= 60_000; // STUDY (9 Dec): the bar stamped T covers T..T+59 s -- read only a finished one.
  while (lo <= hi) { const m = (lo + hi) >> 1; if (flowAt[m]! <= ms) { k = m; lo = m + 1; } else hi = m - 1; }
  return k >= 0 && ms - flowAt[k]! < 60_000 ? flowVwap[k] ?? null : null;
}
/** One side's taker volume over the `min` minutes to `ms`, against its average per `min` over the hour before; null when unknown. */
export function flowSpike(ms: number, min: number, side: 'buy' | 'sell'): number | null {
  const last = (t: number) => { let lo = 0, hi = flowAt.length - 1, k = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (flowAt[m]! <= t) { k = m; lo = m + 1; } else hi = m - 1; } return k; };
  const cum = side === 'buy' ? flowCumB : flowCumS;
  const vol = (a: number, b: number) => { const j = last(b), i = last(a); return j < 0 ? null : cum[j]! - (i >= 0 ? cum[i]! : 0); };
  const now = vol(ms - min * 60_000, ms), before = vol(ms - min * 60_000 - 3_600_000, ms - min * 60_000);
  if (now === null || before === null || !(before > 0)) return null;
  return now / (before / (60 / min));
}
/** The buyers' share of the perp's taker volume over the `min` minutes to `ms`; null with no flow recorded then. */
export function flowBuyShare(ms: number, min: number): number | null {
  const last = (t: number) => { let lo = 0, hi = flowAt.length - 1, k = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (flowAt[m]! <= t) { k = m; lo = m + 1; } else hi = m - 1; } return k; };
  const j = last(ms), i = last(ms - min * 60_000);
  if (j < 0 || j <= i) return null;
  const b = flowCumB[j]! - (i >= 0 ? flowCumB[i]! : 0), sv = flowCumS[j]! - (i >= 0 ? flowCumS[i]! : 0);
  return b + sv > 0 ? b / (b + sv) : null;
}

/** The reference delta's distance from BTC, per cent, from one reading of one side: interpolated between the two strikes around it. */
export function refDistance(rowsOfSide: readonly { strike: number; delta: number; spot: number }[], ref: number): number | null {
  type R = { strike: number; delta: number; spot: number };
  let lo: R | null = null, hi: R | null = null;
  for (const r of rowsOfSide) {
    const d = Math.abs(r.delta);
    if (!(d > 0) || !(r.spot > 0)) continue;
    if (d <= ref) { if (lo === null || d > Math.abs(lo.delta)) lo = r; } else if (hi === null || d < Math.abs(hi.delta)) hi = r;
  }
  if (!lo || !hi) return null;
  const a = Math.abs(lo.delta), b = Math.abs(hi.delta);
  const k = b === a ? lo.strike : lo.strike + ((hi.strike - lo.strike) * (ref - a)) / (b - a);
  return (Math.abs(k - lo.spot) / lo.spot) * 100;
}
/** Each half hour's distance (the mean of the call's and the put's), the nearest expiry still to come, keyed by the half hour's start (ms). */
/**
 * Each desk day's recorded minutes, remembered once the day is over (24 Dec 2026, server audit: the count ran over the whole
 * range on every replay, 20,744 times by then, and spilled ~400 GB to temp files). A finished day's minutes never change, so
 * only the days not yet remembered -- in practice today and yesterday -- are counted again. A remembered day is asked again
 * after COVERAGE_KEEP_MS (a backfill shows by then), and a day the 90-day keep has cleared since reads 0 at once.
 */
const COVERAGE_KEEP_MS = 6 * 3_600_000;
/** A day counts as over this long after its 17:30 close: the recorder's last minute is in by then. */
const COVERAGE_SETTLED_MS = 15 * 60_000;
const DAY_MS = 86_400_000;
const coverageMemo = new Map<number, { n: number; at: number }>();
export function resetCoverageMemoForTest(): void { coverageMemo.clear(); }
/** `count(bucket, from, to)`: each day bucket's distinct minutes in [from, to); `first`: the oldest recorded minute (ms) or null. */
export type CoverageRead = { first: () => Promise<number | null>; count: (from: number, to: number) => Promise<{ d: number; n: number }[]> };
const bucketOf = (t: number) => Math.floor((t + IST + 23_400_000) / DAY_MS);

export async function coverageDays(from: string, to: string, read: CoverageRead, now = Date.now()): Promise<ReplayCoverage> {
  const first = await read.first();
  const lo = atIst(from, '17:30') - DAY_MS, hi = atIst(to, '17:30');
  const starts: number[] = [];
  for (let t = lo; t < hi; t += DAY_MS) starts.push(t);
  const over = (t: number) => t + DAY_MS + COVERAGE_SETTLED_MS <= now;
  const known = (t: number) => { const m = coverageMemo.get(bucketOf(t)); return m !== undefined && over(t) && now - m.at < COVERAGE_KEEP_MS; };
  // Before the oldest minute still kept: nothing to count (the keep cleared it, or the desk had not started).
  const gone = (t: number) => first === null || t + DAY_MS <= first;
  const ask = starts.filter((t) => !gone(t) && !known(t));
  const counted = new Map<number, number>();
  if (ask.length) {
    // One read over the span of the days to ask -- usually the last one or two.
    for (const x of await read.count(ask[0]!, ask[ask.length - 1]! + DAY_MS)) counted.set(Number(x.d), Number(x.n));
    for (const t of ask) if (over(t)) coverageMemo.set(bucketOf(t), { n: counted.get(bucketOf(t)) ?? 0, at: now });
  }
  const days: ReplayCoverage['days'] = {};
  for (const t of starts) {
    const day = new Date(t + IST + 23_400_000).toISOString().slice(0, 10);
    const b = bucketOf(t);
    const n = gone(t) ? 0 : counted.has(b) ? counted.get(b)! : ask.includes(t) ? 0 : coverageMemo.get(b)?.n ?? 0;
    days[day] = { minutes: n, of: 1_440, source: sourceOf(n, 1_440) };
  }
  const firstDay = first === null ? null : new Date(first + IST + 23_400_000).toISOString().slice(0, 10);
  return { firstRecorded: firstDay, days };
}

/** The first day the desk recorded the bid/ask, and each day's recorded minutes (the desk's day: 17:30 to the 17:30 expiry). */
async function readCoverage(from: string, to: string): Promise<ReplayCoverage> {
  return coverageDays(from, to, {
    first: async () => { const a = (await rows<{ at: string | null }>('SELECT min(at) AS at FROM option_snapshots_1m'))[0]?.at ?? null; return a === null ? null : Number(a); },
    // A minute's moment placed in its desk day: 17:30 IST is the next day's start (+5:30 to IST, +6:30 to roll at 17:30).
    count: async (a, b) => (await marketRows<{ d: string; n: string }>(
      `SELECT ((at + 19800000 + 23400000) / 86400000) AS d, count(DISTINCT at) AS n FROM option_snapshots_1m WHERE at >= $1 AND at < $2 GROUP BY 1`,
      [a, b], b)).map((x) => ({ d: Number(x.d), n: Number(x.n) })),
  });
}
// STUDY (9 Dec): each side's own reference-delta distance a minute at a time, for the live distance skip (DSKIP).
export const studySideDist = new Map<number, { c?: number; p?: number }>();
export const studyDskipStats = { n: 0, calls: 0, seen: 0, max: 0 };
export const studyDskipLoHits = { n: 0 };
const hmMin = (x: string) => Number(x.slice(0, 2)) * 60 + Number(x.slice(3, 5));
const dskipLo: [number, number, number, number][] | null = process.env.DSKIPLO ? (JSON.parse(process.env.DSKIPLO) as [string, string, number, number?][]).map(([a, b, v, f]) => [hmMin(a), hmMin(b), v, f ?? -Infinity]) : null;
// STUDY copy: DIST_MINUTE=1 -- every minute: the strikes either side of the reference delta (nearest expiry), interpolated.
async function readDistancesByMinute(from: string, to: string, ref: number): Promise<Map<number, number>> {
  // A day at a time (17:30 to 17:30): fifty days in one statement outlasted the pool's statement timeout.
  const out = new Map<number, number>();
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const day = new Date(t).toISOString().slice(0, 10);
    for (const [k, v] of await readDistancesOneDay(day, ref)) out.set(k, v);
  }
  return out;
}
async function readDistancesOneDay(day: string, ref: number): Promise<Map<number, number>> {
  const near = (side: 'lo' | 'hi') => marketRows<{ at: string; cp: string; strike: number; spot: number; delta: number }>(`
    WITH e AS (SELECT DISTINCT at, expiry, extract(epoch FROM to_timestamp(expiry, 'DDMMYY') + interval '12 hours') * 1000 AS ets FROM option_snapshots_1m WHERE at >= $1 AND at <= $2),
    n AS (SELECT at, min(ets) AS ets FROM e WHERE ets > at GROUP BY at),
    x AS (SELECT o.at, o.cp, o.strike, o.spot, o.delta FROM option_snapshots_1m o JOIN n ON n.at = o.at
          WHERE o.at >= $1 AND o.at <= $2 AND extract(epoch FROM to_timestamp(o.expiry, 'DDMMYY') + interval '12 hours') * 1000 = n.ets
            AND abs(o.delta) ${side === 'lo' ? '<= $3 AND abs(o.delta) > 0.001' : '> $3 AND abs(o.delta) < 0.7'} AND o.spot > 0)
    SELECT DISTINCT ON (at, cp) at, cp, strike, spot, delta FROM x ORDER BY at, cp, abs(delta) ${side === 'lo' ? 'DESC' : 'ASC'}`,
    [atIst(day, '17:30') - 86_400_000, atIst(day, '17:30'), ref], atIst(day, '17:30'));
  const lo = await near('lo'), hi = await near('hi');
  const hiBy = new Map(hi.map((r) => [`${r.at}|${r.cp}`, r]));
  const sums = new Map<number, number[]>();
  for (const a of lo) {
    const b = hiBy.get(`${a.at}|${a.cp}`); if (!b) continue;
    const d = refDistance([{ strike: Number(a.strike), delta: Number(a.delta), spot: Number(a.spot) }, { strike: Number(b.strike), delta: Number(b.delta), spot: Number(b.spot) }], ref);
    if (d === null) continue;
    const at = Number(a.at); (sums.get(at) ?? sums.set(at, []).get(at)!).push(d);
    { const sd = studySideDist.get(at) ?? {}; sd[a.cp === 'C' ? 'c' : 'p'] = d; studySideDist.set(at, sd); }
  }
  return new Map([...sums].map(([at, xs]) => [at, xs.reduce((n, x) => n + x, 0) / xs.length]));
}
const distCache = new Map<string, Promise<Map<number, number>>>();
async function readDistances(from: string, to: string, ref: number): Promise<Map<number, number>> {
  if (process.env.DIST_MINUTE === '1') { const k = `${from}|${to}|${ref}`; if (!distCache.has(k)) distCache.set(k, readDistancesByMinute(from, to, ref)); return distCache.get(k)!; }
  const r = await rows<{ at: string; cp: 'C' | 'P'; strike: number; spot: number; delta: number }>(`
    WITH s AS (
      SELECT at, expiry, cp, strike, spot, delta FROM option_snapshots_1m
      WHERE at >= $1 AND at <= $2 AND (at / 60000) % 30 = 0 AND abs(delta) BETWEEN 0.001 AND 0.7
    ), n AS (
      SELECT at, min(ets) AS e FROM (SELECT DISTINCT at, expiry, extract(epoch FROM to_timestamp(expiry, 'DDMMYY') + interval '12 hours') * 1000 AS ets FROM s) x
      WHERE ets > at GROUP BY at
    )
    SELECT s.at, s.cp, s.strike, s.spot, s.delta FROM s JOIN n ON n.at = s.at
    WHERE extract(epoch FROM to_timestamp(s.expiry, 'DDMMYY') + interval '12 hours') * 1000 = n.e`, [atIst(from, '07:00') - 86_400_000, atIst(to, '17:30')]);
  const by = new Map<string, { strike: number; delta: number; spot: number }[]>();
  for (const x of r) {
    const k = `${x.at}|${x.cp}`;
    const list = by.get(k) ?? []; list.push({ strike: Number(x.strike), delta: Number(x.delta), spot: Number(x.spot) }); by.set(k, list);
  }
  const sums = new Map<number, number[]>();
  for (const [k, list] of by) {
    const d = refDistance(list, ref);
    if (d === null) continue;
    const at = Number(k.split('|')[0]);
    (sums.get(at) ?? sums.set(at, []).get(at)!).push(d);
  }
  return new Map([...sums].map(([at, xs]) => [at, xs.reduce((a, x) => a + x, 0) / xs.length]));
}

// STUDY (11 Dec): z for a delta -- the standard normal point with (1 - delta) below it (bisection on an erf cdf).
const ncdf = (x: number) => { const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2); const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x / 2); return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y); };
export const studyDlvHits = { n: 0, moved: 0, skip: 0 };
export const zOfDelta = (d: number) => { let lo = -6, hi = 6; for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (ncdf(m) < 1 - d) lo = m; else hi = m; } return (lo + hi) / 2; };
export const studyMgwHits: Record<number, number> = {};
const against = (side: 'CE' | 'PE', m: number | null, pct: number) => m !== null && (side === 'PE' ? m <= -pct : m >= pct);
/** The entry guards as the live desk reads them (`MomentumGuard`): true holds the sale back. */
export function guardOf(g: MomentumGuard, f: Feeds): (at: number, side: 'CE' | 'PE') => boolean {
  const momentum = (at: number, side: 'CE' | 'PE'): boolean => {
    if (!g.on || (g.sides === 'ce' && side === 'PE')) return false;
    if (process.env.NOLA) {
      // As live (runner.ts `marketGuardWhy`, 26 Dec 2026): the perp now (`perpNowAt`) against the minute an hour / 15 minutes
      // before (`perpMinutesBefore`), the line read by the live rule's own code -- points, or a per cent of the price now.
      const now = perpNowAt(at);
      if (now === null) return false;
      const h = perpMinutesBefore(at, 60), q = perpMinutesBefore(at, 15);
      // STUDY (10 Dec, owner: "1h momentum block + 30m, 1h + 30m + 15m etc"): MGW = "min:pct,..." replaces the 15-minute
      // check with these windows (the 1h block stays); "none" = the 1h block alone.
      if (process.env.MGW) {
        if (marketGuardWhy({ ...g, q15: { ...g.q15, on: false }, iv: { ...g.iv, on: false } }, side, { perp: now, hourAgo: h, quarterAgo: null, ivNow: null, ivHourAgo: null }) !== null) return true;
        if (process.env.MGW === 'none') return false;
        for (const w of process.env.MGW.split(',')) {
          const [mn, pc] = w.split(':').map(Number); const b = perpMinutesBefore(at, mn!);
          if (b !== null && against(side, ((now - b) / b) * 100, pc!)) { studyMgwHits[mn!] = (studyMgwHits[mn!] ?? 0) + 1; return true; }
        }
        return false;
      }
      return marketGuardWhy({ ...g, iv: { ...g.iv, on: false } }, side, { perp: now, hourAgo: h, quarterAgo: q, ivNow: null, ivHourAgo: null }) !== null;
    }
    const m60 = f.move(at, 60);
    if (g.unit === 'pct') { if (against(side, m60, g.pct)) return true; }
    else { const now = f.px(at), then = f.px(at - 3_600_000); if (now !== null && then !== null && (side === 'PE' ? then - now >= g.pts : now - then >= g.pts)) return true; }
    return g.q15.on && against(side, f.move(at, 15), g.q15.pct);
  };
  // Each leaves its own word for the Replay screen's reason count (`noteSkip`): the IV spike guard, else the momentum guard.
  return (at, side) => {
    if (g.iv.on && !process.env.IVGOFF) { const v = f.ivMove(at, 60); if (v !== null && v >= g.iv.pts / 100 - 1e-9) return noteSkip('iv-spike'); }
    return momentum(at, side) && noteSkip('momentum');
  };
}

/** The session's limit in USD on a day: rupees as they are, a per cent of the margin at most open at the session's start. */
function sessionFor(a: ReplayAccount, lots: number, f: Feeds) {
  return (day: string) => {
    const r = a.session;
    if (!r) return null;
    const from = atIst(day, r.from), to = atIst(day, r.to);
    const spot = f.px(from);
    const limitUsd = r.unit === 'inr' ? r.limit / USDINR
      : spot ? (r.limit / 100) * a.maxOpen * fundsRequiredPerContract({ spot, premium: 0, leverage: DEFAULT_LEVERAGE }) * lots : null;
    return limitUsd ? { from, to, limitUsd } : null;
  };
}

/** Play the run. `progress` hears each account as it starts. */
export type StudyRule = (x: { now: number; hourAgo: number | null; at07: number | null; t: number }) => boolean | CatKey | null;
// STUDY copy (30 Nov 2026, "delta 0.14, premium at most 45 / 40-50"): the premium cap held by the distance rule's move too, as live.
let studyCap: number | null = null;
export const setStudyCap = (v: number | null) => { studyCap = v; };
// STUDY copy (6 Dec 2026, "max spread 30 vs 15"): MAXSPREAD=0.15 -> a sale is skipped when its strike's (ask-bid)/mid at the entry minute is wider.
const studyMaxSpread = process.env.MAXSPREAD ? Number(process.env.MAXSPREAD) : null;
export const studySpread = { skips: 0, seen: 0 };
const spreadWide = (row: BoardRow): boolean => { if (studyMaxSpread === null) return false; studySpread.seen++; const b = row.bid ?? 0, k = row.ask ?? 0; const mid = (b + k) / 2; const w = !(k > b) || !(mid > 0) ? false : (k - b) / mid > studyMaxSpread + 1e-12; if (w) studySpread.skips++; return w; };
// STUDY copy (4 Dec 2026, owner: "4 accounts, max premium 75 / 100 / 60 / 50: the delta or σ strike paying at most that is sold; over
// it, the nearest strike further out paying the cap or less (and the floor or more); none: skipped"): after every other strike rule.
let studyPremCap: number | null = null;
export const studyPremCapHits = { moved: 0, skip: 0 };
export const setStudyPremCap = (v: number | null) => { studyPremCap = v; studyPremCapHits.moved = 0; studyPremCapHits.skip = 0; };
let studyOnlyLower = false;
export const setStudyOnlyLower = (v: boolean) => { studyOnlyLower = v; };
let studyRule: StudyRule | null = null;
export const setStudyRule = (r: StudyRule | null) => { studyRule = r; };
const dumpRows: string[] = [];
let studyCascade: { stops: Map<string, number[]>; pct: number; winMin: number } | null = null;
export const studyCascadeHits = { n: 0 };
let studySigma: { k: number; mode: 'pure' | 'floor'; kPm?: number; pmFrom?: string } | null = null;
export const studySigmaStats = { n: 0, moved: 0, skip: 0, needSum: 0 };
let studyFlipOn = false;
// STUDY copy (3 Dec 2026, owner: "σ -- where one side has none, take delta 0.05 to 0.10"): where σ finds no strike past it paying
// the floor, the same side's strike nearest under this delta that pays it, instead of no sale.
let studySigmaFallback: number | null = null;
export const studySigmaFallbackHits = { n: 0 };
export const setStudySigmaFallback = (d: number | null) => { studySigmaFallback = d; studySigmaFallbackHits.n = 0; };
// 3 Dec 2026 15:10 (owner: "from 13:00 the fallback 0.09 to 0.05, σ 1.9 and 2"): from `from` (IST) the fallback delta is
// `fb` instead (null: none -- the side is skipped as live).
let studySigmaFallbackPm: { from: string; fb: number | null } | null = null;
export const setStudySigmaFallbackPm = (d: { from: string; fb: number | null } | null) => { studySigmaFallbackPm = d; };
// 3 Dec 2026 15:25 (owner: "every half hour find the best fallback, 0.11 to 0.05"): a schedule -- from each time (IST, sorted)
// the fallback delta given (null: none). Overrides the two above when set.
let studySigmaFallbackSched: [string, number | null][] | null = null;
export const setStudySigmaFallbackSched = (d: [string, number | null][] | null) => { studySigmaFallbackSched = d; };
// STUDY copy (3 Dec 2026, owner: "σ 2.0 / 1.9 -- PE only floor 9, 8, 7, 6"): the least bid σ's strike must pay, by side (absent: the floor).
let studySideFloor: { CE?: number; PE?: number } | null = null;
export const setStudySideFloor = (x: typeof studySideFloor) => { studySideFloor = x; };
// STUDY copy (4 Dec 2026, owner: "every signal: CE / PE premium at the delta -- the side paying more: delta -x, the side paying
// less: +y"): after the distance rule, the sold side's bid against the other side's at the same target delta; higher -> the
// target minus `hi`, lower -> plus `lo`; the strike re-picked as the live rule picks (largest delta at or under, bid over the
// floor). None there: the strike kept.
let studyTilt: { hi: number; lo: number; ratio?: number; from?: string; to?: string; skip?: boolean; match?: number; norm?: boolean; lowest?: boolean; gap?: [string, string] } | null = null;
// 7 Dec (owner: "session based A/B/C"): ABC is one rule or a list, each with its own IST window (`from` incl., `to` excl.) and
// bands (A: aLo <= d < aHi, default 3-4%; B: d < bAt, default 1%; C: d >= c, true = 4%); the first rule whose window holds applies.
type AbcRule = { a?: number; b?: number; bLo?: number; c?: boolean | number; from?: string; to?: string | null; aLo?: number; aHi?: number; bAt?: number };
const studyMvSkip: { premOver?: number; imbUnder?: number; zOver?: number; ratioUnder?: number; oiOver?: number; oiMin?: number } | null = process.env.MVSKIP ? JSON.parse(process.env.MVSKIP) : null;
export const studyMvSkipHits = { n: 0 };
/** The BTC-level delta's sales (the app replay): `n` read a cell other than the strategy's own, `moved` sold another strike for it. */
export const studyLevelHits = { n: 0, moved: 0 };
const studySlow: { pct: number; minutes: number; nearPct: number; from: string; to?: string | null; vwap?: boolean } | null = process.env.SLOWX ? JSON.parse(process.env.SLOWX) : null;
export const studySlowHits = { n: 0 };
/**
 * The app's replay worker (15 Dec 2026): every trade of a run, kept when asked (`keepReplayTrades`), and which BTC-move
 * exits the slow test made (the engine books both as 'btc-move'), so the screen can count them apart.
 */
const slowMarks = new Set<string>();
let keptTrades: { key: string; day: string; t: BtTrade; slow: boolean }[] | null = null;
/** The worker's skips the engine has no rule for (flow skip, wipe-out skip): true = no sale on that side at that moment. */
let replayBlock: ((key: string, at: number, side: 'CE' | 'PE') => boolean) | null = null;
export function setReplayBlock(f: ((key: string, at: number, side: 'CE' | 'PE') => boolean) | null): void { replayBlock = f; }
export function keepReplayTrades(into: { key: string; day: string; t: BtTrade; slow: boolean }[] | null): void { keptTrades = into; slowMarks.clear(); }
// STUDY copy (8 Dec 2026, owner: "① 1.0% + ② full replay"): NSKIP = {from, to, near, trend} -- skip a sale in [from, to) IST whose
// own strike is within `near`% of BTC; and (any time) skip a sale while BTC has moved >= `trend`% toward that side over 240 min.
const studyNs: { from?: string; to?: string | null; near?: number; trend?: number; trendMin?: number; trendFrom?: string; away?: number; awaySide?: 'CE' | 'PE' } | null = process.env.NSKIP ? JSON.parse(process.env.NSKIP) : null;
export const studyNsHits = { near: 0, trend: 0 };
// STUDY copy (9 Dec 2026, owner: "below distance, above distance skip, entry hour based from 7"): DBAND = [{from, to, min?, max?}] --
// in [from, to) IST skip a sale whose own strike is nearer than `min`% or at/over `max`% from BTC. First matching row applies.
const studyDband: { from: string; to?: string | null; min?: number; max?: number }[] | null = process.env.DBAND ? JSON.parse(process.env.DBAND) : null;
export const studyDbandHits = { lo: 0, hi: 0 };
const studyAbcRules: AbcRule[] | null = process.env.ABC ? ((x: AbcRule | AbcRule[]) => (Array.isArray(x) ? x : [x]))(JSON.parse(process.env.ABC)) : null;
const studyAbc = studyAbcRules;
const studyMxPx: [number, number][] | null = process.env.MXPX ? JSON.parse(process.env.MXPX) : null;
export const studyAbcStats = { n: 0, noDist: 0, a: 0, b: 0, c: 0, none: 0 };
export const studyTiltStats = { n: 0, high: 0, low: 0, moved: 0, none: 0 };
export const setStudyTilt = (x: typeof studyTilt) => { studyTilt = x; studyTiltStats.n = 0; studyTiltStats.high = 0; studyTiltStats.low = 0; studyTiltStats.moved = 0; studyTiltStats.none = 0; };
export const setStudyFlipOn = (v: boolean) => { studyFlipOn = v; };
export const setStudySigma = (x: typeof studySigma) => { studySigma = x; studySigmaStats.n = 0; studySigmaStats.moved = 0; studySigmaStats.skip = 0; studySigmaStats.needSum = 0; };
let studySpeed: ((at: number, side: 'CE' | 'PE', f: Feeds) => boolean) | null = null;
export const setStudySpeed = (g: typeof studySpeed) => { studySpeed = g; };
export const setStudyCascade = (c: typeof studyCascade) => { studyCascade = c; studyCascadeHits.n = 0; };
export async function runReplay(ask: ReplayAsk, progress: (p: ReplayProgress) => void = () => {}): Promise<ReplayResult> {
  const t0 = Date.now();
  const s = ask.settings;
  progress({ step: 'reading the market', done: 0, of: s.accounts.filter((a) => a.on).length + 1 });
  const [f, dist, coverage] = await Promise.all([readFeeds(s.from, s.to), readDistances(s.from, s.to, s.distance.refDelta), readCoverage(s.from, s.to)]);
  /*
   * STUDY copy (13 Dec 2026, owner: "perp SL min fixed vena -- 0.14 distance, IV, ATR or market based, every minute every signal"):
   * features of the market at a signal, and SLDYN = { by, k: {tf: k}, s, how, floor, cap } -> the perp SL min for that signal.
   *   d14 = own side's 0.14-delta strike distance (pts); iv = BTC x ATM IV x sqrt(tf / year) (pts); atr = 14 bars of the tf, mean
   *   bar range of the 1-min prices (pts); rv = 60-min realised vol of 1-min moves x sqrt(tf) (pts); pct = BTC price / 100 (pts per %).
   *   how: replace (default) | max (never under the strategy's own) | min (never over it). zero = no minimum at all.
   */
  const TFMIN: Record<string, number> = { '3m': 3, '5m': 5, '10m': 10, '15m': 15, '30m': 30, '1h': 60, '2h': 120, '4h': 240, chain: 5 };
  const pxM = (m: number) => f.px(m);
  const atrC = new Map<string, number | null>();
  const featAt = (at: number, key: string, dir: number) => {
    const m = Math.floor(at / 60_000) * 60_000, tf = TFMIN[key] ?? 5, sp = f.px(at);
    let sd: { c?: number; p?: number } | undefined; for (let k = 0; k <= 3 && !sd; k++) sd = studySideDist.get(m - k * 60_000);
    const dpct = sd ? (dir === 1 ? sd.p : sd.c) : undefined;
    const d14 = sp && dpct !== undefined ? sp * dpct / 100 : null;
    const ivv = f.iv ? f.iv(at) : null;
    const iv = sp && ivv ? sp * ivv * Math.sqrt(tf / 525_600) : null;
    const ak = `${m}|${tf}`;
    let atr = atrC.get(ak);
    if (atr === undefined) {
      const end = Math.floor(m / (tf * 60_000)) * tf * 60_000; let sum = 0, n = 0;
      for (let b = 1; b <= 14; b++) { let hi = -Infinity, lo = Infinity; const prev = pxM(end - b * tf * 60_000 - 60_000);
        for (let t = end - b * tf * 60_000; t < end - (b - 1) * tf * 60_000; t += 60_000) { const p = pxM(t); if (p) { if (p > hi) hi = p; if (p < lo) lo = p; } }
        if (hi > -Infinity) { if (prev) { hi = Math.max(hi, prev); lo = Math.min(lo, prev); } sum += hi - lo; n++; } }
      atr = n >= 10 ? sum / n : null; atrC.set(ak, atr);
    }
    let rv: number | null = null;
    { const xs: number[] = []; let p0 = pxM(m - 60 * 60_000); for (let t = m - 59 * 60_000; t <= m; t += 60_000) { const p = pxM(t); if (p && p0) xs.push(Math.log(p / p0)); p0 = p; }
      if (xs.length >= 40 && sp) { const mu = xs.reduce((a, b) => a + b, 0) / xs.length; rv = sp * Math.sqrt(xs.reduce((a, b) => a + (b - mu) ** 2, 0) / (xs.length - 1)) * Math.sqrt(tf); } }
    return { d14, iv, atr, rv, pct: sp ? sp / 100 : null };
  };
  const sdyn = process.env.SLDYN ? JSON.parse(process.env.SLDYN) as { by: string; k?: Record<string, number>; s?: number; how?: string; floor?: number; cap?: number; flat?: number } : null;
  if (sdyn) setStudySlMin((sig: any, key: string, own: number) => {
    if (sdyn.by === 'zero') return 0;
    if (sdyn.by === 'flat') return sdyn.flat ?? own;
    const ft = (featAt(sig.filledAt, key, sig.dir) as any)[sdyn.by] as number | null;
    const k = ((sdyn as any).ka?.[process.env.ACC ?? ''] ?? sdyn.k)?.[key]; if (ft === null || ft === undefined || k === undefined) { studySlMinStats.own++; return own; }
    let need = ft * k * (sdyn.s ?? 1);
    if (sdyn.floor !== undefined) need = Math.max(need, sdyn.floor);
    if (sdyn.cap !== undefined) need = Math.min(need, sdyn.cap);
    return sdyn.how === 'max' ? Math.max(own, need) : sdyn.how === 'min' ? Math.min(own, need) : need;
  });
  const STEP = process.env.DIST_MINUTE === '1' ? 60_000 : HALF;
  const catAt0 = (t: number) => catOf(dist.get(Math.floor(t / STEP) * STEP) ?? null);
  // STUDY copy: a rule of its own over the minute distances (`setStudyRule`): 'c1' where it holds, 'c5' elsewhere.
  const catAt = (t: number): CatKey | null => {
    if (!studyRule) return catAt0(t);
    const m = Math.floor(t / STEP) * STEP;
    const now = dist.get(m); if (now === undefined) return null;
    const day = new Date(m + IST + 23_400_000).toISOString().slice(0, 10);
    const r = studyRule({ now, hourAgo: dist.get(m - 3_600_000) ?? null, at07: dist.get(atIst(day, '07:00')) ?? null, t });
    return r === true ? 'c1' : r === false || r === null ? 'c5' : r;
  };
  const cats = s.distance.on ? s.distance.cats : null;

  const days = new Map<string, ReplayDay>();
  const dayOf = (day: string): ReplayDay => {
    let d = days.get(day);
    if (!d) {
      const dd: Record<string, number | null> = {};
      for (let m = atIst(day, '07:00'); m <= atIst(day, '17:00'); m += HALF) { const v = dist.get(m); dd[slotLabel(m)] = v === undefined ? null : Math.round(v * 100) / 100; }
      d = { day, dist: dd, cat07: catOf(dd['07:00']), acc: {}, all: money() };
      days.set(day, d);
    }
    return d;
  };
  const catTally = Object.fromEntries(DIST_CATS.map((c) => [c.key, { ...money(), halfHours: 0, acc: {} as Record<string, ReplayMoney> }])) as Record<CatKey, ReplayCat>;
  const totals = { acc: {} as Record<string, ReplayMoney>, all: money() };
  const premTally: Record<string, ReplayMoney> = {};
  const jumpList: Record<string, unknown>[] = [];
  const methTally: Record<string, { n: number; w: number; net: number; sl: number; j: number }> = {};
  const slotTally: Record<string, number> = {};
  const peakTally: Record<string, { pos: number; lots: number; marginUsd: number; day: string }> = {};
  // STUDY copy (2 Dec 2026, "delta every half hour"): profit / loss / trades by the half hour sold in, all days together.
  const slotPL: Record<string, { p: number; l: number; n: number; sl: number }> = {};
  const dayStat: Record<string, { n: number; entrySum: number; stopSum: number; stopN: number; slN: number; slPctSum: number; big: number }> = {};

  const on = s.accounts.filter((a) => a.on);
  for (const [i, a] of on.entries()) {
    progress({ step: `account ${a.name ?? a.id}`, done: i + 1, of: on.length + 1 });
    const snap = ask.snapshot.accounts.find((x) => x.id === a.id);
    if (!snap) continue;
    const key = String(a.id);
    const strategies = strategiesFor(snap.strategies, s, a);
    const lots = (() => { const l = strategies.filter((x) => x.enabled).map((x) => Number(x.config.lots)).filter((n) => n > 0); return l.length ? l.reduce((n, x) => n + x, 0) / l.length : 1; })();
    const session = sessionFor(a, lots, f);
    const floor = s.minPremium;
    const floorAt = (at: number) => studyFloorOf(at, floor);
    /*
     * The distance rule's delta (owner, 26 Dec 2026: "replay bugs fix best pratice and i want perfect calcultion"): handed to
     * the pick (`deltaAt`, below), as the runner sets the strategy's delta to it before it picks -- the strike nearest the
     * money at or under it, refused when that one pays under the floor, and the forward past a full strike picked with it
     * too. It was laid on after the pick and the forward, as the strike nearest under the delta that paid the floor, and
     * the pick kept where none did: on 26 Dec at 15:15 the desk's zone delta 0.08 found CE 49600 at $2.1 and sold nothing
     * (under the $9 floor); the replay kept the weekend 0.09 pick, CE 49400 at $10 -- 56 sales, all stopped at 16:25, -₹703.
     * The old way stays for the studies that shape it (`setStudyOnlyLower`, `setStudyCap`) only.
     */
    const relocate0 = cats && (studyOnlyLower || studyCap !== null) ? (at: number, _side: 'CE' | 'PE', row: BoardRow, reading: readonly BoardRow[]) => {
      const c = catAt(at); const want = c ? cats[c].delta : null;
      if (want === null || want === undefined) return null;
      if (studyOnlyLower && row.delta !== null && Math.abs(row.delta) <= want + 1e-9) return null;
      let best: BoardRow | null = null;
      for (const r of reading) {
        if (r.cp !== row.cp || r.delta === null || !((r.bid ?? 0) >= floorAt(at)) || !((r.ask ?? 0) > 0)) continue;
        if (studyCap !== null && !((r.bid ?? Infinity) <= studyCap)) continue;
        const d = Math.abs(r.delta);
        if (d <= want + 1e-9 && (!best || d > Math.abs(best.delta!))) best = r;
      }
      return best && best.strike !== row.strike ? best : null;
    } : undefined;
    // STUDY copy (2 Dec 2026, "Rule 1: sigma distance"): after the live distance rule, the strike held at least k x the
    // expected move away (spot x ATM IV x sqrt(time to the 17:30 expiry)) -- 'floor': moved out only when nearer than
    // that; 'pure': always the nearest strike at or past it. None there with a bid over the floor: not sold.
    const relocate = (relocate0 || studySigma) ? (at: number, side: 'CE' | 'PE', row: BoardRow, reading: readonly BoardRow[]) => {
      const r0 = relocate0 ? relocate0(at, side, row, reading) : null;
      if (!studySigma) return r0;
      const base = r0 ?? row; const spot = base.spot;
      if (spot === null || !(spot > 0)) return r0;
      let atm: BoardRow | null = null;
      for (const r of reading) if (r.cp === base.cp && (r.iv ?? 0) > 0 && (!atm || Math.abs(r.strike - spot) < Math.abs(atm.strike - spot))) atm = r;
      if (!atm) return r0;
      const ist = at + 19_800_000; const d0 = ist - (ist % 86_400_000); let ex = d0 + 17.5 * 3_600_000; if (ist >= ex) ex += 86_400_000;
      const years = Math.max(ex - ist, 15 * 60_000) / (365 * 86_400_000);
      // After `pmFrom` (IST) a k of its own (`kPm`), where set.
      const hmNow = (() => { const m = Math.floor((((at + 19_800_000) % 86_400_000) + 86_400_000) % 86_400_000 / 60_000); return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; })();
      // STUDY (11 Dec, owner: "btc perp point vachu delta choose -- run pani solu"): FORMULA -- k = z(delta wanted now), the delta
      // the live pick would use (the distance rule's category delta, else the account's schedule); FPE stretches the put side.
      const kNow = process.env.FORMULA ? (() => {
        const c = cats ? catAt(at) : null; const cw = c && cats ? cats[c].delta : null;
        const want = cw ?? accDeltaAt(at);
        return zOfDelta(want) * (base.cp === 'P' ? Number(process.env.FPE ?? '1') : Number(process.env.FCE ?? '1'));
      })() : studySigma.kPm !== undefined && hmNow >= (studySigma.pmFrom ?? '13:00') ? studySigma.kPm : studySigma.k;
      if (process.env.FWIN === 'am' && hmNow >= '13:00') return r0;
      if (process.env.FWIN === 'pm' && hmNow < '13:00') return r0;
      const need = kNow * spot * atm.iv! * Math.sqrt(years);
      studySigmaStats.n++; studySigmaStats.needSum += need / spot * 100;
      if (studySigma.mode === 'floor' && Math.abs(base.strike - spot) >= need - 1e-9) return r0;
      let best: BoardRow | null = null;
      for (const r of reading) {
        if (r.cp !== base.cp || !((r.bid ?? 0) >= (studySideFloor?.[base.cp === 'C' ? 'CE' : 'PE'] ?? floorAt(at))) || !((r.ask ?? 0) > 0)) continue;
        if (base.cp === 'C' ? r.strike <= spot : r.strike >= spot) continue;
        const dd = Math.abs(r.strike - spot);
        if (dd >= need - 1e-9 && (!best || dd < Math.abs(best.strike - spot))) best = r;
      }
      const fbNow = studySigmaFallbackSched
        ? studySigmaFallbackSched.reduce<number | null>((acc, [from, fb]) => (hmNow >= from ? fb : acc), null)
        : studySigmaFallbackPm && hmNow >= studySigmaFallbackPm.from ? studySigmaFallbackPm.fb : studySigmaFallback;
      if (!best && fbNow !== null) {
        for (const r of reading) {
          if (r.cp !== base.cp || r.delta === null || !((r.bid ?? 0) >= (studySideFloor?.[base.cp === 'C' ? 'CE' : 'PE'] ?? floorAt(at))) || !((r.ask ?? 0) > 0)) continue;
          const d = Math.abs(r.delta);
          if (d <= fbNow + 1e-9 && (!best || d > Math.abs(best.delta!))) best = r;
        }
        if (best) studySigmaFallbackHits.n++;
      }
      // FPICK (11 Dec study): far = the further of the formula strike and the live pick; near = the nearer; amnear-pmfar = near
      // before 13:00, far from 13:00. No formula strike: the live pick stands (not a skip) for these.
      { const fp = process.env.FPICK === 'amnear-pmfar' ? (hmNow < '13:00' ? 'near' : 'far') : process.env.FPICK;
        if (fp === 'far' || fp === 'near') {
          if (!best) return r0;
          const db = Math.abs(best.strike - spot), d0 = Math.abs(base.strike - spot);
          if (fp === 'far' ? db <= d0 : db >= d0) return r0;
        } }
      if (!best) { studySigmaStats.skip++; return 'skip'; }
      if (best.strike !== base.strike) studySigmaStats.moved++;
      return best.strike !== row.strike ? best : null;
    } : undefined;
    // STUDY copy (3 Dec 2026, owner: "σ 2.0 one side's premium low -- take the opposite side"): where σ finds no strike paying
    // the floor on the signal's side, the other side's nearest strike at or past σ that pays it (`setStudyFlipOn`).
    setStudyFlip(studyFlipOn && studySigma ? (at, side, reading) => {
      const cp2 = side === 'CE' ? 'P' : 'C';
      const spot = reading.find((r) => r.spot !== null)?.spot ?? null; if (spot === null || !(spot > 0)) return null;
      let atm: BoardRow | null = null;
      for (const r of reading) if (r.cp === cp2 && (r.iv ?? 0) > 0 && (!atm || Math.abs(r.strike - spot) < Math.abs(atm.strike - spot))) atm = r;
      if (!atm) return null;
      const ist = at + 19_800_000; const d0 = ist - (ist % 86_400_000); let ex = d0 + 17.5 * 3_600_000; if (ist >= ex) ex += 86_400_000;
      const need = studySigma!.k * spot * atm.iv! * Math.sqrt(Math.max(ex - ist, 15 * 60_000) / (365 * 86_400_000));
      let best: BoardRow | null = null;
      for (const r of reading) {
        if (r.cp !== cp2 || !((r.bid ?? 0) >= (studySideFloor?.[cp2 === 'C' ? 'CE' : 'PE'] ?? floorAt(at))) || !((r.ask ?? 0) > 0)) continue;
        if (cp2 === 'C' ? r.strike <= spot : r.strike >= spot) continue;
        const dd = Math.abs(r.strike - spot);
        if (dd >= need - 1e-9 && (!best || dd < Math.abs(best.strike - spot))) best = r;
      }
      return best;
    } : null);
    const relocateCapped = studyPremCap === null ? relocate : (at: number, side: 'CE' | 'PE', row: BoardRow, reading: readonly BoardRow[]) => {
      const r = relocate ? relocate(at, side, row, reading) : null;
      if (r === 'skip') return 'skip';
      const base = r ?? row; const cap = studyPremCap!;
      if (!((base.bid ?? 0) > cap)) return r;
      let best: BoardRow | null = null;
      for (const x of reading) {
        if (x.cp !== base.cp || !((x.ask ?? 0) > 0)) continue;
        if (base.cp === 'C' ? x.strike <= base.strike : x.strike >= base.strike) continue;
        const b = x.bid ?? 0; if (!(b <= cap) || !(b >= floorAt(at))) continue;
        if (!best || Math.abs(x.strike - base.strike) < Math.abs(best.strike - base.strike)) best = x;
      }
      if (!best) { studyPremCapHits.skip++; return 'skip'; }
      studyPremCapHits.moved++; return best;
    };
    const accDeltaAt = (at: number) => {
      const m = Math.floor((((at + 19_800_000) % 86_400_000) + 86_400_000) % 86_400_000 / 60_000);
      const hmNow = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
      let v = a.delta.start; for (const st of [...a.delta.steps].sort((x, y) => x.at.localeCompare(y.at))) if (hmNow >= st.at) v = st.value; return v;
    };
    const pickAt = (reading: readonly BoardRow[], cp: 'C' | 'P', want: number, at: number) => {
      let best: BoardRow | null = null;
      for (const r of reading) {
        if (r.cp !== cp || r.delta === null || !((r.bid ?? 0) >= floorAt(at)) || !((r.ask ?? 0) > 0)) continue;
        const d = Math.abs(r.delta);
        if (d <= want + 1e-9 && (!best || d > Math.abs(best.delta!))) best = r;
      }
      return best;
    };
    const relocateTilt = studyTilt === null ? relocateCapped : (at: number, side: 'CE' | 'PE', row: BoardRow, reading: readonly BoardRow[]) => {
      const r = relocateCapped ? relocateCapped(at, side, row, reading) : null;
      if (r === 'skip') return 'skip';
      const base = r ?? row; const t = studyTilt!;
      const c = cats ? catAt(at) : null; const catD = c ? cats![c].delta : null;
      const target = r && catD !== null && catD !== undefined ? catD : accDeltaAt(at);
      const opp = pickAt(reading, base.cp === 'C' ? 'P' : 'C', target, at);
      studyTiltStats.n++;
      if (!opp || base.bid === null || opp.bid === null || base.bid === opp.bid) return r;
      { const m = Math.floor((((at + 19_800_000) % 86_400_000) + 86_400_000) % 86_400_000 / 60_000);
        const hmNow = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
        if ((t.from && hmNow < t.from) || (t.to && hmNow >= t.to)) return r;
        if (t.gap && hmNow >= t.gap[0] && hmNow < t.gap[1]) return r; }
      // norm: premium per unit of delta (bid / |delta|) compared, so the strike grid's uneven deltas drop out.
      const vb = t.norm && base.delta ? base.bid / Math.abs(base.delta) : base.bid, vo = t.norm && opp.delta ? opp.bid / Math.abs(opp.delta) : opp.bid;
      if (t.ratio && Math.max(vb, vo) / Math.max(1e-9, Math.min(vb, vo)) < t.ratio) return r;
      const hi = vb > vo; if (hi) studyTiltStats.high++; else studyTiltStats.low++;
      if (hi && t.skip) { studyTiltStats.moved++; return 'skip'; }
      // lowest: the sold side moved to its furthest strike still paying the floor (the lowest delta sellable).
      if (hi && t.lowest) {
        let lp: BoardRow | null = null;
        for (const x of reading) {
          if (x.cp !== base.cp || x.delta === null || !((x.ask ?? 0) > 0) || !((x.bid ?? 0) >= floorAt(at))) continue;
          if (!lp || Math.abs(x.delta) < Math.abs(lp.delta!)) lp = x;
        }
        if (!lp) { studyTiltStats.none++; return r; }
        if (lp.strike !== base.strike) studyTiltStats.moved++;
        return lp.strike !== row.strike ? lp : (r ? row : null);
      }
      if (!hi && t.lowest) return r;
      // match: the sold side moved out to the nearest strike whose bid is at most match x the other side's (and pays the floor).
      if (t.match !== undefined) {
        if (!hi) return r;
        let mp: BoardRow | null = null;
        for (const x of reading) {
          if (x.cp !== base.cp || !((x.ask ?? 0) > 0) || !((x.bid ?? 0) >= floorAt(at))) continue;
          if (base.cp === 'C' ? x.strike <= base.strike : x.strike >= base.strike) continue;
          if (!((x.bid ?? 0) <= opp.bid * t.match)) continue;
          if (!mp || Math.abs(x.strike - base.strike) < Math.abs(mp.strike - base.strike)) mp = x;
        }
        if (!mp) { studyTiltStats.none++; return r; }
        studyTiltStats.moved++; return mp;
      }
      const want = Math.round((target + (hi ? -t.hi : t.lo)) * 1000) / 1000;
      if (Math.abs(want - target) < 1e-9) return r;
      const np = pickAt(reading, base.cp, want, at);
      if (!np) { studyTiltStats.none++; return r; }
      if (np.strike !== base.strike) studyTiltStats.moved++;
      return np.strike !== row.strike ? np : (r ? row : null);
    };
    // STUDY copy (7 Dec 2026, owner: "3%-4% delta -1/-2 = A, below 1% -1/-2 = B, above 4% skip = C, all combos"): the sold side's
    // own 0.14-delta distance from this reading; A (3% <= d < 4%) and B (d < 1%) sell the target delta (the distance rule's, else the
    // account's) lowered by ABC.a / ABC.b; C (d >= 4%) sells nothing. No strike paying the floor at the lower delta: not sold.
    const relocateAbc = !studyAbc ? relocateTilt : (at: number, side: 'CE' | 'PE', row: BoardRow, reading: readonly BoardRow[]) => {
      const r = relocateTilt ? relocateTilt(at, side, row, reading) : null;
      if (r === 'skip') return 'skip';
      const base = r ?? row;
      const hmAbc = (() => { const mm = Math.floor((((at + 19_800_000) % 86_400_000) + 86_400_000) % 86_400_000 / 60_000); return `${String(Math.floor(mm / 60)).padStart(2, '0')}:${String(mm % 60).padStart(2, '0')}`; })();
      const x = studyAbcRules!.find((q) => (!q.from || hmAbc >= q.from) && (!q.to || hmAbc < q.to));
      if (!x) return r;
      const d = refDistance(reading.filter((q) => q.cp === base.cp && q.delta !== null && q.spot !== null && q.spot > 0).map((q) => ({ strike: q.strike, delta: q.delta!, spot: q.spot! })), 0.14);
      studyAbcStats.n++;
      if (d === null) { studyAbcStats.noDist++; return r; }
      // C: no sale at 4% or more (c: true), or at the given distance (c: 3.5 = D, c: 3 = E -- owner 7 Dec).
      const cAt = x.c === true ? 4 : typeof x.c === 'number' ? x.c : null;
      if (cAt !== null && d >= cAt) { studyAbcStats.c++; return 'skip'; }
      const shift = x.a && d >= (x.aLo ?? 3) && d < (x.aHi ?? 4) ? x.a : x.b && d < (x.bAt ?? 1) && d >= (x.bLo ?? -1) ? x.b : 0;
      if (!shift) return r;
      const c = cats ? catAt(at) : null; const catD = c ? cats![c].delta : null;
      const target = r && catD !== null && catD !== undefined ? catD : accDeltaAt(at);
      const pick = pickAt(reading, base.cp, target - shift, at);
      if (d >= (x.aLo ?? 3)) studyAbcStats.a++; else studyAbcStats.b++;
      if (!pick) { studyAbcStats.none++; return 'skip'; }
      return pick.strike !== row.strike ? pick : null;
    };
    const relocateNs = !studyNs || studyNs.near === undefined ? relocateAbc : (at: number, side: 'CE' | 'PE', row: BoardRow, reading: readonly BoardRow[]) => {
      const r = relocateAbc ? relocateAbc(at, side, row, reading) : null;
      if (r === 'skip') return 'skip';
      const sold = (r ?? row) as BoardRow; const sp = f.px(at);
      const mm = Math.floor((((at + 19_800_000) % 86_400_000) + 86_400_000) % 86_400_000 / 60_000);
      const hm = `${String(Math.floor(mm / 60)).padStart(2, '0')}:${String(mm % 60).padStart(2, '0')}`;
      const inWin = (!studyNs.from || hm >= studyNs.from) && (!studyNs.to || hm < studyNs.to);
      if (inWin && sp && Math.abs(sold.strike - sp) / sp * 100 < studyNs.near!) { studyNsHits.near++; return 'skip'; }
      return r;
    };
    const relocateDb = !studyDband ? relocateNs : (at: number, side: 'CE' | 'PE', row: BoardRow, reading: readonly BoardRow[]) => {
      const r = relocateNs ? relocateNs(at, side, row, reading) : null;
      if (r === 'skip') return 'skip';
      const sold = (r ?? row) as BoardRow; const sp = f.px(at);
      const mm = Math.floor((((at + 19_800_000) % 86_400_000) + 86_400_000) % 86_400_000 / 60_000);
      const hm = `${String(Math.floor(mm / 60)).padStart(2, '0')}:${String(mm % 60).padStart(2, '0')}`;
      const b = studyDband.find((x) => hm >= x.from && (!x.to || hm < x.to));
      if (b && sp) {
        const d = Math.abs(sold.strike - sp) / sp * 100;
        if (b.min !== undefined && d < b.min) { studyDbandHits.lo++; return 'skip'; }
        if (b.max !== undefined && d >= b.max) { studyDbandHits.hi++; return 'skip'; }
      }
      return r;
    };
    // STUDY (11 Dec 2026, owner: "btc 42k 0.08, 45k 0.09, 50k 0.10, 55k 0.11, 60k 0.12, 65k 0.125, 70k 0.13"): target delta from the
    // BTC price level (the step at or below the price), applied as DLV.mode: am = before 13:00 only; all = all day; min = never above
    // the account's schedule; scale = the schedule x level/0.12 (down only). side tilts: tr = BTC 60-min move toward the side >= tr% ->
    // that side -td; rv = 60-min realised vol / ATM IV >= rv -> both sides -rd. Distance-rule minutes and earlier moves are left alone.
    const dlv = process.env.DLV ? JSON.parse(process.env.DLV) as { lv?: [number, number][]; mode?: string; tr?: number; td?: number; k14?: number[] } : null;
    // STUDY (13 Dec 2026): DLV.d30 = N -> the lv rows are "% below BTC's high of the last N days" (perp_snapshots spot), as the
    // live BTC-level delta reads it: the high read once per 10 minutes, under 5/6 of the window's days on record -> the schedule.
    let d30High: ((at: number) => number | null) | null = null;
    if (dlv && (dlv as any).d30) {
      const W = Number((dlv as any).d30) * 86_400_000, need = Math.ceil(Number((dlv as any).d30) * 5 / 6);
      const t0 = Date.parse(s.from + 'T00:00:00+05:30') - W - 2 * 86_400_000, t1 = Date.parse(s.to + 'T23:59:59+05:30');
      const pr = await rows<{ at: string; spot: number }>('SELECT at, spot FROM perp_snapshots WHERE at > $1 AND at <= $2 AND spot > 0 ORDER BY at', [t0, t1]);
      const A = pr.map((x) => Number(x.at)), P = pr.map((x) => Number(x.spot));
      const firstOver = (t: number) => { let lo = 0, hi = A.length; while (lo < hi) { const m = (lo + hi) >> 1; if (A[m]! > t) hi = m; else lo = m + 1; } return lo; };
      const hc = new Map<number, number | null>();
      d30High = (at: number) => {
        const b = Math.floor(at / 600_000); if (hc.has(b)) return hc.get(b)!;
        const i0 = firstOver(at - W), i1 = firstOver(at); let hiP = 0; const days = new Set<number>();
        for (let i = i0; i < i1; i++) { if (P[i]! > hiP) hiP = P[i]!; days.add(Math.floor(A[i]! / 86_400_000)); }
        const v = hiP > 0 && days.size >= need ? hiP : null; hc.set(b, v); return v;
      };
    }
    const relocateDl = !dlv ? relocateDb : (at: number, side: 'CE' | 'PE', row: BoardRow, reading: readonly BoardRow[]) => {
      const r = relocateDb ? relocateDb(at, side, row, reading) : null;
      if (r === 'skip' || r) return r;
      const c = cats ? catAt(at) : null; if (c && cats![c].delta !== null && cats![c].delta !== undefined) return r;
      const sp = f.px(at); if (!sp) return r;
      const acc = accDeltaAt(at);
      const mm = Math.floor((((at + 19_800_000) % 86_400_000) + 86_400_000) % 86_400_000 / 60_000);
      let want = acc;
      if (xLow && xLow.has(Math.floor(at / 60000) + '|' + side)) want = Math.min(want, xLowD);
      if ((dlv as any).xday) { const dk = new Date(at + 19_800_000).toISOString().slice(0, 10); const v = (dlv as any).xday[dk]; if (v) want = Math.min(want, mm < 13 * 60 ? v[0] : v[1]); }
      const lvKey = !d30High ? sp : (() => { const h = d30High(at); return h ? Math.max(0, Math.round((1 - sp / h) * 100 * 1e6) / 1e6) : null; })();
      if (d30High && lvKey === null) studyDlvHits.skip += 0;
      if (dlv.lv && lvKey !== null) {
        let L = (dlv.lv[0] as number[])[1]!; let Lpm = (dlv.lv[0] as number[])[2]; for (const e of dlv.lv as number[][]) if (lvKey >= e[0]!) { L = e[1]!; Lpm = e[2]; }
        const md = dlv.mode ?? 'min';
        if (md === 'am') want = mm < 13 * 60 ? L : acc;
        else if (md === 'all') want = L;
        else if (md === 'min') want = Math.min(acc, L);
        else if (md === 'scale') want = Math.min(acc, acc * L / 0.12);
        else if (md === 'max') want = Math.max(acc, L);
        else if (md === 'scale2') want = acc * L / 0.12;
        else if (md === 'ampm') want = Math.max(0.05, mm < 13 * 60 ? L : (Lpm ?? L));
        else if (md === 'ampmmin') want = Math.min(acc, Math.max(0.05, mm < 13 * 60 ? L : (Lpm ?? L)));
        else if (md === 'tpm') want = Math.max(0.05, mm < 13 * 60 ? L : L - 0.02);
        else if (md === 'ammax') want = mm < 13 * 60 ? Math.max(acc, L) : acc;
      }
      // rules (11 Dec fixed-delta study): first match wins, never above the account's delta. lt = BTC under; cp; d14min = this
      // side's own 0.14-delta distance (%) at least; from/to = IST window.
      if ((dlv as any).rules) {
        const hmR = `${String(Math.floor(mm / 60)).padStart(2, '0')}:${String(mm % 60).padStart(2, '0')}`;
        let d14: number | null | undefined;
        // sv = this side's 0.14-delta distance turned into a vol: d14 / (z(0.14) x sqrt(hours to 17:30 / 8760)); ses am = before 13:00 or after 17:30.
        const sesR = mm < 13 * 60 || mm >= 17 * 60 + 30 ? 'am' : 'pm';
        const hlR = (((17 * 60 + 30 - mm) % 1440 + 1440) % 1440 || 1440) / 60;
        for (const q of (dlv as any).rules as { lt?: number; cp?: string; d14min?: number; svmin?: number; svmax?: number; ses?: string; from?: string; to?: string; d: number }[]) {
          if (q.ses && q.ses !== sesR) continue;
          if (q.lt !== undefined && !(sp < q.lt)) continue;
          if (q.cp && q.cp !== row.cp) continue;
          if (q.from && hmR < q.from) continue;
          if (q.to && hmR >= q.to) continue;
          if (q.d14min !== undefined) {
            if (d14 === undefined) d14 = refDistance(reading.filter((x) => x.cp === row.cp && x.delta !== null && x.spot !== null && x.spot > 0).map((x) => ({ strike: x.strike, delta: x.delta!, spot: x.spot! })), 0.14);
            if (d14 === null || d14 < q.d14min) continue;
          }
          if (q.svmin !== undefined || q.svmax !== undefined) {
            if (d14 === undefined) d14 = refDistance(reading.filter((x) => x.cp === row.cp && x.delta !== null && x.spot !== null && x.spot > 0).map((x) => ({ strike: x.strike, delta: x.delta!, spot: x.spot! })), 0.14);
            if (d14 === null) continue;
            const sv = d14 / 100 / (1.0803 * Math.sqrt(hlR / 8760));
            if (q.svmin !== undefined && sv < q.svmin) continue;
            if (q.svmax !== undefined && !(sv < q.svmax)) continue;
          }
          want = Math.min(want, q.d); break;
        }
      }
      // IV bands (07:00-17:29 only): ivb = [[ivFrom, am, pm], ...] (IV as a fraction); a 0.99 cell = keep the schedule. ivlower = never above it.
      // ivd = IV change since 07:00 that day, in vol points: [[ptsFrom, add], ...] sorted ascending; the last row at or below wins.
      { const dx = dlv as any;
        if ((dx.ivb || dx.ivd) && mm >= 7 * 60 && mm < 17 * 60 + 30 && f.iv) {
          const v = f.iv(at);
          if (v !== null && dx.ivb) { let A: number | null = null, B: number | null = null; for (const e of dx.ivb as number[][]) if (v >= e[0]!) { A = e[1]!; B = e[2]!; }
            const w = mm < 13 * 60 ? A : B; if (w !== null && w < 0.99) want = dx.ivlower ? Math.min(want, w) : w; }
          if (v !== null && dx.ivd) { const ist = at + 19_800_000; const d07 = ist - (((ist % 86_400_000) + 86_400_000) % 86_400_000) + 7 * 3_600_000 - 19_800_000;
            const v0 = f.iv(d07); if (v0 !== null) { const ch = (v - v0) * 100; let add = 0; for (const e of dx.ivd as number[][]) if (ch >= e[0]!) add = e[1]!; want = Math.max(0.05, want + add); } }
        } }
      if (dlv.tr !== undefined) { const mv = f.move(at, 60); if (mv !== null && (row.cp === 'C' ? mv : -mv) >= dlv.tr) want -= (dlv.td ?? 0.02); }
      want = Math.round(want * 1000) / 1000;
      if (Math.abs(want - acc) < 1e-9) return r;
      studyDlvHits.n++;
      const np = pickAt(reading, row.cp, want, at);
      if (!np) { studyDlvHits.skip++; return 'skip'; }
      if (np.strike !== row.strike) studyDlvHits.moved++;
      return np.strike !== row.strike ? np : null;
    };
    /*
     * The BTC-level delta (owner, 15 Dec 2026: "on replay apply aakanum, off na apply aaka kudathu"): where the account has it
     * on, each sale's delta is the live rule's own pick (`btcLevelPick`) -- the row by how far BTC is under its high of the
     * last `windowDays` (read as `btcHighAt` reads it: the most perp spot over the window, once per 10 minutes, none under
     * 5/6 of its days on record), the cell by the time session, a blank cell or "lower only" keeping the strategy's own.
     * Where the distance rule fires it wins, as live. Off (or a weekend day, where the weekend delta wins): never read.
     */
    const lvl = a.level?.on ? a.level : null;
    let lvlHigh: ((at: number) => number | null) | null = null;
    if (lvl) {
      const W = lvl.windowDays * 86_400_000, need = highDaysNeeded(lvl.windowDays);
      const t0 = Date.parse(s.from + 'T00:00:00+05:30') - W - 2 * 86_400_000, t1 = Date.parse(s.to + 'T23:59:59+05:30');
      const pr = await rows<{ at: string; spot: number }>('SELECT at, spot FROM perp_snapshots WHERE at > $1 AND at <= $2 AND spot > 0 ORDER BY at', [t0, t1]);
      const A = pr.map((x) => Number(x.at)), P = pr.map((x) => Number(x.spot));
      const firstOver = (t: number) => { let lo = 0, hi = A.length; while (lo < hi) { const m = (lo + hi) >> 1; if (A[m]! > t) hi = m; else lo = m + 1; } return lo; };
      const hc = new Map<number, number | null>();
      lvlHigh = (at: number) => {
        const b = Math.floor(at / 600_000); if (hc.has(b)) return hc.get(b)!;
        const now = b * 600_000;   // live: the first read of the 10 minutes stands for them all
        let hiP = 0; const days = new Set<number>();
        for (let i = firstOver(now - W), i1 = firstOver(now); i < i1; i++) { if (P[i]! > hiP) hiP = P[i]!; days.add(Math.floor(A[i]! / 86_400_000)); }
        const v = hiP > 0 && days.size >= need ? hiP : null; hc.set(b, v); return v;
      };
    }
    /*
     * The delta the live desk sells at, in place of the strategy's own (runner.ts, `pickNow`): the BTC-level table's where it
     * is on, then the distance rule's where it fires, which wins. Handed to the pick (`DayPlan.deltaAt`), so the strike and
     * any forward past a full one are picked with it, and the floor refuses what the desk would refuse.
     */
    const distanceFires = !relocate0;
    const deltaAt = (cats && distanceFires) || lvl ? (at: number): number | null => {
      const c = cats ? catAt(at) : null; const want = c ? cats![c].delta : null;
      if (distanceFires && want !== null && want !== undefined) return want;
      // Where the distance rule fires (old way, studies) the table is not read, as live.
      if (!lvl || (want !== null && want !== undefined)) return null;
      const own = accDeltaAt(at);
      const mm = Math.floor((((at + 19_800_000) % 86_400_000) + 86_400_000) % 86_400_000 / 60_000);
      const p = btcLevelPick(lvl, f.px(at), lvlHigh!(at), mm, own);
      if (p.delta === null) return null;
      studyLevelHits.n++;
      if (Math.abs(p.delta - own) >= 1e-9) studyLevelHits.moved++;
      return p.delta;
    } : undefined;
    const relocateLv = relocateDl;
    const trades: { day: string; t: BtTrade }[] = [];
    const hits = new Map<string, number | null>();
    await liveCheckHere({
      from: s.from, to: s.to, now: ask.now, ...(ask.skipSchema ? { skipSchema: true } : {}),
      accounts: [{
        id: a.id, name: key, strategies,
        caps: { deskMax: a.maxOpen, cePct: a.cePct, pePct: a.pePct, strikePct: 100, strikeFixed: Math.min(48, a.strikeMax), strikeFull: a.strikeFull },
        extras: (day: string): AccountExtras => ({
          capSwap: a.capSwap.on ? a.capSwap : null,
          // STUDY copy (30 Nov 2026, "morning / afternoon signal swap"): `pm` -- the share from `split` (13:00) on.
          everySwap: a.everySwap.on ? { ...a.everySwap, pctAt: (t: number) => {
            const es = a.everySwap as typeof a.everySwap & { pm?: number; split?: string; steps?: { at: string; pct: number }[] };
            // STUDY copy (30 Nov 2026, "signal swap by time: 07:00 81%, 09:00 79%, ..."): `steps` -- the last step at or before t.
            const stepOwn = es.steps ? es.steps.filter((x) => atOrAfter(t, x.at)).pop()?.pct : undefined;
            const own = stepOwn ?? (es.pm !== undefined && atOrAfter(t, es.split ?? '13:00') ? es.pm : es.pct);
            const c = cats ? catAt(t) : null; return (c && cats ? cats[c].swap : null) ?? own;
          } } : null,
          ...(cats ? { strikeCapAt: (t: number) => { const c = catAt(t); const n = c ? cats[c].strikeMax : null; return n === null || n === undefined ? null : Math.min(48, n); } } : {}),
          session: session(day), soft: a.soft,
          // The burst's days: the desk day's weekday (its hours, afternoon window too, end before 17:30, so every sale it raises is on that calendar day).
          clusterLots: a.clusterLots?.on && clusterDayOn(a.clusterLots, LOT_DAYS[new Date(`${day}T12:00:00Z`).getUTCDay()]!) ? clusterMinutes(a.clusterLots) : null,
        }),
      }],
      // STUDY copy (2 Dec 2026, "C: spike-speed"): also skip a sale while BTC has run toward it fast (`setStudySpeed`).
      // Each part leaves its word for the reason count (`noteSkip`); the worker's own block (flow / wipe-out skip) leaves its own.
      guard: ((g0) => (at: number, side: 'CE' | 'PE') => g0(at, side) || (xBlock ? xBlock.has(Math.floor(at / 60000) + '|' + side) && noteSkip('other') : false) || (replayBlock ? replayBlock(key, at, side) : false) || (studySpeed ? studySpeed(at, side, f) && noteSkip('other') : false) || (studyNs?.trend !== undefined && (process.env.NOLA
        // As live (runner.ts, 26 Dec 2026): the perp now against the perp's minute `trendMin` before, by the live rule's own code.
        ? trendGuardHolds({ pct: studyNs.trend, minutes: studyNs.trendMin ?? 240, ...(studyNs.trendFrom ? { from: studyNs.trendFrom } : {}) }, at, side) && (studyNsHits.trend++, noteSkip('trend-guard'))
        : (!studyNs.trendFrom || new Date(at + 19_800_000).toISOString().slice(11, 16) >= studyNs.trendFrom) && ((mv) => mv !== null && (side === 'PE' ? -mv : mv) >= studyNs!.trend! && (studyNsHits.trend++, noteSkip('trend-guard')))(f.move(at, studyNs!.trendMin ?? 240))))
        // STUDY (14 Dec 2026 research): away = skip a sale after BTC ran AWAY from its side by that much in 240 min (a call after a dump, a put after a pump); awaySide: that side only.
        || (studyNs?.away !== undefined && (!studyNs.awaySide || studyNs.awaySide === side) && ((mv) => mv !== null && (side === 'CE' ? -mv : mv) >= studyNs!.away! && (studyNsHits.trend++, noteSkip('trend-guard')))(f.move(at, 240))))(guardOf(a.guard, f)),
      pickGuard: (a.guard.bid.on || studyMaxSpread !== null || (a as any).dskip?.on) ? (_at: number, _side: 'CE' | 'PE', row: BoardRow) => {
        // STUDY (9 Dec): the live distance skip -- this side's own 0.14 strike distance at the minute's reading, at or over the session's line.
        const ds = (a as any).dskip;
        if (ds?.on) {
          const m = Math.floor((_at - (process.env.NOLA ? 10_000 : 0)) / 60_000) * 60_000; let r: { c?: number; p?: number } | undefined;
          for (let k = 0; k <= 3 && !r; k++) r = studySideDist.get(m - k * 60_000);
          const dv = r ? (_side === 'CE' ? r.c : r.p) ?? null : null;
          studyDskipStats.calls++; if (dv !== null) { studyDskipStats.seen++; if (dv > studyDskipStats.max) studyDskipStats.max = dv; }
          const istMin = Math.floor((((_at + 19_800_000) % 86_400_000) + 86_400_000) % 86_400_000 / 60_000);
          if (distanceSkipWhy(ds, _side, dv, istMin) !== null) { studyDskipStats.n++; return noteSkip('distance-skip'); }
          // STUDY (13 Dec 2026, owner: "romba low iruntha skip, session based"): DSKIPLO = [["HH:MM","HH:MM",pct], ...] -- no sale
          // while this side's own 0.14 strike is UNDER the session's line (too close to BTC: a quick move reaches it).
          // A 4th number makes it a band: skip only while from <= distance < line (13 Dec 22:4x, owner: each band on its own).
          if (dskipLo && dv !== null) { for (const [a0, b0, lo, from] of dskipLo) { if (istMin >= a0 && istMin < b0) { if (dv < lo && dv >= from) { studyDskipLoHits.n++; return noteSkip('distance-skip'); } break; } } }
        }
        return ((a.guard.bid.on && typeof row.bidSize === 'number' && Number.isFinite(row.bidSize) && row.bidSize < a.guard.bid.min) && noteSkip('thin-bid')) || (studyMaxSpread !== null && spreadWide(row) && noteSkip('spread'));
      } : undefined,
      ...(relocateLv ? { relocate: relocateLv } : {}),
      ...(deltaAt ? { deltaAt } : {}),
      // STUDY copy (8 Dec 2026, owner: "slow exit ... 1.2% in 90 min, strike within 1.5%, from 09:00", merged with the move exit):
      // SLOWX = {pct, minutes, nearPct, from, to?} -- a second, slow move test beside the live one; either buys back.
      ...(a.moveExit.on ? { moveExit: ((fast: (at: number, side: 'CE' | 'PE', strike: number, entryAt: number, offer: number, entry: number) => boolean) => (at: number, side: 'CE' | 'PE', strike: number, entryAt: number, offer: number, entry: number): boolean => {
        if (fast(at, side, strike, entryAt, offer, entry)) {
          // STUDY (14 Dec 2026, owner: "fake move ku exit adika kudathu"): MVSKIP = {premOver?, imbUnder?, zOver?} -- a move-exit hit is
          // ignored (the sale stays, its option stop still guards it) when the premium is already premOver x the entry, or the last 10
          // finished minutes' taker imbalance toward the strike is under imbUnder, or the 10-min move is over zOver x what IV implies.
          if (studyMvSkip) {
            const prem = entry > 0 ? offer / entry : 0;
            const sh = flowBuyShare(at - 60_000, 10); const imb = sh === null ? null : side === 'CE' ? 2 * sh - 1 : 1 - 2 * sh;
            const b1 = flowVwapAt(at), b0 = flowVwapAt(at - 10 * 60_000), ivv = f.iv ? f.iv(at) : null;
            const z = b1 && b0 && ivv ? (Math.abs((b1 - b0) / b0) * 100) / (ivv * Math.sqrt(10 / 525_600) * 100) : null;
            // ratioUnder: the strike's distance from BTC / this side's 0.14-delta strike distance (minute before) under it -> skip.
            let ratio: number | null = null;
            if (studyMvSkip.ratioUnder !== undefined) {
              const m0 = Math.floor(at / 60_000) * 60_000 - 60_000; let sdv: { c?: number; p?: number } | undefined;
              for (let k = 0; k <= 3 && !sdv; k++) sdv = studySideDist.get(m0 - k * 60_000);
              const own = sdv ? (side === 'CE' ? sdv.c : sdv.p) : undefined; const spn = f.px(at);
              if (own && own > 0 && spn) ratio = ((Math.abs(strike - spn) / spn) * 100) / own;
            }
            // oiOver: the perp's open interest change over the last oiMin (30) minutes, per cent, above it -> new positions into the move: skip.
            let oic: number | null = null;
            if (studyMvSkip.oiOver !== undefined) { const o1 = oiAtMs(at - 60_000), o0 = oiAtMs(at - 60_000 - (studyMvSkip.oiMin ?? 30) * 60_000); if (o1 && o0) oic = ((o1 - o0) / o0) * 100; }
            const skip = (studyMvSkip.oiOver !== undefined && oic !== null && oic > studyMvSkip.oiOver)
              || (studyMvSkip.ratioUnder !== undefined && ratio !== null && ratio < studyMvSkip.ratioUnder)
              || (studyMvSkip.premOver !== undefined && prem >= studyMvSkip.premOver)
              || (studyMvSkip.imbUnder !== undefined && imb !== null && imb < studyMvSkip.imbUnder)
              || (studyMvSkip.zOver !== undefined && z !== null && z > studyMvSkip.zOver);
            if (!skip) return true;
            studyMvSkipHits.n++;
          } else return true;
        }
        if (!studySlow) return false;
        if (!atOrAfter(at, studySlow.from) || (studySlow.to && atOrAfter(at, studySlow.to))) return false;
        const sp = f.px(at);
        if (!sp || (Math.abs(strike - sp) / sp) * 100 > studySlow.nearPct) return false;
        const t0 = Math.max(at - studySlow.minutes * 60_000, entryAt);
        // STUDY (14 Dec 2026, owner: slow exit fired on one stray print, Medium only): vwap = judge it on the finished minute's vwap.
        const vw = studySlow.vwap ?? ((a.moveExit as unknown as { src?: string }).src === 'vwap');
        const a1 = vw ? (flowVwapAt(at) ?? f.px(at)) : f.px(at), a0 = vw ? (flowVwapAt(t0) ?? f.px(t0)) : f.px(t0);
        if (a1 === null || a0 === null || !against(side, ((a1 - a0) / a0) * 100, studySlow.pct)) return false;
        studySlowHits.n++; slowMarks.add(`${key}|${side}|${strike}|${entryAt}`); return true;
      })((at: number, side: 'CE' | 'PE', strike: number, entryAt: number, offer: number, entry: number) => {
        // STUDY copy (2 Dec 2026, "A: cascade exit"): a stop on this account's side within the last `winMin` (the LIVE run's
        // stop times) -> a sale on that side already `pct`% over its entry is bought back at this minute's offer.
        if (studyCascade) {
          const ss = studyCascade.stops.get(`${key}|${side}`);
          if (ss && offer >= entry * (1 + studyCascade.pct / 100) - 1e-9) {
            let lo = 0, hi = ss.length - 1, k = -1; while (lo <= hi) { const mm = (lo + hi) >> 1; if (ss[mm]! <= at) { k = mm; lo = mm + 1; } else hi = mm - 1; }
            if (k >= 0 && at - ss[k]! <= studyCascade.winMin * 60_000 && ss[k]! > entryAt) { studyCascadeHits.n++; return true; }
          }
        }
        // STUDY copy (30 Nov 2026, "move exit session based"): `sessions`, each its own hours and numbers; else one window.
        type Sess = { from: string; to: string | null; pct: number; minutes: number; nearPct: number };
        const m0 = a.moveExit as typeof a.moveExit & { sessions?: Sess[] };
        let m: { pct: number; minutes: number; nearPct: number } = m0;
        if (m0.sessions) {
          const ss = m0.sessions.find((x) => atOrAfter(at, x.from) && !(x.to && atOrAfter(at, x.to)));
          if (!ss) return false;
          m = ss;
        } else {
          if (m0.from && !atOrAfter(at, m0.from)) return false;
          if (m0.to && atOrAfter(at, m0.to)) return false;
        }
        // STUDY copy (30 Nov 2026, "move exit only when SL% over 100 / 80 / 70"): only a sale already losing this much (the
        // offer over the price sold, per cent) is bought back; absent, every near sale as live.
        // 7 Dec 2026: a row of its own may carry `losing` too (owner: "from 15:00 move exit only once the sale is 300 / 200 / 100 / 50% down").
        const losing = (m as unknown as { losing?: number | null }).losing ?? (m0 as unknown as { losing?: number | null }).losing;
        if (losing !== undefined && losing !== null && !(entry > 0 && (offer / entry - 1) * 100 >= losing)) return false;
        const sp = f.px(at);
        // STUDY copy (7 Dec 2026, owner: "BTC below 50k move exit 1%, below 60k 0.9%, below 70k 0.8%"): MXPX = [[below, pct], ...]
        // lowest first -- the first tier BTC is under sets the move's per cent; above every tier the row's own.
        if (studyMxPx && sp) { const tier = studyMxPx.find(([lim]) => sp < lim); if (tier) m = { ...m, pct: tier[1] }; }
        // STUDY copy (1 Dec 2026, "delta distance vachu"): the near share as the reference delta's own distance from BTC at
        // this minute times `nearDist` (1.0: a sale nearer BTC than the 0.14-delta strike is now) -- the live fixed share where unknown.
        // The desk's own samples where the day has them (22 Dec 2026): judged as the desk judged it, at its looks since the
        // last row (10 s on the 10-second book); the study confirms below are not read then.
        const xs0 = m0 as unknown as { nearDist?: number; pressure?: unknown; spike?: unknown; confirm?: unknown };
        if (!studyMxPx && xs0.nearDist === undefined && !xs0.pressure && !xs0.spike && xs0.confirm === undefined) {
          const hit = sampledMoveHit(perpS, at, 10_000, entryAt, side, strike, m);
          if (hit !== null) return hit;
        }
        const nd = (m0 as unknown as { nearDist?: number }).nearDist;
        const dNow = nd !== undefined ? dist.get(Math.floor(at / STEP) * STEP) : undefined;
        const near = nd !== undefined && dNow !== undefined ? dNow * nd : m.nearPct;
        if (!sp || (Math.abs(strike - sp) / sp) * 100 > near) return false;
        // STUDY copy: pressure confirm -- the side the move runs on must hold `share` of the perp's taker volume over `min` minutes.
        const pc = (m0 as unknown as { pressure?: { min: number; share: number } }).pressure;
        if (pc) { const bs = flowBuyShare(at, pc.min); if (bs === null || (side === 'PE' ? 1 - bs : bs) < pc.share) return false; }
        // STUDY copy ("pressure sudden move + BTC move"): the move's side of the taker volume over `min` minutes at least `k` x
        // its own average per `min` over the hour before.
        const sp2 = (m0 as unknown as { spike?: { min: number; k: number } }).spike;
        if (sp2) { const r = flowSpike(at, sp2.min, side === 'PE' ? 'sell' : 'buy'); if (r === null || r < sp2.k) return false; }
        // STUDY copy (1 Dec 2026, "15:05 false alarm -- confirm 30 s / 1 min, loss filter, afternoon 0.8"): `src: 'vwap'` reads
        // the move on the perp's traded vwap a minute at a time (nearer the live desk, which samples the perp every 5 s, than
        // the index's minute close); `confirm`: 'close' -- the index's minute close must agree too (the move held to the
        // minute's end, ~30 s); a number n -- the move already there n minutes before (held n minutes).
        const xo = m0 as unknown as { src?: 'vwap'; confirm?: 'close' | number };
        const moveAt = (t: number): boolean => {
          const from = Math.max(t - m.minutes * 60_000, entryAt);
          if (xo.src === 'vwap') {
            // The 10-second book's BTC where the day has it (22 Dec 2026), else the finished minute's average.
            const a1 = sampleAt(spot10, t, SPOT10_STALE_MS) ?? flowVwapAt(t) ?? f.px(t), a0 = sampleAt(spot10, from, SPOT10_STALE_MS) ?? flowVwapAt(from) ?? f.px(from);
            return a1 !== null && a0 !== null && against(side, ((a1 - a0) / a0) * 100, m.pct);
          }
          const a1 = f.px(t), a0 = f.px(from);
          return a1 !== null && a0 !== null && against(side, ((a1 - a0) / a0) * 100, m.pct);
        };
        if (!moveAt(at)) return false;
        if (xo.confirm === 'close') {
          const then = f.px(Math.max(at - m.minutes * 60_000, entryAt));
          if (then === null || !against(side, ((sp - then) / then) * 100, m.pct)) return false;
        } else if (typeof xo.confirm === 'number' && xo.confirm > 0) {
          const t0 = at - xo.confirm * 60_000;
          if (t0 < entryAt || !moveAt(t0)) return false;
        }
        return true;
      }) } : {}),
      stopMode: s.stopMode, stopConfirmN: s.stopConfirmN, stopCap: true,
      ...(a.leverage?.on ? { leverage: (price: number, held: readonly number[]) => saleLeverage(a.leverage!, price, held.map((leverage) => ({ origin: 'strategy', leverage }))).leverage } : {}),
      ...(cats ? { tgtShift: (t: number) => { const c = catAt(t); return ((c ? cats[c].tgtShift : null) ?? 0) / 100; } } : {}),
      extrasOut: (_n, day, st) => { hits.set(day, st.hitAt); },
      tradesOut: (_n, day, ts) => { for (const t of ts) trades.push({ day, t }); },
    });
    const accTotal = (totals.acc[key] ??= money());
    // STUDY copy (2 Dec 2026, "max cap size, margin estimate -- perfect"): the most open at once on this account -- positions,
    // contracts and the margin they held (each trade's own `marginUsd`, the desk's 200x estimate), and on which day.
    { const ev: [number, number, number, number, string][] = [];
      for (const { day, t } of trades) { ev.push([t.entryAt, 1, t.lots, t.marginUsd, day]); ev.push([t.exitAt, -1, -t.lots, -t.marginUsd, day]); }
      ev.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
      let pos = 0, lots = 0, mg = 0; const pk = { pos: 0, lots: 0, marginUsd: 0, day: '' };
      for (const [, dp, dl, dm, day] of ev) { pos += dp; lots += dl; mg += dm; if (pos > pk.pos) pk.pos = pos; if (lots > pk.lots) pk.lots = lots; if (mg > pk.marginUsd) { pk.marginUsd = mg; pk.day = day; } }
      peakTally[key] = { pos: pk.pos, lots: pk.lots, marginUsd: Math.round(pk.marginUsd), day: pk.day }; }
    if (keptTrades) for (const { day, t } of trades) {
      keptTrades.push({ key, day, t, slow: t.by === 'btc-move' && slowMarks.has(`${key}|${t.cp === 'C' ? 'CE' : 'PE'}|${t.strike}|${t.entryAt}`) });
    }
    for (const { day, t } of trades) {
      const d = dayOf(day);
      const m = (d.acc[key] ??= { ...money(), sessionHitAt: hits.get(day) ?? null });
      addTrade(m, t); addTrade(d.all, t); addTrade(accTotal, t); addTrade(totals.all, t);
      { const pm = atOrAfter(t.entryAt, '13:00'); const k2 = pm ? 'pm' : 'am'; const dd = d as any; dd[k2] ??= money(); addTrade(dd[k2], t); }
      const c = catAt(t.entryAt);
      if (c) { addTrade(catTally[c], t); addTrade((catTally[c].acc[key] ??= money()), t); }
      // STUDY copy (30 Nov 2026, "which delta, by the liquidation guard"): by entry premium, before / from 13:00.
      { const e = t.entry; const b = e <= 20 ? 'a<=20' : e <= 30 ? 'b20-30' : e <= 40 ? 'c30-40' : e <= 50 ? 'd40-50' : e <= 60 ? 'e50-60' : 'f60+';
        const k3 = `${atOrAfter(t.entryAt, '13:00') ? 'pm' : 'am'}:${b}`; const m3 = (premTally[k3] ??= { ...money(), entrySum: 0, stopSum: 0, stopN: 0 } as ReplayMoney) as any;
        addTrade(m3, t); m3.entrySum += e; if (t.optStop != null && e > 0) { m3.stopSum += (t.optStop - e) / e * 100; m3.stopN++; }
        // And by day: entry premium, SL % at sale, and the SL hits' own size (30 Nov 2026, "date wise").
        const ds = (dayStat[day] ??= { n: 0, entrySum: 0, stopSum: 0, stopN: 0, slN: 0, slPctSum: 0, big: 0 });
        ds.n++; ds.entrySum += e; if (t.optStop != null && e > 0) { ds.stopSum += (t.optStop - e) / e * 100; ds.stopN++; }
        if (t.by === 'option-sl' && e > 0) { ds.slN++; ds.slPctSum += (t.exit - e) / e * 100; }
        if (e > 60) ds.big++; }
      // STUDY copy (2 Dec 2026, "loss down 3x, profit about the same -- R&D"): every trade as a CSV row when DUMP is set.
      if (process.env.DUMP) { const sg = t.signal as any; const r2 = (x: number | null) => (x === null ? '' : x.toFixed(4));
        dumpRows.push([key, day, t.cp, t.strike, t.lots, t.entryAt, t.entry, t.exitAt, t.exit, t.by, (t.netUsd * USDINR).toFixed(2), sg?.method ?? '', sg?.mode === 'mtf' ? 'all' : String(sg?.tf ?? ''), sg?.dir ?? '',
          t.optStop ?? '', f.px(t.entryAt) ?? '', r2(f.move(t.entryAt, 5)), r2(f.move(t.entryAt, 15)), r2(f.move(t.entryAt, 60)), r2(f.move(t.entryAt, 240)), r2(f.ivMove(t.entryAt, 60)), f.px(t.exitAt) ?? '',
          sg ? Math.abs(sg.fillPrice - sg.stop).toFixed(1) : '', sg ? Math.abs(sg.fillPrice - sg.target).toFixed(1) : '',
          ...(() => { if (!sg) return ['', '', '', '', '']; const ft = featAt(sg.filledAt, sg.mode === 'mtf' ? 'chain' : String(sg.tf), sg.dir); const o = (x: number | null) => (x === null ? '' : x.toFixed(1)); return [o(ft.d14), o(ft.iv), o(ft.atr), o(ft.rv), sg.filledAt]; })()].join(',')); }
      // STUDY copy (1 Dec 2026, "move exit by half hour and BTC level"): every trade's money by day and the half hour it was sold in.
      { const mm0 = Math.floor((((t.entryAt + 19_800_000) % 86_400_000) + 86_400_000) % 86_400_000 / 60_000); const sl0 = Math.floor(mm0 / 30) * 30;
        const sk = `${day}|${String(Math.floor(sl0 / 60)).padStart(2, '0')}:${String(sl0 % 60).padStart(2, '0')}`;
        slotTally[sk] = (slotTally[sk] ?? 0) + t.netUsd * USDINR;
        { const hk = sk.slice(sk.indexOf('|') + 1); const q = (slotPL[hk] ??= { p: 0, l: 0, n: 0, sl: 0 }); const v = t.netUsd * USDINR; q.n++; if (v > 0) q.p += v; else q.l += v; if (isStop(t)) q.sl++; } }
      // STUDY copy (1 Dec 2026, "methods include / exclude R&D"): by account, strategy timeframe, method and half of the run.
      { const sg = t.signal as any; const tfk = sg?.mode === 'mtf' ? 'all' : String(sg?.tf ?? '?');
        const mk = `${key}|${tfk}|${sg?.method ?? '?'}|${day < (process.env.HALF ?? '2026-11-07') ? 'a' : 'b'}`;
        const mm = (methTally[mk] ??= { n: 0, w: 0, net: 0, sl: 0, j: 0 });
        const inr = t.netUsd * USDINR; mm.n++; mm.net += inr; if (inr > 0) mm.w++; if (isStop(t)) { mm.sl++; if (jump(t) >= 600) mm.j++; } }
      // STUDY copy (30 Nov 2026, "jump trades, morning / afternoon, why"): every stop past 600%, with how it filled.
      if (isStop(t) && jump(t) >= 600) jumpList.push({ acc: key, day, cp: t.cp, strike: t.strike, lots: t.lots, entryAt: t.entryAt, entry: t.entry,
        exitAt: t.exitAt, exit: t.exit, jump: jump(t), inr: t.netUsd * USDINR, method: (t.signal as any)?.method ?? null, tf: (t.signal as any)?.tf ?? null,
        optStop: t.optStop ?? null, slInfo: (t as any).slInfo ?? null });
    }
    for (const [day, hitAt] of hits) { const d = dayOf(day); if (d.acc[key]) d.acc[key]!.sessionHitAt = hitAt; else d.acc[key] = { ...money(), sessionHitAt: hitAt }; }
  }
  // The half hours each category had over the run's days (07:00 to 17:00), whatever was traded in them.
  for (const d of days.values()) for (const v of Object.values(d.dist)) { const c = catOf(v); if (c) catTally[c].halfHours++; }
  if (process.env.DUMP) writeFileSync(process.env.DUMP, 'acc,day,cp,strike,lots,entryAt,entry,exitAt,exit,by,inr,method,tf,dir,optStop,spot,m5,m15,m60,m240,iv60,spotExit,slPts,tgtPts,fd14,fiv,fatr,frv,sigAt\n' + dumpRows.join('\n') + '\n');
  return {
    from: s.from, to: s.to, refDelta: s.distance.refDelta, coverage,
    days: [...days.values()].sort((x, y) => x.day.localeCompare(y.day)).map((d) => ({
      ...d, all: rounded(d.all), ...((d as any).am ? { am: rounded((d as any).am) } : {}), ...((d as any).pm ? { pm: rounded((d as any).pm) } : {}), acc: Object.fromEntries(Object.entries(d.acc).map(([k, v]) => [k, rounded(v)])),
    })),
    cats: Object.fromEntries(Object.entries(catTally).map(([k, v]) => [k, { ...rounded(v), acc: Object.fromEntries(Object.entries(v.acc).map(([a, m]) => [a, rounded(m)])) }])) as Record<CatKey, ReplayCat>,
    totals: { acc: Object.fromEntries(Object.entries(totals.acc).map(([k, v]) => [k, rounded(v)])), all: rounded(totals.all) },
    dayStat,
    jumps: jumpList,
    peak: peakTally,
    slots: Object.fromEntries(Object.entries(slotTally).map(([k, v]) => [k, Math.round(v)])),
    slotPL: Object.fromEntries(Object.entries(slotPL).map(([k, v]) => [k, { p: Math.round(v.p), l: Math.round(v.l), n: v.n, sl: v.sl }])),
    btc: Object.fromEntries([...days.keys()].map((d) => [d, f.px(atIst(d, '12:00')) ?? f.px(atIst(d, '07:00'))])),
    meth: Object.fromEntries(Object.entries(methTally).map(([k, v]) => [k, { ...v, net: Math.round(v.net) }])),
    prem: Object.fromEntries(Object.entries(premTally).map(([k, v]: [string, any]) => [k, { ...rounded(v), avgEntry: v.trades ? v.entrySum / v.trades : 0, avgStopPct: v.stopN ? v.stopSum / v.stopN : null }])),
    ms: Date.now() - t0,
  };
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** The most days a run covers: a run is a minute or so of one core a week of days. */
export const REPLAY_MAX_DAYS = 90;
const isNum = (x: unknown, lo: number, hi: number): x is number => typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi;
const stepsProblem = (xs: unknown, lo: number, hi: number, what: string): string | null => {
  if (!Array.isArray(xs) || xs.length > 24) return `${what}: at most 24 steps.`;
  for (const x of xs) {
    const st = x as { at?: unknown; value?: unknown };
    if (typeof st?.at !== 'string' || !HHMM.test(st.at)) return `${what}: each step's time is HH:MM (IST).`;
    if (!isNum(st.value, lo, hi)) return `${what}: each step's value is from ${lo} to ${hi}.`;
  }
  return null;
};
/** Why a run's settings cannot be run, in words; null when they can. */
export function replaySettingsProblem(x: unknown): string | null {
  const s = x as ReplaySettings;
  if (!s || typeof s !== 'object') return 'The settings are missing.';
  if (typeof s.from !== 'string' || typeof s.to !== 'string' || !DAY.test(s.from) || !DAY.test(s.to)) return 'The days are YYYY-MM-DD.';
  if (s.from > s.to) return 'The start day must not be after the end day.';
  if ((Date.parse(s.to) - Date.parse(s.from)) / 86_400_000 + 1 > REPLAY_MAX_DAYS) return `At most ${REPLAY_MAX_DAYS} days a run.`;
  if (!Array.isArray(s.accounts) || !s.accounts.some((a) => a?.on)) return 'Turn on at least one account.';
  for (const a of s.accounts) {
    const who = `Account ${a?.name ?? a?.id}`;
    if (!Number.isInteger(a?.id)) return 'Each account has its id.';
    if (!Number.isInteger(a.maxOpen) || a.maxOpen < 1 || a.maxOpen > 2_000) return `${who}: at most open is 1 to 2,000.`;
    if (!isNum(a.cePct, 1, 100) || !isNum(a.pePct, 1, 100)) return `${who}: CE and PE max are 1% to 100%.`;
    if (!Number.isInteger(a.strikeMax) || a.strikeMax < 1 || a.strikeMax > 48) return `${who}: the most on one strike is 1 to 48 (Delta's limit a contract).`;
    if (a.strikeFull !== 'next' && a.strikeFull !== 'skip') return `${who}: at a full strike, "next" or "skip".`;
    if (!isNum(a.delta?.start, 0.02, 0.5)) return `${who}: the delta is 0.02 to 0.5.`;
    const ds = stepsProblem(a.delta.steps, 0.02, 0.5, `${who}'s delta`); if (ds) return ds;
    for (const [w, sw] of [['every-signal swap', a.everySwap], ['cap swap', a.capSwap]] as const) {
      if (typeof sw?.on !== 'boolean' || !isNum(sw.pct, 1, 100) || !isNum(sw.perMin, 1, 1_000)) return `${who}: the ${w} is on/off, 1% to 100%, 1 to 1,000 a minute.`;
    }
    if (a.session !== null) {
      const r = a.session;
      if (!r || !HHMM.test(r.from) || !HHMM.test(r.to) || r.from === r.to) return `${who}: the session is a From and a To time, HH:MM.`;
      if (r.unit !== 'inr' && r.unit !== 'pct') return `${who}: the session limit is in ₹ or %.`;
      if (!isNum(r.limit, 1, r.unit === 'inr' ? 10_000_000 : 100)) return `${who}: the session limit is a positive number.`;
    }
    if (a.soft !== null && (!isNum(a.soft?.at, 50, 99) || !isNum(a.soft.share, 5, 90))) return `${who}: the early square-off is at 50–99% of the limit, closing 5–90%.`;
    const g = a.guard;
    if (!g || typeof g.on !== 'boolean' || typeof g.iv?.on !== 'boolean' || typeof g.bid?.on !== 'boolean' || typeof g.q15?.on !== 'boolean') return `${who}: the entry guards are each on or off.`;
    if (!isNum(g.pct, 0.05, 5) || !isNum(g.pts, 1, 5_000) || !isNum(g.q15.pct, 0.05, 5) || !isNum(g.iv.pts, 0.1, 50) || !isNum(g.bid.min, 1, 100_000)) return `${who}: an entry guard's number is out of range.`;
    if (g.unit !== 'pct' && g.unit !== 'pts') return `${who}: the momentum guard is in points or per cent.`;
    if (g.sides !== 'ce' && g.sides !== 'both') return `${who}: the momentum guard's sides are "ce" or "both".`;
    const m = a.moveExit;
    if (!m || typeof m.on !== 'boolean' || !isNum(m.pct, 0.1, 10) || !isNum(m.minutes, 1, 120) || !isNum(m.nearPct, 0.1, 20)) return `${who}: the BTC-move exit is on/off, 0.1–10%, 1–120 minutes, within 0.1–20%.`;
    if ((m.from !== null && !HHMM.test(m.from)) || (m.to !== null && !HHMM.test(m.to))) return `${who}: the BTC-move exit's hours are HH:MM or empty.`;
  }
  if (!isNum(s.stop?.pct, 0, 50)) return 'The stop is 0 to 5000%.';
  const ss = stepsProblem(s.stop.steps, 0, 50, 'The stop'); if (ss) return ss;
  if (s.stopMode !== 'exchange' && s.stopMode !== 'offer') return 'The stop is worked at Delta ("exchange") or by the desk ("offer").';
  if (!Number.isInteger(s.stopConfirmN) || s.stopConfirmN < 1 || s.stopConfirmN > 10) return 'The stop\'s confirm is 1 to 10 readings.';
  if (!isNum(s.tgt?.pct, 0.01, 0.99)) return 'The target is 1% to 99%.';
  const ts = stepsProblem(s.tgt.steps, 0.01, 0.99, 'The target'); if (ts) return ts;
  if (!isNum(s.minPremium, 0, 1_000)) return 'The least premium is 0 to 1,000 USD.';
  const d = s.distance;
  if (!d || typeof d.on !== 'boolean' || !isNum(d.refDelta, 0.02, 0.5)) return 'The distance rule is on/off with a reference delta of 0.02 to 0.5.';
  for (const c of DIST_CATS) {
    const v = d.cats?.[c.key];
    if (!v) return `The distance rule's ${c.label} is missing.`;
    if (v.delta !== null && !isNum(v.delta, 0.02, 0.5)) return `${c.label}: the delta is 0.02 to 0.5, or empty.`;
    if (v.swap !== null && !isNum(v.swap, 1, 100)) return `${c.label}: the swap is 1% to 100%, or empty.`;
    if (v.tgtShift !== null && !isNum(v.tgtShift, -50, 50)) return `${c.label}: the target shift is -50 to +50 points, or empty.`;
    if (v.strikeMax !== null && !(Number.isInteger(v.strikeMax) && v.strikeMax >= 1 && v.strikeMax <= 48)) return `${c.label}: the most on one strike is 1 to 48, or empty.`;
  }
  return null;
}
