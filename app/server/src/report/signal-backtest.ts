import { rows } from '../db/pool.js';
import { flowSchema } from '../market/flow.js';
import { optionSnapshotsSchema } from '../market/option-snapshots.js';
import { forgetOwnMinutes, marksFetchedBy, marksWanted, optionMarksSchema } from '../market/option-marks.js';
import { entrySchema } from '../entry/paper.js';
import { freshInBackground } from '../entry/version.js';
import { methodsSchema } from '../entry/catalogue.js';
import { GST_RATE, fillChargesUsd } from '../trading/charges.js';
import { fundsRequiredPerContract } from '../trading/margin.js';
import { CHAIN_KEY } from '../trading/pnl-history.js';
import { FAMILIES, PATTERNS, candles, familyOf, sessionDayOf, sessionOf, type MinuteBar, type PatternKey } from './market-day.js';
import { marketDays, marketReport, zeroTot, type Tot } from './market-report.js';
import { selectLegs, type Candidate } from '../strategy/select.js';
import { exitMomentFor, istMinutes, istWeekday } from '../strategy/schedule.js';
import {
  DEFAULT_CONFIG, SIGNAL_TFS, actionOf, legOfSignal, sideOn, exitRules, exitValueAt, sideCaps, strikeMostOf, maxSlPtsFor, maxTgtPtsFor, minSlPtsFor, minTgtPtsFor, minutesForward, minutesOf, noEntryWindowAt, ruleTfs, strikePickAt,
  type SignalTf, type Strategy, type StrategyConfig, type StrikeBlock, volSourceOf,
} from '../strategy/types.js';

/**
 * The signal history, traded as options on the prices the contracts really had (owner, 13 Oct 2026).
 *
 * "Can the signal history be backtested on the past contracts' market price? Keep the perp's TGT and SL. I ask
 * because when the perp's SL is hit the contract has often decayed by then, and the trade is a profit."
 *
 * So, for every signal that went "in the trade": an option is sold at the moment of its fill -- the put on a BUY,
 * the call on a SELL, on the contract that settles at the end of that expiry day, at the strike a rule picks from
 * the board as it stood -- and bought back when the perp reaches the signal's stop or its target, or when the
 * option reaches its own target or stop first, or at the end of the window. Priced on the desk's own record of
 * the chain.
 *
 * WHAT IT IS PRICED ON, and what that makes it:
 *
 *   the perp        one-minute highs and lows (`trade_flow_1m`); a bar that holds both levels is taken as the stop.
 *   the option      the whole board A MINUTE AT A TIME wherever there is one (13 Oct 2026: "backtest on one-minute
 *                   option prices; where the database has none, take them from Delta's API"), in this order:
 *                     1. the desk's own one-minute record (`option_snapshots_1m`, kept 90 days from that day on);
 *                     2. before it: Delta's own one-minute mark of each contract (`option_marks_1m`), with the
 *                        bid and the offer put around it at the distance the desk's last five-minute reading
 *                        had them (`minuteBoard`) -- an estimate, and said as one;
 *                     3. where neither has arrived yet: the five-minute record (`option_snapshots`) alone.
 *                   Sold at the BID of the reading nearest the fill, bought back at the OFFER of the first reading
 *                   at or after the exit -- so an exit is priced up to a minute late (five on the days still on
 *                   the five-minute record), and the option's own target and stop are seen only at a reading.
 *   charges         the desk's own (`fillChargesUsd`), on both fills.
 *
 * It takes EVERY signal -- no "at most N open", no margin, no order queue -- so its total is not what an account
 * would have made; what a trade of each kind made, and how often, is what it is for.
 *
 * Pure in `simulateDay`: a day's signals, perp minutes and board in, trades out. The rest reads and adds up.
 */

type StrikeRule = 'delta' | 'premium';
export type BacktestParams = {
  /** How the strike is picked: the nearest with a delta at most `value` (0.10), or the dearest with a bid at most `value` dollars (50). */
  rule: StrikeRule; value: number;
  lots: number;
  /** The option's own target and stop, as shares of the premium sold: 0.9 buys back at a tenth; 3 at four times. 0 is none. */
  targetPct: number; stopPct: number;
  /** `desk`: only signals filled 9:30 PM to 3:59 PM IST, as the strategies trade. `all`: the whole expiry day. */
  window: 'desk' | 'all' | 'custom';
  /** With `custom`: the signals filled from this IST time to this one ("HH:MM", the end not included); it may run past midnight. */
  hoursFrom?: string; hoursTo?: string;
  /**
   * The desk's own limits (13 Oct 2026, "the At most open, CE max and PE max, in the backtest"): at most this many
   * open at once across every signal traded, 0 for none; and each side at most this per cent of it, as the desk
   * rounds it (`sideCaps`). Absent: none.
   */
  deskMax?: number; cePct?: number; pePct?: number;
  /**
   * The most open on one strike, as the live desk holds it (22 Oct 2026, owner: "strike max and forward to the next
   * strike -- in the backtest and the portfolio too"): this per cent of `deskMax`, at least one (`strikeCapOf`); 100,
   * or absent, none. At it, `strikeFull`: 'next' (the default, as live) has the rule pick again among the strikes
   * further out that are not full, never nearer the money; 'skip' skips the signal.
   */
  strikePct?: number; strikeFull?: 'next' | 'skip';
  /**
   * Or a fixed number a strike in place of `strikePct` (26 Nov 2026, as the live desk may hold it: `STRIKE_FIXED_KEY`),
   * under `deskMax`. Set by a live check from the account's settings; the backtest screen does not offer it.
   */
  strikeFixed?: number;
  /**
   * Take a signal only if its SL and TGT are in range (13 Oct 2026, as the strategy form's): the BTC points from
   * the perp entry to the signal's SL, and to its TGT, at least the minimum and at most the maximum. 0 is off.
   */
  slMin?: number; slMax?: number; tgtMin?: number; tgtMax?: number;
  /**
   * The option's target by the clock (13 Oct 2026, "fixed target, or dynamic time-based -- as the strategy form's"):
   * `targetPct` to begin with, and from each step's IST time the step's share, for every trade open then and every
   * one sold after. Read forward from 5:30 PM, the start of the expiry day, as a strategy's steps are from its entry
   * time. Absent or empty: the one target all day.
   */
  targetSteps?: { at: string; pct: number }[];
  /** Only the signals that filled while the market was this volatile (`volReader`); `off` or absent, all of them. */
  vol?: 'off' | VolLevel;
  /** What that level is read from (`VolBy`): the candles' ATR, the default, or the board's ATM implied volatility. */
  volBy?: VolBy;
  /**
   * An option is not sold for less than this many dollars (owner, 13 Oct 2026: "a minimum premium filter, 10
   * dollars to begin with; 0 switches it off"). Absent: `MIN_PREMIUM`, the strategies' own floor. 0: no floor --
   * anything with a bid is sold.
   */
  minPremium?: number;
  /**
   * Stretches of the hours in which no new entry is taken (owner, 15 Oct 2026: "a no-entry window in the backtest's
   * settings, as the strategy form has"): the strategy's own shape and rule (`noEntryWindowAt`) -- a signal filling
   * inside one is skipped as `no-entry-window`; what is open keeps its exits. Off or absent: none.
   */
  noEntry?: { on: boolean; windows: { from: string; to: string }[] };
  /**
   * A different strike rule by time of day (owner, 18 Oct 2026: "the strategy form's strike blocks, in the backtest and
   * the portfolio"): the rule above is block 1, from the start of the hours; from each block's IST time its own rule --
   * by premium, by strike, by delta or by distance -- as a strategy's `strikeBlocks` are read (`strikePickAt`), held to
   * the form's own rules against these hours. Absent or empty: one rule all day.
   */
  strikeBlocks?: StrikeBlock[];
  /**
   * A trailing stop on the option's own stop (owner, 18 Oct 2026: "TSL in the backtest -- points and per cent; as the
   * price moves from the entry, the SL moves"): every `move` the premium falls from the price sold, the stop comes
   * down `by` -- each in premium points or a per cent of the price sold -- and never goes back up. It needs an
   * option stop to move. Absent: the stop stays where it was set.
   */
  tsl?: Tsl;
  /**
   * The perp's SL and TGT widened with volatility (owner, 18 Oct 2026: "when the signal comes, its PERP SL and PERP TGT
   * are the least; as volatility rises the SL and TGT widen -- checked at every 1m candle close"): after each closed
   * 1m candle, each is at least `widenSlAtr` (`widenTgtAtr`) ATRs of the 1m candles from the perp entry, and never
   * nearer than the signal's own or the widest it has been (asked, 18 Oct: "stay at the widest so far"). A level
   * touched inside a minute is hit then, at the level in force. 0 or absent: the signal's own all trade.
   */
  widenSlAtr?: number; widenTgtAtr?: number;
  /**
   * When volatility falls again (owner, 18 Oct 2026, the two set side by side): `widest`, the default -- kept at the
   * widest so far; `calm` -- widened only while the 1m ATR is over its level at the fill, and back to the signal's own
   * SL and TGT once it is at or under it again.
   */
  widenMode?: WidenMode;
  /**
   * The perp's own levels left out (owner, 18 Oct 2026: "skip perp SL, skip perp TGT -- enable, disable"): a trade
   * not closed when the perp reaches the signal's SL (`skipPerpSl`) or TGT (`skipPerpTgt`) -- only by the option's own
   * target and stop, the exit time or the day's end. Absent: both are used, as on the desk.
   */
  skipPerpSl?: boolean; skipPerpTgt?: boolean;
  /**
   * The option's stop to the price sold once the premium has fallen `move` from it (owner, 18 Oct 2026: "SL to the
   * entry price -- pts and %"): a break-even stop, never loosened, with or without a stop set before it (none set, it
   * is the stop from then on). Beside a trailing SL, the tighter of the two. Absent: off.
   */
  breakEven?: { move: number; unit: TslUnit };
  /**
   * The chase guard (owner, 22 Oct 2026, after the afternoon losses were found on the days BTC ran one way from the
   * morning: "B: chase 11:00, 400pt -- in the backtest settings, to test"): from `after` (IST), a signal that would
   * sell the way BTC has already moved `pts` or more since `from` is skipped as `chase` -- a buy (a PE sold) after a
   * rise, a sell (a CE sold) after a fall. The move is the perp's last minute closed before the fill against its
   * minute at `from`, of the same expiry day. A backtest's alone: the live desk takes such signals. Absent: off.
   */
  chase?: Chase;
};
type Chase = { from: string; after: string; pts: number };
type WidenMode = 'widest' | 'calm';
/** The ATR the widening reads: Wilder's, 14 one-minute candles. */
const WIDEN_ATR_BARS = 14;
/**
 * Wilder's ATR of minute bars, each bar's from that bar and the ones before it (NaN until there are enough). The
 * minutes are the day's own, as the desk would have had them at each close.
 */
export function minuteAtr(bars: readonly MinuteBar[], n = WIDEN_ATR_BARS): Float64Array {
  const out = new Float64Array(bars.length).fill(Number.NaN);
  let a = 0;
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i]!, p = bars[i - 1]!;
    const tr = Math.max(b.high - b.low, Math.abs(b.high - p.close), Math.abs(b.low - p.close));
    if (i <= n) { a += tr; if (i === n) { a /= n; out[i] = a; } } else { a = (a * (n - 1) + tr) / n; out[i] = a; }
  }
  return out;
}
/**
 * One closed minute of the widening: each level at least so many ATRs from the entry -- moved only further out, so
 * neither is ever nearer than the signal's own nor than the widest it has been. Pure: the simulation and its tests
 * ask the same question.
 */
export function widenAfter(lv: { stop: number; target: number }, o: {
  dir: 1 | -1; entry: number; atr: number; slAtr: number; tgtAtr: number;
  /** `calm`: at or under `baseAtr` (the ATR at the fill), back to the signal's own `own` levels. */
  mode?: WidenMode; baseAtr?: number; own?: { stop: number; target: number };
}): { stop: number; target: number } {
  if (!(o.atr > 0)) return lv;
  if (o.mode === 'calm' && o.own && o.baseAtr !== undefined && o.baseAtr > 0 && o.atr <= o.baseAtr) return o.own;
  const slWant = o.slAtr * o.atr, tgWant = o.tgtAtr * o.atr;
  return {
    stop: o.slAtr > 0 && slWant > Math.abs(o.entry - lv.stop) ? o.entry - o.dir * slWant : lv.stop,
    target: o.tgtAtr > 0 && tgWant > Math.abs(lv.target - o.entry) ? o.entry + o.dir * tgWant : lv.target,
  };
}
type TslUnit = 'pts' | 'pct';
type Tsl = { move: number; moveUnit: TslUnit; by: number; byUnit: TslUnit };
/** One step in dollars of premium, for an option sold at `entry`. */
const tslAmount = (v: number, unit: TslUnit, entry: number) => (unit === 'pts' ? v : (v / 100) * entry);
/**
 * How far a trailing stop has come down, in dollars of premium: one `by` for every whole `move` the best offer since
 * the sale is under the price sold. Pure: the simulation and its tests ask the same question.
 */
export function tslTrail(t: Tsl, entry: number, best: number): number {
  const move = tslAmount(t.move, t.moveUnit, entry);
  if (!(move > 0) || !(best < entry)) return 0;
  const steps = Math.floor((entry - best) / move + 1e-9);
  return steps > 0 ? steps * tslAmount(t.by, t.byUnit, entry) : 0;
}
/** Whether the best offer since the sale has fallen far enough from it for the stop to go to the price sold. */
export const breakEvenReached = (be: { move: number; unit: TslUnit }, entry: number, best: number): boolean =>
  be.move > 0 && entry - best >= tslAmount(be.move, be.unit, entry) - 1e-9;
/** "every 5 pts, SL 5 pts" -- the setting as a query (`?tsl=5pts:5pts`) and back. */
const tslQueryOf = (t: Tsl) => `${t.move}${t.moveUnit}:${t.by}${t.byUnit}`;

/**
 * How volatile the market was at a moment (owner, 13 Oct 2026: "a volatility filter: off, low, medium, high --
 * default off"): the mean true range of the last two hours of 15-minute candles, over the mean 15-minute ATR of
 * the five expiry days before. Under `VOL_LOW` is low, over `VOL_HIGH` high, between them medium.
 *
 * Read at the signal's own fill from candles already closed, so it is something the desk could have known then --
 * a filter that can be asked of a live signal, not a label put on the day afterwards.
 */
export type VolLevel = 'low' | 'medium' | 'high';
const VOL_LEVELS: readonly VolLevel[] = ['low', 'medium', 'high'];
export const VOL_LOW = 0.8;
export const VOL_HIGH = 1.3;
/** The candles looked back over, and the fewest of them that say anything. */
const VOL_CANDLES = 8;
const VOL_MIN_CANDLES = 4;

/**
 * A day's reader: the level at any moment of it. `bars` run from two hours before the day begins, so its first
 * signals have candles behind them; `baseline` is the mean ATR of the five expiry days before, null where there
 * are none -- and then, as with too few candles, there is no level to say.
 */
export function volReader(bars: readonly MinuteBar[], baseline: number | null): (at: number) => VolLevel | null {
  const c15 = candles(bars, 900);
  const tr = c15.map((c, i) => (i === 0 ? c.high - c.low : Math.max(c.high - c.low, Math.abs(c.high - c15[i - 1]!.close), Math.abs(c.low - c15[i - 1]!.close))));
  return (at) => {
    if (baseline === null || !(baseline > 0)) return null;
    // The candles closed by then: one that began less than fifteen minutes before is still forming.
    let end = c15.length;
    while (end > 0 && c15[end - 1]!.at + 900_000 > at) end--;
    const recent = tr.slice(Math.max(0, end - VOL_CANDLES), end);
    if (recent.length < VOL_MIN_CANDLES) return null;
    const ratio = recent.reduce((a, x) => a + x, 0) / recent.length / baseline;
    return ratio < VOL_LOW ? 'low' : ratio > VOL_HIGH ? 'high' : 'medium';
  };
}

/**
 * What the level is read from (owner, 17 Oct 2026: "Volatility by: ATR 2h / ATM straddle"). `atr`, the default, is
 * `volReader`'s candles. `iv` is what the market PRICES the move at: the at-the-money implied volatility of the
 * contract the signal would sell. The straddle itself was not used: on a daily contract it shrinks with the clock
 * alone (theta), so a 3 PM signal would always read low and a 9:30 PM one high; the IV is the straddle with the time
 * to expiry taken out.
 */
export type VolBy = 'atr' | 'iv';
/** The ATM implied volatility at one reading of the board: the call's and the put's nearest the money, averaged. */
type AtmIv = { at: number; iv: number };
/** A reading older than this at a signal's fill says nothing about it (the five-minute record, and a minute's grace). */
export const IV_STALE_MS = 6 * 60_000;
/** The expiry days before that a day's levels are cut from. */
const IV_DAYS = 5;
/** The fewest readings an hour (or, failing that, the whole of the days before) must have to cut levels from. */
export const IV_MIN_READINGS = 30;
const hourOfDay = (at: number) => Math.floor(slotOf(at) / 4);

/** Each reading's ATM IV from the board's at-the-money rows (one a side, nearest the money): the two sides averaged, or the one there is. */
export function atmIvOf(xs: readonly { at: number; cp: 'C' | 'P'; iv: number | null }[]): AtmIv[] {
  const by = new Map<number, number[]>();
  for (const x of xs) {
    if (x.iv === null || !(x.iv > 0)) continue;
    const ys = by.get(x.at);
    if (ys) ys.push(x.iv); else by.set(x.at, [x.iv]);
  }
  return [...by].map(([at, ys]) => ({ at, iv: ys.reduce((a, v) => a + v, 0) / ys.length })).sort((a, b) => a.at - b.at);
}

/**
 * A day's IV reader: the level at any moment of it, from the newest reading at or before that moment -- none in the
 * last `IV_STALE_MS`, no level. The levels are thirds of the IV in the `IV_DAYS` expiry days before, in the same
 * hour of the expiry day (the IV of a contract hours from settling is not the IV of one a day away); an hour with
 * too few readings is cut from all of them; too few in all, no level. Nothing of the day itself goes into its own
 * cut-offs, so a level is something the desk could have known at the fill.
 */
export function ivReader(today: readonly AtmIv[], prior: readonly AtmIv[]): (at: number) => VolLevel | null {
  const all: number[] = [];
  const byHour = new Map<number, number[]>();
  for (const r of prior) {
    if (!(r.iv > 0)) continue;
    all.push(r.iv);
    const h = hourOfDay(r.at), xs = byHour.get(h);
    if (xs) xs.push(r.iv); else byHour.set(h, [r.iv]);
  }
  const thirds = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return { lo: s[Math.floor(s.length / 3)]!, hi: s[Math.floor((2 * s.length) / 3)]! }; };
  const pooled = all.length >= IV_MIN_READINGS ? thirds(all) : null;
  const cuts = new Map<number, { lo: number; hi: number } | null>();
  const cutAt = (h: number) => {
    if (!cuts.has(h)) { const xs = byHour.get(h); cuts.set(h, xs && xs.length >= IV_MIN_READINGS ? thirds(xs) : pooled); }
    return cuts.get(h)!;
  };
  const xs = [...today].sort((a, b) => a.at - b.at);
  return (at) => {
    let lo = 0, hi = xs.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (xs[mid]!.at <= at) lo = mid + 1; else hi = mid; }
    const r = xs[lo - 1];
    if (!r || at - r.at > IV_STALE_MS) return null;
    const c = cutAt(hourOfDay(at));
    if (!c) return null;
    return r.iv < c.lo ? 'low' : r.iv > c.hi ? 'high' : 'medium';
  };
}
/** The start of an expiry day on the IST clock: what a backtest's own time steps are read forward from. */
const DAY_START_IST = '17:30';
export const DEFAULT_PARAMS: BacktestParams = { rule: 'delta', value: 0.1, lots: 10, targetPct: 0.9, stopPct: 3, window: 'desk', deskMax: 0, cePct: 100, pePct: 100 };
/** The desk's limits of a set of settings: null with none. */
type DeskCaps = {
  max: number; side: { CE: number; PE: number } | null;
  /** The most open on one strike (`strikePct` of `max`); null, none. And what a signal does at it. */
  strike: number | null; strikeFull: 'next' | 'skip';
};
export function deskCapsOf(p: Pick<BacktestParams, 'deskMax' | 'cePct' | 'pePct' | 'strikePct' | 'strikeFixed' | 'strikeFull'>): DeskCaps | null {
  const max = p.deskMax ?? 0;
  if (!(max > 0)) return null;
  return {
    max, side: sideCaps(max, { CE: p.cePct ?? 100, PE: p.pePct ?? 100 }),
    strike: strikeMostOf(max, p.strikePct ?? 100, p.strikeFixed ?? null), strikeFull: p.strikeFull === 'skip' ? 'skip' : 'next',
  };
}
/** An option is not sold for less than this, as the strategies' own floor; a backtest may set its own (`minPremium`). */
const MIN_PREMIUM = 10;
const CONTRACT_VALUE = 0.001;
const MIN = 60_000;
/** The board reading a fill is priced on is at most this far from it. */
const BOARD_NEAR_MS = 5 * MIN;

/** `option-tsl`: the option's stop, after a trailing stop had moved it; `option-be` at the price sold (break-even) */
type BtExit = 'perp-tgt' | 'perp-sl' | 'option-tgt' | 'option-sl' | 'option-tsl' | 'option-be' | 'window-end';
const BT_EXITS: readonly BtExit[] = ['perp-tgt', 'perp-sl', 'option-tgt', 'option-sl', 'option-tsl', 'option-be', 'window-end'];
type BtSkip = 'outside-window' | 'no-entry-window' | 'distance' | 'chase' | 'volatility' | 'at-limit' | 'desk-limit' | 'side-limit' | 'strike-limit' | 'no-board' | 'no-strike' | 'no-exit-price';
const BT_SKIPS: readonly BtSkip[] = ['outside-window', 'no-entry-window', 'distance', 'chase', 'volatility', 'at-limit', 'desk-limit', 'side-limit', 'strike-limit', 'no-board', 'no-strike', 'no-exit-price'];
const noSkips = (): Record<BtSkip, number> => ({ 'outside-window': 0, 'no-entry-window': 0, distance: 0, chase: 0, volatility: 0, 'at-limit': 0, 'desk-limit': 0, 'side-limit': 0, 'strike-limit': 0, 'no-board': 0, 'no-strike': 0, 'no-exit-price': 0 });

export type BtSignal = {
  method: string; mode: 'single' | 'mtf'; tf: string; dir: 1 | -1; filledAt: number; fillPrice: number; stop: number;
  /** TGT1, and the further targets where the signal has them: a strategy may be set to exit at TGT2 or TGT3. */
  target: number; tp2?: number | null; tp3?: number | null;
};
export type BoardRow = {
  at: number; cp: 'C' | 'P'; strike: number; spot: number | null; bid: number | null; ask: number | null; mark: number | null; delta: number | null; oi?: number | null;
  /** The contract's mark IV (a fraction), where the reading has one: the σ strike rule measures distance with it. */
  iv?: number | null;
  /** Set on a minute the desk did not record: Delta's mark, with the spread of the desk's last reading around it. */
  est?: boolean;
};

/** One contract's minute from Delta's mark candles: its mark as the minute opened, which is when the desk's own record reads a minute. */
type MarkMinute = { cp: 'C' | 'P'; strike: number; at: number; open: number };
/** What a day's options were priced on: the desk's own minutes, Delta's mark a minute at a time, or the five-minute record alone. */
type BoardGrain = 'own-1m' | 'mark-1m' | '5m';
const BOARD_GRAINS: readonly BoardGrain[] = ['own-1m', 'mark-1m', '5m'];
/** A spread is carried from a reading no older than this: two five-minute readings, so one missed does not leave a hole. */
const SPREAD_KEEP_MS = 10 * 60_000;
/** A day is "a minute at a time" when this share of its minutes has a reading. */
const MINUTE_SHARE = 0.8;

/**
 * A day's board a minute at a time, from what there is: the desk's own minute readings first, its five-minute
 * readings where a minute has none, and -- for a contract and a minute neither has -- Delta's mark with the bid
 * and the offer as far from it as they stood at the desk's last reading of that contract. The delta, BTC and the
 * open interest of an estimated minute are that reading's too. Pure; oldest first.
 *
 * Only a reading at or before the minute is used for the spread, never a later one: nothing in a minute's row
 * was unknown at that minute.
 */
export function minuteBoard(o: { five: readonly BoardRow[]; own: readonly BoardRow[]; marks: readonly MarkMinute[] }): { board: BoardRow[]; grain: BoardGrain } {
  const real = new Map<string, BoardRow[]>();
  const put = (r: BoardRow) => { const k = `${r.cp}${r.strike}`; const xs = real.get(k); if (xs) xs.push(r); else real.set(k, [r]); };
  const seen = new Set<string>();
  for (const r of o.own) { seen.add(`${r.cp}${r.strike}|${r.at}`); put(r); }
  for (const r of o.five) if (!seen.has(`${r.cp}${r.strike}|${r.at}`)) put(r);
  const board: BoardRow[] = [];
  for (const xs of real.values()) { xs.sort((a, b) => a.at - b.at); board.push(...xs); }
  const byContract = new Map<string, MarkMinute[]>();
  for (const m of o.marks) { const k = `${m.cp}${m.strike}`; const xs = byContract.get(k); if (xs) xs.push(m); else byContract.set(k, [m]); }
  for (const [k, ms] of byContract) {
    const xs = real.get(k);
    if (!xs) continue;
    ms.sort((a, b) => a.at - b.at);
    let i = 0;
    for (const m of ms) {
      while (i + 1 < xs.length && xs[i + 1]!.at <= m.at) i++;
      const prior = xs[i]!;
      if (prior.at >= m.at || m.at - prior.at > SPREAD_KEEP_MS || prior.mark === null || !(prior.mark > 0) || !(m.open >= 0)) continue;
      const ask = prior.ask === null || !(prior.ask > 0) ? null : m.open + (prior.ask - prior.mark);
      board.push({
        at: m.at, cp: m.cp, strike: m.strike, spot: prior.spot, mark: m.open, delta: prior.delta, oi: prior.oi ?? null, iv: prior.iv ?? null, est: true,
        bid: prior.bid === null ? null : Math.max(0, m.open - (prior.mark - prior.bid)),
        ask: ask !== null && ask > 0 ? ask : null,
      });
    }
  }
  board.sort((a, b) => a.at - b.at);
  const times = new Set<number>(), ownTimes = new Set<number>();
  for (const r of board) times.add(r.at);
  for (const r of o.own) ownTimes.add(r.at);
  const span = board.length ? (board[board.length - 1]!.at - board[0]!.at) / 60_000 + 1 : 0;
  const grain: BoardGrain = span > 0 && ownTimes.size >= MINUTE_SHARE * span ? 'own-1m' : span > 0 && times.size >= MINUTE_SHARE * span ? 'mark-1m' : '5m';
  return { board, grain };
}
type BtTrade = {
  signal: BtSignal; cp: 'C' | 'P'; strike: number; lots: number;
  entryAt: number; entry: number; exitAt: number; exit: number; by: BtExit;
  /** Dollars after charges. */
  netUsd: number;
  /** The charges on both fills, dollars: the exchange's fee and its GST (`fillChargesUsd`). */
  chargesUsd: number;
  /** How volatile the market was when its signal filled; null where that could not be said. */
  vol: VolLevel | null;
  /** The margin it held while open, dollars: the desk's own estimate at 200x (`fundsRequiredPerContract`), as the Signal Strategies card prices it. */
  marginUsd: number;
  /** What the same trade made on the perp, in points: to the level reached, or to the perp's price at the window's end. */
  perpPts: number;
  /** The option's own target and stop as they stood when it was sold; null where the rules set none. For the trade list. */
  optTgt?: number | null; optStop?: number | null;
  /** Where a trailing stop had brought the option's stop by the exit; absent where it never moved. */
  optStopEnd?: number;
  /** Where the widening had taken the perp's SL and target by the exit; absent where they never moved. */
  perpStopEnd?: number; perpTgtEnd?: number;
  /** The perp level that ends it at its target, as the rules read the signal (TGT1, 2 or 3). */
  perpTgt?: number;
  /** Sold here because the strike its rule picked first was full (`strikePct`, 'next'): that strike. */
  fwdFrom?: number;
};


/**
 * What a backtest does with a signal: whether it is taken, which strike and how many lots, where the perp's
 * target is, the option's own exits, and how many may be open at once. Made from the screen's own settings
 * (`planOfParams`) or from a saved strategy's rules (`planOfStrategy`).
 */
type DayPlan = {
  /** Why this signal is not traded, or null: it is. */
  refuses: (sig: BtSignal) => BtSkip | null;
  /**
   * The strike and the lots, from one reading of the board (both sides, as it stood at `at`). Null: nothing to sell.
   */
  pick: (board: readonly BoardRow[], cp: 'C' | 'P', at: number) => { row: BoardRow; lots: number } | null;
  /** The perp level that ends the trade at its target. */
  targetOf: (sig: BtSignal) => number;
  /** The option's own target and stop, as shares of the premium sold; 0 is none. */
  targetPct: number; stopPct: number;
  /** The target and the stop in force at a moment, where they move with the clock; absent, the ones above all day. */
  targetPctAt?: (at: number) => number;
  stopPctAt?: (at: number) => number;
  /**
   * The option's stop by how volatile the market was at the signal's fill (the volatility study, 17 Oct 2026): it
   * replaces `stopPct` and `stopPctAt` for that trade. A level that cannot be said keeps the plan's own stop.
   */
  stopPctByVol?: Record<VolLevel, number> | null;
  /** The option's stop trailed as the premium falls (`tslTrail`); absent, it stays where it was set. */
  tsl?: Tsl | null;
  /** The option's stop to the price sold once the premium has fallen so far (`breakEvenReached`); absent, off. */
  breakEven?: { move: number; unit: TslUnit } | null;
  /** The perp's SL and target left out: a trade is not closed when the perp reaches it. Absent: both used. */
  skipPerp?: { sl: boolean; tgt: boolean } | null;
  /** The perp's SL and target widened with the 1m ATR (`widenAfter`); absent, the signal's own all trade. */
  perpWiden?: { slAtr: number; tgtAtr: number; mode: WidenMode } | null;
  /**
   * The strike by the same level (the volatility study, 17 Oct 2026: "delta by volatility -- high 0.08, low 0.12"):
   * each level's own pick, in place of `pick` for that trade. A level that cannot be said keeps `pick`.
   */
  pickByVol?: Record<VolLevel, DayPlan['pick']> | null;
  /** The lots by the same level ("fewer lots when it is volatile"), in place of the pick's own. A level not known keeps them. */
  lotsByVol?: Record<VolLevel, number> | null;
  /**
   * When a trade still open is closed by the rules (18 Oct 2026): a strategy closes what it opened at its exit time
   * (strategy/runner.ts `considerExit`, `exitMomentFor`), not at the settlement. Absent: held to the end of the day.
   */
  closeAt?: (sig: BtSignal) => number;
  /** At most this many open at once; null, any number. */
  maxOpen: number | null;
  /** The desk's own limits on top: at most this many across all, and each side at most so many. Null: none. */
  desk?: DeskCaps | null;
  /** The chase guard (`BacktestParams.chase`, `chasing`); absent, off. */
  chase?: Chase | null;
};

/** The screen's own settings as a plan: every signal in the hours chosen, one strike rule, a fixed number of lots, no limit. */
export function planOfParams(p: BacktestParams, span: { from: number; to: number }): DayPlan {
  // The strategies' own hours: from 9:30 PM IST (four hours into the expiry day) to 3:59 PM (91 minutes before it ends).
  const opens = p.window === 'desk' ? span.from + 4 * 60 * MIN : span.from;
  const closes = p.window === 'desk' ? span.to - 91 * MIN : span.to - 5 * MIN;
  // Hours of the owner's own (13 Oct 2026): by the IST clock, as a strategy's own hours are read -- forward from the start, so past midnight is the same sum.
  const custom = p.window === 'custom' && p.hoursFrom && p.hoursTo ? { from: minutesOf(p.hoursFrom), to: minutesOf(p.hoursTo) } : null;
  // The steps in the order the clock reaches them from 5:30 PM, however they were typed: the reader keeps the last
  // one reached in the order it is given (13 Oct 2026: 03:30 typed above 23:30 left 23:30's share on all morning).
  const start = minutesOf(DAY_START_IST);
  const steps = [...(p.targetSteps ?? [])].sort((a, b) => minutesForward(start, minutesOf(a.at)) - minutesForward(start, minutesOf(b.at))).map((x) => ({ at: x.at, value: x.pct }));
  const livePick = planOfStrategy(strategyOfParams(p, null, null), span).pick;
  return {
    refuses: (sig) => {
      if (sig.filledAt < span.from || sig.filledAt >= span.to - 5 * MIN) return 'outside-window';
      if (custom ? !(minutesForward(custom.from, istMinutes(sig.filledAt)) < minutesForward(custom.from, custom.to)) : sig.filledAt < opens || sig.filledAt >= closes) return 'outside-window';
      // In the runner's order: its hours, then its no-entry windows, then the SL / TGT distances.
      if (p.noEntry?.on && noEntryWindowAt({ noEntry: p.noEntry }, istMinutes(sig.filledAt))) return 'no-entry-window';
      return outOfRange(sig, sig.target, p) ? 'distance' : null;
    },
    /*
     * The strike as the desk picks it (owner, 14 Oct 2026: "the backtest a copy of the live logic"): through the live
     * rules' own selection (`selectLegs`, by way of `strategyOfParams`), not a picker of the backtest's own. The two
     * agreed on all but 9 of 35,902 trades over 1-14 Oct; on those 9 the backtest's sold a strike the desk's would
     * not have, and the live check said so.
     */
    pick: livePick,
    targetOf: (sig) => sig.target,
    targetPct: p.targetPct, stopPct: p.stopPct, maxOpen: null, desk: deskCapsOf(p),
    ...(p.tsl ? { tsl: p.tsl } : {}),
    ...(p.breakEven ? { breakEven: p.breakEven } : {}),
    ...(p.chase ? { chase: p.chase } : {}),
    ...(p.skipPerpSl || p.skipPerpTgt ? { skipPerp: { sl: p.skipPerpSl === true, tgt: p.skipPerpTgt === true } } : {}),
    ...((p.widenSlAtr ?? 0) > 0 || (p.widenTgtAtr ?? 0) > 0 ? { perpWiden: { slAtr: p.widenSlAtr ?? 0, tgtAtr: p.widenTgtAtr ?? 0, mode: p.widenMode ?? 'widest' } } : {}),
    // By the clock, where steps are set: read by the function a strategy's own steps are (`exitValueAt`).
    ...(steps.length ? { targetPctAt: (at: number) => exitValueAt({ mode: 'pct', value: p.targetPct, steps }, DAY_START_IST, istMinutes(at)).value } : {}),
  };
}

/** What of a strategy the backtest cannot replay, in words: said beside its result. */
export function strategyCaveats(s: Strategy): string[] {
  const c = s.config, x = exitRules(c);
  const out: string[] = [];
  if (x.target.mode !== 'pct' && x.target.value > 0) out.push('Its option target is set in points or as a price, which is not replayed: no option target is used.');
  if (x.stop.mode !== 'pct' && x.stop.value > 0) out.push('Its option stop is set in points or as a price, which is not replayed: no option stop is used.');
  if (c.strikeRule !== 'premium' && c.strikeRule !== 'delta' && c.strikeRule !== 'strict' && c.strikeRule !== 'distance' && c.strikeRule !== 'sigma') out.push('Its strike is picked by open interest, which the recorded board cannot replay: few or no trades can be made.');
  return out;
}

/**
 * A strategy as a backtest is asked about it: with its methods' history (18 Oct 2026, `strategy_method_updates`) where
 * the route had it to give. A strategy whose methods are picked again every day traded each day on that day's list;
 * backtested on today's list for every day, it was another strategy than the one that traded.
 */
type BacktestStrategy = Strategy & { methodHistory?: readonly { at: number; before: readonly string[]; after: readonly string[] }[] };
/**
 * The methods a strategy took signals of at a moment, as the desk had them then: the list after the last change at or
 * before it; before the first change, the list that change replaced; with no history, its list as it stands.
 */
export function methodsAt(st: Strategy, at: number): readonly string[] {
  const history = (st as BacktestStrategy).methodHistory ?? [];
  if (!history.length) return st.config.signal?.methods ?? [];
  let list: readonly string[] | null = null;
  for (const h of history) { if (h.at <= at) list = h.after; else break; }
  return list ?? history[0]!.before;
}
/** Whether a signal is a strategy's own: its way of reading, its time frames, and a method it took then (`methodsAt`). None: every signal. */
export function ownSignal(st: Strategy | null | undefined): (sig: BtSignal) => boolean {
  const rule = st?.config.signal ?? null;
  if (!st || !rule) return () => true;
  const tfs = ruleTfs(rule) as string[];
  // Its sides (2 Dec 2026, `SignalRule.sides`): a signal on a side it does not sell is not its own, as on the desk.
  return (sig) => sig.mode === rule.mode && (rule.mode !== 'single' || tfs.includes(sig.tf)) && methodsAt(st, sig.filledAt).includes(sig.method)
    && sideOn(rule, legOfSignal(sig.dir, actionOf(rule)));
}

/**
 * Strike blocks laid on the hours they are traded in (18 Oct 2026). A block's time is a time of the expiry day, read
 * from 5:30 PM -- a run together's blocks are set over the whole day, and each saved backtest in it keeps hours of its
 * own. A strategy reads its blocks forward from its entry (`strikePickAt`), so one before the hours open read as one
 * after they close, and was never in force: a 7:00 PM block under the desk's 9:30 PM-3:59 PM did nothing. Here, the
 * last block at or before the hours open is in force from their start; one at or after they close is not traded in;
 * the rest stand as they are -- blocks inside the hours, which is every single backtest's, are unchanged. Hours that
 * run over 5:30 PM span two expiry days and have no one order of the day: their blocks are left as they are.
 */
function blocksForHours(blocks: readonly StrikeBlock[], entryTime: string, exitTime: string): StrikeBlock[] {
  const copy = (b: StrikeBlock, at = b.at): StrikeBlock => ({ ...b, at, premium: { ...b.premium } });
  const start = minutesOf(DAY_START_IST);
  const day = (hhmm: string) => minutesForward(start, minutesOf(hhmm));
  const open = day(entryTime), close = day(exitTime);
  if (close <= open) return blocks.map((b) => copy(b));
  const sorted = [...blocks].sort((a, b) => day(a.at) - day(b.at));
  const before = sorted.filter((b) => day(b.at) <= open).at(-1);
  const inside = sorted.filter((b) => day(b.at) > open && day(b.at) < close).map((b) => copy(b));
  return before ? [copy(before, entryTime), ...inside] : inside;
}

/**
 * A backtest's settings as the strategy the live desk would run with them (owner, 14 Oct 2026: "the live check is
 * the live logic with the backtest's settings; the backtest a copy of the live logic"). The same hours, strike
 * rule, lots, option target (by the clock where it moves) and stop, premium floor and SL / TGT range, on the same
 * time frames and methods -- so the live rules (`planOfStrategy`, the path checked against the desk's own records)
 * can be asked what they do with these settings, signal for signal. No "at most open" of its own: the settings'
 * limit is the account's, laid over it as the backtest lays it.
 *
 * Checked on 1-14 Oct 2026, every saved backtest: 26,040 signals, the same decision on every one, and on all
 * 4,340 traded the same strike and the same money.
 */
export function strategyOfParams(p: BacktestParams, tfs: readonly string[] | null, methods: readonly string[] | null): Strategy {
  const chain = !tfs || tfs.length === 0 ? false : tfs.includes(CHAIN_KEY) && tfs.every((t) => t === CHAIN_KEY);
  const single = (tfs && tfs.length ? tfs.filter((t) => t !== CHAIN_KEY) : [...SIGNAL_TFS]) as SignalTf[];
  const pts = (v: number | undefined) => (v && v > 0 ? Object.fromEntries((chain ? [CHAIN_KEY] : single).map((t) => [t, v])) : undefined);
  const hours = p.window === 'desk' ? { entryTime: '21:30', exitTime: '15:59' }
    : p.window === 'custom' && p.hoursFrom && p.hoursTo ? { entryTime: p.hoursFrom, exitTime: p.hoursTo } : { entryTime: '17:30', exitTime: '17:25' };
  const config: StrategyConfig = {
    ...DEFAULT_CONFIG, trigger: 'signal', liveOrders: false, ...hours, weekdays: [0, 1, 2, 3, 4, 5, 6],
    strikeRule: p.rule, strikeStep: 0, strikeBlocks: blocksForHours(p.strikeBlocks ?? [], hours.entryTime, hours.exitTime), delta: { max: p.value }, premium: { mode: 'atMost', usd: p.value, fallbackUsd: null }, distance: null,
    lots: p.lots, legs: 'both', targetMode: 'pct', stopMode: 'pct', takeProfitPct: p.targetPct, stopLossPct: p.stopPct,
    // Read forward from the day's start, as the settings' own steps are; the strategy's from its entry time -- the same order on the clock.
    targetSteps: (p.targetSteps ?? []).map((x) => ({ at: x.at, value: x.pct })), minPremiumUsd: p.minPremium ?? MIN_PREMIUM, noEntry: p.noEntry?.on ? { on: true, windows: p.noEntry.windows.map((w) => ({ ...w })) } : { on: false, windows: [] },
    signal: {
      mode: chain ? 'mtf' : 'single', tf: single[0] ?? '5m', ...(chain ? {} : { tfs: single }), methods: methods ? [...methods] : [], target: 'tp1', maxOpen: 0, enterOn: 'zone', action: 'sell',
      minSlPts: pts(p.slMin), maxSlPts: pts(p.slMax), minTgtPts: pts(p.tgtMin), maxTgtPts: pts(p.tgtMax),
    },
  } as StrategyConfig;
  return { id: 'settings', name: 'These settings', enabled: true, accountId: null, config } as unknown as Strategy;
}

/**
 * A saved signal strategy as a plan (owner, 13 Oct 2026: "a strategy list in the backtest: choose one, and
 * backtest by it"). Its own rules, read by the same functions the runner trades by: its days and hours, its
 * no-entry window, its nearest and furthest SL and TGT, the strike rule in force at that minute -- picked by the
 * runner's own `selectLegs` from the board as it stood -- its lots, its target (TGT1, 2 or 3), the option's own
 * target and stop, and its "at most N open". Other strategies' trades, the desk-wide limit and margin are not in it.
 */
export function planOfStrategy(s: Strategy, span: { from: number; to: number }, desk: DayPlan['desk'] = null): DayPlan {
  const c = s.config;
  const rule = c.signal!;
  const x = exitRules(c);
  const targetOf = (sig: BtSignal) => (rule.target === 'tp3' ? sig.tp3 : rule.target === 'tp2' ? sig.tp2 : null) ?? sig.target;
  const entry = minutesOf(c.entryTime);
  return {
    refuses: (sig) => {
      const minute = istMinutes(sig.filledAt);
      if (!c.weekdays.includes(istWeekday(sig.filledAt)) || !(minutesForward(entry, minute) < minutesForward(entry, minutesOf(c.exitTime)))) return 'outside-window';
      if (noEntryWindowAt(c, minute)) return 'no-entry-window';
      const sl = Math.abs(sig.fillPrice - sig.stop), tgt = Math.abs(sig.fillPrice - targetOf(sig));
      const needSl = minSlPtsFor(rule, sig.tf), needTgt = minTgtPtsFor(rule, sig.tf), mostSl = maxSlPtsFor(rule, sig.tf), mostTgt = maxTgtPtsFor(rule, sig.tf);
      if ((needSl > 0 && sl < needSl) || (needTgt > 0 && tgt < needTgt) || (mostSl > 0 && sl > mostSl) || (mostTgt > 0 && tgt > mostTgt)) return 'distance';
      return null;
    },
    pick: (board, cp, at) => {
      const spot = board.find((r) => r.spot !== null)?.spot ?? null;
      const nearest = spot === null ? null : board.reduce<number | null>((best, r) => (best === null || Math.abs(r.strike - spot) < Math.abs(best - spot) ? r.strike : best), null);
      // Each strike's distance in expected moves, as the live board measures it (`market/chain.ts`, 2 Dec 2026 for the σ
      // rule): spot x the at-the-money IV (the strike nearest BTC, both sides) x the root of the time to the settlement.
      const atmIvs = nearest === null ? [] : board.filter((r) => r.strike === nearest && typeof r.iv === 'number' && r.iv > 0).map((r) => r.iv!);
      const em = spot !== null && atmIvs.length && span.to > at
        ? spot * (atmIvs.reduce((x, y) => x + y, 0) / atmIvs.length) * Math.sqrt((span.to - at) / (365 * 24 * 3_600_000)) : null;
      const candidates: Candidate[] = board.map((r) => ({
        cp: r.cp, strike: r.strike, sellPrice: r.bid, ask: r.ask, delta: r.delta, oi: r.oi ?? null,
        emBuffer: em !== null && em > 0 && spot !== null ? Math.abs(r.strike - spot) / em : null,
        // The board's own delta as the chance of expiring worthless; the strike nearest BTC is "at the money", as on the live board.
        pOtm: r.delta === null ? null : 1 - Math.abs(r.delta),
        moneyness: r.strike === nearest ? 'ATM' : spot !== null && (r.cp === 'P' ? r.strike < spot : r.strike > spot) ? 'OTM' : 'ITM',
      }));
      // The strike rule in force at that minute: the strategy's own, or the block the clock had reached.
      const now = strikePickAt(c, istMinutes(at));
      const sel = selectLegs({ ...s, config: { ...c, ...now.pick, legs: cp === 'P' ? 'PE' : 'CE' } }, candidates, { spot, hoursToExpiry: (span.to - at) / 3_600_000 });
      const chosen = sel.legs[0];
      const row = chosen ? board.find((r) => r.cp === cp && r.strike === chosen.strike) : undefined;
      if (!chosen || !row || row.bid === null || !(row.bid >= (c.minPremiumUsd ?? MIN_PREMIUM)) || row.ask === null || !(row.ask > 0)) return null;
      return { row, lots: chosen.lots };
    },
    targetOf,
    targetPct: x.target.mode === 'pct' ? x.target.value : 0,
    stopPct: x.stop.mode === 'pct' ? x.stop.value : 0,
    // Its timed steps, read as the runner's stepper reads them: forward from its entry time.
    ...(x.target.mode === 'pct' && x.target.steps.length ? { targetPctAt: (at: number) => exitValueAt(x.target, c.entryTime, istMinutes(at)).value } : {}),
    ...(x.stop.mode === 'pct' && x.stop.steps.length ? { stopPctAt: (at: number) => exitValueAt(x.stop, c.entryTime, istMinutes(at)).value } : {}),
    // Its delta and its SL by volatility, as the runner trades them: each level its own, read by the strategy's own source (`ownVolBy`).
    ...(byVolPicks(s, span, desk)),
    ...(x.stop.mode === 'pct' && c.signal?.slByVol?.on ? { stopPctByVol: { low: c.signal.slByVol.low, medium: c.signal.slByVol.medium, high: c.signal.slByVol.high } } : {}),
    // What it opened, closed at its exit time -- the first after the fill -- as the runner's `considerExit` does.
    closeAt: (sig) => exitMomentFor(c.exitTime, sig.filledAt),
    // The perp's levels it skips (18 Oct 2026), as the runner sends them: a level skipped closes nothing.
    ...(rule.skipPerpSl || rule.skipPerpTgt ? { skipPerp: { sl: rule.skipPerpSl === true, tgt: rule.skipPerpTgt === true } } : {}),
    maxOpen: rule.maxOpen > 0 ? rule.maxOpen : null,
    desk,
  };
}
/** A strategy's strike picks by level, where it sets its delta by volatility: the same pick with each level's delta. */
function byVolPicks(s: Strategy, span: { from: number; to: number }, desk: DayPlan['desk']): Pick<DayPlan, 'pickByVol'> {
  const c = s.config, dv = c.signal?.deltaByVol;
  if (!dv?.on || c.strikeRule !== 'delta') return {};
  const plain = { ...c, signal: { ...c.signal!, deltaByVol: null, slByVol: null } };
  const at = (d: number) => planOfStrategy({ ...s, config: { ...plain, delta: { ...(c.delta ?? { max: d }), max: d } } } as Strategy, span, desk).pick;
  return { pickByVol: { low: at(dv.low), medium: at(dv.medium), high: at(dv.high) } };
}

/** The index of the first item later than `t`, in a list sorted by time. */
function firstAfter<T>(xs: readonly T[], t: number, at: (x: T) => number): number {
  let lo = 0, hi = xs.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (at(xs[mid]!) <= t) lo = mid + 1; else hi = mid; }
  return lo;
}
const atOf = (x: { at: number }) => x.at;

/**
 * Whether a signal sells the way the expiry day has already run (`BacktestParams.chase`): filled at or after `after`,
 * and the perp's last minute closed before the fill `pts` or more from its minute at `from` the same day, up for a
 * buy and down for a sell. Both are the minutes' own closes, so the move is of one record. Both times are read
 * forward from 5:30 PM, as the target steps are. No minute at `from` closed before the fill: not chasing.
 */
export function chasing(c: Chase, sig: BtSignal, bars: readonly MinuteBar[]): boolean {
  const start = minutesOf(DAY_START_IST), fill = minutesForward(start, istMinutes(sig.filledAt));
  const from = minutesForward(start, minutesOf(c.from));
  if (fill < minutesForward(start, minutesOf(c.after)) || fill < from) return false;
  const at = Math.floor(sig.filledAt / MIN) * MIN - (fill - from) * MIN;
  const ref = bars[firstAfter(bars, at - 1, atOf)], now = bars[firstAfter(bars, sig.filledAt - MIN, atOf) - 1];
  if (!ref || !now || ref.at > now.at) return false;
  const move = now.close - ref.close;
  return Math.abs(move) >= c.pts && Math.sign(move) === sig.dir;
}
/** A strategy's plan with the backtest's chase guard on it: the guard is the run's, not the strategy's. */
const withChase = (plan: DayPlan, p: Pick<BacktestParams, 'chase'>): DayPlan => (p.chase ? { ...plan, chase: p.chase } : plan);
/** The chase guard in a cache key. */
const chaseKey = (p: Pick<BacktestParams, 'chase'>) => (p.chase ? `|ch:${p.chase.from}-${p.chase.after}-${p.chase.pts}` : '');

const TF_RANK: Record<string, number> = { '1m': 60, '3m': 180, '5m': 300, '10m': 600, '15m': 900, '30m': 1_800, '1h': 3_600, '2h': 7_200, '4h': 14_400 };
/**
 * The order signals are taken in: as they filled; and those that filled in the same second -- many do, the graders
 * work a minute at a time -- in the live queue's order (strategy/runner.ts `goesBefore`): the longer timeframe
 * first. Then by method, way and direction, so the order never depends on how the database happened to return
 * the rows (13 Oct 2026: with a limit on open trades, which of a tie took the last place changed the day's count
 * from one read to the next -- 759 or 873 for 12 Oct).
 */
export function signalOrder(a: BtSignal, b: BtSignal): number {
  return a.filledAt - b.filledAt
    || (TF_RANK[b.tf] ?? 0) - (TF_RANK[a.tf] ?? 0)
    || a.method.localeCompare(b.method) || a.mode.localeCompare(b.mode) || a.dir - b.dir
    || a.fillPrice - b.fillPrice || a.stop - b.stop;
}

/** One contract's readings as columns, oldest first; a figure the board did not have is NaN. */
type Series = { cp: 'C' | 'P'; strike: number; n: number; at: Float64Array; spot: Float64Array; bid: Float64Array; ask: Float64Array; mark: Float64Array; delta: Float64Array; oi: Float64Array; iv: Float64Array };
/**
 * A day's board made ready to be played: every reading time, and each contract's readings as columns of numbers.
 * A day a minute at a time is a hundred thousand readings and is read by thousands of trades; as rows of objects
 * that was most of a second a day, and too much to keep. Made once (`prepareBoard`) and kept by the backtest's
 * thread for the days that will not change.
 */
type PreparedBoard = { times: Float64Array; series: Map<string, Series>; all: Series[] };

const NONE = Number.NaN;
const orNone = (v: number | null | undefined) => (v === null || v === undefined ? NONE : v);
const orNull = (v: number) => (Number.isNaN(v) ? null : v);
const isPrepared = (b: readonly BoardRow[] | PreparedBoard): b is PreparedBoard => !Array.isArray(b);

export function prepareBoard(board: readonly BoardRow[]): PreparedBoard {
  const rowsOf = new Map<string, BoardRow[]>();
  const seen = new Set<number>();
  for (const r of board) {
    seen.add(r.at);
    const k = `${r.cp}${r.strike}`;
    const xs = rowsOf.get(k);
    if (xs) xs.push(r); else rowsOf.set(k, [r]);
  }
  const series = new Map<string, Series>();
  for (const [k, xs] of rowsOf) {
    // Oldest first, as every board is given; put right where one is not.
    for (let i = 1; i < xs.length; i++) if (xs[i]!.at < xs[i - 1]!.at) { xs.sort((a, b) => a.at - b.at); break; }
    const n = xs.length;
    const s: Series = { cp: xs[0]!.cp, strike: xs[0]!.strike, n, at: new Float64Array(n), spot: new Float64Array(n), bid: new Float64Array(n), ask: new Float64Array(n), mark: new Float64Array(n), delta: new Float64Array(n), oi: new Float64Array(n), iv: new Float64Array(n) };
    for (let i = 0; i < n; i++) {
      const r = xs[i]!;
      s.at[i] = r.at; s.spot[i] = orNone(r.spot); s.bid[i] = orNone(r.bid); s.ask[i] = orNone(r.ask); s.mark[i] = orNone(r.mark); s.delta[i] = orNone(r.delta); s.oi[i] = orNone(r.oi); s.iv[i] = orNone(r.iv ?? null);
    }
    series.set(k, s);
  }
  return { times: Float64Array.from(seen).sort(), series, all: [...series.values()] };
}

/** The first index of a sorted column later than `t`. */
function after(xs: Float64Array, t: number, n = xs.length): number {
  let lo = 0, hi = n;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (xs[mid]! <= t) lo = mid + 1; else hi = mid; }
  return lo;
}

/** One reading of the board as rows again -- every contract that has that time -- for a strike rule to pick from. */
export function readingAt(b: PreparedBoard, t: number): BoardRow[] {
  const out: BoardRow[] = [];
  for (const s of b.all) {
    const i = after(s.at, t, s.n) - 1;
    if (i < 0 || s.at[i] !== t) continue;
    out.push({ at: t, cp: s.cp, strike: s.strike, spot: orNull(s.spot[i]!), bid: orNull(s.bid[i]!), ask: orNull(s.ask[i]!), mark: orNull(s.mark[i]!), delta: orNull(s.delta[i]!), oi: orNull(s.oi[i]!), iv: orNull(s.iv[i]!) });
  }
  return out;
}

/**
 * One expiry day: every signal filled in it, traded on its board. `from`/`to` are the day's span; `bars` its perp
 * minutes; `board` every reading of the contract that settles at `to`, oldest first. The signals are taken in the
 * order they filled, which is what "at most N open" is counted in.
 */
type DayOut = { trades: BtTrade[]; skipped: Record<BtSkip, number>; /** Each signal not traded, with why: what the time frame and method filters count. */ refused: { signal: BtSignal; why: BtSkip }[] };
/** One backtest's part of a day: its signals, the rules it trades them by, and its volatility filter. */
type DayBook = {
  signals: readonly BtSignal[]; plan: DayPlan;
  /** The volatility at a moment (`volReader`), and the one level to keep where the filter is on. */
  volAt?: (at: number) => VolLevel | null; volOnly?: VolLevel | null;
};

export function simulateDay(o: {
  from: number; to: number; signals: readonly BtSignal[]; bars: readonly MinuteBar[];
  /** The board as rows, or one already made ready (`prepareBoard`). */
  board: readonly BoardRow[] | PreparedBoard; params?: BacktestParams; plan?: DayPlan;
  volAt?: (at: number) => VolLevel | null; volOnly?: VolLevel | null;
}): DayOut {
  const plan = o.plan ?? planOfParams(o.params ?? DEFAULT_PARAMS, { from: o.from, to: o.to });
  return simulateTogether({ from: o.from, to: o.to, bars: o.bars, board: o.board, books: [{ signals: o.signals, plan, volAt: o.volAt, volOnly: o.volOnly }] })[0]!;
}

/**
 * Several backtests on one day, on one clock (owner, 13 Oct 2026: "the portfolio's margin at most, together --
 * work it out correctly"). Each book trades its own signals by its own rules; what they share is the order -- as
 * they filled, the longer timeframe first, as the desk's one queue takes them -- and, where `shared` is given, ONE
 * limit on what is open across all of them: the desk's "at most open" and its CE and PE shares are an account's,
 * not a strategy's, so seven backtests of 120 each run side by side on one account are not 840 places but 120.
 * Before, each kept its own 120 and the total said 152 open at once -- more than the account would ever hold, and
 * a margin worked from trades it would not have taken.
 *
 * Without `shared` each book is counted against its own plan's limit, on its own trades: one book alone is
 * `simulateDay`. A book's own "at most N open" (a strategy's) is always its own.
 */
export function simulateTogether(o: {
  from: number; to: number; bars: readonly MinuteBar[]; board: readonly BoardRow[] | PreparedBoard;
  books: readonly DayBook[];
  /** One account's limit over every book; null or absent, each book's own. */
  shared?: DayPlan['desk'];
}): DayOut[] {
  const { to } = o;
  const outs: DayOut[] = o.books.map(() => ({ trades: [], skipped: noSkips(), refused: [] }));
  const board = isPrepared(o.board) ? o.board : prepareBoard(o.board);
  const times = board.times;
  // A strike rule's pick depends on the reading and the side alone: thousands of signals share a few hundred of them.
  const picksOf = o.books.map(() => new Map<number, ReturnType<DayPlan['pick']>>());
  // The target and the stop by the clock depend on the minute alone.
  const tgtPctsOf = o.books.map(() => new Map<number, number>()), stopPctsOf = o.books.map(() => new Map<number, number>());
  const pctAt = (memo: Map<number, number>, f: (at: number) => number, at: number) => { let v = memo.get(at); if (v === undefined) { v = f(at); memo.set(at, v); } return v; };
  const lastBar = o.bars[o.bars.length - 1];
  // The 1m ATR at each minute's close, worked out once for every book that widens the perp's levels.
  const minuteAtrs = o.books.some((b) => b.plan.perpWiden) ? minuteAtr(o.bars) : null;
  /** When each trade still open ends, its side and whose it is: what "at most N open" and each side's limit count. */
  let open: { until: number; side: 'CE' | 'PE'; book: number; cp: 'C' | 'P'; strike: number }[] = [];
  const shared = o.shared ?? null;
  // One line for all of them, in the order the desk takes signals; two books' same signal, in the books' own order.
  const line = o.books.flatMap((b, book) => b.signals.map((sig) => ({ sig, book }))).sort((a, b) => signalOrder(a.sig, b.sig) || a.book - b.book);

  for (const { sig, book } of line) {
    const me = o.books[book]!, plan = me.plan, out = outs[book]!;
    const picks = picksOf[book]!, tgtPcts = tgtPctsOf[book]!, stopPcts = stopPctsOf[book]!;
    const { trades } = out;
    const t0 = sig.filledAt;
    const skip = (why: BtSkip) => { out.skipped[why]++; out.refused.push({ signal: sig, why }); };
    const refused = plan.refuses(sig);
    if (refused) { skip(refused); continue; }
    if (plan.chase && chasing(plan.chase, sig, o.bars)) { skip('chase'); continue; }
    const vol = me.volAt ? me.volAt(t0) : null;
    // A signal whose volatility cannot be said is not one of the level asked for.
    if (me.volOnly && vol !== me.volOnly) { skip('volatility'); continue; }
    open = open.filter((x) => x.until > t0);
    const mine = shared ? open : open.filter((x) => x.book === book);
    // In the runner's order: its own limit, then the desk's, then the side's (strategy/runner.ts `takeSignal`).
    if (plan.maxOpen !== null && (shared ? open.filter((x) => x.book === book) : mine).length >= plan.maxOpen) { skip('at-limit'); continue; }
    const desk = shared ?? plan.desk ?? null;
    if (desk && mine.length >= desk.max) { skip('desk-limit'); continue; }
    const side: 'CE' | 'PE' = sig.dir === 1 ? 'PE' : 'CE';
    if (desk?.side && mine.filter((x) => x.side === side).length >= desk.side[side]) { skip('side-limit'); continue; }
    // The reading nearest the fill; of two as near, the earlier.
    const next = after(times, t0);
    const near = next === 0 ? (times.length ? 0 : -1) : next === times.length || t0 - times[next - 1]! <= times[next]! - t0 ? next - 1 : next;
    if (near === -1 || Math.abs(times[near]! - t0) > BOARD_NEAR_MS) { skip('no-board'); continue; }
    const cp = sig.dir === 1 ? 'P' as const : 'C' as const;
    // Several trades may share a contract, and several books one signal, as on the desk (the one-per-contract rule of 14 Oct morning was lifted).
    // The strike rule of this signal's level where the plan picks by volatility; the reading, the side and the rule decide the pick.
    const volPick = plan.pickByVol && vol ? plan.pickByVol[vol] : null;
    const pickKey = ((near * 2 + (cp === 'P' ? 1 : 0)) * 4 + (volPick && vol ? 1 + VOL_LEVELS.indexOf(vol) : 0)) * 32;
    let picked = picks.get(pickKey);
    if (picked === undefined) {
      picked = (volPick ?? plan.pick)(readingAt(board, times[near]!), cp, times[near]!);
      picks.set(pickKey, picked);
    }
    if (!picked) { skip('no-strike'); continue; }
    /*
     * The most on one strike, as the runner holds it (strategy/runner.ts, 22 Oct 2026): what is open on the strike
     * picked -- the account's, every book's where they share it -- against its number. At it, skipped; or, forwarding,
     * the rule picks again among the strikes further out (above a call's, below a put's) not full themselves.
     */
    let fwdFrom: number | undefined;
    if (desk?.strike != null) {
      const cap = desk.strike;
      const onStrike = (k: number) => mine.reduce((n, x) => n + (x.cp === cp && x.strike === k ? 1 : 0), 0);
      const first = picked.row;
      if (onStrike(first.strike) >= cap) {
        if (desk.strikeFull === 'skip') { skip('strike-limit'); continue; }
        const out = readingAt(board, times[near]!).filter((r) => r.cp === cp && (cp === 'C' ? r.strike > first.strike : r.strike < first.strike) && onStrike(r.strike) < cap);
        const again = out.length ? (volPick ?? plan.pick)(out, cp, times[near]!) : null;
        if (!again) { skip('strike-limit'); continue; }
        picked = again;
        fwdFrom = first.strike;
      }
    }
    const pick = picked.row, lots = plan.lotsByVol && vol ? plan.lotsByVol[vol] : picked.lots;
    const entry = pick.bid!, entryAt = times[near]!;
    const target = plan.targetOf(sig);

    // The perp: the first minute after the fill's own that holds the stop or the target; both in one bar is the stop.
    // Closed by the rules at the strategy's exit time, if that comes before the day's end -- as the desk closes it.
    const closesAt = Math.min(to - MIN, plan.closeAt?.(sig) ?? Number.POSITIVE_INFINITY);
    const closeBar = closesAt < to - MIN ? o.bars[firstAfter(o.bars, closesAt - 1, atOf) - 1] : lastBar;
    let perpAt = closesAt, perpBy: 'perp-tgt' | 'perp-sl' | 'window-end' = 'window-end', perpPx = closeBar?.close ?? lastBar?.close ?? sig.fillPrice;
    const fillMinute = Math.floor(t0 / MIN) * MIN;
    // The levels in force: the signal's own, widened after each closed minute where the plan says so.
    const widen = plan.perpWiden ?? null;
    const own = { stop: sig.stop, target };
    let lv = own;
    // The 1m ATR at the fill: what "calm again" is measured against.
    const first = firstAfter(o.bars, fillMinute, atOf);
    const baseAtr = widen?.mode === 'calm' && minuteAtrs && first > 0 ? minuteAtrs[first - 1]! : undefined;
    for (let i = first; i < o.bars.length; i++) {
      const b = o.bars[i]!;
      if (b.at >= closesAt) break;
      // Inside the minute, at the levels the last close left: a touch is a hit then, not at this minute's close.
      const stop = !plan.skipPerp?.sl && (sig.dir === 1 ? b.low <= lv.stop : b.high >= lv.stop);
      const tgt = !plan.skipPerp?.tgt && (sig.dir === 1 ? b.high >= lv.target : b.low <= lv.target);
      if (stop || tgt) { perpAt = b.at + MIN; perpBy = stop ? 'perp-sl' : 'perp-tgt'; perpPx = stop ? lv.stop : lv.target; break; }
      if (widen && minuteAtrs) lv = widenAfter(lv, { dir: sig.dir, entry: sig.fillPrice, atr: minuteAtrs[i]!, slAtr: widen.slAtr, tgtAtr: widen.tgtAtr, mode: widen.mode, baseAtr, own });
    }

    // The option's own readings between: its target (a resting buy, filled at its price) and its stop (bought at the offer).
    const series = board.series.get(`${cp}${pick.strike}`);
    // The option's own levels at a moment: fixed all day, or by the clock where the plan has steps -- or, where the
    // plan sets the stop by volatility and this signal's level is known, that level's stop for the whole trade.
    const volStop = plan.stopPctByVol && vol ? plan.stopPctByVol[vol] : null;
    const tgtAtFn = plan.targetPctAt, stopAtFn = volStop === null ? plan.stopPctAt : undefined;
    const level = (pc: number, sign: 1 | -1) => (pc > 0 ? entry * (1 + sign * pc) : null);
    const fixedTgt = level(plan.targetPct, -1), fixedStop = level(volStop ?? plan.stopPct, 1);
    let restingAt = tgtAtFn ? level(pctAt(tgtPcts, tgtAtFn, entryAt), -1) : fixedTgt;
    const tgtAtEntry = restingAt, stopAtEntry = stopAtFn ? level(pctAt(stopPcts, stopAtFn, entryAt), 1) : fixedStop;
    let exit: number | null = null, exitAt = perpAt, by: BtExit = perpBy;
    // A trailing stop: the best offer since the sale, and how far the stop has come down for it.
    const tsl = plan.tsl ?? null, be = plan.breakEven ?? null;
    let best = entry, trailBy = 0, atEntry = false, lastStop: number | null = null;
    // BTC at the reading the exit is priced on: what the exit's own fee is worked from.
    let exitSpot = pick.spot;
    if (series) {
      const { at, ask, mark, spot, n } = series;
      for (let i = after(at, entryAt, n); i < n; i++) {
        const t = at[i]!, offer = ask[i]!;
        if (t >= perpAt) {
          // The first reading at or after the perp's exit: what buying back costs then.
          exit = offer > 0 ? offer : mark[i]! > 0 ? mark[i]! : null;
          exitSpot = orNull(spot[i]!) ?? exitSpot;
          /*
           * Unless the offer is by then at or under the option's own target (13 Oct 2026, 38 to 458 trades in
           * 34,000 to 42,000): the buy resting there filled on the way down, at its own price, before the desk had
           * anything to close -- so the trade is the target's, and is not bought back for less than its own order
           * stood at. A few cents a trade, and every one of them in the backtest's favour.
           */
          const resting = tgtAtFn ? level(pctAt(tgtPcts, tgtAtFn, t), -1) : fixedTgt;
          if (offer > 0 && resting !== null && offer <= resting + 1e-9) {
            exit = restingAt !== null && resting > restingAt + 1e-9 ? Math.min(resting, offer) : resting;
            exitAt = t; by = 'option-tgt';
          }
          break;
        }
        if (!(offer > 0)) continue;
        // Prices are on a tick and the levels are products of shares: a level reached exactly must not be missed by a rounding.
        const tgtAt = tgtAtFn ? level(pctAt(tgtPcts, tgtAtFn, t), -1) : fixedTgt;
        const setStop = stopAtFn ? level(pctAt(stopPcts, stopAtFn, t), 1) : fixedStop;
        if ((tsl || be) && offer < best) {
          best = offer;
          if (tsl) trailBy = tslTrail(tsl, entry, best);
          if (be && !atEntry) atEntry = breakEvenReached(be, entry, best);
        }
        const trailed = setStop !== null && trailBy > 0 ? setStop - trailBy : setStop;
        // At break-even the stop is the price sold, or the trailed one where that is tighter: never loosened.
        const stopAt = atEntry ? (trailed === null ? entry : Math.min(trailed, entry)) : trailed;
        lastStop = stopAt;
        if (tgtAt !== null && offer <= tgtAt + 1e-9) {
          // A resting buy fills at its own price as the offer comes down to it. One just moved UP over the offer by a
          // time step (a lower share kept) is a buy placed through the market: it fills at the offer.
          exit = restingAt !== null && tgtAt > restingAt + 1e-9 ? Math.min(tgtAt, offer) : tgtAt;
          exitAt = t; by = 'option-tgt'; exitSpot = orNull(spot[i]!) ?? exitSpot; break;
        }
        restingAt = tgtAt;
        if (stopAt !== null && offer >= stopAt - 1e-9) { exit = offer; exitAt = t; by = atEntry && stopAt === entry ? 'option-be' : trailBy > 0 ? 'option-tsl' : 'option-sl'; exitSpot = orNull(spot[i]!) ?? exitSpot; break; }
      }
      if (exit === null && n > 0 && at[n - 1]! > entryAt) {
        // No reading at or after the exit -- held to the end, or out in the day's last minutes: the last reading the contract has.
        exit = ask[n - 1]! > 0 ? ask[n - 1]! : orNull(mark[n - 1]!);
        if (exit !== null) exitSpot = orNull(spot[n - 1]!) ?? exitSpot;
      }
    }
    if (exit === null || !(exit >= 0)) { skip('no-exit-price'); continue; }

    const charges = fillChargesUsd({ price: entry, contracts: lots, contractValue: CONTRACT_VALUE, spot: pick.spot }).totalUsd
      + fillChargesUsd({ price: exit, contracts: lots, contractValue: CONTRACT_VALUE, spot: exitSpot }).totalUsd;
    open.push({ until: exitAt, side: cp === 'P' ? 'PE' : 'CE', book, cp, strike: pick.strike });
    trades.push({
      signal: sig, cp, strike: pick.strike, lots, entryAt, entry, exitAt, exit, by, ...(fwdFrom !== undefined ? { fwdFrom } : {}),
      netUsd: (entry - exit) * lots * CONTRACT_VALUE - charges, chargesUsd: charges, vol,
      marginUsd: fundsRequiredPerContract({ spot: pick.spot ?? sig.fillPrice, premium: entry, leverage: 200, contractValue: CONTRACT_VALUE }) * lots,
      perpPts: (perpPx - sig.fillPrice) * sig.dir,
      optTgt: tgtAtEntry, optStop: stopAtEntry, perpTgt: target,
      // Where a trailing stop had brought the stop by the exit: said beside the stop it started from.
      // Only a stop the trail or the break-even moved: one by the clock is the rule's own.
      ...((trailBy > 0 || atEntry) && lastStop !== null && lastStop !== stopAtEntry ? { optStopEnd: lastStop } : {}),
      // And where the widening had taken the perp's levels.
      ...(lv.stop !== sig.stop ? { perpStopEnd: lv.stop } : {}), ...(lv.target !== target ? { perpTgtEnd: lv.target } : {}),
    });
  }
  return outs;
}

// ------------------------------------------------------------------ adding up

/** A count of backtested trades: money after charges, the same trades' perp points, and each exit with how many of its trades made money. */
type BtTot = {
  n: number; wins: number; losses: number; net: number; won: number; lost: number; perpPts: number;
  /**
   * The same trades on the perp, apart from the options (18 Oct 2026, the R&D audit: "perp R and options P&L after
   * fees, separately -- a good perp result is not a good options one"): how many the perp won after its fees, its
   * points after them (`PERP_FEE_RATE` a side and GST, on the fill), and its R before and after them -- the points
   * over the signal's own risk, fill to stop. Sums; `perpPts` is the points before fees.
   */
  perpWins: number; perpNetPts: number; perpR: number; perpRNet: number;
  /** The charges on every fill, dollars: `net` is after them, `net + charges` before. */
  charges: number;
  exits: Partial<Record<BtExit, { n: number; wins: number; net: number }>>;
};
const zeroBt = (): BtTot => ({ n: 0, wins: 0, losses: 0, net: 0, won: 0, lost: 0, perpPts: 0, perpWins: 0, perpNetPts: 0, perpR: 0, perpRNet: 0, charges: 0, exits: {} });
/** The perp's taker fee a side, as the research counts it (0.05%), and the GST on it: what a perp round trip costs in points. */
const PERP_FEE_RATE = 0.0005;
export const perpFeePts = (price: number) => 2 * PERP_FEE_RATE * (1 + GST_RATE) * price;
/** One trade on the perp: its points after the round trip's fees, and its R before and after them (0 with no risk). */
export function perpOf(t: { perpPts: number; signal: Pick<BtSignal, 'fillPrice' | 'stop'> }): { netPts: number; r: number; rNet: number } {
  const risk = Math.abs(t.signal.fillPrice - t.signal.stop), netPts = t.perpPts - perpFeePts(t.signal.fillPrice);
  return { netPts, r: risk > 0 ? t.perpPts / risk : 0, rNet: risk > 0 ? netPts / risk : 0 };
}
function addBt(a: BtTot, b: BtTot): BtTot {
  a.n += b.n; a.wins += b.wins; a.losses += b.losses; a.net += b.net; a.won += b.won; a.lost += b.lost; a.perpPts += b.perpPts; a.perpWins += b.perpWins; a.perpNetPts += b.perpNetPts; a.perpR += b.perpR; a.perpRNet += b.perpRNet; a.charges += b.charges;
  for (const k of BT_EXITS) {
    const x = b.exits[k];
    if (!x) continue;
    const mine = a.exits[k] ?? (a.exits[k] = { n: 0, wins: 0, net: 0 });
    mine.n += x.n; mine.wins += x.wins; mine.net += x.net;
  }
  return a;
}
/**
 * The fifteen minutes of the trading day a signal filled in: 0 is 5:30-5:45 PM IST, when the daily contract's day
 * begins, 95 the last quarter before the next 5:30 PM. Sessions of any length the screen asks for -- 15 minutes to six
 * hours -- are made of these (owner, 15 Oct 2026: "by session, 1h by default, 15m to 6h").
 */
const SLOT_MS = 15 * 60_000;
const slotOf = (ms: number): number => {
  const day = 86_400_000, sinceStart = (ms + 330 * 60_000 - (17 * 60 + 30) * 60_000) % day;
  return Math.floor(((sinceStart + day) % day) / SLOT_MS);
};
type BtCell = { day: string; method: string; mode: 'single' | 'mtf'; tf: string; vol: VolLevel | null; slot: number; tot: BtTot };
/**
 * One method's trades in one fifteen-minute slot, over the range: what the session table is added up from. `stops`:
 * of them, those bought back at a stop loss -- the perp's or the option's, not a trailing SL or break-even (23 Oct
 * 2026, owner: "SL % per session").
 */
type BtSlotRow = { slot: number; method: string; name: string; n: number; wins: number; net: number; charges: number; stops: number };
const STOP_EXITS: readonly BtExit[] = ['perp-sl', 'option-sl'];
export const stopsOf = (t: Pick<BtTot, 'exits'>) => STOP_EXITS.reduce((n, k) => n + (t.exits[k]?.n ?? 0), 0);
function slotRows(cells: readonly Pick<BtCell, 'slot' | 'method' | 'tot'>[], nameOf: (id: string) => string, into = new Map<string, BtSlotRow>()): Map<string, BtSlotRow> {
  for (const c of cells) {
    const k = `${c.slot}|${c.method}`;
    const r = into.get(k) ?? { slot: c.slot, method: c.method, name: nameOf(c.method), n: 0, wins: 0, net: 0, charges: 0, stops: 0 };
    r.n += c.tot.n; r.wins += c.tot.wins; r.net += c.tot.net; r.charges += c.tot.charges; r.stops += stopsOf(c.tot);
    into.set(k, r);
  }
  return into;
}
const slotList = (m: Map<string, BtSlotRow>) => [...m.values()].sort((a, b) => a.slot - b.slot || b.net - a.net);

function cellsOf(day: string, trades: readonly BtTrade[]): BtCell[] {
  const by = new Map<string, BtCell>();
  for (const t of trades) {
    const s = t.signal;
    const slot = slotOf(s.filledAt);
    const key = `${s.method}|${s.mode}|${s.tf}|${t.vol}|${slot}`;
    const cell = by.get(key) ?? { day, method: s.method, mode: s.mode, tf: s.tf, vol: t.vol, slot, tot: zeroBt() };
    by.set(key, cell);
    const x = cell.tot, win = t.netUsd > 0;
    x.n++; x.net += t.netUsd; x.perpPts += t.perpPts; x.charges += t.chargesUsd;
    // The perp's own: after its fees, and over the signal's risk.
    const p = perpOf(t);
    x.perpNetPts += p.netPts; x.perpR += p.r; x.perpRNet += p.rNet; if (p.netPts > 0) x.perpWins++;
    if (win) { x.wins++; x.won += t.netUsd; } else { x.losses++; x.lost -= t.netUsd; }
    const e = x.exits[t.by] ?? (x.exits[t.by] = { n: 0, wins: 0, net: 0 });
    e.n++; e.net += t.netUsd; if (win) e.wins++;
  }
  return [...by.values()];
}

/** A trade's time open and the margin it held, with what it is filtered by: what the day's peak margin is worked from. */
type Span = { at: number; until: number; margin: number; lots: number; tf: string; method: string };
/** A day's signals by what they are filtered by: how many there were of a time frame and method, and why those not traded were not. */
type Tally = { tf: string; method: string; signals: number; skipped: Record<BtSkip, number>; /** Traded one strike further out, the one picked first being full. */ fwd: number };
type HeldDay = { at: number; cells: BtCell[]; tally: Tally[]; spans: Span[]; grain: BoardGrain };
const held = new Map<string, HeldDay>();
/** At most this many worked days are kept -- some sixty sets of settings over a fortnight; the longest unasked-for goes first. */
const HELD_MAX = 800;
export function clearSignalBacktestCache(): void { held.clear(); raw.clear(); ivHeld.clear(); levelHeld.clear(); baselineHeld.clear(); forgetOwnMinutes(); }
/** The SL or the TGT outside the range asked for: nearer than a minimum, or further than a maximum. 0 is no bound. */
function outOfRange(sig: BtSignal, target: number, p: Pick<BacktestParams, 'slMin' | 'slMax' | 'tgtMin' | 'tgtMax'>): boolean {
  const sl = Math.abs(sig.fillPrice - sig.stop), tgt = Math.abs(sig.fillPrice - target);
  const lo = (v: number, min = 0) => min > 0 && v < min, hi = (v: number, max = 0) => max > 0 && v > max;
  return lo(sl, p.slMin) || hi(sl, p.slMax) || lo(tgt, p.tgtMin) || hi(tgt, p.tgtMax);
}
/** The most on one strike as a key: its per cent and what is done at it; none at 100 or absent. */
const strikeKey = (p: Pick<BacktestParams, 'strikePct' | 'strikeFull'>) => ((p.strikePct ?? 100) >= 100 ? 'sk:-' : `sk:${p.strikePct}${p.strikeFull === 'skip' ? 's' : 'n'}`);
export const paramsKey = (p: BacktestParams) => `${p.rule}|${p.value}|${p.lots}|${p.targetPct}|${p.stopPct}|${p.window}${p.window === 'custom' ? `:${p.hoursFrom}-${p.hoursTo}` : ''}|${p.deskMax ?? 0}|${p.cePct ?? 100}|${p.pePct ?? 100}|${strikeKey(p)}|${p.slMin ?? 0}-${p.slMax ?? 0}-${p.tgtMin ?? 0}-${p.tgtMax ?? 0}|${(p.targetSteps ?? []).map((x) => `${x.at}=${x.pct}`).join(',')}|vol:${p.vol ?? 'off'}|vb:${p.volBy ?? 'atr'}|floor:${p.minPremium ?? MIN_PREMIUM}|ne:${p.noEntry?.on ? p.noEntry.windows.map((w) => `${w.from}-${w.to}`).join(',') : ''}|sb:${p.strikeBlocks?.length ? JSON.stringify(p.strikeBlocks) : ''}|tsl:${p.tsl ? tslQueryOf(p.tsl) : ''}|wid:${p.widenSlAtr ?? 0}-${p.widenTgtAtr ?? 0}-${p.widenMode ?? 'widest'}|skip:${p.skipPerpSl ? 'sl' : ''}${p.skipPerpTgt ? 'tgt' : ''}|be:${p.breakEven ? `${p.breakEven.move}${p.breakEven.unit}` : ''}${chaseKey(p)}`;
/** A strategy's rules as a key: its id, and its rules themselves -- edited, it is another backtest. */
function strategyKey(s: Strategy): string {
  // Its methods' history too: a new day's pick is another backtest of the same rules (`methodsAt`).
  const text = JSON.stringify({ c: s.config, h: (s as BacktestStrategy).methodHistory ?? [] });
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (Math.imul(h, 31) + text.charCodeAt(i)) | 0;
  return `strategy:${s.id}:${h}`;
}
/** A day still running, or just over, is worked again after this long; one long settled is kept. */
const FRESH_MS = 5 * 60_000;
const SETTLED_MS = 6 * 3_600_000;

const expiryCodeOf = (day: string) => `${day.slice(8, 10)}${day.slice(5, 7)}${day.slice(2, 4)}`;

/**
 * A day as it was read: its signals in the order they are taken, its perp minutes (from two hours before it, for
 * the volatility at its first signals), and its board made ready. Kept by the thread that works the backtests --
 * a settled day does not change, and reading and preparing a day a minute at a time is most of what one costs;
 * with it kept, another set of settings is only the arithmetic again.
 */
type RawDay = { at: number; signals: BtSignal[]; minutes: MinuteBar[]; board: PreparedBoard; grain: BoardGrain };
const raw = new Map<string, RawDay>();
/** At most this many days are kept ready (about 7 MB each a minute at a time); the oldest read goes first. */
const RAW_DAYS = 45;

async function rawDay(day: string, now: number, marksSeen: number): Promise<RawDay> {
  // With how many of its contracts' minutes have been fetched: a day read on the five-minute record is read again when they arrive.
  const id = `${day}|marks:${marksSeen}`;
  const h = raw.get(id);
  const { from, to } = sessionOf(day);
  if (h && (h.at >= to + SETTLED_MS || now - h.at < FRESH_MS)) return h;
  type Reading = { at: string; cp: 'C' | 'P'; strike: number; spot: number | null; bid: number | null; ask: number | null; mark: number | null; delta: number | null; oi: number | null; mark_iv: number | null };
  const code = expiryCodeOf(day);
  const [sig, bars, five, own, wanted] = await Promise.all([
    rows<Record<string, string | number | null>>(
      `SELECT method, mode, tf, dir, filled_at, fill_price, stop, tp1, tp2, tp3 FROM entry_setups
        WHERE filled_at IS NOT NULL AND filled_at >= $1 AND filled_at < $2 AND first_seen >= $3 AND fill_price IS NOT NULL
        ORDER BY filled_at`, [Math.floor(from / 1_000), Math.floor(to / 1_000), from - 5 * 86_400_000]),
    rows<{ at: string; high: number; low: number; vwap: number }>(
      // From two hours before the day: the volatility at its first signals is read from the candles behind them.
      'SELECT at, high, low, vwap FROM trade_flow_1m WHERE at >= $1 AND at < $2 AND high IS NOT NULL AND low IS NOT NULL AND vwap IS NOT NULL ORDER BY at', [from - VOL_CANDLES * 900_000, to]),
    rows<Reading>('SELECT at, cp, strike, spot, bid, ask, mark, delta, oi, mark_iv FROM option_snapshots WHERE expiry = $1 AND at >= $2 AND at <= $3 ORDER BY at', [code, from - BOARD_NEAR_MS, to]),
    rows<Reading>('SELECT at, cp, strike, spot, bid, ask, mark, delta, oi, mark_iv FROM option_snapshots_1m WHERE expiry = $1 AND at >= $2 AND at <= $3 ORDER BY at', [code, from - BOARD_NEAR_MS, to]),
    // Delta's minutes are used for a day only once every contract of it has been fetched: half a board would pick other strikes.
    to <= now ? marksWanted(day, { from, to }) : Promise.resolve(['still running']),
  ]);
  // A contract's minutes as one line of text each -- "time:mark,time:mark" -- not a row a minute: a hundred thousand rows a day is mostly the cost of carrying them.
  const marks = wanted.length ? [] : await rows<{ symbol: string; xs: string }>(
    `SELECT m.symbol, string_agg(m.at::text || ':' || m.open::text, ',' ORDER BY m.at) AS xs
       FROM option_marks_fetched f JOIN option_marks_1m m ON m.symbol = f.symbol
      WHERE f.expiry = $1 AND m.at >= $2 AND m.at <= $3 GROUP BY m.symbol`, [code, from - BOARD_NEAR_MS, to]);
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  const signals: BtSignal[] = sig.map((x): BtSignal => ({
    method: String(x.method), mode: x.mode === 'mtf' ? 'mtf' : 'single', tf: String(x.tf), dir: Number(x.dir) === 1 ? 1 : -1,
    filledAt: Number(x.filled_at) * 1_000, fillPrice: Number(x.fill_price), stop: Number(x.stop), target: Number(x.tp1), tp2: num(x.tp2), tp3: num(x.tp3),
  })).sort(signalOrder);
  const minutes: MinuteBar[] = bars.map((b) => ({ at: Number(b.at), high: Number(b.high), low: Number(b.low), close: Number(b.vwap) }));
  const reading = (b: Reading): BoardRow => ({ at: Number(b.at), cp: b.cp, strike: Number(b.strike), spot: num(b.spot), bid: num(b.bid), ask: num(b.ask), mark: num(b.mark), delta: num(b.delta), oi: num(b.oi), iv: num(b.mark_iv) });
  const minuteMarks: MarkMinute[] = [];
  for (const m of marks) {
    // `P-BTC-80000-091026`: the side and the strike are in the contract's own name.
    const part = m.symbol.split('-'), cp = part[0] === 'P' ? 'P' as const : 'C' as const, strike = Number(part[2]);
    for (const pair of m.xs.split(',')) { const cut = pair.indexOf(':'); minuteMarks.push({ cp, strike, at: Number(pair.slice(0, cut)), open: Number(pair.slice(cut + 1)) }); }
  }
  const priced = minuteBoard({ five: five.map(reading), own: own.map(reading), marks: minuteMarks });
  const out: RawDay = { at: now, signals, minutes, board: prepareBoard(priced.board), grain: priced.grain };
  for (const k of [...raw.keys()]) if (k.startsWith(`${day}|`)) raw.delete(k);
  raw.set(id, out);
  while (raw.size > RAW_DAYS) raw.delete(raw.keys().next().value!);
  return out;
}

/** Each expiry day's ATM IV, a reading every five minutes (`option_snapshots`); a settled day is kept, as `raw` keeps its board. */
const ivHeld = new Map<string, { at: number; xs: AtmIv[] }>();
const IV_HELD_MAX = 120;
/** The days before one that its IV levels may be cut from: enough calendar days to find `IV_DAYS` with readings. */
const ivBack = (day: string) => Array.from({ length: IV_DAYS + 4 }, (_, i) => new Date(Date.parse(`${day}T00:00:00Z`) - (i + 1) * 86_400_000).toISOString().slice(0, 10));

async function atmIvDays(days: readonly string[], now: number, freshMs = FRESH_MS): Promise<Map<string, AtmIv[]>> {
  const out = new Map<string, AtmIv[]>();
  const want: string[] = [];
  for (const d of new Set(days)) {
    const h = ivHeld.get(d), { to } = sessionOf(d);
    if (h && (h.at >= to + SETTLED_MS || now - h.at < freshMs)) out.set(d, h.xs); else want.push(d);
  }
  if (!want.length) return out;
  const spans = want.map((d) => ({ d, code: expiryCodeOf(d), ...sessionOf(d) }));
  // The call and the put nearest the money at each reading of each day's own contract; nothing else of the board is read.
  const got = await rows<{ expiry: string; at: string; cp: 'C' | 'P'; iv: number | null }>(
    `SELECT DISTINCT ON (expiry, at, cp) expiry, at, cp, mark_iv AS iv FROM option_snapshots
      WHERE expiry = ANY($1) AND at >= $2 AND at < $3 AND spot IS NOT NULL AND mark_iv > 0
      ORDER BY expiry, at, cp, abs(strike - spot)`,
    [spans.map((s) => s.code), Math.min(...spans.map((s) => s.from)), Math.max(...spans.map((s) => s.to))]);
  for (const s of spans) {
    const xs = atmIvOf(got.filter((g) => g.expiry === s.code && Number(g.at) >= s.from && Number(g.at) < s.to)
      .map((g) => ({ at: Number(g.at), cp: g.cp, iv: g.iv === null ? null : Number(g.iv) })));
    ivHeld.delete(s.d);
    ivHeld.set(s.d, { at: now, xs });
    out.set(s.d, xs);
  }
  while (ivHeld.size > IV_HELD_MAX) ivHeld.delete(ivHeld.keys().next().value!);
  return out;
}
/** Every day of a range read in one go, with the days before each that its levels are cut from: then `ivReaderOf` finds them kept. */
async function preloadIv(days: readonly string[], now: number): Promise<void> {
  await atmIvDays(days.flatMap((d) => [d, ...ivBack(d)]), now);
}
/** A day's IV reader (`ivReader`), its levels cut from the `IV_DAYS` latest expiry days before it that have readings. */
async function ivReaderOf(day: string, now: number, freshMs = FRESH_MS): Promise<(at: number) => VolLevel | null> {
  const back = ivBack(day);
  const m = await atmIvDays([day, ...back], now, freshMs);
  const prior = back.map((d) => m.get(d) ?? []).filter((xs) => xs.length).slice(0, IV_DAYS).flat();
  return ivReader(m.get(day) ?? [], prior);
}
/** A day's volatility reader for one backtest's settings: the candles' (`volReader`) or the board's IV (`ivReader`). */
async function volAtFor(by: VolBy | undefined, day: string, minutes: readonly MinuteBar[], baseline: number | null, now: number): Promise<(at: number) => VolLevel | null> {
  return by === 'iv' ? ivReaderOf(day, now) : volReader(minutes, baseline);
}

/**
 * How volatile it is NOW, for a live signal (owner, 17 Oct 2026: delta by volatility in the signal strategy form):
 * the very reading the backtest makes at a fill -- `volReader` on the perp's minutes against the five expiry days
 * before, or `ivReader` on the board's recorded ATM IV against the same hour of them -- so a strategy trades on the
 * level its backtest says it would have. Null where it cannot be said, and on any failure: the strategy then keeps
 * its own delta. Kept a minute; the board's IV read again a minute at most after it was last read.
 */
const levelHeld = new Map<string, VolLevel | null>();
const baselineHeld = new Map<string, number | null>();
const LIVE_IV_FRESH_MS = 60_000;
export async function volLevelNow(by: VolBy, at: number): Promise<VolLevel | null> {
  const key = `${by}|${Math.floor(at / 60_000)}`;
  if (levelHeld.has(key)) return levelHeld.get(key)!;
  let level: VolLevel | null = null;
  try {
    const day = sessionDayOf(at);
    if (by === 'iv') level = (await ivReaderOf(day, at, LIVE_IV_FRESH_MS))(at);
    else {
      let baseline = baselineHeld.get(day);
      if (baseline === undefined) {
        const before = new Date(Date.parse(`${day}T00:00:00Z`) - 8 * 86_400_000).toISOString().slice(0, 10);
        const prior = (await marketDays(before, day, at)).filter((d) => d.day < day && d.stats && !d.live).slice(-5).map((d) => d.stats!.atr);
        baseline = prior.length ? prior.reduce((a, x) => a + x, 0) / prior.length : null;
        baselineHeld.set(day, baseline);
        while (baselineHeld.size > 8) baselineHeld.delete(baselineHeld.keys().next().value!);
      }
      const bars = await rows<{ at: string; high: number; low: number; vwap: number }>(
        'SELECT at, high, low, vwap FROM trade_flow_1m WHERE at >= $1 AND at < $2 AND high IS NOT NULL AND low IS NOT NULL AND vwap IS NOT NULL ORDER BY at',
        [at - (VOL_CANDLES + 1) * 900_000, at]);
      level = volReader(bars.map((b) => ({ at: Number(b.at), high: Number(b.high), low: Number(b.low), close: Number(b.vwap) })), baseline)(at);
    }
  } catch { level = null; }
  levelHeld.set(key, level);
  while (levelHeld.size > 16) levelHeld.delete(levelHeld.keys().next().value!);
  return level;
}

/**
 * The level now by both sources, for the strategies screen (17 Oct 2026): its five-second poll is served what was
 * read, never made to wait on a reading -- the server reads it once a minute (index.ts), and a read older than half a
 * minute is read again behind the answer, waited on at most a quarter of a second.
 */
export const volNowHeld = freshInBackground(async () => {
  const now = Date.now();
  const [iv, atr] = await Promise.all([volLevelNow('iv', now), volLevelNow('atr', now)]);
  return { iv, atr };
}, 30_000);
/** What a strategy's own volatility is read by, where it sets its delta or its SL by it; else the backtest's own setting. */
export const ownVolBy = (st: Strategy | null | undefined, fallback: VolBy | undefined): VolBy | undefined =>
  (st ? volSourceOf(st.config) : null) ?? fallback;

/** One day under one set of rules. `takes` narrows the signals to those the rules are about at all (a strategy's methods and timeframes). */
async function dayOf(day: string, key: string, now: number, planFor: (span: { from: number; to: number }) => DayPlan, takes: (sig: BtSignal) => boolean, vol: { only: VolLevel | null; baseline: number | null; by?: VolBy }, marksSeen = 0): Promise<HeldDay> {
  const id = `${day}|${key}|marks:${marksSeen}`;
  const h = held.get(id);
  const { from, to } = sessionOf(day);
  if (h && (h.at >= to + SETTLED_MS || now - h.at < FRESH_MS)) { held.delete(id); held.set(id, h); return h; }
  const d = await rawDay(day, now, marksSeen);
  const signals = d.signals.filter(takes);
  const r = simulateDay({
    from, to, signals, plan: planFor({ from, to }),
    volAt: await volAtFor(vol.by, day, d.minutes, vol.baseline, now), volOnly: vol.only,
    bars: d.minutes.filter((b) => b.at >= from),
    board: d.board,
  });
  const tally = new Map<string, Tally>();
  const tallyOf = (sig: BtSignal) => {
    const tf = sig.mode === 'mtf' ? CHAIN_KEY : sig.tf, k = `${tf}|${sig.method}`;
    let x = tally.get(k);
    if (!x) { x = { tf, method: sig.method, signals: 0, skipped: noSkips(), fwd: 0 }; tally.set(k, x); }
    return x;
  };
  for (const sig of signals) tallyOf(sig).signals++;
  for (const x of r.refused) tallyOf(x.signal).skipped[x.why]++;
  for (const t of r.trades) if (t.fwdFrom !== undefined) tallyOf(t.signal).fwd++;
  const out: HeldDay = {
    at: now, cells: cellsOf(day, r.trades), tally: [...tally.values()], grain: d.grain,
    spans: r.trades.map((t) => ({ at: t.signal.filledAt, until: t.exitAt, margin: t.marginUsd, lots: t.lots, tf: t.signal.mode === 'mtf' ? CHAIN_KEY : t.signal.tf, method: t.signal.method })),
  };
  held.delete(id);
  held.set(id, out);
  while (held.size > HELD_MAX) held.delete(held.keys().next().value!);
  return out;
}

/**
 * The most margin open at once over a day's trades, and when: a sweep over their times. A trade ending at the moment
 * another starts has made room for it -- as "at most N open" counts (`until > at`).
 */
export function peakMargin(spans: readonly { at: number; until: number; margin: number; lots?: number }[]): { usd: number; at: number | null; open: number; /** The lots those trades were of, together: what the margin is so many times a lot's. */ lots: number } {
  const ev: [number, number, number, number][] = [];
  for (const x of spans) { ev.push([x.at, 1, x.margin, x.lots ?? 0]); ev.push([x.until, 0, -x.margin, -(x.lots ?? 0)]); }
  ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let usd = 0, open = 0, lots = 0, best = { usd: 0, at: null as number | null, open: 0, lots: 0 };
  for (const [at, kind, m, l] of ev) {
    usd += m; open += kind === 1 ? 1 : -1; lots += l;
    if (usd > best.usd + 1e-9) best = { usd, at, open, lots };
  }
  return best;
}

type BtRow = BtTot & { key: string; name: string; tf?: string; days?: number };
export type SignalBacktest = {
  from: string; to: string;
  /** The screen's own settings; with a strategy chosen, what its rules come to where they are one number, for the line that says them. */
  params: BacktestParams;
  /** The strategy backtested, with what of it could not be replayed and what its real orders made in the range. Null: the screen's own settings. */
  strategy: { id: string; name: string; accountId: number | null; caveats: string[]; real: Tot } | null;
  /**
   * The margin the trades shown would have held, by the desk's 200x estimate: the most open at once in the range
   * (and when, and how many trades that was), an average day's most, and an average trade's.
   */
  margin: { peakUsd: number; peakDay: string | null; peakAt: number | null; peakOpen: number; /** The lots open at that moment, together. */ peakLots: number; avgDailyPeakUsd: number; avgTradeUsd: number };
  /** Signals in the trade in the range, how many were traded, and why the rest were not. */
  signals: number; skipped: Record<BtSkip, number>;
  /** Of those traded, how many on a strike further out than the rule's first pick, that one being full (`strikePct`). */
  forwarded?: number;
  total: BtTot;
  days: (BtTot & { day: string; pattern: PatternKey | null; live: boolean; grain: BoardGrain })[];
  /**
   * What the options were priced on, in expiry days: the desk's own minute record, Delta's minute mark with the
   * desk's spread, or the five-minute record alone -- the last where a day's minutes are still to be fetched.
   */
  priced: Record<BoardGrain, number>;
  pairs: BtRow[]; byTf: BtRow[]; byMethod: BtRow[]; byPattern: BtRow[]; byFamily: BtRow[];
  /** By how volatile the market was when each signal filled: low, medium, high, in that order; those it could not be said of are left out. */
  byVol: BtRow[];
  /** Each method in each fifteen-minute slot of the day (`slotOf`), over the range: the session table's own figures. */
  bySession: BtSlotRow[];
  /** What there is to filter by. Each method carries what it made on the timeframes chosen, whichever methods are ticked. */
  choices: { timeframes: { key: string; name: string }[]; methods: { key: string; name: string; n: number; wins: number; net: number }[] };
};

const TF_ORDER = ['1m', '3m', '5m', '10m', '15m', '30m', '1h', '2h', '4h', CHAIN_KEY];
const tfPlace = (k: string) => { const i = TF_ORDER.indexOf(k); return i === -1 ? TF_ORDER.length : i; };
const tfKeyOf = (c: Pick<BtCell, 'mode' | 'tf'>) => (c.mode === 'mtf' ? CHAIN_KEY : c.tf);

let working: Promise<unknown> = Promise.resolve();

/** The whole range, one request at a time: a cold range reads every day's board, and two at once would read it twice. */
export type Ask = {
  from: string; to: string; now: number; params: BacktestParams; tfs: readonly string[] | null; methods: readonly string[] | null; strategy?: Strategy | null; spot?: number | null;
  /**
   * The strategy is a form's draft asked for its methods' records, not a saved one: it has placed no orders to
   * read, and its "at most open" is left out -- each method is tried on all its signals.
   */
  draft?: boolean;
};


/**
 * A backtest worked in the thread that asks for it, one at a time. The server asks through `backtest-run.ts`,
 * which gives it a thread of its own; this is that thread's work, and what a test or a script calls.
 */
export function signalBacktestHere(o: Ask): Promise<SignalBacktest> {
  const run = working.then(() => signalBacktestNow(o));
  working = run.catch(() => { });
  return run;
}









/** What a result is broken down by: the same for one backtest and for saved backtests run together (`breakdownOf`). */
type BtBreakdown = Pick<SignalBacktest, 'pairs' | 'byTf' | 'byMethod' | 'byPattern' | 'byFamily' | 'byVol'>;
/** The cells of a result, added up every way the screen breaks it down -- each row with the days it had. */
function breakdownOf(cells: readonly BtCell[], patternOf: ReadonlyMap<string, PatternKey | null>, nameOf: (id: string) => string): BtBreakdown {
  const group = (keyOf: (c: BtCell) => string | null, nameFor: (c: BtCell) => { name: string; tf?: string }): BtRow[] => {
    const by = new Map<string, BtRow & { seen: Set<string> }>();
    for (const c of cells) {
      const key = keyOf(c);
      if (key === null) continue;
      const row = by.get(key) ?? { key, ...nameFor(c), ...zeroBt(), seen: new Set<string>() };
      by.set(key, row);
      addBt(row, c.tot); row.seen.add(c.day);
    }
    return [...by.values()].map(({ seen, ...row }) => ({ ...row, days: seen.size }));
  };
  const byNet = (a: BtRow, b: BtRow) => b.net - a.net || b.n - a.n;
  return {
    pairs: group((c) => `${c.method}|${c.mode}|${c.tf}`, (c) => ({ name: nameOf(c.method), tf: c.mode === 'mtf' ? `${c.tf} + TF chain` : c.tf })).sort(byNet),
    byTf: group(tfKeyOf, (c) => ({ name: c.mode === 'mtf' ? 'With timeframe chain' : c.tf })).sort((a, b) => tfPlace(a.key) - tfPlace(b.key)),
    byMethod: group((c) => c.method, (c) => ({ name: nameOf(c.method) })).sort(byNet),
    byPattern: group((c) => patternOf.get(c.day) ?? null, (c) => { const p = PATTERNS.find((x) => x.key === patternOf.get(c.day))!; return { name: `#${p.id} ${p.name}` }; }).sort(byNet),
    byFamily: group((c) => { const p = patternOf.get(c.day); return p ? familyOf(p) : null; }, (c) => ({ name: FAMILIES.find((f) => f.key === familyOf(patternOf.get(c.day)!))!.name })).sort(byNet),
    byVol: group((c) => c.vol, (c) => ({ name: c.vol === 'low' ? 'Low' : c.vol === 'high' ? 'High' : 'Medium' })).sort((a, b) => VOL_LEVELS.indexOf(a.key as VolLevel) - VOL_LEVELS.indexOf(b.key as VolLevel)),
  };
}

/**
 * `shownOut`, where given, is filled with the trades shown -- their times and margin -- by expiry day: what a portfolio
 * lays on one clock; `cellsOut` with the cells shown: what its breakdowns are added up from.
 */
async function signalBacktestNow(o: Ask, shownOut?: Map<string, Span[]>, cellsOut?: BtCell[]): Promise<SignalBacktest> {
  await Promise.all([flowSchema(), optionSnapshotsSchema(), optionMarksSchema(), entrySchema(), methodsSchema()]);
  // With the eight expiry days before the range: each day's volatility is read against the five before it.
  const before = new Date(Date.parse(`${o.from}T00:00:00Z`) - 8 * 86_400_000).toISOString().slice(0, 10);
  const known = await marketDays(before, o.to, o.now);
  const days = known.filter((d) => d.day >= o.from);
  const baselineOf = (day: string): number | null => {
    const prior = known.filter((d) => d.day < day && d.stats && !d.live).slice(-5).map((d) => d.stats!.atr);
    return prior.length ? prior.reduce((a, x) => a + x, 0) / prior.length : null;
  };
  const volOnly: VolLevel | null = o.params.vol && o.params.vol !== 'off' ? o.params.vol : null;
  // A strategy that sets its delta by volatility is read by its own source, so the backtest trades as the desk does.
  const volBy: VolBy = ownVolBy(o.strategy, o.params.volBy) ?? 'atr';
  if (volBy === 'iv') await preloadIv(days.map((d) => d.day), o.now);
  const names = new Map((await rows<{ id: string; n: number | null; name: string }>('SELECT id, n, name FROM entry_methods')).map((m) => [m.id, m.n === null ? m.name : `#${m.n} ${m.name}`]));
  const nameOf = (id: string) => names.get(id) ?? id;
  const skipped = noSkips();
  let signals = 0, forwarded = 0;
  const every: BtCell[] = [];
  const st = o.strategy ?? null;
  // A strategy's own signals, each on the methods it had then (`ownSignal`).
  // A strategy is only ever asked about its own signals: its way of reading, its timeframes, its methods.
  const ownOnly = ownSignal(st);
  const caps = deskCapsOf(o.params);
  const strategyPlan = (s: Strategy, span: { from: number; to: number }, desk: DayPlan['desk']): DayPlan => withChase(o.draft ? { ...planOfStrategy(s, span, desk), maxOpen: null } : planOfStrategy(s, span, desk), o.params);
  const spansByDay = new Map<string, Span[]>();
  const fetched = await marksFetchedBy(days.map((d) => expiryCodeOf(d.day)));
  const marksSeen = (day: string) => fetched.get(expiryCodeOf(day))?.contracts ?? 0;
  const grainOf = new Map<string, BoardGrain>();
  /*
   * With a limit on what is open, which signals are traded at all decides who gets a place: the time frame and
   * method filters then choose the signals before the day is played, not the rows after it. Without one, every
   * signal is traded and the filters only choose what is shown -- one run serves every choice.
   */
  const chosen = (sig: BtSignal) => (!o.tfs || o.tfs.includes(sig.mode === 'mtf' ? CHAIN_KEY : sig.tf)) && (!o.methods || o.methods.includes(sig.method));
  const takes = (sig: BtSignal) => ownOnly(sig) && (caps === null || chosen(sig));
  const filterKey = caps === null ? '' : `|tf:${(o.tfs ?? []).join(',')}|m:${(o.methods ?? []).join(',')}`;
  const key = (st ? `${strategyKey(st)}${o.draft ? '|draft' : ''}|${o.params.deskMax ?? 0}|${o.params.cePct ?? 100}|${o.params.pePct ?? 100}|${strikeKey(o.params)}|vol:${volOnly}|vb:${volBy}${chaseKey(o.params)}` : paramsKey(o.params)) + filterKey;
  for (const d of days) {
    const h = await dayOf(d.day, key, o.now, (span) => (st ? strategyPlan(st, span, caps) : planOfParams(o.params, span)), takes, { only: volOnly, baseline: baselineOf(d.day), by: volBy }, marksSeen(d.day));
    grainOf.set(d.day, h.grain);
    // The counts follow the time frame and method filters as the rows do: "N signals, M traded" is of what is shown.
    for (const x of h.tally) {
      if ((o.tfs && !o.tfs.includes(x.tf)) || (o.methods && !o.methods.includes(x.method))) continue;
      signals += x.signals;
      forwarded += x.fwd ?? 0;
      for (const k of BT_SKIPS) skipped[k] += x.skipped[k];
    }
    every.push(...h.cells);
    spansByDay.set(d.day, h.spans);
  }
  // The method list's own figures: what each method makes when it is not competing for a place -- the run with no desk limit.
  const listCells: BtCell[] = [];
  if (caps !== null) {
    const free = { ...o.params, deskMax: 0 };
    for (const d of days) {
      const h = await dayOf(d.day, st ? `${strategyKey(st)}|vol:${volOnly}|vb:${volBy}${chaseKey(o.params)}` : paramsKey(free), o.now, (span) => (st ? strategyPlan(st, span, null) : planOfParams(free, span)), ownOnly, { only: volOnly, baseline: baselineOf(d.day), by: volBy }, marksSeen(d.day));
      listCells.push(...h.cells);
    }
  } else listCells.push(...every);
  const exits = st ? exitRules(st.config) : null;
  const params: BacktestParams = st && exits
    ? {
      rule: st.config.strikeRule === 'delta' ? 'delta' : 'premium', value: st.config.strikeRule === 'delta' ? (st.config.delta?.max ?? 0) : (st.config.premium?.usd ?? 0), lots: st.config.lots,
      targetPct: exits.target.mode === 'pct' ? exits.target.value : 0, stopPct: exits.stop.mode === 'pct' ? exits.stop.value : 0, window: 'desk',
      deskMax: o.params.deskMax ?? 0, cePct: o.params.cePct ?? 100, pePct: o.params.pePct ?? 100, vol: o.params.vol ?? 'off',
      ...(o.params.strikePct !== undefined ? { strikePct: o.params.strikePct } : {}), ...(o.params.strikeFull ? { strikeFull: o.params.strikeFull } : {}),
      ...(volBy === 'iv' ? { volBy } : {}), ...(o.params.chase ? { chase: o.params.chase } : {}),
    }
    : o.params;
  const real = st && o.draft ? zeroTot() : st
    ? (await marketReport({ from: o.from, to: o.to, now: o.now, spot: o.spot ?? null, account: st.accountId ?? null, tfs: null, methods: null, strategies: [st.name] })).total.real
    : null;
  const cells = every.filter((c) => (!o.tfs || o.tfs.includes(tfKeyOf(c))) && (!o.methods || o.methods.includes(c.method)));
  const patternOf = new Map(days.map((d) => [d.day, d.pattern]));
  // The margin of the trades shown: the same filters as the rows.
  let peak = { usd: 0, at: null as number | null, open: 0, lots: 0, day: null as string | null };
  let daily = 0, dailyN = 0, tradeMargin = 0, tradeN = 0;
  for (const [day, all] of spansByDay) {
    const shown = all.filter((x) => (!o.tfs || o.tfs.includes(x.tf)) && (!o.methods || o.methods.includes(x.method)));
    shownOut?.set(day, shown);
    if (!shown.length) continue;
    const p = peakMargin(shown);
    if (p.usd > peak.usd) peak = { ...p, day };
    daily += p.usd; dailyN++;
    for (const x of shown) { tradeMargin += x.margin; tradeN++; }
  }
  cellsOut?.push(...cells);
  const distinct = (xs: { key: string; name: string }[]) => [...new Map(xs.map((x) => [x.key, x])).values()];
  return {
    from: o.from, to: o.to, params, signals, skipped, forwarded,
    margin: { peakUsd: peak.usd, peakDay: peak.day, peakAt: peak.at, peakOpen: peak.open, peakLots: peak.lots, avgDailyPeakUsd: dailyN ? daily / dailyN : 0, avgTradeUsd: tradeN ? tradeMargin / tradeN : 0 },
    strategy: st ? { id: st.id, name: st.name, accountId: st.accountId ?? null, caveats: strategyCaveats(st), real: real! } : null,
    total: cells.reduce((t, c) => addBt(t, c.tot), zeroBt()),
    days: days.map((d) => ({ ...cells.filter((c) => c.day === d.day).reduce((t, c) => addBt(t, c.tot), zeroBt()), day: d.day, pattern: d.pattern, live: d.live, grain: grainOf.get(d.day) ?? '5m' })),
    priced: { 'own-1m': 0, 'mark-1m': 0, '5m': 0, ...Object.fromEntries(BOARD_GRAINS.map((g) => [g, days.filter((d) => grainOf.get(d.day) === g).length])) } as Record<BoardGrain, number>,
    ...breakdownOf(cells, patternOf, nameOf),
    bySession: slotList(slotRows(cells, nameOf)),
    choices: {
      timeframes: distinct(listCells.map((c) => ({ key: tfKeyOf(c), name: c.mode === 'mtf' ? 'With timeframe chain' : c.tf }))).sort((a, b) => tfPlace(a.key) - tfPlace(b.key)),
      methods: distinct(listCells.map((c) => ({ key: c.method, name: nameOf(c.method) })))
        .map((m) => {
          const t = listCells.filter((c) => c.method === m.key && (!o.tfs || o.tfs.includes(tfKeyOf(c)))).reduce((a, c) => addBt(a, c.tot), zeroBt());
          return { ...m, n: t.n, wins: t.wins, net: t.net };
        })
        .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true })),
    },
  };
}



























