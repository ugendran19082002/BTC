import { istMinutes, istWeekday } from './schedule.js';

/**
 * The weekend delta (owner, 14 Dec 2026: "Weekend AM 0.09 build ui backend db, full day 0.09 ... enable/disable, morning,
 * afternoon"): on Saturday and Sunday (IST) a new sale by a delta rule takes this account's weekend delta in place of the
 * strategy's own -- one for the morning, one from 13:00 -- a strike further out in the thin weekend market. Monday to
 * Friday is not touched.
 *
 * Replayed over the 18 weekend days of 17 Oct – 13 Dec 2026 on every live setting (morning 0.11 → 0.09, afternoon 0.09 as
 * it was): +₹432 net, ₹4,847 less loss, 5 Dec −₹5,119 → −₹3,594; better on 3 of those days, worse on 8. An afternoon delta
 * under 0.09 lost money at every value tried (0.08 to 0.05).
 *
 * Read after the BTC-level delta, which it replaces on a weekend; the distance rule (distance-delta.ts), where it fires, is
 * read after this one and wins, as in the replay. Kept per account (`WEEKEND_DELTA_KEY`); off until it is switched on.
 * Open trades are not touched.
 */
export type WeekendDelta = { on: boolean; am: number; pm: number };
export const WEEKEND_DELTA_KEY = 'signal_weekend_delta';
export const WEEKEND_DELTA_DEFAULT: WeekendDelta = { on: false, am: 0.09, pm: 0.09 };
export const WEEKEND_DELTA_MIN = 0.03;
export const WEEKEND_DELTA_MAX = 0.15;
/** The afternoon's start, IST. */
export const WEEKEND_PM_FROM_MIN = 13 * 60;

const delta = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= WEEKEND_DELTA_MIN && n <= WEEKEND_DELTA_MAX;
/** What is wrong with a setting, in words; empty when it can be kept. */
export function weekendDeltaProblems(x: unknown): string[] {
  if (!x || typeof x !== 'object') return ['Give the switch, the morning delta and the afternoon delta.'];
  const v = x as Partial<WeekendDelta>;
  const bad: string[] = [];
  if (typeof v.on !== 'boolean') bad.push('The switch is on or off.');
  if (!delta(v.am)) bad.push(`The morning delta is ${WEEKEND_DELTA_MIN} to ${WEEKEND_DELTA_MAX}.`);
  if (!delta(v.pm)) bad.push(`The afternoon delta is ${WEEKEND_DELTA_MIN} to ${WEEKEND_DELTA_MAX}.`);
  return bad;
}
/** Only the setting's own fields, as kept. */
export const keptWeekendDelta = (v: WeekendDelta): WeekendDelta => ({ on: v.on, am: v.am, pm: v.pm });
/** A kept setting, read: anything that will not read is off. */
export function parseWeekendDelta(raw: string | null | undefined): WeekendDelta {
  if (!raw) return WEEKEND_DELTA_DEFAULT;
  try {
    const v = JSON.parse(raw) as WeekendDelta;
    return weekendDeltaProblems(v).length ? WEEKEND_DELTA_DEFAULT : keptWeekendDelta(v);
  } catch {
    return WEEKEND_DELTA_DEFAULT;
  }
}

/** Saturday or Sunday, in IST. */
export const isWeekendIst = (nowMs: number): boolean => { const d = istWeekday(nowMs); return d === 0 || d === 6; };
/** The delta a sale takes at a moment, and why in words; null: the strategy's own (off, or not a weekend). */
export function weekendDeltaAt(s: WeekendDelta, nowMs: number): { delta: number; part: 'am' | 'pm'; why: string } | null {
  if (!s.on || !isWeekendIst(nowMs)) return null;
  const pm = istMinutes(nowMs) >= WEEKEND_PM_FROM_MIN;
  const d = pm ? s.pm : s.am;
  return { delta: d, part: pm ? 'pm' : 'am', why: `weekend ${pm ? 'afternoon' : 'morning'} → delta ${d}` };
}
