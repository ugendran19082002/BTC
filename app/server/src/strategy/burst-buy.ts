/**
 * The burst buy (owner, 15 Dec 2026: "Trigger 125 SL or move-exit hits on one side within 3 minutes ... Strike 0.6 delta,
 * 100 lots, sell all at +100%, at 120 minutes held, whichever comes first, stop −50% // ui backend db"): when the desk's
 * own sales are being stopped out in a burst on one side, the move that is hurting them is bought.
 *
 * Studied on the current-settings replay, 13 Oct – 14 Dec 2026 (the 15 Dec R&D): 8 buys, +₹20.7k net on the weekend-delta
 * base; a full target at +100% beat trailing, entry-floor trailing, step targets and a 60 / 40 split; 0.6 delta the best
 * net. It rests on few buys -- hence paper first: each trigger is priced and followed on the 10-second book and written
 * down, and no order is sent (`mode: 'paper'`; live orders are a later, separate step).
 *
 * As studied, exactly:
 *  - a hit is a sale of ANY of the desk's accounts closed by its stop (option SL, or the exchange's stop) or a BTC move
 *    exit (fast or slow), counted by the side sold (CE / PE) at the moment it went flat;
 *  - `hits` of them on one side within `windowMin` minutes trigger, at most once per `rearmMin` per side;
 *  - the buy is made at the next minute's start, not after `lastEntry` (IST);
 *  - "flow calm": the perp's taker-buy share over the last 5 finished minutes less the 10 before, signed toward the move
 *    (up for CE, down for PE), under `flowMax`; at or over it the trigger is written down as skipped;
 *  - the same side as the sales stopped (calls stopped: BTC jumped, so a call is bought), the strike whose delta is
 *    nearest `delta`, bought at the offer;
 *  - out at the first of: the bid at +`targetPct`%, the bid at −`stopPct`%, `holdMin` minutes held, the session's end.
 *
 * The buy is split into exit rows (`legs`, owner 15 Dec 2026: "1 row add ... total 12 split 3, 2 lot tgt 100%, 1 lot held
 * end no tgt"): each row its own lots, target, stop and time held, each a blank (null) for none -- a row with none is held
 * to the session's end. All rows are bought together at the one price; each is sold on its own.
 *
 * Each row may trail its stop (owner, 15 Dec 2026: "trailing SL 2 field move point, trailing point, pt / %, every row"): for
 * every `move` the bid has gone over the price bought (at its best), the stop goes up by `by` -- both in points or both in
 * % of the price bought. A trail needs a stop to move.
 *
 * Or "% from peak" (`unit: 'peak'`, owner 16 Dec 2026: "add dropdown + this logic"): once the best bid has reached `move`%
 * over the price bought, the stop is `by`% under that best bid, and only ever moves up; until then, the row's own stop.
 * Move 100 / by 40: from a doubled price, the stop is 60% of the best bid -- at worst about +20% once it has doubled.
 *
 * Or "stop to entry" (`unit: 'entry'`, owner 22 Dec 2026: "price 60% reach entry level move SL"): once the best bid has
 * reached `move`% over the price bought, the stop goes up to the price bought + `by`% (0: the price bought itself) and stays
 * there; until then, the row's own stop. Study 22 Dec (13 Oct–21 Dec, per account): +60% / 0 with the 15:00 30% late trail,
 * real closes +₹14,852 / loss −₹1,153 vs hold +₹14,197 / −₹1,919; replay +₹16,237 vs +₹18,555 (two buys came back to entry).
 *
 * Paper or live (owner, 15 Dec 2026: "paper trade vena, live trade panunum"): on paper each row is priced and followed, no
 * order sent; live, each row is its own order on Delta, bought at the offer (the engine's one opening in its sell-only
 * gate: `origin: 'burst'`), and sold by the desk's close when its exit is reached on the 10-second book.
 *
 * Kept once for the whole desk (`BURST_BUY_KEY`, no account; owner 15 Dec 2026: "acocunt wise vaikatha"): on, every
 * account the desk runs buys the rows' lots. Off until switched on.
 * A setting kept before the rows (one `lots`, `targetPct`, `stopPct`, `holdMin`) reads as one row.
 */
/**
 * A row's trailing stop: for every `move` over the price bought, the stop up by `by`, in points or % of the price bought;
 * or, `peak`, from `move`% over the price bought the stop `by`% under the best bid; or, `entry`, from `move`% over the price
 * bought the stop at the price bought + `by`%.
 */
/**
 * `more` (24 Dec 2026, owner: "at +60% -> stop +30% + at +80% -> stop at entry ... ui backend db"): stop to entry's further
 * steps, each from its own `move`% over the price bought to the price bought + its `by`%. The stop is the highest any step
 * reached gives -- a stop never comes down -- so a later step with a lower lock never moves it.
 */
export type BurstTrailStep = { move: number; by: number };
export const BURST_TRAIL_STEPS_MAX = 4;
export type BurstTrail = { move: number; by: number; unit: 'pt' | 'pct' | 'peak' | 'entry'; more?: BurstTrailStep[] };
export type BurstLeg = {
  lots: number;
  /** +% over the price bought; null: no target. */
  targetPct: number | null;
  /** −% under the price bought; null: no stop. */
  stopPct: number | null;
  /** Minutes held before it is sold whatever the price; null: to the target, the stop or the session's end. */
  holdMin: number | null;
  /** null: the stop stays where it was put. */
  trail: BurstTrail | null;
  /**
   * The accounts this row buys on (owner, 15 Dec 2026: "row la account choose"); missing or null: every account the desk
   * runs. Kept only when chosen, so a row from before reads as every account.
   */
  accounts?: number[] | null;
};
/** Whether a row buys on this account. */
export const legOnAccount = (l: BurstLeg, account: number): boolean => !l.accounts || l.accounts.includes(account);
export const BURST_LEGS_MAX = 6;
export type BurstBuy = {
  on: boolean;
  /** Paper: priced and followed, no order sent. Live: each row bought and sold on Delta. */
  mode: 'paper' | 'live';
  hits: number; windowMin: number; rearmMin: number;
  /** The flow-calm line; null: not checked. */
  flowMax: number | null;
  /**
   * The "not blown up" line (owner, 15 Dec 2026: "not blown up check build panu"): no buy when the side's strike nearest delta
   * 0.14 at 07:00 IST is up more than this % (its mark now against its mark at 07:00). The replay's line was 60. Before 07:00,
   * or no such strike or mark: not checked. null (or missing, on a setting from before it): off.
   */
  blowMax?: number | null;
  /**
   * The "not late" line (owner, 15 Dec 2026: "Wide 4h ≤ 1.5% ui backend db code"): no buy when BTC has already moved more
   * than this % toward the side bought over the last `BURST_MOVE_MIN` minutes (up for CE, down for PE; the 10-second book's
   * spot at the buy minute against 4 hours before) -- a late burst, the move mostly done. The replay's line was 1.5 (the
   * "Wide" setting, 13 Oct – 14 Dec: 9 buys of 13 kept, loss −₹10.6k → −₹4.8k). No spot either time: not checked.
   * null (or missing, on a setting from before it): off.
   */
  moveMax?: number | null;
  /**
   * The "not a blow-off" line (owner, 15 Dec 2026: "+ volume check (> 3.5 times) ... build ui backend db"): no buy when the
   * perp's volume per minute over the last `BURST_VOL_NOW_MIN` minutes is more than this many times its per-minute average
   * over the `BURST_VOL_BASE_MIN` minutes before them (`volumeSurge`) -- a panic spike, the move spent. The replay's line was
   * 3.5 (13 Oct – 14 Dec: it skipped 23 Nov ×4.03 and 29 Nov ×4.99, both losers, and no winner; 3 Dec was ×2.08; across all
   * 56 bursts, those over it lost −₹2,080 on average, the rest made +₹2,036). No volume to compare with: not checked.
   * null (or missing, on a setting from before it): off.
   */
  volMax?: number | null;
  /**
   * The "BTC 15-min move" line (owner, 17 Dec 2026: "Best B ... BTC 15-min move ≤ 1% ... ui backend db build"): no buy when
   * BTC has already moved more than this % toward the side over the last `BURST_MOVE15_MIN` minutes (the 10-second book's
   * spot at the buy minute against 15 minutes before) -- the burst's jump already made. The sweep's line was 1 (13 Oct – 17 Dec,
   * "Best B": 9 buys, +₹91.2k, no loss). No spot either time: not checked. null (or missing): off.
   */
  move15Max?: number | null;
  /**
   * The IV line (owner, 17 Dec 2026: "IV ≤ 80%"): no buy when the at-the-money call's IV (`option_snapshots_1m`, the call
   * nearest delta 0.5, its mark IV) at the buy minute is over this %, options already dear. The sweep's line was 80. No such
   * call on the record: not checked. null (or missing): off.
   */
  ivMax?: number | null;
  /**
   * The late trail (owner, 16 Dec 2026: "EXPIRY varikum hold pana danger ... build both switches, off by default"): from
   * `at` (IST, on the session's last day), every row still held is sold once its bid falls `pct`% under its best bid since
   * `at` (since bought, if bought later) -- a winner held to expiry is not given back on a late turn. The replay, 13 Oct –
   * 16 Dec at 100 lots, 16:30 / 30%: −₹267 net, loss −₹1.3k smaller, 7 → 5 of 9 rule 1 buys held to 17:29. Read off the
   * rule's setting now, so switching it on reaches rows already bought. Missing or null: off.
   */
  lateTrail?: BurstLateTrail | null;
  /**
   * The first burst a side only (owner, 16 Dec 2026, from the 12:37 second burst): a side's second trigger of this rule in
   * the session -- bought or skipped, the first one counts -- is not bought. The replay, rule 2, 13 Oct – 16 Dec: −₹280 net,
   * loss −₹3.2k → −₹1.2k (two such bursts: 4 Nov 10:19 +₹2.3k, 16 Dec 12:37 −₹2.0k); on rule 1 it lost ₹7.5k (4 Nov 10:19
   * made +₹9.5k). Missing or false: off.
   */
  firstOnly?: boolean;
  /**
   * Buy at once (owner, 22 Dec 2026: "jump aaka thaduka ... buy edukama poria kudathu -- build pannu"): the buy is sent the
   * moment the burst is counted (the 10-second book's newest look), not at the next minute, at the offer + 5% and chased to
   * the first offer + 15% (`BURST_FAST_SLIP`, `BURST_FAST_CHASE_MAX`). On 22 Dec 10:56:27 the next-minute order went out at
   * 10:57:15 and filled at the first offer + 10% (the put ran with BTC −116 pts in 30 s). The 10-second book, 27 bursts 30 Nov
   * – 22 Dec: next minute + 2% / 10%: 26 bought, 1 missed, worst +13.4% over the burst's offer; at once + 5% / 15%: 27 of 27,
   * worst +7.4%, on average ₹5 more a buy an account. Missing or false: off (the next minute, + 2% / 10%, as before).
   */
  fast?: boolean;
  /**
   * Lots by time of day (owner, 16 Dec 2026: "150 before 11:00, 100 to 14:00, 50 after ... update ui backend db"): each
   * row's lots × the band's % at the buy -- the first band whose `until` (IST, on the session's last day) is still ahead;
   * the last band (`until` null) to the session's end. Rounded to whole lots; a row at 0 is not bought. The replay, 13 Oct
   * – 16 Dec, 150 / 100 / 50 at 11:00 / 14:00: +₹129.3k against +₹97.9k at 100 always, loss −₹5.3k against −₹6.6k (before
   * 11:00 8 of 8 buys won, +₹8.8k a buy; after 14:00 5 of 7, +₹1.0k) -- on 8 morning buys. Missing or null: the rows' lots.
   */
  sizeByTime?: BurstSizeBand[] | null;
  delta: number;
  /** The exit rows, 1 to `BURST_LEGS_MAX`; the buy is their lots together. */
  legs: BurstLeg[];
  /** No buy from this time on (IST, HH:MM). */
  lastEntry: string;
  /**
   * No buy before this time (IST, HH:MM; owner, 16 Dec 2026: "last buy time iruku first buy time venum"), counted from the
   * session's start at 17:30 as `lastEntry` is: a burst before it is not bought (and re-arms, as one after the last buy
   * does). Missing or null: from the session's start.
   */
  firstEntry?: string | null;
};
export type BurstLateTrail = { at: string; pct: number };
/** A band of `BurstBuy.sizeByTime`: the rows' lots at `pct`% for a buy before `until` (null: to the session's end). */
export type BurstSizeBand = { until: string | null; pct: number };
export const BURST_SIZE_BANDS_MAX = 4;
export const BURST_BUY_KEY = 'signal_burst_buy';
/**
 * Which rule a record was bought by: 1, or 2 on a record from 15–17 Dec 2026, when a second rule (`signal_burst_buy_2`) ran
 * next to the first. One rule since 17 Dec 2026 (owner: "rule 1 rul2 remove keep build alone buy burst"); its key is no
 * longer read, its records are kept.
 */
export type BurstRuleNo = 1 | 2;
export const BURST_BUY_DEFAULT: BurstBuy = {
  on: false, mode: 'paper', hits: 125, windowMin: 3, rearmMin: 30, flowMax: 2, blowMax: null, moveMax: null, volMax: null, move15Max: null, ivMax: null, delta: 0.6, legs: [{ lots: 100, targetPct: 100, stopPct: 50, holdMin: 120, trail: null }], lastEntry: '17:20',
};
/** The "not late" check's look-back: BTC's move over these minutes before the buy. */
export const BURST_MOVE_MIN = 240;
/** The "BTC 15-min move" check's look-back. */
export const BURST_MOVE15_MIN = 15;
/** The volume check's windows: the last 15 minutes against the 4 hours before them (minutes before the buy). */
export const BURST_VOL_NOW_MIN = 15;
export const BURST_VOL_BASE_MIN = 240;
/** The session's end: an open buy is sold here at the latest (IST minutes; the daily contract expires at 17:30). */
export const BURST_SESSION_END_MIN = 17 * 60 + 29;

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const hmMin = (hm: string): number => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
const num = (n: unknown, lo: number, hi: number): n is number => typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi;
const int = (n: unknown, lo: number, hi: number): n is number => num(n, lo, hi) && Number.isInteger(n);

/** A setting kept before the exit rows (one `lots` / `targetPct` / `stopPct` / `holdMin`): its one row. Anything else as it is. */
function withLegs(x: unknown): unknown {
  if (!x || typeof x !== 'object' || 'legs' in x) return x;
  const { lots, targetPct, stopPct, holdMin, ...rest } = x as Record<string, unknown>;
  return { ...rest, legs: [{ lots, targetPct, stopPct, holdMin, trail: null }] };
}
/** What is wrong with one exit row (`n` from 1), in words. */
function legProblems(l: unknown, n: number): string[] {
  if (!l || typeof l !== 'object') return [`Row ${n}: give its lots.`];
  const v = l as Partial<BurstLeg>, bad: string[] = [];
  if (!int(v.lots, 1, 500)) bad.push(`Row ${n}: the lots are a whole number, 1 to 500.`);
  if (v.targetPct !== null && !num(v.targetPct, 5, 2_000)) bad.push(`Row ${n}: the target is 5% to 2,000% over the price bought, or blank (none).`);
  if (v.stopPct !== null && !num(v.stopPct, 5, 95)) bad.push(`Row ${n}: the stop is 5% to 95% under the price bought, or blank (none).`);
  if (v.holdMin !== null && !int(v.holdMin, 1, 1_440)) bad.push(`Row ${n}: held at most 1 to 1,440 whole minutes, or blank (to the session's end).`);
  const t = (v as { trail?: unknown }).trail;
  if (t !== null && t !== undefined) {
    const x = t as Partial<BurstTrail>;
    if (x.unit !== 'pt' && x.unit !== 'pct' && x.unit !== 'peak' && x.unit !== 'entry') bad.push(`Row ${n}: the trail is in points, %, % from peak or stop to entry.`);
    else if (x.unit === 'entry') {
      if (!num(x.move, 1, 1_000) || !num(x.by, 0, 1_000) || (x.by as number) >= (x.move as number)) bad.push(`Row ${n}: stop to entry starts 1% to 1,000% over the price bought, and locks 0% or more over it, less than the start.`);
      const more = (x as { more?: unknown }).more;
      if (more !== undefined && more !== null) {
        if (!Array.isArray(more) || more.length > BURST_TRAIL_STEPS_MAX) bad.push(`Row ${n}: stop to entry has at most ${BURST_TRAIL_STEPS_MAX} more steps.`);
        else {
          let last = x.move as number;
          for (const [k, st] of more.entries()) {
            const m = (st as Partial<BurstTrailStep> | null)?.move, b = (st as Partial<BurstTrailStep> | null)?.by;
            if (!num(m, 1, 1_000) || !num(b, 0, 1_000) || (b as number) >= (m as number) || (m as number) <= last) {
              bad.push(`Row ${n}: step ${k + 2} starts higher than the step before it, 1% to 1,000% over the price bought, and locks 0% or more over it, less than its start.`);
              break;
            }
            last = m as number;
          }
        }
      }
    } else if (x.unit === 'peak') {
      if (!num(x.move, 1, 1_000) || !num(x.by, 1, 95)) bad.push(`Row ${n}: % from peak starts 1% to 1,000% over the price bought, and stays 1% to 95% under the best bid.`);
    } else if (!num(x.move, x.unit === 'pct' ? 1 : 0.1, x.unit === 'pct' ? 1_000 : 100_000) || !num(x.by, x.unit === 'pct' ? 1 : 0.1, x.unit === 'pct' ? 1_000 : 100_000)) {
      bad.push(x.unit === 'pct' ? `Row ${n}: the trail's move and step are 1% to 1,000%.` : `Row ${n}: the trail's move and step are 0.1 to 100,000 points.`);
    }
    if (v.stopPct === null) bad.push(`Row ${n}: a trail moves the stop: give the stop too.`);
  }
  const a = v.accounts;
  if (a !== null && a !== undefined && (!Array.isArray(a) || a.length < 1 || a.length > 50 || !a.every((x) => int(x, 1, 2 ** 31 - 1)) || new Set(a).size !== a.length)) {
    bad.push(`Row ${n}: its accounts are one or more accounts, each once, or every account.`);
  }
  return bad;
}
/** What is wrong with a setting's lots by time (the burst buy's and the burst sell's), in words; none kept: nothing. */
export function sizeBandProblems(b: unknown): string[] {
  if (b === undefined || b === null) return [];
  if (!Array.isArray(b) || b.length < 1 || b.length > BURST_SIZE_BANDS_MAX) return [`Lots by time: 1 to ${BURST_SIZE_BANDS_MAX} bands.`];
  const bad: string[] = [];
  let last = -1;
  b.forEach((x: Partial<BurstSizeBand> | null, i) => {
    const end = i === b.length - 1;
    if (!x || !int(x.pct, 0, 300)) bad.push(`Lots by time, band ${i + 1}: 0% to 300% of the rows' lots, whole.`);
    if (end ? x?.until !== null : typeof x?.until !== 'string' || !HM.test(x.until) || hmMin(x.until) >= BURST_SESSION_END_MIN || hmMin(x.until) <= last) {
      bad.push(end ? 'Lots by time: the last band runs to the session\'s end (no time).' : `Lots by time, band ${i + 1}: a time before 17:29, after the band before it.`);
    }
    if (!end && typeof x?.until === 'string' && HM.test(x.until)) last = hmMin(x.until);
  });
  return bad;
}
/** What is wrong with the 15-minute move and IV lines (the burst buy's and the burst sell's), in words. */
export function extraCheckProblems(v: { move15Max?: unknown; ivMax?: unknown }): string[] {
  const bad: string[] = [];
  if (v.move15Max !== null && v.move15Max !== undefined && !num(v.move15Max, 0, 20)) bad.push('The 15-minute move line is 0% to 20%, or off.');
  if (v.ivMax !== null && v.ivMax !== undefined && !num(v.ivMax, 1, 500)) bad.push('The IV line is 1% to 500%, or off.');
  return bad;
}
/** What is wrong with a setting, in words; empty when it can be kept. */
export function burstBuyProblems(raw: unknown): string[] {
  const x = withLegs(raw);
  if (!x || typeof x !== 'object') return ['Give the switch and the numbers.'];
  const v = x as Partial<Omit<BurstBuy, 'mode'>> & { mode?: unknown };
  const bad: string[] = [];
  if (typeof v.on !== 'boolean') bad.push('The switch is on or off.');
  if (v.mode !== 'paper' && v.mode !== 'live') bad.push('Paper or live.');
  if (!int(v.hits, 10, 2_000)) bad.push('The hits are a whole number, 10 to 2,000.');
  if (!int(v.windowMin, 1, 30)) bad.push('The hits are counted over 1 to 30 whole minutes.');
  if (!int(v.rearmMin, 0, 600)) bad.push('Again on the same side after 0 to 600 whole minutes.');
  if (v.flowMax !== null && !num(v.flowMax, 0, 100)) bad.push('The flow line is 0 to 100, or off.');
  if (v.blowMax !== null && v.blowMax !== undefined && !num(v.blowMax, 0, 10_000)) bad.push('The blown-up line is 0% to 10,000%, or off.');
  if (v.moveMax !== null && v.moveMax !== undefined && !num(v.moveMax, 0, 50)) bad.push('The 4-hour move line is 0% to 50%, or off.');
  if (v.volMax !== null && v.volMax !== undefined && !num(v.volMax, 0.5, 100)) bad.push('The volume line is 0.5 to 100 times, or off.');
  bad.push(...extraCheckProblems(v));
  if (v.lateTrail !== undefined && v.lateTrail !== null) {
    const lt = v.lateTrail as Partial<BurstLateTrail>;
    if (typeof lt.at !== 'string' || !HM.test(lt.at) || hmMin(lt.at) >= BURST_SESSION_END_MIN) bad.push('The late trail starts at a time before 17:29, HH:MM (IST).');
    if (!num(lt.pct, 5, 95)) bad.push('The late trail is 5% to 95% under the best bid.');
  }
  if (v.firstOnly !== undefined && typeof v.firstOnly !== 'boolean') bad.push('First burst a side only is on or off.');
  if (v.fast !== undefined && typeof v.fast !== 'boolean') bad.push('Buy at once is on or off.');
  bad.push(...sizeBandProblems(v.sizeByTime));
  if (!num(v.delta, 0.1, 0.95)) bad.push('The delta is 0.10 to 0.95.');
  if (!Array.isArray(v.legs) || v.legs.length < 1 || v.legs.length > BURST_LEGS_MAX) bad.push(`1 to ${BURST_LEGS_MAX} exit rows.`);
  else {
    v.legs.forEach((l, i) => bad.push(...legProblems(l, i + 1)));
    const total = v.legs.reduce((t, l) => t + (Number((l as BurstLeg | null)?.lots) || 0), 0);
    if (total > 500) bad.push(`The rows' lots together are at most 500 (now ${total}).`);
  }
  if (typeof v.lastEntry !== 'string' || !HM.test(v.lastEntry)) bad.push('The last buy is a time, HH:MM (IST).');
  else if (v.firstEntry !== undefined && v.firstEntry !== null) {
    if (typeof v.firstEntry !== 'string' || !HM.test(v.firstEntry)) bad.push('The first buy is a time, HH:MM (IST), or off.');
    else if (sessionRel(minOf(v.firstEntry)) >= sessionRel(minOf(v.lastEntry))) bad.push('The first buy comes before the last buy (the session runs 17:30 to 17:29).');
  }
  return bad;
}
/** Only the setting's own fields, as kept (a setting from before the rows as its one row). */
export const keptBurstBuy = (raw: BurstBuy): BurstBuy => {
  const v = withLegs(raw) as BurstBuy;
  return {
    on: v.on, mode: v.mode === 'live' ? 'live' : 'paper', hits: v.hits, windowMin: v.windowMin, rearmMin: v.rearmMin, flowMax: v.flowMax, blowMax: v.blowMax ?? null, moveMax: v.moveMax ?? null, volMax: v.volMax ?? null, move15Max: v.move15Max ?? null, ivMax: v.ivMax ?? null,
    ...(v.lateTrail ? { lateTrail: { at: v.lateTrail.at, pct: v.lateTrail.pct } } : {}), ...(v.firstOnly === true ? { firstOnly: true } : {}),
    ...(v.fast === true ? { fast: true } : {}),
    ...(Array.isArray(v.sizeByTime) ? { sizeByTime: v.sizeByTime.map((b) => ({ until: b.until, pct: b.pct })) } : {}), delta: v.delta,
    legs: v.legs.map((l) => ({
      lots: l.lots, targetPct: l.targetPct, stopPct: l.stopPct, holdMin: l.holdMin,
      trail: l.trail ? { move: l.trail.move, by: l.trail.by, unit: l.trail.unit, ...(l.trail.unit === 'entry' && l.trail.more?.length ? { more: l.trail.more.map((x) => ({ move: x.move, by: x.by })) } : {}) } : null,
      ...(Array.isArray(l.accounts) ? { accounts: [...l.accounts].sort((x, y) => x - y) } : {}),
    })),
    lastEntry: v.lastEntry,
    ...(typeof v.firstEntry === 'string' ? { firstEntry: v.firstEntry } : {}),
  };
};
/** The lots of a buy: its rows' together. */
export const burstLots = (s: Pick<BurstBuy, 'legs'>): number => s.legs.reduce((t, l) => t + l.lots, 0);
/** A kept setting, read: anything that will not read is off. */
export function parseBurstBuy(raw: string | null | undefined): BurstBuy {
  if (!raw) return BURST_BUY_DEFAULT;
  try {
    const v = JSON.parse(raw) as BurstBuy;
    return burstBuyProblems(v).length ? BURST_BUY_DEFAULT : keptBurstBuy(v);
  } catch {
    return BURST_BUY_DEFAULT;
  }
}

/** IST minutes of the day. */
export const istMin = (ms: number): number => Math.floor((((ms + 19_800_000) % 86_400_000) + 86_400_000) % 86_400_000 / 60_000);
const minOf = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
/**
 * Whether a buy at `ms` is before the session's last buy (`lastEntry`, IST): counted from the session's start at 17:30, so
 * the evening (17:30-24:00, the start of the next day's contract) is early in its session, not past 17:20. Before 15 Dec
 * 18:10 it compared the clock alone and refused every evening trigger.
 */
export function beforeLastEntry(ms: number, lastEntry: string): boolean {
  return sessionRel(istMin(ms)) < sessionRel(minOf(lastEntry));
}
/** Whether a buy at `ms` is at or after the session's first buy (`firstEntry`, IST, counted as `lastEntry`); none: always. */
export function afterFirstEntry(ms: number, firstEntry: string | null | undefined): boolean {
  return !firstEntry || sessionRel(istMin(ms)) >= sessionRel(minOf(firstEntry));
}
/** Minutes of the day counted from the session's start at 17:30 IST. */
function sessionRel(m: number): number { return (m - SESSION_START_MIN + 1_440) % 1_440; }
const SESSION_START_MIN = 17 * 60 + 30;
/** The session day a moment belongs to (17:30 IST, 12:00 UTC, starts the next), as the daily contract's `ddmmyy`. */
export function sessionContract(ms: number): string {
  const d = new Date(ms + 12 * 3_600_000).toISOString();
  return `${d.slice(8, 10)}${d.slice(5, 7)}${d.slice(2, 4)}`;
}

/**
 * The hits, desk-wide: each side's closes in time order, the last trigger per side. `note` adds one close and says
 * whether it triggers -- `hits` within the window, the side quiet for `rearmMin` since its last trigger, and the buy's
 * minute (the next one) before `lastEntry`.
 */
export class BurstCounter {
  private readonly closes = { CE: [] as number[], PE: [] as number[] };
  private readonly last = { CE: -Infinity, PE: -Infinity };
  /** Closes kept: the longest window a setting may ask for. */
  private static readonly KEEP_MS = 30 * 60_000;

  note(at: number, side: 'CE' | 'PE', s: Pick<BurstBuy, 'hits' | 'windowMin' | 'rearmMin' | 'lastEntry' | 'firstEntry'>): { trigger: boolean; hits: number; buyAt: number } {
    const xs = this.closes[side];
    xs.push(at);
    if (xs.length > 1 && xs[xs.length - 2]! > at) xs.sort((a, b) => a - b);
    while (xs.length && xs[0]! < at - BurstCounter.KEEP_MS) xs.shift();
    const hits = this.count(side, at, s.windowMin);
    const buyAt = Math.floor(at / 60_000) * 60_000 + 60_000;
    const trigger = hits >= s.hits && at - this.last[side] > s.rearmMin * 60_000 && beforeLastEntry(buyAt, s.lastEntry) && afterFirstEntry(buyAt, s.firstEntry);
    if (hits >= s.hits && at - this.last[side] > s.rearmMin * 60_000) this.last[side] = at;   // as studied: re-armed from the burst, bought or not
    return { trigger, hits, buyAt };
  }
  /** Closes on a side within the window ending at `at`. */
  count(side: 'CE' | 'PE', at: number, windowMin: number): number {
    const from = at - windowMin * 60_000;
    return this.closes[side].filter((x) => x >= from && x <= at).length;
  }
  lastTrigger(side: 'CE' | 'PE'): number | null { return Number.isFinite(this.last[side]) ? this.last[side] : null; }
}

/** A minute of the perp's taker flow (`trade_flow_1m`). */
export type FlowMinute = { at: number; buy: number; sell: number };
/** "Flow rising" toward the move: taker-buy share (%) of the 5 minutes before `at` less that of the 10 before them, signed. */
export function flowRising(minutes: readonly FlowMinute[], at: number, side: 'CE' | 'PE'): number {
  const share = (xs: readonly FlowMinute[]) => { const b = xs.reduce((n, x) => n + x.buy, 0), s = xs.reduce((n, x) => n + x.sell, 0); return b + s > 0 ? (b / (b + s)) * 100 : 50; };
  const a5 = minutes.filter((x) => x.at >= at - 5 * 60_000 && x.at < at);
  const b10 = minutes.filter((x) => x.at >= at - 15 * 60_000 && x.at < at - 5 * 60_000);
  return (share(a5) - share(b10)) * (side === 'CE' ? 1 : -1);
}

/**
 * The volume check's figure (the replay's `vol_surge`): the perp's volume (taker buys + sells) per minute over the
 * `BURST_VOL_NOW_MIN` minutes before `at`, against its per-minute average over the `BURST_VOL_BASE_MIN` minutes before
 * those -- each an average of the minutes on the record. null when either has no minute or the older one no volume.
 */
export function volumeSurge(minutes: readonly FlowMinute[], at: number): number | null {
  const avg = (xs: readonly FlowMinute[]) => xs.reduce((n, x) => n + x.buy + x.sell, 0) / xs.length;
  const now = minutes.filter((x) => x.at >= at - BURST_VOL_NOW_MIN * 60_000 && x.at < at);
  const base = minutes.filter((x) => x.at >= at - BURST_VOL_BASE_MIN * 60_000 && x.at < at - BURST_VOL_NOW_MIN * 60_000);
  if (!now.length || !base.length) return null;
  const b = avg(base);
  return b > 0 ? avg(now) / b : null;
}

/** A quote of the 10-second book (its mark, for the blown-up check). */
export type BookRow = { symbol: string; bid: number | null; ask: number | null; delta: number | null; spot: number | null; mark?: number | null };
/** The side's strike of the session's contract whose delta is nearest `want`, with an offer to buy at. */
export function pickBurstStrike(rows: readonly BookRow[], side: 'CE' | 'PE', contract: string, want: number): BookRow | null {
  let best: BookRow | null = null;
  for (const r of rows) {
    if (r.symbol[0] !== side[0] || r.symbol.split('-')[3] !== contract || r.delta === null || !(r.ask !== null && r.ask > 0)) continue;
    if (!best || Math.abs(Math.abs(r.delta) - want) < Math.abs(Math.abs(best.delta!) - want)) best = r;
  }
  return best;
}

/** 07:00 IST on a contract's expiry day: where the blown-up check measures from. */
export function blowFromOf(contract: string): number {
  const iso = `20${contract.slice(4, 6)}-${contract.slice(2, 4)}-${contract.slice(0, 2)}`;
  return Date.parse(`${iso}T00:00:00Z`) - 19_800_000 + 7 * 60 * 60_000;
}
/**
 * How far the side has blown up since 07:00 (the replay's `decay014`, turned round): the side's strike of the session's
 * contract nearest delta 0.14 in the 07:00 book, its mark now against its mark then, in % (+ = up). null when there is no such
 * strike or either mark is missing -- not checked, as in the replay.
 */
export function blowUpPct(at07: readonly BookRow[], now: readonly BookRow[], side: 'CE' | 'PE', contract: string): { pct: number; symbol: string } | null {
  let best: BookRow | null = null;
  for (const r of at07) {
    if (r.symbol[0] !== side[0] || r.symbol.split('-')[3] !== contract || r.delta === null) continue;
    if (!best || Math.abs(Math.abs(r.delta) - 0.14) < Math.abs(Math.abs(best.delta!) - 0.14)) best = r;
  }
  if (!best) return null;
  const m0 = best.mark ?? null, m1 = now.find((r) => r.symbol === best!.symbol)?.mark ?? null;
  if (!(m0 !== null && m0 > 0) || !(m1 !== null && m1 > 0)) return null;
  return { pct: (m1 / m0 - 1) * 100, symbol: best.symbol };
}

/** BTC's spot in a look of the 10-second book (every row carries it); null when none has it. */
export function spotOf(rows: readonly BookRow[]): number | null {
  const r = rows.find((x) => x.spot !== null && x.spot > 0);
  return r ? r.spot : null;
}
/**
 * How far BTC has moved toward the side (+ = toward it: up for CE, down for PE), in %, from `then` to `now` (the replay's
 * `mv240`). null when either spot is missing -- not checked.
 */
export function moveTowardPct(then: number | null, now: number | null, side: 'CE' | 'PE'): number | null {
  if (!(then !== null && then > 0) || !(now !== null && now > 0)) return null;
  return (now / then - 1) * 100 * (side === 'CE' ? 1 : -1);
}

/** What was measured of a burst at its buy minute, for its checks (`burstCheckFail`); null: not measured, so not checked. */
export type BurstMeasured = {
  side: 'CE' | 'PE'; flow: number; blown: { pct: number; symbol: string } | null; surged: number | null; moved: number | null;
  /** BTC's move toward the side over the last 15 minutes, %, and the at-the-money IV, %; missing or null: not checked. */
  moved15?: number | null; iv?: number | null;
};
/** The lines `burstCheckFail` judges: the burst buy's, and the burst sell's own (17 Dec 2026). */
export type BurstChecks = Pick<BurstBuy, 'flowMax' | 'blowMax' | 'volMax' | 'moveMax' | 'move15Max' | 'ivMax'>;
/**
 * Why a burst fails a rule's checks, in words, or null when it passes them: flow, blown up, volume, the 4-hour move, the
 * 15-minute move, the IV, in that order. One judge for the burst buy, its replay, the burst sell and its replay (17 Dec 2026),
 * so they cannot come to differ.
 */
export function burstCheckFail(s: BurstChecks, m: BurstMeasured): string | null {
  if (s.flowMax !== null && !(m.flow < s.flowMax)) return `flow rising ${m.flow.toFixed(2)}, not under ${s.flowMax}`;
  const blowMax = s.blowMax ?? null;
  if (blowMax !== null && m.blown !== null && m.blown.pct > blowMax) return `blown up: ${m.blown.symbol} (delta 0.14 at 07:00) up ${m.blown.pct.toFixed(0)}% since 07:00, over ${blowMax}%`;
  const volMax = s.volMax ?? null;
  if (volMax !== null && m.surged !== null && m.surged > volMax) return `volume: ${m.surged.toFixed(2)}× its 4-hour normal in the last 15 minutes, over ${volMax}× (a blow-off)`;
  const moveMax = s.moveMax ?? null;
  if (moveMax !== null && m.moved !== null && m.moved > moveMax) return `late: BTC already ${m.side === 'CE' ? 'up' : 'down'} ${m.moved.toFixed(2)}% in the last 4 hours, over ${moveMax}%`;
  const move15Max = s.move15Max ?? null, moved15 = m.moved15 ?? null;
  if (move15Max !== null && moved15 !== null && moved15 > move15Max) return `jumped: BTC already ${m.side === 'CE' ? 'up' : 'down'} ${moved15.toFixed(2)}% in the last 15 minutes, over ${move15Max}%`;
  const ivMax = s.ivMax ?? null, iv = m.iv ?? null;
  if (ivMax !== null && iv !== null && iv > ivMax) return `IV ${iv.toFixed(1)}% (at the money), over ${ivMax}%`;
  return null;
}

/** When a contract's session ends for a buy (17:29 IST on its expiry day), from its `ddmmyy`. */
export function sessionEndOf(contract: string): number {
  const iso = `20${contract.slice(4, 6)}-${contract.slice(2, 4)}-${contract.slice(0, 2)}`;
  return Date.parse(`${iso}T00:00:00Z`) - 19_800_000 + BURST_SESSION_END_MIN * 60_000;
}
/**
 * A row's stop now: put at −`stopPct`% under the price bought, and with a trail up `by` for every whole `move` its best bid
 * (`peak`) has gone over that price. Null: no stop.
 */
export function burstStopAt(s: Pick<BurstLeg, 'stopPct' | 'trail'>, entry: number, peak: number): number | null {
  if (s.stopPct === null) return null;
  const base = entry * (1 - s.stopPct / 100);
  const t = s.trail;
  if (!t) return base;
  // % from peak: from `move`% over the price bought, `by`% under the best bid -- never under the row's own stop.
  if (t.unit === 'peak') return peak >= entry * (1 + t.move / 100) - 1e-9 ? Math.max(base, peak * (1 - t.by / 100)) : base;
  // Stop to entry: from `move`% over the price bought, the price bought + `by`% -- never under the row's own stop.
  // With more steps (24 Dec 2026): the highest lock among the steps reached.
  if (t.unit === 'entry') {
    let stop = base;
    for (const st of [{ move: t.move, by: t.by }, ...(t.more ?? [])]) if (peak >= entry * (1 + st.move / 100) - 1e-9) stop = Math.max(stop, entry * (1 + st.by / 100));
    return stop;
  }
  const abs = (v: number) => (t.unit === 'pct' ? entry * v / 100 : v);
  const steps = Math.floor((peak - entry) / abs(t.move) + 1e-9);
  return steps > 0 ? base + steps * abs(t.by) : base;
}
/**
 * Why an open row is sold at a quote, or null: held. Checked in this order, as studied: time, target, stop, session end; a
 * blank one is not checked. `peak`: its best bid so far, this one counted (for the trail); a stop moved up by the trail
 * and then reached is 'trail'.
 */
export function burstExitAt(s: BurstLeg, entry: number, entryAt: number, endAt: number, at: number, bid: number, peak = Math.max(entry, bid),
  late: { peak: number; pct: number } | null = null): 'time' | 'target' | 'stop' | 'trail' | 'late' | 'end' | null {
  if (s.holdMin !== null && at >= entryAt + s.holdMin * 60_000) return 'time';
  if (s.targetPct !== null && bid >= entry * (1 + s.targetPct / 100)) return 'target';
  const stop = burstStopAt(s, entry, Math.max(peak, bid));
  if (stop !== null && bid <= stop) return stop > entry * (1 - (s.stopPct ?? 0) / 100) + 1e-9 ? 'trail' : 'stop';
  // The late trail (`BurstBuy.lateTrail`): `late.peak` is the best bid since its start, this one counted; null before it.
  if (late && bid <= Math.max(late.peak, bid) * (1 - late.pct / 100) + 1e-9) return 'late';
  if (at >= endAt) return 'end';
  return null;
}

/**
 * When a row's late trail starts (`BurstBuy.lateTrail`): `at` on the session's last day (the day `endAt` is on), or the
 * row's buy if that is later.
 */
export function lateFromOf(at: string, endAt: number, entryAt: number): number {
  return Math.max(entryAt, endAt - (BURST_SESSION_END_MIN - hmMin(at)) * 60_000);
}
/**
 * A row's late trail as it stands at a quote: null before its start or with none; else the best bid since its start, this
 * one counted, and its %. `peakBefore`: the best bid since its start up to the last look (null: none yet).
 */
export function lateAt(lt: BurstLateTrail | null | undefined, endAt: number, entryAt: number, at: number, bid: number, peakBefore: number | null): { peak: number; pct: number } | null {
  if (!lt || at < lateFromOf(lt.at, endAt, entryAt)) return null;
  return { peak: Math.max(peakBefore ?? bid, bid), pct: lt.pct };
}

/** The % of its rows' lots a buy at `buyAt` takes (`BurstBuy.sizeByTime`): its band's, or 100 with none. */
export function sizePctAt(s: Pick<BurstBuy, 'sizeByTime'>, buyAt: number, endAt: number): number {
  const bands = s.sizeByTime;
  if (!bands?.length) return 100;
  for (const b of bands) if (b.until === null || buyAt < endAt - (BURST_SESSION_END_MIN - hmMin(b.until)) * 60_000) return b.pct;
  return bands[bands.length - 1]!.pct;
}
/** A row's lots at a band's %: whole lots, a half up; 0 is not bought. */
export const sizedLots = (lots: number, pct: number): number => Math.floor(lots * pct / 100 + 0.5);
