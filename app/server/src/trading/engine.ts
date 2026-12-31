import type {
  AddWorking, ExchangeOrder, OptionSide, OrderRole, PlaceOrderRequest, ProductSpec, Quote, TradeEvent, TradeState,
} from './types.js';
import { CHASE_STEPS, DEFAULT_LEVERAGE, exitPriceProblem, protectionFor, stopRoomInside, type ExitAsk } from './order-plan.js';
import type { Candle } from '../market/delta.js';
import { applyEvent, initialTrade, isDone, protectionSize } from './machine.js';
import {
  priceFor, lotsToContracts, slippageOf, stopFillLimit, stopPriceFor, targetTickFor, SLIPPAGE_ALERT_PCT, STOP_LIMIT_MIN_TICKS, STOP_LIMIT_SLACK,
} from './money.js';
import { DEFAULT_LIMITS, precheck, type Failure, type PrecheckResult, type RiskLimits } from './precheck.js';
import { LEVERAGE_STEPS, clampLeverage, fundsRequiredPerContract, liquidationRoom, premiumUsd } from './margin.js';
import { fillChargesUsd } from './charges.js';
import { closeEligibility, closePreview, type ClosePreview } from './close-preview.js';
import { ExchangeUnavailable, OrderGone, OrderRejected, SubmitTimeout, VenueRestricted, isRateLimited, rateLimitedWaitMs, type ExchangePort } from './exchange/port.js';

/**
 * The thing that actually trades.
 *
 * It owns no clock and starts no timers. Time arrives as `now()` and work
 * happens when `poll` is called, which means a test can put a trade through a
 * partial fill, a timeout, a gap through the stop and a restart without waiting
 * for a single millisecond -- and production gets exactly the same code path.
 *
 * Three habits run through every method:
 *   - a client order id is derived from the trade, so a retry after a timeout
 *     can never create a second order;
 *   - after anything unexpected, the exchange is read before anything is sent;
 *   - an exit is always `reduceOnly`, always the opposite side, and always
 *     sized from the position we actually hold.
 */

export type EntryPlan = {
  type: 'limit' | 'market';
  /** For a limit: the price to work. Rounded to the tick before it is sent. */
  limitPrice?: number;
  /**
   * How long a working entry gets before it is cancelled. **Zero means it
   * rests until it fills or somebody cancels it.**
   *
   * Zero is the right default for the way this desk sells. An order resting at
   * the offer is meant to sit there and be taken; cancelling it after five
   * seconds guarantees it never fills, which is exactly what happened -- the
   * order appeared, showed "short 0", and vanished on the next poll.
   *
   * A timeout belongs with `marketFallback`: wait this long for the offer to be
   * taken, then cross and pay the spread.
   */
  timeoutMs: number;
  /** Cross the spread after the timeout, once the gates are re-checked. */
  marketFallback: boolean;
  /**
   * Walk the price toward the bid until it fills.
   *
   * The standard answer for an illiquid options book, and this one is: offering
   * at the ask and waiting is all-or-nothing, and on a 12% spread the offer
   * often just sits there. Stepping concedes a little at a time -- so a market
   * maker who will meet you halfway does, and you keep half the spread instead
   * of none of it.
   *
   * The last step is the bid, which is marketable, so a chase always ends in a
   * fill. It replaces the cruder "wait, then cross" rather than sitting beside
   * it, and it moves the order with an edit rather than a cancel and replace,
   * so the order never leaves the book.
   */
  chase: {
    steps: number;
    everyMs: number;
    /**
     * Sell into the bid only while the spread is at most this, as a fraction of
     * the mid (0.15 = 15%). While it is wider the walk stops at the mid and
     * waits. Null or absent walks all the way to the bid, as the order ticket's
     * "sell at bid after N sec" always has.
     */
    maxCrossSpreadPct?: number | null;
  } | null;
  /**
   * A buy's entry (the burst buy's live row; owner, 16 Dec 2026: "iniku ipidi aachu naaliku ipdi aaka kudatu ... sell retry
   * maari ... safe protection"): while it rests, moved up with the offer -- to the offer now + `slip` -- in place (an edit,
   * the order never leaving the book, as a sale's chase), never over `capPrice`. Only ever up; a book over the cap leaves
   * it resting where it is until its timeout. Absent or null: it rests where it was put. A sale never reads it.
   */
  follow?: { capPrice: number; slip: number } | null;
};

/**
 * Where a chased order should be priced right now.
 *
 * Straight-line from where it started to the current bid, one step per
 * interval, and never below the bid -- offering under the best bid gives away
 * money that was already on the table. Derived from the clock rather than from
 * a counter, so a restart resumes the walk instead of starting it again.
 */
export function chasePrice(i: {
  startedAt: number;
  now: number;
  from: number;
  bid: number;
  steps: number;
  everyMs: number;
}): number {
  if (!(i.steps > 0) || !(i.everyMs > 0) || i.bid >= i.from) return i.bid;
  const step = Math.min(i.steps, Math.floor((i.now - i.startedAt) / i.everyMs));
  if (step <= 0) return i.from;
  return i.from - ((i.from - i.bid) * step) / i.steps;
}

/**
 * The lowest price a chase may walk to right now, or null when the bid itself
 * is allowed.
 *
 * With no limit set, the bid is always allowed. With one, a book wider than the
 * limit holds the walk at the middle of the spread: it still concedes half the
 * spread to a buyer who will meet it there, but never sells into a bid that far
 * under the offer -- 37 bid / 44 offered is a 17% spread, and selling at 37 gives
 * three and a half points away on the spot. A book with no offer cannot be
 * measured, so the walk holds where it is. The moment the spread narrows, the
 * walk carries on to the bid.
 */
export function chaseFloor(bid: number, ask: number | null, maxSpreadPct: number | null): number | null {
  if (maxSpreadPct === null) return null;
  if (ask === null) return Number.POSITIVE_INFINITY;
  if (!(ask > bid)) return null;
  const mid = (bid + ask) / 2;
  if (!(mid > 0)) return null;
  return (ask - bid) / mid <= maxSpreadPct ? null : mid;
}

/** What an alarm is (`EngineDeps.onAlarm`): an exit filled far from its level, the trade's own alarm, or a notice. */
export type AlarmKind = 'slippage' | 'state' | 'notice';

/** Who placed a trade. `burst`: the burst buy's live row (trading/burst-buy.ts, 15 Dec 2026), the one trade this desk buys to open. */
/** `burst-sell`: the burst sell's sale (17 Dec 2026; the burst sell was removed on 24 Dec 2026): kept for its old records only. */
export type TradeOrigin = 'manual' | 'strategy' | 'best-pick' | 'burst' | 'burst-sell';

export type TradeSignal = {
  method: string; n: number; name: string; mode: 'mtf' | 'single'; tf: string; dir: 1 | -1; triggerTime: number;
  /**
   * A re-entry after an option exit (1 Nov 2026): the trade closed, how (`after`), which of that kind in a row this is
   * (`n`), and how many re-entries in all since the signal's own trade (`chain`; absent on the first shape, read as `n`).
   * Which of the trades that exit opened it is, of how many (`entry` of `entries`, 2 Nov 2026; absent before, read as 1 of 1).
   * Absent on the signal's own.
   */
  reentry?: { of: string; n: number; after?: 'stop' | 'target'; chain?: number; entry?: number; entries?: number };
  /**
   * The strike's delta when it was picked, as a size (0.128 for a 0.13-delta call or put; owner, 30 Nov 2026: "entry
   * edukum pothu ena delta note pani, SELL × 2 pakkathula delta tag"). Absent on trades from before it was kept.
   */
  delta?: number;
  /**
   * Set by the screens' read (`trading/entry-delta.ts` `withEntryDeltas`), never stored: `delta` was read off the option's
   * minute record at the entry, for a trade from before the delta was kept.
   */
  deltaApprox?: boolean;
};

export type TradePlan = {
  tradeId: string;
  symbol: string;
  /**
   * The broker account the desk was on when this trade was placed (delta/accounts.ts); written to
   * `trades.broker_account_id` with the row. Absent on a desk with no account, and on trades from before 5 Oct 2026
   * (the column was back-filled for those).
   */
  accountId?: number | null;
  /**
   * Whether the option was sold or bought to open, for the label on Positions and Orders (5 Oct 2026). The
   * engine sells to open, so every trade it places says `sell`; absent -- a trade from before the label --
   * reads as `sell`, which is what it was.
   */
  action?: 'sell' | 'buy';
  /**
   * A bought option's own target and stop (5 Oct 2026), as the strategy gave them: a percentage or points off
   * the price paid, or a price. Nothing rests at the exchange for a bought position -- the desk judges both on
   * the bid, each poll (`longExitIfReached`), beside the signal's levels on the perp. Absent or zero: off.
   */
  longExits?: {
    target?: { mode: 'pct' | 'points' | 'price'; value: number } | null;
    stop?: { mode: 'pct' | 'points' | 'price'; value: number } | null;
  };
  /**
   * The saved strategy that opened this trade, when one did.
   *
   * Absent for anything placed by hand from the ticket. The scheduler needs it
   * to find its own positions at the exit time without closing a trade somebody
   * opened themselves.
   */
  strategyId?: string;
  /**
   * The strategy's name as it was when this order was placed.
   *
   * Stamped rather than looked up, so the label still reads correctly after the
   * strategy is renamed or deleted -- the order record should say what actually
   * happened, not what the settings say today. The id is kept beside it because
   * the id is what everything else joins on; it is not a label. Until 27 Sep
   * 2026 the screen showed the id, so an order placed at 15:55 by a strategy
   * called "3.55" was tagged `5-01-copy`, which reads as 5:01.
   *
   * The screens show the strategy's *current* name, looked up by id
   * (trade.routes.ts `withStrategyName`, 2 Oct 2026: a rename has to reach
   * Positions and Orders); this stamp is what they fall back on once the
   * strategy is deleted.
   */
  strategyName?: string;
  /**
   * Who asked for this trade.
   *
   * Absent on everything opened before the field existed, which is read as
   * "manual" where a strategy did not open it -- the same inference the alert
   * footer has always made, now written down once at the moment it is known
   * rather than guessed at every screen that shows it.
   *
   *   manual     the order ticket
   *   strategy   a saved strategy, at its entry time (`strategyId` says which)
   *   best-pick  the best-pick card's auto-trade, when it is armed
   */
  origin?: TradeOrigin;
  optionSide: OptionSide;
  lots: number;
  entry: EntryPlan;
  /**
   * 1 to 200. Sets the margin behind each lot, and with it how far the option
   * can move before the exchange closes the position out.
   */
  leverage: number;
  /**
   * The contract goes up to `leverage` for this sale (31 Dec 2026, leverage by price with "each sale at its own price"):
   * the sales already open on it have their stops brought inside the nearer close-out first (`followContractLeverage`).
   */
  leverageFollow?: boolean;
  /** Buy-back price that books the win. `null` means no target. */
  takeProfitPrice: number | null;
  /** Buy-back trigger that caps the loss. `null` means no stop -- and the
   * engine will say so, loudly, rather than pretending the trade is protected. */
  stopPrice: number | null;
  /**
   * What the desk's own stop watch judges the level on.
   *
   * `ltp` (the default, and what every trade did before this existed) acts the
   * moment the mark reaches the stop. `close` waits for a bar of the option's
   * own chart to close through it: a wick through a level is not a break, and
   * a thin option's mark can print a price nothing traded at.
   *
   * **The stop resting at Delta still triggers on the mark either way.** It is
   * there so the stop works when this process does not, and taking it off to
   * make `close` absolute would trade a slower exit for no exit at all during
   * an outage. So `close` makes the desk's own watch patient; it does not make
   * the venue's. The strategy form says exactly this.
   */
  monitorOn?: 'ltp' | 'close';
  /**
   * Which stage of its strategy's exit timetable this trade's exits are on
   * ("target:stop", e.g. "2:0"), written when a stage is applied. Kept on the
   * trade so a restart carries on from it: until 30 Sep 2026 it was only in
   * memory, and after a restart the stage in force was applied again -- over
   * any leg moved by hand since.
   */
  exitStage?: string;
  /**
   * The lowest premium this trade may be sold at, when the strategy that
   * placed it set its own (`StrategyConfig.minPremiumUsd`). Absent: the desk's
   * floor. Only a strategy sets it; the ticket's route never passes it through.
   */
  minPremiumUsd?: number;
  /**
   * The widest spread this trade may be sold into, when the strategy that placed it set its own Max spread
   * (`StrategyConfig.maxCrossSpreadPct`, owner, 3 Nov 2026: "spread strategy-la vachu irukala, anka irunthu call
   * paniko, hardcode pana vena"). Absent: the desk's (`DEFAULT_LIMITS.maxSpreadPct`). Only a strategy sets it.
   */
  maxSpreadPct?: number;
  /**
   * Why the exits could not be anchored to the fill, when they could not.
   *
   * Set only where a fixed target or stop was overtaken by the entry itself.
   * It is on the plan rather than in a log line because the screen has to be
   * able to say it: an unprotected position that looks protected is the worst
   * thing this engine can show.
   */
  exitProblem?: string;
  /**
   * The exits as they were asked for -- a share or a distance -- rather than as
   * prices. When present, `takeProfitPrice` and `stopPrice` are worked out from
   * the ACTUAL average fill each time protection is reconciled (`anchorExits`),
   * not from the limit the order was sent at.
   *
   * An offer that walks to the bid, a Bid-now entry, a market entry: each fills
   * somewhere other than the price the ticket showed, and a stop 55 points over
   * "the entry" means 55 over the entry that happened. A leg absent here is
   * pinned: its price stands as set (a level typed as a price on an open
   * position, or a plan written before this existed).
   */
  exitAsk?: ExitAsk;
  /**
   * Exits on the underlying -- the BTC perpetual -- rather than on the option's
   * own price (2 Oct 2026, signal strategies: the signal's SL and TGT are perp
   * levels, and the option is sold to ride them).
   *
   * `dir` is the signal's: +1 a BUY, traded as a short put, which wins as BTC
   * rises; -1 a SELL, a short call. The desk buys the option back at the market
   * the moment the perp's last trade reaches `stop` (against the signal) or
   * `target` (with it). Written on the plan, so a restart carries on watching.
   * The premium stop resting at Delta stays as the backstop: this watch lives in
   * this process, and a stop must still work when the process does not.
   */
  underlying?: {
    dir: 1 | -1; stop: number | null; target: number | null; source: string;
    /** The perp's price when the trade was entered: the zone fill, or the last trade at the signal. For the labels. */
    entry?: number | null;
    /**
     * Set by the screens' read (trade.routes.ts `withPerpEntries`), never stored: `entry` is the perp's average
     * traded price over the minute the option filled, for a trade placed before the exact price was kept.
     */
    entryApprox?: boolean;
  };
  /**
   * The signal a signal strategy traded: which method, which way of reading,
   * which timeframe, which direction, and its candle (epoch seconds). For the
   * labels on Positions and Orders and the Telegram alerts.
   */
  signal?: TradeSignal;
  expect: { underlying: string; optionSide: OptionSide; strike: number; expiryTs: number };
};

export type TradeRecord = { state: TradeState; plan: TradePlan; events: TradeEvent[] };

/** Whether an ask carries a stop at all. */
const asksStop = (a: ExitAsk | undefined) => !!a && ((a.stopLossPct ?? 0) > 0 || (a.stopLossPoints ?? 0) > 0);

/**
 * The exits re-read off the actual average fill. Pure: the same record back
 * when nothing moves, so a caller can tell "unchanged" by identity.
 */
export function anchorExits(rec: TradeRecord): TradeRecord {
  const ask = rec.plan.exitAsk;
  const avg = rec.state.entryAvgPrice;
  if (!ask || avg === null || !(avg > 0)) return rec;

  /*
   * A fixed price that the fill has overtaken is not a stop.
   *
   * `stopAt: 70` means seventy whatever the entry -- which is what a strategy
   * wants right up until the entry fills at seventy-five. Then the "stop" sits
   * *under* the position: `stopIfReached` sees the mark already past it and
   * closes at the market within a second of entering, and the day's record
   * shows a trade that opened and shut for a loss with nobody able to say why.
   * The same in reverse for a fixed target the fill has already passed.
   *
   * The engine refuses to anchor to a broken price rather than acting on it.
   * `protect()` then reports `no stop`, loudly, which is the true state: this
   * position is not protected and a person has to decide, because every
   * automatic answer here -- move the stop, close the trade, ignore it --
   * spends the operator's money on a guess about what they meant.
   */
  const broken = exitPriceProblem(avg, ask);
  if (broken !== null) {
    return {
      ...rec,
      plan: {
        ...rec.plan,
        // Keep whichever leg is still valid; drop the one the fill overtook.
        takeProfitPrice: (ask.takeProfitAt ?? 0) > 0 && !(ask.takeProfitAt! < avg)
          ? null : rec.plan.takeProfitPrice,
        stopPrice: (ask.stopAt ?? 0) > 0 && !(ask.stopAt! > avg) ? null : rec.plan.stopPrice,
        exitProblem: broken,
      },
      /*
       * `wantsProtection` stays as it was. The strategy did ask for a stop and
       * there is none on -- that is exactly the state the alarm exists for.
       * Turning it off here would leave an unprotected position looking like
       * a trade that chose to run without one.
       */
      state: rec.state,
    };
  }

  const p = protectionFor(avg, ask);
  const tp = p.takeProfitPrice === undefined ? rec.plan.takeProfitPrice : p.takeProfitPrice;
  const sl = p.stopPrice === undefined ? rec.plan.stopPrice : p.stopPrice;
  if (tp === rec.plan.takeProfitPrice && sl === rec.plan.stopPrice) return rec;
  return {
    ...rec,
    plan: { ...rec.plan, takeProfitPrice: tp, stopPrice: sl },
    state: { ...rec.state, wantsProtection: sl !== null },
  };
}

/**
 * The journal, as the engine sees it.
 *
 * Every call is awaited, `save` above all: the engine sends protection only
 * once the fill that needs it is on disk, and a fire-and-forget write would
 * let the two cross. The database is PostgreSQL in the desk and a Map in the
 * matrix; the engine cannot tell, which is the point.
 */
export interface TradeStore {
  save(rec: TradeRecord): Promise<void>;
  get(tradeId: string): Promise<TradeRecord | null>;
  all(): Promise<TradeRecord[]>;
  open(): Promise<TradeRecord[]>;
}

export class MemoryTradeStore implements TradeStore {
  private byId = new Map<string, TradeRecord>();
  async save(rec: TradeRecord) { this.byId.set(rec.state.tradeId, rec); }
  async get(id: string) { return this.peek(id); }
  async all() { return this.rows(); }
  async open() { return this.rows().filter((r) => !isDone(r.state)); }
  /** For tests: the same answers, without the await. */
  peek(id: string): TradeRecord | null { return this.byId.get(id) ?? null; }
  rows(): TradeRecord[] { return [...this.byId.values()]; }
}

/** One order's fills as heard on the private socket, added up (`EngineDeps.heardFills`). */
export type HeardOrder = { orderId: string; clientOrderId: string; side: 'buy' | 'sell'; size: number; price: number; at: number };

export type EngineDeps = {
  exchange: ExchangePort;
  /**
   * Where a short's stop is judged (owner, 29 Nov 2026: "SL trigger Delta side-la, namma side fallback mattum"). `exchange`:
   * the stop order rests at Delta at the stop itself, armed by the mark, and Delta triggers it; the desk only steps in as
   * the fallback (`exchangeStopFallback`). `desk` (absent): the desk judges the stop on the offer and a backstop rests
   * further out, as before. Production reads `DESK_STOP_AT` (trading/service.ts).
   */
  stopAt?: StopAt;
  /**
   * Delta's rate limit met with the exits left as they rest (2 Dec 2026, `DESK_QUOTA_SAFE`): an edit the limit refused
   * leaves the order where it is -- no cancel-and-replace into the same refusal -- the position is not called unprotected
   * while its stop rests, and the change is tried again when Delta's named wait is over, not after a doubling back-off.
   * Absent or false: as before. Production reads `DESK_QUOTA_SAFE` (trading/service.ts).
   */
  quotaSafe?: boolean;
  /**
   * The close guard (16 Dec 2026, owner: "fix all best pratice and deploy"; `DESK_CLOSE_GUARD`, on unless `off`). At the
   * 14:48 crash a buy-back went out, Delta gave no answer, and the stop watch sent a second one ten seconds later: both
   * filled, and a 1-lot sale became a 1-lot long. Then 456 closes Delta refused (`no_position_for_reduce_only`) in 48
   * minutes. With it: (1) no close is sent while this trade's last close is still working or unanswered -- it is looked up
   * by its id first, and only a close known gone (cancelled, refused, not found) is followed by another; (2) a close Delta
   * refuses for having no position to reduce reads the trade from Delta again and holds further closes of it for
   * `CLOSE_HOLD_MS`. The stop resting at Delta is untouched either way.
   */
  closeGuard?: boolean;
  /**
   * The desk's own stop closes of one contract as one order (18 Dec 2026, `close-together.ts`): from how many trades, or
   * null for trade by trade, as before. Absent: as before. Read at each look, so the switch acts at once.
   */
  closeTogetherFrom?: () => number | null;
  /**
   * This account's fills as Delta's private socket said them, for orders with these ids or of this trade's stem
   * (18 Dec 2026): asked when a position is gone at Delta and the REST reads explain none of it. One row an order, summed.
   */
  heardFills?: (symbol: string, stem: string, clientOrderIds: readonly string[]) => Promise<HeardOrder[]>;
  store: TradeStore;
  now: () => number;
  limits?: RiskLimits;
  /** Master switch. Off means every open is refused before it is built. */
  tradingEnabled?: boolean;
  /** Why a new entry must wait on this account, or null (a session squared off at its loss limit, session-loss.ts). */
  entryBlock?: () => string | null;
  /** False while the price feed is down or resyncing. */
  feedHealthy?: () => boolean;
  /** Today's realised P&L, in USD. */
  dayPnlUsd?: () => number | Promise<number>;
  /** BTC spot, for the margin and liquidation model. */
  spot?: () => number | null;
  /**
   * Something the desk should be told about out loud.
   *
   * The plan travels with it because the handler has to name the contract, and
   * looking it up again from the store would be a second read of a record the
   * caller is already holding.
   *
   * `kind` (10 Nov 2026): every alarm reached the phone as "EXIT MISSED ITS PRICE ... the order was filled", the one
   * message written for an exit filled far from its level -- so a trade with no stop arrived twice, once as NO
   * STOP-LOSS and once as a fill that never happened. `slippage`: that exit. `state`: the trade's own alarm, which its
   * event's problem alert already says (NO STOP-LOSS). Anything else is a notice of its own.
   */
  onAlarm?: (trade: TradeState, message: string, plan: TradePlan, kind?: AlarmKind) => void;
  /** Pause before a confirming read (`syncPosition`). Tests pass one that does not wait. */
  wait?: (ms: number) => Promise<void>;
  /** How long a poll waits for the exchange to answer its order lookups (`LOOKUP_BUDGET_MS`); a test sets it short. */
  lookupBudgetMs?: number;
  /**
   * Every journal event as it is written, with the trade either side of it.
   *
   * For telling a person what happened -- a phone alert when something fills.
   * Called only from `commit`, never from replay, so a restart that rebuilds
   * the trades from the journal does not announce yesterday's fills again.
   */
  onEvent?: (event: TradeEvent, before: TradeState, after: TradeState, plan: TradePlan) => void | Promise<void>;
  /** A failure the engine carried on past. Best-effort, but not silent. */
  onSwallowed?: (what: string, order: { orderId: string; symbol?: string }, error: Error) => void;
  /**
   * The option's own candles, for a stop watched on the close.
   *
   * Injected rather than imported so a test can hand the engine a series
   * without a network, and so an engine built without it simply cannot use
   * close-watching -- which is safer than one that silently falls back to the
   * touch and tells nobody.
   */
  candles?: (symbol: string, startSec: number, endSec: number, resolution: string) => Promise<Candle[]>;
  /**
   * The BTC perpetual's last trade, for exits on the underlying (`plan.underlying`).
   * Injected for the same reason as `candles`: an engine without it cannot act on
   * an underlying level, which is safer than one that guesses one.
   */
  underlying?: () => { price: number; at: number } | null;
  /**
   * The highest and the lowest the perpetual traded at or after `sinceMs`, off the same tape, with when (8 Oct 2026).
   * A level is reached when any trade reaches it, not only when the last one is still there: without this, a print
   * through the stop that came back inside before the desk looked was not a stop at all.
   */
  underlyingRange?: (sinceMs: number) => PerpRange | null;
  /**
   * The contract's quote off the board in memory, dated by Delta's own time (22 Oct 2026). The fast watch's look is
   * judged on it when it is under `BOARD_QUOTE_FRESH_MS` old -- one request to Delta fewer before a stop's buy-back,
   * and the same board the watch saw the stop on -- and on a quote asked of Delta otherwise. Absent: always asked.
   */
  boardQuote?: (symbol: string) => Quote | null;
};

/** The perp's extremes over a stretch of the tape. */
export type PerpRange = { high: number; highAt: number; low: number; lowAt: number };

/**
 * How far back a look at the perp's levels reaches: every trade of the perp in this window, but never one from
 * before the option filled. Longer than any gap between two looks -- the loop polls every second, the fast watch on
 * every print -- so a touch between looks is still a touch when the desk next looks.
 */
export const UNDERLYING_LOOKBACK_MS = 120_000;

export type OpenResult =
  | { ok: true; state: TradeState }
  | { ok: false; state: TradeState; precheck: PrecheckResult };

/** More of the same contract, sold under an open trade. */
export type AddRequest = {
  /** Contracts. */
  size: number;
  /** Where the sell starts: the offer, usually. Never below `floorPrice`. */
  limitPrice: number;
  /** Walk toward the bid over this many seconds, like an entry. Zero rests. */
  chaseSeconds: number;
  /** Sell into the bid only while the spread is at most this; wider, it waits at the mid. */
  maxCrossSpreadPct: number | null;
  /** Never sold below this. */
  floorPrice: number;
  /** Whatever has not filled after this long is cancelled. */
  timeoutMs: number;
  source: AddWorking['source'];
};

export type AddResult =
  | { ok: true; state: TradeState }
  | { ok: false; reason: string; precheck?: PrecheckResult };

/** What an add would do. `ok: false` with no failures is an ineligible trade, not a gate. */
export type AddPreview = {
  ok: boolean;
  reason: string | null;
  failures: Failure[];
  quote?: Quote | null;
  size?: number;
  newSize?: number;
  newAvgPrice?: number;
  creditUsd?: number;
  entryChargesUsd?: number;
  marginUsd?: number | null;
};

/**
 * Whether this trade can take an add at all, in words, or null when it can.
 *
 * One place, read by the preview and by the add itself, so the sheet can never
 * offer what the engine then refuses on a check the sheet did not know about.
 */
export function addEligibility(s: TradeState, size: number): string | null {
  if (s.adding) return 'an add is already working on this position';
  if (s.position >= 0) return 'nothing short to add to';
  if (s.phase !== 'protected' && s.phase !== 'position_open' && s.phase !== 'unprotected') {
    return `the position is ${s.phase.replace('_', ' ')}`;
  }
  if (!(size > 0) || !Number.isInteger(size)) return 'size must be a whole number above zero';
  return null;
}

/**
 * When a trade's entry window ends, read off its journal: the first entry it sent, plus the plan's `timeoutMs`. Undefined
 * with no entry sent or no window -- as the in-memory deadline would be.
 */
export function entryDeadlineOf(rec: Pick<TradeRecord, 'events' | 'plan'>): number | undefined {
  const sent = rec.events.find((e) => e.t === 'entry_submitted');
  const ms = rec.plan.entry?.timeoutMs;
  return sent && typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? sent.at + ms : undefined;
}

/** How long to wait before trying protection again after a refusal. */
const PROTECT_RETRY_MS = 2_000;
/**
 * How long a poll waits for the exchange to say how the trade's three orders stand, before going on without it.
 *
 * 11 Oct 2026, 08:13 IST, live: the perp reached a signal's stop while Delta was not answering
 * `/v2/orders/history` -- one read timed out twice (16s), one came back a server error. Those reads are the poll's
 * first step, taken under the trade's queue, and the perp's levels are judged after them: so the stop waited on a
 * read that had nothing to tell it, and the fast watch (`UnderlyingWatch`) waited behind the same queue. A lookup
 * can be four reads deep, each 8s twice.
 *
 * A lookup that has not answered in this long is treated as one that could not be asked -- which the poll already
 * allows for (each catches to null) -- and the poll goes on to judge the exits on what the desk holds. The next
 * poll, a second later, asks again. Three seconds: a healthy lookup is a fraction of one.
 */
const LOOKUP_BUDGET_MS = 3_000;
/**
 * How old a quote may be before the desk refuses to act on it.
 *
 * Everything below closes a position on the strength of one number. A mark from
 * a minute ago is not evidence about now, and acting on it would exit a trade
 * because the feed stalled rather than because the price moved.
 */
const MARK_STALE_MS = 15_000;
/** How long the last balance Delta answered stands in for one it refuses (`balanceForGate`). */
export const BALANCE_HOLD_MS = 5 * 60_000;
/** A target the look-up cannot find anywhere is put back only after it has been missing this long (`protect`). */
export const TARGET_NOWHERE_MS = 60_000;
/**
 * An unfilled entry the look-up cannot find anywhere is given up only after its window has ended and it has been
 * missing this long, read after read (`entryLost`).
 */
export const ENTRY_NOWHERE_MS = 120_000;
/**
 * A waiting entry whose contract has expired, and that Delta still cannot be asked about, is ended this long after the
 * desk first sees it so (`entryExpired`): nothing rests or fills on a settled contract.
 */
export const ENTRY_EXPIRED_WAIT_MS = 10 * 60_000;
/** How long an entry Delta shows "closed" with no fill price is left before the contract's fills decide it (20 Nov 2026). */
export const ENTRY_UNPRICED_MS = 30_000;
/**
 * The board's quote is taken for the fast watch's look while this fresh, by Delta's own time (22 Oct 2026). The socket
 * delivers it about a second after Delta takes it; Delta's own REST answer was 0.8-2.7 s old asked past its CDN, and a
 * request to Delta besides. Older than this -- the socket quiet, the poll the feed -- the quote is asked of Delta.
 */
export const BOARD_QUOTE_FRESH_MS = 2_000;

/**
 * The newer of two readings of a contract's book, by Delta's own time (25 Oct 2026; decision 0007: an age is the
 * newest source's). An entry was judged on Delta's REST ticker alone, and at the busy candle closes (9:30, 11:30,
 * 2:45 PM) that answer was 3 to 6 s old -- 68 orders refused as a stale quote, 25 signals missed by every strategy --
 * while the socket's board, about a second behind Delta, carried the same contracts. Either alone when the other is
 * missing; the REST answer when they are the same age.
 */
/** How long the gate waits before asking a just-stale quote again (`runPrecheck`): past Delta's ~2-3 s ticker refresh
 *  being due, and past the 750 ms one answer is shared across accounts. */
export const STALE_QUOTE_RETRY_WAIT_MS = 1_000;
/** A quote older than this is not asked again: the feed is in trouble, and the entry is refused at once. */
export const STALE_QUOTE_RETRY_WITHIN_MS = 15_000;
export function newestQuote(rest: Quote | null, board: Quote | null): Quote | null {
  if (!board) return rest;
  if (!rest) return board;
  return board.ts > rest.ts ? board : rest;
}
/**
 * How long a leverage the desk set itself is taken as still set. Leverage is a
 * setting on the product at Delta, not on the order; the desk asked for it
 * before every entry -- a whole round trip in front of each order, to set the
 * number it had set a minute before. Ten minutes, so a change made by hand at
 * Delta is not trusted over for long; and forgotten the moment an entry is
 * refused, in case the leverage is why.
 */
export const LEVERAGE_HELD_MS = 10 * 60_000;

/**
 * Which of a signal trade's perp levels a price has reached -- the stop before
 * the target -- or null between them. Pure: the engine's own exit and the fast
 * watch (`underlying-watch.ts`) both ask this, so they cannot disagree.
 */
export function underlyingHit(
  u: { dir: 1 | -1; stop: number | null; target: number | null },
  price: number,
): 'stop' | 'target' | null {
  if (u.stop !== null && (price - u.stop) * u.dir <= 0) return 'stop';
  if (u.target !== null && (price - u.target) * u.dir >= 0) return 'target';
  return null;
}

/**
 * Which level the perp has *traded* at since `sinceMs` -- the last trade, or any trade on the tape in between --
 * and the price and time of the trade that reached it (8 Oct 2026).
 *
 * A stop is a trigger: once a trade prints at it, it has fired, as a stop order at an exchange fires on the trade
 * and does not ask again a second later. Until today the desk asked only whether the *last* trade was through, at
 * the moment the trade's turn came: on 5 Oct the perp printed 85,997.50 through a stop at 85,990.79 and came back
 * inside within the second; the watch saw it, and by the time the engine looked it was back, so the stop closed
 * nothing -- and the trade stayed open 28 minutes more, 82 bought back where 39 was sold.
 *
 * The stop is read before the target, as `underlyingHit` reads them: a stretch that touched both is a stop.
 */
export function underlyingTouched(
  u: { dir: 1 | -1; stop: number | null; target: number | null },
  last: { price: number; at: number } | null,
  range: PerpRange | null,
): { hit: 'stop' | 'target'; price: number; at: number } | null {
  // Against the signal is down for a BUY (dir +1) and up for a SELL; with it, the other way.
  const against = range ? (u.dir > 0 ? { price: range.low, at: range.lowAt } : { price: range.high, at: range.highAt }) : null;
  const along = range ? (u.dir > 0 ? { price: range.high, at: range.highAt } : { price: range.low, at: range.lowAt }) : null;
  if (u.stop !== null) {
    if (last && underlyingHit({ ...u, target: null }, last.price) === 'stop') return { hit: 'stop', ...last };
    if (against && underlyingHit({ ...u, target: null }, against.price) === 'stop') return { hit: 'stop', ...against };
  }
  if (u.target !== null) {
    if (last && underlyingHit({ ...u, stop: null }, last.price) === 'target') return { hit: 'target', ...last };
    if (along && underlyingHit({ ...u, stop: null }, along.price) === 'target') return { hit: 'target', ...along };
  }
  return null;
}

/**
 * How long the offer has to stay at or through the stop before the desk
 * closes. A short is bought back at the offer, so the offer is the price that
 * says the stop is really reached.
 *
 * Three seconds, from 21 Oct 2026 (owner: "first priority: the SL exit -- no slippage, the right price, the right
 * speed"). It was fifteen, to let one stray offer pass; in a market that is moving it was fifteen seconds of the offer
 * running on: over 18-21 Oct the first trade of each burst at its stop filled a median 12.5% past it, and the C-83600
 * went from 64 to 192 inside a minute. The board is refreshed every second, so three seconds is three readings in a
 * row through the stop -- a stray quote is one.
 */
export const STOP_CONFIRM_MS = 3_000;
/**
 * What the backstop resting at Delta is armed by (21 Oct 2026). Delta's mark for a cheap option is not a price on the
 * expiry day: over a week of the desk's minute record the mark was more than twice the offer in 10.8% of the minutes
 * with the offer under 5 and 0.28% with it at 5-20, and almost never above; on 19 Oct the P-82200 was marked 8.8, 32.5,
 * 44.5, 9.5, 42.8, 4.0, 36 in a quarter of an hour against an offer of 6-8. Eighteen backstops fired so, each bought
 * back under the desk's own stop -- a good trade closed for nothing. Armed by the last trade, none of those fifteen in
 * the record would have fired. A premium of `BACKSTOP_LAST_BELOW` or more keeps the mark, which there is a price and the
 * last trade can be stale. Delta refusing the last trade, it goes on the mark (`DeltaExchange.placeOrder`).
 */
export const BACKSTOP_LAST_BELOW = 20;
export const backstopTriggerFor = (entry: number | null | undefined): 'mark' | 'last' =>
  (entry !== null && entry !== undefined && entry > 0 && entry < BACKSTOP_LAST_BELOW ? 'last' : 'mark');

/** Where a short's stop is judged: at Delta, the desk the fallback, or by the desk on the offer (`EngineDeps.stopAt`). */
export type StopAt = 'exchange' | 'desk';
/** `DESK_STOP_AT`: `desk` keeps the stop on the desk's offer watch; anything else, or nothing, puts it at Delta. */
export const stopAtFromEnv = (v: string | undefined): StopAt => (v?.trim().toLowerCase() === 'desk' ? 'desk' : 'exchange');
/** `DESK_QUOTA_SAFE`: `on` (or 1, true, yes) turns on `EngineDeps.quotaSafe` and the exit steps' quota hold; anything else, off. */
export const quotaSafeFromEnv = (v: string | undefined): boolean => /^(on|1|true|yes)$/i.test(v?.trim() ?? '');
/** `DESK_CLOSE_GUARD`: on unless `off` (or 0, false, no) -- `EngineDeps.closeGuard`. */
export const closeGuardFromEnv = (v: string | undefined): boolean => !/^(off|0|false|no)$/i.test(v?.trim() ?? '');
/** How long a trade's closes are held after Delta refused one for having no position to reduce (`EngineDeps.closeGuard`). */
export const CLOSE_HOLD_MS = 60_000;
/** After a daily contract's expiry (17:30 IST), how long before the desk takes it as settled by Delta (`expiredAt`). */
export const EXPIRED_AFTER_MS = 60_000;
/**
 * When a trade's contract expired (ms): its plan's expiry, else the symbol's `ddmmyy` at 12:00 UTC (17:30 IST). Null when
 * neither reads.
 */
export function contractExpiryOf(plan: { symbol: string; expect?: { expiryTs?: number } | null }): number | null {
  const ts = plan.expect?.expiryTs;
  if (typeof ts === 'number' && ts > 0) return ts < 1e12 ? ts * 1000 : ts;
  const m = /-(\d{2})(\d{2})(\d{2})$/.exec(plan.symbol);
  return m ? Date.parse(`20${m[3]}-${m[2]}-${m[1]}T12:00:00Z`) : null;
}
/**
 * The stop at Delta (29 Nov 2026). At 13:52 the P-59000's offer went from 68 to 339 inside forty seconds, past stops at
 * 90-164 on four accounts; the desk saw 339 first, took Delta's backstop off so as not to buy twice, and bought back at
 * the market at 389.9 -- where the backstop, left alone, was a limit at 180 the offer came back to at 14:01. Over 50 days
 * a stop armed by the mark and filled as a limit 15% through earned +Rs 15.7k against the desk's stop on the offer, with
 * 323 fewer stops (an offer alone through a thin book is not a moved market) and no fill at 600% or more.
 *
 * So the order at Delta is the stop itself, armed by the mark at any premium, and the desk does not close on the offer.
 * It closes only as the fallback: the mark through the stop for `EXCHANGE_STOP_WAIT_MS` with the position still held (a
 * limit the market ran past), or the mark at `EXCHANGE_STOP_GUARD_X` times the stop -- never past the backstop, which
 * sits inside the close-out: the exchange closes a short out on its mark, and a limit still waiting there is a liquidation.
 * Judged on the mark, not the offer: an offer runs in a second on an empty book, which is the fill this is here to avoid.
 */
export const EXCHANGE_STOP_WAIT_MS = 120_000;
export const EXCHANGE_STOP_GUARD_X = 2;
/** The level the stop order at Delta rests at: the stop itself with the stop at Delta, else the backstop for it. */
export function restingStopOf(rec: TradeRecord, stopAt: StopAt = 'desk'): number | null {
  if (stopAt === 'exchange') return rec.plan.stopPrice;
  return backstopOf(rec);
}
/** What the stop order at Delta is armed by: the mark with the stop at Delta (the replay's), else `backstopTriggerFor`. */
export const restingTriggerFor = (entry: number | null | undefined, stopAt: StopAt = 'desk'): 'mark' | 'last' =>
  (stopAt === 'exchange' ? 'mark' : backstopTriggerFor(entry));
/**
 * A run, not a stray quote (13 Oct 2026). At 09:02 IST the 83,400 call was offered at 145 and a minute later at
 * 274: thirteen shorts with their stops at 160-172 waited out their fifteen seconds, the exchange's backstop at
 * ~235 fired first, and they were bought back at 254-266 -- about 90 points past the stops. Fifteen seconds keeps
 * one stray offer from closing a good trade; it is too long for a market that is really moving. So:
 *
 *   - the offer AND the mark both at or through the stop: closed at the first look (21 Oct 2026; three seconds
 *     before). Two prices from two sources agreeing is a moved market; the mark alone printing through a quiet
 *     book (26 Sep) is not, and the offer alone keeps its `STOP_CONFIRM_MS`.
 *   - the offer `STOP_RUN_SHARE` of the way from the stop to the backstop: closed at once. The backstop is about
 *     to buy at whatever is offered; the desk's own close, with its price capped, comes first.
 */
export const STOP_CONFIRM_FAST_MS = 0;
export const STOP_RUN_SHARE = 0.5;

/**
 * How long a shared contract's position may fail to add up before the desk
 * says so. A sibling trade absorbs its own fill on its own poll, a second or
 * two later; a minute of it is not that.
 */
export const UNEXPLAINED_ALARM_MS = 60_000;

/**
 * How long an exit the venue would not confirm cancelled may go on being
 * retried before the desk says so. A lookup that failed once is a blip; a
 * minute of them is an order that may still be resting with nothing to cover.
 */
export const LEFTOVER_ALARM_MS = 60_000;
/**
 * A target the exchange keeps cancelling (14 Oct 2026: 3,000 cancels and re-places in a night on contracts shared
 * by 17 to 55 trades). This many of one trade's targets cancelled by the exchange inside `TARGET_CHURN_WINDOW_MS`,
 * and its target is held off the book for `TARGET_HOLD_MS` and said once: re-placing what the exchange takes off
 * again only moves the trouble around a contract's trades. The stop is never held back.
 */
export const TARGET_CHURN_LIMIT = 4;
export const TARGET_CHURN_WINDOW_MS = 10 * 60_000;
export const TARGET_HOLD_MS = 15 * 60_000;
/** How often a held target's contract is looked at for the room its hold was waiting on (`releaseHeldTarget`). */
export const HOLD_RECHECK_MS = 30_000;
/**
 * Delta's own word for "the position's reduce-only room is taken" (14 Oct 2026, read off its `cancellation_reason`
 * once the desk began journaling it): the contract's other trades' orders already cover what is left of the
 * position, and a target put back is cancelled again. Definitive -- held on the first, not after a count.
 */
export const NO_REDUCE_ONLY_ROOM = 'no_position_left_for_reduce_only';
/**
 * How many times one trade's target is put back on the room read off Delta (`targetRoom`) inside
 * `TARGET_RELEASE_WINDOW_MS`: past it, a held target waits on its contract's other trades closing, as before. A loop
 * breaker -- should Delta's room ever be counted otherwise than the desk reads it, a target is not put back every
 * half minute.
 */
export const TARGET_RELEASE_LIMIT = 3;
export const TARGET_RELEASE_WINDOW_MS = 60 * 60_000;
/** A contract's room read once serves the trades looked at in the same moment (`targetRoom`). */
const ROOM_READ_MS = 2_000;
/** How often the account's whole book is read for exits left behind (`sweepOrphans`): two or three reads of weight 3. */
export const ORPHAN_SWEEP_MS = 60_000;
/** An exit younger than this is never called left behind: its trade may be writing it down at this moment. */
export const ORPHAN_MIN_AGE_MS = 30_000;
/** How many unknown orders behind a contract's fills one reconcile looks up, at most. */
export const FILL_LOOKUPS = 40;

/**
 * How long a close has to fill before what is left is sent again (1.5 s from 21 Oct 2026, 3 s before): a stop's close
 * is a limit through the offer, and one a moving market has run past is bought at the market sooner.
 */
export const CLOSE_FOLLOW_UP_MS = 1_500;

/**
 * The price a stop's close is capped at: the offer it was judged on and the same slack as the exchange stop
 * (`STOP_LIMIT_SLACK`, 15%, five ticks at least), rounded up to the tick. It still crosses a normal book; it does
 * not buy whatever is offered on an empty one.
 */
export function closeLimitFor(offer: number, tick: number): number {
  const slack = Math.max(offer * STOP_LIMIT_SLACK, tick * STOP_LIMIT_MIN_TICKS);
  return Math.ceil((offer + slack) / tick - 1e-9) * tick;
}
/** Closes at the market for one exit, the first included, before the desk stops and says so. */
export const MAX_CLOSE_TRIES = 3;

/**
 * The stop resting at Delta is a backstop, not the stop (29 Sep 2026).
 *
 * Delta can only trigger a resting stop on the mark, the last trade or the
 * spot -- and on thin near-expiry options the mark runs far above anything
 * tradeable: on 26 September C-84400 marked 13.8 against a 4.4 / 5.2 book, its
 * 16.0 stop fired a minute after the entry and bought back at 7.9, and the
 * option then expired at 0.1; on 28 September C-83200's 44.2 stop filled at
 * 24.8. So the stop the trader set is judged by the desk, on the offer
 * (`stopIfReached`), and the order at the exchange sits further out -- the
 * stop plus its distance from the entry, at least a quarter of the stop again
 * -- where only a real run or this process being down will reach it.
 *
 * Never past the close-out (8 Oct 2026). At 200x the exchange closes a short out about $203 over its entry, and a
 * 300% stop on a $61 premium (243) put the backstop at 425 -- past the 265 close-out, an order that could never
 * fire: the position is gone first. With `closeOut` known the backstop sits inside it, a twentieth of the room short
 * of it, and never under the stop itself. Without it, as before.
 */
export function backstopFor(stop: number, entry: number | null, closeOut: number | null = null): number {
  const gap = Math.max(entry === null || !(entry > 0) ? 0 : Math.abs(stop - entry), stop * 0.25);
  const far = stop + gap;
  if (closeOut === null || !Number.isFinite(closeOut) || entry === null || !(entry > 0) || !(closeOut > entry)) return far;
  const inside = Math.floor((closeOut - (closeOut - entry) * BACKSTOP_INSIDE_CLOSE_OUT) * 10) / 10;
  return Math.min(far, Math.max(stop, inside));
}

/** How far inside the close-out a capped backstop sits, as a share of the room from the entry to it. */
export const BACKSTOP_INSIDE_CLOSE_OUT = 0.05;

/**
 * Where the exchange closes this short out: its entry plus the room at its leverage, worked from BTC when it was
 * entered -- fixed for the trade, as the margin posted then is, so the backstop does not move with every tick of
 * BTC. Null where BTC at the entry is not known; the backstop is then not capped.
 */
/** Where a short's stop order rests at Delta: the backstop for its stop, inside its close-out. Null with no stop. */
export function backstopOf(rec: TradeRecord): number | null {
  return rec.plan.stopPrice === null ? null : backstopFor(rec.plan.stopPrice, rec.state.entryAvgPrice, closeOutOf(rec));
}

function closeOutOf(rec: TradeRecord): number | null {
  const entry = rec.state.entryAvgPrice;
  const spot = rec.state.perpEntry ?? rec.plan.underlying?.entry ?? null;
  if (entry === null || !(entry > 0) || spot === null || !(spot > 0)) return null;
  const room = liquidationRoom({ spot, premium: entry, leverage: clampLeverage(rec.plan.leverage) });
  return room === null ? null : entry + room;
}
/**
 * A protected sale as it would stand at a higher leverage on its contract (31 Dec 2026, `followContractLeverage`): its
 * stop held inside the nearer close-out -- the room the runner gives a new sale at that leverage (`stopRoomInside`) --
 * and its backstop with it. Null where it cannot be: not protected, no ask to re-read, BTC at entry unknown, or a stop
 * pinned past that room.
 */
export function followedAt(rec: TradeRecord, leverage: number): TradeRecord | null {
  const ask = rec.plan.exitAsk, avg = rec.state.entryAvgPrice;
  const spot = rec.state.perpEntry ?? rec.plan.underlying?.entry ?? null;
  if (rec.state.phase !== 'protected' || !(rec.state.position < 0) || !ask || avg === null || !(avg > 0) || spot === null || !(spot > 0)) return null;
  const most = stopRoomInside(liquidationRoom({ spot, premium: 0, leverage: clampLeverage(leverage) }));
  if (most === undefined) return null;
  const moved = anchorExits({ ...rec, plan: { ...rec.plan, leverage: clampLeverage(leverage), exitAsk: { ...ask, stopMaxPoints: Math.min(most, ask.stopMaxPoints ?? Number.POSITIVE_INFINITY) } } });
  const sl = moved.plan.stopPrice;
  return sl === null || moved.plan.exitProblem || sl - avg > most + 1e-6 ? null : moved;
}

const PROTECT_RETRY_MAX_MS = 60_000;
/** After Delta's named rate-limit wait, this much more before protection is tried again (`quotaSafe`): its clock and ours differ a little. */
export const RATE_RETRY_MARGIN_MS = 250;

const ROLE_CODE: Record<OrderRole | 'exit', string> = {
  entry: 'E', take_profit: 'T', stop_loss: 'S', exit: 'X',
};

/**
 * The id we give an order, in a shape the exchange will take.
 *
 * Delta rejected `C-BTC-82000-090926-1757349123456:entry` as bad_schema: too
 * long, and punctuation it does not allow. So the id is stripped to letters and
 * digits and cut to the tail, which is where the timestamp lives and therefore
 * where the uniqueness is.
 *
 * It stays a pure function of the trade and the role, and that is the part that
 * matters: the same trade asking for the same order twice produces the same id,
 * which is what makes a retry after a timeout safe.
 */
/** How long `syncPosition` waits before reading a flat contract again to confirm it. */
export const FLAT_CONFIRM_MS = 2_000;

export const clientId = (tradeId: string, role: OrderRole | 'exit', n = 0): string =>
  `${clientStem(tradeId)}${ROLE_CODE[role]}${n}`;

/** The part of every client id that names the trade. */
export const clientStem = (tradeId: string): string => tradeId.replace(/[^A-Za-z0-9]/g, '').slice(-18);

/**
 * The trade a client id of ours was made for, on the contract it rests on -- or null. A trade's id is its contract and
 * the moment it was opened (`${symbol}-${ms}`), and its client ids are the id's last 18 letters and digits: the
 * contract's last five, then the moment. Only a candidate: the caller still finds it in the journal.
 */
export function tradeIdOfClientId(symbol: string, clientOrderId: string): string | null {
  const m = /^([A-Za-z0-9]{5})(\d{13})[A-Z]\d+$/.exec(clientOrderId);
  if (!m || symbol.replace(/[^A-Za-z0-9]/g, '').slice(-5) !== m[1]) return null;
  const tradeId = `${symbol}-${m[2]}`;
  return clientStem(tradeId) === `${m[1]}${m[2]}` ? tradeId : null;
}

/** Which of ours an exchange order is, read back off its client id -- or null if it is not ours. */
export function roleOfClientId(clientOrderId: string | null, stem: string): OrderRole | null {
  if (!clientOrderId || !stem || !clientOrderId.startsWith(stem)) return null;
  const code = clientOrderId.charAt(stem.length);
  const role = (Object.keys(ROLE_CODE) as (OrderRole | 'exit')[]).find((r) => ROLE_CODE[r] === code);
  // The rest must be the counter: a stem that happens to prefix another
  // trade's id would carry that trade's stem characters here, not digits.
  return role && /^\d+$/.test(clientOrderId.slice(stem.length + 1)) ? role : null;
}

/** This trade's part of an order that closed several (`ExitWorking.offset`), by the order's client id; null for an order of its own. */
export function partOf(rec: TradeRecord, clientOrderId: string | null): { offset: number; size: number } | null {
  if (!clientOrderId) return null;
  for (const e of rec.events) {
    if (e.t === 'exit_submitted' && e.clientOrderId === clientOrderId && e.closing?.offset !== undefined) return { offset: e.closing.offset, size: e.closing.size };
  }
  return null;
}
/** Which of this trade's orders an exchange order is: by its own client id, or as one that closed it with others. */
const roleFor = (rec: TradeRecord, clientOrderId: string | null): OrderRole | null =>
  roleOfClientId(clientOrderId, clientStem(rec.state.tradeId)) ?? (partOf(rec, clientOrderId) ? 'exit' : null);

/** How long a position gone at Delta is kept on the desk's books while no read can say how it closed (18 Dec 2026). */
export const UNPRICED_FLAT_WAIT_MS = 10 * 60_000;
/** How long `closeTogether` waits for the trades' own queues; a trade busy longer closes on its own. */
const TOGETHER_WAIT_MS = 1_500;
/** Cancels in flight at once while several trades' exits are taken off together. */
const TOGETHER_CANCELS = 10;

/**
 * The stops that sit past their contract's close-out (18 Dec 2026). Delta closes a contract out on its *average* entry, not
 * on each trade's: a sale at 49 on a contract averaging 33.8 had its stop held inside its own room, at 164.6, and the
 * contract's close-out was near 161.9. Each such trade with the hold it should have instead, over its own entry:
 * `CONTRACT_STOP_TO` of the contract's room over the contract's average. Left alone while the stop is inside
 * `CONTRACT_STOP_PAST` of that room: that day at 12:33, 14 of 1,158 stops were past the close-out and 57 past the line;
 * a tighter line moved stops that were in no danger (115 at 95%), and a tighter stop loses. Pure.
 */
export const CONTRACT_STOP_PAST = 0.98;
export const CONTRACT_STOP_TO = 0.95;
export function stopsPastCloseOut(open: readonly TradeRecord[]): { tradeId: string; stopMaxPoints: number }[] {
  const by = new Map<string, TradeRecord[]>();
  for (const r of open) {
    if (!(r.state.position < 0) || !(r.state.entryAvgPrice! > 0)) continue;
    const list = by.get(r.plan.symbol);
    if (list) list.push(r); else by.set(r.plan.symbol, [r]);
  }
  const out: { tradeId: string; stopMaxPoints: number }[] = [];
  for (const recs of by.values()) {
    let lots = 0, entry = 0, spot = 0, leverage = 0;
    for (const r of recs) {
      const s = r.state.perpEntry ?? r.plan.underlying?.entry ?? null;
      const n = Math.abs(r.state.position);
      // One trade whose BTC at the entry is not known: the contract's room is not known either.
      if (s === null || !(s > 0)) { lots = 0; break; }
      lots += n; entry += r.state.entryAvgPrice! * n; spot += s * n;
      leverage = Math.max(leverage, clampLeverage(r.plan.leverage));
    }
    if (lots === 0) continue;
    const avg = entry / lots;
    const room = liquidationRoom({ spot: spot / lots, premium: avg, leverage });
    if (room === null || !(room > 0)) continue;
    for (const r of recs) {
      const ask = r.plan.exitAsk, stop = r.plan.stopPrice;
      if (!ask || stop === null || !((ask.stopLossPct ?? 0) > 0 || (ask.stopLossPoints ?? 0) > 0)) continue;
      if (stop <= avg + room * CONTRACT_STOP_PAST) continue;
      const max = Math.floor((avg + room * CONTRACT_STOP_TO - r.state.entryAvgPrice!) * 10) / 10;
      // Sold so far over the average that no stop fits under its close-out and over its entry: left as asked.
      if (max < r.state.entryAvgPrice! * 0.25 || max >= (ask.stopMaxPoints ?? Number.POSITIVE_INFINITY)) continue;
      out.push({ tradeId: r.state.tradeId, stopMaxPoints: max });
    }
  }
  return out;
}

export class TradeEngine {
  /** When each trade's offer was first seen at or through its stop, for the confirmation. In memory: a restart starts the count again. */
  private readonly stopSince = new Map<string, number>();
  /** Since when each trade's recorded target has been found nowhere (`TARGET_NOWHERE_MS`). In memory: a restart looks again. */
  private readonly targetNowhere = new Map<string, number>();
  /** Since when each unfilled entry has been found nowhere (`ENTRY_NOWHERE_MS`). In memory: a restart looks again. */
  private readonly entryNowhere = new Map<string, number>();
  /** Since when each waiting entry has been seen past its contract's expiry (`ENTRY_EXPIRED_WAIT_MS`). In memory too. */
  private readonly entryExpiredSince = new Map<string, number>();
  /** Since when each entry has read "closed" with nothing priced (`ENTRY_UNPRICED_MS`). In memory: a restart looks again. */
  private readonly entryUnpricedSince = new Map<string, number>();
  /** When each trade's offer and mark were first seen through its stop together (`STOP_CONFIRM_FAST_MS`). In memory, like `stopSince`. */
  private readonly bothSince = new Map<string, number>();
  /** When each trade's mark was first seen through its stop, with the stop at Delta (`exchangeStopFallback`). In memory. */
  private readonly markSince = new Map<string, number>();
  /** Where this engine's stops are judged (`EngineDeps.stopAt`). */
  private get stopAtMode(): StopAt { return this.d.stopAt ?? 'desk'; }
  private get quotaSafe(): boolean { return this.d.quotaSafe === true; }
  /** Trades whose close has been given up on at the market, so that is said once. */
  private readonly gaveUpClosing = new Set<string>();
  /** When a shared contract's position first stopped adding up, per trade, and whether it has been said. */
  private readonly unexplained = new Map<string, { since: number; said: boolean; last: number }>();
  /** Trades with an exit not yet confirmed off the book, since when, and whether it has been said. See `cancelSiblings`. */
  private readonly leftovers = new Map<string, { since: number; said: boolean }>();
  /** When the account's book was last swept for exits no open trade owns (`sweepOrphans`). */
  private orphansSweptAt = Number.NEGATIVE_INFINITY;
  /** Whose an exchange order is, by its client id, once looked up: a contract's fills are read again on each reconcile. */
  private readonly orderOwner = new Map<string, string | null>();
  private readonly limits: RiskLimits;
  /** Set while a trade is being resolved after a timeout. Nothing may be sent. */
  private entryDeadline = new Map<string, number>();
  /** Earliest time protection may be attempted again, per trade. */
  private protectAfter = new Map<string, number>();
  /** The close guard's hold, per trade: no close before this time (`EngineDeps.closeGuard`, `CLOSE_HOLD_MS`). */
  private closeHold = new Map<string, number>();
  /**
   * Trades whose book still owes the plan a change: protection held back for the venue (`restriction`), or one that
   * failed with its orders still resting -- a target left at its old level is not missing, so `missingProtection`
   * never sends it again (18 Oct 2026: the 1:30 step, recorded as done, its targets still at the old price). The poll
   * asks `protect()` again for these, after its back-off. Held in memory; a restart protects every position anyway.
   */
  private readonly protectionOwed = new Set<string>();
  /** When each held target's contract was last looked at for room (`releaseHeldTarget`). */
  private readonly holdCheckedAt = new Map<string, number>();
  /** A held target's alarm, kept for the first recheck: said then only if the room is still not there. */
  private readonly holdUnsaid = new Map<string, string>();
  /** Each contract's room for one more target, as last read (`targetRoom`). */
  private readonly roomRead = new Map<string, { at: number; room: number }>();
  /** One operation at a time per trade. See `withTrade`. */
  private queue = new Map<string, Promise<unknown>>();

  constructor(private readonly d: EngineDeps) {
    this.limits = d.limits ?? DEFAULT_LIMITS;
  }

  /**
   * Serialise everything that touches one trade.
   *
   * The poll loop steps every open trade once a second while the screen can ask
   * for a stop to be moved, a position closed or an order pulled -- and all of
   * those read the trade, decide, and write. Two of them overlapping is not a
   * theoretical race: it put two placements on the same client order id and
   * Delta answered `duplicate_client_order_id`, which reached the user as "the
   * update did not work".
   *
   * A promise chain per trade, rather than a lock, because the work is already
   * asynchronous and ordering is the only thing that has to be guaranteed. A
   * failure does not poison the chain: the next caller runs regardless.
   *
   * Only public entry points take it. The internals -- protect, absorb,
   * cancelSiblings -- assume they are already inside one, so a nested call
   * cannot deadlock against itself.
   */
  /** The book each entry was judged on, held from the gates to the order: written into the journal with it, then dropped. */
  private readonly judgedOn = new Map<string, { bid: number | null; ask: number | null; mark: number | null; at: number }>();

  /** Per product: the leverage this desk last set at Delta, and when. */
  private readonly leverageSet = new Map<number, { leverage: number; at: number }>();

  /**
   * Set the product's leverage at Delta unless this desk set that very number a short while ago.
   * Answers whether it was taken from memory -- not set just now -- so the caller can set it again behind the order.
   */
  private async ensureLeverage(productId: number, leverage: number): Promise<boolean> {
    const held = this.leverageSet.get(productId);
    if (held && held.leverage === leverage && this.now() - held.at < LEVERAGE_HELD_MS) return true;
    this.leverageSet.delete(productId);
    await this.exchange.setLeverage(productId, leverage);
    this.leverageSet.set(productId, { leverage, at: this.now() });
    return false;
  }

  /**
   * The fallback for an entry that went on a remembered leverage: set it again now, behind the order instead
   * of in front of it. The order has not waited for this. If somebody changed the leverage at Delta since the
   * desk last set it, this puts it back before the next entry; and if Delta refuses, the memory is dropped and
   * written down, so the next entry asks first and is refused in the open -- exactly as it was before the
   * leverage was remembered at all.
   */
  private reassertLeverage(productId: number, leverage: number, symbol: string): void {
    void this.exchange.setLeverage(productId, leverage).then(
      () => { this.leverageSet.set(productId, { leverage, at: this.now() }); },
      (e) => {
        this.leverageSet.delete(productId);
        this.note('leverage', { orderId: `leverage:${productId}`, symbol }, e);
      },
    );
  }

  /**
   * Make a contract ready to be sold before the order is due: its product
   * looked up, its leverage set. A signal strategy that enters at the zone
   * calls this when the signal appears, so that when the perp reaches the zone
   * the order is the only thing left to send. Sends no order, changes no trade,
   * and never throws: an entry that was not warmed is only an entry as slow as
   * it was before.
   */
  async warm(symbol: string, leverage: number): Promise<boolean> {
    try {
      const product = await this.exchange.getProduct(symbol);
      if (!product) return false;
      await this.ensureLeverage(product.productId, clampLeverage(leverage));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Leverage by price (17 Dec 2026, strategy/leverage-price.ts): why this sale would move the leverage of a contract a
   * strategy already holds, or null. The strategies ask for the contract's own (`saleLeverageFor`), so for them this is
   * only the last check; a ticket is refused where its leverage is over the one held -- that would bring the close-out of
   * the sale already open nearer than its stop. With every sale at 200x, as without the rule, nothing is ever refused, and
   * a strategy's own 200x entry reads nothing.
   */
  private async leverageClash(plan: TradePlan): Promise<string | null> {
    const asked = clampLeverage(plan.leverage);
    const strategy = plan.origin === 'strategy';
    if (strategy && asked === DEFAULT_LEVERAGE) return null;
    // A sale the contract follows up (31 Dec 2026, `followContractLeverage`) clashes only with a sale held higher: never lowered.
    const follow = strategy && plan.leverageFollow === true;
    const held = (await this.d.store.open()).find((t) => t.plan.symbol === plan.symbol && t.plan.origin === 'strategy' && t.state.tradeId !== plan.tradeId && !isDone(t.state)
      && (follow ? clampLeverage(t.plan.leverage) > asked : strategy ? clampLeverage(t.plan.leverage) !== asked : clampLeverage(t.plan.leverage) < asked));
    return held ? `This contract is already sold at ${clampLeverage(held.plan.leverage)}x on this account: a sale at ${asked}x would change that position's leverage.` : null;
  }

  /**
   * A leverage by price Delta will not have (17 Dec 2026; the desk had only ever sold at 200x): the next of the app's own
   * steps under it, tried once -- lower, so the stop asked for still sits inside the close-out. Null, and the sale is refused
   * as ever: not a strategy's, the desk's own 200x, not a refusal of the number (a rate limit, the venue shut, no answer),
   * or a contract already sold on.
   */
  private async lowerLeverageFor(plan: TradePlan, e: unknown): Promise<number | null> {
    const asked = clampLeverage(plan.leverage);
    if (plan.origin !== 'strategy' || asked === DEFAULT_LEVERAGE || !(e instanceof OrderRejected) || e instanceof VenueRestricted || isRateLimited(e)) return null;
    if ((await this.d.store.open()).some((t) => t.plan.symbol === plan.symbol && t.state.tradeId !== plan.tradeId && !isDone(t.state))) return null;
    return [...LEVERAGE_STEPS].reverse().find((x) => x < asked) ?? null;
  }

  private withTrade<T>(tradeId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.queue.get(tradeId) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    // Swallowed only for the chain's own bookkeeping; the caller still sees it.
    this.queue.set(tradeId, next.then(() => {}, () => {}));
    return next;
  }

  /**
   * A failure we carry on past, written down.
   *
   * Best-effort is the right behaviour for a cancel -- the trade must not stop
   * because one clean-up call failed -- but best-effort and *silent* are not
   * the same thing, and the difference is a week of not knowing why the book
   * disagreed with the screen. The engine keeps going; the log keeps the reason.
   */
  private note(what: string, order: { orderId: string; symbol?: string }, e: unknown): void {
    this.d.onSwallowed?.(what, order, e as Error);
  }

  private get exchange() { return this.d.exchange; }
  private now() { return this.d.now(); }
  private feedHealthy() { return this.d.feedHealthy ? this.d.feedHealthy() : true; }
  private async dayPnl() { return this.d.dayPnlUsd ? await this.d.dayPnlUsd() : 0; }

  private async commit(rec: TradeRecord, ...events: TradeEvent[]): Promise<TradeRecord> {
    let state = rec.state;
    const steps: [TradeEvent, TradeState, TradeState][] = [];
    for (const e of events) {
      const prev = state;
      state = applyEvent(state, e);
      rec.events.push(e);
      steps.push([e, prev, state]);
    }
    const before = rec.state.alarm;
    rec.state = state;
    await this.d.store.save(rec);
    if (state.alarm && state.alarm !== before) this.d.onAlarm?.(state, state.alarm, rec.plan, 'state');
    // Only after the save. The journal is the record; nothing that merely
    // reports on it may stand between an event and the disk, and a listener
    // that throws is its own bug -- it does not get to become the trade's.
    if (this.d.onEvent) {
      for (const [e, prev, next] of steps) {
        const failed = (err: unknown) =>
          this.note('event listener', { orderId: rec.state.tradeId, symbol: rec.state.symbol }, err);
        try {
          // Not awaited: a listener that reads the book or the network runs
          // beside the trade, never in front of its next step.
          const r = this.d.onEvent(e, prev, next, rec.plan);
          if (r && typeof (r as Promise<void>).catch === 'function') (r as Promise<void>).catch(failed);
        } catch (err) {
          failed(err);
        }
      }
    }
    return rec;
  }

  /** The last balance Delta answered, and when: what a gate falls back on while a read is refused (`balanceForGate`). */
  private lastBalance: { usd: number; at: number } | null = null;

  /**
   * The free balance for the gate (13 Nov 2026). A read Delta refused -- the rate limit, a 502 -- was taken as $0, and
   * every entry asked in that minute was refused "Needs $0.37, have $0.00" on four accounts whose wallets were full
   * (12 Nov, 13:45). A balance read moments ago is still the balance: it is answered for up to `BALANCE_HOLD_MS`.
   * None at all -- a desk just started, Delta down since -- is null, and the gate says the balance could not be read,
   * which is not "not enough margin".
   */
  private async balanceForGate(): Promise<number | null> {
    try {
      const usd = await this.exchange.getBalanceUsd();
      if (Number.isFinite(usd)) { this.lastBalance = { usd, at: this.now() }; return usd; }
    } catch { /* fall back below */ }
    const held = this.lastBalance;
    return held && this.now() - held.at <= BALANCE_HOLD_MS ? held.usd : null;
  }

  // ------------------------------------------------------------ prechecks
  async runPrecheck(
    plan: TradePlan,
    product: ProductSpec | null,
    /** An add: holding the contract already is the point, and it has its own premium floor. */
    add?: { addingToOwn: true; minPremiumUsd: number },
  ): Promise<PrecheckResult> {
    const [asked, balance, positions, spot] = await Promise.all([
      this.exchange.getQuote(plan.symbol).catch(() => null),
      this.balanceForGate(),
      this.exchange.getPositions().catch(() => []),
      this.d.spot ? Promise.resolve(this.d.spot()) : Promise.resolve(null),
    ]);
    // The board is a second opinion: one that cannot be read is none, never a reason the gate does not answer.
    const boardOf = (): Quote | null => { try { return this.d.boardQuote?.(plan.symbol) ?? null; } catch { return null; } };
    let quote = newestQuote(asked, boardOf());
    /*
     * A quote just past its age limit is read once more (owner, 27 Nov 2026: "stale quote fix"). Delta stamps an option's
     * ticker every 2-3 s; when one refresh is late -- the 07:00 burst above all -- the freshest answer is 5-6.5 s old and
     * the gate refused a sale every other rule had passed: 108 of them on 27 Nov by 12:30, every one 5.2-6.5 s old. After
     * Delta's next refresh (past the 750 ms the ticker is shared across accounts, `QUOTE_SHARE_MS`) it is asked again and
     * the newest of the two is judged. The limit itself is unchanged: still old after that, it is refused as before; far
     * past it (`STALE_QUOTE_RETRY_WITHIN_MS`), the feed is in trouble and it is refused at once. One more ticker read
     * (3 quota units) only for an entry that would otherwise be refused.
     */
    const ageOf = (q: Quote) => this.now() - q.ts;
    if (quote && plan.action !== 'buy' && ageOf(quote) > this.limits.maxQuoteAgeMs && ageOf(quote) <= STALE_QUOTE_RETRY_WITHIN_MS) {
      await (this.d.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(STALE_QUOTE_RETRY_WAIT_MS);
      const again = await this.exchange.getQuote(plan.symbol).catch(() => null);
      quote = newestQuote(newestQuote(again, boardOf()), quote);
    }
    const size = product ? lotsToContracts(plan.lots, product.lotSize) : plan.lots;
    const held = positions.find((p) => p.symbol === plan.symbol)?.size ?? 0;
    /*
     * This desk sells options and buys them back; it does not buy one to hold (owner, 21 Oct 2026: "I only sell and exit
     * -- no BUY entries"). A plan to buy is refused here, whoever asks, before anything is sent.
     */
    if (plan.action === 'buy' && plan.origin !== 'burst') {
      return { ok: false, failures: [{ code: 'SELL_ONLY', message: 'This desk only sells options: buying one to hold is not taken.' }] };
    }
    /*
     * The one buy it takes (owner, 15 Dec 2026: "paper trade vena, live trade panunum"): the burst buy's live row, placed by
     * its watcher (trading/burst-buy.ts) and sold by it. Its own checks -- a sale's (margin at leverage, the short cap, the
     * worst case at a stop) do not fit a bought option, whose most to lose is what is paid for it.
     */
    if (plan.action === 'buy') return this.burstBuyGate(plan, quote, size, held, balance, product);
    /*
     * "Already holding" is about who is asking (0011). A strategy is refused
     * only when it already holds this contract itself -- another strategy's
     * trade on the same strike is not its position. A manual ticket keeps the
     * desk-wide rule: anything held on the contract.
     *
     * A signal strategy's trade is one signal's (2 Oct 2026, owner: "different signals, the same strike --
     * allow it"): its own perp SL and TGT, its own option exits, its own P&L. Two signals choosing the same
     * strike are two trades, not a doubled position by mistake; what bounds them is the strategy's "at most
     * N open" (runner.ts), each signal taken once (its claim), and the margin and loss gates below. A clock
     * strategy keeps the rule: it enters once a day, and a second trade on its strike would be a fault.
     */
    const alreadyHeld = plan.signal ? 0 : plan.origin === 'strategy' && plan.strategyId
      ? (await this.d.store.open())
        .filter((t) => t.plan.symbol === plan.symbol && t.plan.strategyId === plan.strategyId && t.state.tradeId !== plan.tradeId)
        .reduce((n, t) => n + t.state.position, 0)
      : held;
    const totalShort = positions.reduce((n, p) => n + (p.size < 0 ? -p.size : 0), 0);
    const price = plan.entry.type === 'limit' ? plan.entry.limitPrice ?? null : quote?.bid ?? null;
    // Remembered for the journal: what the book was as this order was judged (`entry_submitted`).
    // Previews ask too and never place: the map is kept small rather than trusted to be emptied.
    if (this.judgedOn.size > 256) this.judgedOn.clear();
    if (quote) this.judgedOn.set(plan.tradeId, { bid: quote.bid ?? null, ask: quote.ask ?? null, mark: quote.mark ?? null, at: quote.ts });

    // Worst case is the buy-back at the stop, less the credit taken in.
    //
    // With no stop it is not unbounded: the exchange closes the position out at
    // its own price, and that is the real cap. Which means the loss a naked
    // trade risks is set by leverage -- more leverage, tighter close-out, less
    // to lose. That is the one thing high leverage is good for, and the gate
    // should reflect it rather than refusing every trade without a stop.
    const credit = premiumUsd(price ?? 0, size, product?.contractValue);
    const worstCase = worstCaseLoss({
      stopPrice: plan.stopPrice, price, size, credit, spot,
      leverage: clampLeverage(plan.leverage), contractValue: product?.contractValue,
    });

    const judged = precheck({
      now: this.now(),
      intent: {
        side: 'sell', size, expect: plan.expect, price, reduceOnly: false,
        leverage: clampLeverage(plan.leverage), stopPrice: plan.stopPrice, takeProfitPrice: plan.takeProfitPrice,
        crossing: crossesSpread('sell', plan.entry.type, plan.entry.limitPrice ?? null, quote),
        stopOnOffer: plan.monitorOn !== 'close',
      },
      spot,
      product,
      quote,
      feedHealthy: this.feedHealthy(),
      tradingEnabled: this.d.tradingEnabled !== false,
      entryBlock: this.d.entryBlock?.() ?? null,
      account: { availableUsd: balance },
      existingPosition: add ? 0 : alreadyHeld,
      totalShortContracts: totalShort,
      dayPnlUsd: await this.dayPnl(),
      worstCaseLossUsd: worstCase,
      limits: add
        ? { ...this.limits, minPremiumUsd: add.minPremiumUsd }
        : {
          ...this.limits,
          // The strategy's own floor and spread, where it set them; the desk's otherwise.
          ...(plan.minPremiumUsd !== undefined ? { minPremiumUsd: plan.minPremiumUsd } : {}),
          ...(plan.maxSpreadPct !== undefined ? { maxSpreadPct: plan.maxSpreadPct } : {}),
        },
    });
    /*
     * The account holds a bought position on this contract (it can, since 5 Oct 2026): Delta nets a contract's
     * position, so a sale here would sell that position down rather than open a short. Read off the positions
     * this gate already has -- no extra call.
     */
    if (held > 0) {
      const failure = { code: 'DUPLICATE_POSITION' as const, message: `This account holds ${held} bought on this contract: a sale would close that position, not open a short.` };
      return judged.ok ? { ok: false, failures: [failure] } : { ok: false, failures: [...judged.failures, failure] };
    }
    const shared = add ? null : await this.leverageClash(plan);
    if (shared) {
      const failure = { code: 'DUPLICATE_POSITION' as const, message: shared };
      return judged.ok ? { ok: false, failures: [failure] } : { ok: false, failures: [...judged.failures, failure] };
    }
    return judged;
  }

  /**
   * The burst buy's gate: trading on (the session loss limit's entry block is the sales' only, 16 Dec 2026), a fresh book
   * with an offer, a price to buy at, no short held on the contract (Delta nets: a buy would close it, not open), and the premium plus
   * charges within the balance.
   */
  private burstBuyGate(plan: TradePlan, quote: Quote | null, size: number, held: number, balance: number | null, product: ProductSpec | null): PrecheckResult {
    const failures: Failure[] = [];
    const refuse = (code: Failure['code'], message: string) => { failures.push({ code, message }); };
    if (this.d.tradingEnabled === false) refuse('KILL_SWITCH', 'Trading is switched off.');
    // Not the session loss limit's entry block (16 Dec 2026, owner: "session loss limit la not include buy trades"): the
    // limit counts the sales only, so its stop and pause stop the sales only. A burst comes on the day the sales are hit
    // hardest -- the day a limit is reached -- and the buy is bounded on its own (its lots, its stop).
    if (!this.feedHealthy()) refuse('FEED_DOWN', 'Price feed is not connected.');
    if (!quote || !(quote.ask && quote.ask > 0)) refuse('NO_QUOTE', 'No offer on the book to buy at.');
    else if (this.now() - quote.ts > STALE_QUOTE_RETRY_WITHIN_MS) refuse('STALE_QUOTE', 'The book is stale.');
    const price = plan.entry.type === 'limit' ? plan.entry.limitPrice ?? null : quote?.ask ?? null;
    if (price === null || !(price > 0)) refuse('NO_QUOTE', 'No price to buy at.');
    if (held < 0) refuse('DUPLICATE_POSITION', `This account is short ${-held} on this contract: a buy would close that, not open a position.`);
    // The premium, and its charges with room.
    const cost = premiumUsd(price ?? 0, size, product?.contractValue) * 1.05;
    if (balance === null) refuse('BALANCE_UNREAD', 'The balance cannot be read.');
    else if (cost > balance) refuse('INSUFFICIENT_MARGIN', `Needs $${cost.toFixed(2)} to buy, have $${balance.toFixed(2)}.`);
    return { ok: failures.length === 0, failures } as PrecheckResult;
  }

  // ----------------------------------------------------------------- open
  /**
   * Would this order go? The same gate `open` runs, and nothing is sent.
   *
   * For the caller that has two legs and a rule about the second one depending
   * on the first: asking afterwards means the first order is already on the
   * book. Not a promise -- the price can move between the question and the
   * order -- but the answer is the gate's own, not a second copy of it.
   */
  async previewOpen(plan: TradePlan): Promise<PrecheckResult> {
    const product = await this.exchange.getProduct(plan.symbol).catch(() => null);
    return this.runPrecheck(plan, product);
  }

  /** Trades whose `open` is still running: their first notes are not all written yet. */
  private readonly opening = new Set<string>();

  /**
   * Sell (or buy) to open, in the trade's own queue (18 Dec 2026). It ran outside it, so the entry watch could read the
   * trade before "entry submitted" was written, see the order filled, and put the exits on -- its own list of notes one
   * short, so the store took "the stop is on" for a note already kept and never wrote it: 1,344 of 8,976 trades in four
   * days. A poll meanwhile does not wait for the order's answer; it comes back on the next look.
   */
  async open(plan: TradePlan): Promise<OpenResult> {
    this.opening.add(plan.tradeId);
    try {
      return await this.withTrade(plan.tradeId, () => this.openInner(plan));
    } finally {
      this.opening.delete(plan.tradeId);
    }
  }

  private async openInner(plan: TradePlan): Promise<OpenResult> {
    const at = this.now();
    const product = await this.exchange.getProduct(plan.symbol).catch(() => null);
    const size = product ? lotsToContracts(plan.lots, product.lotSize) : plan.lots;

    let rec: TradeRecord = {
      plan,
      events: [],
      state: initialTrade({
        tradeId: plan.tradeId, symbol: plan.symbol, productId: product?.productId ?? 0,
        optionSide: plan.optionSide, requestedSize: size, at,
        // A stop asked for off the fill has no price until the fill, and is still wanted.
        wantsProtection: plan.stopPrice !== null || asksStop(plan.exitAsk),
        contractValue: product?.contractValue,
      }),
    };

    // A trade id is used once. Re-running the same signal is not a second trade.
    const prior = await this.d.store.get(plan.tradeId);
    if (prior) return { ok: true, state: prior.state };
    await this.d.store.save(rec);

    const gate = await this.runPrecheck(plan, product);
    // Taken out here, whichever way the gates answered: a refused entry must not leave its book behind.
    const judged = this.judgedOn.get(plan.tradeId);
    this.judgedOn.delete(plan.tradeId);
    if (!gate.ok) {
      const why = gate.failures.map((x) => x.message).join(' ');
      rec = await this.commit(rec, { t: 'precheck_failed', reason: why, at: this.now() });
      return { ok: false, state: rec.state, precheck: gate };
    }

    // Leverage is a product setting on Delta, so it has to be right before the
    // order lands rather than travelling with it. If it cannot be set the trade
    // does not go: the alternative is filling at whatever was left from last time.
    // Whether the leverage this entry goes on was remembered rather than set just now (see `reassertLeverage`).
    let leverageRemembered = false;
    // A bought option is paid for in full: there is no leverage to set for it.
    if (product && plan.action !== 'buy') {
      /*
       * "Each sale at its own price" (31 Dec 2026): the contract goes up to this sale's leverage only once every sale
       * already on it holds its stop inside the nearer close-out; where any cannot, this one goes at the contract's.
       */
      try {
        // A failure here refuses the sale, as a leverage Delta will not set does: it never goes up unfollowed.
        if (plan.leverageFollow) {
          const kept = await this.followContractLeverage(plan);
          const { leverageFollow: _followed, ...rest } = plan;
          plan = kept === null ? plan : { ...rest, leverage: kept };
          rec = { ...rec, plan };
        }
        const asked = clampLeverage(plan.leverage);
        leverageRemembered = await this.ensureLeverage(product.productId, asked).catch(async (e: unknown) => {
          const lower = await this.lowerLeverageFor(plan, e);
          if (lower === null) throw e;
          await this.ensureLeverage(product.productId, lower);
          this.note('leverage', { orderId: `leverage:${product.productId}`, symbol: plan.symbol }, new Error(`${asked}x refused, sold at ${lower}x: ${(e as Error).message}`));
          // The trade's own from here: its margin, its close-out, and what the next sale on the contract goes at.
          plan = { ...plan, leverage: lower };
          rec = { ...rec, plan };
          return false;
        });
      } catch (e) {
        rec = await this.commit(rec, {
          t: 'precheck_failed',
          reason: `could not set ${clampLeverage(plan.leverage)}x leverage: ${(e as Error).message}`,
          at: this.now(),
        });
        return {
          ok: false, state: rec.state,
          precheck: { ok: false, failures: [{ code: 'LEVERAGE_TOO_HIGH', message: rec.state.note ?? 'leverage refused' }] },
        };
      }
    }

    const tick = product?.tickSize ?? 0.1;
    // Sold to open, or -- a BUY-side strategy's trade -- bought to open.
    const entrySide = plan.action === 'buy' ? 'buy' as const : 'sell' as const;
    const req: PlaceOrderRequest = {
      clientOrderId: clientId(plan.tradeId, 'entry'),
      symbol: plan.symbol,
      productId: product?.productId ?? 0,
      side: entrySide,
      type: plan.entry.type,
      size,
      limitPrice: plan.entry.type === 'limit' && plan.entry.limitPrice !== undefined
        ? priceFor(entrySide, plan.entry.limitPrice, tick)
        : undefined,
      role: 'entry',
    };

    try {
      const ack = await this.exchange.placeOrder(req);
      rec = await this.commit(rec, {
        t: 'entry_submitted', clientOrderId: req.clientOrderId, size, at: this.now(),
        ...(judged ? { quote: judged } : {}),
        ...(req.limitPrice !== undefined ? { limitPrice: req.limitPrice } : {}),
      });
      // The order is in. If it went on a remembered leverage, that leverage is set again now, behind it.
      if (leverageRemembered && product) this.reassertLeverage(product.productId, clampLeverage(plan.leverage), plan.symbol);
      // No deadline at all when the order is meant to rest.
      if (plan.entry.timeoutMs > 0) {
        this.entryDeadline.set(plan.tradeId, this.now() + plan.entry.timeoutMs);
      }
      rec = await this.absorb(rec, ack, 'entry');
      return { ok: true, state: rec.state };
    } catch (e) {
      if (e instanceof SubmitTimeout) {
        // We do not know whether it landed. Do not send another one.
        rec = await this.commit(rec, { t: 'entry_submit_unknown', at: this.now() });
        return { ok: true, state: rec.state };
      }
      if (e instanceof OrderRejected) {
        // Whatever the reason, the leverage is asked for again before the next entry on this product.
        if (product) this.leverageSet.delete(product.productId);
        rec = await this.commit(rec, { t: 'entry_rejected', reason: e.reason, at: this.now() });
        return { ok: false, state: rec.state, precheck: { ok: false, failures: [{ code: 'NOT_TRADABLE', message: e.reason }] } };
      }
      if (e instanceof ExchangeUnavailable) {
        rec = await this.commit(rec, { t: 'entry_submit_unknown', at: this.now() });
        return { ok: true, state: rec.state };
      }
      throw e;
    }
  }

  /** The board's book for a contract, for an exit's fill event: nothing with no board or no quote for it. Never a call. */
  private fillBook(symbol: string): { book: { bid: number | null; ask: number | null; mark: number | null; at: number } } | Record<string, never> {
    let q: Quote | null = null;
    try { q = this.d.boardQuote?.(symbol) ?? null; } catch { q = null; }
    if (!q || (q.bid === null && q.ask === null && q.mark === null)) return {};
    return { book: { bid: q.bid ?? null, ask: q.ask ?? null, mark: q.mark ?? null, at: q.ts } };
  }

  /** Turn an exchange order snapshot into whatever fills we have not seen yet. */
  private async absorb(rec: TradeRecord, order: ExchangeOrder, role: OrderRole): Promise<TradeRecord> {
    const seen = rec.state.fills
      .filter((f) => f.orderId === order.orderId)
      .reduce((n, f) => n + f.size, 0);
    // An order that closed several trades (`closeTogether`): this one's part only, and only once the order is done -- the
    // parts are all priced at its one average then, so they add up to what Delta paid.
    const part = partOf(rec, order.clientOrderId);
    if (part && (order.status === 'open' || order.status === 'partial')) return rec;
    const filled = part ? Math.min(part.size, Math.max(0, order.filledSize - part.offset)) : order.filledSize;
    const fresh = filled - seen;
    if (fresh > 0 && order.averageFillPrice !== null) {
      // The exchange reports an average; the increment is priced so that the
      // running average lands on it exactly, which is what a weighted average
      // over several levels has to do.
      const price = seen > 0 && !part
        ? (order.averageFillPrice * order.filledSize - avgSeenNotional(rec.state, order.orderId)) / fresh
        : order.averageFillPrice;
      rec = await this.commit(rec, {
        t: 'fill', role, side: order.side, size: fresh, price,
        orderId: order.orderId, at: this.now(),
        // A trade with exits on the perp: where the perp was as the option filled, to the point.
        ...(rec.plan.underlying ? { perp: this.perpNow() } : {}),
        // An exit's fill: the book on the board as it was seen (`fillBook`), so the timeline says what it was bought back against.
        ...(role !== 'entry' ? this.fillBook(rec.plan.symbol) : {}),
      });
      /*
       * What the exit cost against the price that was asked for.
       *
       * On 24 September 2026 a stop at 70 filled at 79 and nothing on the desk
       * said so: the trade closed, the P&L absorbed it, and the nine points
       * were only found by reading the day's fills by hand. A fill that misses
       * its own trigger by more than a few percent is now said out loud, once,
       * where the alerts go.
       */
      if (role === 'stop_loss' || role === 'take_profit') {
        // Against the price the filled order rested at (30 Oct 2026): a time step moves the plan before Delta's edit
        // lands, and an old target filling at its own price in between read as 30% "against it". The plan only where
        // the order says nothing.
        const resting = role === 'stop_loss' ? order.stopPrice : order.limitPrice;
        const wanted = resting ?? (role === 'stop_loss' ? rec.plan.stopPrice : rec.plan.takeProfitPrice);
        const slip = slippageOf(role, wanted ?? null, price);
        if (slip && slip.pct >= SLIPPAGE_ALERT_PCT) {
          this.d.onAlarm?.(
            rec.state,
            `${role === 'stop_loss' ? 'Stop' : 'Target'} asked ${wanted}, filled ${price.toFixed(1)}`
            + ` — ${slip.points > 0 ? '+' : ''}${slip.points} points against it (${slip.pct}%).`,
            rec.plan,
            'slippage',
          );
        }
      }
    }
    if (order.status === 'rejected') {
      this.leverageSet.delete(rec.state.productId);
      rec = await this.commit(rec, { t: 'entry_rejected', reason: order.reason ?? 'rejected', at: this.now() });
    }
    return rec;
  }

  // ----------------------------------------------------------------- poll
  /**
   * One step of the loop. Reads the exchange, applies what changed, and does
   * the next thing the trade needs: cancel a stale entry, put protection on,
   * cancel the losing side of an OCO.
   */
  /** One step of the loop. Queued, so it cannot overlap a screen action. */
  poll(tradeId: string): Promise<TradeState | null> {
    if (this.opening.has(tradeId)) return this.d.store.get(tradeId).then((r) => r?.state ?? null);
    return this.withTrade(tradeId, () => this.pollInner(tradeId));
  }

  /**
   * The underlying's exit for one trade, and nothing else of a poll.
   *
   * A poll reads the exchange three times before it looks at the perp, and the
   * loop polls the open trades one after another: with twenty open, a stop
   * waited seconds behind trades that had nothing to do (4 Oct 2026: the perp
   * was a median 10 points past the level when the desk acted, 80 at worst
   * decile, and five trades stopped together were closed over 19 seconds). The
   * fast watch calls this the moment the perp is through a level.
   *
   * The same check and the same close as the poll's (`underlyingExit`), under
   * the same guards and in the trade's own queue: if a poll is closing it, or
   * has closed it, this finds nothing left to do.
   */
  exitOnUnderlying(tradeId: string, seen?: { price: number; at: number }): Promise<TradeState | null> {
    return this.withTrade(tradeId, async () => {
      const rec = await this.d.store.get(tradeId);
      if (!rec || isDone(rec.state)) return rec?.state ?? null;
      // An entry nobody has an answer for is the reconciler's; a close already working is a close.
      if (rec.state.phase === 'entry_unknown' || rec.state.phase === 'exit_pending' || rec.state.position === 0) return rec.state;
      return (await this.underlyingExit(rec, seen)).state;
    });
  }

  /**
   * The option's own stop for the trades of one contract, and nothing else of a poll (13 Oct 2026).
   *
   * The stop is reached when the offer has been at or above it for `STOP_CONFIRM_MS` running, and a trade was only
   * looked at on its turn in the loop: with fifty open that was every half minute or more, and stops were closed
   * 35 seconds after they were reached at the median, 83 at worst. The fast watch (`stop-watch.ts`) calls this
   * for a contract whose offer in memory is at a stop, every few seconds while it stays there.
   *
   * One quote is read from the exchange for the contract, and each trade is judged on it by the poll's own check
   * (`stopIfReached`) in its own queue -- all of them at once (21 Oct 2026). One after another, ten trades on one
   * strike at the same stop were closed seven seconds apart: on 19 Oct the P-82400's first close filled at 49 against
   * a stop of 42 and its fifteenth at 56, two minutes on, the offer rising all the while; and while a contract's check
   * ran, the watch looked at it no more. Each trade still has its own lock, its own cancels and its own close, and
   * Delta's limits are far off: cancels cost nothing, and 500 operations a second a product. A trade a poll is
   * closing, or has closed, has nothing left to do here.
   *
   * Returns the trades that need no more watching -- closed, closing, or gone -- so the watch stops asking about
   * them without waiting for the loop's next read.
   */
  async checkStops(symbol: string, tradeIds: readonly string[]): Promise<string[]> {
    const board = this.d.boardQuote?.(symbol) ?? null;
    const fromBoard = board !== null && this.now() - board.ts <= BOARD_QUOTE_FRESH_MS;
    const quote = fromBoard ? board : await this.exchange.getQuote(symbol).catch(() => null);
    if (!quote) return [];
    const over: string[] = [];
    const from = fromBoard ? 'board' as const : 'rest' as const;
    const closing = (r: TradeRecord) => isDone(r.state) || r.state.phase === 'exit_pending' || r.state.position === 0;
    const each = (ids: readonly string[], work: (tradeId: string) => Promise<void>) => Promise.all(ids.map((tradeId) =>
      this.withTrade(tradeId, () => work(tradeId)).catch((e) => this.note('stop watch', { orderId: tradeId, symbol }, e))));
    // Enough of them for one order (`close-together.ts`): judged first, then closed together.
    const min = this.d.closeTogetherFrom?.() ?? null;
    const together = min !== null && tradeIds.length >= min;
    const due = new Map<string, { why: string; ask: number }>();
    await each(tradeIds, async (tradeId) => {
      const rec = await this.d.store.get(tradeId);
      if (!rec || rec.plan.symbol !== symbol || closing(rec)) { over.push(tradeId); return; }
      if (rec.state.phase === 'entry_unknown') return;
      const take = together ? (why: string, ask: number) => { due.set(tradeId, { why, ask }); } : undefined;
      if (closing(await this.stopIfReached(rec, quote, 'watch', from, take))) over.push(tradeId);
    });
    if (due.size > 0) {
      const ageMs = Math.max(0, this.now() - quote.ts);
      const began = this.now();
      if (due.size >= min!) {
        await this.closeTogether(symbol, due, ageMs, from).catch((e) => this.note('close together', { orderId: symbol, symbol }, e));
      }
      // Whatever the one order did not take on, as ever: each on its own.
      await each([...due.keys()], async (tradeId) => {
        const rec = await this.d.store.get(tradeId);
        // One the shared order is still out for, unanswered: looked up on the next look (the close guard), not doubled now.
        const sent = rec?.state.closing?.offset !== undefined && rec.state.closing.submittedAt >= began;
        if (rec && !closing(rec) && !sent) {
          const d = due.get(tradeId)!;
          await this.closeNowInner(tradeId, d.why, undefined, d.ask, 'watch', ageMs, from);
        }
        const after = await this.d.store.get(tradeId);
        if (!after || closing(after)) over.push(tradeId);
      });
    }
    // In the order asked, whichever finished first.
    return tradeIds.filter((id) => over.includes(id));
  }

  /**
   * Hold several trades' queues at once and work on those that came free within `waitMs`. All are asked for in one go, so
   * two such holds cannot each wait for the other; one that comes free too late is let go untouched.
   */
  private async holdTrades(ids: readonly string[], waitMs: number, work: (held: string[]) => Promise<void>): Promise<void> {
    const held: string[] = [];
    let shut = false;
    let release!: () => void;
    const done = new Promise<void>((r) => { release = r; });
    const got = ids.map((id) => new Promise<void>((ready) => {
      void this.withTrade(id, async () => { if (shut) { ready(); return; } held.push(id); ready(); await done; });
    }));
    await this.within<unknown>(Promise.all(got), waitMs, null);
    shut = true;
    try { await work([...held]); } finally { release(); }
  }

  /**
   * The desk's stop closes of one contract, as one reduce-only buy (18 Dec 2026, `close-together.ts`).
   *
   * The same steps as a close of one trade (`closeNowInner`), read once for all of them: the position, the contract's
   * book; every trade's own exits taken off; the book, the history and the position again, so that an exit which filled
   * meanwhile is booked and not bought twice; then one order. It goes on only while Delta's position is exactly what the
   * desk's trades add up to -- before the exits come off and after. Any doubt, any read unanswered, any trade not simply
   * open: it stops there, and the caller closes what is left trade by trade.
   *
   * The order is written on every trade before it is sent, with the trade's part of it, so a desk that dies here finds
   * each trade's share again. First a limit through the offer, as one trade's is; what that leaves, once at the market;
   * what that leaves is each trade's own to follow up (`followUpClose`).
   */
  private async closeTogether(symbol: string, due: ReadonlyMap<string, { why: string; ask: number }>, quoteAgeMs: number, quoteFrom: 'board' | 'rest'): Promise<void> {
    await this.holdTrades([...due.keys()], TOGETHER_WAIT_MS, async (held) => {
      const open = (await this.d.store.open()).filter((t) => t.plan.symbol === symbol);
      const mine = new Set(held);
      const simple = (r: TradeRecord) => mine.has(r.state.tradeId) && r.state.position < 0 && r.plan.action !== 'buy'
        && (r.state.phase === 'protected' || r.state.phase === 'unprotected' || r.state.phase === 'position_open')
        && !r.state.closing && !r.state.adding && !(this.now() < (this.closeHold.get(r.state.tradeId) ?? 0));
      let recs = open.filter(simple);
      const expiry = recs[0] ? contractExpiryOf(recs[0].plan) : null;
      if (recs.length < 2 || (expiry !== null && this.now() >= expiry + EXPIRED_AFTER_MS)) return;
      const sum = (list: readonly TradeRecord[]) => list.reduce((n, r) => n + r.state.position, 0);
      const others = sum(open.filter((r) => !recs.includes(r)));
      const net = () => this.exchange.getPositions().then((ps) => ps.find((p) => p.symbol === symbol)?.size ?? 0).catch(() => null);
      const book = () => this.exchange.getOpenOrders(symbol).catch(() => null);
      const resting = (o: ExchangeOrder) => o.status === 'open' || o.status === 'partial';

      const [held0, product, book0] = await Promise.all([net(), this.exchange.getProduct(symbol).catch(() => null), book()]);
      if (held0 === null || book0 === null || !product || held0 !== others + sum(recs)) return;
      const on = new Map(book0.filter(resting).map((o) => [o.clientOrderId, o] as const));
      const legsOf = (r: TradeRecord) => ([['take_profit', r.state.protection.takeProfit], ['stop_loss', r.state.protection.stopLoss]] as const)
        .filter((l): l is readonly ['take_profit' | 'stop_loss', string] => l[1] !== null);
      const off = recs.flatMap(legsOf).flatMap(([, cid]) => on.get(cid) ?? []);
      for (let i = 0; i < off.length; i += TOGETHER_CANCELS) {
        await Promise.all(off.slice(i, i + TOGETHER_CANCELS).map((o) => this.exchange.cancelOrder(o).catch((e) => this.note('cancel', o, e))));
      }

      const [book1, past] = await Promise.all([book(), this.exchange.getOrderHistory(symbol, 200).catch(() => null)]);
      if (book1 === null || past === null) return;
      const still = new Set(book1.filter(resting).map((o) => o.clientOrderId));
      const ended = new Map(past.map((o) => [o.clientOrderId, o] as const));
      const ready: TradeRecord[] = [];
      for (let rec of recs) {
        const legs = legsOf(rec);
        // An exit still on the book, or one neither resting before nor in the history: not known gone. On its own.
        if (legs.some(([, cid]) => still.has(cid) || (!on.has(cid) && !ended.has(cid)))) continue;
        for (const [role, cid] of legs) {
          const o = ended.get(cid);
          if (o && o.filledSize > 0 && rec.state.position !== 0) rec = await this.absorb(rec, o, role);
          rec = await this.commit(rec, { t: 'sibling_cancelled', role, at: this.now() });
        }
        if (rec.state.position < 0) ready.push(rec);
      }
      // Delta's position against what the trades add up to now: an exit that filled unseen shows here, and nothing is sent.
      const fresh = (await this.d.store.open()).filter((t) => t.plan.symbol === symbol);
      const held1 = await net();
      if (ready.length < 2 || held1 === null || held1 !== sum(fresh)) return;

      recs = ready;
      for (const type of ['limit', 'market'] as const) {
        const total = -sum(recs);
        const first = recs[0]!;
        const cid = clientId(first.state.tradeId, 'exit', first.events.filter((e) => e.t === 'exit_submitted').length + 1);
        const ask = Math.max(...recs.map((r) => due.get(r.state.tradeId)!.ask));
        let offset = 0;
        for (const [i, rec] of recs.entries()) {
          const size = Math.abs(rec.state.position);
          const why = due.get(rec.state.tradeId)!.why;
          recs[i] = await this.commit(rec, {
            t: 'exit_submitted', role: 'manual', clientOrderId: cid,
            closing: { clientOrderId: cid, size, heldBefore: size, all: true, submittedAt: this.now(), offset },
            reason: type === 'limit' ? `${why} -- closed as one order with ${recs.length - 1} more` : 'the rest of a close that filled in part',
            via: 'watch', quoteAgeMs: Math.round(quoteAgeMs), quoteFrom, at: this.now(),
          });
          offset += size;
        }
        let order: ExchangeOrder;
        try {
          order = await this.exchange.placeOrder({
            clientOrderId: cid, symbol, productId: product.productId, side: 'buy', size: total, reduceOnly: true, role: 'exit',
            ...(type === 'limit' ? { type, limitPrice: closeLimitFor(ask, product.tickSize ?? 0.1) } : { type }),
          });
        } catch (e) {
          // As one trade's close: refused is an answer, and nothing works; no answer is not one, and the close is looked up
          // by its id before anything is sent beside it (the close guard).
          const refused = e instanceof OrderRejected || isRateLimited(e);
          for (const rec of recs) {
            await this.commit(rec, { t: 'protection_failed', reason: `close of ${recs.length} trades together failed: ${(e as Error).message}`, at: this.now(), ...(refused ? { close: true } : {}) });
            if (isRateLimited(e)) this.protectAfter.set(rec.state.tradeId, this.now() + rateLimitedWaitMs(e));
          }
          return;
        }
        if (resting(order)) {
          const c = await this.cancelAndRead(order);
          // Not known to be off the book: each trade follows it up by its id (`followUpClose`).
          if (!c.gone || !c.after) return;
          order = c.after;
        }
        for (const [i, rec] of recs.entries()) recs[i] = await this.absorb(rec, order, 'exit');
        recs = recs.filter((r) => r.state.position < 0);
        if (recs.length === 0) return;
      }
    });
  }

  /**
   * A trade's stop brought inside its contract's close-out (18 Dec 2026, `stopsPastCloseOut`): the hold it follows its
   * fill with is made tighter, and the order at Delta moved to it. Only ever tighter; the later time steps keep the hold.
   */
  holdStopInside(tradeId: string, stopMaxPoints: number): Promise<TradeState | null> {
    return this.withTrade(tradeId, async () => {
      const rec = await this.d.store.get(tradeId);
      if (!rec || isDone(rec.state)) return rec?.state ?? null;
      const ask = rec.plan.exitAsk, was = rec.plan.stopPrice;
      if (!ask || was === null || !(rec.state.position < 0) || rec.state.phase !== 'protected' || stopMaxPoints >= (ask.stopMaxPoints ?? Number.POSITIVE_INFINITY)) return rec.state;
      const held = anchorExits({ ...rec, plan: { ...rec.plan, exitAsk: { ...ask, stopMaxPoints } } });
      const to = held.plan.stopPrice;
      if (to === null || to >= was) return rec.state;
      await this.d.store.save(held);
      const done = await this.quickStep(held) ?? await this.protect(held);
      return (await this.commit(done, {
        t: 'exit_step', kind: 'moved', at: this.now(), title: 'Stop held inside the contract\'s close-out',
        detail: `The contract's average entry is under this sale's, and Delta closes out on the average · stop ${was} → ${to}`,
      })).state;
    });
  }

  /**
   * The contract moved up to a new sale's leverage (31 Dec 2026, leverage by price "each sale at its own price", Option 1).
   * Delta keeps one leverage a contract and an account, so a sale at a higher one moves every sale already on it: their
   * close-out comes nearer. All or none: each other open sale on the contract must be protected and hold its stop inside
   * the close-out at the new leverage (`followedAt`); then each is moved -- leverage, stop, the order at Delta -- under its
   * own lock, before the leverage is set. Null: followed, the sale goes at its own. A number: the contract's leverage, which
   * the sale goes at instead, as before the rule. Never lower: a sale held higher keeps the contract where it is.
   */
  private async followContractLeverage(plan: TradePlan): Promise<number | null> {
    const to = clampLeverage(plan.leverage);
    const others = (await this.d.store.open()).filter((t) => t.plan.symbol === plan.symbol && t.state.tradeId !== plan.tradeId && !isDone(t.state)
      && t.plan.action !== 'buy' && clampLeverage(t.plan.leverage) !== to);
    if (!others.length) return null;
    const levs = others.map((t) => clampLeverage(t.plan.leverage));
    const kept = Math.min(...levs);
    if (levs.some((l) => l > to) || others.some((t) => followedAt(t, to) === null)) return kept;
    for (const t of others) {
      if (!(await this.withTrade(t.state.tradeId, () => this.followLeverageOn(t.state.tradeId, to)))) return kept;
    }
    return null;
  }

  /** One sale moved to the contract's new leverage, under its lock: false where it no longer holds inside (it is left as it was). */
  private async followLeverageOn(tradeId: string, to: number): Promise<boolean> {
    const rec = await this.d.store.get(tradeId);
    if (!rec) return false;
    if (isDone(rec.state)) return true;
    const moved = followedAt(rec, to);
    if (!moved) return false;
    const was = rec.plan.stopPrice, sl = moved.plan.stopPrice;
    await this.d.store.save(moved);
    const replace = sl !== was || backstopOf(moved) !== backstopOf(rec);
    const done = replace ? await this.quickStep(moved) ?? await this.protect(moved) : moved;
    await this.commit(done, {
      t: 'exit_step', kind: 'moved', at: this.now(), title: `Contract moved to ${to}x`,
      detail: `A new sale on this contract went at its own price's leverage, so this sale's close-out is nearer · ${clampLeverage(rec.plan.leverage)}x → ${to}x`
        + (sl !== was ? ` · stop ${was} → ${sl}` : ''),
    });
    return true;
  }

  /** Take a working entry off the book and end the trade. */
  cancelEntry(tradeId: string): Promise<TradeState | null> {
    return this.withTrade(tradeId, () => this.cancelEntryInner(tradeId));
  }

  /**
   * Take a working add off the book by hand, before its window closes.
   *
   * The same path the window's own expiry takes -- cancel, count what it
   * filled, close the add out -- so a person stopping an add and the clock
   * stopping one leave the same record. Whatever has already filled stays: it
   * is part of the position, and an add half-filled is not an add undone.
   */
  cancelAdd(tradeId: string, reason = 'stopped by hand'): Promise<TradeState | null> {
    return this.withTrade(tradeId, async () => {
      const rec = await this.d.store.get(tradeId);
      if (!rec) return null;
      if (!rec.state.adding) return rec.state;
      return (await this.endAdd(rec, reason)).state;
    });
  }

  /** Move the stop or the target on a position that is already on. */
  updateProtection(
    tradeId: string,
    next: { takeProfitPrice?: number | null; stopPrice?: number | null },
    /**
     * The legs to keep following the fill, as asked. A leg given a price here
     * and not in `follow` is pinned to that price from now on.
     */
    follow?: ExitAsk,
    /** The exit-timetable stage this move applies, when a strategy's stepper makes it. */
    exitStage?: string,
  ): Promise<TradeState | null> {
    return this.withTrade(tradeId, () => this.updateProtectionInner(tradeId, next, follow, exitStage));
  }



  /**
   * Buy back at the market, right now: all of it, or the `size` asked for.
   *
   * A size closes part of the position and leaves the rest a position --
   * protection comes off for the close and the next poll puts it back over
   * what is left. Without one, the whole thing goes, which is what every
   * caller inside the desk means (a stop reached, squaring off the book).
   */
  closeNow(tradeId: string, reason = 'manual exit', size?: number): Promise<TradeState | null> {
    return this.withTrade(tradeId, () => this.closeNowInner(tradeId, reason, size));
  }

  /**
   * What closing this many contracts would book, and whether it is allowed.
   *
   * Nothing is sent. The money is worked out where the charge formula lives,
   * so the sheet that offers "close 500 of 1,500" shows the same arithmetic
   * the statement will.
   */
  async previewClose(tradeId: string, size?: number): Promise<ClosePreview | null> {
    const rec = await this.d.store.get(tradeId);
    if (!rec) return null;
    const quote = await this.exchange.getQuote(rec.plan.symbol).catch(() => null);
    return closePreview({
      state: rec.state,
      size,
      quote,
      spot: this.d.spot ? this.d.spot() : null,
    });
  }

  /** Read the exchange and believe it. */
  reconcile(tradeId: string): Promise<TradeRecord | null> {
    return this.withTrade(tradeId, () => this.reconcileInner(tradeId));
  }

  /**
   * What an add would do, and whether the gates would let it -- nothing sent.
   *
   * The same eligibility and the same precheck `addInner` runs, so the sheet
   * that offers "add 100 lots" can only ever show a size the desk will take.
   * Sized in money as well as contracts: the new average, the credit, the
   * charges to open, and the margin the exchange will hold, because a size
   * that reads fine in lots is the one that ties up the account.
   */
  async previewAdd(tradeId: string, req: Pick<AddRequest, 'size' | 'limitPrice' | 'floorPrice'>): Promise<AddPreview> {
    const rec = await this.d.store.get(tradeId);
    if (!rec) return { ok: false, reason: 'no such trade', failures: [] };
    const s = rec.state;
    const why = addEligibility(s, req.size);
    if (why) return { ok: false, reason: why, failures: [] };

    const [product, quote] = await Promise.all([
      this.exchange.getProduct(rec.plan.symbol).catch(() => null),
      this.exchange.getQuote(rec.plan.symbol).catch(() => null),
    ]);
    const gate = await this.runPrecheck(
      { ...rec.plan, lots: req.size, entry: { type: 'limit', limitPrice: req.limitPrice, timeoutMs: 0, marketFallback: false, chase: null } },
      product,
      { addingToOwn: true, minPremiumUsd: Math.min(this.limits.minPremiumUsd, req.floorPrice) },
    );

    const contractValue = product?.contractValue ?? s.contractValue ?? 0.001;
    const held = Math.abs(s.position);
    const avg = s.entryAvgPrice ?? req.limitPrice;
    const newSize = held + req.size;
    const spot = this.d.spot ? this.d.spot() : null;
    const credit = premiumUsd(req.limitPrice, req.size, contractValue);
    const margin = spot !== null
      ? fundsRequiredPerContract({ spot, premium: req.limitPrice, leverage: clampLeverage(rec.plan.leverage), contractValue }) * req.size
      : null;
    return {
      ok: gate.ok,
      reason: gate.ok ? null : gate.failures.map((f) => f.message).join(' '),
      failures: gate.ok ? [] : gate.failures,
      quote,
      size: req.size,
      newSize,
      /** Weighted by contracts, as Delta nets a contract into one position. */
      newAvgPrice: (avg * held + req.limitPrice * req.size) / newSize,
      creditUsd: credit,
      entryChargesUsd: fillChargesUsd({ price: req.limitPrice, contracts: req.size, contractValue, spot }).totalUsd,
      marginUsd: margin,
    };
  }

  /** Sell more of the contract this trade already holds. See `addInner`. */
  addToPosition(tradeId: string, req: AddRequest): Promise<AddResult> {
    return this.withTrade(tradeId, () => this.addInner(tradeId, req));
  }

  /**
   * A time step, written on the trade's journal: what the strategy's steps are, or that one just moved an exit.
   * Nothing about the trade changes -- the stepper has already moved the plan and the book through
   * `updateProtection`. Not written on a trade that is over.
   */
  noteExitStep(tradeId: string, note: { kind: 'schedule' | 'moved'; title: string; detail?: string }): Promise<TradeState | null> {
    return this.withTrade(tradeId, async () => {
      const rec = await this.d.store.get(tradeId);
      if (!rec || isDone(rec.state)) return rec?.state ?? null;
      return (await this.commit(rec, { t: 'exit_step', ...note, at: this.now() })).state;
    });
  }

  /**
   * `work`, or `otherwise` if it has not settled in `ms`. The work is not stopped -- a read of the exchange cannot
   * be called back -- only no longer waited for; what it answers later is dropped.
   */
  private within<T>(work: Promise<T>, ms: number, otherwise: T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => resolve(otherwise), ms);
      work.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
    });
  }

  private async pollInner(tradeId: string): Promise<TradeState | null> {
    const rec0 = await this.d.store.get(tradeId);
    if (!rec0 || isDone(rec0.state)) return rec0?.state ?? null;
    let rec = rec0;

    // A submit we never got an answer for is resolved by reading, never writing.
    if (rec.state.phase === 'entry_unknown') return (await this.reconcileInner(tradeId))?.state ?? null;

    // The entry and both exit legs are three independent lookups. Read one
    // after another they added a round trip each to every poll; the results are
    // still absorbed in a fixed order, so the state they produce is unchanged.
    const entryId = clientId(tradeId, 'entry');
    /*
     * The entry is asked after only while it can still change: once all of it has filled it has nothing more to say,
     * and asking anyway was one lookup per open trade every pass (14 Oct 2026, 59 trades open) -- a third of the
     * desk's order reads. A part-filled entry is still asked: the rest of it may yet fill.
     */
    const entryDone = (rec.state.requestedSize > 0 && rec.state.entrySize >= rec.state.requestedSize)
      // Its rest already cancelled (a timeout, a withdrawal, or Delta's own cancel below): it can change no more either.
      || rec.events.some((e) => e.t === 'entry_cancelled');
    const legs = [
      ['entry', entryDone ? null : entryId],
      ['take_profit', rec.state.protection.takeProfit],
      ['stop_loss', rec.state.protection.stopLoss],
    ] as const;
    const answered = await this.within<(ExchangeOrder | null | undefined)[] | null>(
      // The entry on its own: its fill is what puts the stop on, and it is asked after only while it can change.
      Promise.all(legs.map(([role, cid]) => {
        if (!cid) return null;
        const read = role !== 'entry' && this.exchange.getRestingOrder
          ? this.exchange.getRestingOrder(cid, rec.plan.symbol)
          : this.exchange.getOrderByClientId(cid, rec.plan.symbol);
        // A read that failed is `undefined`: "could not ask", never "nowhere" (`entryLost`).
        return read.catch(() => undefined);
      })),
      this.d.lookupBudgetMs ?? LOOKUP_BUDGET_MS,
      null,
    );
    // Not answered in time: as a lookup that could not be asked. The exits below are judged all the same.
    const found = answered ?? legs.map(() => undefined);
    if (found[0]) rec = await this.noteSent(rec, found[0]);
    for (const [i, [role]] of legs.entries()) {
      const o = found[i];
      if (o) rec = await this.absorb(rec, o, role);
      /*
       * A protective leg the exchange says is no longer resting.
       *
       * The id stays in the record until something takes it out, and
       * `missingProtection` reads the record -- so a stop Delta accepted and
       * later cancelled (it does not promise to keep a reduce-only order it
       * considers over-committed) left the trade reading "protected" for ever,
       * with nothing behind the position. On 12 September that was 850
       * contracts short with a green shield on the screen.
       *
       * Clearing the id is all this does. The next few lines call `protect()`,
       * which reads the book and puts back whatever is actually missing.
       *
       * Only on a definite answer, and only if nothing filled: the lookup
       * catches to null, which cannot tell "no such order" from "could not
       * ask", and a partly filled order is the reconciler's business.
       */
      if (o && (role === 'take_profit' || role === 'stop_loss')
          && o.status !== 'open' && o.status !== 'partial' && o.filledSize === 0) {
        // The exchange's own reason, where it cancelled it: what tells "Delta took it off" from "it went".
        rec = await this.commit(rec, { t: 'sibling_cancelled', role, at: this.now(), ...(o.reason ? { reason: o.reason } : {}) });
        if (role === 'take_profit') rec = await this.noteTargetChurn(rec, o.reason ?? null);
      }
    }
    /*
     * Marked unprotected, its stop read resting on Delta's book (25 Nov 2026, 14:42 IST): covered, and said so. The 29
     * positions whose BTC-move closes met the rate limit at 14:02 -- their stops' cancels refused too -- stayed
     * "unprotected" after the fix was deployed: nothing they were polled for changed their phase, though their stops
     * rested and their targets stepped. A stop that is not resting is put back by the rest of the poll, as before.
     */
    const stopSeen = found[2];
    if (rec.state.phase === 'unprotected' && rec.state.position !== 0 && rec.state.protection.stopLoss
        && stopSeen && (stopSeen.status === 'open' || stopSeen.status === 'partial')) {
      rec = await this.commit(rec, { t: 'reconciled', position: rec.state.position, at: this.now(), note: 'its stop is resting at Delta' });
    }
    const entry = found[0];
    /*
     * An entry Delta itself has cancelled or rejected (17 Nov 2026, 11:05 and 12:35 IST: four "entry pending" for hours,
     * the order read back as no longer working). The poll ended an entry only on its own deadline -- which cancels an
     * entry it reads as still resting -- or when it could not be found at all (`entryLost`), so one found ended by Delta
     * was asked after every pass, for ever. Whatever filled is on the record already (`absorb`, above): nothing filled is
     * a trade that never opened; a part is an open trade, protected by the rest of this poll.
     */
    if (entry && !entryDone && (entry.status === 'cancelled' || entry.status === 'rejected')) {
      this.entryDeadline.delete(tradeId);
      this.entryNowhere.delete(tradeId);
      rec = await this.commit(rec, { t: 'entry_cancelled', remaining: Math.max(0, entry.size - entry.filledSize), at: this.now() });
      if (isDone(rec.state)) return rec.state;
    }
    /*
     * "Closed" with nothing priced (20 Nov 2026, 12:35-14:27 IST: 22 entries over the four accounts read back as closed,
     * unfilled 0, no average fill price -- and Delta held no position from any of them). Read as filled, it was never
     * absorbed (`absorb` takes no fill without a price), and, seen, never "nowhere" either: "entry pending" until the
     * contract expired, each holding a place under "at most open". The contract's fills decide it (`entryUnpriced`).
     */
    if (entry && !entryDone && entry.status === 'filled' && entry.averageFillPrice === null && rec.state.entrySize === 0) {
      const decided = await this.entryUnpriced(rec, entry);
      if (decided) { rec = decided; if (isDone(rec.state)) return rec.state; }
    } else this.entryUnpricedSince.delete(tradeId);
    // Seen: whatever it says is the record's. Asked and found nowhere: counted toward giving it up (`entryLost`).
    if (entry || entryDone) this.entryNowhere.delete(tradeId);
    else if (entry === null) {
      const lost = await this.entryLost(rec);
      // Given up: nothing more to do. A fill found on the way is an open trade, and the rest of the poll protects it.
      if (lost) { rec = lost; if (isDone(rec.state)) return rec.state; }
    }
    if (!entry && !entryDone) {
      const over = await this.entryExpired(rec);
      if (over) { rec = over; if (isDone(rec.state)) return rec.state; }
    } else this.entryExpiredSince.delete(tradeId);

    // More of the same contract, working to add to the position.
    if (rec.state.adding) rec = await this.stepAdd(rec);

    // A resting entry that is being walked toward the bid.
    if (
      entry && (entry.status === 'open' || entry.status === 'partial') &&
      rec.plan.entry.chase && entry.limitPrice !== null
    ) {
      const startedAt = rec.events.find((e) => e.t === 'entry_submitted')?.at ?? this.now();
      const quote = await this.exchange.getQuote(rec.plan.symbol).catch(() => null);
      const product = await this.exchange.getProduct(rec.plan.symbol).catch(() => null);
      if (quote?.bid != null) {
        const from = rec.plan.entry.limitPrice ?? entry.limitPrice;
        const tick = product?.tickSize ?? 0.1;
        let want = priceFor('sell', chasePrice({
          startedAt, now: this.now(), from, bid: quote.bid,
          steps: rec.plan.entry.chase.steps, everyMs: rec.plan.entry.chase.everyMs,
        }), tick);
        // Not into a wide bid when the plan says so: hold at the mid until the
        // spread narrows. See `chaseFloor`.
        const floor = chaseFloor(quote.bid, quote.ask, rec.plan.entry.chase.maxCrossSpreadPct ?? null);
        if (floor !== null) {
          want = Math.max(want, Number.isFinite(floor) ? priceFor('sell', floor, tick) : entry.limitPrice);
        }
        /*
         * Never under the premium floor the gate held it to -- the strategy's own, else the desk's, as `runPrecheck`
         * takes it -- whatever the bid does; the add's walk keeps its own floor the same way (`stepAdd`). 12 Nov 2026
         * audit: the gate saw only the first price (11 on a 8 / 10 book), and the walk then sold 54 entries at
         * 6.90-9.00 under a $10 floor. A book that never comes up to the floor leaves the order resting there until
         * its window ends, as any unfilled entry.
         */
        const premiumFloor = rec.plan.minPremiumUsd ?? this.limits.minPremiumUsd;
        if (Number.isFinite(premiumFloor) && premiumFloor > 0) want = Math.max(want, priceFor('sell', premiumFloor, tick));
        if (want < entry.limitPrice) {
          // Moved, not replaced: the order never leaves the book, so there is
          // no moment where the entry is neither working nor filled.
          const moved = await this.exchange
            .editOrder(entry, { limitPrice: want })
            .catch((e) => (e instanceof OrderGone ? e : (this.note('chase', entry, e), null)));
          if (moved instanceof OrderGone) {
            // Filled or cancelled since the read a moment ago. That is the
            // order doing what it was sent to do, not a fault: read it again
            // now, so the fill is on the record this poll rather than next.
            const gone = await this.exchange.getOrderByClientId(entryId, rec.plan.symbol).catch(() => null);
            if (gone) rec = await this.absorb(rec, gone, 'entry');
          } else if (moved) {
            rec = await this.absorb(rec, moved, 'entry');
          }
        }
      }
    }

    // A buy's resting entry moved up with the offer, never over its cap (`TradePlan.entry.follow`).
    const follow = rec.plan.action === 'buy' ? rec.plan.entry.follow ?? null : null;
    if (entry && (entry.status === 'open' || entry.status === 'partial') && follow && entry.limitPrice !== null) {
      const quote = await this.exchange.getQuote(rec.plan.symbol).catch(() => null);
      if (quote?.ask != null && quote.ask > 0) {
        const tick = (await this.exchange.getProduct(rec.plan.symbol).catch(() => null))?.tickSize ?? 0.1;
        const want = Math.min(priceFor('buy', quote.ask * (1 + follow.slip), tick), priceFor('buy', follow.capPrice, tick));
        if (want > entry.limitPrice) {
          const moved = await this.exchange
            .editOrder(entry, { limitPrice: want })
            .catch((e) => (e instanceof OrderGone ? e : (this.note('follow', entry, e), null)));
          if (moved instanceof OrderGone) {
            const gone = await this.exchange.getOrderByClientId(entryId, rec.plan.symbol).catch(() => null);
            if (gone) rec = await this.absorb(rec, gone, 'entry');
          } else if (moved) {
            rec = await this.absorb(rec, moved, 'entry');
          }
        }
      }
    }

    /*
     * A signal's entry still resting, and the perp has already reached the signal's stop or target (18 Oct 2026
     * audit): the trade it was for is over. What is left is taken off the book, not sold into -- a fill now would only
     * be bought straight back by the perp watch. Nothing filled: nothing to close. Part filled: the rest is cancelled
     * and the filled part is the perp's levels' to judge (`underlyingExit`), as any open trade's. No market fallback.
     */
    const passed = entry && (entry.status === 'open' || entry.status === 'partial') ? this.underlyingPassed(rec) : null;
    if (entry && passed) {
      rec = await this.commit(rec, { t: 'entry_withdrawn', reason: passed, at: this.now() });
      await this.exchange.cancelOrder(entry).catch((e) => this.note('cancel entry', entry, e));
      this.entryDeadline.delete(tradeId);
      const after = await this.exchange.getOrderByClientId(entryId, rec.plan.symbol).catch(() => null);
      if (after) rec = await this.absorb(rec, after, 'entry');
      rec = await this.commit(rec, { t: 'entry_cancelled', remaining: entry.size - (after?.filledSize ?? entry.filledSize), at: this.now() });
      if (rec.state.position === 0) return rec.state;
    }

    // Entry timed out and is still resting: cancel what is left.
    /*
     * Its deadline from the journal when this process never set one (25 Nov 2026, 14:45 IST: a deploy restarted the desk
     * in the middle of a burst of 40 entries; the deadlines lived in memory only, so none of them ever timed out and all
     * sat "waiting" -- as four did for hours on 17 Nov). The entry's own sending time plus its window, as it was set.
     */
    const deadline = this.entryDeadline.get(tradeId) ?? entryDeadlineOf(rec);
    if (entry && (entry.status === 'open' || entry.status === 'partial') && deadline !== undefined && this.now() >= deadline) {
      rec = await this.commit(rec, { t: 'entry_timeout', at: this.now() });
      await this.exchange.cancelOrder(entry).catch((e) => this.note('cancel entry', entry, e));
      this.entryDeadline.delete(tradeId);
      const after = await this.exchange.getOrderByClientId(entryId, rec.plan.symbol).catch(() => null);
      if (after) rec = await this.absorb(rec, after, 'entry');
      rec = await this.commit(rec, { t: 'entry_cancelled', remaining: entry.size - (after?.filledSize ?? entry.filledSize), at: this.now() });

      if (rec.state.position === 0 && rec.plan.entry.marketFallback) {
        return (await this.marketFallback(tradeId)).state;
      }
    }

    // An exit printed: the other side has to go before it can re-open us.
    if (rec.state.exitWinner) rec = await this.cancelSiblings(rec);

    // A close at the market that bought back only part: follow up the rest.
    if (rec.state.phase === 'exit_pending' && rec.state.position !== 0 && rec.state.closing) {
      rec = await this.followUpClose(rec);
    }

    // Exits asked for off the fill follow the fill: a partial fill at a new
    // price moves the average, and the levels move with it.
    const anchored = anchorExits(rec);
    const moved = anchored !== rec;
    rec = anchored;
    // A target held off the book comes back once the contract has room for it again.
    if (rec.state.position !== 0) rec = await this.releaseHeldTarget(rec);
    if (rec.state.position !== 0 && rec.state.phase !== 'exit_pending'
      && (moved || missingProtection(rec, this.now(), this.stopAtMode) || this.protectionOwed.has(rec.state.tradeId))) {
      rec = await this.protect(rec);
      if (moved) await this.d.store.save(rec);
    }

    /*
     * The exits the desk judges itself, in order (owner, 2 Oct 2026: "the perp first, else the option"):
     *
     *   1. the underlying's levels -- a signal trade's SL and TGT on the BTC perp, its real exits;
     *   2. the option's own stop, judged here as well as at the exchange (after protection, so a stop
     *      reached on the very first poll still exits). The option's target is not judged here at all --
     *      it rests at Delta; see `stopIfReached`.
     *
     * Both in one poll only matters when both are reached in the same second; then the perp's reason is
     * the one written, and the option stop finds the position already closing.
     */
    if (rec.state.position !== 0 && rec.state.phase !== 'exit_pending') {
      rec = await this.underlyingExit(rec);
    }
    if (rec.state.position !== 0 && rec.state.phase !== 'exit_pending') {
      // On the board while it is fresh, as the stop watch judges: free, where a ticker is 3 units a contract (6 Nov 2026).
      let board: Quote | null = null;
      // A board that cannot be read is no reason to skip a stop: Delta is asked, as with none.
      try { board = this.d.boardQuote?.(rec.plan.symbol) ?? null; } catch { board = null; }
      const fromBoard = board !== null && this.now() - board.ts <= BOARD_QUOTE_FRESH_MS;
      rec = await this.stopIfReached(rec, fromBoard ? board : undefined, 'loop', fromBoard ? 'board' : 'rest');
    }
    // A bought position is not this desk's (it only sells): said once, and left to be closed by hand (`notOurs`).
    // The burst buy's own (`origin: 'burst'`) is its watcher's to sell: not said.
    if (rec.state.position > 0 && rec.state.phase !== 'exit_pending' && rec.plan.origin !== 'burst') rec = await this.notOurs(rec);

    if (rec.state.position === 0 && rec.state.entrySize > 0 && rec.state.phase !== 'flat') {
      rec = await this.cancelSiblings(rec, true);
      rec = await this.commit(rec, { t: 'reconciled', position: 0, at: this.now(), note: 'closed' });
      this.stopSince.delete(rec.state.tradeId);
      this.markSince.delete(rec.state.tradeId);
      this.targetNowhere.delete(rec.state.tradeId);
    }

    return rec.state;
  }

  /** Cross the spread, but only after the gates say the market is still sane. */
  private async marketFallback(tradeId: string): Promise<TradeRecord> {
    let rec = (await this.d.store.get(tradeId))!;
    const product = await this.exchange.getProduct(rec.plan.symbol).catch(() => null);
    const gate = await this.runPrecheck(rec.plan, product);
    if (!gate.ok) {
      return await this.commit(rec, {
        t: 'aborted',
        reason: `market fallback refused: ${gate.failures.map((x) => x.message).join(' ')}`,
        at: this.now(),
      });
    }
    const size = product ? lotsToContracts(rec.plan.lots, product.lotSize) : rec.plan.lots;
    try {
      const ack = await this.exchange.placeOrder({
        clientOrderId: clientId(tradeId, 'entry', 2),
        symbol: rec.plan.symbol,
        productId: product?.productId ?? 0,
        side: rec.plan.action === 'buy' ? 'buy' : 'sell', type: 'market', size, role: 'entry',
      });
      rec = await this.absorb(rec, ack, 'entry');
      if (rec.state.position !== 0) rec = await this.protect(rec);
    } catch (e) {
      if (e instanceof SubmitTimeout || e instanceof ExchangeUnavailable) {
        rec = await this.commit(rec, { t: 'entry_submit_unknown', at: this.now() });
      } else if (e instanceof OrderRejected) {
        rec = await this.commit(rec, { t: 'entry_rejected', reason: e.message, at: this.now() });
      } else throw e;
    }
    return rec;
  }

  /**
   * The other open trades on this contract.
   *
   * Two strategies may hold the same contract (decision 0011, 30 Sep 2026).
   * Each trade's orders and fills are its own -- its client ids say so -- and
   * Delta's position for the symbol is their sum. Anything that reads the
   * exchange by symbol has to leave a sibling's orders and contracts alone.
   */
  private async siblingsOn(rec: TradeRecord): Promise<TradeRecord[]> {
    return (await this.d.store.open())
      .filter((t) => t.plan.symbol === rec.plan.symbol && t.state.tradeId !== rec.state.tradeId);
  }

  /** An order some other open trade on this contract placed. Never this trade's to move or cancel. */
  private static ownedByAnother(o: ExchangeOrder, siblings: readonly TradeRecord[]): boolean {
    return siblings.some((t) => ownsClientId(t.state.tradeId, o.clientOrderId));
  }

  // ----------------------------------------------------------- protection
  /**
   * Put a target and a stop behind the position, sized from what we actually
   * hold. If either cannot be placed the trade is marked unprotected -- it is
   * never quietly left naked.
   */
  /**
   * Make the book match the plan.
   *
   * Written as a reconciler rather than as "place what I do not remember
   * placing", because the desk's memory and the exchange's book had drifted:
   * a cancel was refused, the refusal was swallowed, a replacement went on
   * beside the order it was meant to replace, and Delta -- which will not hold
   * two reduce-only orders totalling more than the position -- cancelled one of
   * them. The screen said the target was at 1.80 while the book had 26.40.
   *
   * So the book is read first and it is the authority. Each leg is then one of
   * four cases: right already, wrong price, present but unwanted, or missing.
   * A cancel is verified before its replacement is sent, because an unverified
   * cancel is exactly how two live orders happen.
   */
  async protect(recIn: TradeRecord): Promise<TradeRecord> {
    // A bought position: nothing is put behind it. Every order below is a short's buy-back, and on a long a reduce-only
    // buy would add to it, not close it. It is said once (`notOurs`) and closed by hand.
    if (recIn.state.position > 0 || recIn.plan.action === 'buy') return recIn;
    let rec = anchorExits(recIn);
    const size = protectionSize(rec.state);
    if (size === 0) return rec;
    if (rec.plan.takeProfitPrice === null && rec.plan.stopPrice === null) {
      /*
       * A price the fill overtook is not "nothing wanted": it is a stop that
       * cannot be placed. Say so once, loudly, before clearing the book --
       * `wantsProtection` is still true, so the machine raises the alarm and
       * the phone call goes out.
       */
      if (rec.plan.exitProblem && rec.state.wantsProtection
        && !rec.events.some((e) => e.t === 'protection_failed' && e.reason === rec.plan.exitProblem)) {
        rec = await this.commit(rec, {
          t: 'protection_failed', reason: rec.plan.exitProblem, at: this.now(),
        });
      }
      // Nothing placeable. Anything still resting is left over and has to go.
      return this.clearProtection(rec);
    }

    // A refusal is not worth repeating every second. Delta answered
    // `no_position_for_reduce_only` because it had not registered the fill yet,
    // and hammering it does not make it register faster.
    const notBefore = this.protectAfter.get(rec.state.tradeId);
    if (notBefore !== undefined && this.now() < notBefore) return rec;
    /*
     * The venue taking nothing new (18 Oct 2026, Delta's cancel-only mode): what rests is left as it is -- an edit is
     * refused, and the cancel-and-replace behind it would take a good order off with nothing to put back -- and asked
     * again when the venue's hold ends. A position with no stop on at all still goes on below: that one is unprotected,
     * and says so.
     */
    const restriction = this.exchange.restriction?.() ?? null;
    if (restriction && (rec.state.protection.stopLoss || !rec.state.wantsProtection)) {
      this.protectAfter.set(rec.state.tradeId, restriction.until);
      this.protectionOwed.add(rec.state.tradeId);
      return rec;
    }

    /*
     * Three reads, none of which depends on the other two, so they go together.
     *
     * Run one after another they were most of the gap between a fill printing
     * and the exits reaching the book -- measured at 1.81 seconds on a live
     * trade, which is a long time to hold a position with nothing behind it.
     * Each is a round trip to Delta and the latency is almost all of the cost.
     *
     * When the position turns out not to be registered yet the other two reads
     * are wasted, which is the trade being made: two reads at weight 3 against
     * a limit of 20,000 per five minutes, in exchange for a shorter window
     * where the position is naked.
     */
    const [heldRaw, product, book] = await Promise.all([
      this.exchange.getPositions()
        .then((ps) => ps.find((p) => p.symbol === rec.plan.symbol)?.size ?? 0)
        .catch(() => null),
      this.exchange.getProduct(rec.plan.symbol).catch(() => null),
      this.exchange.getOpenOrders(rec.plan.symbol).catch(() => null),
    ]);

    // Reduce-only orders need a position the exchange agrees exists.
    const held = heldRaw;
    if (held === null) return rec;
    if (held === 0) {
      this.protectAfter.set(rec.state.tradeId, this.now() + PROTECT_RETRY_MS);
      return rec;
    }

    const tick = product?.tickSize ?? 0.1;
    const attempt = rec.events.filter(
      (e) => e.t === 'protection_placed' || e.t === 'protection_failed',
    ).length;

    if (book === null) return rec;
    // A sibling trade's exits on the same contract are not this trade's to reconcile (0011).
    // An order nobody owns -- placed by hand, or before client ids -- is still treated as this trade's.
    const siblings = await this.siblingsOn(rec);
    const resting = book.filter((o) => o.reduceOnly && (o.status === 'open' || o.status === 'partial')
      && !TradeEngine.ownedByAnother(o, siblings));

    let failure: string | null = null;
    // Which legs failed, so a target alone that did not go on is not called an unprotected position.
    const failedLegs = new Set<'take_profit' | 'stop_loss'>();
    // A leg left resting at its old level because the venue took no change: where it rests, for the record.
    const restsOld = new Map<'take_profit' | 'stop_loss', number | null>();
    // A recorded exit found filled while this ran: taken in, and the book is left for the next poll (`settle`).
    let filledMeanwhile = false;
    // Delta's rate limit met here, with `quotaSafe`: the longest wait it named, so the retry comes when the wait is over.
    let rateWaitMs = 0;
    const settle = async (
      role: 'take_profit' | 'stop_loss',
      wanted: number | null,
      match: (o: ExchangeOrder) => boolean,
      priceOf: (o: ExchangeOrder) => number | null,
      field: 'limitPrice' | 'stopPrice',
      place: (cid: string, price: number) => Promise<void>,
    ): Promise<string | null> => {
      let live = resting.filter(match);
      /*
       * The order the record holds for this leg, not in the read: asked for by its own id before anything is placed
       * (20 Oct 2026, 13:01 IST). The read of C-BTC-83000-201026's open orders came back without one trade's target T0
       * as the 1:00 PM step moved it, so nothing was edited or cancelled and T1 went on beside it -- two reduce-only
       * buy-backs for one contract until T0 filled at its old price, and Delta trimmed a sibling's target to fit them.
       * A list can miss an order; a lookup by id is the answer. Resting, it is this leg's, edited or cancelled below
       * as any other. Not to be asked: a target is not placed this time -- the stop protects, and the next poll asks
       * again -- while a stop goes on as before: two stops are safer than none.
       */
      const recorded = role === 'take_profit' ? rec.state.protection.takeProfit : rec.state.protection.stopLoss;
      /*
       * Found on the book read: "missing since" is over (15 Nov 2026, 14:02). It was cleared only when the look-up by
       * id found the target, never when the read itself showed it, so one miss at 09:50 left its time behind; the next
       * miss, four hours on, read as "missing four hours" and T1 went on beside a resting T0 at once -- and Delta
       * cancelled two sibling targets on the 63,400 PE for want of room (`no_position_left_for_reduce_only`).
       */
      if (role === 'take_profit' && recorded && live.some((o) => o.clientOrderId === recorded)) this.targetNowhere.delete(rec.state.tradeId);
      if (recorded && ownsClientId(rec.state.tradeId, recorded) && !live.some((o) => o.clientOrderId === recorded)) {
        const seen = await this.exchange.getOrderByClientId(recorded, rec.plan.symbol).then((o) => o, () => undefined);
        if (seen === undefined && role === 'take_profit') {
          failure ??= 'could not check the target already placed: none put beside it';
          failedLegs.add(role);
          return recorded;
        }
        /*
         * Asked, and answered "nowhere" (22 Oct 2026, 14:00:55): the 2 PM step moved C-BTC-83400-221026's targets and
         * one trade's T1 went on while its T0 still rested -- 16 reduce-only buy-backs for 15 contracts, Delta cut a
         * sibling's target to fit (`no_position_left_for_reduce_only`), and that sibling read short for 44 minutes after
         * the contract was flat. "Nowhere" is the look-up having found nothing, not proof the order is gone: the target
         * is not put beside it until it has been nowhere for `TARGET_NOWHERE_MS`, read after read. The stop protects
         * meanwhile, and the next look finds it -- or it really is gone, and a minute on, a target goes back on.
         */
        if (seen === null && role === 'take_profit') {
          const since = this.targetNowhere.get(rec.state.tradeId) ?? this.now();
          this.targetNowhere.set(rec.state.tradeId, since);
          if (this.now() - since < TARGET_NOWHERE_MS) {
            failure ??= 'the target already placed was not found: none put beside it until it has been missing a minute';
            failedLegs.add(role);
            return recorded;
          }
        }
        if (seen) this.targetNowhere.delete(rec.state.tradeId);
        /*
         * Found, and filled: not on the book because it bought back (25 Oct 2026, 14:01). The 2 PM step re-asked
         * C-BTC-81600-251026's targets as T0 filled at 1.3; the read missed T0, the look-up found it filled and it was
         * passed over, so T1 went on, Delta cancelled it for want of a position (`no_position_left_for_reduce_only`)
         * and T1 became the record -- T0's fill was not read until 17:29, nine trades short on the screen for three
         * and a half hours on a flat contract. The fill is taken in now, and nothing is placed: the record is the
         * order that filled, and the poll that follows ends the trade or protects what is left at its new size.
         */
        if (seen && seen.filledSize > 0 && seen.status !== 'open' && seen.status !== 'partial') {
          const before = rec.state.fills.length;
          rec = await this.absorb(rec, seen, role);
          if (rec.state.fills.length > before) { filledMeanwhile = true; return recorded; }
        }
        if (seen && seen.reduceOnly && (seen.status === 'open' || seen.status === 'partial') && match(seen)) live = [...live, seen];
      }
      // Both legs round towards firing rather than towards a better price: a
      // level that misses by a tick is a level that does not exist. One tick of
      // slippage is cheaper than an exit that never happens.
      // Both are buy-backs of a short: the stop up through its level, the target
      // up to the tick but never to the entry (`targetTickFor`).
      const target = wanted === null ? null
        : role === 'stop_loss' ? stopPriceFor('buy', wanted, tick) : targetTickFor(wanted, tick, rec.state.entryAvgPrice);

      // Right already, and the right size: keep it, and remember which it is.
      // The size that counts is what is still resting. A target that has bought
      // back 203 of 425 is covering the 222 left, and that is correct.
      const keep = target === null
        ? undefined
        : live.find((o) => priceOf(o) === target && o.size - o.filledSize === size);

      /*
       * One order is on the book at the wrong level, and one is wanted: move it
       * rather than replacing it.
       *
       * Delta's PUT /v2/orders edits in place, which removes this whole class
       * of failure -- there is no window where the position is unprotected, and
       * no moment where two reduce-only orders exist and the exchange has to
       * decide which of them over-commits the position. That moment is what
       * produced "reduce only orders cancelled" and a book that disagreed with
       * the screen.
       */
      /*
       * Only an order with nothing filled yet. Delta's `size` on an edit is the
       * order's total, filled part included, so asking a half-filled 425 for 222
       * would leave 19 resting -- not 222. Cancelling leaves the filled part
       * alone, so a half-filled order goes the long way below.
       */
      if (!keep && target !== null && live.length === 1 && live[0]!.filledSize === 0) {
        const only = live[0]!;
        try {
          await this.exchange.editOrder(only, {
            [field]: target,
            size,
            // A stop limit's price travels with its trigger; left behind, the
            // two describe different stops.
            ...(field === 'stopPrice' && only.type === 'stop_limit'
              ? { limitPrice: stopFillLimit('buy', target, tick) }
              : {}),
          });
          return only.clientOrderId ?? clientId(rec.state.tradeId, role, attempt);
        } catch (e) {
          // The venue takes no change just now (Delta's cancel-only mode): the order rests where it is, and is kept.
          // The long way below would cancel it -- cancels are taken -- and have nothing to put back.
          if (e instanceof VenueRestricted) {
            failure ??= (e as Error).message;
            failedLegs.add(role);
            restsOld.set(role, priceOf(only));
            return only.clientOrderId ?? clientId(rec.state.tradeId, role, attempt);
          }
          /*
           * Delta's rate limit (2 Dec 2026, 12:35 IST, `quotaSafe`): the order rests where it is, as above. The long way
           * below sends a cancel into the same refusal -- refused too, "could not cancel the stop loss already on the
           * book" -- and a position whose stop never moved was called unprotected. Tried again when the wait is over.
           */
          if (this.quotaSafe && isRateLimited(e)) {
            failure ??= (e as Error).message;
            failedLegs.add(role);
            restsOld.set(role, priceOf(only));
            rateWaitMs = Math.max(rateWaitMs, rateLimitedWaitMs(e));
            return only.clientOrderId ?? clientId(rec.state.tradeId, role, attempt);
          }
          // Some venues refuse an edit that a cancel-and-replace would allow.
          // Fall through and do it the long way, verifying as we go. (Nothing is noted for a refused edit -- and
          // nothing forgotten: this cleared `failure` once, the other leg's with it, so its retry was never set.)
          void e;
        }
      }

      /*
       * This leg's own trouble, apart from the other's (11 Oct 2026). The two shared one `failure`, so a target Delta
       * did not answer (a 502, 10 Oct 22:07) made the stop return here without being sent: the position had neither
       * until the retry, six seconds on -- and the retry backs off, so longer the next time. The stop is the leg
       * that protects; the target's failure is not a reason to hold it back. What holds a leg back is its own
       * cancel that did not take, as before.
       */
      let uncancelled = false;
      for (const o of live) {
        if (o === keep) continue;
        const gone = await this.cancelAndVerify(o);
        // A cancel that did not take means the book still holds it. Sending a
        // replacement now is what over-commits the position.
        if (!gone) { uncancelled = true; failedLegs.add(role); failure ??= `could not cancel the ${role.replace('_', ' ')} already on the book`; }
      }
      if (uncancelled) return keep?.clientOrderId ?? null;
      if (keep) return keep.clientOrderId;
      if (target === null) return null;

      const cid = clientId(rec.state.tradeId, role, attempt);
      try {
        await place(cid, target);
        return cid;
      } catch (e) {
        failure ??= (e as Error).message;
        failedLegs.add(role);
        if (this.quotaSafe && isRateLimited(e)) rateWaitMs = Math.max(rateWaitMs, rateLimitedWaitMs(e));
        return null;
      }
    };

    /*
     * The target rests on the book as a plain reduce-only limit buy.
     *
     * It was briefly a `take_profit_order` trigger, on the reasoning that a
     * resting bid only fills when somebody offers at it, so a decayed option
     * could fall straight through the level untouched. That reasoning was
     * right; the implementation was not. Delta fired the trigger the instant it
     * landed -- a short sold at 7.00 with a target at 0.50 bought itself back at
     * 7.00 less than four seconds later, twice, for a real loss. The trigger
     * direction for a *buy* is not what the docs led me to read into it.
     *
     * So the exchange is no longer asked to decide when the target is reached.
     * A resting limit buy has one property that matters here and cannot be got
     * wrong: it fills at its price or better, never worse. It cannot cost money
     * by firing early.
     *
     * The case it misses -- the mark falling through with no offer at the level
     * -- is left missed, on purpose. For a while the desk covered it by watching
     * the mark and buying back at the market, and on 10 September that paid a
     * 2.00 offer against a 1.00 target on two legs. A target is the price you
     * will pay; if nobody sells there, the position stays on.
     */
    /*
     * The stop first, then the target (10 Nov 2026): with room at Delta for one more order on the contract and not two
     * (`DELTA_ORDERS_PER_CONTRACT`), whichever went first took it -- the target, as this stood -- and the trade rested
     * with a target and no stop. Each leg is settled on its own, so the order changes nothing else.
     *
     * The stop stays a trigger at the exchange, because its whole value is that
     * it works when this process does not -- but at the backstop, not at the
     * stop itself: Delta triggers it on the mark, and the mark spikes on thin
     * options. The stop the trader set is judged here, on the offer, by
     * `stopIfReached`. See `backstopFor`.
     */
    const slAt = restingStopOf(rec, this.stopAtMode);
    const sl = await settle(
      'stop_loss',
      slAt,
      // Either shape counts as the stop leg: a stop market placed before
      // 12 September is still a stop, and must be recognised to be replaced.
      (o) => o.type === 'stop_market' || o.type === 'stop_limit',
      (o) => o.stopPrice,
      'stopPrice',
      (cid, price) => this.exchange.placeOrder({
        clientOrderId: cid, symbol: rec.plan.symbol, productId: product?.productId ?? 0,
        side: 'buy', type: 'stop_limit', size, stopPrice: price,
        limitPrice: stopFillLimit('buy', price, tick), reduceOnly: true, role: 'stop_loss',
        triggerOn: restingTriggerFor(rec.state.entryAvgPrice, this.stopAtMode),
      }).then(() => {}),
    );
    // A fill came in: the size and the legs here were worked for the position before it. Nothing more is placed; the
    // other exit goes, as the poll takes it off after any exit's fill, before it can reopen the position (0006).
    if (filledMeanwhile) return rec.state.exitWinner ? this.cancelSiblings(rec) : rec;

    // A target the exchange kept cancelling is held off the book for a while (`noteTargetChurn`): left as it is.
    const holdTarget = targetHoldOf(rec).until > this.now();
    const tp = holdTarget ? rec.state.protection.takeProfit : await settle(
      'take_profit',
      rec.plan.takeProfitPrice,
      (o) => o.type === 'limit',
      (o) => o.limitPrice,
      'limitPrice',
      (cid, price) => this.exchange.placeOrder({
        clientOrderId: cid, symbol: rec.plan.symbol, productId: product?.productId ?? 0,
        side: 'buy', type: 'limit', size, limitPrice: price,
        reduceOnly: true, role: 'take_profit',
      }).then(() => {}),
    );
    if (filledMeanwhile) return rec.state.exitWinner ? this.cancelSiblings(rec) : rec;

    // Size is part of the identity of a protective order, not a detail of it:
    // the same ids covering a different number of contracts is a change.
    // The stop's level is part of its identity too: a backstop moved to a new level is written down as moved.
    const restsAt = sl === null ? null : restsOld.has('stop_loss') ? restsOld.get('stop_loss')! : slAt;
    if (tp !== rec.state.protection.takeProfit
        || sl !== rec.state.protection.stopLoss
        || rec.state.protection.size !== size
        || (rec.state.protection.stopAt ?? undefined) !== (restsAt ?? undefined)) {
      rec = await this.commit(rec, {
        t: 'protection_placed', takeProfit: tp, stopLoss: sl, size, stopAt: restsAt, at: this.now(),
      });
    }

    if (failure === null) {
      this.protectAfter.delete(rec.state.tradeId);
      this.protectionOwed.delete(rec.state.tradeId);
      return rec;
    }
    this.protectionOwed.add(rec.state.tradeId);

    const tries = rec.events.filter((x) => x.t === 'protection_failed').length;
    this.protectAfter.set(
      rec.state.tradeId,
      // Delta named its wait (`quotaSafe`): tried again just after it, not after a back-off that doubles to a minute --
      // 12:35 on 2 Dec 2026 waited 22-34 s for a limit that cleared in 5.
      this.now() + (rateWaitMs > 0 ? rateWaitMs + RATE_RETRY_MARGIN_MS : Math.min(PROTECT_RETRY_MAX_MS, PROTECT_RETRY_MS * 2 ** tries)),
    );
    // The target alone, with a stop on the book: said as the target's trouble, not the position's.
    const only = failedLegs.size === 1 ? [...failedLegs][0]! : null;
    // The stop left resting at its old level (`quotaSafe`): covered, not unprotected (`stopRests`).
    const stopRests = this.quotaSafe && sl !== null && (!failedLegs.has('stop_loss') || restsOld.has('stop_loss'));
    return await this.commit(rec, {
      t: 'protection_failed', reason: failure, at: this.now(),
      ...(only === 'take_profit' && sl !== null ? { leg: 'take_profit' as const } : {}),
      ...(stopRests ? { stopRests: true } : {}),
    });
  }

  /**
   * Cancel, then look again.
   *
   * `cancelOrder` reports nothing useful: a venue that refuses the cancel and a
   * venue that honours it both return quietly. The only way to know is to read
   * the order back.
   */
  private async cancelAndVerify(order: ExchangeOrder): Promise<boolean> {
    return (await this.cancelAndRead(order)).gone;
  }

  /**
   * Cancel, look again, and say what was seen: `gone` as `cancelAndVerify` answers it, and the order as it stands after
   * -- which may have filled meanwhile. A stop triggered in the moment it was being taken off is not cancelled, it is
   * a fill (30 Oct 2026, below), and only the order read back can say so.
   */
  private async cancelAndRead(order: ExchangeOrder): Promise<{ gone: boolean; after: ExchangeOrder | null }> {
    // A cancel the venue did not take is not one (22 Oct 2026): only its look-up can say it is gone -- and "nowhere"
    // after a cancel refused is no proof, so it is not taken as one.
    let refused = false;
    await this.exchange.cancelOrder(order).catch((e) => { refused = !(e instanceof OrderGone); this.note('cancel', order, e); });
    if (!order.clientOrderId) return { gone: !refused, after: null };
    let after: ExchangeOrder | null;
    try {
      after = await this.exchange.getOrderByClientId(order.clientOrderId, order.symbol);
    } catch {
      // Could not ask is not gone. Until 1 Oct 2026 a failed read counted as a
      // confirmed cancel, which is the one answer this method exists to rule out.
      return { gone: false, after: null };
    }
    if (after === null) return { gone: !refused, after: null };   // gone from the book -- if the cancel was taken
    return { gone: after.status !== 'open' && after.status !== 'partial', after };
  }

  /** Take every protective order off the book, verifying each one. */
  private async clearProtection(recIn: TradeRecord): Promise<TradeRecord> {
    let rec = recIn;
    const book = await this.exchange.getOpenOrders(rec.plan.symbol).catch(() => []);
    const siblings = await this.siblingsOn(rec);
    for (const o of book.filter((x) => x.reduceOnly && !TradeEngine.ownedByAnother(x, siblings))) {
      await this.cancelAndVerify(o);
    }
    if (rec.state.protection.takeProfit || rec.state.protection.stopLoss) {
      rec = await this.commit(rec, {
        t: 'protection_placed', takeProfit: null, stopLoss: null, size: 0, at: this.now(),
      });
    }
    return rec;
  }
  /**
   * One exit won. Take the other one off the book.
   *
   * A leg comes off the record only once the venue confirms it is off the book.
   * Until 1 Oct 2026 it came off whatever happened: a lookup that failed, or a
   * cancel Delta did not honour, still wrote `sibling_cancelled`, and the desk
   * forgot an order that could still be resting -- a reduce-only buy which, with
   * two trades on one contract (0011), buys back the other trade's contracts.
   * A leg that cannot be confirmed stays on the record and is tried again: by
   * the trade's own poll while it is open, by `sweepLeftovers` once it is done,
   * and said out loud after `LEFTOVER_ALARM_MS`.
   */
  /** Each resting leg of the trade, looked up now: by its client id, as `cancelSiblings` reads it. */
  private lookLegs(rec: TradeRecord): ReadonlyMap<string, Promise<ExchangeOrder | null>> {
    const out = new Map<string, Promise<ExchangeOrder | null>>();
    for (const cid of [rec.state.protection.takeProfit, rec.state.protection.stopLoss]) {
      if (!cid) continue;
      const read = this.exchange.getOrderByClientId(cid, rec.plan.symbol);
      // A failed read is answered where it is used; one not used at all is not an error of anyone's.
      read.catch(() => {});
      out.set(cid, read);
    }
    return out;
  }

  /** `looked`: the legs already looked up (`lookLegs`), by client id; a leg not in it is looked up here. */
  private async cancelSiblings(recIn: TradeRecord, all = false, looked?: ReadonlyMap<string, Promise<ExchangeOrder | null>>): Promise<TradeRecord> {
    let rec = recIn;
    const winner = rec.state.exitWinner;
    const unconfirmed: string[] = [];
    /*
     * The two legs looked up and taken off together (21 Oct 2026): a stop's close waited a second for its target's
     * cancel and another for its backstop's before the buy-back went out, the offer moving meanwhile. They are this
     * trade's own two orders and independent of each other, and Delta charges nothing for a cancel. Written to the
     * journal one after the other, in their order, once both have answered.
     */
    const legs = ([['take_profit', rec.state.protection.takeProfit], ['stop_loss', rec.state.protection.stopLoss]] as const)
      .filter(([role, cid]) => cid && (all || role !== winner));
    const seen = await Promise.all(legs.map(async ([, cid]): Promise<{ gone: boolean; order: ExchangeOrder | null }> => {
      let o: ExchangeOrder | null;
      try {
        o = await (looked?.get(cid!) ?? this.exchange.getOrderByClientId(cid!, rec.plan.symbol));
      } catch (e) {
        this.note('cancel sibling', { orderId: cid!, symbol: rec.plan.symbol }, e);
        return { gone: false, order: null };
      }
      if (!o) return { gone: true, order: null };
      if (o.status !== 'open' && o.status !== 'partial') return { gone: true, order: o };
      const c = await this.cancelAndRead(o);
      return { gone: c.gone, order: c.after ?? o };
    }));
    for (const [i, [role]] of legs.entries()) {
      /*
       * A leg that filled is a fill, not a cancel (30 Oct 2026, account 1, C-BTC-79000): the backstop of a trade the desk
       * was closing triggered at 10:41:49 and filled at 254, two seconds before the desk's own close filled at 248. Its
       * look-up said "not open", which read as cancelled: the fill was never booked, the close bought a second contract,
       * and a sibling on the contract was found flat on Delta at 11:03 with nothing booked for it. What a leg filled is
       * taken in here while the trade still holds -- the close that follows sees the position it leaves, and sends
       * nothing once there is nothing left to close.
       */
      const o = seen[i]!.order;
      if (o && o.filledSize > 0 && rec.state.position !== 0) rec = await this.absorb(rec, o, role);
      if (!seen[i]!.gone) { unconfirmed.push(role === 'take_profit' ? 'target' : 'stop'); continue; }
      rec = await this.commit(rec, { t: 'sibling_cancelled', role, at: this.now() });
    }
    this.noteLeftover(rec, unconfirmed);
    return rec;
  }

  /**
   * A target the exchange took off again. Held off the book rather than fought over (14 Oct 2026, owner: "best
   * practice"): at once where Delta says the position has no reduce-only room left for it (`NO_REDUCE_ONLY_ROOM`),
   * else after `TARGET_CHURN_LIMIT` cancels inside `TARGET_CHURN_WINDOW_MS`. The first hold is `TARGET_HOLD_MS`; a
   * second -- it came straight back -- is for the rest of the trade: putting it back every quarter of an hour only
   * made a quarter-hourly alarm and another round of cancels. Said once each time it is held, and no more. The stop
   * is never held back, and the perp's exits are untouched.
   */
  private async noteTargetChurn(rec: TradeRecord, reason: string | null): Promise<TradeRecord> {
    const now = this.now();
    const hold = targetHoldOf(rec);
    if (hold.until > now) return rec;
    const recent = rec.events.filter((e) => e.t === 'sibling_cancelled' && e.role === 'take_profit' && now - e.at <= TARGET_CHURN_WINDOW_MS).length;
    const definitive = reason === NO_REDUCE_ONLY_ROOM;
    if (!definitive && recent < TARGET_CHURN_LIMIT) return rec;
    /*
     * Delta's reason, and the room already back (19 Oct 2026, C-BTC-83400: 45 trades a lot each on one contract, nine
     * targets held and nine alarms in two minutes). Delta keeps the resting reduce-only targets within the position:
     * a stop of another trade's fills, the position is a lot smaller, and Delta cancels a target -- whichever it picks,
     * not the stopped trade's, which the desk then takes off too. The room is there again: put back at once, said in
     * the journal, no alarm. Once: taken off again inside the window, it is held as before.
     */
    if (definitive && recent <= 1 && this.releasesOf(rec, now) < TARGET_RELEASE_LIMIT) {
      const room = await this.targetRoom(rec);
      if (room !== null && room >= Math.abs(rec.state.position)) {
        this.takeRoom(rec);
        return this.commit(rec, {
          t: 'exit_step', kind: 'released', at: now, title: 'Target put back on Delta',
          detail: `Delta took it off (${reason}) as another trade's exit made the position smaller; the room is back `
            + `(${room} contracts), so it goes straight back.`,
        });
      }
    }
    const forGood = hold.holds + 1 >= 2;
    // Who else was on the contract: their orders are what took the room, and fewer of them later gives it back.
    const sharedWith = (await this.siblingsOn(rec)).length;
    const why = definitive
      ? `Delta cancelled this trade's target: the position has no reduce-only room left for it (${reason})`
      : `Delta cancelled this trade's target ${recent} times in ${Math.round(TARGET_CHURN_WINDOW_MS / 60_000)} minutes${reason ? ` (${reason})` : ''}`;
    const minutes = Math.round(TARGET_HOLD_MS / 60_000);
    // Written down, not remembered: a restart at 10:30 forgot four holds and put all four targets straight back.
    rec = await this.commit(rec, {
      t: 'exit_step', kind: 'held', at: now,
      title: forGood ? 'Target kept off Delta for the rest of the trade' : `Target kept off Delta for ${minutes} minutes`,
      detail: `${why}. The stop and the perp's exits stay.`,
      until: forGood ? null : now + TARGET_HOLD_MS, sharedWith, cause: definitive ? 'no-room' : 'churn',
    });
    const alarm = `${rec.plan.symbol}: ${why}. `
      + (forGood
        ? 'It came straight back after the last hold, so it stays off the book for the rest of this trade; '
        : `It is held off the book for ${minutes} minutes rather than re-placed again; `)
      + 'the stop and the perp\'s exits stay.';
    // Delta's reason on a first hold: the room may come back in seconds (another trade's target cancelled behind the
    // fill that took it). Said at the first recheck only if it has not -- not nine times over a burst of stops.
    if (definitive && !forGood) {
      this.holdUnsaid.set(rec.state.tradeId, alarm);
      this.holdCheckedAt.set(rec.state.tradeId, now);
    } else this.d.onAlarm?.(rec.state, alarm, rec.plan);
    return rec;
  }

  /**
   * A held target put back once the room it waited on is there (18 Oct 2026: C-BTC-82400, four trades on one contract;
   * a target held "for the rest of the trade" at 2:01 PM stayed off the book after the other three had closed by 2:13 --
   * the room was its own again, and it went to the settlement with no target). The room on a position is taken by the
   * contract's other trades' orders, so fewer of them than when it was held (`sharedWith`) is room given back: the hold
   * ends, said once, and the next pass puts the target on. A trade alone on its contract when held stays held -- the
   * room was not its siblings' to give -- so this cannot go round in a loop. A hold written before `sharedWith` was
   * kept is ended when the trade is alone on the contract. Looked at every `HOLD_RECHECK_MS`, not every pass.
   */
  private async releaseHeldTarget(rec: TradeRecord): Promise<TradeRecord> {
    const now = this.now();
    if (!(targetHoldOf(rec).until > now)) { this.holdCheckedAt.delete(rec.state.tradeId); this.holdUnsaid.delete(rec.state.tradeId); return rec; }
    const checked = this.holdCheckedAt.get(rec.state.tradeId);
    if (checked !== undefined && now - checked < HOLD_RECHECK_MS) return rec;
    this.holdCheckedAt.set(rec.state.tradeId, now);
    const held = [...rec.events].reverse().find((e): e is Extract<TradeEvent, { t: 'exit_step' }> => e.t === 'exit_step' && e.kind === 'held');
    if (!held) return rec;
    const siblings = (await this.siblingsOn(rec)).length;
    // The room as Delta has it (19 Oct 2026): the position less the targets resting on it -- read, not guessed from a
    // count of trades. Past `TARGET_RELEASE_LIMIT` releases in the window, or unread, the count as before.
    const size = Math.abs(rec.state.position);
    // Only a hold Delta gave its room for: one it took off again and again with room to spare is not ended by room.
    const real = held.cause === 'no-room' && this.releasesOf(rec, now) < TARGET_RELEASE_LIMIT ? await this.targetRoom(rec) : null;
    const room = real !== null ? real >= size : held.sharedWith !== undefined ? siblings < held.sharedWith : siblings === 0;
    if (!room) {
      const unsaid = this.holdUnsaid.get(rec.state.tradeId);
      if (unsaid !== undefined) { this.holdUnsaid.delete(rec.state.tradeId); this.d.onAlarm?.(rec.state, unsaid, rec.plan); }
      return rec;
    }
    this.holdCheckedAt.delete(rec.state.tradeId);
    this.holdUnsaid.delete(rec.state.tradeId);
    this.protectAfter.delete(rec.state.tradeId);
    if (real !== null) this.takeRoom(rec);
    return this.commit(rec, {
      t: 'exit_step', kind: 'released', at: now, title: 'Target back on Delta',
      detail: real !== null
        ? `The position has room for it again (${real} contracts free of resting targets).`
        : siblings === 0
          ? 'The contract\'s other trades have closed: the position\'s reduce-only room is this trade\'s own again.'
          : `Fewer trades share the contract now (${siblings}, from ${held.sharedWith}): there is room on the position for it again.`,
    });
  }

  /** How many times this trade's target was put back inside `TARGET_RELEASE_WINDOW_MS`. */
  private releasesOf(rec: TradeRecord, now: number): number {
    return rec.events.filter((e) => e.t === 'exit_step' && e.kind === 'released' && now - e.at <= TARGET_RELEASE_WINDOW_MS).length;
  }

  /**
   * The room on the contract's position for one more reduce-only target, in contracts: the position, less what the
   * reduce-only limit orders resting on its closing side already cover (19 Oct 2026). Delta held 45 one-lot targets
   * and 45 one-lot stops on a 45-lot short, so a stop not yet triggered takes none of it; and each stop that filled
   * took one target with it. Null when either could not be read. Read once for the trades looked at in the same
   * moment, and what one of them is put back with is taken off it (`takeRoom`).
   */
  private async targetRoom(rec: TradeRecord): Promise<number | null> {
    const symbol = rec.plan.symbol;
    const now = this.now();
    const read = this.roomRead.get(symbol);
    if (read && now - read.at < ROOM_READ_MS) return read.room;
    try {
      const [positions, book] = await Promise.all([this.exchange.getPositions(), this.exchange.getOpenOrders(symbol)]);
      const pos = positions.find((p) => p.symbol === symbol)?.size ?? 0;
      const closing = pos < 0 ? 'buy' : 'sell';
      const resting = book
        .filter((o) => o.symbol === symbol && o.reduceOnly && o.side === closing && o.type === 'limit' && o.stopPrice === null
          && (o.status === 'open' || o.status === 'partial'))
        .reduce((t, o) => t + (o.size - o.filledSize), 0);
      const room = Math.abs(pos) - resting;
      this.roomRead.set(symbol, { at: now, room });
      return room;
    } catch {
      return null;
    }
  }

  /** A target about to go back on: its size off the contract's room as read, for the next trade looked at. */
  private takeRoom(rec: TradeRecord): void {
    const read = this.roomRead.get(rec.plan.symbol);
    if (read) read.room -= Math.abs(rec.state.position);
  }

  /** Keep count of a trade whose exits could not be confirmed off the book, and say so once it has gone on a minute. */
  private noteLeftover(rec: TradeRecord, unconfirmed: readonly string[]): void {
    const id = rec.state.tradeId;
    if (unconfirmed.length === 0) { this.leftovers.delete(id); return; }
    const seen = this.leftovers.get(id) ?? { since: this.now(), said: false };
    this.leftovers.set(id, seen);
    if (seen.said || this.now() - seen.since < LEFTOVER_ALARM_MS) return;
    seen.said = true;
    this.d.onAlarm?.(rec.state, `Could not confirm the ${unconfirmed.join(' and ')} cancelled at Delta for `
      + `${Math.round((this.now() - seen.since) / 1000)} s. It may still be resting reduce-only on ${rec.plan.symbol}: `
      + 'check the open orders and cancel it by hand.', rec.plan);
  }

  /**
   * Try again to take off the book the exits of finished trades that could not
   * be confirmed cancelled.
   *
   * A trade that is flat is never polled again, so its own poll cannot retry;
   * the service calls this on every step. Open trades are left to their own
   * poll, which retries the same way. In memory: a restart forgets the list.
   *
   * Returns the trades still waiting on a confirmation.
   */
  async sweepLeftovers(): Promise<string[]> {
    for (const id of [...this.leftovers.keys()]) {
      await this.withTrade(id, async () => {
        const rec = await this.d.store.get(id);
        if (!rec) { this.leftovers.delete(id); return; }
        if (!isDone(rec.state)) return;
        await this.cancelSiblings(rec, true);
      });
    }
    return [...this.leftovers.keys()];
  }

  /**
   * Take off the book the exits no trade wants any more (14 Oct 2026): a stop or target the desk placed whose trade
   * has finished, or that its trade has since replaced. Reduce-only, so it cannot open anything -- but it is not
   * harmless: it holds the contract's reduce-only room, so Delta cancels the targets that are wanted
   * (`no_position_left_for_reduce_only`), it fires when its level is crossed on another trade's position, and Delta
   * mails about each one. A stop of the 84,200 CE left that way at 06:03 triggered at 09:03 on a contract the desk
   * had closed three hours before.
   *
   * The whole account's book once a minute -- every page of it (`getOpenOrders`) -- and only the desk's own orders:
   * an order whose client id names no trade of this account's journal (one placed by hand in Delta's app) is never
   * touched. Each cancel is made under its trade's lock, against the trade as it stands then, and verified.
   *
   * Returns the client ids taken off; the service writes them to the error log as a warning.
   */
  async sweepOrphans(): Promise<string[]> {
    const now = this.now();
    if (now - this.orphansSweptAt < ORPHAN_SWEEP_MS) return [];
    this.orphansSweptAt = now;
    // When the book was asked for: what it shows is as of then, however long the sweep below takes to work through it.
    const readAt = this.now();
    const book = await this.exchange.getOpenOrders().catch(() => null);
    // Not read whole is not read: nothing is judged left behind off part of the book.
    if (book === null) return [];
    const swept: string[] = [];
    for (const o of book) {
      if (!o.reduceOnly || !o.clientOrderId || (o.status !== 'open' && o.status !== 'partial')) continue;
      if (now - o.createdAt < ORPHAN_MIN_AGE_MS) continue;
      const tradeId = tradeIdOfClientId(o.symbol, o.clientOrderId);
      if (!tradeId) continue;
      await this.withTrade(tradeId, async () => {
        const rec = await this.d.store.get(tradeId);
        if (!rec) return;
        const role = roleOfClientId(o.clientOrderId, clientStem(tradeId));
        if (role !== 'take_profit' && role !== 'stop_loss') return;
        // Still the trade's own exit: wanted.
        const { protection } = rec.state;
        if (!isDone(rec.state) && (o.clientOrderId === protection.takeProfit || o.clientOrderId === protection.stopLoss)) return;
        /*
         * The trade has moved on since the book was read: the read is older than what the trade knows (15 Nov 2026).
         * At 14:01-14:03 one sweep of 153 orders took a minute and more to work through a book read at its start, and
         * "took off" targets that had filled and stops their trades had cancelled seconds before -- 207 of the day's
         * 370, every one counted, journaled and sent to Telegram as left behind. Left for the next sweep, on a fresh
         * read: an exit really left behind is still resting then, and goes.
         */
        if ((rec.events.at(-1)?.at ?? 0) > readAt) return;
        if (!(await this.cancelAndVerify(o))) return;
        swept.push(o.clientOrderId!);
        // A note, not `sibling_cancelled`: that clears the trade's own exit from its state, and this was another order.
        const leg = role === 'take_profit' ? 'target' : 'stop';
        await this.commit(rec, {
          t: 'exit_step', kind: 'swept', at: this.now(),
          title: `A leftover ${leg} was taken off Delta`,
          detail: `${o.clientOrderId} at ${o.stopPrice ?? o.limitPrice ?? '?'} was still resting and ${isDone(rec.state) ? 'the trade had closed' : 'the trade had replaced it'}.`,
        });
      });
    }
    return swept;
  }

  /**
   * Take a working entry off the book and end the trade.
   *
   * Only ever the entry, and only while nothing has filled: once there are
   * contracts, the way out is `closeNow`, which buys them back.
   */
  private async cancelEntryInner(tradeId: string): Promise<TradeState | null> {
    let rec = await this.d.store.get(tradeId);
    if (!rec) return null;
    if (rec.state.position !== 0) return rec.state;

    const order = await this.exchange.getOrderByClientId(clientId(tradeId, 'entry'), rec.plan.symbol).catch(() => null);
    if (order && (order.status === 'open' || order.status === 'partial')) {
      await this.exchange.cancelOrder(order).catch((e) => this.note('cancel entry', order, e));
      const after = await this.exchange.getOrderByClientId(clientId(tradeId, 'entry'), rec.plan.symbol).catch(() => null);
      if (after) rec = await this.absorb(rec, after, 'entry');
    }
    this.entryDeadline.delete(tradeId);
    rec = await this.commit(rec, {
      t: 'entry_cancelled',
      remaining: order ? order.size - order.filledSize : rec.state.requestedSize,
      at: this.now(),
    });
    return rec.state;
  }

  /**
   * Move the stop or the target on a position that is already on.
   *
   * The exits were only ever chosen at entry, which is the one moment you know
   * least about how the trade is going. This takes whatever is resting off the
   * book and puts the new pair on -- in that order, so there is never a moment
   * with two targets live, and never a fill against a level you have just
   * moved away from.
   *
   * `null` turns one off. That is a decision like any other, and the trade
   * stops asking for a stop it no longer wants rather than raising an alarm
   * about it.
   */
  private async updateProtectionInner(
    tradeId: string,
    next: { takeProfitPrice?: number | null; stopPrice?: number | null },
    follow?: ExitAsk,
    exitStage?: string,
  ): Promise<TradeState | null> {
    let rec = await this.d.store.get(tradeId);
    if (!rec) return null;
    if (rec.state.position === 0) return rec.state;
    const was = anchorExits(rec).plan;

    // A leg that is set here stops following its old ask; it follows the new
    // one if `follow` carries one, and is pinned to its price if not.
    const ask: ExitAsk = { ...rec.plan.exitAsk };
    // The hold inside the close-out belongs to a stop that follows the fill: kept with one, gone with a stop pinned to a price.
    const held = ask.stopMaxPoints;
    if (next.takeProfitPrice !== undefined) { delete ask.takeProfitPct; delete ask.takeProfitPoints; delete ask.takeProfitAt; }
    if (next.stopPrice !== undefined) { delete ask.stopLossPct; delete ask.stopLossPoints; delete ask.stopAt; delete ask.stopMaxPoints; }
    Object.assign(ask, follow ?? {});
    if (held !== undefined && ((ask.stopLossPct ?? 0) > 0 || (ask.stopLossPoints ?? 0) > 0)) ask.stopMaxPoints = held;
    rec.plan = {
      ...rec.plan,
      takeProfitPrice: next.takeProfitPrice !== undefined ? next.takeProfitPrice : rec.plan.takeProfitPrice,
      stopPrice: next.stopPrice !== undefined ? next.stopPrice : rec.plan.stopPrice,
      exitAsk: Object.keys(ask).length ? ask : undefined,
      ...(exitStage !== undefined ? { exitStage } : {}),
    };
    rec.state = { ...rec.state, wantsProtection: rec.plan.stopPrice !== null };

    /*
     * A move that moves nothing (25 Oct 2026): the 2 PM step took C-BTC-81600-251026's target "from 90% to 90%" --
     * the same 1.3 -- and the book was read and reconciled for it on every trade at once, as one of them filled.
     * Where both levels come out where they were and both legs are on the book, only the plan is written (its ask and
     * its stage); Delta is not asked anything. A trade still owed an exit goes the whole way, as before.
     */
    const now = anchorExits(rec).plan;
    const onBook = rec.state.phase === 'protected'
      && (now.takeProfitPrice === null || rec.state.protection.takeProfit !== null)
      && (now.stopPrice === null || rec.state.protection.stopLoss !== null);
    if (onBook && now.takeProfitPrice === was.takeProfitPrice && now.stopPrice === was.stopPrice) {
      await this.d.store.save(rec);
      return rec.state;
    }

    // An explicit change is not a retry, so the backoff does not apply to it.
    this.protectAfter.delete(tradeId);
    // A strategy's time step on a trade whose two exits rest on the shared book as recorded: edited from there
    // (`quickStep`). Anything else -- and a move by hand from the Edit exits sheet -- goes the whole way below.
    const quick = exitStage !== undefined ? await this.quickStep(rec) : null;
    if (quick) {
      await this.d.store.save(quick);
      return quick.state;
    }
    // protect() reconciles the book against the plan, so changing the plan and
    // asking it to run is the whole operation: it cancels what no longer
    // belongs, verifies that the cancel took, and places what is missing.
    rec = await this.protect(rec);
    await this.d.store.save(rec);
    return rec.state;
  }

  /**
   * A time step's move, off the shared book (22 Nov 2026). At 12:03 IST that day Income's 12:00 step moved 372 targets
   * at once, and each went through `protect()`: three fresh reads -- the account's positions, the contract's open
   * orders, the order by id where the read missed it -- and then the one edit that moved it, ~14 of Delta's units a
   * trade against the edit's 5. On a login already at ~68% of its quota from watching ~370 trades, Delta answered 429
   * for sixteen seconds, and one target's cancel was refused (P-BTC-58000, back on 34 s later).
   *
   * What `protect()` would do here is known before it reads anything, whenever the shared book (`BOOK_SHARE_MS`, read
   * every 2-5 s for the polls) already holds both of the trade's recorded exits, untouched by this desk since that
   * read, unfilled, at the trade's size, with nothing else of the trade's or of no open trade's resting on the contract:
   * the leg whose level is right is kept, and the leg whose level moved is edited in place -- the same edit, the same
   * price, the same fields. So that is all this does. Anything else, or any edit refused or unanswered, returns null and
   * the whole way runs as before, reading afresh: a fill in the meantime (the edit answers "already filled"), a position
   * gone, a cancel-only venue, a target held for churn, a trade still owed protection, a partial fill, a stray.
   *
   * Null: not done here. Never a half-truth: a leg edited before the other was refused is found right by the whole way.
   * `DELTA_QUICK_STEP=off` turns it off.
   */
  private async quickStep(recIn: TradeRecord): Promise<TradeRecord | null> {
    if (process.env.DELTA_QUICK_STEP === 'off' || !this.exchange.getRestingSnapshot) return null;
    const rec = anchorExits(recIn);
    const id = rec.state.tradeId;
    const { plan, state } = rec;
    // A short with both exits wanted and both on the book as recorded, and nothing owed or held.
    if (state.position >= 0 || plan.action === 'buy' || state.phase !== 'protected') return null;
    if (plan.exitProblem || plan.takeProfitPrice === null || plan.stopPrice === null) return null;
    const tpId = state.protection.takeProfit, slId = state.protection.stopLoss;
    if (!tpId || !slId) return null;
    const size = protectionSize(state);
    if (size === 0 || state.protection.size !== size) return null;
    if (this.protectionOwed.has(id) || this.exchange.restriction?.() || targetHoldOf(rec).until > this.now()) return null;

    const snap = await this.exchange.getRestingSnapshot().catch(() => null);
    if (!snap) return null;
    const tp = snap.rows.get(tpId), sl = snap.rows.get(slId);
    const asRecorded = (o: ExchangeOrder | undefined, isLeg: (o: ExchangeOrder) => boolean): o is ExchangeOrder =>
      !!o && !snap.written.has(o.orderId) && o.symbol === plan.symbol && o.reduceOnly && o.status === 'open'
      && o.filledSize === 0 && o.size === size && isLeg(o);
    if (!asRecorded(tp, (o) => o.type === 'limit')) return null;
    if (!asRecorded(sl, (o) => o.type === 'stop_market' || o.type === 'stop_limit')) return null;
    // Nothing else `protect()` would take off: another order of this trade's, or one no open trade on the contract owns.
    const siblings = await this.siblingsOn(rec);
    for (const o of snap.rows.values()) {
      if (o.symbol !== plan.symbol || !o.reduceOnly || (o.status !== 'open' && o.status !== 'partial')) continue;
      if (o.clientOrderId === tpId || o.clientOrderId === slId) continue;
      if (!TradeEngine.ownedByAnother(o, siblings)) return null;
    }

    // The levels exactly as `protect()` works them: the stop at its backstop through the tick, the target up to it.
    const product = await this.exchange.getProduct(plan.symbol).catch(() => null);
    if (!product) return null;
    const tick = product.tickSize ?? 0.1;
    const slAt = restingStopOf(rec, this.stopAtMode);
    if (slAt === null) return null;
    const slWant = stopPriceFor('buy', slAt, tick);
    const tpWant = targetTickFor(plan.takeProfitPrice, tick, state.entryAvgPrice);
    if (tpWant === null) return null;

    try {
      // The stop first, then the target, as `protect()` settles them.
      if (sl.stopPrice !== slWant) {
        await this.exchange.editOrder(sl, {
          stopPrice: slWant,
          size,
          ...(sl.type === 'stop_limit' ? { limitPrice: stopFillLimit('buy', slWant, tick) } : {}),
        });
      }
      if (tp.limitPrice !== tpWant) await this.exchange.editOrder(tp, { limitPrice: tpWant, size });
    } catch {
      return null;
    }
    // The stop's level is part of its record (`protect()`): a backstop moved is written down as moved.
    if ((state.protection.stopAt ?? undefined) !== slAt) {
      return this.commit(rec, { t: 'protection_placed', takeProfit: tpId, stopLoss: slId, size, stopAt: slAt, at: this.now() });
    }
    return rec;
  }

  /**
   * The desk's own eye on the stop.
   *
   * Judged on the **offer**, held for `STOP_CONFIRM_MS`, and closed at the
   * market. Every position this desk holds is short, so it is bought back at
   * the offer: the stop is reached when the offer has been at or above it for
   * fifteen seconds running. Until 29 September it was judged on the mark, and
   * the mark on a thin near-expiry option prints prices nothing trades at --
   * two winning shorts were stopped out on it (see `backstopFor`). An offer
   * back under the stop starts the count again; a missing or stale quote
   * neither fires nor resets it. The backstop at the exchange stays on the book
   * as well, since it is the only protection that survives this process dying.
   *
   * The target is deliberately not judged here any more. It used to be -- on
   * the mark, closing at the market -- and on 10 September that cancelled a
   * resting buy at 1.00 and bought 425 back at the 2.00 offer, on two legs:
   * the mark had reached 1.00 while nobody was selling there. Earlier the same
   * day it gave a 32 short's whole profit away the same way.
   *
   * A target is the price you are willing to pay, so it is a resting
   * reduce-only limit and nothing else. It fills when the offer comes down to
   * it, at that price or better, and it never crosses the spread. If the offer
   * never comes down, the position stays on until it expires or you close it
   * -- that is what a target is.
   */
  /**
   * The stop order rests at Delta at this trade's stop, as recorded (`protection_placed` with `stopAt` at the stop). One
   * not there -- never placed, refused, a level from before -- is no stop at Delta: the desk judges it as before until
   * `protect()` has put it right.
   */
  private stopRestsAtExchange(rec: TradeRecord): boolean {
    const { tradeId, protection } = rec.state;
    return rec.plan.stopPrice !== null && ownsClientId(tradeId, protection.stopLoss ?? null)
      && protection.stopAt !== undefined && protection.stopAt === rec.plan.stopPrice;
  }

  /**
   * The desk's part with the stop at Delta (29 Nov 2026, `EXCHANGE_STOP_WAIT_MS`): nothing while Delta's own stop is
   * there to do it, on the offer or the mark. The position is bought back by the desk only when Delta's stop has not
   * done it -- the mark through the stop for the wait with the position still held, or the mark at the guard (twice the
   * stop, never past the backstop inside the close-out). The close is the desk's usual one: Delta's legs off first so
   * nothing buys twice, what they filled meanwhile taken as the exit, then a buy capped through the offer.
   */
  private async exchangeStopFallback(rec: TradeRecord, quote: Quote, ask: number, stop: number, via?: 'watch' | 'loop', quoteFrom: 'board' | 'rest' = 'rest', take?: (why: string, ask: number) => void): Promise<TradeRecord> {
    const id = rec.state.tradeId;
    this.stopSince.delete(id); this.bothSince.delete(id);
    const mark = quote.mark;
    if (mark === null || !Number.isFinite(mark) || mark < stop - 1e-9) { this.markSince.delete(id); return rec; }
    const since = this.markSince.get(id) ?? this.now();
    this.markSince.set(id, since);
    const backstop = backstopOf(rec);
    const guard = Math.min(stop * EXCHANGE_STOP_GUARD_X, backstop ?? Number.POSITIVE_INFINITY);
    const waited = this.now() - since;
    const m = Math.round(mark * 100) / 100;
    const why = mark >= guard - 1e-9
      ? `stop fallback: the mark at ${m} is at ${Math.round(guard * 100) / 100} (${backstop !== null && guard === backstop ? 'the backstop, inside the close-out' : `${EXCHANGE_STOP_GUARD_X}x the stop ${stop}`}) and Delta's stop has not bought it back`
      : waited >= EXCHANGE_STOP_WAIT_MS
        ? `stop fallback: the mark has been through the stop ${stop} for ${Math.round(waited / 1000)} s and Delta's stop has not bought it back`
        : null;
    if (why === null) return rec;
    this.markSince.delete(id);
    if (take) { take(why, ask); return rec; }
    await this.closeNowInner(id, why, undefined, ask, via, Math.max(0, this.now() - quote.ts), quoteFrom);
    return await this.d.store.get(id) ?? rec;
  }

  private async stopIfReached(rec: TradeRecord, read?: Quote | null, via?: 'watch' | 'loop', quoteFrom: 'board' | 'rest' = 'rest', take?: (why: string, ask: number) => void): Promise<TradeRecord> {
    const stop = rec.plan.stopPrice;
    if (stop === null) return rec;

    /*
     * On the close, where the strategy asked for it.
     *
     * A wick through a level is not a break, and an option's mark can print a
     * price nothing traded at -- so a stop watched on the touch exits on noise
     * a close would have ridden out. The bar has to be a *closed* one: judging
     * the bar being formed is watching the touch with extra steps.
     */
    if (rec.plan.monitorOn === 'close') {
      const bar = await this.lastClosedBar(rec.plan.symbol);
      if (bar === null || bar.close < stop) return rec;
      await this.closeNowInner(rec.state.tradeId, `stop: a bar closed at ${bar.close} through ${stop}`);
      return await this.d.store.get(rec.state.tradeId) ?? rec;
    }

    const id = rec.state.tradeId;
    // The quote the fast watch read for this contract a moment ago, or one read now.
    const quote = read !== undefined ? read : await this.exchange.getQuote(rec.plan.symbol).catch(() => null);
    const ask = quote?.ask ?? null;
    // A missing, stale, or nonsensical offer is not a reason to do anything -- nor to forget the count.
    if (quote === null || this.now() - quote.ts > MARK_STALE_MS) return rec;
    if (ask === null || !Number.isFinite(ask) || ask <= 0) return rec;
    // The stop resting at Delta at its own level (`EXCHANGE_STOP_WAIT_MS`): Delta triggers it; the desk is the fallback.
    if (this.stopAtMode === 'exchange' && this.stopRestsAtExchange(rec)) return this.exchangeStopFallback(rec, quote, ask, stop, via, quoteFrom, take);
    if (ask < stop) { this.stopSince.delete(id); this.bothSince.delete(id); return rec; }
    const since = this.stopSince.get(id) ?? this.now();
    this.stopSince.set(id, since);
    // The mark through the stop too: counted on its own, from when both first agreed.
    const mark = quote.mark;
    const both = mark !== null && Number.isFinite(mark) && mark >= stop;
    if (!both) this.bothSince.delete(id);
    const bothSince = both ? this.bothSince.get(id) ?? this.now() : null;
    if (bothSince !== null) this.bothSince.set(id, bothSince);
    const backstop = backstopOf(rec);
    const run = backstop !== null && backstop > stop && ask >= stop + (backstop - stop) * STOP_RUN_SHARE;
    const held = this.now() - since;
    const why = run
      ? `stop reached: the offer at ${ask} is ${Math.round(STOP_RUN_SHARE * 100)}% of the way from the stop ${stop} to the backstop ${backstop} -- a run, closed at once`
      : bothSince !== null && this.now() - bothSince >= STOP_CONFIRM_FAST_MS
        ? `stop reached: the offer at ${ask} and the mark at ${Math.round(mark! * 100) / 100} both through the stop ${stop}${this.now() - bothSince >= 1_000 ? ` for ${Math.round((this.now() - bothSince) / 1000)} s` : ''}`
        : held >= STOP_CONFIRM_MS ? `stop reached: the offer held at ${ask} (stop ${stop}) for ${Math.round(held / 1000)} s` : null;
    if (why === null) return rec;
    this.stopSince.delete(id);
    this.bothSince.delete(id);

    if (take) { take(why, ask); return rec; }

    // An exit that happens beats a better price that might not -- but not at any price: the close is a buy limit
    // through the offer it was judged on (`closeLimitFor`), and what it cannot fill is sent again at the market.
    await this.closeNowInner(id, why, undefined, ask, via, Math.max(0, this.now() - quote.ts), quoteFrom);
    return await this.d.store.get(id) ?? rec;
  }

  /**
   * A bought position on a trade of this desk's (21 Oct 2026): it only sells options, so a long is not its own -- an old
   * record, or one bought by hand. Nothing is placed behind it or sold for it; it is said once, where the alarms go, to
   * be closed by hand (`closeNow` sells it).
   */
  private async notOurs(rec: TradeRecord): Promise<TradeRecord> {
    const reason = 'A bought position: this desk only sells options and does not manage it. Close it by hand.';
    if (rec.events.some((e) => e.t === 'protection_failed' && e.reason === reason)) return rec;
    return this.commit(rec, { t: 'protection_failed', reason, at: this.now() });
  }
  /**
   * The underlying's own exit (`plan.underlying`): the perp's last trade at the
   * signal's stop or target, and the option is bought back at the market.
   *
   * On the touch, not held: the perpetual is the most liquid price there is, the
   * signal's stop already sits a quarter-ATR past its structure, and the paper
   * log that measured these signals exits on the first trade through. A missing
   * or stale price (over MARK_STALE_MS) does nothing -- the premium backstop at
   * Delta is still there underneath.
   */
  /** The perp's last trade, when fresh (as `underlyingExit` reads it); null when stale or absent. */
  private perpNow(): number | null {
    const px = this.d.underlying?.() ?? null;
    return px !== null && px.price > 0 && this.now() - px.at <= MARK_STALE_MS ? px.price : null;
  }

  /**
   * Which of a signal trade's perp levels the perp has traded at since its entry was sent, in words; null when
   * neither, or the price is stale (nothing is acted on without a fresh last trade). The same reading as the exit's
   * (`underlyingTouched`), for an entry that has not filled yet.
   */
  private underlyingPassed(rec: TradeRecord): string | null {
    const u = rec.plan.underlying;
    if (!u || (u.stop === null && u.target === null)) return null;
    const now = this.now();
    const px = this.d.underlying?.() ?? null;
    const fresh = px !== null && px.price > 0 && now - px.at <= MARK_STALE_MS ? px : null;
    if (!fresh) return null;
    const sent = rec.events.find((e) => e.t === 'entry_submitted')?.at ?? now;
    const range = this.d.underlyingRange?.(Math.max(now - UNDERLYING_LOOKBACK_MS, sent)) ?? null;
    const touched = underlyingTouched(u, fresh, range);
    if (!touched) return null;
    const p2 = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return touched.hit === 'stop'
      ? `${u.source} at ${p2(touched.price)} reached the signal's stop ${p2(u.stop!)} before the entry filled`
      : `${u.source} at ${p2(touched.price)} reached the signal's target ${p2(u.target!)} before the entry filled`;
  }

  private async underlyingExit(rec: TradeRecord, seen?: { price: number; at: number }): Promise<TradeRecord> {
    const u = rec.plan.underlying;
    if (!u || (u.stop === null && u.target === null)) return rec;
    const now = this.now();
    const px = this.d.underlying?.() ?? null;
    const fresh = px !== null && px.price > 0 && now - px.at <= MARK_STALE_MS ? px : null;
    /*
     * Every trade of the perp since the last look, not only the last one: a print through the level that came back
     * before this look still reached it (`underlyingTouched`). Never a print from before the option filled -- that
     * one is the market the trade was entered into, not a move against it.
     */
    const filledAt = rec.state.fills.filter((f) => f.role === 'entry').reduce((m, f) => Math.min(m, f.ts), Infinity);
    const since = Math.max(now - UNDERLYING_LOOKBACK_MS, Number.isFinite(filledAt) ? filledAt : now);
    let range = fresh ? (this.d.underlyingRange?.(since) ?? null) : null;
    // A print the fast watch saw through the level, handed over with the trade: inside the window, it counts too.
    if (seen && seen.price > 0 && seen.at >= since && seen.at <= now && fresh) {
      const r = range ?? { high: seen.price, highAt: seen.at, low: seen.price, lowAt: seen.at };
      range = {
        high: Math.max(r.high, seen.price), highAt: seen.price > r.high ? seen.at : r.highAt,
        low: Math.min(r.low, seen.price), lowAt: seen.price < r.low ? seen.at : r.lowAt,
      };
    }
    // A feed that has stopped is no evidence about now: nothing is acted on without a fresh last trade.
    if (!fresh) return rec;
    const touched = underlyingTouched(u, fresh, range);
    if (touched === null) return rec;
    const hit = touched.hit;
    // Two decimals, grouped: the reason is read in the alert and on the screens, not parsed for maths.
    const p2 = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const when = touched.at < fresh.at - 1_000
      ? ` (traded ${new Date(touched.at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour12: false })} IST; ${p2(fresh.price)} now)`
      : '';
    const why = hit === 'stop'
      ? `${u.source} at ${p2(touched.price)} reached the signal's stop ${p2(u.stop!)}${when}`
      : `${u.source} at ${p2(touched.price)} reached the signal's target ${p2(u.target!)}${when}`;
    await this.closeNowInner(rec.state.tradeId, why);
    return await this.d.store.get(rec.state.tradeId) ?? rec;
  }

  /**
   * The last *finished* minute of this option's own chart.
   *
   * Null when the feed has nothing, which is read as "no reason to act": a
   * stop that fires because a candle request failed is a stop that fires at
   * random. The desk falls back to nothing, not to the mark -- the operator
   * asked for the close, and the resting stop at the exchange is still there
   * on the mark underneath.
   */
  private async lastClosedBar(symbol: string): Promise<Candle | null> {
    const now = Math.floor(this.now() / 1000);
    const bars = await this.d.candles?.(symbol, now - 15 * 60, now, '1m').catch(() => []) ?? [];
    /*
     * Finished by its time, not by its place in the list: a bar is finished once
     * its minute is over, and the one that started this minute is still forming.
     * Until 1 Oct 2026 this took the second-to-last bar, on the assumption that
     * the last is always the forming one -- but a thin option with no trade yet
     * this minute may have no forming bar, and then the bar that had just
     * finished was skipped and the one before it judged instead.
     */
    const minute = now - (now % 60);
    let closed: Candle | null = null;
    for (const b of bars) if (b.time < minute && (closed === null || b.time > closed.time)) closed = b;
    return closed;
  }

  // ------------------------------------------------------------ exits
  /**
   * Close at the market, reduce-only. All of it, or `want` contracts of it.
   *
   * Both legs of protection come off first either way. For a close of part of
   * the position that looks wasteful -- the stop could have been left and
   * resized -- but a resting stop for 1,500 plus a reduce-only buy for 500 is
   * two orders racing to close one position, and the exchange will happily
   * fill both. Off, close, and the next poll puts a target and a stop back
   * over what is left; that path is the one the desk already trusts after
   * every add.
   */
  private async closeNowInner(tradeId: string, reason = 'manual exit', want?: number, offer?: number, via?: 'watch' | 'loop', quoteAgeMs?: number, quoteFrom?: 'board' | 'rest'): Promise<TradeState | null> {
    let rec = await this.d.store.get(tradeId);
    if (!rec) return null;
    if (this.d.closeGuard) {
      /*
       * A contract past its expiry (17 Dec 2026, account 1's two P-43400-161226 records: one long 1 from the 14:48 double
       * buy-back, one short 1 sold at 16:15, netted flat at Delta and settled at 17:30 -- then 2,760 closes each, every 20
       * s for 15 hours, every one refused `invalid_contract`; a reconcile could not end it, the two adding up to Delta's
       * nothing). Delta settles every position at expiry: nothing is sent, the record is written flat as settled.
       */
      const expiry = contractExpiryOf(rec.plan);
      if (expiry !== null && this.now() >= expiry + EXPIRED_AFTER_MS && rec.state.position !== 0) {
        rec = await this.commit(rec, {
          t: 'reconciled', position: 0, at: this.now(),
          note: `the contract expired ${new Date(expiry + 19_800_000).toISOString().slice(0, 16).replace('T', ' ')} IST and was settled by Delta; nothing sent (${reason})`,
        });
        return rec.state;
      }
      // Delta said there was nothing to reduce: not asked again until the hold is over (the trade was read again then).
      const hold = this.closeHold.get(tradeId);
      if (hold !== undefined && this.now() < hold) return rec.state;
      this.closeHold.delete(tradeId);
      // Never a second close beside one that may be working: the last one looked up first; unanswered, nothing more sent.
      const prior = rec.state.closing?.clientOrderId ?? null;
      if (prior) {
        let order: ExchangeOrder | null;
        try {
          order = await this.exchange.getOrderByClientId(prior, rec.plan.symbol);
        } catch {
          return rec.state;
        }
        if (order) {
          rec = await this.absorb(rec, order, 'exit');
          // Working: it is followed up (`followUpClose`), not doubled. Filled or gone: what is left may be closed.
          if (rec.state.position === 0 || order.status === 'open' || order.status === 'partial') return rec.state;
        }
      }
    }
    // Size from the exchange, not from memory: someone may have closed part of
    // it by hand while we were not looking.
    // An add still working would sell again after the close and re-open the
    // position. It comes off first, and what it filled is counted before the
    // size of the close is read.
    if (rec.state.adding) rec = await this.endAdd(rec, 'closing the position');
    /*
     * The two legs looked up while the position is read (21 Oct 2026, `npm run bench:sl`: a stop's six calls in a row
     * before its buy-back, this one of them). Both are reads and neither waits on the other. What they found is used
     * only if the position read changed nothing; when it did -- a fill found, the legs replaced -- they are looked up
     * again after it, as before.
     */
    const looked = this.lookLegs(rec);
    const seen = rec.events.length;
    rec = await this.syncPosition(rec);
    const held = protectionSize(rec.state);
    if (held === 0) return rec.state;

    // A size is checked against what is held *now*, not against what was held
    // when the sheet was opened. More than that closes everything rather than
    // being refused: asking to close 1,500 of a position that is now 1,400
    // means "all of it" by any reading.
    // A size that is not a number is not "all of it": it is refused below, never sent (a NaN order once reached the paper book).
    const size = want === undefined ? held : Number.isFinite(want) ? Math.min(Math.trunc(want), held) : 0;
    if (size < 1) {
      return (await this.commit(rec, {
        t: 'protection_failed',
        reason: `${reason} refused: ${closeEligibility(rec.state, Math.trunc(want ?? 0), held) ?? 'nothing to close'}`,
        at: this.now(),
      })).state;
    }
    const all = size >= held;

    rec = await this.cancelSiblings(rec, true, rec.events.length === seen ? looked : undefined);
    // What the legs filled while they were taken off is the exit, in whole or in part (30 Oct 2026, `cancelSiblings`):
    // the close is of what is held now -- nothing, once a backstop has bought it all back.
    const left = protectionSize(rec.state);
    if (left === 0) return rec.state;
    const sending = Math.min(size, left);
    const n = rec.events.filter((e) => e.t === 'exit_submitted').length + 1;
    const cid = clientId(tradeId, 'exit', n);
    const product = await this.exchange.getProduct(rec.plan.symbol).catch(() => null);
    rec = await this.commit(rec, {
      t: 'exit_submitted',
      role: 'manual',
      clientOrderId: cid,
      closing: { clientOrderId: cid, size: sending, heldBefore: left, all: all || sending >= left, submittedAt: this.now() },
      reason,
      ...(via ? { via } : {}),
      ...(quoteAgeMs !== undefined ? { quoteAgeMs: Math.round(quoteAgeMs) } : {}),
      ...(quoteFrom && quoteAgeMs !== undefined ? { quoteFrom } : {}),
      at: this.now(),
    });
    try {
      const side = rec.state.position > 0 ? 'sell' as const : 'buy' as const;
      // A short's stop, closed on the offer it was judged by: a buy limit through that offer, not a market order that
      // sweeps a thin book (13 Oct 2026: closes at 252 and 260 against an offer of 211). What it cannot fill at once is
      // cancelled and sent again at the market by `followUpClose`, so the close still happens.
      const limit = side === 'buy' && offer !== undefined && offer > 0 ? closeLimitFor(offer, product?.tickSize ?? 0.1) : null;
      const ack = await this.exchange.placeOrder({
        clientOrderId: cid, symbol: rec.plan.symbol, productId: product?.productId ?? 0,
        // A short is bought back; a bought position is sold. Reduce-only either way: a close never opens.
        side, size: sending, reduceOnly: true, role: 'exit',
        ...(limit !== null ? { type: 'limit' as const, limitPrice: limit } : { type: 'market' as const }),
      });
      rec = await this.absorb(rec, ack, 'exit');
    } catch (e) {
      // Delta's rate limit is a refusal too (25 Nov 2026): it answered, and nothing was placed.
      const refused = e instanceof OrderRejected || isRateLimited(e);
      rec = await this.commit(rec, { t: 'protection_failed', reason: `${reason} failed: ${(e as Error).message}`, at: this.now(), ...(refused ? { close: true } : {}) });
      // Nothing to reduce at Delta (the close guard): the trade read again from Delta, and its closes held a while -- not
      // one refused close a second (16 Dec 2026: 456 of them in 48 minutes).
      if (this.d.closeGuard && /no_position_for_reduce_only|no_position_left_for_reduce_only|invalid_contract/.test((e as Error).message)) {
        this.closeHold.set(tradeId, this.now() + CLOSE_HOLD_MS);
        rec = await this.reconcileInner(tradeId) ?? rec;
        return rec.state;
      }
      // Refused is an answer -- nothing was placed -- and the exits were taken off for it: they go back on now, not a
      // poll later (30 Oct 2026: `immediate_liquidation`, six seconds short with no stop at Delta). No answer is not
      // one: the close may be working, and the poll reads it before anything is put beside it. Inside Delta's named wait
      // the stop goes back on at the poll after it (`protectAfter`), not into the same refusal.
      if (refused && rec.state.position !== 0) {
        if (isRateLimited(e)) this.protectAfter.set(rec.state.tradeId, this.now() + rateLimitedWaitMs(e));
        else rec = await this.protect(rec);
      }
    }
    return rec.state;
  }

  /**
   * The rest of a close that filled in part.
   *
   * A market buy on a thin book can take what is offered and no more. Until
   * 30 Sep 2026 what was left then sat in `exit_pending` -- where the desk
   * neither re-protects nor watches the stop -- short, with nothing behind it,
   * until somebody noticed. Now, once the close has had `CLOSE_FOLLOW_UP_MS`,
   * whatever of it is still resting is cancelled (verified), and the rest is
   * sent again at the market: all of what is held for a close of everything,
   * the rest of the size asked for otherwise. Whether Delta cancels the unfilled
   * part of a market order or leaves it resting is the venue's business
   * (decision 0002), so both are handled. After `MAX_CLOSE_TRIES` it stops
   * trying and says so, rather than buying into an empty book every second.
   */
  private async followUpClose(recIn: TradeRecord): Promise<TradeRecord> {
    let rec = recIn;
    const closing = rec.state.closing!;
    if (this.now() - closing.submittedAt < CLOSE_FOLLOW_UP_MS) return rec;
    let order: ExchangeOrder | null;
    try {
      order = await this.exchange.getOrderByClientId(closing.clientOrderId, rec.plan.symbol);
    } catch {
      return rec;                                        // unknown is not gone: ask again next poll
    }
    if (order) rec = await this.absorb(rec, order, 'exit');
    if (rec.state.position === 0 || rec.state.phase !== 'exit_pending') return rec;
    if (order && (order.status === 'open' || order.status === 'partial')) {
      if (!(await this.cancelAndVerify(order))) return rec;
      const after = await this.exchange.getOrderByClientId(closing.clientOrderId).catch(() => null);
      if (after) rec = await this.absorb(rec, after, 'exit');
      if (rec.state.position === 0 || rec.state.phase !== 'exit_pending') return rec;
    }
    // This close's tries: the closes sent since the last one gave up (25 Nov 2026, 15:31 IST: a swap close of the P-58200,
    // sent after an earlier close had given up and put its stop back, read that one's three tries as its own and gave up
    // at its first look -- no follow-up at the market at all).
    let lastGaveUp = -1;
    rec.events.forEach((e, i) => { if (e.t === 'protection_failed' && e.close === true) lastGaveUp = i; });
    const tries = rec.events.slice(lastGaveUp + 1).filter((e) => e.t === 'exit_submitted').length;
    const held = Math.abs(rec.state.position);
    if (tries >= MAX_CLOSE_TRIES) {
      /*
       * Given up -- and never left bare (25 Nov 2026: a cap-swap close of the P-57800 took its stop and target off at
       * 12:09, tried three times in four seconds and stopped; it held two contracts with nothing at Delta until closed
       * by hand two hours on, as two 58,800 PE did on 24 Nov). The close is over: its stop and target go back on, as for
       * any refused close, and the alarm says the close did not happen.
       */
      if (!this.gaveUpClosing.has(rec.state.tradeId)) {
        this.gaveUpClosing.add(rec.state.tradeId);
        this.d.onAlarm?.(rec.state, `Close left ${held} contracts ${rec.state.position > 0 ? 'long' : 'short'} after ${tries} tries at the market. `
          + 'Its stop and target are put back on -- close it by hand if it should go.', rec.plan);
      }
      rec = await this.commit(rec, { t: 'protection_failed', reason: `close gave up after ${tries} tries`, at: this.now(), close: true });
      if (rec.state.position !== 0) rec = await this.protect(rec);
      return rec;
    }
    const owed = closing.all ? undefined : closing.size - (closing.heldBefore - held);
    if (owed !== undefined && owed < 1) return rec;
    await this.closeNowInner(rec.state.tradeId, 'the rest of a close that filled in part', owed);
    return (await this.d.store.get(rec.state.tradeId)) ?? rec;
  }

  // ------------------------------------------------------------- adds
  /**
   * Sell more of the contract this trade already holds.
   *
   * Under the same trade, not as a second one: an add is more of the same
   * decision, so it keeps one position, one average price, one target and one
   * stop, and `protect()` resizes the last two to the new size. (Two *different*
   * strategies on one contract are two trades -- decision 0011.)
   *
   * Refused while the trade is not simply open: still entering, closing, flat,
   * or already adding. It passes the same gates as any entry -- quote, spread
   * when it crosses, depth, margin, short limit, daily loss, feed -- except
   * that holding this contract already is the point, and the desk's premium
   * floor gives way to the add's own minimum, which the strategy set.
   */
  private async addInner(tradeId: string, req: AddRequest): Promise<AddResult> {
    let rec = await this.d.store.get(tradeId);
    if (!rec) return { ok: false, reason: 'no such trade' };
    const s = rec.state;
    const why = addEligibility(s, req.size);
    if (why) return { ok: false, reason: why };

    // The entry must be finished: two sells working on one trade cannot be
    // told apart by their fills.
    const entry = await this.exchange.getOrderByClientId(clientId(tradeId, 'entry')).catch(() => undefined);
    if (entry === undefined) return { ok: false, reason: 'could not read the entry order back' };
    if (entry && (entry.status === 'open' || entry.status === 'partial')) {
      return { ok: false, reason: 'the entry is still working' };
    }

    const product = await this.exchange.getProduct(rec.plan.symbol).catch(() => null);
    const gate = await this.runPrecheck(
      { ...rec.plan, lots: req.size, entry: { type: 'limit', limitPrice: req.limitPrice, timeoutMs: 0, marketFallback: false, chase: null } },
      product,
      { addingToOwn: true, minPremiumUsd: Math.min(this.limits.minPremiumUsd, req.floorPrice) },
    );
    if (!gate.ok) {
      const why = gate.failures.map((x) => x.message).join(' ');
      await this.commit(rec, { t: 'add_done', filled: 0, reason: `refused: ${why}`, at: this.now() });
      return { ok: false, reason: why, precheck: gate };
    }

    const n = rec.events.filter((e) => e.t === 'add_submitted').length;
    const tick = product?.tickSize ?? 0.1;
    const add: AddWorking = {
      clientOrderId: clientId(tradeId, 'entry', 100 + n),
      size: req.size,
      limitPrice: priceFor('sell', Math.max(req.limitPrice, req.floorPrice), tick),
      submittedAt: this.now(),
      deadline: this.now() + req.timeoutMs,
      chase: req.chaseSeconds > 0
        ? { steps: CHASE_STEPS, everyMs: Math.round((req.chaseSeconds * 1_000) / CHASE_STEPS), maxCrossSpreadPct: req.maxCrossSpreadPct }
        : null,
      floorPrice: req.floorPrice,
      unknown: false,
      entrySizeBefore: s.entrySize,
      source: req.source,
    };

    try {
      const ack = await this.exchange.placeOrder({
        clientOrderId: add.clientOrderId, symbol: rec.plan.symbol, productId: product?.productId ?? rec.state.productId,
        side: 'sell', type: 'limit', size: add.size, limitPrice: add.limitPrice, role: 'entry',
      });
      // The id the venue gave it goes into the record with the add itself, so
      // a lookup by our id that comes back empty is not the last word.
      rec = await this.commit(rec, { t: 'add_submitted', add: { ...add, orderId: ack.orderId }, at: this.now() });
      rec = await this.absorbAdd(rec, ack);
      if (ack.status === 'filled' || ack.status === 'cancelled' || ack.status === 'rejected') {
        rec = await this.commit(rec, { t: 'add_done', filled: this.addFilled(rec, add), reason: ack.status, at: this.now() });
      }
    } catch (e) {
      if (e instanceof SubmitTimeout || e instanceof ExchangeUnavailable) {
        // Not known whether it landed. It is looked for on every poll and never
        // sent again; the window ends the wait.
        rec = await this.commit(rec, { t: 'add_submitted', add: { ...add, unknown: true }, at: this.now() });
        return { ok: true, state: rec.state };
      }
      if (e instanceof OrderRejected) {
        rec = await this.commit(rec, { t: 'add_done', filled: 0, reason: `rejected: ${e.reason}`, at: this.now() });
        return { ok: false, reason: e.reason };
      }
      throw e;
    }
    // Contracts that filled on the spot need their target and stop resized now,
    // not on the next poll.
    if (rec.state.position !== 0 && missingProtection(rec, this.now(), this.stopAtMode)) rec = await this.protect(rec);
    return { ok: true, state: rec.state };
  }

  /** One poll's worth of an add: count its fills, walk its price, end it when it is over. */
  private async stepAdd(recIn: TradeRecord): Promise<TradeRecord> {
    let rec = recIn;
    const add = rec.state.adding!;
    const order = await this.findAdd(add);
    // Could not ask: try again next poll rather than conclude anything.
    if (order === undefined) return rec;

    if (order === null) {
      // Not found. Given the window before anything is concluded: after a
      // submit with no answer it may not be visible yet, and after one *with*
      // an answer a filtered lookup can simply be wrong for a while.
      if (this.now() < add.deadline) return rec;
      if (add.unknown) {
        return await this.commit(rec, { t: 'add_done', filled: this.addFilled(rec, add), reason: 'the order never reached the exchange', at: this.now() });
      }
      /*
       * Acknowledged, and still not found by the end of its window. That is not
       * an order that never landed -- the venue numbered it -- it is an order
       * the desk has lost sight of, and the position is the only truth left:
       * read it back from the exchange, let protect() cover whatever is there,
       * and say so. Writing "never reached the exchange" here is what left 100
       * filled contracts untracked and uncovered on 14 Sep 2026.
       */
      rec = await this.syncPosition(rec);
      return await this.commit(rec, {
        t: 'add_done', filled: this.addFilled(rec, add),
        reason: 'acknowledged but never found again; the position was read back from the exchange',
        at: this.now(),
      });
    }

    rec = await this.absorbAdd(rec, order);
    if (order.status !== 'open' && order.status !== 'partial') {
      return await this.commit(rec, { t: 'add_done', filled: this.addFilled(rec, add), reason: order.status, at: this.now() });
    }
    if (this.now() >= add.deadline) return this.endAdd(rec, 'its window closed');

    if (add.chase && order.limitPrice !== null) {
      const quote = await this.exchange.getQuote(rec.plan.symbol).catch(() => null);
      const product = await this.exchange.getProduct(rec.plan.symbol).catch(() => null);
      if (quote?.bid != null) {
        const tick = product?.tickSize ?? 0.1;
        let want = priceFor('sell', chasePrice({
          startedAt: add.submittedAt, now: this.now(), from: add.limitPrice, bid: quote.bid,
          steps: add.chase.steps, everyMs: add.chase.everyMs,
        }), tick);
        const spread = chaseFloor(quote.bid, quote.ask, add.chase.maxCrossSpreadPct);
        if (spread !== null) want = Math.max(want, Number.isFinite(spread) ? priceFor('sell', spread, tick) : order.limitPrice);
        // The add's own minimum: never sold under it, whatever the bid does.
        want = Math.max(want, priceFor('sell', add.floorPrice, tick));
        if (want < order.limitPrice) {
          const moved = await this.exchange.editOrder(order, { limitPrice: want })
            .catch((e) => (e instanceof OrderGone ? e : (this.note('add chase', order, e), null)));
          if (moved instanceof OrderGone) {
            // The add filled between the read and the edit -- the 650 of 14 Sep
            // took five seconds. Read it again now: the fill goes on the record
            // this poll, the add is closed out, and protection is resized here
            // rather than twenty seconds from now.
            const gone = await this.findAdd(add);
            if (gone) {
              rec = await this.absorbAdd(rec, gone);
              if (gone.status !== 'open' && gone.status !== 'partial') {
                return await this.commit(rec, { t: 'add_done', filled: this.addFilled(rec, add), reason: gone.status, at: this.now() });
              }
            }
          } else if (moved) {
            rec = await this.absorbAdd(rec, moved);
          }
        }
      }
    }
    return rec;
  }

  /**
   * The add's order: by our id first, then by the exchange's.
   *
   * `undefined` when neither could be asked; `null` only when both answered
   * and neither had it. The second lookup is what makes "not found" mean
   * something: a client-id filter can miss, a numbered order cannot.
   */
  private async findAdd(add: AddWorking): Promise<ExchangeOrder | null | undefined> {
    const byOurs = await this.exchange.getOrderByClientId(add.clientOrderId).catch(() => undefined);
    if (byOurs) return byOurs;
    if (!add.orderId) return byOurs;
    const byTheirs = await this.exchange.getOrderById(add.orderId).catch(() => undefined);
    if (byTheirs) return byTheirs;
    // Both asked and both empty is null; either unasked is undefined.
    return byOurs === null && byTheirs === null ? null : undefined;
  }

  /** Take a working add off the book, count what it filled, and close it out. */
  private async endAdd(recIn: TradeRecord, reason: string): Promise<TradeRecord> {
    let rec = recIn;
    const add = rec.state.adding;
    if (!add) return rec;
    const order = await this.findAdd(add);
    if (order) {
      if (order.status === 'open' || order.status === 'partial') {
        await this.exchange.cancelOrder(order).catch((e) => this.note('cancel add', order, e));
      }
      const after = await this.findAdd(add);
      rec = await this.absorbAdd(rec, after ?? order);
      if (after && (after.status === 'open' || after.status === 'partial')) {
        // Still on the book. Keep it tracked -- the next poll tries again --
        // rather than forget an order that can still sell.
        return rec;
      }
    } else if (order === undefined) {
      return rec;
    }
    return await this.commit(rec, { t: 'add_done', filled: this.addFilled(rec, add), reason, at: this.now() });
  }

  /** Fills of an add are entry fills; a rejected add is not a rejected trade. */
  private async absorbAdd(rec: TradeRecord, order: ExchangeOrder): Promise<TradeRecord> {
    return await this.absorb(rec, { ...order, status: order.status === 'rejected' ? 'cancelled' : order.status }, 'entry');
  }

  private addFilled(rec: TradeRecord, add: AddWorking): number {
    return Math.max(0, rec.state.entrySize - add.entrySizeBefore);
  }

  // ------------------------------------------------------- reconciliation
  /** Read the exchange and believe it. */
  private async reconcileInner(tradeId: string): Promise<TradeRecord | null> {
    let rec = await this.d.store.get(tradeId);
    if (!rec) return null;

    const entryId = clientId(tradeId, 'entry');
    const entry = await this.exchange.getOrderByClientId(entryId).catch(() => null);
    if (entry) {
      rec = await this.noteSent(rec, entry);
      rec = await this.absorb(rec, entry, 'entry');
      if (rec.state.phase === 'entry_unknown') {
        rec = await this.commit(rec, { t: 'entry_submitted', clientOrderId: entryId, size: entry.size, at: this.now() });
        rec = await this.absorb(rec, entry, 'entry');
      }
    }
    /*
     * Every reconcile reads the fills, not only one that finds the position
     * off. The first build of this compared the exchange's position with ours
     * and looked no further when they agreed -- and on 14 Sep 2026 they did
     * agree, because an earlier reconcile had already set ours to -1,500 by
     * number, leaving a record whose fills explained 1,400 of it. The fills
     * are the record; the position is a summary of them, and a summary that
     * matches is not evidence the record is whole. Reconcile is a startup or
     * a button, never the poll, so one history read here costs nothing.
     */
    rec = await this.recoverFills(rec);
    rec = await this.syncPosition(rec);
    if (!entry && rec.state.entrySize === 0 && rec.state.phase === 'entry_unknown') {
      // It never landed. Nothing is at risk and nothing was double-sent.
      rec = await this.commit(rec, { t: 'aborted', reason: 'entry never reached the exchange', at: this.now() });
    }
    return rec;
  }

  /**
   * An entry Delta reads back as closed, nothing left unfilled, and no fill price (`pollInner`, 20 Nov 2026). Left for
   * `ENTRY_UNPRICED_MS`, then the contract's fills since it was sent decide: this order's own fills are its fill, priced
   * as Delta filled it; none -- the fills read -- and Delta took it off unfilled (`entry_cancelled`). A read that fails
   * decides nothing. Returns null while it is still to be waited for.
   */
  private async entryUnpriced(rec: TradeRecord, entry: ExchangeOrder): Promise<TradeRecord | null> {
    const id = rec.state.tradeId;
    if (rec.state.phase !== 'entry_pending' || rec.state.entrySize > 0) return null;
    const since = this.entryUnpricedSince.get(id) ?? this.now();
    this.entryUnpricedSince.set(id, since);
    if (this.now() - since < ENTRY_UNPRICED_MS || !this.exchange.getFills) return null;
    const sentAt = rec.events.find((e) => e.t === 'entry_submitted')?.at ?? since;
    const fills = await this.exchange.getFills(rec.plan.symbol, sentAt - 60_000).catch(() => null);
    if (fills === null) return null;
    this.entryUnpricedSince.delete(id);
    const mine = fills.filter((f) => f.orderId === entry.orderId && f.size > 0);
    const size = mine.reduce((n, f) => n + f.size, 0);
    if (size > 0) {
      const price = mine.reduce((n, f) => n + f.price * f.size, 0) / size;
      return this.absorb(rec, { ...entry, filledSize: Math.min(size, entry.size), averageFillPrice: price }, 'entry');
    }
    this.entryDeadline.delete(id);
    this.entryNowhere.delete(id);
    return this.commit(rec, { t: 'entry_cancelled', remaining: entry.size, at: this.now() });
  }

  /**
   * An entry Delta acknowledged, then no longer shows anywhere: not resting, not by its own id, not in the contract's
   * history (16 Nov 2026, 09:30 IST: P-BTC-63000-161126, account 1). Delta took it off unfilled -- its lookup by client
   * id answers "not found" for some cancelled orders, and a busy strike pushes it past the newest two hundred. The poll
   * only acted on an entry it could see, so its window never closed: the trade read "entry pending" for eight hours,
   * every pass of the account waiting a second or more on its three look-ups.
   *
   * Given up only once its window has ended and it has been nowhere for `ENTRY_NOWHERE_MS`, read after read -- a read
   * that could not be asked does not count -- and only after the contract's fills since it went have been read and
   * found to hold none of it. Unfilled only: a part-filled entry is an open trade, and its exits are the record's.
   * Returns null while it is still to be waited for.
   */
  private async entryLost(rec: TradeRecord): Promise<TradeRecord | null> {
    const id = rec.state.tradeId;
    if (rec.state.phase === 'precheck') return this.entryNeverSent(rec);
    if (rec.state.phase !== 'entry_pending' || rec.state.entrySize > 0) return null;
    const since = this.entryNowhere.get(id) ?? this.now();
    this.entryNowhere.set(id, since);
    const sentAt = rec.events.find((e) => e.t === 'entry_submitted')?.at ?? since;
    if (this.now() - since < ENTRY_NOWHERE_MS) return null;
    /*
     * Inside its window too (20 Nov 2026): a signal's entry rests until the strategy's entry window closes -- 17:29 --
     * so one Delta had taken off at 12:35 held its place under "at most open" for five hours. Given up early only when
     * the account's whole resting book has been read and it is not on it: an order still resting is always there.
     */
    const windowOver = this.now() >= sentAt + Math.max(0, rec.plan.entry.timeoutMs);
    if (!windowOver) {
      const book = this.exchange.getRestingBook ? await this.exchange.getRestingBook().catch(() => null) : null;
      if (book === null || book.has(rec.state.entryOrderId ?? clientId(id, 'entry'))) return null;
    }
    // A fill the look-ups missed would be a position: the fills are read first, and a read that fails waits.
    if (this.exchange.getFills) {
      const fills = await this.exchange.getFills(rec.plan.symbol, sentAt - 60_000).catch(() => null);
      if (fills === null) return null;
    }
    const after = await this.recoverFromFills(rec);
    this.entryNowhere.delete(id);
    if (after.state.entrySize > 0) return after;
    this.entryDeadline.delete(id);
    return await this.commit(after, {
      t: 'aborted',
      reason: windowOver
        ? 'entry not found on Delta after its window -- taken off unfilled; no position taken'
        : 'entry not found on Delta nor on its book for two minutes -- taken off unfilled; no position taken',
      at: this.now(),
    });
  }

  /**
   * An entry the desk saved and was stopped before writing down as sent, found at Delta (18 Dec 2026): written down now,
   * from when it was saved, so its window, its walk and its exits run as any entry's. Without it an order still resting
   * had no window at all. Nothing for a trade in any other phase.
   */
  private async noteSent(rec: TradeRecord, entry: ExchangeOrder): Promise<TradeRecord> {
    if (rec.state.phase !== 'precheck') return rec;
    return this.commit(rec, {
      t: 'entry_submitted', clientOrderId: clientId(rec.state.tradeId, 'entry'), size: entry.size, at: rec.state.updatedAt,
      ...(entry.limitPrice !== null ? { limitPrice: entry.limitPrice } : {}),
    });
  }

  /**
   * Saved, and never sent (18 Dec 2026, 11:48:07 IST: P-BTC-44000-181226, accounts 1 and 3; 15 Dec 12:45 the same). A
   * deploy stopped the desk between the trade's first save and its order, and the new one read it as "waiting" until the
   * owner cancelled it at 17:40: `entryLost` looked only at entries written down as sent. Each held a place under "at
   * most open" all that time.
   *
   * Two more of that same second HAD reached Delta and filled, so this is given up only when every read agrees, for
   * `ENTRY_NOWHERE_MS`: not found by its id, not on the account's whole resting book, not heard filled on the private
   * socket, and every entry-side fill on the contract since it was saved known to be another order's. A read that fails,
   * or a fill whose order could not be looked up, decides nothing -- the next poll goes on from there. Runs in the
   * trade's own queue, as `open` does, so an entry this process is placing right now is never seen here.
   */
  private async entryNeverSent(rec: TradeRecord): Promise<TradeRecord | null> {
    const id = rec.state.tradeId;
    if (rec.state.entrySize > 0) return null;
    const since = this.entryNowhere.get(id) ?? this.now();
    this.entryNowhere.set(id, since);
    if (this.now() - since < ENTRY_NOWHERE_MS) return null;
    const book = this.exchange.getRestingBook ? await this.exchange.getRestingBook().catch(() => null) : null;
    if (book === null || book.has(clientId(id, 'entry'))) return null;
    const heard = await this.entryHeard(rec);
    if (heard === null) return null;
    if (heard.state.entrySize > 0) { this.entryNowhere.delete(id); return heard; }
    if (!this.exchange.getFills) return null;
    const fills = await this.exchange.getFills(rec.plan.symbol, rec.state.updatedAt - 60_000).catch(() => null);
    if (fills === null) return null;
    const side = rec.plan.action === 'buy' ? 'buy' : 'sell';
    let asked = 0;
    for (const orderId of new Set(fills.filter((f) => f.side === side).map((f) => f.orderId))) {
      if (this.orderOwner.has(orderId) && roleFor(rec, this.orderOwner.get(orderId) ?? null) === null) continue;
      // More than one look's worth: the ones named so far are remembered, and the next poll takes the rest.
      if (asked >= FILL_LOOKUPS) return null;
      asked++;
      const o = await this.exchange.getOrderById(orderId).catch(() => undefined);
      if (!o) return null;
      if (this.orderOwner.size > 5_000) this.orderOwner.clear();
      this.orderOwner.set(orderId, o.clientOrderId);
      if (roleFor(rec, o.clientOrderId) !== 'entry') continue;
      this.entryNowhere.delete(id);
      return this.absorb(await this.noteSent(rec, o), o, 'entry');
    }
    this.entryNowhere.delete(id);
    return this.commit(rec, {
      t: 'aborted', reason: 'never reached Delta -- the desk was stopped as it was placing it; no position taken', at: this.now(),
    });
  }

  /** The entry's own fill as Delta's private socket told of it, taken on the record. Null when it could not be read. */
  private async entryHeard(rec: TradeRecord): Promise<TradeRecord | null> {
    if (!this.d.heardFills) return rec;
    const cid = clientId(rec.state.tradeId, 'entry');
    const heard = await this.d.heardFills(rec.plan.symbol, clientStem(rec.state.tradeId), [cid])
      .catch((e): null => { this.note('heard fills', { orderId: rec.state.tradeId, symbol: rec.plan.symbol }, e); return null; });
    if (heard === null) return null;
    const h = heard.find((x) => x.clientOrderId === cid);
    if (!h) return rec;
    const order: ExchangeOrder = {
      orderId: h.orderId, clientOrderId: cid, symbol: rec.plan.symbol, productId: rec.state.productId, side: h.side,
      type: 'limit', size: Math.max(h.size, rec.state.requestedSize), filledSize: h.size, averageFillPrice: h.price,
      limitPrice: null, stopPrice: null, status: h.size >= rec.state.requestedSize ? 'filled' : 'partial', reduceOnly: false,
      createdAt: h.at, updatedAt: h.at,
    };
    return this.absorb(await this.noteSent(rec, order), order, 'entry');
  }

  /**
   * An entry still "waiting" after its contract expired, with Delta not answering for it (19 Dec 2026). The look-ups
   * above end it when they are answered; on a settled contract they may never be. Nothing rests or fills there any more,
   * so after `ENTRY_EXPIRED_WAIT_MS` of looking it is ended -- unless the private socket heard it fill.
   */
  private async entryExpired(rec: TradeRecord): Promise<TradeRecord | null> {
    const id = rec.state.tradeId;
    if ((rec.state.phase !== 'precheck' && rec.state.phase !== 'entry_pending') || rec.state.entrySize > 0) return null;
    const expiry = contractExpiryOf(rec.plan);
    if (expiry === null || this.now() < expiry + EXPIRED_AFTER_MS) return null;
    const since = this.entryExpiredSince.get(id) ?? this.now();
    this.entryExpiredSince.set(id, since);
    if (this.now() - since < ENTRY_EXPIRED_WAIT_MS) return null;
    const heard = await this.entryHeard(rec);
    if (heard === null) return null;
    this.entryExpiredSince.delete(id);
    this.entryNowhere.delete(id);
    this.entryDeadline.delete(id);
    if (heard.state.entrySize > 0) return heard;
    return this.commit(rec, {
      t: 'aborted', reason: 'the contract expired with the entry still waiting, and no fill of it was found; no position taken', at: this.now(),
    });
  }

  /**
   * The fills this trade's orders had that the record does not.
   *
   * Every order the desk sends carries the trade's own stem in its client id,
   * so the contract's order history can be read back and any filled order
   * with our stem absorbed -- `absorb` only adds what it has not seen for that
   * order, so the ones already on the record add nothing. This is how a lost
   * add (14 Sep 2026: 100 @ 23, acknowledged, filled, and written off) comes
   * back as the fill it was, with its price, rather than as a bare position
   * the record cannot explain: the card then reads "Sold 1,500 @ 11.82",
   * which is what Delta says, instead of "Sold 1,400" over a position of 1,500.
   */
  private async recoverFills(recIn: TradeRecord): Promise<TradeRecord> {
    let rec = recIn;
    // The contract's newest two hundred orders -- fifty was not enough beside a night of re-placed targets.
    const history = await this.exchange.getOrderHistory(rec.plan.symbol, 200).catch(() => null);
    for (const o of history ?? []) {
      const role = roleFor(rec, o.clientOrderId);
      if (role === null || o.filledSize <= 0) continue;
      rec = await this.absorb(rec, o, role);
    }
    if (history === null) this.historyUnread.add(rec.state.tradeId); else this.historyUnread.delete(rec.state.tradeId);
    return this.recoverFromFills(rec);
  }

  /** Trades whose last look through Delta's order history got no answer: nothing found there is not "nothing there". */
  private readonly historyUnread = new Set<string>();
  /** Since when a position gone at Delta has been kept for want of a read that says how it closed. */
  private readonly unpricedSince = new Map<string, number>();

  /** The exits Delta's private socket told of and the REST reads did not (18 Dec 2026, `EngineDeps.heardFills`). */
  private async recoverFromHeard(recIn: TradeRecord): Promise<TradeRecord> {
    let rec = recIn;
    if (!this.d.heardFills) return rec;
    const shared = rec.events.flatMap((e) => (e.t === 'exit_submitted' && e.closing?.offset !== undefined ? [e.clientOrderId] : []));
    const heard = await this.d.heardFills(rec.plan.symbol, clientStem(rec.state.tradeId), shared)
      .catch((e): HeardOrder[] => { this.note('heard fills', { orderId: rec.state.tradeId, symbol: rec.plan.symbol }, e); return []; });
    for (const h of heard) {
      const role = roleFor(rec, h.clientOrderId);
      if (role === null || role === 'entry' || rec.state.position === 0) continue;
      rec = await this.absorb(rec, {
        orderId: h.orderId, clientOrderId: h.clientOrderId, symbol: rec.plan.symbol, productId: rec.state.productId, side: h.side,
        type: role === 'stop_loss' ? 'stop_limit' : 'limit', size: h.size, filledSize: h.size, averageFillPrice: h.price,
        limitPrice: null, stopPrice: null, status: 'filled', reduceOnly: true, createdAt: h.at, updatedAt: h.at,
      }, role);
    }
    return rec;
  }

  /**
   * And the contract's fills since the trade began, for an exit the order history no longer reaches (14 Oct 2026: 30
   * positions closed at Delta with "no buy-back of the desk's" to explain them, their P&L uncounted). A fill names
   * only the exchange's order; the order, looked up by that id (open or closed alike), carries our client id, and so
   * says whose it is. One already on the record adds nothing (`absorb` takes only what it has not seen).
   */
  private async recoverFromFills(recIn: TradeRecord): Promise<TradeRecord> {
    let rec = recIn;
    if (!this.exchange.getFills) return rec;
    const began = rec.state.fills.find((f) => f.role === 'entry')?.ts ?? rec.events[0]?.at ?? rec.state.updatedAt;
    const fills = await this.exchange.getFills(rec.plan.symbol, began - 60_000).catch(() => null);
    if (!fills?.length) return rec;
    const known = new Set(rec.state.fills.map((f) => f.orderId));
    const ids = [...new Set(fills.map((f) => f.orderId))].filter((id) => !known.has(id));
    let asked = 0;
    for (const id of ids) {
      // Another trade's, from an earlier look: not this one's, and not asked again.
      if (this.orderOwner.has(id) && roleFor(rec, this.orderOwner.get(id) ?? null) === null) continue;
      if (asked >= FILL_LOOKUPS) break;
      asked++;
      const o = await this.exchange.getOrderById(id).catch(() => null);
      if (!o) continue;
      if (this.orderOwner.size > 5_000) this.orderOwner.clear();
      this.orderOwner.set(id, o.clientOrderId);
      const role = roleFor(rec, o.clientOrderId);
      if (role === null || o.filledSize <= 0) continue;
      rec = await this.absorb(rec, o, role);
    }
    return rec;
  }

  private async syncPosition(recIn: TradeRecord): Promise<TradeRecord> {
    let rec = recIn;
    const positions = await this.exchange.getPositions().catch(() => null);
    if (positions === null) return rec;
    const net = positions.find((p) => p.symbol === rec.plan.symbol)?.size ?? 0;
    /*
     * Delta's position is per contract; a trade's is its own share of it. With
     * other open trades on the contract (0011), this trade's share is what the
     * net leaves after theirs -- and a gap is only this trade's to write down
     * when it cannot be anyone else's: no siblings, or nothing held at all.
     */
    const siblings = await this.siblingsOn(rec);
    const theirs = siblings.reduce((n, t) => n + t.state.position, 0);
    const held = net - theirs;
    if (held !== rec.state.position) {
      // The fills first: a position that can be explained by orders the desk
      // sent is a record with a gap, and the gap is filled with the fills.
      // (Reconcile has already done this; the lost-add path arrives here
      // without it.)
      rec = await this.recoverFills(rec);
    }
    if (held !== rec.state.position && siblings.length > 0 && net !== 0) {
      // Shared and not flat: which trade the difference belongs to is not
      // knowable from here, and a guess would rewrite a book that may be right --
      // a sibling that has not yet absorbed its own fill looks exactly like
      // this. Wait for the siblings to catch up; say so if it lasts.
      /*
       * A gap that lasts, not two seen far apart (25 Nov 2026, 15:30 IST: P-58000's targets filled by the dozen at the
       * 3:30 step, and a trade read Delta's net a moment before its siblings had absorbed theirs -- "Delta holds -26
       * across 17 trades that add up to -32" -- because its last look, long before, had seen a gap too, and the wait
       * ran from then). A look after more than `UNEXPLAINED_ALARM_MS` without one starts the wait again.
       */
      const seen = this.unexplained.get(rec.state.tradeId);
      const u = seen && this.now() - seen.last <= UNEXPLAINED_ALARM_MS ? seen : { since: this.now(), said: false, last: this.now() };
      u.last = this.now();
      if (!u.said && this.now() - u.since >= UNEXPLAINED_ALARM_MS) {
        u.said = true;
        this.d.onAlarm?.(rec.state, `${rec.plan.symbol}: Delta holds ${net} across ${siblings.length + 1} trades that add up to `
          + `${theirs + rec.state.position}. Not rewritten -- check the positions by hand.`, rec.plan);
      }
      this.unexplained.set(rec.state.tradeId, u);
      return rec;
    }
    this.unexplained.delete(rec.state.tradeId);
    /*
     * Flat at Delta, held here, and no fill of ours to explain it: read the positions once more, a moment
     * later, before believing it. On 2 Oct 2026 two trades on the 88,800 CE were written off as closed by the
     * startup check a minute after a restart, with no buy-back anywhere -- and whether Delta had really closed
     * them, or answered the first read without them, could not be told after. One read is not enough to take a
     * position off the desk's hands: off its hands, nothing watches its perp SL.
     */
    if (net === 0 && rec.state.position !== 0 && held !== rec.state.position) {
      await (this.d.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(FLAT_CONFIRM_MS);
      const again = await this.exchange.getPositions().catch(() => null);
      const net2 = again?.find((p) => p.symbol === rec.plan.symbol)?.size ?? 0;
      if (again === null || net2 !== 0) {
        // Not flat after all (or not readable): leave the trade as it is; the next check looks again.
        this.d.onAlarm?.(rec.state, `${rec.plan.symbol}: Delta answered once with no position, then ${again === null ? 'did not answer' : `with ${net2}`}. `
          + 'Nothing written off.', rec.plan);
        return rec;
      }
      /*
       * Gone, and the fill that did it not read yet (18 Dec 2026). On 15-16 Dec eleven trades bought back by their own
       * stops were written off with no price, their losses booked as nothing: Delta's reads went unanswered in the crash,
       * and "could not read" was taken for "nothing there". The private socket is asked first, which heard every one of
       * them; and while the order history cannot be read, the trade waits, up to `UNPRICED_FLAT_WAIT_MS`.
       */
      rec = await this.recoverFromHeard(rec);
      if (rec.state.position === 0) { this.unpricedSince.delete(rec.state.tradeId); return rec; }
      if (this.historyUnread.has(rec.state.tradeId)) {
        const since = this.unpricedSince.get(rec.state.tradeId) ?? this.now();
        this.unpricedSince.set(rec.state.tradeId, since);
        if (this.now() - since < UNPRICED_FLAT_WAIT_MS) return rec;
      }
      this.unpricedSince.delete(rec.state.tradeId);
      // Flat twice, and nothing the desk sent explains it: closed on Delta itself. Said out loud.
      this.d.onAlarm?.(rec.state, `${rec.plan.symbol}: Delta shows no position and no buy-back of the desk's explains it -- `
        + 'closed on Delta itself (its app, a liquidation, or a stop the desk did not send). Check Delta\'s order history for the price.', rec.plan);
    }
    if (held !== rec.state.position) {
      const position = siblings.length > 0 ? 0 : held;   // shared: only reached when the contract is flat
      rec = await this.commit(rec, {
        t: 'reconciled', position, at: this.now(),
        note: `exchange says ${net}${siblings.length ? ` across ${siblings.length + 1} trades` : ''}, we had ${rec.state.position}`,
      });
      // The position moved under us, so anything resting is the wrong size.
      // protect() compares size as well as price, so it replaces them itself.
      if (position !== 0) rec = await this.protect(rec);
      else rec = await this.clearProtection(rec);
    }
    return rec;
  }

  /**
   * Startup. Read balance, positions and open orders, then rebuild every trade
   * that was live when the process died. Nothing is re-sent; the point is to
   * pick the existing orders back up, not to trade again.
   */
  /*
   * In each trade's own queue and the trades without their exits first (18 Dec 2026): the desk's loops and watches now run
   * beside this, and did not before -- 1,100 trades took some seven minutes, and a sale made meanwhile had no stop. `before`
   * is waited for ahead of each trade already protected: the caller paces them by Delta's quota, or ends it (false).
   */
  async recover(before?: () => Promise<boolean>): Promise<TradeState[]> {
    const out: TradeState[] = [];
    const open = await this.d.store.open();
    const sure = (r: TradeRecord) => r.state.phase === 'protected' && !missingProtection(r, this.now(), this.stopAtMode);
    for (const rec of [...open.filter((r) => !sure(r)), ...open.filter(sure)]) {
      if (before && sure(rec) && !(await before())) break;
      // Closed meanwhile by a loop running beside this: nothing to read back.
      if (before) {
        const now = await this.d.store.get(rec.state.tradeId);
        if (!now || isDone(now.state)) continue;
      }
      const synced = await this.reconcile(rec.state.tradeId);
      if (synced) out.push(synced.state);
    }
    return out;
  }
}

/**
 * The most this trade can lose, in USD.
 *
 * With a stop: the buy-back at the stop, less the credit. Without one: the
 * distance to the exchange's close-out, which is where the position ends
 * whether you like it or not. `null` when neither can be worked out.
 */
export function worstCaseLoss(i: {
  stopPrice: number | null;
  price: number | null;
  size: number;
  credit: number;
  spot: number | null;
  leverage: number;
  contractValue?: number;
}): number {
  // Every term is a quoted price, so every term goes through premiumUsd.
  if (i.stopPrice !== null) {
    return Math.max(0, premiumUsd(i.stopPrice, i.size, i.contractValue) - i.credit);
  }
  if (i.spot === null || i.price === null) return Infinity;
  const room = liquidationRoom({
    spot: i.spot, premium: i.price, leverage: i.leverage, contractValue: i.contractValue,
  });
  return room === null ? Infinity : Math.max(0, premiumUsd(room, i.size, i.contractValue));
}

/**
 * Is anything the plan asked for still not on the book?
 *
 * Asking `!protection.stopLoss` instead was a loop: a trade with a target and
 * no stop can never have a stopLoss, so every poll decided protection was
 * missing, placed a fresh target, and cancelled the one from a second earlier.
 * The question is not "is there a stop" but "is there everything that was
 * asked for".
 */
/**
 * Is this client order id one this trade could have issued?
 *
 * Every id this desk sends is `clientId(tradeId, role, n)`, which begins with
 * the trade's own seed, so the question is answerable without asking anybody.
 */
export const ownsClientId = (tradeId: string, clientOrderId: string | null): boolean =>
  clientOrderId !== null && clientOrderId.startsWith(seedOf(tradeId));

const seedOf = (tradeId: string) => tradeId.replace(/[^A-Za-z0-9]/g, '').slice(-18);

/**
 * Does this trade still need protection put on?
 *
 * It is not enough that *an* id is recorded: it has to be one of **this
 * trade's** ids. On 10 September 2026 a CE recorded `009261788977273296T0` as
 * its take-profit, and that seed belongs to the PE trade beside it -- Delta had
 * ignored the symbol filter, `protect()` was handed the PE's resting order and
 * adopted it. The position was live with nothing behind it, and because an id
 * was present this function said the trade was protected, so nothing ever
 * re-ran and it stayed that way.
 *
 * Checking ownership rather than mere presence makes the desk repair itself:
 * a foreign id reads as missing, the next poll calls `protect()`, and the
 * reconciler places what is actually needed.
 */
/**
 * The target's hold, read off the journal (`noteTargetChurn`): how many times it has been held, and until when --
 * forever once held for the rest of the trade, 0 when never held.
 */
export function targetHoldOf(rec: TradeRecord): { holds: number; until: number } {
  const steps = (rec.events ?? []).filter((e): e is Extract<TradeEvent, { t: 'exit_step' }> => e.t === 'exit_step' && (e.kind === 'held' || e.kind === 'released'));
  // Counted from the last release (`releaseHeldTarget`): a hold that ended because the room came back starts afresh.
  const since = steps.map((e) => e.kind).lastIndexOf('released');
  const held = steps.slice(since + 1);
  const last = held[held.length - 1];
  return { holds: held.length, until: !last ? 0 : last.until == null ? Number.POSITIVE_INFINITY : last.until };
}

export function missingProtection(rec: TradeRecord, now = Date.now(), stopAt: StopAt = 'desk'): boolean {
  // A bought position: nothing is put behind it (`notOurs`), so nothing is missing.
  if (rec.state.position > 0) return false;
  const wantsStop = rec.plan.stopPrice !== null;
  /*
   * A target held off the book (`noteTargetChurn`) is not missing: it is meant to be away. Read as missing, every
   * held trade sent `protect()` to Delta on every pass -- a positions read and a book read a second each, to change
   * nothing (14 Oct 2026).
   */
  const wantsTarget = rec.plan.takeProfitPrice !== null && !(targetHoldOf(rec).until > now);
  const { tradeId, protection } = rec.state;
  const want = protectionSize(rec.state);

  /*
   * An order that covers less than the position is as good as absent for the
   * part it does not cover.
   *
   * On 10 September 2026 a 425-contract entry filled in pieces. Protection went
   * on after the first 26, and because an id was present and belonged to the
   * trade, this function said "protected" every second afterwards -- so protect()
   * was never called again and 399 contracts ran with no exit on the book.
   *
   * `size` is undefined on records written before it was tracked; those are
   * treated as covering whatever the position was then, which is the reading
   * that makes them re-check rather than be trusted.
   *
   * More than the position is wrong too. When a target buys back part of it,
   * the stop placed for all 425 is left covering the 222 still short, and Delta
   * does not promise to keep a reduce-only order bigger than the position.
   */
  const wrongSize = (protection.size ?? 0) !== want;
  /*
   * A stop resting at a level other than the one it should (8 Oct 2026). The backstop moved inside the close-out
   * that day, and the stops already resting stayed where they were -- 425 against a 265 close-out -- because only a
   * missing order or a wrong size was ever looked for. A record from before the level was kept is re-placed once, and
   * then carries it.
   */
  const wrongLevel = wantsStop && ownsClientId(tradeId, protection.stopLoss ?? null)
    && (protection.stopAt === undefined || protection.stopAt !== restingStopOf(rec, stopAt));

  return (
    (wantsStop && (!ownsClientId(tradeId, protection.stopLoss ?? null) || wrongSize || wrongLevel)) ||
    (wantsTarget && (!ownsClientId(tradeId, protection.takeProfit ?? null) || wrongSize))
  );
}

/**
 * Does this order pay the spread?
 *
 * A market order always does. A limit only does when it is already marketable:
 * a sell at or below the bid gets taken immediately, a sell above it rests.
 */
export function crossesSpread(
  side: 'buy' | 'sell',
  type: 'limit' | 'market',
  limitPrice: number | null,
  quote: { bid: number | null; ask: number | null } | null,
): boolean {
  if (type === 'market') return true;
  if (limitPrice === null || !quote) return true;   // unknown: assume the worse
  return side === 'sell'
    ? quote.bid !== null && limitPrice <= quote.bid
    : quote.ask !== null && limitPrice >= quote.ask;
}

function avgSeenNotional(state: TradeState, orderId: string): number {
  return state.fills
    .filter((f) => f.orderId === orderId)
    .reduce((n, f) => n + f.size * f.price, 0);
}
