import type { TradeRecord } from '../trading/engine.js';
import { ExchangeUnavailable, VenueRestricted } from '../trading/exchange/port.js';
import { QUOTA_LADDER } from '../observability/desk-metrics.js';
import type { ExitAsk } from '../trading/order-plan.js';
import { istMinutes } from './schedule.js';
import {
  exitAsk, exitRules, exitValueAt, minutesForward, minutesOf, time12,
  type ExitRule, type Strategy,
} from './types.js';

/**
 * Time-based exits: move a strategy's target and stop as the day goes on.
 *
 *   entry 5:30   target 80%
 *   from  7:30   target 85%
 *   from  9:30   target 90%
 *
 * The value in force is a pure function of the clock (`exitValueAt`), so this
 * keeps no schedule of its own. What it keeps is which stage it last put on
 * each trade, so a stage is applied once, when it begins -- not every tick.
 * Applying it every tick would undo a stop somebody moved by hand from the
 * Edit exits sheet twenty seconds after they moved it.
 *
 * That memory is in-process on purpose. After a restart the stage in force is
 * applied once more, which is the safe direction: the position ends up
 * protected at the level the schedule says, and the journal records the move.
 *
 * Everything outside is passed in, so the whole path runs in a test against
 * the real engine on the paper exchange.
 */

export type ExitStepperDeps = {
  /** The strategy's open trades. */
  openTrades: (strategyId: string) => TradeRecord[] | Promise<TradeRecord[]>;
  /**
   * Move the exits: `TradingService.updateExits`, measured off each trade's own
   * entry. `stage` is written on the trade, so a restart carries on from it.
   */
  move: (tradeId: string, ask: ExitAsk, stage: string) => Promise<unknown>;
  /** Said once per trade per stage, keyed by the trade it moved. */
  tell?: (text: string, tradeId: string) => void;
  /**
   * Written on the trade's own journal, for its timeline on the phone (12 Oct 2026): the day's steps once, and each
   * move as it lands. Only ever called for a strategy that has steps, so a fixed target leaves no line.
   */
  note?: (tradeId: string, note: { kind: 'schedule' | 'moved'; title: string; detail?: string }) => Promise<unknown>;
  /**
   * The stop first, the target second (owner, 21 Oct 2026): true while Delta's call quota is to be kept for stops.
   * A target's step then waits -- tried again at the next tick -- and a stop's step goes on: a stop moved by the clock
   * is the stop. Asked for each strategy, whose account's own quota is the one that counts. Absent: never.
   */
  stopsFirst?: (s: Strategy) => boolean;
  /**
   * A stop's step that widens it waits too (2 Dec 2026, 12:30 IST, `DESK_QUOTA_SAFE`): the step moved every open trade's
   * stop 250% -> 500% and its target at once, ~390 trades on one login, and the quota went to 117%. The stop already
   * resting is the tighter one -- the safe side -- so it stays until the quota is back under its line; a step that
   * tightens a stop goes on regardless. Asked per strategy, as `stopsFirst`. Absent: never.
   */
  holdWideningStops?: (s: Strategy) => boolean;
  /**
   * A session square-off running on the strategy's account (22 Nov 2026): no step at all meanwhile -- every trade is
   * being bought back, and a target moved on one about to close only spends the quota the closes need. What is owed is
   * not marked, so a trade still open after it moves at the next tick. Absent: never.
   */
  paused?: (s: Strategy) => boolean;
  now: () => number;
};

/**
 * Above this share of its account's Delta quota a target's step waits for a later tick (21 Oct 2026): a step moves every
 * open trade's target at once -- an edit each, ninety of them -- and the stop watch keeps looking at stops up to 90%.
 * The SL first, the TGT second, the rest after (`QUOTA_LADDER`).
 */
export const TARGET_STEP_QUOTA_PCT = QUOTA_LADDER.target;
/** Above this share a stop's step that widens it waits too (`holdWideningStops`, 2 Dec 2026): the stops' own line. */
export const STOP_STEP_QUOTA_PCT = QUOTA_LADDER.stop;

/**
 * Trades moved at once (30 Oct 2026): one at a time, a step over ~90 trades waited on ~90 Delta edits in turn -- 7 to 8
 * minutes typically, 58 at worst -- and the strategy's entries and exits waited behind it on the same tick. Each trade
 * has its own lock in the engine, so moves on different trades do not meet.
 */
export const EXIT_STEP_CONCURRENCY = 4;

/** "0:0" is the starting values -- what the entry was placed with. */
const START = '0:0';

export class StrategyExitStepper {
  private readonly applied = new Map<string, string>();

  constructor(private readonly d: ExitStepperDeps) {}

  /**
   * Put the stage in force on every open trade of this strategy that does not
   * have it yet. Returns the trades moved.
   */
  async consider(s: Strategy): Promise<string[]> {
    // A bought option's exits are one level each, judged by the desk (and steps are refused for it on save).
    if (!s.enabled || s.config.signal?.action === 'buy') return [];
    if (this.d.paused?.(s)) return [];
    const { target, stop } = exitRules(s.config);
    if (!target.steps.length && !stop.steps.length) return [];

    const minute = istMinutes(this.d.now());
    // After the exit time the position is being closed, and nothing moves it.
    const entry = minutesOf(s.config.entryTime);
    if (minutesForward(entry, minute) >= minutesForward(entry, minutesOf(s.config.exitTime))) return [];

    const t = exitValueAt(target, s.config.entryTime, minute);
    const st = exitValueAt(stop, s.config.entryTime, minute);
    const key = `${t.stage}:${st.stage}`;

    const trades = await this.d.openTrades(s.id);
    const dynamic = target.steps.length > 0 || stop.steps.length > 0;
    const moved: (string | null)[] = trades.map(() => null);
    const notes: { id: string; make: (after: TradeRecord | null) => { kind: 'moved'; title: string; detail: string } }[] = [];
    const step = async (trade: TradeRecord, i: number): Promise<void> => {
      const id = trade.state.tradeId;
      if (trade.state.position === 0 || trade.state.entryAvgPrice === null) return;
      // The day's steps, said once on a trade of a strategy that has any: the first time it is seen holding a position.
      if (dynamic && this.d.note && !(trade.events ?? []).some((e) => e.t === 'exit_step' && e.kind === 'schedule')) {
        await this.d.note(id, { kind: 'schedule', title: scheduleTitle(target, stop), detail: scheduleWords(s, target, stop) }).catch(() => {});
      }
      // The stage written on the trade wins: it survives a restart, this map
      // does not. A trade with neither was placed with the starting values.
      const prev = trade.plan.exitStage ?? this.applied.get(id) ?? START;
      if (prev === key) { this.applied.set(id, key); return; }
      const [prevTarget, prevStop] = prev.split(':');
      // The quota kept for stops: a target's step waits, and a stop's goes on alone -- the stage written says so, so
      // the target's is still owed and moves at a later tick. Asked as each move starts: the moves before it spent quota.
      const holdTarget = String(t.stage) !== prevTarget && (this.d.stopsFirst?.(s) ?? false);
      // A stop's step that widens it, while the quota is kept (`holdWideningStops`): the tighter stop rests meanwhile.
      const stopChanges = String(st.stage) !== prevStop;
      const holdStop = stopChanges && widens(stop, prevStop, st.value) && (this.d.holdWideningStops?.(s) ?? false);
      const stopMoves = stopChanges && !holdStop;
      const targetMoves = String(t.stage) !== prevTarget && !holdTarget;
      if (!targetMoves && !stopMoves) return;
      const stage = `${holdTarget ? prevTarget : t.stage}:${holdStop ? prevStop : st.stage}`;
      // What is said of the move: a held target did not move.
      const tNow = holdTarget ? { ...t, stage: Number(prevTarget) } : t;
      const stNow = holdStop ? { ...st, stage: Number(prevStop) } : st;
      // Only the leg whose stage changed: the other may have been moved by hand.
      const ask: ExitAsk = {
        ...(targetMoves ? exitAsk(target, t.value, 'target') : {}),
        ...(stopMoves ? exitAsk(stop, st.value, 'stop') : {}),
      };
      // What the exits rest at before the move: read now, as the record may be the one the move changes.
      const was = { target: trade.plan.takeProfitPrice, stop: trade.plan.stopPrice };
      // Not marked until it lands: a move that throws is tried again next tick.
      await this.d.move(id, ask, stage);
      this.applied.set(id, stage);
      moved[i] = id;
      this.d.tell?.(stepWords(s, trade.plan.symbol, target, tNow, prevTarget, stop, stNow, prevStop), id);
      notes.push({ id, make: (after) => movedNote(s, target, tNow, prevTarget, stop, stNow, prevStop, was, after) });
    };

    // A few at a time. A trade whose move fails is left for the next tick and the others go on; Delta not answering,
    // or taking nothing new, stops the moves not yet started -- each would only meet it again. The first failure is
    // still thrown, for the runner's log.
    const failed: unknown[] = [];
    let next = 0;
    const worker = async () => {
      while (next < trades.length && !failed.some(venueTrouble)) {
        const i = next++;
        await step(trades[i]!, i).catch((e) => { failed.push(e); });
      }
    };
    await Promise.all(Array.from({ length: Math.min(EXIT_STEP_CONCURRENCY, trades.length) }, worker));

    // On the trades' journals too: what moved, from what, at which step -- and the new buy-back price where it is known,
    // read once for every trade moved.
    if (this.d.note && notes.length) {
      const now = await Promise.resolve(this.d.openTrades(s.id)).catch(() => [] as TradeRecord[]);
      for (const n of notes) {
        const after = now.find((x) => x.state.tradeId === n.id) ?? null;
        await this.d.note(n.id, n.make(after)).catch(() => {});
      }
    }
    // Forget trades that are gone, so the map does not grow for ever.
    const open = new Set(trades.filter((x) => x.state.position !== 0).map((x) => x.state.tradeId));
    for (const id of [...this.applied.keys()]) if (!open.has(id)) this.applied.delete(id);
    if (failed.length) throw failed[0];
    return moved.filter((id): id is string => id !== null);
  }
}

/**
 * Whether a stop's step widens it: its new value past the one of the stage it was at (`holdWideningStops`). A stage
 * that cannot be read is not called widening -- the step goes on, as before.
 */
export function widens(stop: ExitRule, prevStage: string | undefined, next: number): boolean {
  const n = Number(prevStage);
  if (!Number.isInteger(n) || n < 0 || n > stop.steps.length) return false;
  const was = n === 0 ? stop.value : stop.steps[n - 1]!.value;
  // Zero turns a stop off: wider than any level.
  if (next === 0) return was > 0;
  return Number.isFinite(was) && Number.isFinite(next) && was > 0 && next > was;
}

const venueTrouble = (e: unknown) => e instanceof ExchangeUnavailable || e instanceof VenueRestricted;

/** "Dynamic target on" / "Dynamic stop on" / both: which exits move by the clock. */
function scheduleTitle(target: ExitRule, stop: ExitRule): string {
  const which = [target.steps.length ? 'target' : null, stop.steps.length ? 'stop' : null].filter(Boolean).join(' and ');
  return `Dynamic ${which} on`;
}

/** One exit's day in words: "70% · 75% from 11:30 PM · 80% from 1:30 AM". */
function ruleDay(rule: ExitRule): string {
  return [exitWords(rule, rule.value), ...rule.steps.map((st) => `${exitWords(rule, st.value)} from ${time12(st.at)}`)].join(' · ');
}

function scheduleWords(s: Strategy, target: ExitRule, stop: ExitRule): string {
  const parts: string[] = [];
  if (target.steps.length) parts.push(`Target ${ruleDay(target)}`);
  if (stop.steps.length) parts.push(`Stop ${ruleDay(stop)}`);
  return `${parts.join('. ')}. Set by ${s.name}.`;
}

/** The stage a leg was at, in its rule's words: 0 is the starting value, n the nth step. */
function stageWords(rule: ExitRule, stage: string | undefined): string | null {
  const n = Number(stage);
  if (!Number.isInteger(n) || n < 0 || n > rule.steps.length) return null;
  return exitWords(rule, n === 0 ? rule.value : rule.steps[n - 1]!.value);
}

/** What one step did, for the trade's timeline: "Target moved to 75%" / "11:30 PM step · was 70% · buy-back 6 → 5". */
function movedNote(
  s: Strategy,
  target: ExitRule, t: { value: number; stage: number }, prevTarget: string | undefined,
  stop: ExitRule, st: { value: number; stage: number }, prevStop: string | undefined,
  before: { target: number | null | undefined; stop: number | null | undefined }, after: TradeRecord | null,
): { kind: 'moved'; title: string; detail: string } {
  const at = (rule: ExitRule, stage: number) => (stage === 0 ? time12(s.config.entryTime) : time12(rule.steps[stage - 1]!.at));
  const px = (n: number | null | undefined) => (typeof n === 'number' && Number.isFinite(n) ? String(Math.round(n * 100) / 100) : null);
  const titles: string[] = [];
  const details: string[] = [];
  if (String(t.stage) !== prevTarget) {
    titles.push(`Target moved to ${exitWords(target, t.value)}`);
    const was = stageWords(target, prevTarget);
    const a = px(before.target), b = px(after?.plan.takeProfitPrice);
    details.push([`${at(target, t.stage)} step`, was ? `was ${was}` : null, a && b && a !== b ? `buy-back ${a} → ${b}` : b ? `buy-back ${b}` : null].filter(Boolean).join(' · '));
  }
  if (String(st.stage) !== prevStop) {
    titles.push(`Stop moved to ${exitWords(stop, st.value)}`);
    const was = stageWords(stop, prevStop);
    const a = px(before.stop), b = px(after?.plan.stopPrice);
    details.push([`${at(stop, st.stage)} step`, was ? `was ${was}` : null, a && b && a !== b ? `stop ${a} → ${b}` : b ? `stop ${b}` : null].filter(Boolean).join(' · '));
  }
  return { kind: 'moved', title: titles.join(' · '), detail: details.join('. ') };
}

/** "80%" / "10 pts" / "off" -- a value in its rule's own units. */
export function exitWords(rule: ExitRule, value: number): string {
  if (!(value > 0)) return 'off';
  if (rule.mode === 'price') return `at ${value}`;
  return rule.mode === 'points' ? `${value} pts` : `${Math.round(value * 1000) / 10}%`;
}

function stepWords(
  s: Strategy, symbol: string,
  target: ExitRule, t: { value: number; stage: number }, prevTarget: string | undefined,
  stop: ExitRule, st: { value: number; stage: number }, prevStop: string | undefined,
): string {
  const at = (rule: ExitRule, stage: number) => (stage === 0 ? time12(s.config.entryTime) : time12(rule.steps[stage - 1]!.at));
  const parts: string[] = [];
  if (String(t.stage) !== prevTarget) parts.push(`target ${exitWords(target, t.value)} (from ${at(target, t.stage)})`);
  if (String(st.stage) !== prevStop) parts.push(`stop ${exitWords(stop, st.value)} (from ${at(stop, st.stage)})`);
  return `⏱ ${s.name} · ${symbol}: ${parts.join(', ')}`;
}
