/**
 * The 4-hour trend guard (owner, 12 Dec 2026: "4-hour guard ... build panu", from the 8 Dec loss-day study): no call sold
 * while the perp has risen `pct` per cent or more over the last `minutes` (240), no put while it has fallen as much. A
 * longer cousin of the momentum guard (one hour, 15 minutes): a trend that big runs on through the strikes sold into it.
 *
 * Replayed 13 Oct – 11 Dec 2026 on the desk as it stood at 12:00 on 12 Dec (flow skip 0.50, move exit off 08:00–09:00 and
 * from 15:00): net +₹2,364, losses ₹4,247 fewer, stop hits 7,056 → 6,784, losing days 6 → 5 (their sum −₹16,852 → −₹13,961);
 * without the 5–9 Dec crash +₹1,453, worst day −₹2,891 → −₹2,028. It acted on 7 days only (3 Dec +₹3,137, 7 Dec +₹911,
 * 21 Nov −₹934, 15 Nov −₹485). On 8 Dec 2026's settings: +₹2,193, losses ₹3,700 fewer.
 *
 * Read from the desk's own perp minutes (as the momentum guard reads them); a moment it cannot read holds nothing back.
 * Kept per account (`TREND_GUARD_KEY`); off until switched on. Sales only; open trades are not touched.
 *
 * `from` (owner, 23 Dec 2026: "afternoon matum 4h guard ... morning nala premium kedikthu", then "3% from 11:00"): the
 * guard holds back sales only from this IST time on; before it, it lets them through. Replayed 13 Oct-23 Dec on the live
 * settings: from 11:00 +₹273 for the same loss (better 4 days, worse 1), keeping 3 Dec and most of 7 Dec; from 13:00
 * loses 3 Dec. Absent: all day.
 */
export type TrendGuard = { on: boolean; pct: number; minutes: number; from?: string };
export const TREND_GUARD_KEY = 'signal_trend_guard';
export const TREND_GUARD_DEFAULT: TrendGuard = { on: false, pct: 3, minutes: 240 };

const num = (n: unknown, lo: number, hi: number): n is number => typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi;

/** What is wrong with a setting, in words; empty when it can be kept. */
export function trendGuardProblems(x: unknown): string[] {
  if (!x || typeof x !== 'object') return ['Give the switch, the move and the hours.'];
  const v = x as Partial<TrendGuard>;
  const bad: string[] = [];
  if (typeof v.on !== 'boolean') bad.push('The switch is on or off.');
  if (!num(v.pct, 0.5, 20)) bad.push('The move is 0.5% to 20%.');
  if (!num(v.minutes, 60, 720) || !Number.isInteger(v.minutes)) bad.push('The window is 60 to 720 whole minutes.');
  if (v.from !== undefined && v.from !== null && (typeof v.from !== 'string' || !HHMM.test(v.from))) bad.push('From is a time, HH:MM.');
  return bad;
}
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Only the setting's own fields; `from` left out where it is all day, so a setting kept before it reads as it did. */
export const keptTrendGuard = (v: TrendGuard): TrendGuard => ({ on: v.on, pct: v.pct, minutes: v.minutes, ...(v.from && v.from !== '00:00' ? { from: v.from } : {}) });
/** Within the guard's hours: from `from` (IST) to the day's end; all day where it has none. `istMin`: minutes from IST midnight. */
export const trendGuardHours = (s: TrendGuard, istMin: number) => !s.from || istMin >= Number(s.from.slice(0, 2)) * 60 + Number(s.from.slice(3, 5));
/** A kept setting, read: anything that will not read is off, with the study's numbers. */
export function parseTrendGuard(raw: string | null | undefined): TrendGuard {
  if (!raw) return TREND_GUARD_DEFAULT;
  try {
    const v = JSON.parse(raw) as TrendGuard;
    return trendGuardProblems(v).length ? TREND_GUARD_DEFAULT : keptTrendGuard(v);
  } catch {
    return TREND_GUARD_DEFAULT;
  }
}

const n0 = (x: number) => Math.round(x).toLocaleString('en-IN');
const hoursWords = (m: number) => (m % 60 === 0 ? `${m / 60} h` : `${m} min`);

/** Why a sale on this side is not made now, in words; null when it is made (off, no reading, or under the line). */
export function trendGuardWhy(s: TrendGuard, sells: 'CE' | 'PE' | null, perp: number | null, before: number | null): string | null {
  if (!s.on || sells === null || perp === null || before === null || !(before > 0)) return null;
  const mv = ((perp - before) / before) * 100;
  if (sells === 'CE' && mv >= s.pct - 1e-9) {
    return `the perp is up ${mv.toFixed(2)}% over ${hoursWords(s.minutes)} (${n0(before)} to ${n0(perp)}) -- the trend guard sells no call after a rise of ${s.pct}% or more`;
  }
  if (sells === 'PE' && -mv >= s.pct - 1e-9) {
    return `the perp is down ${(-mv).toFixed(2)}% over ${hoursWords(s.minutes)} (${n0(before)} to ${n0(perp)}) -- the trend guard sells no put after a fall of ${s.pct}% or more`;
  }
  return null;
}
