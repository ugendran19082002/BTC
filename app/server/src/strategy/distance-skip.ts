/**
 * The distance skip (owner, 7 Dec 2026: "csc ... ui backend db, user-friendly ui, build"): a new sale is not made while the
 * side it sells sits too far from BTC -- the call's own reference-delta strike (0.14) for a call, the put's for a put --
 * at or over the line of the session the clock is in. The line tightens through the day, as the distances shrink toward
 * expiry: 07:00–10:00 4.3%, 10:00–13:00 3.5%, 13:00–15:00 3%, 15:00–close 2.5%.
 *
 * 8 Dec 2026 (owner: "4.3% update ui backend db"): the first line 4% -> 4.3%, live on all 4 accounts from 11:18 IST. Line sweep
 * on the live set, 13 Oct – 7 Dec: 4.1% +₹400, 4.2% +₹701, 4.3% +₹827 (profit +1,406, loss +579), 4.4% +₹1,004, 4.5% −₹149
 * (the 4 Dec crash gets through: −₹1,313); worst day and losing days unchanged up to 4.4%.
 *
 * Replayed 13 Oct – 6 Dec 2026 on every live setting (the 7 Dec session study's "csc", best of 48 distance variants):
 * net +₹2,644, losses ₹5,836 fewer, profit ₹3,192 less, SL hits 5,464 → 4,964, losing days' sum −₹7,249 → −₹5,073, worst
 * day unchanged (3 Dec). It fired on 4 days only -- 4 Dec +₹2,453, 5 Dec +₹848, 21 Nov +₹206, 6 Dec −₹862: crash insurance.
 *
 * 13 Dec 2026 (owner: "under 0.6% skip add ui backend db update"): each session may also have a line underneath
 * (`under`, blank = none): no sale while the side's own strike is closer to BTC than that -- a quick move reaches a strike
 * that near (13 Dec: the 13:00–15:00 calls at 0.76%, 15:00–close at 0.57%, stopped on the 16:00 slide). Bucket study on the
 * live set, 13 Oct – 11 Dec: under 0.6% after 13:00 earns ₹0.38 a trade with 11% stops (13–15) and −₹0.25 with 18% (15–close),
 * while before 13:00 it is among the best (SL 0–1%). Replay, every session under 0.5%: net +₹432, losses ₹1,027 fewer, SL hits
 * −210; 13–15 under 0.8% and 15–close under 0.6%: net −₹625, losses ₹3,844 fewer. Blank on every row unless set.
 *
 * Read from the desk's own minute record (`sideReadings`, distance-delta.ts), as the replay read it; a minute it cannot
 * give sells as before. Kept per account (`DISTANCE_SKIP_KEY`); off until it is switched on. Open trades are not touched.
 */
export type DistanceSkipRow = { from: string; to: string | null; atLeast: number; under: number | null };
export type DistanceSkip = { on: boolean; ref: number; rows: DistanceSkipRow[] };
export const DISTANCE_SKIP_KEY = 'signal_distance_skip';
/** The replay's sessions and lines, offered when it is switched on. */
export const DISTANCE_SKIP_DEFAULT: DistanceSkip = {
  on: false, ref: 0.14,
  rows: [
    { from: '07:00', to: '10:00', atLeast: 4.3, under: null }, { from: '10:00', to: '13:00', atLeast: 3.5, under: null },
    { from: '13:00', to: '15:00', atLeast: 3, under: null }, { from: '15:00', to: null, atLeast: 2.5, under: null },
  ],
};

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const mins = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
const num = (n: unknown, lo: number, hi: number): n is number => typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi;

/** What is wrong with a setting, in words; empty when it can be kept. */
export function distanceSkipProblems(x: unknown): string[] {
  if (!x || typeof x !== 'object') return ['Give the switch, the reference delta and the sessions.'];
  const v = x as Partial<DistanceSkip>;
  const bad: string[] = [];
  if (typeof v.on !== 'boolean') bad.push('The switch is on or off.');
  if (!num(v.ref, 0.02, 0.5)) bad.push('The reference delta is 0.02 to 0.5.');
  if (!Array.isArray(v.rows) || v.rows.length < 1 || v.rows.length > 8) { bad.push('Give 1 to 8 sessions.'); return bad; }
  let prevEnd: number | null = null;
  v.rows.forEach((r, i) => {
    const n = `Session ${i + 1}`;
    if (!r || typeof r !== 'object') { bad.push(`${n} is a start, an end and a line.`); return; }
    if (typeof r.from !== 'string' || !HM.test(r.from)) { bad.push(`${n} starts at a time, HH:MM.`); return; }
    if (r.to !== null && (typeof r.to !== 'string' || !HM.test(r.to))) { bad.push(`${n} ends at a time, HH:MM, or at the close.`); return; }
    if (r.to !== null && mins(r.to) <= mins(r.from)) bad.push(`${n} ends after it starts.`);
    if (!num(r.atLeast, 0.5, 10)) bad.push(`${n}'s line is 0.5% to 10%.`);
    // The line underneath (13 Dec 2026): absent or blank is none; else 0.1% to 5%, and under the line above.
    const u = (r as { under?: unknown }).under;
    if (u !== undefined && u !== null) {
      if (!num(u, 0.1, 5)) bad.push(`${n}'s too-close line is 0.1% to 5%, or blank for none.`);
      else if (num(r.atLeast, 0.5, 10) && !(u < r.atLeast)) bad.push(`${n}'s too-close line is under its too-far line.`);
    }
    if (prevEnd === null && i > 0) bad.push(`Only the last session runs to the close.`);
    else if (prevEnd !== null && mins(r.from) < prevEnd) bad.push(`${n} starts before the one above it ends.`);
    prevEnd = r.to === null ? null : mins(r.to);
  });
  return [...new Set(bad)];
}
/** A kept setting, read: anything that will not read is off, with the replay's sessions. */
export function parseDistanceSkip(raw: string | null | undefined): DistanceSkip {
  if (!raw) return DISTANCE_SKIP_DEFAULT;
  try {
    const v = JSON.parse(raw) as DistanceSkip;
    return distanceSkipProblems(v).length ? DISTANCE_SKIP_DEFAULT : keptDistanceSkip(v);
  } catch {
    return DISTANCE_SKIP_DEFAULT;
  }
}
/** Only the setting's own fields, as kept. */
export const keptDistanceSkip = (v: DistanceSkip): DistanceSkip =>
  ({ on: v.on, ref: v.ref, rows: v.rows.map((r) => ({ from: r.from, to: r.to, atLeast: r.atLeast, under: r.under ?? null })) });

/** The session the clock is in (IST minutes of the day), or null: none covers it, and nothing is skipped. */
export function skipRowAt(s: DistanceSkip, istMin: number): DistanceSkipRow | null {
  return s.rows.find((r) => istMin >= mins(r.from) && (r.to === null || istMin < mins(r.to))) ?? null;
}
const span = (r: DistanceSkipRow) => `${r.from}–${r.to ?? 'close'}`;

/**
 * Why a sale on this side is not made now, in words; null when it is made: the rule off, no session now, no reading of
 * the side, or the side between the session's lines (at or over `under` where it has one, and under `atLeast`).
 */
export function distanceSkipWhy(s: DistanceSkip, side: 'CE' | 'PE', dist: number | null, istMin: number): string | null {
  if (!s.on) return null;
  const r = skipRowAt(s, istMin);
  if (!r || dist === null) return null;
  if (r.under !== null && r.under !== undefined && dist < r.under - 1e-9) {
    return `distance skip: the ${side} ${s.ref} delta strike is ${dist.toFixed(2)}% from BTC, under ${r.under}% (${span(r)}) -- too close to sell now`;
  }
  if (dist < r.atLeast - 1e-9) return null;
  return `distance skip: the ${side} ${s.ref} delta strike is ${dist.toFixed(2)}% from BTC, at or over ${r.atLeast}% (${span(r)}) -- too far out to sell now`;
}
