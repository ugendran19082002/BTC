/**
 * The wipe-out re-entry skip (owner, 12 Dec 2026: "wipe-out re-entry skip ... build panu", from the profit/loss-day
 * pattern study): a new sale is not made while the account has `maxOpen` (19) or fewer trades open on that side -- the
 * side has usually just been stopped out -- AND the market is in a bad state to sell into again: dead quiet (BTC's
 * volume over the last 15 finished minutes at `volRatio` (0.67) or less of the last 2 hours') or still jumping (ATM IV up
 * `ivPts` (2.9) vol points or more over the last `ivMinutes` (30)). Within `from`–`to` (07:00–17:30).
 *
 * In the study, sales made in that state stopped out 24–33% of the time against about 6% otherwise. Replayed 13 Oct –
 * 11 Dec 2026 on the live setup of 12 Dec morning (flow skip 0.50): net +₹2,389, losses ₹6,070 fewer, stop hits 6,369 →
 * 5,915, losing days' sum −₹12,331 → −₹9,900; worst day −₹3,370 → −₹3,660 (9 Dec); without the 5–9 Dec crash +₹2,687 and
 * worst day −₹2,891 → −₹1,622. About 1.4% of sales skipped.
 *
 * Volume from `trade_flow_1m` (flow-skip.ts's reading), IV from the desk's one-minute board (atm-iv.ts, as the IV spike
 * guard). A reading the record cannot give does not count toward the skip. Kept per account (`WIPE_SKIP_KEY`); off until
 * switched on. Sales only; open trades are not touched.
 */
export type WipeSkip = { on: boolean; maxOpen: number; volRatio: number; ivPts: number; ivMinutes: number; from: string; to: string };
export const WIPE_SKIP_KEY = 'signal_wipe_skip';
export const WIPE_SKIP_DEFAULT: WipeSkip = { on: false, maxOpen: 19, volRatio: 0.67, ivPts: 2.9, ivMinutes: 30, from: '07:00', to: '17:30' };

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const mins = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
const num = (n: unknown, lo: number, hi: number): n is number => typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi;

/** What is wrong with a setting, in words; empty when it can be kept. */
export function wipeSkipProblems(x: unknown): string[] {
  if (!x || typeof x !== 'object') return ['Give the switch, the open count, the volume ratio, the IV rise and the hours.'];
  const v = x as Partial<WipeSkip>;
  const bad: string[] = [];
  if (typeof v.on !== 'boolean') bad.push('The switch is on or off.');
  if (!num(v.maxOpen, 0, 500) || !Number.isInteger(v.maxOpen)) bad.push('The open count is a whole number, 0 to 500.');
  if (!num(v.volRatio, 0.05, 1)) bad.push('The quiet volume ratio is 0.05 to 1 times.');
  if (!num(v.ivPts, 0.5, 30)) bad.push('The IV rise is 0.5 to 30 vol points.');
  if (!num(v.ivMinutes, 5, 120) || !Number.isInteger(v.ivMinutes)) bad.push('The IV window is 5 to 120 whole minutes.');
  if (typeof v.from !== 'string' || !HM.test(v.from) || typeof v.to !== 'string' || !HM.test(v.to)) bad.push('The hours are a start and an end, HH:MM.');
  else if (v.from === v.to) bad.push('The hours start and end at different times.');
  return bad;
}
export const keptWipeSkip = (v: WipeSkip): WipeSkip =>
  ({ on: v.on, maxOpen: v.maxOpen, volRatio: v.volRatio, ivPts: v.ivPts, ivMinutes: v.ivMinutes, from: v.from, to: v.to });
/** A kept setting, read: anything that will not read is off, with the study's numbers. */
export function parseWipeSkip(raw: string | null | undefined): WipeSkip {
  if (!raw) return WIPE_SKIP_DEFAULT;
  try {
    const v = JSON.parse(raw) as WipeSkip;
    return wipeSkipProblems(v).length ? WIPE_SKIP_DEFAULT : keptWipeSkip(v);
  } catch {
    return WIPE_SKIP_DEFAULT;
  }
}

/** Whether the hours cover an IST minute of the day; hours that end at or before they start run over midnight. */
export function wipeSkipHours(s: WipeSkip, istMin: number): boolean {
  const a = mins(s.from), b = mins(s.to);
  return a < b ? istMin >= a && istMin < b : istMin >= a || istMin < b;
}

/** What the rule reads at a moment: the side's open trades, the volume ratio, ATM IV now and `ivMinutes` before (fractions). */
export type WipeReading = { openOnSide: number; volRatio: number | null; ivNow: number | null; ivBefore: number | null };

/** Why a sale on this side is not made now, in words; null when it is made. */
export function wipeSkipWhy(s: WipeSkip, side: 'CE' | 'PE', r: WipeReading, istMin: number): string | null {
  if (!s.on || !wipeSkipHours(s, istMin) || r.openOnSide > s.maxOpen) return null;
  const quiet = r.volRatio !== null && r.volRatio <= s.volRatio + 1e-9;
  const ivUp = r.ivNow !== null && r.ivBefore !== null ? (r.ivNow - r.ivBefore) * 100 : null;
  const jumping = ivUp !== null && ivUp >= s.ivPts - 1e-9;
  if (!quiet && !jumping) return null;
  const state = quiet
    ? `volume over the last 15 minutes is ${r.volRatio!.toFixed(2)}× the last 2 hours' (quiet, ${s.volRatio}× or less)`
    : `ATM IV is up ${ivUp!.toFixed(1)} pts over ${s.ivMinutes} min (${s.ivPts} pts or more)`;
  return `wipe-out skip: only ${r.openOnSide} ${side} open (${s.maxOpen} or fewer) and ${state} -- no ${side === 'CE' ? 'call' : 'put'} sold into it (${s.from}–${s.to})`;
}
