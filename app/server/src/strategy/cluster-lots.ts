import { istMinutes } from './schedule.js';
import { LOT_DAYS, lotDayAt, type LotDay } from './weekday-lots.js';

/**
 * The sell burst lots (owner, 21 Dec 2026: "A: 11+ sales in 2 min, before 13:00 -- sell burst build pani vai, ui backend
 * db"): a signal sale that comes in a burst of the account's own sales on the same side -- this one and the ones before it
 * in the last `minutes` minutes, `count` or more -- is sold at `lots` lots in place of the strategy's own (or the weekday
 * lots'), before `until` (IST). Kept per account (`CLUSTER_LOTS_KEY`); off until it is switched on.
 *
 * Why (studies of 9 and 21 Dec 2026, docs/research/2026-12-09-cluster-lots-idea.md): the more same-side sales in the
 * minutes before, the better the next one -- loss for each rupee of profit 0.40 alone, 0.21 at 11-20, 0.05 at 21 or more.
 * On 8-20 Dec, days the first study never saw, 2 lots at 11 in 2 minutes before 13:00 made +8,872 for 3,636 more loss
 * and a better worst day (-3,341 -> -2,994); counting methods in 5 minutes to 14:00 made the worst day much worse.
 *
 * Only the size changes, and only up: the strike, the leverage, the exits and the caps (which count trades) are as they
 * were. The extra lots are sold only where the wallet's free margin holds them (`clusterMarginWhy`); else the sale goes
 * at its own lots and says why -- a burst never costs a signal its entry.
 *
 * `days` (owner, 21 Dec 2026: "clusterlotscard add days select"): the weekdays (IST) the rule works on; all seven unless
 * cut down. A setting kept without it reads as every day.
 *
 * `pm` (owner, 22 Dec 2026: "update but afternoon ku high and medium venum"): a second window later in the day, `from` to
 * before `until` (IST). In the slow-off replay of 13 Oct-22 Dec, 13:00-14:00 was the only hour that lost and 14:00-16:15
 * at the same count added +887 (High) / +911 (Medium) for no extra loss to speak of. Absent or null: none.
 * Its own count, minutes and lots (owner, 22 Dec 2026: "morning vera afternoon vera"): Medium's morning went to 25 in 15
 * minutes while its afternoon stays at the tested 11 in 2. A window kept without them reads as the morning's.
 *
 * `strong` (owner, 25 Dec 2026: "yes build version A"): a morning sale the rule already raises gets `lots` more again when
 * the side also had `count` or more sales in the last `minutes` (this one included) -- a big burst that is also fast. In
 * the replay of 13 Oct-24 Dec (all current settings, all 4 accounts, morning 25 in 15 min at 3 lots): 11 in 2 min at 4
 * lots made +36,065 net for 2,558 more loss, the worst day -2,532 -> -2,496, 68 days better and none worse; 11 in 2 min
 * on its own at 3 lots (either rule) made +32,976 for 8,090 more loss and a worse worst day. Morning only; absent or null:
 * none (a setting kept before it reads as it did).
 */
export type ClusterPm = { from: string; until: string; count: number; minutes: number; lots: number };
export type ClusterStrong = { count: number; minutes: number; lots: number };
export type ClusterLots = { on: boolean; count: number; minutes: number; lots: number; until: string; days: LotDay[]; pm?: ClusterPm | null; strong?: ClusterStrong | null };
export const CLUSTER_LOTS_KEY = 'signal_cluster_lots';
/** The tested rule (owner, 21 Dec 2026), off until switched on. */
export const CLUSTER_LOTS_DEFAULT: ClusterLots = { on: false, count: 11, minutes: 2, lots: 2, until: '13:00', days: [...LOT_DAYS] };
/** The strong burst as tested (25 Dec 2026): 11 in 2 min on top of the morning rule, at 4 lots. */
export const CLUSTER_STRONG_TESTED: ClusterStrong = { count: 11, minutes: 2, lots: 4 };
/** The afternoon window as tested (22 Dec 2026). */
export const CLUSTER_PM_TESTED = { from: '14:00', until: '16:15' } as const;
export const CLUSTER_LOTS_MAX = 10;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const whole = (n: unknown, lo: number, hi: number): n is number => typeof n === 'number' && Number.isInteger(n) && n >= lo && n <= hi;

/** What is wrong with a setting, in words; empty when it can be kept. */
export function clusterLotsProblems(x: unknown): string[] {
  if (!x || typeof x !== 'object') return ['Give the switch, the count, the minutes, the lots and the time.'];
  const v = x as Partial<ClusterLots>;
  const bad: string[] = [];
  if (typeof v.on !== 'boolean') bad.push('The switch is on or off.');
  if (!whole(v.count, 2, 200)) bad.push('The count of sales is a whole number, 2 to 200.');
  if (!whole(v.minutes, 1, 30)) bad.push('The minutes are a whole number, 1 to 30.');
  if (!whole(v.lots, 2, CLUSTER_LOTS_MAX)) bad.push(`The lots in a burst are a whole number, 2 to ${CLUSTER_LOTS_MAX}.`);
  if (typeof v.until !== 'string' || !HHMM.test(v.until)) bad.push('Until is a time, HH:MM.');
  if (v.days !== undefined) {
    const d = v.days as unknown;
    if (!Array.isArray(d) || !d.length || d.some((x) => !(LOT_DAYS as readonly unknown[]).includes(x)) || new Set(d).size !== d.length) bad.push('Pick at least one day, each once (sun to sat).');
  }
  if (v.pm !== undefined && v.pm !== null) {
    const p = v.pm as Partial<ClusterPm>;
    if (typeof p !== 'object' || typeof p.from !== 'string' || !HHMM.test(p.from) || typeof p.until !== 'string' || !HHMM.test(p.until)) bad.push('The afternoon window is two times, HH:MM.');
    else if (minutesOfHhmm(p.from) >= minutesOfHhmm(p.until)) bad.push('The afternoon window starts before it ends.');
    else if (typeof v.until === 'string' && HHMM.test(v.until) && minutesOfHhmm(p.from) < minutesOfHhmm(v.until)) bad.push(`The afternoon window starts at or after ${v.until}.`);
    if (typeof p === 'object') {
      if (p.count !== undefined && !whole(p.count, 2, 200)) bad.push('The afternoon count of sales is a whole number, 2 to 200.');
      if (p.minutes !== undefined && !whole(p.minutes, 1, 30)) bad.push('The afternoon minutes are a whole number, 1 to 30.');
      if (p.lots !== undefined && !whole(p.lots, 2, CLUSTER_LOTS_MAX)) bad.push(`The afternoon lots are a whole number, 2 to ${CLUSTER_LOTS_MAX}.`);
    }
  }
  if (v.strong !== undefined && v.strong !== null) {
    const g = v.strong as Partial<ClusterStrong>;
    if (typeof g !== 'object') bad.push('The strong burst is a count, minutes and lots.');
    else {
      if (!whole(g.count, 2, 200)) bad.push('The strong burst count of sales is a whole number, 2 to 200.');
      if (!whole(g.minutes, 1, 30)) bad.push('The strong burst minutes are a whole number, 1 to 30.');
      if (!whole(g.lots, 3, CLUSTER_LOTS_MAX)) bad.push(`The strong burst lots are a whole number, 3 to ${CLUSTER_LOTS_MAX}.`);
      else if (whole(v.lots, 2, CLUSTER_LOTS_MAX) && g.lots <= v.lots) bad.push(`The strong burst lots are more than the burst's ${v.lots}.`);
    }
  }
  return bad;
}
/** Only the setting's own fields, as kept; the days in week order, every day where none were given. */
export const keptClusterLots = (v: ClusterLots): ClusterLots => ({
  on: v.on, count: v.count, minutes: v.minutes, lots: v.lots, until: v.until,
  days: v.days ? LOT_DAYS.filter((d) => v.days.includes(d)) : [...LOT_DAYS],
  // Left out where there is none, so a setting kept before the window reads (and fingerprints a saved replay) as it did.
  ...(v.pm ? { pm: { from: v.pm.from, until: v.pm.until, count: v.pm.count ?? v.count, minutes: v.pm.minutes ?? v.minutes, lots: v.pm.lots ?? v.lots } } : {}),
  ...(v.strong ? { strong: { count: v.strong.count, minutes: v.strong.minutes, lots: v.strong.lots } } : {}),
});
/** A kept setting, read: anything that will not read is off. */
export function parseClusterLots(raw: string | null | undefined): ClusterLots {
  if (!raw) return CLUSTER_LOTS_DEFAULT;
  try {
    const v = JSON.parse(raw) as ClusterLots;
    return clusterLotsProblems(v).length ? CLUSTER_LOTS_DEFAULT : keptClusterLots(v);
  } catch {
    return CLUSTER_LOTS_DEFAULT;
  }
}
export function minutesOfHhmm(hhmm: string): number { return Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5)); }
/** One window's burst: `count` or more sales on a side in `minutes`, at `lots` lots. */
export type ClusterWindow = { count: number; minutes: number; lots: number };
/**
 * The rule's windows as IST minutes, for the replay and the Calculator: the morning before `until`, the afternoon within
 * `pm` (from, until), each with its own count, minutes and lots.
 */
export type ClusterMinutes = ClusterWindow & { until: number; pm: (ClusterWindow & { from: number; until: number }) | null; strong?: ClusterWindow | null };
export const clusterMinutes = (s: ClusterLots): ClusterMinutes => {
  const k = keptClusterLots(s);
  return {
    count: k.count, minutes: k.minutes, lots: k.lots, until: minutesOfHhmm(k.until),
    pm: k.pm ? { count: k.pm.count, minutes: k.pm.minutes, lots: k.pm.lots, from: minutesOfHhmm(k.pm.from), until: minutesOfHhmm(k.pm.until) } : null,
    ...(k.strong ? { strong: { ...k.strong } } : {}),
  };
};
/** The window an IST minute is in, or null outside both. */
export function clusterWindowAt(m: ClusterMinutes, istMin: number): ClusterWindow | null {
  if (istMin < m.until) return { count: m.count, minutes: m.minutes, lots: m.lots };
  if (m.pm && istMin >= m.pm.from && istMin < m.pm.until) return { count: m.pm.count, minutes: m.pm.minutes, lots: m.pm.lots };
  return null;
}
/**
 * The lots a sale at this IST minute goes at by the rule, from `count(minutes)` -- the side's sales in those minutes,
 * this one included: the window's lots where its count is met, the strong burst's where that is met as well (morning
 * only). Null: outside the windows or short of the count. `n` and `strongN` are the counts, for the words.
 */
export function clusterHitAt(m: ClusterMinutes, istMin: number, count: (minutes: number) => number): { lots: number; window: ClusterWindow; n: number; strongN: number | null } | null {
  const w = clusterWindowAt(m, istMin);
  if (!w) return null;
  const n = count(w.minutes);
  if (n < w.count) return null;
  if (m.strong && istMin < m.until && m.strong.lots > w.lots) {
    const s = count(m.strong.minutes);
    if (s >= m.strong.count) return { lots: m.strong.lots, window: w, n, strongN: s };
  }
  return { lots: w.lots, window: w, n, strongN: null };
}
export const inClusterMinutes = (m: ClusterMinutes, istMin: number) => clusterWindowAt(m, istMin) !== null;
/** Within the rule's hours: from the day's start (IST midnight) to before `until`, and the afternoon window where it has one. */
export const clusterHours = (s: ClusterLots, istMin: number) => inClusterMinutes(clusterMinutes(s), istMin);
/** One of the rule's days (IST weekday). */
export const clusterDayOn = (s: ClusterLots, day: LotDay) => s.days.includes(day);

/**
 * The sales each account made, by side, kept for the rule's minutes (in memory: a restart forgets at most those minutes).
 * Written as a sale is made, read before the next one.
 */
export class ClusterLog {
  private readonly sales = new Map<string, number[]>();
  /** The longest any rule may look back. */
  private static readonly KEEP_MS = 30 * 60_000;
  note(account: number | null, side: 'CE' | 'PE', at: number): void {
    const k = `${account ?? 0}|${side}`;
    const list = (this.sales.get(k) ?? []).filter((t) => t > at - ClusterLog.KEEP_MS);
    list.push(at);
    this.sales.set(k, list);
  }
  /** Sales on this side in the last `minutes`, up to and at `at`. */
  count(account: number | null, side: 'CE' | 'PE', at: number, minutes: number): number {
    const from = at - minutes * 60_000;
    return (this.sales.get(`${account ?? 0}|${side}`) ?? []).filter((t) => t >= from && t <= at).length;
  }
}

/**
 * The lots a sale takes by the rule, before the margin is asked: null where it is off, not one of its days, outside its hours, short of the
 * count, or the sale's own lots are already as many. `before` is the side's sales in the window's minutes, this one not
 * counted: a count (the window's minutes are the caller's) or asked for the minutes of the window the moment is in.
 */
export function clusterLotsFor(s: ClusterLots, before: number | ((minutes: number) => number), at: number, own: number): { lots: number; why: string } | null {
  if (!s.on || !clusterDayOn(s, lotDayAt(at))) return null;
  const m = clusterMinutes(s);
  // A bare count is for the window's own minutes: the strong burst, which looks at other minutes, is not asked of it.
  const hit = clusterHitAt(typeof before === 'function' ? m : { ...m, strong: null }, istMinutes(at), (minutes) => (typeof before === 'function' ? before(minutes) : before) + 1);
  if (!hit || own >= hit.lots) return null;
  const w = hit.window;
  const strong = hit.strongN !== null && m.strong ? ` and ${hit.strongN} in ${m.strong.minutes} min (${m.strong.count}+)` : '';
  return { lots: hit.lots, why: `sell burst: ${hit.n} sales on this side in ${w.minutes} min (${w.count}+)${strong} → ${hit.lots} lots` };
}

/** Why the extra lots are not sold: the free margin short of what they hold. Null: they fit. Unknown free margin: not sold. */
export function clusterMarginWhy(freeUsd: number | null, extraUsd: number): string | null {
  if (freeUsd === null) return 'sell burst: free margin not known, sold at its own lots';
  if (!(extraUsd > 0) || freeUsd >= extraUsd) return null;
  return `sell burst: free margin $${freeUsd.toFixed(2)} short of the extra lots' $${extraUsd.toFixed(2)}, sold at its own lots`;
}
