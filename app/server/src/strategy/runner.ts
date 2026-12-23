import { liveChain, WHOLE_BOARD } from '../market/chain.js';
import { DISTANCE_DELTA_KEY, distanceReadings, distanceRuleOn, parseDistanceDelta, sideReadings } from './distance-delta.js';
import { DISTANCE_SKIP_KEY, distanceSkipWhy, parseDistanceSkip, skipRowAt } from './distance-skip.js';
import { BTC_LEVEL_DELTA_KEY, btcHighAt, btcLevelPick, parseBtcLevelDelta } from './btc-level-delta.js';
import { WEEKEND_DELTA_KEY, parseWeekendDelta, weekendDeltaAt } from './weekend-delta.js';
import { WEEKDAY_LOTS_KEY, parseWeekdayLots, weekdayLotsAt } from './weekday-lots.js';
import { CLUSTER_LOTS_KEY, ClusterLog, clusterLotsFor, clusterMarginWhy, parseClusterLots } from './cluster-lots.js';
import { FLOW_SKIP_KEY, flowReading, flowSkipHours, flowSkipWhy, parseFlowSkip } from './flow-skip.js';
import { TREND_GUARD_KEY, parseTrendGuard, trendGuardHours, trendGuardWhy } from './trend-guard.js';
import { saleLeverageWords } from './leverage-price.js';
import { WIPE_SKIP_KEY, parseWipeSkip, wipeSkipHours, wipeSkipWhy } from './wipe-skip.js';
import { scoreLegs } from '../domain/score.js';
import { wallWithinEm } from '../http/routes/desk.routes.js';
import { runAsDesk, tradingService, tradingServiceFor, tradingServices, type TradingService } from '../trading/service.js';
import { noteError } from '../observability/errors.js';
import { DELTA_ORDERS_PER_CONTRACT, isPassedOver, strikeLimitOf } from '../trading/contract-restrictions.js';
import { StrategyStore } from './store.js';
import { entryDue, entrySlotDate, entryWindowEnd, exitMomentFor, graceOf, istMinutes, istWeekday, openedAtOf } from './schedule.js';
import { describeSelection, elseWords, ruleWords, selectLegs, type Candidate } from './select.js';
import { accountSetting, groupSetting } from '../db/settings.js';
import { groupBlock, groupLimitsOf, groupOwnOf } from './group-limits.js';
import { CAP_SWAP_KEY, capSwapOf, pickCapSwap, SIGNAL_SWAP_KEY, signalSwapOf, signalSwapPctAt, type CapSwap, type SwapCandidate, DEFAULT_CONFIG, GLOBAL_MAX_OPEN_KEY, MOMENTUM_GUARD_KEY, marketGuardWhy, bidGuardWhy, momentumGuardOf, REENTRY_KEY, reentryOf, reentryOpenAt, SIDE_MAX_KEYS, STRIKE_FIXED_KEY, STRIKE_FULL_KEY, STRIKE_MAX_KEY, ZONE_FRESH_KEY, zoneFreshOf, actionOf, strikeFixedOf, strikeFullOf, strikeMaxOf, strikeMostOf, strikeRuleWords, sideCaps, sideMaxOf, entersOn, exitAsk, exitRules, exitValueAt, globalMaxOpenOf, legOfSignal, sideOn, maxSlPtsFor, maxTgtPtsFor, minScoreFor, minSlPtsFor, minTgtPtsFor, minutesForward, minutesOf, noEntryWindowAt, noEntryWords, signalMatches, strikePickAt, time12, volSourceOf, type Strategy } from './types.js';
import { TF_SEC, type MethodRead, type Tf } from '../entry/types.js';
import type { SetupFill } from '../entry/paper.js';
import type { OptionExit } from '../trading/option-exit.js';
import { METHODS } from '../entry/methods.js';
import { lastPerp } from '../market/flow.js';
import { perpAtMinutes } from '../market/perp-minute.js';
import { atmIvAt } from '../market/atm-iv.js';
import { missedEntryAlert, runAlertFor, signalRefusedAlert, type Alert, type AlertContext } from '../notify/messages.js';
import { StrategyExitStepper, TARGET_STEP_QUOTA_PCT, STOP_STEP_QUOTA_PCT } from './exit-steps.js';
import { quotaSafeFromEnv } from '../trading/engine.js';
import { DEFAULT_LEVERAGE, stopHeldWords, stopRoomInside } from '../trading/order-plan.js';
import { closePriceOf, fundsRequiredPerContract, liquidationRoom } from '../trading/margin.js';
import { cachedQuote } from '../market/delta.js';
import { volLevelNow, type VolBy, type VolLevel } from '../report/signal-backtest.js';

/** `DESK_QUOTA_SAFE` (2 Dec 2026): read at start, as the engine reads it; a restart applies a change. */
const QUOTA_SAFE = quotaSafeFromEnv(process.env.DESK_QUOTA_SAFE);

/** A level in the words the desk's history says it in. */
const LEVEL_WORDS: Record<VolLevel, string> = { low: 'low', medium: 'normal', high: 'high' };
const BY_WORDS: Record<VolBy, string> = { atr: 'ATR 2h', iv: 'ATM IV' };

/**
 * The loop that turns a due strategy into orders.
 *
 * Everything it decides is decided elsewhere, on purpose. `schedule.ts` says
 * whether today is a day, `select.ts` says which legs and how many lots, and
 * both are pure and tested by hand. This file is the part that cannot be pure:
 * it reads a clock, reads the board, and sends orders. So it is kept as thin as
 * a thing can be, and every judgement in it is delegated.
 *
 * THE FOUR DECISIONS, and what each one does:
 *
 *   Which board.       The live chain for the nearest expiry. If the feed is
 *                      down or the snapshot is not the daily contract, the day
 *                      is skipped and said so -- entering off a stale board is
 *                      how a strike gets chosen against a price that has moved.
 *
 *   Partial fill.      Keep it. If one leg is placed and the other is refused,
 *                      the filled leg stands and the run is logged one-sided.
 *                      Closing it immediately would pay the spread twice to
 *                      undo a position the gates were happy with.
 *
 *   The exit.          Market, reduce-only, through the same closeNow the
 *                      button uses. A limit that does not fill leaves a
 *                      position running into settlement, which is the one
 *                      outcome the exit exists to prevent.
 *
 *   A refusal.         The day is spent on the first answer. If the rules turn
 *                      the board down, or no leg can be placed, the run is
 *                      recorded and Telegram is told why. Only a board that
 *                      cannot be read at all is retried, every tick, until the
 *                      grace window closes -- and if it closes with nothing
 *                      tried, that is an alert too.
 *
 * The day is claimed BEFORE any order is sent. A claim that is never followed
 * by a fill loses a day; an order sent before the claim can be sent twice.
 */

/** Often enough that the grace window has many chances; rarely enough to be dull. */
const TICK_MS = 20_000;
/**
 * A swap is optional work (20 Nov 2026): 1,275 of them between 10:18 and 14:25, each a buy-back and a sale, came in
 * bursts at the half-hour signals and took the logins to 86-97% of Delta's five-minute quota -- 105 refusals, a stop's
 * cancel among them, an entry's fill heard seven minutes late. At or past this share of its login's quota an account
 * makes no swap: at the cap the signal is skipped, as with no sale far enough; under it, sold as ever.
 */
export const SWAP_QUOTA_PCT = 70;
/** How old the board's price of an open sale may be for it to be weighed for a buy-back at the cap (`makeRoom`). */
const CAP_SWAP_QUOTE_FRESH_MS = 30_000;
/**
 * A fill the graders report this long after it printed is not entered: the candle grader can report one a
 * minute or more late, when the tape was down, and a late option entry is a different trade.
 *
 * This is the 5m signal's limit, and the least any signal has. A longer timeframe's is longer
 * (`zoneFillFreshMs`).
 */
export const ZONE_FILL_FRESH_MS = 90_000;
/**
 * How late a zone fill may be entered, by the signal's timeframe (13 Oct 2026). One 90 seconds for all of
 * them dropped the wrong ones: at 9:30 PM on 11 Oct every timeframe's candle closed together, sixty orders
 * waited their turn, and the 25 signals still waiting at 90 seconds -- seventeen 4h and eight 2h -- were
 * written off as "too late", though a 4h signal's stop is hundreds of points off and a minute and a half
 * moves the perp a small part of that.
 *
 * So the limit grows with the timeframe as the perp's reach does -- with the square root of the time, from
 * the 5m signal's 90 seconds, to the half minute: the same share of the signal's own distance, whichever
 * timeframe it is. Capped at ten minutes: past that the option board has moved on, whatever the perp did.
 */
const ZONE_FILL_FRESH_BY_TF: Partial<Record<Tf, number>> = {
  '10m': 120_000, '15m': 150_000, '30m': 210_000, '1h': 300_000, '2h': 450_000, '4h': 600_000,
};
/** The longest a zone fill of this timeframe's signal may have waited and still be entered (ms): the desk's default. */
export const zoneFillFreshMs = (tf: Tf): number => ZONE_FILL_FRESH_BY_TF[tf] ?? ZONE_FILL_FRESH_MS;
/**
 * The same, as the account has set it (28 Oct 2026, `ZONE_FRESH_KEY`, on the strategies card): read at each signal, so a
 * change on the screen counts from the next one; a time frame the setting has no figure for keeps the default.
 */
export function zoneFreshFor(raw: string | null | undefined, tf: Tf): number {
  const set = zoneFreshOf(raw) as Partial<Record<Tf, number>>;
  const s = set[tf];
  return s === undefined ? zoneFillFreshMs(tf) : s * 1_000;
}
/** A signal strategy's entry rests at most this long; whatever is still unfilled then is cancelled. */
export const SIGNAL_ENTRY_MS = 5 * 60_000;

/** One signal's identity: the same as the paper log's -- method, way, timeframe, direction, the trigger bar. */
export const signalKeyOf = (r: Pick<MethodRead, 'id' | 'mode' | 'tf' | 'dir' | 'triggerTime'>) =>
  `${r.id}|${r.mode}|${r.tf}|${r.dir === 'long' ? 1 : -1}|${r.triggerTime ?? 0}`;

/** The option board a signal is traded on: the daily contract's strikes, priced, and where BTC is. */
export type SignalBoard = { live: boolean; isDaily: boolean; expiry: string; expiryTs: number; spot: number | null; candidates: Candidate[] };

/** The live board, read the way the clock's entries read it. */
async function liveSignalBoard(): Promise<SignalBoard | null> {
  const snap = await liveChain(WHOLE_BOARD).catch(() => null);
  if (!snap) return null;
  return {
    live: snap.live, isDaily: snap.isDaily, expiry: snap.expiry, expiryTs: snap.expiryTs, spot: snap.spot,
    candidates: scoreLegs(snap).map((l) => ({
      cp: l.cp, strike: l.strike, sellPrice: l.sellPrice, pOtm: l.pOtm,
      moneyness: l.moneyness, ask: l.ask, oi: l.oi, emBuffer: l.emBuffer, delta: l.delta, bidSize: l.bidSize,
    })),
  };
}

/**
 * The board's strikes less the contracts the exchange will not take a sale of just now (`contract-restrictions.ts`,
 * 19 Oct 2026): reduce-only, or holding as many of the account's orders as it allows. A strike Delta refused a sale of
 * is passed over, and the pick goes to the next one out.
 */
export const sellable = (expiry: string, cs: readonly Candidate[], now = Date.now()): Candidate[] =>
  cs.filter((c) => !isPassedOver(`${c.cp}-BTC-${c.strike}-${expiry}`, now));

/** Whether `now` is inside a signal strategy's window: one of its days, from its entry time to its exit time (IST). */
export function inSignalWindow(s: Strategy, nowMs: number): boolean {
  if (!s.config.weekdays.includes(istWeekday(nowMs))) return false;
  const from = minutesOf(s.config.entryTime);
  return minutesForward(from, istMinutes(nowMs)) < minutesForward(from, minutesOf(s.config.exitTime));
}

/** Hours from `nowMs` to a contract's settlement (`expiryTs`, epoch seconds): what a distance rule that shrinks with time reads. */
const hoursLeft = (expiryTs: number, nowMs: number): number => (expiryTs * 1_000 - nowMs) / 3_600_000;

/** The perp's last trade, when fresh: what a signal entered at, for the labels. */
function perpNow(): number | null {
  const l = lastPerp();
  return l && Date.now() - l.at <= 15_000 ? l.price : null;
}

/**
 * The perp's price `minutes` before `at` (an hour unless said): its average in that minute, else its mark then
 * (`perpAtMinutes`); null if neither was kept.
 */
async function perpHourBefore(at: number, minutes = 60): Promise<number | null> {
  const minute = Math.floor((at - minutes * 60_000) / 60_000) * 60_000;
  return (await perpAtMinutes([minute]).catch(() => new Map<number, number>())).get(minute) ?? null;
}
/**
 * The perp now, an hour ago, and the rise between: what the momentum guard reads, for the strategies card -- and 15
 * minutes ago (21 Nov 2026), null when not kept. Null when the perp now or an hour ago is unknown.
 */
export async function perpRiseNow(at = Date.now()): Promise<{ perp: number; hourAgo: number; rise: number; quarterAgo: number | null } | null> {
  const perp = perpNow();
  if (perp === null) return null;
  // Both minutes in one read: the card asks often.
  const m60 = Math.floor((at - 3_600_000) / 60_000) * 60_000, m15 = Math.floor((at - 900_000) / 60_000) * 60_000;
  const got = await perpAtMinutes([m60, m15]).catch(() => new Map<number, number>());
  const hourAgo = got.get(m60) ?? null;
  return hourAgo === null ? null : { perp, hourAgo, rise: perp - hourAgo, quarterAgo: got.get(m15) ?? null };
}

/** One signal's turn in one account's line. */
type SignalTurn = { tfSec: number; seq: number; run: () => Promise<void>; done: () => void; failed: (e: unknown) => void };
/** One account's line of signals, and whether one of them is being traded right now. */
type SignalLane = { waiting: SignalTurn[]; busy: boolean };
/** A re-entry being taken: the trade's `reentry` (engine.ts), and which of the `entries` its exit opens this is. */
type Reentered = { of: string; n: number; after: 'stop' | 'target'; chain: number; entry: number; entries: number };
/** Whose line a desk's signals wait in: its account's -- one line for the desk that has no account. */
const laneKeyOf = (desk: TradingService): number => desk.accountId ?? 0;
/** The order of a line: the longer timeframe first; on the same one, the one that came first. */
export const goesBefore = (a: Pick<SignalTurn, 'tfSec' | 'seq'>, b: Pick<SignalTurn, 'tfSec' | 'seq'>): boolean =>
  a.tfSec !== b.tfSec ? a.tfSec > b.tfSec : a.seq < b.seq;

/** How long a read of the groups' strategies answers: a strategy moved between groups counts in its new one after this. */
const GROUP_MEMBERS_MS = 5_000;

export class StrategyRunner {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  /** Strategy and day pairs already told about a missed entry, so it is said once. */
  private readonly missedAlerted = new Set<string>();
  private readonly exitStepper: StrategyExitStepper;
  /** Each group's name and strategies, read at most every `GROUP_MEMBERS_MS`: a group's limits count its own trades. */
  private members: { at: number; byGroup: Map<string, { name: string; ids: Set<string> }> } | null = null;

  constructor(
    private readonly store: StrategyStore,
    private readonly now: () => number = Date.now,
    /** The board a signal is traded on: the live one, or a test's. */
    private readonly signalBoard: () => Promise<SignalBoard | null> = liveSignalBoard,
    /** The perp's last trade, when fresh: the tape's, or a test's. */
    private readonly perp: () => number | null = perpNow,
    /** How volatile it is now, for a strategy that sets its delta by it: the backtest's own reading, or a test's. */
    private readonly volLevel: (by: VolBy, at: number) => Promise<VolLevel | null> = volLevelNow,
    /** The perp an hour (or `minutes`) before a moment, for the momentum guard: the desk's minutes, or a test's. */
    private readonly perpHourAgo: (at: number, minutes?: number) => Promise<number | null> = perpHourBefore,
    /** ATM IV at a moment, for the IV spike guard: the desk's one-minute board, or a test's. */
    private readonly atmIv: (at: number) => Promise<number | null> = atmIvAt,
  ) {
    /*
     * Time-based exits: at each step's time, the target or stop of every open
     * trade this strategy placed moves to the step's value -- through the same
     * call the Edit exits sheet makes, so the book is reconciled the same way.
     */
    this.exitStepper = new StrategyExitStepper({
      openTrades: async (id) => (await tradingService().openTrades()).filter((t) => t.plan.strategyId === id),
      move: (tradeId, ask, stage) => tradingService().updateExits(tradeId, ask, stage),
      // On the trade's own journal, for its timeline on the phone: the day's steps once, each move as it lands.
      note: (tradeId, note) => tradingService().noteExitStep(tradeId, note),
      // The stop first, the target second (21 Oct 2026): a target's step waits while Delta's quota is kept for stops.
      stopsFirst: (s) => (tradingServiceFor(s.accountId ?? null)?.quotaUsedPct() ?? 0) >= TARGET_STEP_QUOTA_PCT,
      // A stop's step that widens it waits too while the quota is past the stops' line (2 Dec 2026), with DESK_QUOTA_SAFE=on.
      holdWideningStops: (s) => QUOTA_SAFE && (tradingServiceFor(s.accountId ?? null)?.quotaUsedPct() ?? 0) >= STOP_STEP_QUOTA_PCT,
      // A session square-off on the account: its steps stand aside until it is done (22 Nov 2026).
      paused: (s) => tradingServiceFor(s.accountId ?? null)?.isSquaringOff() ?? false,
      // Not told on Telegram (owner, 14 Oct 2026: "dynamic tgt telegram alert vena, romba varuthu"): a step moves
      // every open trade at once -- 55 messages at 11:30 that morning -- and each move is on the trade's timeline.
      now: this.now,
    });
  }

  start(): void {
    this.timer ??= setInterval(() => { void this.tick(); }, TICK_MS);
    // Unref so the loop never holds the process open on its own.
    this.timer?.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** True when the desk is allowed to act without being asked. */
  private armed(): boolean {
    return tradingService().settings.get('scheduler_enabled') === '1';
  }

  async tick(): Promise<void> {
    if (this.ticking) return;            // a slow exchange must not stack ticks
    this.ticking = true;
    try {
      if (!this.armed()) return;
      for (const s of await this.store.recent()) {
        // Each strategy on its own account's desk (5 Oct 2026: every active account trades at once). One whose
        // account is switched off has no desk: nothing is entered for it, and it holds nothing to exit.
        const desk = tradingServiceFor(s.accountId);
        if (!desk) continue;
        await runAsDesk(desk, async () => {
          await this.considerExit(s).catch((e) => this.note(s, 'exit', e));
          await this.considerEntry(s).catch((e) => this.note(s, 'entry', e));
          await this.exitStepper.consider(s).catch((e) => this.note(s, 'exit step', e));
        });
      }
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Tell the phone, if Telegram is set up and alerts are switched on. Never
   * allowed to stop a run: a message that cannot be sent is not a reason to
   * stop trading, and a message somebody silenced is not a reason either.
   */
  private alert(make: (ctx: AlertContext) => Alert | null): void {
    try {
      const svc = tradingService();
      if (!svc.alertsOn) return;
      const a = make({ mode: svc.mode });
      if (a) svc.notifier?.notify(a);
    } catch (e) {
      noteError({
        source: 'trading',
        level: 'warn',
        message: `telegram alert not sent: ${(e as Error).message}`,
        where: 'strategy/runner',
        context: {},
      });
    }
  }

  /**
   * The entry window closed and nothing was tried. Said once a day per
   * strategy, and only while that day is still running: after the exit time
   * there is nothing left to act on.
   */
  private async warnIfMissed(s: Strategy, because: string, now: number, day: string): Promise<void> {
    // "too late" is only said while the slot's own window is still running --
    // after that the reason is "waiting" -- so there is nothing more to check.
    if (!because.startsWith('too late')) return;
    if (await this.store.lastRunDate(s.id) === day) return;
    const key = `${s.id}:${day}`;
    if (this.missedAlerted.has(key)) return;
    this.missedAlerted.add(key);
    this.alert((ctx) => missedEntryAlert(s.name, time12(s.config.entryTime), graceOf(s), now, ctx));
  }

  private note(s: Strategy, what: string, e: unknown): void {
    noteError({
      source: 'trading',
      level: 'warn',
      message: `strategy ${s.id} ${what} failed: ${(e as Error).message}`,
      where: 'strategy/runner',
      context: { strategyId: s.id },
    });
  }

  /**
   * Close whatever this strategy opened once that position's own exit time has
   * passed -- the first exit time after the position opened, so editing the
   * strategy's entry time never closes a position that is already on.
   */
  private async considerExit(s: Strategy): Promise<void> {
    const svc = tradingService();
    const now = this.now();
    const open = (await svc.openTrades()).filter((t) => t.plan.strategyId === s.id && t.state.position !== 0);
    const due = open.filter((t) => now >= exitMomentFor(s.config.exitTime, openedAtOf(t, now)));
    if (!due.length) return;
    for (const t of due) {
      // Said on the close, so the exit alert and the screens say why: not "manual exit".
      await svc.close(t.state.tradeId, undefined, `the strategy's exit time, ${time12(s.config.exitTime)}`);
    }
    // A signal strategy's trades belong to their signals, not to a day: the close is said on each signal's row.
    if (s.config.trigger === 'signal') {
      for (const t of due) await this.store.noteSignalTrade(t.state.tradeId, `closed at ${time12(s.config.exitTime)}, the end of its window`);
      return;
    }
    /*
     * Add to the day's record rather than replace it: `finish` overwrites, and
     * the row already holds what was sold. The day is the run the position
     * came from -- found by when it opened, not by today's date or the entry
     * time as it reads now, which may have been edited since.
     */
    const byDay = new Map<string, number>();
    for (const t of due) {
      const opened = openedAtOf(t, now);
      const day = (await this.store.runDateAtOrBefore(s.id, opened)) ?? entrySlotDate(s, opened);
      byDay.set(day, (byDay.get(day) ?? 0) + 1);
    }
    for (const [day, n] of byDay) {
      const prior = (await this.store.runFor(s.id, day))?.detail ?? '';
      const closed = `closed ${n} leg${n === 1 ? '' : 's'} at ${time12(s.config.exitTime)}`;
      await this.store.finish(s.id, day, 'placed', prior ? `${prior} | ${closed}` : closed);
    }
  }

  private async considerEntry(s: Strategy): Promise<void> {
    // A signal strategy enters on its signals (`onSignal`), never on the clock.
    if (s.config.trigger === 'signal') return;
    const now = this.now();
    const day = entrySlotDate(s, now);
    const due = entryDue(s, now, await this.store.lastRunDate(s.id));
    if (!due.due) {
      await this.warnIfMissed(s, due.because, now, day);
      return;
    }

    /*
     * The board first, because a day that cannot be traded should not be spent.
     *
     * The WHOLE board: the default window is a display setting for the chain
     * table, and a rule that picks the heaviest strike cannot be shown two
     * dozen of them. See `WHOLE_BOARD`.
     */
    const snap = await liveChain(WHOLE_BOARD).catch(() => null);
    if (!snap || !snap.live) {
      // No claim: the feed may come back inside the window.
      return;
    }
    if (!snap.isDaily) {
      await this.claimAndFinish(s, day, 'skipped', 'the nearest expiry is not the daily contract');
      return;
    }

    const candidates: Candidate[] = scoreLegs(snap).map((l) => ({
      cp: l.cp, strike: l.strike, sellPrice: l.sellPrice, pOtm: l.pOtm,
      moneyness: l.moneyness, ask: l.ask, oi: l.oi, emBuffer: l.emBuffer, delta: l.delta,
    }));
    // The open-interest rule looks for its wall inside the desk's level band;
    // spot lets the strike nearest the money count when it has no intrinsic value.
    const sel = selectLegs(s, sellable(snap.expiry, candidates, now), { wallWithinEm: wallWithinEm(), spot: snap.spot, hoursToExpiry: hoursLeft(snap.expiryTs, now) });
    if (sel.legs.length === 0) {
      await this.claimAndFinish(s, day, 'refused', describeSelection(sel));
      return;
    }

    /* The same shape the chain table hands the ticket. */
    const legOf = (leg: typeof sel.legs[number]) => ({
      symbol: `${leg.cp}-BTC-${leg.strike}-${snap.expiry}`,
      optionSide: (leg.cp === 'C' ? 'CE' : 'PE') as 'CE' | 'PE',
      strike: leg.strike,
      expiryTs: snap.expiryTs,
      lots: leg.lots,
      ask: leg.ask,
      spot: snap.spot,
      cancelAfterMs: Math.max(1_000, entryWindowEnd(s, now) - now),
    });

    const legs = sel.legs;

    // Claim before a single order goes out. Whoever loses the race does nothing.
    if (!await this.store.claim(s.id, day, now)) return;

    const placed: string[] = [];
    const failed: string[] = [];
    for (const leg of legs) {
      // The same shape the chain table hands the ticket, so a scheduled order
      // and a tapped one address the identical contract.
      try {
        placed.push(await svcPlace(s, legOf(leg)));
      } catch (e) {
        // One leg refused does not undo the other. The gates were happy with
        // what did go on, and unwinding it pays the spread twice.
        failed.push(`${leg.cp === 'C' ? 'CE' : 'PE'} ${leg.strike}: ${(e as Error).message}`);
      }
    }

    const detail = [
      describeSelection({ ...sel, legs }),
      ...(failed.length ? [`failed: ${failed.join('; ')}`] : []),
    ].join(' | ').slice(0, 500);
    const status = placed.length ? 'placed' : 'failed';
    await this.store.finish(s.id, day, status, detail);
    // Failed, or on one side only: somebody should know before the day moves on.
    this.alert((ctx) => runAlertFor({ strategy: s.name, status, detail, failedLegs: failed, at: now }, ctx));
  }

  /**
   * A TRADE signal, the moment the entry section writes it (index.ts, each minute
   * three seconds after the candles close): every switched-on signal strategy
   * that takes it sells its leg -- a BUY the put, a SELL the call -- with the
   * signal's own SL and TGT on the BTC perpetual as the trade's exits.
   *
   * Called for each new TRADE once (the paper log's first write), and claimed per
   * strategy before anything is sent, so a signal is never traded twice. Every
   * outcome is written to `strategy_signal_runs`, in words. With `liveOrders` off
   * -- the default -- nothing is sent: what would have been placed is written down
   * with the gates' answer, which is how a method earns a live switch.
   */
  async onSignal(r: MethodRead): Promise<void> {
    if (r.state !== 'TRADE' || !r.plan || r.dir === null || r.triggerTime === null) return;
    return this.inTurn(r.tf, (s) => {
      if (!signalMatches(s.config.signal!, r)) return null;
      // The ones that enter at the signal; the rest wait for the perp to reach the zone (`onSetupFilled`) --
      // and are made ready for it meanwhile.
      if (entersOn(s.config.signal!) !== 'signal') return async () => { void this.warmFor(s, r).catch(() => {}); };
      return () => this.takeSignal(s, r, null);
    });
  }

  /**
   * A signal "in the trade": the perp traded into its entry zone, as the paper
   * log graded it (entry/paper.ts `onSetupFilled`). Every switched-on signal
   * strategy that enters at the zone -- the default -- and takes this signal
   * sells its leg now. In turn with the signals, through the same queues.
   */
  onSetupFilled(f: SetupFill): Promise<void> {
    const m = METHODS.find((x) => x.id === f.method);
    // The signal as it was written: the same identity (and so the same claim) as the signal itself.
    const r = {
      id: f.method, n: m?.n ?? 0, name: m?.name ?? f.method, mode: f.mode, tf: f.tf,
      dir: f.dir === 1 ? 'long' : 'short', state: 'TRADE', triggerTime: f.triggerAt,
      plan: { entryLo: f.entryLo, entryHi: f.entryHi, stop: f.stop, tp1: f.tp1, tp2: f.tp2, tp3: f.tp3 },
      // Its setup score as written (10 Nov 2026), for a strategy's minimum score.
      score: f.score ?? null,
    } as unknown as MethodRead;
    return this.inTurn(f.tf, (s) => (entersOn(s.config.signal!) === 'zone' && signalMatches(s.config.signal!, r)
      ? () => this.takeSignal(s, r, f) : null));
  }

  /**
   * A signal strategy's trade closed by its option's stop or target (trading/option-exit.ts): with that kind of re-entry
   * on for its account (`REENTRY_KEY`), the same strategy sells again now -- after a stop the other side, the put for a
   * stopped call and the call for a stopped put; after a target the same side -- in turn with the signals, through the
   * same queues and the same rules but the no-entry window. The exit of the signal's own trade opens the rule's `entries`
   * trades one after another in its turn (2 Nov 2026); a re-entry's exit is followed by one, so they never multiply.
   */
  onOptionExit(t: OptionExit): Promise<void> {
    const sig = t.plan.signal;
    if (t.plan.origin !== 'strategy' || !t.plan.strategyId || !sig) return Promise.resolve();
    const was = t.plan.expect.optionSide;
    // The side sold again: a call is a SELL's leg, a put a BUY's.
    const sells = t.by === 'stop' ? (was === 'CE' ? 'PE' : 'CE') : was;
    const r = {
      id: sig.method, n: sig.n, name: sig.name, mode: sig.mode, tf: sig.tf, dir: sells === 'PE' ? 'long' : 'short',
      state: 'TRADE', triggerTime: sig.triggerTime, plan: null,
    } as unknown as MethodRead;
    const before = sig.reentry;
    // Of one kind in a row: a change of kind starts the count again.
    const n = before && (before.after ?? 'stop') === t.by ? before.n + 1 : 1;
    const re = { of: t.plan.tradeId, n, after: t.by, chain: (before ? before.chain ?? before.n : 0) + 1 };
    return this.inTurn(sig.tf as Tf, (s) => (s.id === t.plan.strategyId ? async () => {
      // Read at its turn, on its own account's desk, as `takeSignal` reads the rest of the setting.
      const entries = before ? 1 : reentryOf(groupSetting(tradingService().settings, REENTRY_KEY, tradingService().accountId, s.groupId))[t.by === 'stop' ? 'sl' : 'tgt'].entries;
      // One at a time: each sees the ones before it in the caps, as the signals of one queue do.
      for (let entry = 1; entry <= entries; entry++) await this.takeSignal(s, r, null, { ...re, entry, entries });
    } : null));
  }

  /*
   * THE QUEUES (13 Oct 2026).
   *
   * One signal at a time -- for one account. The recorder hands over every new
   * TRADE of a minute at once, and taken side by side each counted the open
   * trades before any of them had placed -- so all of them passed "at most N
   * open". In turn, each one sees the ones before it. That is a fact about one
   * account's count, and the queue was one for the whole desk: two accounts,
   * with a limit each and a key each, waited on each other's orders. At 9:30 PM
   * on 11 Oct that was sixty orders in one line, a second and a half apiece,
   * and the last of them ninety seconds late.
   *
   * So: a line per account. And in a line, the longest timeframe goes first --
   * a 4h signal comes six times a day and a 5m one every five minutes, so when
   * something has to wait it is the one there will be another of -- and, on the
   * same timeframe, whichever came first.
   */
  private readonly lanes = new Map<number, SignalLane>();
  /** Signals handed over and not yet in their lines: no line picks its next while one is still on its way in. */
  private arriving = 0;
  private arrived = 0;

  /**
   * Put one signal (or one zone fill) in the line of every account with a strategy that takes it, and wait
   * for each to have had its turn. `workOf` is what one strategy does about it -- null for "not mine".
   *
   * The strategies are read twice, on purpose: now, to know whose lines it joins; and again at its turn, so
   * a strategy switched off -- or the desk disarmed -- while it waited is not traded. Both through `recent()`
   * (19 Nov 2026): a copy reused for a few seconds, which every change to a strategy forgets at once.
   */
  private async inTurn(tf: Tf, workOf: (s: Strategy) => (() => Promise<void>) | null): Promise<void> {
    const seq = this.arrived++;
    const mine = (s: Strategy, desk: TradingService | null): desk is TradingService =>
      !!desk && s.enabled && s.config.trigger === 'signal' && !!s.config.signal;
    const turns: Promise<void>[] = [];
    this.arriving++;
    try {
      if (!this.armed()) return;
      const accounts = new Set<number>();
      for (const s of await this.store.recent()) {
        // On its own account's desk; none, when that account is switched off.
        const desk = tradingServiceFor(s.accountId);
        if (mine(s, desk) && workOf(s)) accounts.add(laneKeyOf(desk));
      }
      for (const account of accounts) {
        const run = async () => {
          if (!this.armed()) return;
          for (const s of await this.store.recent()) {
            const desk = tradingServiceFor(s.accountId);
            if (!mine(s, desk) || laneKeyOf(desk) !== account) continue;
            const work = workOf(s);
            if (work) await runAsDesk(desk, work).catch((e) => this.note(s, 'signal', e));
          }
        };
        turns.push(new Promise<void>((done, failed) => {
          const lane = this.lanes.get(account) ?? { waiting: [], busy: false };
          this.lanes.set(account, lane);
          lane.waiting.push({ tfSec: TF_SEC[tf] ?? 0, seq, run, done, failed });
        }));
      }
    } finally {
      this.arriving--;
      if (this.arriving === 0) for (const lane of this.lanes.values()) void this.serve(lane);
    }
    await Promise.all(turns);
  }

  /** Work through one account's line: the longest timeframe waiting, then the earliest, one at a time. */
  private async serve(lane: SignalLane): Promise<void> {
    if (lane.busy) return;
    lane.busy = true;
    try {
      while (lane.waiting.length > 0 && this.arriving === 0) {
        let next = 0;
        for (let i = 1; i < lane.waiting.length; i++) if (goesBefore(lane.waiting[i]!, lane.waiting[next]!)) next = i;
        const [turn] = lane.waiting.splice(next, 1);
        await turn!.run().then(turn!.done, turn!.failed);
      }
    } finally {
      lane.busy = false;
    }
  }

  /**
   * A signal this strategy will take at the zone, seen before the zone is reached: the contract it would
   * sell right now is made ready -- product looked up, leverage set -- so that when the perp gets there the
   * order is all that is left to send. Nothing is claimed, decided or placed here: the strike is chosen
   * again, on the board as it then stands, when the zone fills; if that is another contract, this was a
   * wasted lookup and nothing more. Only for a strategy with live orders on, and in its window.
   */
  /**
   * The rules a signal is traded by now: the strategy's own, with its delta and its option SL set by how volatile it
   * is where it says so (owner, 17 Oct 2026: "delta by volatility, and SL by volatility, in the signal strategy form").
   * One reading a signal, from the one source both read (`volSourceOf`), as the backtest reads a fill (`volLevelNow`);
   * a level that cannot be read keeps the strategy's own. `words` say which, for the signal's line in the history --
   * what was chosen, and why, kept with the decision. The SL so chosen is the trade's to its exit.
   */
  private async byVolatility(s: Strategy, at: number): Promise<{ s: Strategy; words: string }> {
    const by = volSourceOf(s.config);
    if (!by) return { s, words: '' };
    const dv = s.config.signal?.deltaByVol?.on && s.config.strikeRule === 'delta' ? s.config.signal.deltaByVol : null;
    const sv = s.config.signal?.slByVol?.on && (s.config.stopMode ?? 'pct') === 'pct' ? s.config.signal.slByVol : null;
    const pct = (share: number) => `+${Math.round(share * 100)}%`;
    const level = await this.volLevel(by, at).catch(() => null);
    if (!level) {
      const own = [dv ? `Δ ≤ ${(s.config.delta?.max ?? 0).toFixed(2)}` : null, sv ? `SL ${s.config.stopLossPct > 0 ? pct(s.config.stopLossPct) : 'off'}` : null].filter(Boolean).join(', ');
      return { s, words: ` · volatility (${BY_WORDS[by]}) unknown: its own ${own}` };
    }
    const config = {
      ...s.config,
      ...(dv ? { delta: { ...(s.config.delta ?? { max: dv[level] }), max: dv[level] } } : {}),
      ...(sv ? { stopLossPct: sv[level] } : {}),
    };
    const set = [dv ? `Δ ≤ ${dv[level].toFixed(2)}` : null, sv ? `SL ${pct(sv[level])}` : null].filter(Boolean).join(', ');
    return { s: { ...s, config }, words: ` · ${LEVEL_WORDS[level]} volatility (${BY_WORDS[by]}): ${set}` };
  }

  private async warmFor(given: Strategy, r: MethodRead): Promise<void> {
    if (!given.config.liveOrders || !inSignalWindow(given, this.now()) || noEntryWindowAt(given.config, istMinutes(this.now()))) return;
    if (!sideOn(given.config.signal, legOfSignal(r.dir === 'long' ? 1 : -1, actionOf(given.config.signal)))) return;
    const snap = await this.signalBoard().catch(() => null);
    if (!snap || !snap.live || !snap.isDaily) return;
    const { s } = await this.byVolatility(given, this.now());
    const leg = legOfSignal(r.dir === 'long' ? 1 : -1, actionOf(s.config.signal));
    const at = strikePickAt(s.config, istMinutes(this.now()));
    // The weekend delta here too, so the contract readied is the one the signal will sell.
    const svc = tradingService();
    const wkd = weekendDeltaAt(parseWeekendDelta(accountSetting(svc.settings, WEEKEND_DELTA_KEY, svc.accountId)), this.now());
    const pick = wkd && at.pick.strikeRule === 'delta' ? { ...at.pick, delta: { ...(at.pick.delta ?? {}), max: wkd.delta } } : at.pick;
    const sel = selectLegs({ ...s, config: { ...s.config, ...pick, legs: leg } }, sellable(snap.expiry, snap.candidates, this.now()), { wallWithinEm: wallWithinEm(), spot: snap.spot, hoursToExpiry: hoursLeft(snap.expiryTs, this.now()) });
    const chosen = sel.legs[0];
    if (chosen) await svc.warmEntry(`${chosen.cp}-BTC-${chosen.strike}-${snap.expiry}`, chosen.price);
  }

  /** A group's name and its strategies' ids (`members`). One no longer there is a group of none: nothing of its own counts. */
  private async groupMembers(groupId: string): Promise<{ name: string; ids: Set<string> }> {
    const now = this.now();
    if (!this.members || now - this.members.at > GROUP_MEMBERS_MS) {
      const [all, groups] = await Promise.all([this.store.recent(), this.store.groups()]);
      const byGroup = new Map(groups.map((g) => [g.id, { name: g.name, ids: new Set<string>() }]));
      for (const x of all) if (x.groupId) byGroup.get(x.groupId)?.ids.add(x.id);
      this.members = { at: now, byGroup };
    }
    return this.members.byGroup.get(groupId) ?? { name: groupId, ids: new Set() };
  }

  /**
   * `re`: a re-entry after an option exit (`onOptionExit`) -- the trade closed, how, which in a row this is, and which of
   * the trades that exit opens. It has no
   * levels of its own on the perp (`r.plan` is null): it is held to everything a signal is but the no-entry window, the
   * perp's levels and the distances to them, and exits on the option's own stop and target and the strategy's exit time.
   */
  private async takeSignal(s: Strategy, r: MethodRead, fill: SetupFill | null, re: Reentered | null = null): Promise<void> {
    const now = this.now();
    if (!inSignalWindow(s, now)) return;              // outside its days or hours: not its signal
    // Its group's own where the group has one, else its account's (8 Nov 2026), as every account setting below.
    const setting = re ? reentryOf(groupSetting(tradingService().settings, REENTRY_KEY, tradingService().accountId, s.groupId)) : null;
    const again = re && setting ? setting[re.after === 'stop' ? 'sl' : 'tgt'] : null;
    /*
     * Off for this account, or outside its time range: nothing to write down. Every target the desk takes comes here, so
     * a row for each one not followed would bury the history. No most in a row (2 Nov 2026).
     */
    if (re && again && (!again.on || !reentryOpenAt(again, istMinutes(now)))) return;
    const rule = s.config.signal!;
    const plan = r.plan!;
    const dir: 1 | -1 = r.dir === 'long' ? 1 : -1;
    // A re-entry's own claim: one per stopped trade, beside its signal's (the trigger stays the key's fifth part) -- and
    // one per trade of the several an exit opens, the first keeping the key it had when there was only ever one.
    const key = re ? `${signalKeyOf(r)}|${re.after === 'stop' ? 'sl' : 'tg'}${re.n}|${re.of}${re.entry > 1 ? `#${re.entry}` : ''}` : signalKeyOf(r);
    if (!await this.store.claimSignal(s.id, key, { method: r.id, mode: r.mode, tf: r.tf, dir }, now)) return;
    const which = re ? `${re.after === 'stop' ? 'SL' : 'target'} ${re.n} (of ${re.of})${re.entries > 1 ? ` · trade ${re.entry} of ${re.entries}` : ''}` : '';
    const said = `#${r.n} ${r.name} ${dir === 1 ? 'BUY' : 'SELL'}${which ? ` · re-entry after ${which}` : ''}`;
    const finish = (status: Parameters<StrategyStore['finishSignal']>[2], detail: string, tradeId: string | null = null) =>
      this.store.finishSignal(s.id, key, status, `${said} | ${detail}`, tradeId);

    // A no-entry window (owner, 9 Oct 2026): the signal is written down, not taken -- at the moment it would
    // have entered, the zone's fill for one that enters there. What is already open keeps its exits.
    // Not a re-entry's (owner, 1 Nov 2026: "no-entry window restrict pana kudathu"): its own time range stands in for it.
    const blocked = re ? null : noEntryWindowAt(s.config, istMinutes(now));
    if (blocked) {
      await finish('skipped', `inside the no-entry window ${noEntryWords(blocked)} — no new entry until ${time12(blocked.to)}`);
      return;
    }

    // A side this strategy does not sell (owner, 2 Dec 2026: "PE on -- only PE taken"): written down, not taken. Its
    // re-entries too: a re-entry sells the same leg its signal did.
    const legNow = legOfSignal(dir, actionOf(rule));
    if (!sideOn(rule, legNow)) {
      await finish('skipped', `the ${legNow} side is switched off for this strategy — it sells ${legNow === 'CE' ? 'PE' : 'CE'} only`);
      return;
    }

    if (fill) {
      // In the trade -- but not one that is already over, nor a fill reported too late to follow.
      if (fill.status !== 'filled') {
        await finish('skipped', `the perp filled at ${Math.round(fill.fillPrice)} and was out (${fill.status === 'tp1' ? 'TGT1' : fill.status === 'stop' ? 'SL' : fill.status}) in the same moment`);
        return;
      }
      const ago = now - fill.filledAt * 1_000;
      const svc = tradingService();
      const fresh = zoneFreshFor(groupSetting(svc.settings, ZONE_FRESH_KEY, svc.accountId, s.groupId), r.tf);
      if (ago > fresh) {
        await finish('skipped', `the perp filled at ${Math.round(fill.fillPrice)} ${Math.round(ago / 1_000)}s ago -- too late to enter (a ${r.tf} signal within ${Math.round(fresh / 1_000)}s)`);
        return;
      }
    }

    /*
     * And not one the perp has already finished (13 Oct 2026). A fill may now be entered minutes after it
     * printed, on the long timeframes; if the perp has since reached the signal's stop or its target, the
     * trade the signal described is over, and an option sold now would be bought straight back by the
     * watch on those same levels -- two fees and a spread for nothing. A signal entered at once is held to it
     * too (18 Oct 2026 audit): it waits its turn in the account's queue, and the perp moves meanwhile.
     */
    const perpNow = this.perp();
    if (perpNow !== null && !re) {
      const goal = (rule.target === 'tp3' ? plan.tp3 : rule.target === 'tp2' ? plan.tp2 : null) ?? plan.tp1;
      // Only a level the strategy closes on: one it skips does not end the trade, so it does not end the entry either.
      const past = !rule.skipPerpSl && (dir === 1 ? perpNow <= plan.stop : perpNow >= plan.stop) ? `SL ${Math.round(plan.stop)}`
        : !rule.skipPerpTgt && (dir === 1 ? perpNow >= goal : perpNow <= goal) ? `TGT ${Math.round(goal)}` : null;
      if (past) {
        await finish('skipped', fill
          ? `the perp filled at ${Math.round(fill.fillPrice)} ${Math.round((now - fill.filledAt * 1_000) / 1_000)}s ago and is at ${Math.round(perpNow)} now, already at the signal's ${past} -- over before it could be entered`
          : `the perp is at ${Math.round(perpNow)} now, already at the signal's ${past} -- over before it could be entered`);
        return;
      }
    }

    /*
     * The entry guards (`MOMENTUM_GUARD_KEY`, the account's or its group's, each off unless set; `marketGuardWhy`):
     * - momentum (owner, 30 Oct 2026): no call sold while the perp has risen its points -- or its per cent of the price
     *   (14 Nov) -- or more over the last hour; a rally that fast tends to run on through the calls' stops (13 Oct; 8 AM on
     *   30 Oct, when every call sold stopped out). Since 21 Nov it may hold puts back after a fall too, and read the last
     *   15 minutes as well;
     * - IV spike (21 Nov 2026): no sale on either side while ATM IV has risen its vol points or more over the hour.
     * The 30-day study on today's settings (docs/research/2026-11-21-entry-guard-study.md) chose them. What is already
     * open goes on; a move or an IV that cannot be read holds nothing back. The thin-bid guard waits for the strike, below.
     */
    const guard = momentumGuardOf(groupSetting(tradingService().settings, MOMENTUM_GUARD_KEY, tradingService().accountId, s.groupId));
    const sells = actionOf(rule) === 'sell' ? legOfSignal(dir, 'sell') : null;
    const guardsSide = sells === 'CE' || (sells === 'PE' && guard.sides === 'both');
    const wantPerp = guard.on && guardsSide && perpNow !== null;
    const wantIv = guard.iv.on && sells !== null;
    if (wantPerp || wantIv) {
      const [hourAgo, quarterAgo, ivNow, ivHourAgo] = await Promise.all([
        wantPerp ? this.perpHourAgo(now) : null,
        wantPerp && guard.q15.on ? this.perpHourAgo(now, 15) : null,
        wantIv ? this.atmIv(now).catch(() => null) : null,
        wantIv ? this.atmIv(now - 3_600_000).catch(() => null) : null,
      ]);
      const why = marketGuardWhy(guard, sells, { perp: perpNow, hourAgo, quarterAgo, ivNow, ivHourAgo });
      if (why) { await finish('skipped', why); return; }
    }
    /*
     * The 4-hour trend guard (owner, 12 Dec 2026; strategy/trend-guard.ts): no call after the perp has risen its per cent
     * over its window (4 h), no put after it has fallen as much. Off until set; a moment it cannot read holds nothing back.
     * Only from its `from` time (23 Dec 2026); before it, the morning's sales go through.
     */
    const trend = parseTrendGuard(accountSetting(tradingService().settings, TREND_GUARD_KEY, tradingService().accountId));
    if (trend.on && trendGuardHours(trend, istMinutes(now)) && sells !== null && perpNow !== null) {
      const why = trendGuardWhy(trend, sells, perpNow, await this.perpHourAgo(now, trend.minutes));
      if (why) { await finish('skipped', why); return; }
    }

    /*
     * The distance filters (4 Oct 2026): a signal whose SL -- or whose target --
     * sits nearer the perp entry than the rule's number for that side is not
     * taken: its timeframe's number without the chain, the chain's own with it
     * (6 Oct 2026). The
     * entry is the one the trade would carry -- the fill, else the perp now,
     * else the middle of the signal's zone -- and the row says both prices, the
     * distance and the number it had to reach, so a skipped signal explains
     * itself in the history.
     */
    const needSl = minSlPtsFor(rule, r.tf);
    const needTgt = minTgtPtsFor(rule, r.tf);
    // And the most each may be (5 Oct 2026): a stop or a target further than its timeframe's maximum is skipped the same way.
    const mostSl = maxSlPtsFor(rule, r.tf);
    const mostTgt = maxTgtPtsFor(rule, r.tf);
    if (!re && (needSl > 0 || needTgt > 0 || mostSl > 0 || mostTgt > 0)) {
      const from = fill?.fillPrice ?? this.perp() ?? (plan.entryLo + plan.entryHi) / 2;
      // The target the trade would exit at: the rule's, TGT1 where the signal has no TGT2 / TGT3.
      const tgt = (rule.target === 'tp3' ? plan.tp3 : rule.target === 'tp2' ? plan.tp2 : null) ?? plan.tp1;
      // Which signals the number is for, in the row's words: "15m", or "timeframe-chain".
      const kind = rule.mode === 'single' ? r.tf : 'timeframe-chain';
      const near = (name: string, level: number, need: number) => {
        const pts = Math.abs(from - level);
        return need > 0 && pts < need
          ? `${name} too near: the perp entry ${Math.round(from)} to the ${name} ${Math.round(level)} is ${Math.round(pts)} pts — this strategy takes ${kind} signals only at ${need} pts or more`
          : null;
      };
      const far = (name: string, level: number, most: number) => {
        const pts = Math.abs(from - level);
        return most > 0 && pts > most
          ? `${name} too far: the perp entry ${Math.round(from)} to the ${name} ${Math.round(level)} is ${Math.round(pts)} pts — this strategy takes ${kind} signals only at ${most} pts or less`
          : null;
      };
      const why = [near('SL', plan.stop, needSl), far('SL', plan.stop, mostSl), near('TGT', tgt, needTgt), far('TGT', tgt, mostTgt)].filter(Boolean);
      if (why.length) { await finish('skipped', why.join('; ')); return; }
    }

    /*
     * The minimum score (owner, 10 Nov 2026): a signal whose setup score is under the rule's number for its timeframe --
     * the chain's own with the chain -- is not taken, and the row says both numbers. One with no score to read is not
     * taken either while the filter is on: the filter asks for a score, and none is not one. A re-entry is not held to it.
     */
    const needScore = re ? 0 : minScoreFor(rule, r.tf);
    if (needScore > 0) {
      const score = typeof r.score === 'number' && Number.isFinite(r.score) ? r.score : null;
      if (score === null || score < needScore) {
        const kind = rule.mode === 'single' ? r.tf : 'timeframe-chain';
        await finish('skipped', `score too low: ${score === null ? 'this signal has no score' : `this signal scores ${Math.round(score)}`} — this strategy takes ${kind} signals only at a score of ${needScore} or more`);
        return;
      }
    }

    const svc = tradingService();
    // Every trade of its own not yet finished -- a working entry included: one resting at the offer, not yet
    // filled, is still a trade, and counting only positions let a second signal place a second order.
    // And, with live orders off, every "would sell" whose signal is still in play in the paper log.
    /*
     * And, with live orders OFF, every "would sell" still in play in the paper log. Only then: with live orders
     * on, the would-sells written down while they were off are not trades -- counting them blocked real
     * orders ("already 15 open" with a handful of positions, 2 Oct 2026).
     */
    const openNow = await svc.openTrades();
    /*
     * The wipe-out re-entry skip (owner, 12 Dec 2026; strategy/wipe-skip.ts): no sale while the account has its number or
     * fewer open on that side (just stopped out) and the market is dead quiet or IV is still jumping. Off until set.
     */
    const wipe = parseWipeSkip(accountSetting(svc.settings, WIPE_SKIP_KEY, svc.accountId));
    if (wipe.on && sells !== null && wipeSkipHours(wipe, istMinutes(now))) {
      const openOnSide = openNow.filter((t) => t.plan.optionSide === sells && !ownExits(t.plan)).length;
      if (openOnSide <= wipe.maxOpen) {
        const [fr, ivNowW, ivBeforeW] = await Promise.all([
          flowReading(now), this.atmIv(now).catch(() => null), this.atmIv(now - wipe.ivMinutes * 60_000).catch(() => null),
        ]);
        const why = wipeSkipWhy(wipe, sells, { openOnSide, volRatio: fr.volRatio, ivNow: ivNowW, ivBefore: ivBeforeW }, istMinutes(now));
        if (why) { await finish('skipped', why); return; }
      }
    }
    const live = openNow.filter((t) => t.plan.strategyId === s.id).length;
    const paper = s.config.liveOrders ? 0 : await this.store.wouldBeOpen(s.id);
    const open = live + paper;
    if (open >= rule.maxOpen) {
      const parts = [live ? `${live} live` : null, paper ? `${paper} would-sell` : null].filter(Boolean).join(' + ');
      await finish('skipped', `already ${open} of its trade${open === 1 ? '' : 's'} open${parts ? ` (${parts})` : ''} -- at most ${rule.maxOpen}`);
      return;
    }

    /*
     * The desk-wide cap, after the strategy's own: every open trade the desk
     * holds -- positions and working orders, of every strategy and the ticket --
     * against one number. Margin is one pool; the strategies' own limits add up
     * past it, and the order that does not fit is refused at Delta.
     */
    // The trading account's own cap (kept per account; an account with none of its own takes the desk-wide one).
    const cap = globalMaxOpenOf(accountSetting(svc.settings, GLOBAL_MAX_OPEN_KEY, svc.accountId));
    /*
     * At the cap, or the side's limit, with "make room" on (`CAP_SWAP_KEY`, 16 Nov 2026): not skipped yet. What is full is
     * written down, every other rule is held to as ever, and only when the order is about to go is an open sale bought
     * back to make its place (`makeRoom`) -- so a signal that fails later on (no strike, a gate) never costs a trade.
     */
    const swap = capSwapOf(accountSetting(svc.settings, CAP_SWAP_KEY, svc.accountId));
    // Swap on every signal (`SIGNAL_SWAP_KEY`, 20 Nov 2026): under the cap, a sale near its target makes way for the signal.
    const everySwap = signalSwapOf(accountSetting(svc.settings, SIGNAL_SWAP_KEY, svc.accountId));
    let full: { why: string; side: 'CE' | 'PE' | null } | null = null;
    if (cap > 0 && openNow.length >= cap) {
      const why = `the desk already has ${openNow.length} open (positions and working orders, all strategies) -- at most ${cap} at once across all`;
      if (!swap.on || re) { await finish('skipped', why); return; }
      full = { why, side: null };
    }
    /*
     * Each side's own limit under the cap (owner, 12 Oct 2026: "CE max 80%, PE max 80%, each on its own"; 80 and 80
     * where none is chosen). The signal's side is held to its own: that side's open trades -- whichever strategy or
     * hand opened them -- against its per cent of the cap. A side at its limit skips the signal though the desk has
     * room, and the other side is not touched. The cap above has already held the two together.
     */
    const sidePct = {
      CE: sideMaxOf(accountSetting(svc.settings, SIDE_MAX_KEYS.CE, svc.accountId)),
      PE: sideMaxOf(accountSetting(svc.settings, SIDE_MAX_KEYS.PE, svc.accountId)),
    };
    const sides = sideCaps(cap, sidePct);
    if (sides) {
      const side = legOfSignal(dir, actionOf(rule));
      const most = sides[side];
      const held = openNow.filter((t) => t.plan.optionSide === side).length;
      if (held >= most) {
        const why = `the desk already has ${held} ${side} open -- at most ${most} ${side} at once (${sidePct[side]}% of the ${cap})`;
        if (!swap.on || re) { await finish('skipped', why); return; }
        // Only a sale on this side makes room on it -- and one there makes room under the cap as well.
        full = { why: full ? `${full.why}; ${why}` : why, side };
      }
    }
    /*
     * The group's own limits, under the account's (owner, 8 Nov 2026; `group-limits.ts`): its own at most open and each
     * side's, counted over its own strategies' trades only. A group that sets none of them is held to the account's alone.
     */
    const accountStrikePct = strikeMaxOf(accountSetting(svc.settings, STRIKE_MAX_KEY, svc.accountId));
    // Or a fixed number a strike in place of the per cent (26 Nov 2026; `STRIKE_FIXED_KEY`): null, the per cent.
    const accountStrikeFixed = strikeFixedOf(accountSetting(svc.settings, STRIKE_FIXED_KEY, svc.accountId));
    const groupLimits = s.groupId ? groupLimitsOf(groupOwnOf(svc.settings, s.groupId), { cap, sidePct, strikePct: accountStrikePct, strikeFixed: accountStrikeFixed }) : null;
    let ours: typeof openNow = [];
    if (groupLimits) {
      const members = await this.groupMembers(s.groupId!);
      ours = openNow.filter((t) => t.plan.strategyId !== undefined && members.ids.has(t.plan.strategyId));
      const why = groupBlock(groupLimits, ours.map((t) => ({ optionSide: t.plan.optionSide })), legOfSignal(dir, actionOf(rule)), members.name);
      if (why) { await finish('skipped', why); return; }
    }

    const snap = await this.signalBoard().catch(() => null);
    if (!snap || !snap.live) { await finish('skipped', 'no live option board'); return; }
    if (!snap.isDaily) { await finish('skipped', 'the nearest expiry is not the daily contract'); return; }

    // The signal's leg: one, whatever `legs` says. Sold, it is the put on a BUY; bought, the call.
    const action = actionOf(rule);
    const leg = legOfSignal(dir, action);
    // Its delta by volatility, where it sets it so: the rest of the rules are its own.
    const vol = await this.byVolatility(s, now);
    // The strike rule in force at this minute: the strategy's own, or the block the clock has reached.
    const at = strikePickAt(vol.s.config, istMinutes(now));
    /*
     * The distance rule (owner, 30 Nov 2026; strategy/distance-delta.ts): while the reference delta's strike sits close to
     * BTC, or is closing in fast, a delta rule sells the rule's smaller delta -- a strike further out. Off until set; a
     * reading the minute record cannot give leaves the strategy's own delta.
     */
    const dist = parseDistanceDelta(accountSetting(svc.settings, DISTANCE_DELTA_KEY, svc.accountId));
    let pickNow = at.pick, distWords = '';
    /*
     * The BTC-level delta (owner, 11 Dec 2026, by the fall from BTC's 30-day high since 13 Dec; strategy/btc-level-delta.ts):
     * the delta read from the account's table of rows by time sessions, in place of the strategy's own; a blank cell keeps
     * it. Off until set. Read before the distance rule, which wins where it fires.
     */
    const lvl = parseBtcLevelDelta(accountSetting(svc.settings, BTC_LEVEL_DELTA_KEY, svc.accountId));
    /*
     * The weekend delta (owner, 14 Dec 2026; strategy/weekend-delta.ts): on Saturday and Sunday the account's own morning or
     * afternoon delta, in place of the strategy's and of the BTC-level table's. Off until set. The distance rule still wins.
     */
    const wkd = weekendDeltaAt(parseWeekendDelta(accountSetting(svc.settings, WEEKEND_DELTA_KEY, svc.accountId)), now);
    if (wkd && pickNow.strikeRule === 'delta') {
      pickNow = { ...pickNow, delta: { ...(pickNow.delta ?? {}), max: wkd.delta } }; distWords = ` · ${wkd.why}`;
    } else if (lvl.on && pickNow.strikeRule === 'delta') {
      const hi = await btcHighAt(now, lvl.windowDays);
      const r = btcLevelPick(lvl, snap.spot ?? null, hi.high, istMinutes(now), pickNow.delta?.max ?? null);
      if (r.delta !== null) { pickNow = { ...pickNow, delta: { ...(pickNow.delta ?? {}), max: r.delta } }; distWords = ` · BTC level: ${r.why}`; }
      else if (hi.high === null) distWords = ` · BTC level: ${r.why}`;
    }
    if (dist.on && pickNow.strikeRule === 'delta') {
      const rd = await distanceReadings(now, dist.ref);
      const r = distanceRuleOn(dist, rd.now, rd.hourAgo);
      if (r.on && r.delta !== null) { pickNow = { ...pickNow, delta: { ...(pickNow.delta ?? {}), max: r.delta } }; distWords += ` · distance rule (${r.by}): ${r.why} → delta ${r.delta}`; }
    }
    /*
     * The weekday lots (owner, 21 Dec 2026; strategy/weekday-lots.ts): the day's own lots in place of the strategy's, for
     * every signal sale of this account. Off until set; a day left blank keeps the strategy's. The size only: the strike,
     * the exits and the caps, which count trades, are as they were.
     */
    const dayLots = action === 'sell' ? weekdayLotsAt(parseWeekdayLots(accountSetting(svc.settings, WEEKDAY_LOTS_KEY, svc.accountId)), now) : null;
    if (dayLots) distWords += ` · ${dayLots.why}`;
    const block = (at.block > 0 ? ` · block ${at.block + 1}, from ${time12(at.from)}` : '') + vol.words + distWords;
    /*
     * The distance skip (owner, 7 Dec 2026; strategy/distance-skip.ts): a sale is not made while its own side's reference
     * strike sits at or over the session's line from BTC. Sales only; off until set; a side the minute record cannot read
     * sells as before.
     */
    const skipRule = parseDistanceSkip(accountSetting(svc.settings, DISTANCE_SKIP_KEY, svc.accountId));
    if (skipRule.on && action === 'sell' && skipRowAt(skipRule, istMinutes(now))) {
      const sides = await sideReadings(now, skipRule.ref);
      const why = distanceSkipWhy(skipRule, leg, leg === 'CE' ? sides.ce : sides.pe, istMinutes(now));
      if (why) { await finish('skipped', `${why}${block}`); return; }
    }
    /*
     * The afternoon flow skip (owner, 11 Dec 2026; strategy/flow-skip.ts): from 13:00, no call while the perp's funding is at
     * or over the line, no put while it is at or under minus it, and nothing while the last 15 minutes' volume runs at the
     * ratio of the last 2 hours'. Sales only; on until switched off; a reading the record cannot give sells as before.
     */
    const flowRule = parseFlowSkip(accountSetting(svc.settings, FLOW_SKIP_KEY, svc.accountId));
    if (flowRule.on && action === 'sell' && flowSkipHours(flowRule, istMinutes(now))) {
      const why = flowSkipWhy(flowRule, leg, await flowReading(now), istMinutes(now));
      if (why) { await finish('skipped', `${why}${block}`); return; }
    }
    /*
     * Several trades may share a contract (0011), and several strategies may trade one signal (owner, 14 Oct 2026:
     * "allow many trades on one strike; allow two strategies to take the same signal"). One trade per contract, from
     * that morning, was lifted the same day: the reduce-only churn it answered was the desk reading only a hundred of
     * the account's open orders (0015), and the rule cut the strategies to one trade in six.
     */
    const pickFrom = (cs: readonly Candidate[]) => selectLegs({ ...vol.s, config: { ...vol.s.config, ...pickNow, legs: leg, ...(dayLots ? { lots: dayLots.lots } : {}) } }, cs, { wallWithinEm: wallWithinEm(), spot: snap.spot, hoursToExpiry: hoursLeft(snap.expiryTs, now) });
    const board = sellable(snap.expiry, snap.candidates, now);
    let sel = pickFrom(board);
    let chosen = sel.legs[0];
    if (!chosen) { await finish('refused', `${describeSelection(sel)}${block}`); return; }

    /*
     * The most on one strike (owner's list #1, 22 Oct 2026; `STRIKE_MAX_KEY`): the account's open trades on the
     * contract this signal would sell -- positions and working orders, every strategy and the ticket, as the cap above
     * counts them -- against its own number. At it (owner, the same day: "forward it to the next strike, if every
     * condition is okay"; `STRIKE_FULL_KEY`), the strategy's own rule picks again among the strikes further out that
     * are not full -- never one nearer the money -- and everything after holds there as it would have here. None
     * passes, or the account says skip: skipped.
     */
    let forwarded = '';
    // A per cent of the account's "at most open" (`cap`, above), as each side's is -- or the fixed number, where one is set.
    const strikePct = accountStrikePct;
    /*
     * Held under what Delta lets one contract carry (10 Nov 2026; `CONTRACT_TRADES_MAX`): at 20% of 300 the limit was
     * 60, Delta stopped taking the account's orders on a strike at 100 -- 50 trades' targets and stops -- and the trades
     * past it were sold with no exits behind them. Whatever the per cent, 100% and none included.
     */
    const strikeLimit = strikeLimitOf(strikeMostOf(cap, strikePct, accountStrikeFixed));
    const strikeCap = strikeLimit.most;
    const strikeWhy = strikeLimit.byDelta
      ? `Delta holds ${DELTA_ORDERS_PER_CONTRACT} of an account's orders on a contract, a target and a stop for each trade`
      : strikeRuleWords(cap, strikePct, accountStrikeFixed);
    // And the group's own, of the group's at most open, over the group's own trades (8 Nov 2026).
    const groupStrikeCap = groupLimits?.strikeCap ?? null;
    {
      const sym = (c: Pick<Candidate, 'cp' | 'strike'>) => `${c.cp}-BTC-${c.strike}-${snap.expiry}`;
      const onIt = (c: Pick<Candidate, 'cp' | 'strike'>) => openNow.filter((t) => t.plan.symbol === sym(c)).length;
      const ourOnIt = (c: Pick<Candidate, 'cp' | 'strike'>) => ours.filter((t) => t.plan.symbol === sym(c)).length;
      // Why a strike is full, by the account's limit or the group's, and how full; null while it has room under both.
      const fullBy = (c: Pick<Candidate, 'cp' | 'strike'>): { why: string; count: string } | null => {
        const held = onIt(c);
        if (held >= strikeCap) {
          return { why: `the desk already has ${held} open on ${leg} ${c.strike} -- at most ${strikeCap} on one strike (${strikeWhy})`, count: `${held} of ${strikeCap}` };
        }
        const mine = groupStrikeCap !== null ? ourOnIt(c) : 0;
        if (groupStrikeCap !== null && mine >= groupStrikeCap) {
          return { why: `the group already has ${mine} open on ${leg} ${c.strike} -- at most ${groupStrikeCap} on one strike (${strikeRuleWords(groupLimits!.cap, groupLimits!.strikePct, groupLimits!.strikeFixed, "the group's")})`, count: `${mine} of ${groupStrikeCap} in the group` };
        }
        return null;
      };
      const full = chosen;
      const isFull = fullBy(full);
      if (isFull !== null) {
        const atMost = isFull.why;
        if (strikeFullOf(groupSetting(svc.settings, STRIKE_FULL_KEY, svc.accountId, s.groupId)) === 'skip') {
          await finish('skipped', `${atMost}${block}`);
          return;
        }
        const out = board.filter((c) => c.cp === full.cp && (full.cp === 'C' ? c.strike > full.strike : c.strike < full.strike) && fullBy(c) === null);
        sel = pickFrom(out);
        chosen = sel.legs[0];
        if (!chosen) { await finish('skipped', `${atMost}, and no strike further out passes the strategy's rule (${describeSelection(sel)})${block}`); return; }
        forwarded = ` · ${leg} ${full.strike} full (${isFull.count}): the next strike out`;
      }
    }

    /*
     * The thin-bid guard (owner, 21 Nov 2026; `bidGuardWhy`): the strike to be sold -- after any forward past a full one --
     * with fewer contracts bid than the guard's number is not sold: a book that thin is the one a stop slips through. Read
     * off the same board the strike was picked from; a size that cannot be read holds nothing back.
     */
    if (sells !== null) {
      const bidWhy = bidGuardWhy(guard, leg, chosen.strike, board.find((c) => c.cp === chosen!.cp && c.strike === chosen!.strike)?.bidSize);
      if (bidWhy) { await finish('skipped', `${bidWhy}${forwarded}${block}`); return; }
    }

    const target = re ? null : (rule.target === 'tp3' ? plan.tp3 : rule.target === 'tp2' ? plan.tp2 : null) ?? plan.tp1;
    // The strike's delta as it was picked (30 Nov 2026, the delta tag): the delta rule's own, else the board's, as a size.
    const boardDelta = board.find((c) => c.cp === chosen!.cp && c.strike === chosen!.strike)?.delta;
    const deltaNow = chosen.delta ?? (typeof boardDelta === 'number' && Number.isFinite(boardDelta) ? Math.abs(boardDelta) : null);
    const pickedDelta = deltaNow === null ? null : Math.round(deltaNow * 1000) / 1000;
    // Its leverage (17 Dec 2026, strategy/leverage-price.ts): the contract's, already sold on; else by its price where the account has that on; else 200x.
    const lev = await svc.saleLeverageFor(`${chosen.cp}-BTC-${chosen.strike}-${snap.expiry}`, chosen.price, openNow);
    /*
     * The sell burst lots (owner, 21 Dec 2026; strategy/cluster-lots.ts): a sale that comes in a burst of this account's
     * same-side sales -- the count or more in the minutes before, this one included, before the rule's time -- goes at the
     * rule's lots, where the free margin holds the extra ones; else at its own, and the line says why.
     */
    const burstRule = action === 'sell' ? parseClusterLots(accountSetting(svc.settings, CLUSTER_LOTS_KEY, svc.accountId)) : null;
    const burst = burstRule ? clusterLotsFor(burstRule, (minutes) => this.clusterLog.count(svc.accountId, leg, now, minutes), now, chosen.lots) : null;
    let burstWords = '';
    if (burst) {
      // Free margin: Delta's wallet (`available`); an exchange without one (paper), its balance, which is what is free.
      const wallet = await svc.walletForDisplay(now).catch(() => null);
      const free = wallet ? wallet.available : await svc.balanceForDisplay(now).catch(() => null);
      const extraUsd = snap.spot && snap.spot > 0 ? fundsRequiredPerContract({ spot: snap.spot, premium: chosen.price, leverage: lev.leverage }) * (burst.lots - chosen.lots) : Number.NaN;
      const short = Number.isFinite(extraUsd) ? clusterMarginWhy(free, extraUsd) : 'sell burst: no BTC price to work the margin out, sold at its own lots';
      if (short) burstWords = ` · ${short}`;
      else { chosen = { ...chosen, lots: burst.lots }; burstWords = ` · ${burst.why}`; }
    }
    const args = {
      // Its SL by volatility rides in here: the exits it enters with are the level's (`exitsNow`).
      ...placeArgs(vol.s, {
        symbol: `${chosen.cp}-BTC-${chosen.strike}-${snap.expiry}`,
        optionSide: leg, strike: chosen.strike, expiryTs: snap.expiryTs,
        lots: chosen.lots, ask: chosen.ask, spot: snap.spot, cancelAfterMs: SIGNAL_ENTRY_MS, leverage: lev.leverage,
      }),
      // The signal's own levels, on the perp: the trade's real exits. The premium stop stays at Delta as the backstop.
      // A level the strategy skips (18 Oct 2026) goes as none: the engine and the fast watch then judge only the other.
      underlying: { dir, stop: re || rule.skipPerpSl ? null : plan.stop, target: re || rule.skipPerpTgt ? null : target, source: 'BTC perp', entry: fill?.fillPrice ?? this.perp() },
      signal: { method: r.id, n: r.n, name: r.name, mode: r.mode, tf: r.tf, dir, triggerTime: r.triggerTime!, ...(re ? { reentry: re } : {}), ...(pickedDelta !== null ? { delta: pickedDelta } : {}) },
    };
    const perpIn = args.underlying.entry;
    // The perp's levels as the order carries them: one skipped is said so, not shown as if it were watched.
    const perpLevels = re ? 'perp SL · TGT none (a re-entry: the option\'s own exits)'
      : `perp SL ${rule.skipPerpSl ? 'skipped' : Math.round(plan.stop)} · TGT ${rule.skipPerpTgt ? 'skipped' : Math.round(target!)}`;
    const what = `sell ${leg} ${chosen.strike} x${chosen.lots} @ ${chosen.price}`
      + elseWords(chosen)
      + ruleWords(chosen)
      + forwarded
      + saleLeverageWords(lev)
      + burstWords
      // A stop held inside the close-out is said beside the strike it was held for.
      + (args.limitPrice !== undefined ? stopHeldWords(args.limitPrice, args) : '')
      + `${perpIn ? ` · perp ${fill ? 'filled' : 'at'} ${Math.round(perpIn)}` : ''} · ${perpLevels}${block}`;

    // This desk only sells options (owner, 21 Oct 2026): a strategy saved to buy is refused on save, and here too.
    if (action === 'buy') { await finish('refused', 'this desk only sells options: a strategy that buys is not traded'); return; }

    // Live orders off: nothing is bought back to make room for an order that is not sent.
    if (full && !s.config.liveOrders) { await finish('skipped', `${full.why}${block}`); return; }
    if (!s.config.liveOrders) {
      const p = await svc.wouldPlace(args);
      // A gate's refusal names the strike it turned down and, where the rule failed, that it was the else strike:
      // the history's Skipped tab then says the whole of why, not only the gate's half.
      const turnedDown = `${leg} ${chosen.strike} @ ${chosen.price}${elseWords(chosen)}${ruleWords(chosen)}${forwarded}`;
      await finish(p.ok ? 'would-place' : 'refused', p.ok ? `live orders off: would ${what}` : `refused: ${turnedDown} — ${failureText(p)}${block}`);
      if (p.ok) this.clusterLog.note(svc.accountId, leg, now);
      return;
    }
    let placed = what;
    if (full) {
      // The gates first, without sending: a sale is bought back only for an order they would take.
      const p = await svc.wouldPlace(args);
      if (!p.ok) { await finish('refused', `${what} -- refused: ${failureText(p)} (at the cap: nothing bought back)`); return; }
      const room = await this.makeRoom(openNow, full.side, swap);
      if (!room.ok) { await finish('skipped', `${full.why} -- ${room.why}${block}`); return; }
      placed = `${what} · made room: ${room.words}`;
    } else if (everySwap.on && !re && signalSwapPctAt(everySwap, istMinutes(now)) !== null) {
      /*
       * Under the cap with "swap on every signal" on: the sale that has kept the most -- `everySwap.pct` or more -- is
       * looked for on the prices the desk already holds (nothing asked of Delta); found, the gates are asked first, as at
       * the cap, so nothing is bought back for an order they would refuse; then it is bought back and the signal sold.
       * None found, or the buy-back not gone through: the signal is sold as ever -- this never costs a signal its entry.
       *
       * Looked for on every account together (owner, 27 Nov 2026: "entry on the signal's account, but the swap exit --
       * all accounts combined, the top TGT% exits"): the sale that has kept the most anywhere on the desk is bought back on
       * its own account, and the signal is sold here, on this one. The cap swap above stays this account's own.
       */
      // The share kept that is in force now: the time row this minute is in (30 Nov 2026; one row over the day by default).
      const pick = await this.swapPickDesk({ ...everySwap, pct: signalSwapPctAt(everySwap, istMinutes(now))! });
      if (!pick.ok && pick.why === 'quota') placed = `${what} · not swapped: Delta's quota for this account is at ${pick.usedPct}%`;
      if (pick.ok) {
        const p = await svc.wouldPlace(args);
        if (!p.ok) {
          this.swapping.delete(pick.tradeId);
          await finish('refused', `${what} -- refused: ${failureText(p)} (nothing bought back)`);
          return;
        }
        const out = await this.buyBackDesk(pick, svc);
        placed = out.ok ? `${what} · swapped: ${out.words}` : `${what} · not swapped: ${out.why}`;
      }
    }
    const res = await svc.place(args);
    if (!res.ok) {
      const why = res.precheck ? failureText(res.precheck) : 'refused';
      await finish('refused', `${placed} -- refused: ${why}`);
      if (refusalAlerts(res.precheck)) this.alert((ctx) => signalRefusedAlert(s.name, placed, why, now, ctx));
      return;
    }
    await finish('placed', placed, res.state.tradeId);
    this.clusterLog.note(svc.accountId, leg, now);
    this.alert((ctx) => runAlertFor({ strategy: s.name, status: 'placed', detail: placed, failedLegs: [], at: now }, ctx));
  }

  /** Each account's sales by side, for the sell burst lots (`CLUSTER_LOTS_KEY`). */
  private readonly clusterLog = new ClusterLog();
  /** Buy-backs made to make room at the cap, by account: when, for the per-minute limit (`CAP_SWAP_KEY`). */
  private readonly swapTimes = new Map<string, number[]>();
  /** Sales being bought back to make room, so two signals in one moment do not both count on the same one. */
  private readonly swapping = new Set<string>();

  /**
   * Buy back the account's open sale that has kept the most of its premium -- `swap.pct` per cent or more, on `side` where
   * the side's own limit is what is full -- to make a place for a signal at the cap (`CAP_SWAP_KEY`). Priced at the ask
   * (`closePriceOf`), on the board in memory: free, where asking Delta for a few hundred open sales would not be. A sale
   * already closing, part-filled, or with no fresh price is not weighed. Done: the close is sent and the trade is closing.
   */
  private async makeRoom(
    openNow: readonly SwapTrade[],
    side: 'CE' | 'PE' | null,
    swap: CapSwap,
  ): Promise<{ ok: true; words: string } | { ok: false; why: string }> {
    const pick = await this.swapPick(openNow, side, swap, this.swapTimes);
    if (!pick.ok) {
      return {
        ok: false,
        why: pick.why === 'per-minute' ? `${swap.perMin} sales already bought back this minute to make room`
          : pick.why === 'quota' ? `Delta's quota for this account is at ${pick.usedPct}% (no swap at ${SWAP_QUOTA_PCT}% or more): nothing bought back to make room`
          : `no open ${side ? `${side} ` : ''}sale has kept ${swap.pct}% of its premium to make room`,
      };
    }
    const out = await this.buyBack(openNow, pick, this.swapTimes, 'to make room at the cap for a new signal');
    return out.ok ? out : { ok: false, why: `the buy-back of ${out.symbol} to make room did not go (${out.note})` };
  }

  /** Buy-backs made by "swap on every signal", by account: when, for its own per-minute limit (`SIGNAL_SWAP_KEY`). */
  private readonly signalSwapTimes = new Map<string, number[]>();

  /**
   * The open sale to buy back, if any: of those on `side` (either when null), fully filled, not closing and not already
   * being bought back, the one that has kept the most of its premium -- `swap.pct` per cent or more -- priced at the ask on
   * the board the desk holds (`CAP_SWAP_QUOTE_FRESH_MS` fresh). Held to `swap.perMin` a minute, counted in `times`.
   */
  private async swapPick(
    openNow: readonly SwapTrade[],
    side: 'CE' | 'PE' | null,
    swap: CapSwap,
    times: Map<string, number[]>,
  ): Promise<{ ok: true; tradeId: string; kept: number } | { ok: false; why: 'per-minute' | 'none' } | { ok: false; why: 'quota'; usedPct: number }> {
    const svc = tradingService();
    const key = String(svc.accountId ?? 'desk');
    const now = this.now();
    const recent = (times.get(key) ?? []).filter((t) => now - t < 60_000);
    times.set(key, recent);
    if (recent.length >= swap.perMin) return { ok: false, why: 'per-minute' };
    const used = svc.quotaUsedPct();
    if (used >= SWAP_QUOTA_PCT) return { ok: false, why: 'quota', usedPct: Math.round(used) };
    const live = svc.mode === 'live';
    const priced = new Map<string, number | null>();
    const askOf = async (symbol: string, position: number): Promise<number | null> => {
      if (!priced.has(symbol)) {
        let q: { bid?: number | null; ask?: number | null; ts?: number } | null = cachedQuote(symbol);
        if (q && q.ts !== undefined && now - q.ts > CAP_SWAP_QUOTE_FRESH_MS) q = null;
        // Off the live desk the board is not kept: the exchange's own answer, which costs nothing there.
        if (!q && !live) q = await svc.quote(symbol).catch(() => null);
        priced.set(symbol, closePriceOf(position, q, null));
      }
      return priced.get(symbol)!;
    };
    const cands: SwapCandidate[] = [];
    for (const t of openNow) {
      const st = t.state;
      if (st.position >= 0 || st.entrySize < st.requestedSize || st.closing || this.swapping.has(st.tradeId)) continue;
      if (ownExits(t.plan)) continue;   // a burst sale: its own exits (below)
      if (st.phase !== 'protected' && st.phase !== 'position_open' && st.phase !== 'unprotected') continue;
      if (st.entryAvgPrice === null || !(st.entryAvgPrice > 0)) continue;
      if (side !== null && t.plan.optionSide !== side) continue;
      cands.push({ tradeId: st.tradeId, side: t.plan.optionSide, soldAt: st.entryAvgPrice, askNow: await askOf(t.plan.symbol, st.position) });
    }
    const pick = pickCapSwap(cands, side, swap.pct);
    return pick ? { ok: true, ...pick } : { ok: false, why: 'none' };
  }

  /**
   * The sale to buy back for "swap on every signal", looked for on **every account's** desk (27 Nov 2026): the one that has
   * kept the most of its premium anywhere -- `swap.pct` (the signal account's) or more -- priced as `swapPick` prices them,
   * on the board the desk holds. An account whose Delta quota is at `SWAP_QUOTA_PCT` or more offers none: its buy-back
   * would be an order on that busy login. The per-minute limit is the signal account's, as before.
   *
   * Claimed the moment it is picked, before any await: one signal reaches every account at once, and each account's
   * runner then takes the next sale down -- never two buy-backs of one sale. The claim is let go by `buyBackDesk`, or by
   * the caller when the gates refuse the signal before anything is bought back.
   */
  private async swapPickDesk(swap: CapSwap): Promise<
    | { ok: true; tradeId: string; kept: number; desk: TradingService; symbol: string; soldAt: number }
    | { ok: false; why: 'per-minute' | 'none' }
    | { ok: false; why: 'quota'; usedPct: number }
  > {
    const here = tradingService();
    const key = String(here.accountId ?? 'desk');
    const now = this.now();
    const recent = (this.signalSwapTimes.get(key) ?? []).filter((t) => now - t < 60_000);
    this.signalSwapTimes.set(key, recent);
    if (recent.length >= swap.perMin) return { ok: false, why: 'per-minute' };
    const cands: DeskSwapCandidate[] = [];
    let busiest: number | null = null;
    for (const desk of tradingServices()) {
      const used = desk.quotaUsedPct();
      if (used >= SWAP_QUOTA_PCT) { busiest = Math.max(busiest ?? 0, used); continue; }
      const live = desk.mode === 'live';
      const priced = new Map<string, number | null>();
      for (const t of await desk.openTrades()) {
        const st = t.state;
        if (st.position >= 0 || st.entrySize < st.requestedSize || st.closing || this.swapping.has(st.tradeId)) continue;
        // A burst sale keeps to its own exits (17 Dec 2026): deep in profit is where its trail is holding on, not a place to make.
        if (ownExits(t.plan)) continue;
        if (st.phase !== 'protected' && st.phase !== 'position_open' && st.phase !== 'unprotected') continue;
        if (st.entryAvgPrice === null || !(st.entryAvgPrice > 0)) continue;
        if (!priced.has(t.plan.symbol)) {
          let q: { bid?: number | null; ask?: number | null; ts?: number } | null = cachedQuote(t.plan.symbol);
          if (q && q.ts !== undefined && now - q.ts > CAP_SWAP_QUOTE_FRESH_MS) q = null;
          if (!q && !live) q = await desk.quote(t.plan.symbol).catch(() => null);
          priced.set(t.plan.symbol, closePriceOf(st.position, q, null));
        }
        cands.push({ tradeId: st.tradeId, side: t.plan.optionSide, soldAt: st.entryAvgPrice, askNow: priced.get(t.plan.symbol)!, desk, symbol: t.plan.symbol });
      }
    }
    // Picked and claimed in one step, with nothing awaited between: another account's runner may be at this same line.
    const pick = pickDeskSwap(cands, swap.pct, this.swapping);
    if (!pick) return busiest !== null && !cands.length ? { ok: false, why: 'quota', usedPct: Math.round(busiest) } : { ok: false, why: 'none' };
    this.swapping.add(pick.tradeId);
    return { ok: true, tradeId: pick.tradeId, kept: pick.kept, desk: pick.desk, symbol: pick.symbol, soldAt: pick.soldAt };
  }

  /**
   * Buy back the sale `swapPickDesk` picked, on its own account (27 Nov 2026), under its trade's lock, saying why -- and
   * which account's signal it made way for when that is another's. Counted against the signal account's per-minute limit
   * once it has gone. The claim is let go either way.
   */
  private async buyBackDesk(
    pick: { tradeId: string; kept: number; desk: TradingService; symbol: string; soldAt: number },
    signalDesk: TradingService,
  ): Promise<{ ok: true; words: string } | { ok: false; why: string }> {
    const keptPct = Math.round(pick.kept * 100);
    // Another account's sale -- by its account, not the object: one account may be reached through more than one handle.
    const elsewhere = (pick.desk.accountId ?? null) !== (signalDesk.accountId ?? null);
    const whose = elsewhere ? `account ${pick.desk.accountId ?? '?'} ` : '';
    const forWhom = elsewhere ? `for a new signal on account ${signalDesk.accountId ?? '?'} (swap on every signal, all accounts)` : 'for a new signal (swap on every signal)';
    try {
      const after = await runAsDesk(pick.desk, () => pick.desk.close(pick.tradeId, undefined, `bought back at ${keptPct}% kept ${forWhom}`)).catch(() => null);
      if (!after || (after.position !== 0 && after.phase !== 'exit_pending')) {
        return { ok: false, why: `the buy-back of ${whose}${pick.symbol} did not go (${after?.note ?? 'no answer'})` };
      }
      const key = String(signalDesk.accountId ?? 'desk');
      this.signalSwapTimes.set(key, [...(this.signalSwapTimes.get(key) ?? []), this.now()]);
      return { ok: true, words: `bought back ${whose}${pick.symbol} sold @ ${pick.soldAt} (${keptPct}% kept)` };
    } finally {
      this.swapping.delete(pick.tradeId);
    }
  }

  /** Buy the picked sale back, under its own trade's lock (`svc.close`), saying why; counted in `times` once it has gone. */
  private async buyBack(
    openNow: readonly SwapTrade[],
    pick: { tradeId: string; kept: number },
    times: Map<string, number[]>,
    why: string,
  ): Promise<{ ok: true; words: string } | { ok: false; why: string; symbol: string; note: string }> {
    const svc = tradingService();
    const t = openNow.find((x) => x.state.tradeId === pick.tradeId)!;
    const keptPct = Math.round(pick.kept * 100);
    this.swapping.add(pick.tradeId);
    try {
      const after = await svc.close(pick.tradeId, undefined, `bought back at ${keptPct}% kept ${why}`).catch(() => null);
      if (!after || (after.position !== 0 && after.phase !== 'exit_pending')) {
        const note = after?.note ?? 'no answer';
        return { ok: false, why: `the buy-back of ${t.plan.symbol} did not go (${note})`, symbol: t.plan.symbol, note };
      }
      const key = String(svc.accountId ?? 'desk');
      times.set(key, [...(times.get(key) ?? []), this.now()]);
      return { ok: true, words: `bought back ${t.plan.symbol} sold @ ${t.state.entryAvgPrice} (${keptPct}% kept)` };
    } finally {
      this.swapping.delete(pick.tradeId);
    }
  }

  private async claimAndFinish(s: Strategy, day: string, status: 'refused' | 'skipped', detail: string): Promise<void> {
    const at = this.now();
    if (!await this.store.claim(s.id, day, at)) return;
    await this.store.finish(s.id, day, status, detail);
    this.alert((ctx) => runAlertFor({ strategy: s.name, status, detail, failedLegs: [], at }, ctx));
  }
}


/** A sale with exits of its own that the strategies leave alone: the burst sell's (17 Dec 2026, trading/burst-sell.ts). Not swapped, and not one of a side's trades. */
export const ownExits = (plan: { origin?: string }): boolean => plan.origin === 'burst-sell';
/** An open sale on any account's desk, as "swap on every signal" weighs it across the desk (27 Nov 2026). */
type DeskSwapCandidate = SwapCandidate & { desk: TradingService; symbol: string };
/**
 * The sale "swap on every signal" buys back, across every account (owner, 27 Nov 2026: "all accounts combined, the top
 * TGT%"): of those not already claimed by another account's runner, the one that has kept the most of its premium, at
 * `pct` per cent or more (`pickCapSwap`'s rule, any side). Null: none far enough.
 */
export function pickDeskSwap<C extends SwapCandidate>(cands: readonly C[], pct: number, claimed: ReadonlySet<string>): (C & { kept: number }) | null {
  const free = cands.filter((c) => !claimed.has(c.tradeId));
  const pick = pickCapSwap(free, null, pct);
  if (!pick) return null;
  return { ...free.find((c) => c.tradeId === pick.tradeId)!, kept: pick.kept };
}

/** An open trade as the swaps weigh it (`makeRoom`, `swapPick`). */
type SwapTrade = { plan: { symbol: string; optionSide: 'CE' | 'PE'; origin?: string }; state: { tradeId: string; phase: string; position: number; entryAvgPrice: number | null; entrySize: number; requestedSize: number; closing?: unknown } };

/** Place one leg through the same service the order ticket uses. */
async function svcPlace(
  s: Strategy,
  o: {
    symbol: string; optionSide: 'CE' | 'PE'; strike: number; expiryTs: number;
    lots: number; ask: number | null;
    /** BTC now: what the close-out's room is worked out from, for the hold on a share or points stop. */
    spot: number | null;
    /** How long an order may rest before what is left is cancelled: to the close of the entry window. */
    cancelAfterMs: number;
    /** The leverage it goes out at (`saleLeverageFor`); absent, worked out here. */
    leverage?: number;
  },
): Promise<string> {
  const svc = tradingService();
  const res = await svc.place(placeArgs(s, { ...o, leverage: o.leverage ?? (await svc.saleLeverageFor(o.symbol, o.ask)).leverage }));
  if (!res.ok) throw new Error(res.precheck ? failureText(res.precheck) : 'refused');
  return `${o.optionSide} ${o.strike} x${o.lots}`;
}

/** The order, exactly as both the dry run and the real thing send it. */
function placeArgs(s: Strategy, o: Parameters<typeof svcPlace>[1]) {
  const c = s.config;
  const { ask, cancelAfterMs, spot, ...order } = o;
  /*
   * The three price modes, mapped onto the ticket's own arguments so a
   * scheduled order behaves exactly like a tapped one.
   *
   *   now    no limit at all -- place() reads that as a market order.
   *   offer  rest at the ask and walk toward the bid over `crossAfterSec`. The
   *          last step is the bid only while the spread is within
   *          `maxCrossSpreadPct`; while it is wider the order waits at the mid,
   *          and whatever is still unfilled when the entry window closes is
   *          cancelled. Zero seconds rests until it fills.
   *   set    the price named in the config, resting.
   */
  const limitPrice = c.entryPrice === 'now'
    ? undefined
    : c.entryPrice === 'set'
      ? (c.entryLimit ?? undefined)
      : (ask ?? undefined);
  if (c.entryPrice === 'offer' && limitPrice === undefined) {
    throw new Error('no offer to rest at');
  }
  return {
    ...order,
    strategyId: s.id,
    strategyName: s.name,
    origin: 'strategy' as const,
    /*
     * What the desk's own stop watch judges the level on. The resting stop at
     * Delta still triggers on the mark either way -- it is there so the stop
     * works when this process does not -- so `close` makes this desk patient,
     * not the venue. The strategy form says exactly that.
     */
    monitorOn: s.config.monitorOn ?? 'ltp',
    limitPrice,
    chaseSeconds: c.entryPrice === 'offer' ? c.crossAfterSec : 0,
    // Wait for a tight spread before selling into the bid, and give up at the
    // close of the entry window rather than resting into the day.
    maxCrossSpreadPct: c.entryPrice === 'offer' ? (c.maxCrossSpreadPct ?? DEFAULT_CONFIG.maxCrossSpreadPct) : null,
    // The strategy's own premium floor, when it set one; otherwise the desk's.
    ...(c.minPremiumUsd !== null && c.minPremiumUsd !== undefined ? { minPremiumUsd: c.minPremiumUsd } : {}),
    // And its own Max spread for the order's check, in every entry mode (3 Nov 2026): the form's number, not the desk's 15%.
    maxSpreadPct: c.maxCrossSpreadPct ?? DEFAULT_CONFIG.maxCrossSpreadPct,
    timeoutMs: c.entryPrice === 'offer' && c.crossAfterSec > 0 ? cancelAfterMs : undefined,
    ...exitsNow(s, Date.now()),
    /*
     * A stop asked for as a share or a distance is held inside the close-out (8 Oct 2026). Every strategy order
     * goes out at its own leverage -- the desk's 200x unless the account has leverage by price on (17 Dec 2026) -- and at
     * 200x the exchange closes a short out about 0.25% of BTC over what it was sold for: "300%" of a $70 premium is past that, and the gate refused every such order. Without BTC's
     * price there is no room to work out, and the gate judges the stop as asked, as before.
     */
    ...(spot !== null && spot > 0 ? { stopMaxPoints: stopRoomInside(liquidationRoom({ spot, premium: 0, leverage: o.leverage ?? DEFAULT_LEVERAGE })) } : {}),
  };
}

/**
 * The exits to enter with: the values in force now, in each rule's own mode.
 *
 * Usually the starting values. An entry taken late, inside its grace window,
 * after a step's time, enters with that step's value -- the same value the
 * stepper would move it to twenty seconds later.
 */
export function exitsNow(s: Strategy, nowMs: number) {
  const { target, stop } = exitRules(s.config);
  const minute = istMinutes(nowMs);
  return {
    ...exitAsk(target, exitValueAt(target, s.config.entryTime, minute).value, 'target'),
    ...exitAsk(stop, exitValueAt(stop, s.config.entryTime, minute).value, 'stop'),
  };
}

/** Append to the other leg's trade, through the engine and its gates. */

/**
 * Whether a refused signal is said on the phone. A day stopped by the session loss limit refuses every signal: its own
 * alert said so once (trading/session-loss.ts), so no "SIGNAL NOT TAKEN" for each of them -- the history has every one.
 */
export function refusalAlerts(p: { ok: boolean; failures?: { code: string }[] } | null | undefined): boolean {
  return !(p && !p.ok && (p.failures ?? []).some((f) => f.code === 'SESSION_LOSS_LIMIT'));
}

function failureText(p: { ok: boolean; failures?: { message: string }[] }): string {
  return p.failures?.map((f) => f.message).join('; ') ?? 'refused';
}
