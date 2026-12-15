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
 * Kept per account (`BURST_BUY_KEY`): each account with it on writes down its own buy of `lots`. Off until switched on.
 */
export type BurstBuy = {
  on: boolean;
  /** Paper only: priced and followed, no order sent. */
  mode: 'paper';
  hits: number; windowMin: number; rearmMin: number;
  /** The flow-calm line; null: not checked. */
  flowMax: number | null;
  delta: number; lots: number;
  targetPct: number; stopPct: number;
  /** Minutes held before it is sold whatever the price; null: held to the target, the stop or the session's end. */
  holdMin: number | null;
  /** No buy from this time on (IST, HH:MM). */
  lastEntry: string;
};
export const BURST_BUY_KEY = 'signal_burst_buy';
export const BURST_BUY_DEFAULT: BurstBuy = {
  on: false, mode: 'paper', hits: 125, windowMin: 3, rearmMin: 30, flowMax: 2, delta: 0.6, lots: 100, targetPct: 100, stopPct: 50, holdMin: 120, lastEntry: '17:20',
};
/** The session's end: an open buy is sold here at the latest (IST minutes; the daily contract expires at 17:30). */
export const BURST_SESSION_END_MIN = 17 * 60 + 29;

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const num = (n: unknown, lo: number, hi: number): n is number => typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi;
const int = (n: unknown, lo: number, hi: number): n is number => num(n, lo, hi) && Number.isInteger(n);

/** What is wrong with a setting, in words; empty when it can be kept. */
export function burstBuyProblems(x: unknown): string[] {
  if (!x || typeof x !== 'object') return ['Give the switch and the numbers.'];
  const v = x as Partial<Omit<BurstBuy, 'mode'>> & { mode?: unknown };
  const bad: string[] = [];
  if (typeof v.on !== 'boolean') bad.push('The switch is on or off.');
  if (v.mode !== 'paper') bad.push('Paper only for now: each buy is priced and written down, no order is sent.');
  if (!int(v.hits, 10, 2_000)) bad.push('The hits are a whole number, 10 to 2,000.');
  if (!int(v.windowMin, 1, 30)) bad.push('The hits are counted over 1 to 30 whole minutes.');
  if (!int(v.rearmMin, 0, 600)) bad.push('Again on the same side after 0 to 600 whole minutes.');
  if (v.flowMax !== null && !num(v.flowMax, 0, 100)) bad.push('The flow line is 0 to 100, or off.');
  if (!num(v.delta, 0.1, 0.95)) bad.push('The delta is 0.10 to 0.95.');
  if (!int(v.lots, 1, 500)) bad.push('The lots are a whole number, 1 to 500.');
  if (!num(v.targetPct, 5, 2_000)) bad.push('The target is 5% to 2,000% over the price bought.');
  if (!num(v.stopPct, 5, 95)) bad.push('The stop is 5% to 95% under the price bought.');
  if (v.holdMin !== null && !int(v.holdMin, 1, 1_440)) bad.push('Held at most 1 to 1,440 whole minutes, or to the session\'s end.');
  if (typeof v.lastEntry !== 'string' || !HM.test(v.lastEntry)) bad.push('The last buy is a time, HH:MM (IST).');
  return bad;
}
/** Only the setting's own fields, as kept. */
export const keptBurstBuy = (v: BurstBuy): BurstBuy => ({
  on: v.on, mode: 'paper', hits: v.hits, windowMin: v.windowMin, rearmMin: v.rearmMin, flowMax: v.flowMax, delta: v.delta, lots: v.lots,
  targetPct: v.targetPct, stopPct: v.stopPct, holdMin: v.holdMin, lastEntry: v.lastEntry,
});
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

  note(at: number, side: 'CE' | 'PE', s: Pick<BurstBuy, 'hits' | 'windowMin' | 'rearmMin' | 'lastEntry'>): { trigger: boolean; hits: number; buyAt: number } {
    const xs = this.closes[side];
    xs.push(at);
    if (xs.length > 1 && xs[xs.length - 2]! > at) xs.sort((a, b) => a - b);
    while (xs.length && xs[0]! < at - BurstCounter.KEEP_MS) xs.shift();
    const hits = this.count(side, at, s.windowMin);
    const buyAt = Math.floor(at / 60_000) * 60_000 + 60_000;
    const trigger = hits >= s.hits && at - this.last[side] > s.rearmMin * 60_000 && istMin(buyAt) < minOf(s.lastEntry);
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

/** A quote of the 10-second book. */
export type BookRow = { symbol: string; bid: number | null; ask: number | null; delta: number | null; spot: number | null };
/** The side's strike of the session's contract whose delta is nearest `want`, with an offer to buy at. */
export function pickBurstStrike(rows: readonly BookRow[], side: 'CE' | 'PE', contract: string, want: number): BookRow | null {
  let best: BookRow | null = null;
  for (const r of rows) {
    if (r.symbol[0] !== side[0] || r.symbol.split('-')[3] !== contract || r.delta === null || !(r.ask !== null && r.ask > 0)) continue;
    if (!best || Math.abs(Math.abs(r.delta) - want) < Math.abs(Math.abs(best.delta!) - want)) best = r;
  }
  return best;
}

/** When a contract's session ends for a buy (17:29 IST on its expiry day), from its `ddmmyy`. */
export function sessionEndOf(contract: string): number {
  const iso = `20${contract.slice(4, 6)}-${contract.slice(2, 4)}-${contract.slice(0, 2)}`;
  return Date.parse(`${iso}T00:00:00Z`) - 19_800_000 + BURST_SESSION_END_MIN * 60_000;
}
/** Why an open buy is sold at a quote, or null: held. Checked in this order, as studied: time, target, stop, session end. */
export function burstExitAt(s: Pick<BurstBuy, 'targetPct' | 'stopPct' | 'holdMin'>, entry: number, entryAt: number, endAt: number, at: number, bid: number): 'time' | 'target' | 'stop' | 'end' | null {
  if (s.holdMin !== null && at >= entryAt + s.holdMin * 60_000) return 'time';
  if (bid >= entry * (1 + s.targetPct / 100)) return 'target';
  if (bid <= entry * (1 - s.stopPct / 100)) return 'stop';
  if (at >= endAt) return 'end';
  return null;
}
