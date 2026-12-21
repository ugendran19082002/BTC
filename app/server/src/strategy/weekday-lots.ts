import { istWeekday } from './schedule.js';

/**
 * The weekday lots (owner, 21 Dec 2026: "weekday delta maari week days lot venunum, ui backend db"): the lots of a new
 * signal sale by the day of the week (IST), in place of the strategy's own -- one figure a day, Monday to Sunday, a day
 * left blank (null) keeping the strategy's own. Kept per account (`WEEKDAY_LOTS_KEY`); off until it is switched on.
 *
 * Only the size changes. Which signals are sold, the strike, the leverage, the target and the stop are as they were, and
 * the caps ("at most open", a side's, a strike's) count trades, not lots, so they let the same number of trades through at
 * twice the margin. Where the wallet cannot cover the lots the sale is refused, as any sale is. The session loss limit, a
 * per cent of the margin at most open, is worked out from the day's lots (`service.ts`, `sessionPctBase`). Open trades and
 * the burst's own trades are not touched.
 *
 * The weekday study of the same day (13 Oct - 20 Dec 2026, and BTC's own two years) found only Saturday and Sunday
 * reliably lower, in 24 of 27 months; no weekday was reliably better than the others.
 */
/** Sunday first, as `istWeekday` numbers them. */
export const LOT_DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export type LotDay = (typeof LOT_DAYS)[number];
export const LOT_DAY_NAMES: Record<LotDay, string> = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };
export type WeekdayLots = { on: boolean } & Record<LotDay, number | null>;
export const WEEKDAY_LOTS_KEY = 'signal_weekday_lots';
/** One lot every day (owner, 21 Dec 2026: "default 1"); an account with nothing saved is off, and sells the strategy's own. */
export const WEEKDAY_LOTS_DEFAULT: WeekdayLots = { on: false, mon: 1, tue: 1, wed: 1, thu: 1, fri: 1, sat: 1, sun: 1 };
/** The most lots a day may have: a typing slip above it is refused. */
export const WEEKDAY_LOTS_MAX = 10;

const readable = (n: unknown): n is number | null => n === null || (typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= WEEKDAY_LOTS_MAX);
/** What is wrong with a setting, in words; empty when it can be kept. A day left out is refused, not read as blank. */
export function weekdayLotsProblems(x: unknown): string[] {
  if (!x || typeof x !== 'object') return ['Give the switch and the lots of each day.'];
  const v = x as Partial<WeekdayLots>;
  const bad: string[] = [];
  if (typeof v.on !== 'boolean') bad.push('The switch is on or off.');
  for (const d of LOT_DAYS) if (!readable(v[d])) bad.push(`${LOT_DAY_NAMES[d]}'s lots are a whole number, 1 to ${WEEKDAY_LOTS_MAX}, or blank for the strategy's own.`);
  return bad;
}
/** Only the setting's own fields, as kept. */
export const keptWeekdayLots = (v: WeekdayLots): WeekdayLots => ({ on: v.on, mon: v.mon, tue: v.tue, wed: v.wed, thu: v.thu, fri: v.fri, sat: v.sat, sun: v.sun });
/** A kept setting, read: anything that will not read is off. */
export function parseWeekdayLots(raw: string | null | undefined): WeekdayLots {
  if (!raw) return WEEKDAY_LOTS_DEFAULT;
  try {
    const v = JSON.parse(raw) as WeekdayLots;
    return weekdayLotsProblems(v).length ? WEEKDAY_LOTS_DEFAULT : keptWeekdayLots(v);
  } catch {
    return WEEKDAY_LOTS_DEFAULT;
  }
}

/** The day of the week a moment falls on, in IST. */
export const lotDayAt = (nowMs: number): LotDay => LOT_DAYS[istWeekday(nowMs)]!;
/** The lots a day gives a new sale, and why in words; null: the strategy's own (off, or the day left blank). */
export function weekdayLotsOn(s: WeekdayLots, day: LotDay): { lots: number; day: LotDay; why: string } | null {
  const n = s.on ? s[day] : null;
  return n === null ? null : { lots: n, day, why: `${LOT_DAY_NAMES[day]} → ${n} lot${n === 1 ? '' : 's'}` };
}
export const weekdayLotsAt = (s: WeekdayLots, nowMs: number) => weekdayLotsOn(s, lotDayAt(nowMs));
