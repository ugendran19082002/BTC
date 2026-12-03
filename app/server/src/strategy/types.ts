/**
 * A saved strategy: everything the desk needs to place a day's trade without
 * being asked twice.
 *
 * All data, no behaviour, the same way `trading/types.ts` is. The scheduler
 * decides *when* one of these runs and `strategy/run.ts` turns it into orders;
 * neither of them keeps state that is not in here or in the database.
 */

import { METHODS } from '../entry/methods.js';

/** Which way the premium rule reads. The two are opposites and both are real. */
export type PremiumMode =
  /**
   * At least this much. Takes the FURTHEST strike still paying it -- richer
   * premium, nearer strike. This is what `precheck.ts` calls minPremiumUsd and
   * what the 733-day record in chain.db was measured on.
   */
  | 'atLeast'
  /**
   * At most this much. Takes the RICHEST strike at or below it -- cheaper
   * premium, further strike. AlgoTest's `Premium <= 15`, and the rule the
   * README describes.
   */
  | 'atMost';

/**
 * How the strike is chosen at all.
 *
 * Two different questions, and the desk should not pretend they are one:
 * `premium` asks *what does it pay* and takes whichever strike answers; `strict`
 * asks *where does it sit* and takes that one whatever it pays.
 */
export type StrikeRule =
  /** By premium, at least or at most. The rule the 733-day record was measured on. */
  | 'premium'
  /** By position on the board: ATM, OTM 1..n, ITM 1..n. */
  | 'strict'
  /**
   * At the open-interest wall: the heaviest put strike for a PE, the heaviest
   * call strike for a CE, out of the money only.
   *
   * **Untested, and differently untested from the other two.** The premium rule
   * carries a 733-day record. `strict` carries none but is only a way of naming
   * a strike a person already chose. This one is a *claim* -- that the strike
   * carrying the most open interest is a better one to sell -- and open
   * interest is the thing `feature_screen.py` tested as a trading rule and
   * rejected: it did not hold up across 2024, 2025 and 2026 together.
   *
   * It is here because it was asked for and because the desk shows the walls
   * anyway, so selling at one is a thing a person will want to try. The
   * strategy form says what it rests on.
   */
  | 'oiWall'
  /**
   * By delta (8 Oct 2026): the strike nearest the money whose delta is at or
   * under a number -- "0.10" is the ten-delta strike. Delta moves with the time
   * left and with how the day is priced, so one number names a strike of the
   * same risk at 9 PM and at 3 PM, where a premium or a strike count needs a
   * different number for each.
   */
  | 'delta'
  /**
   * By distance (8 Oct 2026): the strike nearest the money that sits at least
   * this far from BTC, as a percentage of it -- one figure all day, or one that
   * shrinks as the contract runs out (`DistanceRule.scale`).
   *
   * **What the two rest on.** Replayed over the week of real orders to 8 Oct
   * 2026 and over three months of entries at the block starts, both lost less
   * than the premium rule and neither made more: a rule for a smaller loss,
   * not for a larger profit. The form says so.
   */
  | 'distance'
  /**
   * By sigma (2 Dec 2026, owner: "σ -- a new tab beside By distance"): the strike nearest the money that sits at least
   * `k` expected moves from BTC -- the expected move being spot x the at-the-money IV x the square root of the time left
   * to the settlement (`emBuffer` on the board). One number that follows both the day's volatility and the hours left:
   * a 2σ strike is far out at 7 AM on a quiet day and nearer at 3 PM, and further out again when IV jumps.
   *
   * **What it rests on.** Replayed 13 Oct - 2 Dec 2026 with every live setting, 2 lots: σ 2.0 lost 6x less than the live
   * delta 0.13 (worst day -720 against -7,577, jumps past 600% 38 against 175) and made 44% of its profit; with more lots
   * the profit comes back at about twice the margin. A rule for a smaller loss, not for more profit per rupee of margin.
   */
  | 'sigma';

/** How far from the money a strict rule may reach, either way. */
export const MAX_STRIKE_STEP = 20;

/** A delta rule: sell the strike nearest the money whose delta, as a size, is at or under `max`. */
/**
 * A delta rule: the strike nearest the money with a delta at most `max`. With `minOtm` (18 Oct 2026: "Keep it at least
 * this far out of the money -- by delta too"), as a premium rule's: a pick at OTM `minOtm` or further out stands, one
 * nearer the money -- or none -- sells the else strike, `elseOtm` (absent: `minOtm`). Absent: no condition.
 */
export type DeltaRule = {
  max: number; minOtm?: number | null; elseOtm?: number | null;
  /**
   * At most this premium, in dollars (owner, 30 Nov 2026: "delta 0.14 and below, premium 45 and below -- not below 45,
   * take the strike that is"). The strike the delta picks -- or the else strike -- that pays more than this is passed
   * over for the first one further out that pays this or less. Absent or null: off, the rule exactly as before.
   */
  premiumMax?: number | null;
};
/** The highest premium cap a delta rule takes: far over anything a daily option pays. */
export const MAX_DELTA_PREMIUM_CAP = 10_000;
/** A delta under one in a hundred is a strike that pays nothing; over a half is in the money. */
export const MIN_DELTA = 0.01;
export const MAX_DELTA = 0.5;
/** What the form starts a delta rule at: the figure that was measured. */
export const DEFAULT_DELTA: DeltaRule = { max: 0.1 };

/**
 * A distance rule: sell the strike nearest the money at least this far from BTC.
 *
 *   fixed   `pct` percent of BTC, whatever the hour
 *   time    `pct` x the square root of the hours left to the settlement: 0.45
 *           is 2.0% with 20 hours left, 1.3% with 8 and 0.6% with 2 -- what BTC
 *           can travel shrinks with the time it has, by that root
 */
export type DistanceScale = 'fixed' | 'time';
/**
 * A sigma rule: sell the strike nearest the money at least `k` expected moves from BTC (`StrikeRule` 'sigma').
 *
 * `elseDelta` (3 Dec 2026, owner: "σ -- where a side has none, take 0.10: a checkbox and a delta field with a default"):
 * where σ finds no strike, or its strike pays under the strategy's minimum premium, the same side's strike nearest the
 * money at or under this delta that pays it is sold instead. Absent or null: off -- nothing sold, as before. Replayed
 * 13 Oct - 3 Dec at σ 2.0: 0.10 made about ₹15k more and was the better day on 34 of 52, but its bad days were far worse
 * (2 Dec +682 -> -1,354; 4 Nov -105 -> -905) and the period's loss about 3x.
 */
export type SigmaRule = { k: number; elseDelta?: number | null };
/** Under half an expected move is near the money; over four is further than a daily strike pays anything. */
export const MIN_SIGMA = 0.5;
export const MAX_SIGMA = 4;
/** What the form starts a sigma rule at: the figure that was measured (2 Dec 2026). */
export const DEFAULT_SIGMA: SigmaRule = { k: 2 };
/** What the else delta starts at when its box is ticked, and the most it may be. */
export const DEFAULT_SIGMA_ELSE_DELTA = 0.1;
export const MAX_SIGMA_ELSE_DELTA = 0.5;
/** What is wrong with a sigma rule, in words; null when right. Shared with the form, word for word. */
export function sigmaProblem(d: unknown): string | null {
  const r = d as Partial<SigmaRule> | null | undefined;
  const k = r?.k;
  if (!(typeof k === 'number' && Number.isFinite(k) && k >= MIN_SIGMA && k <= MAX_SIGMA)) return `σ must be between ${MIN_SIGMA} and ${MAX_SIGMA} expected moves.`;
  const e = r?.elseDelta;
  if (e !== null && e !== undefined && !(typeof e === 'number' && Number.isFinite(e) && e > 0 && e <= MAX_SIGMA_ELSE_DELTA)) {
    return `The σ rule's else delta must be over 0 and at most ${MAX_SIGMA_ELSE_DELTA}.`;
  }
  return null;
}
export type DistanceRule = { pct: number; scale: DistanceScale };
/** Twenty percent from BTC is further than any daily strike is listed. */
export const MAX_DISTANCE_PCT = 20;
export const DEFAULT_DISTANCE: DistanceRule = { pct: 0.45, scale: 'time' };

/**
 * How far from BTC a distance rule asks for right now, in percent. Null when
 * it scales with the time left and the time left is not known: no distance is
 * better than a wrong one.
 */
export function distanceNeeded(d: DistanceRule, hoursToExpiry: number | null | undefined): number | null {
  if (d.scale !== 'time') return d.pct;
  if (hoursToExpiry === null || hoursToExpiry === undefined || !Number.isFinite(hoursToExpiry) || hoursToExpiry < 0) return null;
  return d.pct * Math.sqrt(hoursToExpiry);
}

/** What is wrong with a delta rule, in words. Shared with the form, word for word. */
export function deltaProblem(d: unknown): string | null {
  const max = (d as Partial<DeltaRule> | null | undefined)?.max;
  if (!(typeof max === 'number' && max >= MIN_DELTA && max <= MAX_DELTA)) return `Delta must be between ${MIN_DELTA.toFixed(2)} and ${MAX_DELTA.toFixed(2)}.`;
  // Its distance condition, held to a premium rule's own limits, in a delta rule's words.
  const far = minOtmProblems((d ?? {}) as { minOtm?: unknown; elseOtm?: unknown });
  if (far.length) return far.join(' ').replace('a premium rule', 'a delta rule');
  const cap = (d as Partial<DeltaRule>).premiumMax;
  if (cap !== null && cap !== undefined && !(typeof cap === 'number' && cap > 0 && cap <= MAX_DELTA_PREMIUM_CAP)) {
    return `The premium cap must be above $0 and at most $${MAX_DELTA_PREMIUM_CAP.toLocaleString('en-US')}, or switched off.`;
  }
  return null;
}

/** What is wrong with a distance rule, in words. Shared with the form, word for word. */
export function distanceProblem(d: unknown): string | null {
  const r = d as Partial<DistanceRule> | null | undefined;
  if (!r || typeof r.pct !== 'number' || !(r.pct > 0) || r.pct > MAX_DISTANCE_PCT) {
    return `The distance from BTC must be above 0% and at most ${MAX_DISTANCE_PCT}%.`;
  }
  return r.scale === 'fixed' || r.scale === 'time' ? null : 'The distance must be a fixed percentage, or one that shrinks with the time left.';
}

/** 0 -> "ATM", 2 -> "OTM 2", -1 -> "ITM 1". */
export function strikeLabel(step: number): string {
  if (!Number.isFinite(step) || step === 0) return 'ATM';
  return step > 0 ? `OTM ${step}` : `ITM ${-step}`;
}

export type LegConfig = 'CE' | 'PE' | 'both';

/**
 * A premium rule, whole: the number, which way it reads, its fallback, and the
 * nearest strike it may sell.
 *
 * `minOtm` (4 Oct 2026) is a condition on distance, counted the way a by-strike
 * rule counts: 6 is OTM 6. The premium picks as it always did; a pick at OTM 6
 * or further out stands (OTM 7 is sold as OTM 7). A pick nearer the money than
 * that -- or no pick at all -- is the "else": the strike named by `elseOtm` is
 * sold instead. The two are separate numbers, and may be equal or different:
 * "at least OTM 6, else OTM 8" steps further out when the board is rich, and
 * "else OTM 6" sells the condition's own strike. `elseOtm` absent reads as
 * `minOtm`, which is what the rule did before the else had a strike of its own.
 *
 * A premium number says what a strike pays, not how far it sits, and on a day
 * the board is rich "at most $50" can land two strikes from the money. `minOtm`
 * absent or null is no condition, which is every strategy saved before it
 * existed -- and then `elseOtm` is not read.
 */
export type PremiumRule = {
  mode: PremiumMode; usd: number; fallbackUsd?: number | null;
  minOtm?: number | null; elseOtm?: number | null;
};

/** The strike a premium rule's else sells: its own, or the condition's when none was named. Null when there is no condition. */
export const elseOtmOf = (p: Pick<PremiumRule, 'minOtm' | 'elseOtm'>): number | null =>
  (p.minOtm === null || p.minOtm === undefined ? null : (p.elseOtm ?? p.minOtm));

/**
 * How the entry is priced. The same three the order ticket offers, because a
 * strategy that prices its entry differently from the ticket is a strategy
 * nobody can check by hand.
 */
export type EntryPrice =
  /** Cross now, at the market. Certain fill, pays the spread. */
  | 'now'
  /** Rest at the offer and earn the spread if somebody takes it. */
  | 'offer'
  /** A price you name. */
  | 'set';

export type StrategyConfig = {
  /** IST, 24h, "HH:MM". The daily contract opens at 05:30. */
  entryTime: string;
  /**
   * IST, "HH:MM". Anything still open is closed at this time.
   *
   * 17:29 rather than 17:30: settlement is at 17:30, and an order sent at the
   * settlement is an order sent into an expired contract.
   *
   * May be earlier on the clock than `entryTime`, which means the next morning:
   * enter 11:30 PM, exit 5:30 AM. The window is always read forwards from the
   * entry, and it has to end before the settlement that ends the contract.
   */
  exitTime: string;
  /**
   * How the strike is chosen: by what it pays (`premium`), or by where it sits
   * on the board (`strict`). A strategy saved before this existed reads as
   * `premium`, which is what it was doing.
   */
  strikeRule: StrikeRule;
  /**
   * Which strike, counted from the money, when `strikeRule` is `strict`.
   *
   *    0   at the money
   *   +n   the nth strike out of the money -- OTM 1, OTM 2, ...
   *   -n   the nth strike in the money     -- ITM 1, ITM 2, ...
   *
   * Counted over the strikes Delta has actually **listed** on that side,
   * nearest the money first. Not over the strike grid: Delta lists $200 apart
   * near the money and $400 further out, so counting in grid steps would name
   * strikes that do not exist.
   *
   * Selling in the money is allowed here because it was asked for, and it is a
   * different trade -- it starts with intrinsic value against it, and the
   * safety gate will refuse it on almost any day it is switched on.
   */
  strikeStep: number;
  /**
   * How much premium a leg must pay, and which way to read it. Read when
   * `strikeRule` is `premium`.
   *
   * `fallbackUsd` is a second number on the same rule, tried only when the
   * first finds no strike at all: "at most $20, and if nothing is at or under
   * $20, the richest strike at or under $50". So it sits above `usd` for
   * `atMost` and below it for `atLeast` -- the direction that finds more
   * strikes. Null or absent is no fallback, which is every strategy saved
   * before it existed.
   */
  premium: PremiumRule;
  /** The delta a strike must be at or under. Read when `strikeRule` is `delta`; absent on every strategy saved before it. */
  delta?: DeltaRule | null;
  /** How far from BTC a strike must sit. Read when `strikeRule` is `distance`; absent on every strategy saved before it. */
  distance?: DistanceRule | null;
  /** How many expected moves from BTC a strike must sit. Read when `strikeRule` is `sigma`; absent on every strategy saved before it. */
  sigma?: SigmaRule | null;
  /**
   * The strike rule over the window (4 Oct 2026), for a signal strategy: from
   * each block's time the strike is picked by that block's rule, until the next
   * block. Before the first block the rule above is in force, the same way
   * `targetSteps` reads. Absent or empty is one rule for the whole window,
   * which is every strategy saved before it existed.
   *
   * A signal strategy takes signals for up to a day, and what a strike pays at
   * 6 PM, with the whole contract ahead of it, is not what it pays an hour
   * before the settlement: one premium number cannot be right at both ends.
   */
  strikeBlocks?: StrikeBlock[];
  /**
   * The lowest premium this strategy may sell, in dollars -- its own floor in
   * place of the desk's ($5, `minPremiumUsd` in the precheck).
   *
   * Absent or null is the desk's floor, which is every strategy saved before
   * this existed (30 Sep 2026). It exists for the late entry: 29 minutes before
   * settlement most strikes pay under $5, and a strategy built to sell them has
   * to say so rather than be refused every day. At least one tick, $0.10.
   */
  minPremiumUsd?: number | null;
  /**
   * How the entry is priced.
   *
   * `offer` is the default and it is not a preference: resting at the offer
   * earns the spread instead of paying it, which on this board is worth several
   * per cent of the credit. The record was measured on the bid, so crossing is
   * the conservative case and resting is upside.
   */
  entryPrice: EntryPrice;
  /** The price to work, when `entryPrice` is `set`. Ignored otherwise. */
  entryLimit: number | null;
  /**
   * Seconds to wait at the offer before crossing to the bid.
   *
   * **Zero means rest until it fills**, which is a real choice and not a
   * mistake -- but it is the choice that once left an order showing "short 0"
   * all day. Five seconds is the default: long enough for a maker who will meet
   * you to do so, short enough that the day is not spent waiting.
   *
   * Only applies to `offer`. `now` has already crossed and `set` is a price the
   * person chose to wait at.
   */
  crossAfterSec: number;
  /**
   * Sell into the bid only while the spread is at most this, as a fraction of
   * the mid (0.15 = 15%, the same line the order gate uses).
   *
   * While the spread is wider, the entry waits at the mid instead of walking
   * to the bid, and if it is still unfilled when the entry window closes the
   * rest is cancelled. Only applies to `offer` with a cross-after above zero.
   * Older saved strategies without it read the default.
   */
  maxCrossSpreadPct: number;
  /**
   * Buy back once the mark has fallen this far, as a fraction of the credit.
   * 0.95 is the 95% decay target. Zero means hold to settlement.
   * Read when `targetMode` is `pct`, which is every strategy saved before it existed.
   */
  takeProfitPct: number;
  /**
   * Buy back if the mark rises this far above entry, as a fraction of it. Zero
   * means no stop. Above 1 is allowed and normal for a short option: a premium
   * of 5 that triples is a 200% stop. Read when `stopMode` is `pct`.
   */
  stopLossPct: number;
  /** How the target is read: a share of the credit, or points under the entry. Absent is `pct`. */
  targetMode?: ExitMode;
  /** The target as points under the entry price: sold at 15, 10 points buys back at 5. Absent is 0. */
  takeProfitPoints?: number;
  /** The target as the price itself, when `targetMode` is `price`. Absent is 0. */
  takeProfitAt?: number;
  /**
   * The target over the day: from each step's time it becomes that step's
   * value, in `targetMode`'s units, until the next step. Before the first step
   * the plain value above is in force. Absent or empty is one value all day.
   */
  targetSteps?: ExitStep[];
  /** How the stop is read: a share of the entry, or points over it. Absent is `pct`. */
  stopMode?: ExitMode;
  /** The stop as points over the entry price: sold at 15, 10 points buys back at 25. Absent is 0. */
  stopLossPoints?: number;
  /** The stop as the price itself, when `stopMode` is `price`: 70 is 70, whatever the entry. Absent is 0. */
  stopLossAt?: number;
  /** The stop over the day, the same way `targetSteps` moves the target. */
  stopSteps?: ExitStep[];
  /**
   * What the stop and the target are watched on.
   *
   * `ltp` fires the moment the mark touches the level, which is what a resting
   * stop at the exchange does and what most desks mean by a stop. `close`
   * waits for the bar to finish: a wick through the level is not a break, and
   * a thin option's mark can print a level nothing traded at.
   *
   * The difference is real money in both directions -- `ltp` exits on noise
   * that a close would have ridden out, `close` gives back the distance
   * between the wick and the close when the move is real -- so it is a choice
   * the operator makes per strategy rather than one the desk makes for them.
   * Absent is `ltp`, which is what the desk did before this existed.
   */
  monitorOn?: MonitorOn;
  /** Contracts per leg. */
  lots: number;
  legs: LegConfig;
  /**
   * How late an entry may still be taken, in minutes after its time.
   *
   * A desk that was down at 05:30 and comes up at 05:34 should still trade; one
   * that comes up at 09:00 should not, because the record was measured entering
   * at 05:30 and a five-hour-late entry is a different trade wearing its name.
   * How long "still fine" lasts is the strategy's own business: an hour into a
   * twelve-hour contract is nothing, ten minutes into a signal is everything.
   * Absent on strategies written before this existed, which read as 60.
   */
  graceMin: number;
  /** Days it may run. 0 = Sunday … 6 = Saturday. Empty means never. */
  weekdays: number[];
  /**
   * What starts an entry (2 Oct 2026): the clock -- `entryTime`, once a day --
   * or a signal from the desk's entry methods. Absent: the clock, which is what
   * every strategy saved before this did.
   *
   * A signal strategy sells one leg per signal: a BUY is a short put, a SELL a
   * short call (`legOfSignal`), so `legs` is not read. Its `entryTime` to
   * `exitTime` is the window it takes signals in, and anything it holds is
   * closed at `exitTime`, as for the clock.
   */
  trigger?: 'time' | 'signal';
  /** Which signals a signal strategy takes. Read only when `trigger` is 'signal'. */
  signal?: SignalRule;
  /**
   * A signal strategy places real orders only with this on. Off -- the default --
   * it writes down what it would have placed, gates and all, and sends nothing:
   * the entry setups are measured before they are trusted (decision 0013).
   */
  liveOrders?: boolean;
  /**
   * Stretches of a signal strategy's window in which it takes no new entry (owner, 9 Oct 2026: "no entry
   * window ... from time to time"). A signal inside one is written down as skipped, with the window; what is
   * already open keeps its exits. The times are kept while it is switched off, so switching it back on finds
   * them. Absent or null -- every strategy saved before it -- is no window.
   */
  noEntry?: NoEntry | null;
};

/** One no-entry window: from `from` (taken) up to `to` (not taken), IST "HH:MM"; it may run past midnight. */
export type NoEntryWindow = { from: string; to: string };
export type NoEntry = { on: boolean; windows: NoEntryWindow[] };
export const MAX_NO_ENTRY_WINDOWS = 6;

/** "5:00 PM – 6:00 PM", for anything a person reads. */
export const noEntryWords = (w: NoEntryWindow): string => `${time12(w.from)} – ${time12(w.to)}`;

/** The no-entry window `istMinute` falls in, when the switch is on; null when entries are open. */
export function noEntryWindowAt(c: Pick<StrategyConfig, 'noEntry'>, istMinute: number): NoEntryWindow | null {
  if (!c.noEntry?.on || !Array.isArray(c.noEntry.windows)) return null;
  return c.noEntry.windows.find((w) => isHhmm(w.from) && isHhmm(w.to)
    && minutesForward(minutesOf(w.from), istMinute) < minutesForward(minutesOf(w.from), minutesOf(w.to))) ?? null;
}

/**
 * What is wrong with the no-entry windows, in words: an empty list when nothing is. Shared with the form, word
 * for word. Only a signal strategy has them -- a clock strategy enters once, at its own time, which is moved
 * rather than blocked.
 *
 * Held to the strategy's own entry and exit times (owner, 9 Oct 2026: "validation based on entry exit time"):
 * each window lies wholly inside them -- from at or after the entry, until at or before the exit -- so what is
 * saved is what applies, never half a window; none covers the whole of them, which would take no signal at all;
 * and no two overlap, which says one thing twice. Measured forward from the entry, so a strategy and a window
 * that run past midnight are the same arithmetic.
 */
export function noEntryProblems(n: unknown, entryTime: string | undefined, exitTime: string | undefined, signal: boolean): string[] {
  if (n === undefined || n === null) return [];
  const x = n as Partial<NoEntry>;
  if (typeof n !== 'object' || typeof x.on !== 'boolean' || !Array.isArray(x.windows)) return ['The no-entry window must be on or off, with its times.'];
  if (!x.on) return [];
  if (!signal) return ['A no-entry window is for a signal strategy: a clock strategy enters once, at its entry time.'];
  if (x.windows.length === 0) return ['Add a no-entry window, or switch it off.'];
  if (x.windows.length > MAX_NO_ENTRY_WINDOWS) return [`At most ${MAX_NO_ENTRY_WINDOWS} no-entry windows.`];
  const bad: string[] = [];
  const several = x.windows.length > 1;
  const timesOk = isHhmm(entryTime) && isHhmm(exitTime) && entryTime !== exitTime;
  const entry = timesOk ? minutesOf(entryTime!) : 0;
  const span = timesOk ? minutesForward(entry, minutesOf(exitTime!)) : 0;
  const placed: { i: number; at: number; end: number }[] = [];
  x.windows.forEach((w, i) => {
    const which = several ? `No-entry window ${i + 1}` : 'The no-entry window';
    if (!w || !isHhmm(w.from) || !isHhmm(w.to)) { bad.push(`${which} needs a from and an until time, like 5:00 PM.`); return; }
    if (w.from === w.to) { bad.push(`${which} is empty: from and until are both ${time12(w.from)}.`); return; }
    // The strategy's own times are said wrong under their own fields; nothing to measure against until they are right.
    if (!timesOk) return;
    // Forward from the strategy's entry: where the window starts and ends.
    const at = minutesForward(entry, minutesOf(w.from));
    const end = at + minutesForward(minutesOf(w.from), minutesOf(w.to));
    if (at >= span || end > span) {
      bad.push(`${which} (${noEntryWords(w)}) must lie inside this strategy's ${time12(entryTime!)} – ${time12(exitTime!)}: `
        + `from ${time12(entryTime!)} or later, until ${time12(exitTime!)} or earlier.`);
      return;
    }
    if (at === 0 && end === span) {
      bad.push(`${which} (${noEntryWords(w)}) covers all of ${time12(entryTime!)} – ${time12(exitTime!)}: no signal could be taken. Switch the strategy off instead.`);
      return;
    }
    placed.push({ i, at, end });
  });
  // Two windows over the same minutes: said once per pair, in the order they sit in the day.
  placed.sort((a, b) => a.at - b.at);
  for (let k = 1; k < placed.length; k++) {
    const a = placed[k - 1]!, b = placed[k]!;
    if (b.at < a.end) bad.push(`No-entry windows ${Math.min(a.i, b.i) + 1} and ${Math.max(a.i, b.i) + 1} overlap: make them one window.`);
  }
  return bad;
}

/** A signal strategy's rule: which way of reading, which methods, which target, how many at once. */
export type SignalRule = {
  /**
   * The perp's own SL and TGT left out (owner, 18 Oct 2026: "skip perp SL, skip perp TGT -- in the signal strategy
   * form"): the trade is not closed when the BTC perp reaches the signal's SL (`skipPerpSl`) or TGT (`skipPerpTgt`);
   * the option's own stop and target, resting at Delta, and the exit time close it. The SL left out needs an option
   * stop -- a sold option is never left with nothing under it; a strategy that buys keeps both. Absent: both used.
   */
  skipPerpSl?: boolean; skipPerpTgt?: boolean;
  /**
   * Which sides this strategy sells (owner, 2 Dec 2026: "in a strategy, enable / disable the PE side and the CE side --
   * PE on, only PE taken; every strategy's form; default both on"): a signal whose leg is switched off is written down
   * as skipped, not taken (`sideOn`). Absent, or a side absent: on -- every strategy saved before trades both, as ever.
   */
  sides?: { ce?: boolean; pe?: boolean };
  /** With the timeframe chain (entry on 5m), or without it on `tf`. */
  mode: 'mtf' | 'single';
  /** The timeframe of a read without the chain, as first saved; `tfs` is read when present. With the chain, the entry is always 5m. */
  tf: SignalTf;
  /** Without the chain, every timeframe it takes signals on (2 Oct 2026: more than one). Absent: `[tf]`. */
  tfs?: SignalTf[];
  /** The method ids (entry/methods.ts) whose TRADE signals it takes. At least one. */
  methods: string[];
  /** Which of the signal's targets the trade exits at: TGT1, or TGT2 / TGT3 where the signal has them (else TGT1). */
  target: 'tp1' | 'tp2' | 'tp3';
  /** At most this many of its trades open at once; a signal past it is written down and not taken. */
  maxOpen: number;
  /**
   * When the option is sold (2 Oct 2026):
   *
   *   zone    when the perp trades into the signal's entry zone -- the moment
   *           the signal history says "in the trade". Signals that never fill
   *           are never traded, so the strategy takes exactly the trades the
   *           record counts. The default, and absent reads as it.
   *   signal  the moment the signal is written, before the perp reaches the
   *           zone -- sooner, but it also trades the ones that never fill.
   */
  enterOn?: SignalEntry;
  /**
   * Without the chain, per timeframe: the least distance, in BTC points, from
   * the perp entry to the signal's SL for the signal to be taken (4 Oct 2026).
   * `{ '5m': 150 }`: a 5m signal whose stop sits 149 points from the entry is
   * not taken, and written down as skipped with both numbers.
   *
   * A stop a few points from the entry is one the perp's own noise reaches, and
   * the option bought back there has paid the spread twice for nothing; how
   * tight is too tight differs by timeframe, so each has its own number. A
   * timeframe absent, or at 0, has no such filter -- every strategy saved
   * before it.
   *
   * With the chain (6 Oct 2026) the filter is the one number under `chain` -- its entry is always 5m, and it
   * is a number of its own: a rule copied from one without the chain keeps that one's per-timeframe numbers,
   * and they are not read with the chain, so switching a rule to the chain never switches a filter on with it.
   */
  minSlPts?: PtsBy;
  /**
   * The same filter on the other side (4 Oct 2026): per timeframe, the least
   * distance in BTC points from the perp entry to the target the trade exits
   * at -- the rule's `target`, TGT1 where the signal has no TGT2 / TGT3. A
   * target a few points away pays less than the option's spread costs to
   * cross twice. Absent or 0 for a timeframe: no filter. With the chain: the number under `chain`.
   */
  minTgtPts?: PtsBy;
  /**
   * The other end of each (owner, 5 Oct 2026): per timeframe, the most distance in BTC points from the perp
   * entry to the signal's SL, and to its target, for the signal to be taken. A stop a long way off is a loss
   * larger than the option's premium is paid for; a target a long way off is one the day rarely reaches. A
   * signal further than the number is skipped and the history says so. Absent or 0 for a timeframe: no
   * maximum -- every strategy saved before it. With the chain: the number under `chain`. Where one has both,
   * the maximum is not under the minimum.
   */
  maxSlPts?: PtsBy;
  maxTgtPts?: PtsBy;
  /**
   * The least setup score a signal needs to be taken (owner, 10 Nov 2026: "score enable 0 to 100, each timeframe, like
   * the perp SL min"): per timeframe without the chain, the one number under `chain` with it -- as `minSlPts`. The
   * score is the signal engine's setup quality, 0-100 (entry/engine.ts `scoreOf`; never above 85 today, its footprint
   * and probability parts are not filled), not a probability. A signal scoring under the number is skipped and written
   * down with both numbers. Absent or 0 for a timeframe: off -- every strategy saved before it. A re-entry after an
   * option exit is not held to it, as it is not to the distance filters: it has no signal of its own.
   */
  minScore?: PtsBy;
  /**
   * What is done with the option (owner, 5 Oct 2026): `sell` -- a BUY signal sells the put, a SELL the call,
   * what every signal strategy did before this -- or `buy` -- a BUY signal buys the call, a SELL the put.
   * Absent reads as `sell`.
   *
   * With live orders on, a `buy` strategy buys the option at the offer (engine.ts: bought to open, sold to
   * close, the buyer's gate `precheckBuy`), exits on the signal's perp levels and on its own option target and
   * stop, judged by the desk on the bid; off, each signal is written down as the order it would be.
   */
  action?: SignalAction;
  /**
   * The methods picked again every day by their own record (owner, 16 Oct 2026: "daily, a time chosen, the
   * methods picked by a win %, auto update on and off in the signal strategy form"). Absent or off: the list is
   * the owner's own, as before. See strategy/auto-methods.ts.
   */
  autoMethods?: AutoMethods | null;
  /**
   * The strike's delta by how volatile it is at each signal (owner, 17 Oct 2026: "delta by volatility in the signal
   * strategy form, as the backtest has it -- by ATR 2h or by ATM IV, one at a time, ATM IV to begin with"). Absent or
   * off: the strategy's own delta, as before. See `DeltaByVol`.
   */
  deltaByVol?: DeltaByVol | null;
  /**
   * The option's own SL by the same level (owner, 17 Oct 2026: "SL by volatility in the strategy form, as delta").
   * Absent or off: the strategy's own SL, as before. See `SlByVol`.
   */
  slByVol?: SlByVol | null;
};
/**
 * The delta a strike sold may have, by the level at the signal (report/signal-backtest.ts `volLevelNow`, the same
 * reading the backtest's study makes): `by` what it is read from -- the candles' ATR over two hours, or the board's
 * ATM implied volatility -- and the most delta at each level. A level that cannot be read (no fresh reading, too
 * few days before) keeps the strategy's own delta. Measured 1-17 Oct 2026 on the live strategies: Low up to 0.19
 * added a little and kept every loss as it was; at 0.20 the losses began (decided: 0.18 / 0.10 / 0.08).
 */
export type DeltaByVol = { on: boolean; by: 'atr' | 'iv'; low: number; medium: number; high: number };
export const DEFAULT_DELTA_BY_VOL: DeltaByVol = { on: false, by: 'iv', low: 0.18, medium: 0.1, high: 0.08 };
export const DELTA_BY_VOL_LEVELS = ['low', 'medium', 'high'] as const;
const LEVEL_WORD = { low: 'low', medium: 'normal', high: 'high' } as const;
/**
 * The option's SL at each level, shares of the premium over the entry (1.5 is +150%), read by one source as the delta's
 * is. Wider when it is calm, tighter when it is volatile: on two years of settled chains a sold leg that had doubled
 * went on to four times 53-55% of the time on volatile days and 39-42% on calm ones (0019). Decided once, at the
 * signal; the trade keeps its level's SL to its exit. A level that cannot be read keeps the strategy's own SL.
 */
export type SlByVol = { on: boolean; by: 'atr' | 'iv'; low: number; medium: number; high: number };
export const DEFAULT_SL_BY_VOL: SlByVol = { on: false, by: 'iv', low: 2.5, medium: 2, high: 1.5 };
/** An SL by level from +10% to +1,000% of the premium: past that it is a typo, not a stop. */
export const SL_BY_VOL_MIN = 0.1, SL_BY_VOL_MAX = 10;
export function slByVolProblems(a: unknown): string[] {
  if (a === undefined || a === null) return [];
  if (typeof a !== 'object' || Array.isArray(a)) return ['SL by volatility must be a setting.'];
  const x = a as Partial<SlByVol>;
  const bad: string[] = [];
  if (typeof x.on !== 'boolean') bad.push('Say whether the SL is set by volatility.');
  if (x.by !== 'atr' && x.by !== 'iv') bad.push('SL by volatility is read by ATR 2h or by ATM IV.');
  for (const l of DELTA_BY_VOL_LEVELS) {
    const v = x[l];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < SL_BY_VOL_MIN || v > SL_BY_VOL_MAX) bad.push(`The ${LEVEL_WORD[l]} volatility SL must be from +10% to +1,000% of the premium.`);
  }
  return bad;
}
/** The one source a strategy reads its level by, where it sets anything by it (the SL and the delta read the same); null with neither on. */
export function volSourceOf(c: Pick<StrategyConfig, 'signal' | 'strikeRule' | 'stopMode'>): 'atr' | 'iv' | null {
  const d = c.signal?.deltaByVol, s = c.signal?.slByVol;
  if (d?.on && c.strikeRule === 'delta') return d.by;
  if (s?.on && (c.stopMode ?? 'pct') === 'pct') return s.by;
  return null;
}
export function deltaByVolProblems(a: unknown): string[] {
  if (a === undefined || a === null) return [];
  if (typeof a !== 'object' || Array.isArray(a)) return ['Delta by volatility must be a setting.'];
  const x = a as Partial<DeltaByVol>;
  const bad: string[] = [];
  if (typeof x.on !== 'boolean') bad.push('Say whether the delta is set by volatility.');
  if (x.by !== 'atr' && x.by !== 'iv') bad.push('Delta by volatility is read by ATR 2h or by ATM IV.');
  for (const l of DELTA_BY_VOL_LEVELS) {
    const v = x[l];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0.02 || v > 0.5) bad.push(`The ${LEVEL_WORD[l]} volatility delta must be from 0.02 to 0.50.`);
  }
  return bad;
}
/**
 * Once a day at `at` (IST), each method's record as options under this strategy's rules over the last `days`
 * finished expiry days; the ones that won `winPct`% or more of at least `minTrades` trades become the list.
 * Measured on 16 Oct 2026 (8-15 Oct, picked each day from the days before): win 75% re-picked daily made the
 * most, every day re-picked beat once a week, and "every method" lost the most.
 */
export type AutoMethods = {
  on: boolean;
  /** IST 'HH:MM'. After the 5:30 PM settle, so the day just ended counts. */
  at: string;
  winPct: number;
  minTrades: number;
  days: number;
  /**
   * Methods the pick never chooses, however they did (owner, 18 Oct 2026: "an exclude option -- what I select there
   * must not be chosen; on and off; on, at least one picked"). Off keeps the methods ticked for the next time it is on.
   */
  exclude?: AutoExclude | null;
  /**
   * Methods always in the list, however they did (owner, 3 Nov 2026: "auto methods kula ipa exclude iruku ana include
   * ila -- atha implement panunum"): Exclude's other half -- on and off, on at least one ticked, off keeping the ticks.
   * Added to whatever the pick sets, a list kept when nothing passes included, and never also excluded while both are on.
   */
  include?: AutoInclude | null;
  /**
   * How often, in days (owner, 26 Oct 2026: "daily, a week, or a custom update"): 1 every day, 7 once a week, up to
   * `MAX_AUTO_EVERY`; counted from the last pick, a "Pick now" included. Absent: every day, as before.
   */
  every?: number;
  /**
   * Only if better (owner, 26 Oct 2026: "the new list only if it is better, else leave it"): the new pick is taken
   * only where its methods made more over the look-back than the list in use, on the same record; else the list stays.
   */
  onlyIfBetter?: boolean;
  /** What the last pick did; written by the desk (or by "Pick now" on the form), kept by a save. */
  last?: AutoMethodsRun | null;
};
/** The longest a strategy's update may wait between picks, in days. */
export const MAX_AUTO_EVERY = 30;
/** Days between picks: 1 where not set. */
export const everyOf = (a: Pick<AutoMethods, 'every'> | null | undefined): number => (Number.isInteger(a?.every) && a!.every! > 1 ? a!.every! : 1);
export type AutoExclude = { on: boolean; methods: string[] };
export type AutoInclude = { on: boolean; methods: string[] };
/** The methods a daily update leaves out: the excluded ones while Exclude is on, else none. */
export const excludedBy = (a: Pick<AutoMethods, 'exclude'> | null | undefined): ReadonlySet<string> =>
  new Set(a?.exclude?.on ? a.exclude.methods : []);
/**
 * The methods a daily update always keeps: the included ones while Include is on, else none -- in the order ticked. One
 * the desk no longer has (retired since it was ticked) is left out: added, it would make every day's list unsavable.
 */
export const includedBy = (a: Pick<AutoMethods, 'include'> | null | undefined): readonly string[] =>
  (a?.include?.on ? a.include.methods.filter((m) => METHODS.some((x) => x.id === m)) : []);
export type AutoMethodsRun = {
  at: number;
  /** The expiry days looked at. */
  from: string; to: string;
  /** Days between `from` and `to` left out of the record (the desk's skip list, 9 Nov 2026); absent when none. */
  skipped?: string[];
  /** The list it set, best net first; and the list before it. */
  picked: string[]; before: string[];
  /** Nothing passed, or the record could not be had: the list was left as it was, and why. */
  note?: string | null;
  /** The excluded methods that passed the line and were left out, best net first. */
  excluded?: string[];
  /** The included methods that did not pass the line and are in the list for being included (3 Nov 2026). */
  included?: string[];
  /** Every method that traded, in brief: on a pick's answer and in the log, never kept in the config. */
  records?: MethodRecordLine[];
};
/** A method's record as the daily update read it: trades, wins, and the net as options after charges. */
export type MethodRecordLine = { method: string; trades: number; wins: number; net: number };
export type MethodUpdateSource = 'daily' | 'manual';
/**
 * One change to a strategy's methods, as kept (`strategy_method_updates`): the desk's daily update, with the rule
 * it picked by, the days it read and the records behind it; or a save from the form that changed the list.
 */
export type MethodUpdate = {
  id: number; at: number; strategyId: string; strategyName: string; accountId: number | null; source: MethodUpdateSource;
  /** The time frame the strategy read signals on when it changed (`tfLabel`): '15m', '15m+1h', 'chain'. Null: not known. */
  tf: string | null;
  rule: { winPct: number; minTrades: number; days: number } | null;
  from: string | null; to: string | null;
  before: string[]; after: string[]; added: string[]; dropped: string[];
  /** The records of the methods in either list: why each came or went. */
  records: MethodRecordLine[];
  note: string | null;
};
/** A rule's time frame in a word: 'chain' with the chain, else its time frames joined ('15m', '15m+1h'). */
export const tfLabel = (rule: Pick<SignalRule, 'mode' | 'tf' | 'tfs'> | null | undefined): string | null =>
  (!rule ? null : rule.mode === 'mtf' ? 'chain' : ruleTfs(rule).join('+'));
export const DEFAULT_AUTO_METHODS: AutoMethods ={ on: false, at: '21:00', winPct: 75, minTrades: 3, days: 7 };
export const MAX_AUTO_DAYS = 30;
export function autoMethodsProblems(a: unknown): string[] {
  if (a === undefined || a === null) return [];
  if (typeof a !== 'object' || Array.isArray(a)) return ['The methods\' daily update must be a setting.'];
  const x = a as Partial<AutoMethods>;
  const bad: string[] = [];
  if (typeof x.on !== 'boolean') bad.push('Say whether the methods are updated every day.');
  if (!isHhmm(x.at)) bad.push('The methods\' daily update needs a time, HH:MM.');
  if (typeof x.winPct !== 'number' || !Number.isFinite(x.winPct) || x.winPct < 1 || x.winPct > 100) bad.push('The daily update\'s win rate must be from 1% to 100%.');
  if (!Number.isInteger(x.minTrades) || x.minTrades! < 1 || x.minTrades! > 100) bad.push('The daily update\'s least trades must be a whole number from 1 to 100.');
  if (!Number.isInteger(x.days) || x.days! < 1 || x.days! > MAX_AUTO_DAYS) bad.push(`The daily update looks back 1 to ${MAX_AUTO_DAYS} days.`);
  if (x.every !== undefined && (!Number.isInteger(x.every) || x.every < 1 || x.every > MAX_AUTO_EVERY)) bad.push(`The update runs every 1 to ${MAX_AUTO_EVERY} days.`);
  if (x.onlyIfBetter !== undefined && typeof x.onlyIfBetter !== 'boolean') bad.push('Say whether the new list is taken only when it is better.');
  const ex = autoListProblems(x.exclude, 'exclude');
  const inc = autoListProblems(x.include, 'include');
  bad.push(...ex, ...inc);
  // Both on, a method in each: the pick could not both keep it and never pick it.
  if (!ex.length && !inc.length) {
    // The ticks as saved, a retired one too: the clash is in the setting, whatever the desk would read of it.
    const out = excludedBy(x);
    const both = (x.include?.on ? x.include.methods : []).filter((m) => out.has(m));
    if (both.length) bad.push(`${both.length === 1 ? 'A method is' : `${both.length} methods are`} both included and excluded: ${both.join(', ')}. Untick ${both.length === 1 ? 'it' : 'each'} on one side.`);
  }
  return bad;
}
export const EXCLUDE_NONE = 'Pick at least one method to exclude, or switch Exclude off.';
export const INCLUDE_NONE = 'Pick at least one method to include, or switch Include off.';
/** Exclude's list or Include's: on or off, method ids each once, at least one while on. */
function autoListProblems(e: unknown, kind: 'exclude' | 'include'): string[] {
  const done = kind === 'exclude' ? 'excluded' : 'included';
  if (e === undefined || e === null) return [];
  if (typeof e !== 'object' || Array.isArray(e)) return [`The daily update's ${done} methods must be a setting.`];
  const x = e as Partial<AutoExclude>;
  if (typeof x.on !== 'boolean') return [`Say whether the daily update ${kind}s methods.`];
  if (!Array.isArray(x.methods) || x.methods.some((m) => typeof m !== 'string' || !m)) return [`The ${done} methods must be a list of method ids.`];
  if (new Set(x.methods).size !== x.methods.length) return [`A method is ${done} twice.`];
  return x.on && x.methods.length === 0 ? [kind === 'exclude' ? EXCLUDE_NONE : INCLUDE_NONE] : [];
}
export type SignalAction = 'sell' | 'buy';
export const actionOf = (rule: Pick<SignalRule, 'action'> | null | undefined): SignalAction => (rule?.action === 'buy' ? 'buy' : 'sell');
/** The words a strategy that buys is refused in: this desk only sells options (21 Oct 2026). */
export const SELL_ONLY_RULE = 'This desk only sells options: a strategy that buys is not taken.';
export type SignalEntry = 'zone' | 'signal';
/** Where a rule with the chain keeps its distance filters: one number each, beside the per-timeframe ones of a rule without it. */
export const CHAIN_PTS = 'chain' as const;
export type PtsKey = SignalTf | typeof CHAIN_PTS;
/** A distance filter's numbers: per timeframe without the chain, and one under `chain` with it. */
export type PtsBy = Partial<Record<PtsKey, number>>;
/** The most an SL-distance filter may ask for: beyond this is a typo, not a filter. */
export const MAX_SL_PTS = 100_000;
/** The setup score's scale: a minimum score is from 0 (off) to this. */
export const MAX_SCORE = 100;

/** "for 15m", "with the chain": which of a rule's distance filters a message is about. */
export const ptsWhere = (key: string): string => (key === CHAIN_PTS ? 'with the chain' : `for ${key}`);

/** The least SL distance a rule asks of a signal on this timeframe; 0 is no filter. */
export function minSlPtsFor(rule: Pick<SignalRule, 'mode' | 'minSlPts'>, tf: string): number {
  return ptsFor(rule.mode, rule.minSlPts, tf);
}

/** The least TGT distance a rule asks of a signal on this timeframe; 0 is no filter. */
export function minTgtPtsFor(rule: Pick<SignalRule, 'mode' | 'minTgtPts'>, tf: string): number {
  return ptsFor(rule.mode, rule.minTgtPts, tf);
}

/** The most SL distance a rule allows a signal on this timeframe; 0 is no maximum. */
export function maxSlPtsFor(rule: Pick<SignalRule, 'mode' | 'maxSlPts'>, tf: string): number {
  return ptsFor(rule.mode, rule.maxSlPts, tf);
}

/** The least setup score a rule asks of a signal on this timeframe; 0 is no filter. */
export function minScoreFor(rule: Pick<SignalRule, 'mode' | 'minScore'>, tf: string): number {
  return ptsFor(rule.mode, rule.minScore, tf);
}

/** The most TGT distance a rule allows a signal on this timeframe; 0 is no maximum. */
export function maxTgtPtsFor(rule: Pick<SignalRule, 'mode' | 'maxTgtPts'>, tf: string): number {
  return ptsFor(rule.mode, rule.maxTgtPts, tf);
}

function ptsFor(mode: SignalRule['mode'], by: PtsBy | undefined, tf: string): number {
  // With the chain: its own number, whatever timeframes the rule carried before it was one with the chain.
  const v = by?.[mode === 'single' ? (tf as SignalTf) : CHAIN_PTS];
  return typeof v === 'number' && v > 0 ? v : 0;
}
/** The default: enter "in the trade". */
export const entersOn = (rule: Pick<SignalRule, 'enterOn'>): SignalEntry => rule.enterOn ?? 'zone';
export type SignalTf = '3m' | '5m' | '10m' | '15m' | '30m' | '1h' | '2h' | '4h';
export const SIGNAL_TFS: readonly SignalTf[] = ['3m', '5m', '10m', '15m', '30m', '1h', '2h', '4h'];
/** "At most open at once" is typed, 1 to this (100 until 6 Nov 2026; owner: "change 1 to 200"). */
export const MAX_SIGNAL_OPEN = 200;

/**
 * The desk-wide cap on open trades (4 Oct 2026): the setting `signal_max_open`.
 *
 * Each signal strategy has its own "at most open at once", and five strategies
 * each allowed ten is fifty positions on an account whose margin carries a
 * handful -- the order the margin cannot cover is refused by Delta, and a
 * refusal there is a penalty. This is one number over all of them: a signal is
 * not taken while the desk already holds that many open trades, positions and
 * working orders alike, whichever strategy or hand opened them. Zero, or
 * nothing set, is no cap -- the desk as it was before this existed.
 */
export const GLOBAL_MAX_OPEN_KEY = 'signal_max_open';
/** The most the desk-wide cap may be set to. */
export const MAX_GLOBAL_OPEN = 500;
/** The setting as stored, read as a number: 0 when absent or unreadable, which is no cap. */
export function globalMaxOpenOf(raw: string | null | undefined): number {
  const n = Number(raw);
  return raw !== null && raw !== undefined && raw !== '' && Number.isInteger(n) && n > 0 && n <= MAX_GLOBAL_OPEN ? n : 0;
}
/**
 * Why a desk-wide cap cannot be saved, in words; null when it can.
 *
 * `allowed` is what the signal strategies switched on allow between them -- the
 * sum of each one's own "at most open". A cap above that sum can never be
 * reached, and a limit that cannot bind reads as protection it does not give;
 * so it is refused, with the sum, rather than stored. With none switched on
 * there is no sum to hold it to.
 */
export function globalMaxOpenProblem(v: unknown, allowed = 0): string | null {
  if (!(typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_GLOBAL_OPEN)) {
    return `At most open at once, across all strategies, must be a whole number from 0 (no limit) to ${MAX_GLOBAL_OPEN}.`;
  }
  if (allowed > 0 && v > allowed) {
    return `The strategies switched on allow ${allowed} entr${allowed === 1 ? 'y' : 'ies'} between them, so a limit above ${allowed} changes nothing. Enter ${allowed} or less.`;
  }
  return null;
}

/**
 * Each side's own limit under the desk-wide cap (owner, 12 Oct 2026: "CE max 80% and PE max 80%, each on its own --
 * not a split that adds up to 100; and the total still held to the max open"; "default 80%, independent").
 *
 * Two numbers beside the cap, one for calls and one for puts: the most of the cap that side may hold, in whole per
 * cent. They are independent -- 80 and 80 is the default, and means neither side can fill the desk alone -- and the
 * cap itself still holds the two together: at 80 and 80 the desk is full at 100, never 160. Each is counted in open
 * trades (positions and working orders), as the cap is, and is of the cap as it stands: change the cap and both
 * follow. Kept per broker account. 100 is no limit of a side's own: the cap is reached first.
 */
export const SIDE_MAX_KEYS = { CE: 'signal_ce_max_pct', PE: 'signal_pe_max_pct' } as const;
export type Side = keyof typeof SIDE_MAX_KEYS;
/** A side's most where none has been chosen: four fifths of the cap, each side. */
export const SIDE_MAX_DEFAULT_PCT = 80;
/** The setting as stored: that side's most, 0 to 100; the default where absent, empty or unreadable. */
export function sideMaxOf(raw: string | null | undefined): number {
  if (raw === null || raw === undefined || raw === '') return SIDE_MAX_DEFAULT_PCT;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 100 ? n : SIDE_MAX_DEFAULT_PCT;
}
/** Why a side's most cannot be saved, in words; null when it can. `null` itself is "back to the default", and can. */
export function sideMaxProblem(v: unknown): string | null {
  if (v === null) return null;
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100
    ? null : 'A side\'s limit must be a whole number of per cent of "at most open", from 0 to 100.';
}
/**
 * How many trades each side may hold: its per cent of the cap to the nearest trade -- at least one where the per
 * cent is above nothing, so a small cap never shuts a side that was given a share. Null where there is no cap:
 * nothing to take a per cent of.
 */
export function sideCaps(cap: number, pct: { CE: number; PE: number }): { CE: number; PE: number } | null {
  if (!(cap > 0)) return null;
  const of = (p: number) => (p <= 0 ? 0 : Math.min(cap, Math.max(1, Math.round((cap * p) / 100))));
  return { CE: of(pct.CE), PE: of(pct.PE) };
}

/**
 * The most trades open at once on one strike, one account's (owner's list #1, 22 Oct 2026: "50 trades on one strike";
 * on 22 Oct ten were opened on the P-83000 inside six seconds at 07:00 and all ten stopped together at 07:11). Replayed on the
 * desk's real trades since 8 Oct, a cap of 10 kept 72% of them and cut the worst five minutes on one strike to 38%
 * (docs/history/2026-10.md, 21 Oct). Counted as the other limits are -- positions and working orders, every strategy
 * and the ticket -- on the contract the signal would sell. At the cap, what `STRIKE_FULL_KEY` says: the next strike
 * out by the strategy's own rule, or skipped.
 *
 * A per cent of "at most open", as each side's limit is (owner, 22 Oct 2026: "strike max as a %, based on max open"):
 * 10% the default -- ten of the 100, nine of the 88 the two accounts allow -- to the nearest trade, at least one;
 * 100% is no limit of its own; with no "at most open" there is nothing to take a per cent of, and no limit.
 */
export const STRIKE_MAX_KEY = 'signal_strike_max_pct';
export const STRIKE_MAX_DEFAULT_PCT = 10;
/** The setting as stored: the per cent, 1 to 100; the default where absent, empty or unreadable. */
export function strikeMaxOf(raw: string | null | undefined): number {
  if (raw === null || raw === undefined || raw === '') return STRIKE_MAX_DEFAULT_PCT;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : STRIKE_MAX_DEFAULT_PCT;
}
/** How many trades one strike may hold: its per cent of the cap, at least one; null where there is no cap, or 100%. */
export function strikeCapOf(cap: number, pct: number): number | null {
  if (!(cap > 0) || pct >= 100) return null;
  return Math.min(cap, Math.max(1, Math.round((cap * pct) / 100)));
}
/**
 * The most on one strike as a fixed number of trades instead of a per cent (owner, 26 Nov 2026: "% and fixed rendu-um
 * venum"): "48 a strike" whatever "at most open" is. Kept apart from the per cent, so every reader of the per cent works
 * as before and a server from before this one reads the per cent it always did. Set: it is the limit and the per cent
 * waits unused; empty or absent: the per cent. 1 to `STRIKE_FIXED_MAX`, what Delta lets one contract carry
 * (`CONTRACT_TRADES_MAX`, trading/contract-restrictions.ts: 100 orders a contract, a target and a stop each, four spare) --
 * a larger figure could never bind.
 */
export const STRIKE_FIXED_KEY = 'signal_strike_max_fixed';
export const STRIKE_FIXED_MAX = 48;
/** The fixed number as stored; null where empty, absent or unreadable (the per cent is then the limit). */
export function strikeFixedOf(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= STRIKE_FIXED_MAX ? n : null;
}
export function strikeFixedProblem(v: unknown): string | null {
  if (v === null) return null;
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= STRIKE_FIXED_MAX
    ? null : `A fixed most on one strike must be a whole number of trades, from 1 to ${STRIKE_FIXED_MAX} (what Delta lets one contract carry).`;
}
/**
 * How many trades one strike may hold, by either rule: the fixed number where one is set (held under the cap, where
 * there is one -- a strike never holds more than the account may), else the per cent of the cap (`strikeCapOf`).
 * A fixed number needs no cap: with no "at most open" it still holds.
 */
export function strikeMostOf(cap: number, pct: number, fixed: number | null): number | null {
  if (fixed !== null) return cap > 0 ? Math.min(cap, fixed) : fixed;
  return strikeCapOf(cap, pct);
}
/** The strike rule in words: "a fixed 48" or "12% of the 400". */
export const strikeRuleWords = (cap: number, pct: number, fixed: number | null, whose = 'the'): string =>
  (fixed !== null ? `a fixed ${fixed} a strike` : `${pct}% of ${whose} ${cap}`);
/**
 * What a signal does when its strike is at the most (owner, 22 Oct 2026: "86000CE full -- forward it: 86200CE, if every
 * condition is okay, fill that"). 'next', the default: the strategy's own strike rule picks again among the strikes
 * further out -- above a call's, below a put's -- that are not full themselves; the rule, the premium floor, the spread
 * and every gate after it hold there as they would have on the first. Never nearer the money. None that passes: skipped.
 * 'skip': skipped at once.
 */
export const STRIKE_FULL_KEY = 'signal_strike_full';
export type StrikeFull = 'next' | 'skip';
export const STRIKE_FULL_DEFAULT: StrikeFull = 'next';
export const strikeFullOf = (raw: string | null | undefined): StrikeFull => (raw === 'skip' || raw === 'next' ? raw : STRIKE_FULL_DEFAULT);
export const strikeFullProblem = (v: unknown): string | null =>
  v === null || v === 'next' || v === 'skip' ? null : 'When a strike is full, pick the next strike out or skip.';
/** Why the most on one strike cannot be saved, in words; null when it can. `null` itself is "back to the default", and can. */
/**
 * How late a zone fill may be entered, in seconds, by the signal's time frame -- one account's (owner, 28 Oct 2026: "the
 * fill window on the screen, dynamic: UI, backend, DB"). Kept as JSON, {"3m": 90, ...}; a time frame not in it keeps the
 * desk's own figure (`ZONE_FRESH_DEFAULT_S`, the 13 Oct limits that grow with the time frame). Read by the runner at
 * each signal, so a change counts from the next one.
 */
export const ZONE_FRESH_KEY = 'signal_zone_fresh_s';
export const ZONE_FRESH_DEFAULT_S: Readonly<Record<SignalTf, number>> = { '3m': 90, '5m': 90, '10m': 120, '15m': 150, '30m': 210, '1h': 300, '2h': 450, '4h': 600 };
export const ZONE_FRESH_MIN_S = 10;
export const ZONE_FRESH_MAX_S = 1_800;
const freshOk = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= ZONE_FRESH_MIN_S && n <= ZONE_FRESH_MAX_S;
/** The setting as stored: each time frame's seconds, the default for any not set, empty or unreadable. */
export function zoneFreshOf(raw: string | null | undefined): Record<SignalTf, number> {
  let set: Record<string, unknown> = {};
  try { const v = raw ? JSON.parse(raw) : {}; if (v && typeof v === 'object' && !Array.isArray(v)) set = v; } catch { /* the defaults */ }
  return Object.fromEntries(SIGNAL_TFS.map((tf) => [tf, freshOk(set[tf]) ? set[tf] : ZONE_FRESH_DEFAULT_S[tf]])) as Record<SignalTf, number>;
}
/** Why a fill window cannot be saved, in words; null when it can. `null` itself is "back to the defaults", and can. */
export function zoneFreshProblem(v: unknown): string | null {
  if (v === null) return null;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'The fill window is seconds by time frame: {"3m": 90, ...}.';
  for (const [k, n] of Object.entries(v)) {
    if (!(SIGNAL_TFS as readonly string[]).includes(k)) return `No time frame "${k}": ${SIGNAL_TFS.join(', ')}.`;
    if (!freshOk(n)) return `The ${k} fill window must be whole seconds from ${ZONE_FRESH_MIN_S} to ${ZONE_FRESH_MAX_S}.`;
  }
  return null;
}

/**
 * The momentum guard, one account's (owner, 30 Oct 2026, after the October study: "Momentum 1h >= +250, CE mattum, default
 * off"): no new call is sold while the perp has risen this many points or more over the last hour -- the perp's last trade
 * against its average price in the minute an hour before. Nothing already open is touched.
 * The study: CE sells it would have refused won 55% against 71% for all of them; 13 Oct's spike was most of what it saved.
 * Blocking puts on a fall as well cost money in October, so it began as calls only; puts are a choice since 21 Nov 2026
 * (`MomentumSides`), as are the 15-minute move, the IV spike guard and the thin-bid guard kept beside it.
 * Kept as JSON, {"on": true, "pts": 250} or {"on": true, "unit": "pct", "pct": 0.25, "pts": 250}; off where unset or
 * unreadable. Read by the runner at each signal.
 */
export const MOMENTUM_GUARD_KEY = 'signal_momentum_guard';
/**
 * The rise is points (`pts`, as it began) or a per cent of the perp's price (`pct`; owner, 14 Nov 2026: "0.25% of price",
 * after the study of 1 Oct - 11 Nov: 200 points was best only because BTC sat near 80,000, where it is 0.25% -- at 67,500
 * the same 200 is 0.30% and too loose, at 1,00,000 it is 0.20% and too tight; 0.25% was the best of 0.20-0.35% and of
 * fixed 150-300). Saved before the choice existed means points. Both numbers are kept, so switching back loses neither.
 */
export type MomentumUnit = 'pts' | 'pct';
/**
 * Which sales the momentum guard holds back (owner, 21 Nov 2026, after the 30-day guard study on today's settings): calls
 * after a rise only (`ce`, as it began), or both -- a call after a rise, a put after a fall (`both`). Blocking puts lost
 * money in the October tests, at the old settings; on 23 Oct - 21 Nov, with the accounts as they are now, 1h 0.8% on both
 * sides made +₹12,857 against +₹3,016 for calls only (docs/research/2026-11-21-entry-guard-study.md).
 */
export type MomentumSides = 'ce' | 'both';
/**
 * The entry guards, one account's (or group's), kept under `MOMENTUM_GUARD_KEY`; each has its own switch, so they are
 * turned on one at a time:
 * - momentum (`on`, `unit`/`pts`/`pct`, `sides`): the perp's move over the last hour, against the side sold;
 * - `q15`: the same over the last 15 minutes, a per cent of the price -- part of the momentum guard, used only while it is on;
 * - `iv`: the at-the-money IV up `pts` vol points or more over the last hour -- no new sale on either side;
 * - `bid`: the strike to be sold has fewer than `min` contracts bid -- that signal is not sold.
 * Saved before 21 Nov 2026 means calls only, and the three new ones off.
 */
export type MomentumGuard = {
  on: boolean; pts: number; unit: MomentumUnit; pct: number;
  sides: MomentumSides;
  q15: { on: boolean; pct: number };
  iv: { on: boolean; pts: number };
  bid: { on: boolean; min: number };
};
export const MOMENTUM_GUARD_DEFAULT: Readonly<MomentumGuard> = {
  on: false, pts: 250, unit: 'pts', pct: 0.25, sides: 'ce',
  q15: { on: false, pct: 0.4 }, iv: { on: false, pts: 5 }, bid: { on: false, min: 500 },
};
/** The study's best (21 Nov 2026): IV +5 pts/1h, momentum 1h 0.8% or 15m 0.4% on both sides, and no sale into fewer than 500 bid. */
export const ENTRY_GUARDS_TESTED: Readonly<MomentumGuard> = {
  on: true, pts: 250, unit: 'pct', pct: 0.8, sides: 'both',
  q15: { on: true, pct: 0.4 }, iv: { on: true, pts: 5 }, bid: { on: true, min: 500 },
};
export const MOMENTUM_GUARD_MIN_PTS = 50;
export const MOMENTUM_GUARD_MAX_PTS = 2_000;
export const MOMENTUM_GUARD_MIN_PCT = 0.05;
export const MOMENTUM_GUARD_MAX_PCT = 2;
/** The IV spike guard's rise, vol points (IV 40% to 45% is 5), one decimal at most. */
export const IV_GUARD_MIN_PTS = 1;
export const IV_GUARD_MAX_PTS = 30;
/** The thin-bid guard's least bid size, whole contracts. */
export const BID_GUARD_MIN = 1;
export const BID_GUARD_MAX = 100_000;
const guardPtsOk = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= MOMENTUM_GUARD_MIN_PTS && n <= MOMENTUM_GUARD_MAX_PTS;
/** A per cent of at most two decimals, 0.05 to 2. */
const guardPctOk = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
  && n >= MOMENTUM_GUARD_MIN_PCT && n <= MOMENTUM_GUARD_MAX_PCT && Math.abs(n * 100 - Math.round(n * 100)) < 1e-9;
const ivPtsOk = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
  && n >= IV_GUARD_MIN_PTS && n <= IV_GUARD_MAX_PTS && Math.abs(n * 10 - Math.round(n * 10)) < 1e-9;
const bidMinOk = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= BID_GUARD_MIN && n <= BID_GUARD_MAX;
const objOf = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
/** The setting as stored: each guard on or off and its numbers, the default for whatever is unset or unreadable. */
export function momentumGuardOf(raw: string | null | undefined): MomentumGuard {
  let v: Record<string, unknown> = {};
  try { v = objOf(raw ? JSON.parse(raw) : {}); } catch { /* the default */ }
  const q15 = objOf(v.q15), iv = objOf(v.iv), bid = objOf(v.bid);
  const d = MOMENTUM_GUARD_DEFAULT;
  return {
    on: v.on === true,
    pts: guardPtsOk(v.pts) ? v.pts : d.pts,
    unit: v.unit === 'pct' ? 'pct' : 'pts',
    pct: guardPctOk(v.pct) ? v.pct : d.pct,
    sides: v.sides === 'both' ? 'both' : 'ce',
    q15: { on: q15.on === true, pct: guardPctOk(q15.pct) ? q15.pct : d.q15.pct },
    iv: { on: iv.on === true, pts: ivPtsOk(iv.pts) ? iv.pts : d.iv.pts },
    bid: { on: bid.on === true, min: bidMinOk(bid.min) ? bid.min : d.bid.min },
  };
}
/** Why a momentum guard cannot be saved, in words; null when it can. `null` itself is "back to the default" (off), and can. */
export function momentumGuardProblem(v: unknown): string | null {
  if (v === null) return null;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'The momentum guard is {"on": true, "pts": 250} or {"on": true, "unit": "pct", "pct": 0.25}.';
  const { on, pts, unit, pct, sides, q15, iv, bid } = v as Record<string, unknown>;
  if (typeof on !== 'boolean') return 'Say whether the momentum guard is on: true or false.';
  if (unit !== undefined && unit !== 'pts' && unit !== 'pct') return 'The momentum guard\'s unit is "pts" or "pct".';
  if (sides !== undefined && sides !== 'ce' && sides !== 'both') return 'The momentum guard\'s sides are "ce" (calls only) or "both".';
  const part = (x: unknown, name: string, key: string, ok: (n: unknown) => boolean, words: string): string | null => {
    if (x === undefined) return null;
    const o = x as Record<string, unknown>;
    if (!x || typeof x !== 'object' || Array.isArray(x) || typeof o.on !== 'boolean') return `The ${name} is {"on": true or false, "${key}": …}.`;
    return o[key] === undefined || ok(o[key]) ? null : `The ${name}'s ${words}.`;
  };
  const extra = part(q15, '15-minute momentum guard', 'pct', guardPctOk, `rise must be a per cent from ${MOMENTUM_GUARD_MIN_PCT} to ${MOMENTUM_GUARD_MAX_PCT}, two decimals at most`)
    ?? part(iv, 'IV spike guard', 'pts', ivPtsOk, `rise must be vol points from ${IV_GUARD_MIN_PTS} to ${IV_GUARD_MAX_PTS}, one decimal at most`)
    ?? part(bid, 'thin-bid guard', 'min', bidMinOk, `bid size must be whole contracts from ${BID_GUARD_MIN} to ${BID_GUARD_MAX.toLocaleString('en-IN')}`);
  if (extra) return extra;
  if (unit === 'pct') {
    if (!guardPctOk(pct)) return `The momentum guard's rise must be a per cent from ${MOMENTUM_GUARD_MIN_PCT} to ${MOMENTUM_GUARD_MAX_PCT}, two decimals at most.`;
    if (pts !== undefined && !guardPtsOk(pts)) return `The momentum guard's rise must be whole points from ${MOMENTUM_GUARD_MIN_PTS} to ${MOMENTUM_GUARD_MAX_PTS}.`;
    return null;
  }
  if (!guardPtsOk(pts)) return `The momentum guard's rise must be whole points from ${MOMENTUM_GUARD_MIN_PTS} to ${MOMENTUM_GUARD_MAX_PTS}.`;
  if (pct !== undefined && !guardPctOk(pct)) return `The momentum guard's rise must be a per cent from ${MOMENTUM_GUARD_MIN_PCT} to ${MOMENTUM_GUARD_MAX_PCT}, two decimals at most.`;
  return null;
}
/**
 * What is saved for a guard sent to the route: what was sent, and -- for whatever it does not say -- what was saved
 * before, so a screen that knows only some of the guards (the phone, an old tab) never turns the others off.
 */
export function momentumGuardMerged(want: Record<string, unknown>, was: MomentumGuard): MomentumGuard {
  const q15 = objOf(want.q15), iv = objOf(want.iv), bid = objOf(want.bid);
  return {
    on: want.on === true,
    pts: (want.pts as number | undefined) ?? was.pts,
    unit: want.unit === 'pct' ? 'pct' : 'pts',
    pct: (want.pct as number | undefined) ?? was.pct,
    sides: want.sides === 'both' || want.sides === 'ce' ? want.sides : was.sides,
    q15: want.q15 === undefined ? was.q15 : { on: q15.on === true, pct: (q15.pct as number | undefined) ?? was.q15.pct },
    iv: want.iv === undefined ? was.iv : { on: iv.on === true, pts: (iv.pts as number | undefined) ?? was.iv.pts },
    bid: want.bid === undefined ? was.bid : { on: bid.on === true, min: (bid.min as number | undefined) ?? was.bid.min },
  };
}
/** Whether any of the entry guards is on. */
export const anyEntryGuardOn = (g: Pick<MomentumGuard, 'on'> & Partial<Pick<MomentumGuard, 'iv' | 'bid'>>): boolean =>
  g.on || g.iv?.on === true || g.bid?.on === true;
/**
 * The rise, in points, that holds a call back at this perp price: the points, or the per cent of the price. Null: a per
 * cent with no price to take it of -- nothing is held back then, as with a rise that cannot be read.
 */
export const momentumPtsAt = (g: Pick<MomentumGuard, 'pts' | 'unit' | 'pct'>, price: number | null): number | null =>
  g.unit === 'pct' ? (price !== null && Number.isFinite(price) && price > 0 ? (price * g.pct) / 100 : null) : g.pts;
/** The guard in words, as the skip reason says it: "200" (points, worded as before), "0.25% (169 pts at 67567)". */
export const momentumWords = (g: Pick<MomentumGuard, 'pts' | 'unit' | 'pct'>, price: number | null): string => {
  if (g.unit !== 'pct') return `${g.pts}`;
  const at = momentumPtsAt(g, price);
  return at === null ? `${g.pct}%` : `${g.pct}% (${Math.round(at)} pts at ${Math.round(price!)})`;
};
/** Whether the guard looks at this side: calls always, puts only on both sides. */
const guardsSide = (g: Partial<Pick<MomentumGuard, 'sides'>>, sells: 'CE' | 'PE' | null): boolean =>
  sells === 'CE' || (sells === 'PE' && g.sides === 'both');
/**
 * Whether the hour's move holds this signal back: the guard on, a side it looks at, and the perp moved its points -- or its
 * per cent of `price`, the perp now -- or more against it: up for a call, down for a put. A move that cannot be read (no
 * price now, or none an hour ago) holds nothing back.
 */
export const momentumBlocks = (g: Pick<MomentumGuard, 'on' | 'pts' | 'unit' | 'pct'> & Partial<Pick<MomentumGuard, 'sides'>>, sells: 'CE' | 'PE' | null, rise: number | null, price: number | null = null): boolean => {
  if (!g.on || !guardsSide(g, sells) || rise === null) return false;
  const at = momentumPtsAt(g, price);
  return at !== null && (sells === 'CE' ? rise >= at : -rise >= at);
};
/** What the market-wide guards read at a signal: the perp now, an hour and 15 minutes before, and ATM IV now and an hour before. */
export type GuardMarket = {
  perp: number | null; hourAgo: number | null; quarterAgo: number | null;
  /** ATM IV as a fraction (0.42 is 42%). */
  ivNow: number | null; ivHourAgo: number | null;
};
const n0 = (x: number) => Math.round(x).toString();
const pct2 = (x: number) => `${Math.abs(x).toFixed(2)}%`;
/**
 * Why the market-wide guards hold a sale back -- the momentum guard's hour and 15 minutes, and the IV spike guard -- in the
 * sentence the signal's row keeps; null when none does. Pure: the same reading gives the same answer, in the runner and in
 * its tests. Each sentence names its guard, which is how the screen sorts it (`signal-reasons.ts`).
 */
export function marketGuardWhy(g: MomentumGuard, sells: 'CE' | 'PE' | null, m: GuardMarket): string | null {
  if (sells === null) return null;
  if (g.on && guardsSide(g, sells) && m.perp !== null) {
    const p = m.perp;
    if (m.hourAgo !== null) {
      const rise = p - m.hourAgo;
      if (momentumBlocks(g, sells, rise, p)) {
        return sells === 'CE'
          ? `the perp is up ${n0(rise)} pts in the last hour (${n0(m.hourAgo)} to ${n0(p)}) -- the momentum guard sells no call after a rise of ${momentumWords(g, p)} or more`
          : `the perp is down ${n0(-rise)} pts in the last hour (${n0(m.hourAgo)} to ${n0(p)}) -- the momentum guard sells no put after a fall of ${momentumWords(g, p)} or more`;
      }
    }
    if (g.q15.on && m.quarterAgo !== null && m.quarterAgo > 0) {
      const mv = ((p - m.quarterAgo) / m.quarterAgo) * 100;
      if (sells === 'CE' ? mv >= g.q15.pct : -mv >= g.q15.pct) {
        return sells === 'CE'
          ? `the perp is up ${pct2(mv)} in the last 15 minutes (${n0(m.quarterAgo)} to ${n0(p)}) -- the momentum guard sells no call after a 15-minute rise of ${g.q15.pct}% or more`
          : `the perp is down ${pct2(mv)} in the last 15 minutes (${n0(m.quarterAgo)} to ${n0(p)}) -- the momentum guard sells no put after a 15-minute fall of ${g.q15.pct}% or more`;
      }
    }
  }
  if (g.iv.on && m.ivNow !== null && m.ivHourAgo !== null) {
    const up = (m.ivNow - m.ivHourAgo) * 100;
    // A hair under the line, as stored floats go, is the line: 5.0 pts is 0.05 to the fraction's last digit.
    if (up >= g.iv.pts - 1e-9) {
      return `ATM IV is up ${up.toFixed(1)} pts in the last hour (${(m.ivHourAgo * 100).toFixed(1)}% to ${(m.ivNow * 100).toFixed(1)}%) -- the IV spike guard sells nothing after a rise of ${g.iv.pts} pts or more`;
    }
  }
  return null;
}
/** Why the thin-bid guard holds back the strike picked; null when it does not -- or when its bid size cannot be read. */
export function bidGuardWhy(g: Pick<MomentumGuard, 'bid'>, leg: 'CE' | 'PE', strike: number, bidSize: number | null | undefined): string | null {
  if (!g.bid.on || bidSize === null || bidSize === undefined || !Number.isFinite(bidSize)) return null;
  return bidSize < g.bid.min
    ? `only ${Math.round(bidSize).toLocaleString('en-IN')} contracts bid on ${leg} ${strike} -- the thin-bid guard sells only where ${g.bid.min.toLocaleString('en-IN')} or more are bid`
    : null;
}

/**
 * Make room at the cap, one account's (owner, 16 Nov 2026: "Max-open swap @70 update"). A signal that the account's "at
 * most open" -- or its side's share of it -- would skip buys back the account's open sale that has kept the most of its
 * premium, when that is `pct` or more of it (1 - the ask to buy it back / the price it was sold at), and is entered in its
 * place: one out, one in, the count unchanged. At the side's own limit only a sale on that side makes room. At most
 * `perMin` such buy-backs a minute. Off unless set.
 *
 * Why (docs/research/2026-11-16-held-swap.md; real entries 1 Oct-16 Nov replayed on the option's ask, charges in): at 70%
 * +₹7,461 over the period, +₹7,189 the last 20 days, +₹2,327 on 16 Nov; better on 18 days, worse on 3. The sale bought
 * back would nearly always have reached its target -- it gives up the last ₹1 of it -- and the place earns a fresh premium.
 */
export const CAP_SWAP_KEY = 'signal_cap_swap';
export type CapSwap = { on: boolean; pct: number; perMin: number };
export const CAP_SWAP_DEFAULT: Readonly<CapSwap> = { on: false, pct: 70, perMin: 20 };
export const CAP_SWAP_MIN_PCT = 50;
export const CAP_SWAP_MAX_PCT = 95;
export const CAP_SWAP_MAX_PER_MIN = 120;
const swapPctOk = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= CAP_SWAP_MIN_PCT && n <= CAP_SWAP_MAX_PCT;
const swapPerMinOk = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= CAP_SWAP_MAX_PER_MIN;
/** The setting as stored: the default for whatever is unset or unreadable. */
export function capSwapOf(raw: string | null | undefined): CapSwap {
  let v: Record<string, unknown> = {};
  try { const x = raw ? JSON.parse(raw) : {}; if (x && typeof x === 'object' && !Array.isArray(x)) v = x; } catch { /* the default */ }
  return {
    on: v.on === true,
    pct: swapPctOk(v.pct) ? v.pct : CAP_SWAP_DEFAULT.pct,
    perMin: swapPerMinOk(v.perMin) ? v.perMin : CAP_SWAP_DEFAULT.perMin,
  };
}
/** Why it cannot be saved, in words; null when it can. `null` itself is "back to the default" (off), and can. */
export function capSwapProblem(v: unknown): string | null {
  if (v === null) return null;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'Making room at the cap is {"on": true, "pct": 70, "perMin": 20}.';
  const { on, pct, perMin } = v as Record<string, unknown>;
  if (typeof on !== 'boolean') return 'Say whether making room at the cap is on: true or false.';
  if (pct !== undefined && !swapPctOk(pct)) return `The share of its premium a sale must have kept must be a whole per cent from ${CAP_SWAP_MIN_PCT} to ${CAP_SWAP_MAX_PCT}.`;
  if (perMin !== undefined && !swapPerMinOk(perMin)) return `At most this many buy-backs a minute: a whole number from 1 to ${CAP_SWAP_MAX_PER_MIN}.`;
  return null;
}
/** One open sale as the swap weighs it: what it was sold at, and the ask to buy it back now (null: no price to judge it by). */
export type SwapCandidate = { tradeId: string; side: 'CE' | 'PE'; soldAt: number; askNow: number | null };
/**
 * The sale to buy back to make room: of those on `side` (any side when null), the one that has kept the most of its
 * premium, if that is `pct` per cent or more. None priced, or none far enough: null.
 */
export function pickCapSwap(cands: readonly SwapCandidate[], side: 'CE' | 'PE' | null, pct: number): { tradeId: string; kept: number } | null {
  let best: { tradeId: string; kept: number } | null = null;
  for (const c of cands) {
    if (side !== null && c.side !== side) continue;
    if (c.askNow === null || !Number.isFinite(c.askNow) || !(c.soldAt > 0)) continue;
    const kept = 1 - c.askNow / c.soldAt;
    if (kept * 100 + 1e-9 < pct) continue;
    if (best === null || kept > best.kept) best = { tradeId: c.tradeId, kept };
  }
  return best;
}

/**
 * Swap on every signal, one account's (owner, 20 Nov 2026: "max open full aana mattum illama, every new signal swap
 * nadakra maari ... tgt 80, 90% editable ... irundha tgt exit panni new signal, else direct new signal"; default off).
 * A signal about to be sold while the account is under its cap first buys back the account's open sale that has kept
 * the most of its premium -- `pct` per cent or more, on either side -- and is then sold: one out, one in, the count
 * unchanged. None that far: the signal is sold as ever. At the cap, Cap swap (`CAP_SWAP_KEY`) is the rule, as before.
 * At most `perMin` such buy-backs a minute. Not studied before it was built (the owner's call): off unless set.
 */
export const SIGNAL_SWAP_KEY = 'signal_every_swap';
/**
 * The share kept by time of day (owner, 30 Nov 2026: "session based from to then % row add pandra mari venum, already
 * iruntha 7 to 5.29 % set paniru"): from each row's `from` to its `to` (IST "HH:MM", both minutes in), a sale must have
 * kept `pct` per cent to be swapped. Where two rows meet (09:00 ends one and starts the next) the later row is in force.
 * A minute no row covers: no swap on every signal then -- the signal is sold as ever.
 */
export type SwapSession = { from: string; to: string; pct: number };
export type SignalSwap = CapSwap & { sessions: SwapSession[] };
/** The signal strategies' day: a setting saved before the rows reads as one row over it, at its one share. */
export const SIGNAL_SWAP_DAY = { from: '07:00', to: '17:29' } as const;
export const SIGNAL_SWAP_MAX_SESSIONS = 8;
export const SIGNAL_SWAP_DEFAULT: Readonly<SignalSwap> = { on: false, pct: 90, perMin: 20, sessions: [{ ...SIGNAL_SWAP_DAY, pct: 90 }] };
export const SIGNAL_SWAP_MIN_PCT = 50;
export const SIGNAL_SWAP_MAX_PCT = 99;
const signalPctOk = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= SIGNAL_SWAP_MIN_PCT && n <= SIGNAL_SWAP_MAX_PCT;
const hhmmOk = (s: unknown): s is string => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
const sessionOk = (x: unknown): x is SwapSession => {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return false;
  const { from, to, pct } = x as Record<string, unknown>;
  return hhmmOk(from) && hhmmOk(to) && minutesOf(from) < minutesOf(to) && signalPctOk(pct);
};
/** The setting as stored: the default for whatever is unset or unreadable; no rows saved, one row over the day at `pct`. */
export function signalSwapOf(raw: string | null | undefined): SignalSwap {
  let v: Record<string, unknown> = {};
  try { const x = raw ? JSON.parse(raw) : {}; if (x && typeof x === 'object' && !Array.isArray(x)) v = x; } catch { /* the default */ }
  const pct = signalPctOk(v.pct) ? v.pct : SIGNAL_SWAP_DEFAULT.pct;
  const rows = Array.isArray(v.sessions)
    ? v.sessions.filter(sessionOk).map(({ from, to, pct: p }) => ({ from, to, pct: p })).sort((a, b) => minutesOf(a.from) - minutesOf(b.from)).slice(0, SIGNAL_SWAP_MAX_SESSIONS)
    : [];
  return {
    on: v.on === true,
    pct,
    perMin: swapPerMinOk(v.perMin) ? v.perMin : SIGNAL_SWAP_DEFAULT.perMin,
    sessions: rows.length ? rows : [{ ...SIGNAL_SWAP_DAY, pct }],
  };
}
/** The share a sale must have kept at this IST minute of the day; null where no row covers it (no swap then). */
export function signalSwapPctAt(s: Pick<SignalSwap, 'sessions'>, minute: number): number | null {
  let hit: SwapSession | null = null;
  for (const r of s.sessions) {
    if (minutesOf(r.from) <= minute && minute <= minutesOf(r.to) && (hit === null || minutesOf(r.from) >= minutesOf(hit.from))) hit = r;
  }
  return hit === null ? null : hit.pct;
}
/** Why it cannot be saved, in words; null when it can. `null` itself is "back to the default" (off), and can. */
export function signalSwapProblem(v: unknown): string | null {
  if (v === null) return null;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'Swap on every signal is {"on": true, "pct": 90, "perMin": 20}.';
  const { on, pct, perMin, sessions } = v as Record<string, unknown>;
  if (typeof on !== 'boolean') return 'Say whether swap on every signal is on: true or false.';
  if (pct !== undefined && !signalPctOk(pct)) return `The share of its premium a sale must have kept must be a whole per cent from ${SIGNAL_SWAP_MIN_PCT} to ${SIGNAL_SWAP_MAX_PCT}.`;
  if (perMin !== undefined && !swapPerMinOk(perMin)) return `At most this many buy-backs a minute: a whole number from 1 to ${CAP_SWAP_MAX_PER_MIN}.`;
  if (sessions !== undefined) {
    if (!Array.isArray(sessions) || sessions.length === 0) return 'Keep at least one time row: from, to and the % kept.';
    if (sessions.length > SIGNAL_SWAP_MAX_SESSIONS) return `At most ${SIGNAL_SWAP_MAX_SESSIONS} time rows.`;
    for (const r of sessions) {
      if (!sessionOk(r)) return `Each time row is a from and a to (HH:MM, the to after the from) and a whole % from ${SIGNAL_SWAP_MIN_PCT} to ${SIGNAL_SWAP_MAX_PCT}.`;
    }
    const sorted = [...(sessions as SwapSession[])].sort((a, b) => minutesOf(a.from) - minutesOf(b.from));
    for (let i = 1; i < sorted.length; i++) {
      if (minutesOf(sorted[i]!.from) < minutesOf(sorted[i - 1]!.to)) return `The time rows ${sorted[i - 1]!.from}–${sorted[i - 1]!.to} and ${sorted[i]!.from}–${sorted[i]!.to} overlap.`;
    }
  }
  return null;
}

/**
 * Re-entry after an option exit, one account's (owner, 1 Nov 2026). A signal strategy's trade closed by its option's own
 * stop or target is followed at once by another sale by the same strategy, through every rule its signals pass but the
 * no-entry window -- each rule's own time range stands in for it:
 *
 *   sl   after the option SL, the OTHER side: the put for a stopped call, the call for a stopped put ("SL exit aana
 *        opposite side entry ... no-entry window restrict pana kudathu"). Study, 13-31 Oct on real fills: +₹1,129 a
 *        contract all day against +₹834 for 07-11; the same side instead lost ₹342 on 13 Oct alone.
 *   tgt  after the option target, the SAME side again ("Target hit -> same side"). 07:00-10:00: +₹4,311, 98% won, no day
 *        lost; to 11:00 +₹1,049 more, all of it on 30 Oct; all day +₹5,986 with 480 stops and the loss fifteen-fold.
 *
 * No most in a row (owner, 2 Nov 2026: "same targetku max row venaa", then "REENTRY_MAX_IN_A_ROW venaa"; 1-5 a rule
 * until then): a re-entry out the same way again is followed again, for as long as its rule's time range is open and the
 * strategy's caps allow. Each sells the strategy's own lots (owner, 1 Nov: "lot size venaam, strategy-la lot size atha
 * call panikanum").
 *
 * `entries` (owner, 2 Nov 2026: "oru SL adicha opposite side 2 entry edukunum, 2, 3, 4 editable") is how many trades one
 * exit opens at once, each its own trade at the strategy's lots -- the exit of the signal's own trade only. Each of those
 * is then followed one for one: were every re-entry to open `entries` again, two would be four would be eight, and with no
 * most in a row nothing would stop it. So one signal is at most `entries` lines of re-entries side by side.
 *
 * Kept as JSON, {"sl": {...}, "tgt": {...}}; off where unset or unreadable. The first shape, {"on", "max", "size"} (built
 * 1 Nov), reads as the SL rule all day; a `size` or a `max` kept from before is not read.
 */
export const REENTRY_KEY = 'signal_reentry';
export type ReentryRule = { on: boolean; from: string; to: string; entries: number };
export type Reentry = { sl: ReentryRule; tgt: ReentryRule };
export type ReentryKind = keyof Reentry;
export const REENTRY_DEFAULT: Readonly<Reentry> = {
  sl: { on: false, from: '07:00', to: '17:29', entries: 1 },
  tgt: { on: false, from: '07:00', to: '10:00', entries: 1 },
};
/** The most trades one exit opens at once. */
export const REENTRY_MAX_ENTRIES = 4;
const reentryEntriesOk = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= REENTRY_MAX_ENTRIES;
const objectOf = (x: unknown): Record<string, unknown> => (x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : {});
function ruleOf(v: Record<string, unknown>, d: ReentryRule): ReentryRule {
  const timesOk = isHhmm(v.from) && isHhmm(v.to) && v.from !== v.to;
  return {
    on: v.on === true,
    from: timesOk ? v.from as string : d.from, to: timesOk ? v.to as string : d.to,
    entries: reentryEntriesOk(v.entries) ? v.entries : d.entries,
  };
}
/** The setting as stored: each rule on or off, its time range and how many trades an exit opens; the default for whatever is unset or unreadable. */
export function reentryOf(raw: string | null | undefined): Reentry {
  let v: Record<string, unknown> = {};
  try { v = objectOf(raw ? JSON.parse(raw) : {}); } catch { /* the default */ }
  // The first shape: one rule, after the SL, all day.
  if (!('sl' in v) && !('tgt' in v) && 'on' in v) return { sl: ruleOf({ ...v, from: undefined, to: undefined }, REENTRY_DEFAULT.sl), tgt: { ...REENTRY_DEFAULT.tgt } };
  return { sl: ruleOf(objectOf(v.sl), REENTRY_DEFAULT.sl), tgt: ruleOf(objectOf(v.tgt), REENTRY_DEFAULT.tgt) };
}
const KIND_WORDS: Record<ReentryKind, string> = { sl: 'After an SL', tgt: 'After a target' };
/**
 * Why a re-entry setting cannot be saved, in words; null when it can. `null` itself is "back to the default" (off), and can.
 * `entries` may be left out -- a page from before 2 Nov sends none, and the number saved stands (`reentryKeepingEntries`);
 * a `max` such a page sends is not read.
 */
export function reentryProblem(v: unknown): string | null {
  if (v === null) return null;
  if (!v || typeof v !== 'object' || Array.isArray(v) || !('sl' in v) || !('tgt' in v)) return 'Re-entry is {"sl": {...}, "tgt": {...}}, each {"on", "from", "to", "entries"}.';
  for (const kind of ['sl', 'tgt'] as const) {
    const r = objectOf((v as Record<string, unknown>)[kind]);
    const said = KIND_WORDS[kind];
    if (typeof r.on !== 'boolean') return `${said}: say whether it is on, true or false.`;
    if (!isHhmm(r.from) || !isHhmm(r.to)) return `${said}: the time range is two IST times, HH:MM.`;
    if (r.from === r.to) return `${said}: the time range must not start and end at the same minute.`;
    if (r.entries !== undefined && !reentryEntriesOk(r.entries)) return `${said}: trades at once must be a whole number from 1 to ${REENTRY_MAX_ENTRIES}.`;
  }
  return null;
}
/** A setting that passed `reentryProblem`, each rule with no `entries` of its own given the one saved. */
export function reentryKeepingEntries(want: object, saved: Reentry): object {
  const w = want as Record<ReentryKind, Record<string, unknown>>;
  return { sl: { entries: saved.sl.entries, ...w.sl }, tgt: { entries: saved.tgt.entries, ...w.tgt } };
}
/** Whether a rule's time range holds this IST minute: from `from` (taken) up to `to` (not taken); it may run past midnight. */
export const reentryOpenAt = (r: Pick<ReentryRule, 'from' | 'to'>, istMinute: number): boolean =>
  minutesForward(minutesOf(r.from), istMinute) < minutesForward(minutesOf(r.from), minutesOf(r.to));

export function strikeMaxProblem(v: unknown): string | null {
  if (v === null) return null;
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 100
    ? null : 'The most on one strike must be a whole number of per cent of "at most open", from 1 to 100.';
}

/** What the switched-on signal strategies allow between them: the sum of each one's own "at most open". */
export function signalEntriesAllowed(strategies: readonly Pick<Strategy, 'enabled' | 'config'>[]): number {
  return strategies
    .filter((s) => s.enabled && s.config.trigger === 'signal' && s.config.signal)
    .reduce((n, s) => n + (s.config.signal!.maxOpen ?? 0), 0);
}

/**
 * The leg a signal is traded as -- each wins as the signal goes right. Selling: a BUY sells the put, a SELL
 * the call. Buying: a BUY buys the call, a SELL the put.
 */
export const legOfSignal = (dir: 'long' | 'short' | 1 | -1, action: SignalAction = 'sell'): 'CE' | 'PE' => {
  const up = dir === 'long' || dir === 1;
  return action === 'buy' ? (up ? 'CE' : 'PE') : (up ? 'PE' : 'CE');
};

/** Whether a signal rule sells this side (`SignalRule.sides`): on unless switched off -- absent is on. */
export const sideOn = (rule: Pick<SignalRule, 'sides'> | null | undefined, leg: 'CE' | 'PE'): boolean =>
  (leg === 'CE' ? rule?.sides?.ce : rule?.sides?.pe) !== false;
/** Both sides switched off: said in the form's words. */
export const SIDES_BOTH_OFF = 'Switch on at least one side to sell: CE or PE.';

/** The timeframes a rule without the chain takes: `tfs`, or the one `tf` it was saved with before there could be several. */
export const ruleTfs = (rule: Pick<SignalRule, 'tf' | 'tfs'>): SignalTf[] => (rule.tfs?.length ? rule.tfs : [rule.tf]);

/** Whether a signal strategy takes this read: its way, one of its timeframes, one of its methods. */
export function signalMatches(rule: SignalRule, r: { id: string; mode: string; tf: string }): boolean {
  if (r.mode !== rule.mode) return false;
  if (rule.mode === 'single' && !ruleTfs(rule).includes(r.tf as SignalTf)) return false;
  return rule.methods.includes(r.id);
}

/** How a strike is picked, whole: the fields of a config that say it. */
export type StrikePick = Pick<StrategyConfig, 'strikeRule' | 'strikeStep' | 'premium' | 'delta' | 'distance' | 'sigma'>;

/**
 * From `at` (IST "HH:MM"), strikes are picked by this rule instead of the
 * strategy's own, until the next block. By premium, by strike, by delta or by
 * distance: the open-interest wall is not offered to a signal strategy, so not
 * here either.
 */
export type StrikeBlock = {
  at: string;
  strikeRule: 'premium' | 'strict' | 'delta' | 'distance' | 'sigma';
  strikeStep: number;
  premium: PremiumRule;
  delta?: DeltaRule | null;
  distance?: DistanceRule | null;
  sigma?: SigmaRule | null;
};

/** A block for every hour of a contract; more is a mistake, not a schedule. */
export const MAX_STRIKE_BLOCKS = 24;

/**
 * The strike rule in force at an IST minute of the day, and which block that
 * is: 0 for the strategy's own rule, n for the nth block.
 *
 * Measured forward from the entry and taken in order, exactly as `exitValueAt`
 * reads a target's steps, so a window that runs past midnight needs no case of
 * its own.
 */
export function strikePickAt(c: StrategyConfig, istMinute: number): { pick: StrikePick; block: number; from: string } {
  const entry = minutesOf(c.entryTime);
  const since = minutesForward(entry, istMinute);
  // Every field, set or not: the runner lays the pick over the config, and a block's rule must not read the strategy's delta or distance.
  let pick: StrikePick = { strikeRule: c.strikeRule, strikeStep: c.strikeStep, premium: c.premium, delta: c.delta ?? null, distance: c.distance ?? null, sigma: c.sigma ?? null };
  let block = 0;
  let from = c.entryTime;
  (c.strikeBlocks ?? []).forEach((b, i) => {
    if (isHhmm(b.at) && minutesForward(entry, minutesOf(b.at)) <= since) {
      pick = { strikeRule: b.strikeRule, strikeStep: b.strikeStep, premium: b.premium, delta: b.delta ?? null, distance: b.distance ?? null, sigma: b.sigma ?? null };
      block = i + 1;
      from = b.at;
    }
  });
  return { pick, block, from };
}

/**
 * What is wrong with the strike blocks, in words.
 *
 * Each block starts after the entry and before the exit, and after the block
 * before it -- the same three rules a target's steps keep -- and each carries a
 * rule that would be accepted as the strategy's own.
 */
export function strikeBlockProblems(
  blocks: unknown, entryTime: string | undefined, exitTime: string | undefined,
): string[] {
  if (blocks === undefined || blocks === null) return [];
  if (!Array.isArray(blocks)) return ['The strike blocks must be a list.'];
  const bad: string[] = [];
  if (blocks.length > MAX_STRIKE_BLOCKS) bad.push(`The strike rule can change at most ${MAX_STRIKE_BLOCKS} times in a window.`);
  const windowOk = isHhmm(entryTime) && isHhmm(exitTime);
  const entry = windowOk ? minutesOf(entryTime) : 0;
  const span = windowOk ? minutesForward(entry, minutesOf(exitTime)) : 0;
  let last = 0;
  blocks.forEach((raw, i) => {
    const b = (raw ?? {}) as Partial<StrikeBlock>;
    // The strategy's own rule is block 1 on the screen, so the first of these is block 2.
    const n = i + 2;
    if (!isHhmm(b.at)) {
      bad.push(`Block ${n} needs a time of day, like 9:35 PM.`);
    } else if (windowOk) {
      const at = minutesForward(entry, minutesOf(b.at));
      if (at === 0 || at >= span) {
        bad.push(`Block ${n} (${time12(b.at)}) must start after entry (${time12(entryTime!)}) and before exit (${time12(exitTime!)}).`);
      } else if (at <= last) {
        bad.push(`Block ${n} (${time12(b.at)}) must start after block ${n - 1}.`);
      }
      last = Math.max(last, at);
    }
    if (b.strikeRule !== 'premium' && b.strikeRule !== 'strict' && b.strikeRule !== 'delta' && b.strikeRule !== 'distance' && b.strikeRule !== 'sigma') {
      bad.push(`Block ${n}: pick the strike by premium, by strike, by delta, by distance or by σ.`);
    } else if (b.strikeRule === 'strict') {
      if (!Number.isInteger(b.strikeStep) || Math.abs(b.strikeStep ?? Infinity) > MAX_STRIKE_STEP) {
        bad.push(`Block ${n}: pick a strike between ITM ${MAX_STRIKE_STEP} and OTM ${MAX_STRIKE_STEP}, or at the money.`);
      }
    } else if (b.strikeRule === 'delta') {
      const d = deltaProblem(b.delta);
      if (d) bad.push(`Block ${n}: ${d}`);
    } else if (b.strikeRule === 'distance') {
      const d = distanceProblem(b.distance);
      if (d) bad.push(`Block ${n}: ${d}`);
    } else if (b.strikeRule === 'sigma') {
      const d = sigmaProblem(b.sigma);
      if (d) bad.push(`Block ${n}: ${d}`);
    } else {
      const p = b.premium;
      if (!p || (p.mode !== 'atLeast' && p.mode !== 'atMost')) {
        bad.push(`Block ${n}: the premium rule must be "at least" or "at most".`);
      } else if (!(p.usd > 0) || p.usd > 10_000) {
        bad.push(`Block ${n}: the premium must be a positive number of dollars.`);
      } else {
        const f = premiumFallbackProblem(p);
        if (f) bad.push(`Block ${n}: ${f}`);
        for (const m of minOtmProblems(p)) bad.push(`Block ${n}: ${m}`);
      }
    }
  });
  return bad;
}

/**
 * An exit is read one of two ways.
 *
 *   pct     a fraction: of the credit for a target (0.8 = keep 80%), of the
 *           entry for a stop (1.5 = buy back at 2.5x the entry)
 *   points  a distance in the option's own price: the stop at entry + points,
 *           the target at entry - points
 *   price   the level itself: stop at 70, whatever the entry. The balance --
 *           70 minus the entry -- is re-measured from the entry that happens,
 *           and a level on the wrong side of it refuses the order
 */
/** What a stop or target is judged on: the touch, or the bar's close. */
export type MonitorOn = 'ltp' | 'close';

export type ExitMode = 'pct' | 'points' | 'price';

/** From `at` (IST "HH:MM"), the exit becomes `value`, in its rule's units. Zero turns it off. */
export type ExitStep = { at: string; value: number };

/** One exit, whole: how it is read, where it starts, and how it moves through the day. */
export type ExitRule = { mode: ExitMode; value: number; steps: ExitStep[] };

/** A target can keep at most 99% of the premium: 100% is a buy at zero, which no limit rests at. */
export const MAX_TARGET_PCT = 0.99;
/** A stop may sit far above 100% -- a short option can multiply -- but 2000% is a typo, not a stop. */
export const MAX_STOP_PCT = 20;
/** The most a fixed exit may sit from the entry, in the option's own price. */
export const MAX_EXIT_POINTS = 10_000;
/** More steps than there are hours in a contract is a mistake, not a schedule. */
export const MAX_EXIT_STEPS = 24;
/** Bounds for a strategy's entry grace window, in minutes. A day-long grace is not a grace. */
export const GRACE_MIN_MIN = 1;
export const GRACE_MIN_MAX = 240;

/**
 * The two exits of a config, read the one way everything reads them.
 *
 * A strategy saved before modes and steps existed has neither, and reads as
 * what it was doing: a percentage, the same all day.
 */
export function exitRules(c: StrategyConfig): { target: ExitRule; stop: ExitRule } {
  const modeOf = (m: unknown): ExitMode => (m === 'points' || m === 'price' ? m : 'pct');
  const targetMode = modeOf(c.targetMode);
  const stopMode = modeOf(c.stopMode);
  return {
    target: {
      mode: targetMode,
      value: targetMode === 'points' ? (c.takeProfitPoints ?? 0) : targetMode === 'price' ? (c.takeProfitAt ?? 0) : c.takeProfitPct,
      steps: c.targetSteps ?? [],
    },
    stop: {
      mode: stopMode,
      value: stopMode === 'points' ? (c.stopLossPoints ?? 0) : stopMode === 'price' ? (c.stopLossAt ?? 0) : c.stopLossPct,
      steps: c.stopSteps ?? [],
    },
  };
}

/**
 * The value of one exit in force at an IST minute of the day, and which stage
 * that is: 0 for the starting value, n for the nth step.
 *
 * Measured forward from the entry, like every other time in a strategy, so a
 * schedule that runs past midnight is the same arithmetic as one that does
 * not. Steps are taken in order; a step whose time has not come is not in
 * force, and nor is anything after it.
 */
export function exitValueAt(
  rule: ExitRule,
  entryTime: string,
  istMinute: number,
): { value: number; stage: number } {
  const entry = minutesOf(entryTime);
  const since = minutesForward(entry, istMinute);
  let value = rule.value;
  let stage = 0;
  rule.steps.forEach((st, i) => {
    if (isHhmm(st.at) && minutesForward(entry, minutesOf(st.at)) <= since) {
      value = st.value;
      stage = i + 1;
    }
  });
  return { value, stage };
}

/** An exit rule's value, as the place and protection calls take it. */
export function exitAsk(rule: ExitRule, value: number, leg: 'target' | 'stop') {
  if (leg === 'target') {
    if (rule.mode === 'price') return { takeProfitPct: 0, takeProfitPoints: 0, takeProfitAt: value };
    return rule.mode === 'points' ? { takeProfitPct: 0, takeProfitPoints: value } : { takeProfitPct: value, takeProfitPoints: 0 };
  }
  if (rule.mode === 'price') return { stopLossPct: 0, stopLossPoints: 0, stopAt: value };
  return rule.mode === 'points' ? { stopLossPct: 0, stopLossPoints: value } : { stopLossPct: value, stopLossPoints: 0 };
}

/** Why one exit value is not usable, in words; null when it is. */
function exitValueProblem(leg: 'target' | 'stop', mode: ExitMode, v: unknown): string | null {
  const Leg = leg === 'target' ? 'Take profit' : 'Stop loss';
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return `${Leg} cannot be negative or blank.`;
  if (mode === 'points') {
    return v > MAX_EXIT_POINTS ? `${Leg} must be at most ${MAX_EXIT_POINTS.toLocaleString('en-US')} points from the entry.` : null;
  }
  if (mode === 'price') {
    return v > MAX_EXIT_POINTS ? `${Leg} must be a price of at most ${MAX_EXIT_POINTS.toLocaleString('en-US')}.` : null;
  }
  // Sold: the target is a buy-back under the entry, so at most 99% of the credit; the stop, over it, has no such end.
  if (leg === 'target') return v > MAX_TARGET_PCT ? 'Take profit must be between 0 and 99% of the credit.' : null;
  return v > MAX_STOP_PCT ? 'Stop loss must be between 0 and 2000% of the credit.' : null;
}

/**
 * What is wrong with one exit, start and steps, in words.
 *
 * Every step must fall after the entry and before the exit -- the position is
 * gone by then, and a step it never reaches is a promise the desk cannot keep
 * -- and each after the one before, so the schedule reads top to bottom the
 * way it runs.
 */
export function exitRuleProblems(
  leg: 'target' | 'stop', rule: { mode?: unknown; value: unknown; steps?: unknown },
  entryTime: string | undefined, exitTime: string | undefined,
): string[] {
  const bad: string[] = [];
  const Leg = leg === 'target' ? 'Take profit' : 'Stop loss';
  if (rule.mode !== undefined && rule.mode !== 'pct' && rule.mode !== 'points' && rule.mode !== 'price') {
    bad.push(`${Leg} must be a percentage, points or a price.`);
    return bad;
  }
  const mode: ExitMode = rule.mode === 'points' || rule.mode === 'price' ? rule.mode : 'pct';
  const first = exitValueProblem(leg, mode, rule.value);
  if (first) bad.push(first);
  const steps = rule.steps;
  if (steps === undefined || steps === null) return bad;
  if (!Array.isArray(steps)) { bad.push(`${Leg} steps must be a list.`); return bad; }
  if (steps.length > MAX_EXIT_STEPS) bad.push(`${Leg} can change at most ${MAX_EXIT_STEPS} times a day.`);
  const windowOk = isHhmm(entryTime) && isHhmm(exitTime);
  const entry = windowOk ? minutesOf(entryTime) : 0;
  const span = windowOk ? minutesForward(entry, minutesOf(exitTime)) : 0;
  let last = 0;
  steps.forEach((raw, i) => {
    const st = (raw ?? {}) as Partial<ExitStep>;
    const n = i + 1;
    if (!isHhmm(st.at)) {
      bad.push(`${Leg} step ${n} needs a time of day, like 7:30 AM.`);
    } else if (windowOk) {
      const at = minutesForward(entry, minutesOf(st.at));
      if (at === 0 || at >= span) {
        bad.push(`${Leg} step ${n} (${time12(st.at)}) must be after entry (${time12(entryTime!)}) `
          + `and before exit (${time12(exitTime!)}).`);
      } else if (at <= last) {
        bad.push(`${Leg} step ${n} (${time12(st.at)}) must come after step ${n - 1}.`);
      }
      last = Math.max(last, at);
    }
    const p = exitValueProblem(leg, mode, st.value);
    if (p) bad.push(`Step ${n}: ${p}`);
  });
  return bad;
}

/** A 24-hour "HH:MM". Defined before anything below uses it at load. */
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export type Strategy = {
  id: string;
  name: string;
  /** Off by default. A saved strategy that has never been armed does nothing. */
  enabled: boolean;
  config: StrategyConfig;
  /**
   * The broker account this strategy belongs to (`strategies.broker_account_id`), given when it is made and
   * never changed. It trades on that account's own desk (trading/service.ts), at the same time as every other
   * active account's strategies trade on theirs; switched off, the account has no desk and the strategy does
   * not enter. Null or absent -- a desk with no account, a seed -- is the default account's.
   */
  accountId?: number | null;
  /**
   * The group it is kept in (owner, 10 Oct 2026), or null: not in one. A group is one account's -- the strategy's
   * own -- and only a way of keeping them: what a strategy does is still its own switch and its own settings.
   */
  groupId?: string | null;
  /** Its place in its group's list, set by hand; null: where it was made. Display only -- the runner never reads it. */
  position?: number | null;
  createdAt: number;
  updatedAt: number;
};

/**
 * A group of strategies (owner, 10 Oct 2026: "group strategy ... account 1 one group, account 2 another, clone and
 * update"). One broker account's, as many as it wants; a strategy in it is that account's. The group's switch turns
 * all of its strategies on or off at once -- each still trades by its own switch, so nothing about how one runs
 * changes. Removing a group leaves its strategies, ungrouped.
 */
export type StrategyGroup = { id: string; name: string; accountId: number | null; createdAt: number; updatedAt: number; position?: number | null };

/** What is wrong with a group's name, in words; null when nothing. */
export function groupNameProblem(name: string): string | null {
  if (!name.trim()) return 'Give the group a name.';
  if (name.trim().length > 40) return 'A group name is at most 40 characters.';
  return null;
}

/** One attempt to run one strategy on one IST day. The audit trail. */
export type StrategyRun = {
  id: number;
  strategyId: string;
  /** IST calendar day, `YYYY-MM-DD`. Unique per strategy: a day runs once. */
  runDate: string;
  status: 'placed' | 'refused' | 'failed' | 'skipped';
  /** Human-readable, and the reason when it did not trade. */
  detail: string;
  at: number;
};

export const DEFAULT_CONFIG: StrategyConfig = {
  entryTime: '05:30',
  exitTime: '17:29',
  strikeRule: 'premium',
  strikeStep: 0,
  premium: { mode: 'atLeast', usd: 15, fallbackUsd: null },
  entryPrice: 'offer',
  entryLimit: null,
  crossAfterSec: 5,
  maxCrossSpreadPct: 0.15,
  takeProfitPct: 0.95,
  stopLossPct: 0,
  targetMode: 'pct',
  takeProfitPoints: 0,
  takeProfitAt: 0,
  targetSteps: [],
  stopMode: 'pct',
  stopLossPoints: 0,
  stopLossAt: 0,
  stopSteps: [],
  monitorOn: 'ltp',
  lots: 10,
  legs: 'both',
  graceMin: 60,
  weekdays: [0, 1, 2, 3, 4, 5, 6],
};

/** True for a 24-hour "HH:MM", the one form times are stored and sent in. */
export const isHhmm = (v: unknown): v is string => typeof v === 'string' && HHMM.test(v);

/**
 * The daily contract settles at 17:30 IST.
 *
 * A strategy that enters before it holds today's contract, so its exit has to
 * come before it too: an exit at 18:00 closes a position Delta already settled.
 * One that enters at or after it holds tomorrow's contract, so it may run
 * through the night to any time before the next day's 17:30.
 */
export const SETTLEMENT = '17:30';

/** Minutes after the settlement that Delta auctions the new contract, rather than trading it. */
export const LAUNCH_AUCTION_MIN = 5;

/**
 * Check a config before it is stored, and say what is wrong in words.
 *
 * Returns the problems rather than throwing, because the screen shows all of
 * them at once and a form that reveals its objections one at a time is a form
 * people give up on.
 */
export function validateConfig(c: Partial<StrategyConfig>): string[] {
  const bad: string[] = [];
  const entryOk = isHhmm(c.entryTime);
  const exitOk = isHhmm(c.exitTime);
  if (!entryOk) bad.push('Entry time must be a time of day, like 5:30 AM.');
  if (!exitOk) bad.push('Exit time must be a time of day, like 5:29 PM.');
  if (entryOk && exitOk) {
    /*
     * Measured forward from the entry, not against the clock, so that an exit
     * earlier in the day than the entry means "tomorrow morning" rather than
     * "impossible". What actually bounds the window is the settlement: whatever
     * was sold has to be bought back before the contract expires.
     */
    const entry = minutesOf(c.entryTime!);
    const span = minutesForward(entry, minutesOf(c.exitTime!));
    if (span === 0) {
      bad.push(`Exit (${time12(c.exitTime!)}) cannot be the same time as entry.`);
    } else if (span >= minutesToSettlement(entry)) {
      bad.push(`Exit (${time12(c.exitTime!)}) comes after the 5:30 PM settlement that ends the contract `
        + `entered at ${time12(c.entryTime!)}. The last exit is 5:29 PM.`);
    }
  }
  if (c.strikeRule !== undefined
      && c.strikeRule !== 'premium' && c.strikeRule !== 'strict' && c.strikeRule !== 'oiWall'
      && c.strikeRule !== 'delta' && c.strikeRule !== 'distance' && c.strikeRule !== 'sigma') {
    bad.push('The strike rule must be "premium", "strict", "delta", "distance" or "sigma".');
  }
  // Each is read only under its own rule, so only checked there: a number left over from another rule is not a mistake.
  if (c.strikeRule === 'delta') {
    const d = deltaProblem(c.delta);
    if (d) bad.push(d);
  }
  if (c.strikeRule === 'distance') {
    const d = distanceProblem(c.distance);
    if (d) bad.push(d);
  }
  if (c.strikeRule === 'sigma') {
    const d = sigmaProblem(c.sigma);
    if (d) bad.push(d);
  }
  if (c.strikeRule === 'strict'
      && (!Number.isInteger(c.strikeStep) || Math.abs(c.strikeStep ?? Infinity) > MAX_STRIKE_STEP)) {
    bad.push(`Pick a strike between ITM ${MAX_STRIKE_STEP} and OTM ${MAX_STRIKE_STEP}, or at the money.`);
  }
  const p = c.premium;
  if (!p || (p.mode !== 'atLeast' && p.mode !== 'atMost')) {
    bad.push('Premium rule must be "at least" or "at most".');
  } else if (!(p.usd > 0) || p.usd > 10_000) {
    bad.push('Premium must be a positive number of dollars.');
  } else {
    const f = premiumFallbackProblem(p);
    if (f) bad.push(f);
    bad.push(...minOtmProblems(p));
  }
  // Both fields are always kept, whichever mode reads them, so both are checked.
  if (!(typeof c.takeProfitPct === 'number') || c.takeProfitPct < 0 || c.takeProfitPct > MAX_TARGET_PCT) {
    bad.push('Take profit must be between 0 and 99% of the credit.');
  }
  if (!(typeof c.stopLossPct === 'number') || c.stopLossPct < 0 || c.stopLossPct > MAX_STOP_PCT) {
    bad.push('Stop loss must be between 0 and 2000% of the credit.');
  }
  for (const leg of ['target', 'stop'] as const) {
    const mode = leg === 'target' ? c.targetMode : c.stopMode;
    const points = leg === 'target' ? c.takeProfitPoints : c.stopLossPoints;
    const at = leg === 'target' ? c.takeProfitAt : c.stopLossAt;
    const steps = leg === 'target' ? c.targetSteps : c.stopSteps;
    const value = mode === 'points' ? points : mode === 'price' ? at : (leg === 'target' ? c.takeProfitPct : c.stopLossPct);
    // The percentage itself was checked just above; only a mode, points and steps are new here.
    const found = exitRuleProblems(leg, { mode, value: value ?? 0, steps }, c.entryTime, c.exitTime)
      .filter((m) => !/^(Take profit|Stop loss) must be between/.test(m));
    bad.push(...found);
  }
  if (!Number.isInteger(c.lots) || (c.lots ?? 0) < 1) bad.push('Lots must be a whole number, at least 1.');
  if (c.entryPrice !== 'now' && c.entryPrice !== 'offer' && c.entryPrice !== 'set') {
    bad.push('Entry price must be "now", "offer" or "set".');
  }
  if (c.entryPrice === 'set' && !((c.entryLimit ?? 0) > 0)) {
    bad.push('A set entry needs a price above zero.');
  }
  if (!Number.isInteger(c.crossAfterSec) || (c.crossAfterSec ?? -1) < 0 || (c.crossAfterSec ?? 0) > 600) {
    bad.push('Cross-after must be a whole number of seconds from 0 to 600.');
  }
  if (c.maxCrossSpreadPct !== undefined
      && (!(typeof c.maxCrossSpreadPct === 'number') || !(c.maxCrossSpreadPct > 0) || c.maxCrossSpreadPct > 1)) {
    bad.push('The spread limit for selling at the bid must be between 1% and 100%.');
  }
  if (c.minPremiumUsd !== null && c.minPremiumUsd !== undefined
    && (typeof c.minPremiumUsd !== 'number' || !(c.minPremiumUsd >= 0.1) || c.minPremiumUsd > 10_000)) {
    bad.push('The minimum premium must be at least $0.10, or left empty for the desk\'s $5.');
  }
  if (entryOk && minutesOf(c.entryTime!) >= minutesOf(SETTLEMENT) && minutesOf(c.entryTime!) < minutesOf(SETTLEMENT) + LAUNCH_AUCTION_MIN) {
    bad.push(`Delta runs a launch auction for the new contract from 5:30 to 5:35 PM; an entry at ${time12(c.entryTime!)} `
      + 'would be sent into it. Enter at 5:35 PM or later.');
  }
  if (c.legs !== 'CE' && c.legs !== 'PE' && c.legs !== 'both') bad.push('Legs must be CE, PE or both.');
  if (c.graceMin !== undefined
    && (!Number.isInteger(c.graceMin) || c.graceMin < GRACE_MIN_MIN || c.graceMin > GRACE_MIN_MAX)) {
    bad.push(`The late-entry window must be a whole number of minutes from ${GRACE_MIN_MIN} to ${GRACE_MIN_MAX}.`);
  }
  if (!Array.isArray(c.weekdays) || c.weekdays.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
    bad.push('Days must be whole numbers from 0 (Sunday) to 6 (Saturday).');
  } else if (c.weekdays.length === 0) {
    bad.push('Pick at least one day, or the strategy can never run.');
  }
  if (c.trigger !== undefined && c.trigger !== 'time' && c.trigger !== 'signal') bad.push('The trigger must be a time or a signal.');
  if (c.trigger === 'signal') bad.push(...signalRuleProblems(c.signal));
  // Blocks are a signal strategy's: the clock enters once, at one time, under one rule.
  if (c.trigger === 'signal') bad.push(...strikeBlockProblems(c.strikeBlocks, c.entryTime, c.exitTime));
  else if (Array.isArray(c.strikeBlocks) && c.strikeBlocks.length > 0) {
    bad.push('Strike blocks are for a signal strategy: a clock strategy enters once, under one rule.');
  }
  // By volatility it replaces one number -- the delta's -- so the rule must be by delta, one rule all window, and sold.
  if (c.trigger === 'signal' && c.signal?.deltaByVol?.on) {
    if (c.strikeRule !== 'delta') bad.push('Delta by volatility needs the strike picked by delta.');
    if (Array.isArray(c.strikeBlocks) && c.strikeBlocks.length > 0) bad.push('Delta by volatility sets the delta for the whole window: remove the strike blocks, or switch it off.');
  }
  // By volatility it replaces one number -- the option SL's per cent -- for the whole trade, so: a per cent, no timetable, sold.
  if (c.trigger === 'signal' && c.signal?.slByVol?.on) {
    if ((c.stopMode ?? 'pct') !== 'pct') bad.push('SL by volatility sets the option SL as a per cent of the premium: set the SL by %.');
    if (Array.isArray(c.stopSteps) && c.stopSteps.length > 0) bad.push('SL by volatility holds one SL a trade, set at its signal: remove the SL time steps, or switch it off.');
    // One reading a signal: a trade is never "low" for its delta and "high" for its SL.
    if (c.signal.deltaByVol?.on && c.signal.deltaByVol.by !== c.signal.slByVol.by) bad.push('The SL and the delta by volatility read one source: pick the same for both.');
  }
  if (c.liveOrders !== undefined && typeof c.liveOrders !== 'boolean') bad.push('Live orders must be on or off.');
  bad.push(...noEntryProblems(c.noEntry, c.entryTime, c.exitTime, c.trigger === 'signal'));
  // The perp's SL left out: the option's own stop is then the trade's only stop, so it must be there.
  if (c.trigger === 'signal' && c.signal?.skipPerpSl === true && actionOf(c.signal) === 'sell') {
    // A stop by the clock or by volatility is a stop as well: some level of it is always in force.
    const stop = exitRules(c as StrategyConfig).stop;
    if (!(stop.value > 0) && !stop.steps.some((x) => x.value > 0) && !c.signal.slByVol?.on) bad.push(SKIP_SL_NEEDS_STOP);
  }
  return bad;
}
/** The words a save is refused in when the perp's SL is left out with no option stop (the form says the same). */
export const SKIP_SL_NEEDS_STOP = 'With the perp SL skipped, the option stop is the only stop: set one, or keep the perp SL.';

/** What is wrong with a signal rule, in words: an empty list when nothing is. */
export function signalRuleProblems(r: Partial<SignalRule> | undefined): string[] {
  if (!r) return ['A signal strategy needs its signals: the way, the timeframe and at least one method.'];
  const bad: string[] = [];
  if (r.mode !== 'mtf' && r.mode !== 'single') bad.push('Pick with the timeframe chain or without it.');
  if (r.mode === 'single') {
    const tfs = Array.isArray(r.tfs) && r.tfs.length ? r.tfs : [r.tf];
    if (tfs.some((t) => !SIGNAL_TFS.includes(t as SignalTf))) bad.push(`Pick a timeframe: ${SIGNAL_TFS.join(', ')}.`);
  }
  const ids = new Set(METHODS.map((m) => m.id));
  if (!Array.isArray(r.methods) || r.methods.length === 0) bad.push('Pick at least one method whose signals to take.');
  else if (r.methods.some((m) => !ids.has(m))) bad.push(`No such method: ${r.methods.filter((m) => !ids.has(m)).join(', ')}.`);
  if (r.target !== 'tp1' && r.target !== 'tp2' && r.target !== 'tp3') bad.push('The target must be TGT1, TGT2 or TGT3.');
  if (r.enterOn !== undefined && r.enterOn !== 'zone' && r.enterOn !== 'signal') bad.push('Enter at the entry zone or at the signal.');
  // This desk only sells options (owner, 21 Oct 2026: "SELL only -- no BUY choice"): a rule to buy is not taken.
  if (r.action !== undefined && r.action !== 'sell') bad.push(SELL_ONLY_RULE);
  for (const k of ['skipPerpSl', 'skipPerpTgt'] as const) if (r[k] !== undefined && typeof r[k] !== 'boolean') bad.push('Skip perp SL and Skip perp TGT are on or off.');
  if (r.sides !== undefined) {
    if (r.sides === null || typeof r.sides !== 'object' || Array.isArray(r.sides)
      || (['ce', 'pe'] as const).some((k) => r.sides![k] !== undefined && typeof r.sides![k] !== 'boolean')) bad.push('The CE side and the PE side are each on or off.');
    else if (r.sides.ce === false && r.sides.pe === false) bad.push(SIDES_BOTH_OFF);
  }
  bad.push(...autoMethodsProblems(r.autoMethods));
  bad.push(...deltaByVolProblems(r.deltaByVol));
  bad.push(...slByVolProblems(r.slByVol));
  if (!Number.isInteger(r.maxOpen) || (r.maxOpen ?? 0) < 1 || (r.maxOpen ?? 0) > MAX_SIGNAL_OPEN) {
    bad.push(`At most 1 to ${MAX_SIGNAL_OPEN} of its trades open at once.`);
  }
  // The distance filters -- a least and a most for the SL and for the TGT -- each a number of points per timeframe, held to the same rules.
  for (const [by, a, name] of [[r.minSlPts, 'an', 'SL'], [r.minTgtPts, 'a', 'TGT'], [r.maxSlPts, 'an', 'SL maximum'], [r.maxTgtPts, 'a', 'TGT maximum']] as const) {
    if (by === undefined || by === null) continue;
    if (typeof by !== 'object' || Array.isArray(by)) { bad.push(`The ${name} distances must be given per timeframe.`); continue; }
    for (const [tf, v] of Object.entries(by)) {
      if (tf !== CHAIN_PTS && !SIGNAL_TFS.includes(tf as SignalTf)) bad.push(`No such timeframe for ${a} ${name} distance: ${tf}.`);
      else if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > MAX_SL_PTS) {
        bad.push(`The ${name} distance ${ptsWhere(tf)} must be from 0 to ${MAX_SL_PTS.toLocaleString('en-US')} points.`);
      }
    }
  }
  // The minimum score (10 Nov 2026): per timeframe, or under `chain`, a whole number from 0 (off) to 100.
  bad.push(...minScoreProblems(r.minScore));
  // A maximum under its own minimum takes no signal at all: said, rather than saved as a strategy that never trades.
  for (const [lo, hi, name] of [[r.minSlPts, r.maxSlPts, 'SL'], [r.minTgtPts, r.maxTgtPts, 'TGT']] as const) {
    if (!lo || !hi || typeof lo !== 'object' || typeof hi !== 'object') continue;
    for (const tf of [...SIGNAL_TFS, CHAIN_PTS] as PtsKey[]) {
      const least = lo[tf], most = hi[tf];
      if (typeof least === 'number' && typeof most === 'number' && least > 0 && most > 0 && most < least) {
        bad.push(`The ${name} maximum ${ptsWhere(tf)} (${most}) is under its minimum (${least}): no signal could pass both.`);
      }
    }
  }
  return bad;
}

/** A rule's minimum score: per timeframe (or `chain`), each a whole number from 0 to `MAX_SCORE`. The form says the same words. */
export function minScoreProblems(by: unknown): string[] {
  if (by === undefined || by === null) return [];
  if (typeof by !== 'object' || Array.isArray(by)) return ['The minimum score must be given per timeframe.'];
  const bad: string[] = [];
  for (const [tf, v] of Object.entries(by)) {
    if (tf !== CHAIN_PTS && !SIGNAL_TFS.includes(tf as SignalTf)) bad.push(`No such timeframe for a minimum score: ${tf}.`);
    else if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > MAX_SCORE) bad.push(`The minimum score ${ptsWhere(tf)} must be a whole number from 0 to ${MAX_SCORE}.`);
  }
  return bad;
}

/**
 * Why a premium fallback is not usable, or null. Shared with the form, word
 * for word, through the browser's copy of this rule.
 */
export function premiumFallbackProblem(p: Pick<PremiumRule, 'mode' | 'usd' | 'fallbackUsd'>): string | null {
  const f = p.fallbackUsd;
  if (f === null || f === undefined) return null;
  if (typeof f !== 'number' || !(f > 0) || f > 10_000) return 'The fallback premium must be a positive number of dollars.';
  if (p.mode === 'atMost' && !(f > p.usd)) {
    return `The fallback must be above $${p.usd}: it is tried when nothing is at or below $${p.usd}.`;
  }
  if (p.mode === 'atLeast' && !(f < p.usd)) {
    return `The fallback must be below $${p.usd}: it is tried when nothing pays $${p.usd}.`;
  }
  return null;
}

/**
 * What is wrong with a premium rule's distance condition and its else strike,
 * in words. Shared with the form, word for word. Both are out of the money, 1
 * to 20: a premium rule never sells at or in the money, and nor does its else.
 */
export function minOtmProblems(p: { minOtm?: unknown; elseOtm?: unknown }): string[] {
  const m = p.minOtm;
  if (m === null || m === undefined) return [];
  const otm = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_STRIKE_STEP;
  const bad: string[] = [];
  if (!otm(m)) bad.push(`The nearest strike a premium rule may sell must be OTM 1 to OTM ${MAX_STRIKE_STEP}, or switched off.`);
  if (p.elseOtm !== null && p.elseOtm !== undefined && !otm(p.elseOtm)) {
    bad.push(`The else strike must be OTM 1 to OTM ${MAX_STRIKE_STEP}.`);
  }
  return bad;
}

/** "05:30" -> 330. Times are IST throughout; the desk never uses another one. */
export function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(':');
  return Number(h) * 60 + Number(m);
}

/**
 * Minutes forward from one time of day to another, round midnight if it has to.
 * Zero when they are the same time.
 *
 * Every rule about a strategy's day is measured this way, from the entry
 * onwards, so that a window running past midnight -- enter 11:30 PM, exit
 * 5:30 AM -- is the same arithmetic as one inside a single day rather than a
 * special case some checks remember and others forget.
 */
export function minutesForward(fromMinute: number, toMinute: number): number {
  return (((toMinute - fromMinute) % 1440) + 1440) % 1440;
}

/**
 * Minutes from an entry to the settlement that ends the contract it holds.
 *
 * An entry exactly at 17:30 is selling the next day's contract, so its
 * settlement is a full day away rather than zero minutes away.
 */
export function minutesToSettlement(entryMinute: number): number {
  return minutesForward(entryMinute, minutesOf(SETTLEMENT)) || 1440;
}

/** 330 -> "05:30". */
export function hhmmOf(minutes: number): string {
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/**
 * "17:29" -> "5:29 PM", for anything a person reads.
 *
 * Stored and sent as 24-hour, because "5:30" alone is two different moments;
 * shown as 12-hour with AM or PM, because that is how the time is read.
 */
export function time12(hhmm: string): string {
  if (!HHMM.test(hhmm)) return hhmm;
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}
