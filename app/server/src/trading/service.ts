import { AsyncLocalStorage } from 'node:async_hooks';
import { config } from '../config.js';
import { rateLimitWaitMsOf, type Creds } from '../delta/signed.js';
import { brokerAccounts, initBrokerAccounts } from '../delta/accounts.js';
import { TradeEngine, stopsPastCloseOut, stopAtFromEnv, quotaSafeFromEnv, closeGuardFromEnv, type AddRequest, type TradeRecord } from './engine.js';
import { PgTradeStore } from './store.js';
import { accountKey, accountSetting, settings as deskSettings, type Settings } from '../db/settings.js';
import { DeltaExchange } from './exchange/delta.js';
import { PaperExchange } from './exchange/paper.js';
import {
  DEFAULT_LIMITS, ceilingMarginPerContract, dailyLossLimitFor, maxShortContractsFor, type RiskLimits,
} from './precheck.js';
import { fundsRequiredPerContract } from './margin.js';
import { DEFAULT_LEVERAGE, exitPriceProblem, orderPlan, protectionFor, type ExitAsk, type PlaceInput } from './order-plan.js';

export { stopFor, stopPriceFor, targetFor, targetPriceFor } from './order-plan.js';
import { isDone, isLong } from './machine.js';
import { USDINR } from '../domain/score.js';
import { announceOptionExit, optionExitOf } from './option-exit.js';
import { closePriceOf, unrealisedPnlUsd } from './margin.js';
import { fillChargesUsd } from './charges.js';
import { midOf } from './money.js';
import { fillReport, worstIndex, type SquareOffFill } from './worst-first.js';
import { istDate, startOfDayIst } from '../strategy/schedule.js';
import type { MtmSample } from './pnl-history.js';
import { cachedAsks, cachedQuote, candles } from '../market/delta.js';
import { lastPerp, onPerpPrint, perpOiUsdChangePct, perpRange } from '../market/flow.js';
import { recordPerpSample } from '../market/perp-samples.js';
import { perpAtMinutes, perpAverages } from '../market/perp-minute.js';
import { MOVE_EXIT_KEY, MOVE_EXIT_TICK_MS, MoveExitWatch, keptMoveExit, moveExitProblems, parseMoveExit, type MoveExit, type MovePick } from './move-exit.js';
import { DISTANCE_DELTA_KEY, distanceDeltaProblems, parseDistanceDelta, type DistanceDelta } from '../strategy/distance-delta.js';
import { DISTANCE_SKIP_KEY, distanceSkipProblems, keptDistanceSkip, parseDistanceSkip, type DistanceSkip } from '../strategy/distance-skip.js';
import { TREND_GUARD_KEY, trendGuardProblems, keptTrendGuard, parseTrendGuard, type TrendGuard } from '../strategy/trend-guard.js';
import { LEVERAGE_PRICE_KEY, keptLeveragePrice, leveragePriceProblems, parseLeveragePrice, saleLeverage, type LeverageByPrice } from '../strategy/leverage-price.js';
import { CLOSE_TOGETHER_KEY, closeTogetherProblems, keptCloseTogether, parseCloseTogether, type CloseTogether } from './close-together.js';
import { WIPE_SKIP_KEY, wipeSkipProblems, keptWipeSkip, parseWipeSkip, type WipeSkip } from '../strategy/wipe-skip.js';
import { FLOW_SKIP_KEY, flowSkipProblems, keptFlowSkip, parseFlowSkip, type FlowSkip } from '../strategy/flow-skip.js';
import { WEEKEND_DELTA_KEY, keptWeekendDelta, parseWeekendDelta, weekendDeltaProblems, type WeekendDelta } from '../strategy/weekend-delta.js';
import { CLUSTER_LOTS_KEY, clusterLotsProblems, keptClusterLots, parseClusterLots, type ClusterLots } from '../strategy/cluster-lots.js';
import { WEEKDAY_LOTS_KEY, keptWeekdayLots, parseWeekdayLots, weekdayLotsAt, weekdayLotsProblems, type WeekdayLots } from '../strategy/weekday-lots.js';
import { BURST_BUY_KEY, burstBuyProblems, keptBurstBuy, parseBurstBuy, type BurstBuy } from '../strategy/burst-buy.js';
import { BURST_FILL_MS, BURST_SLIP, applyExitsToOpen, burstWatch, type BurstDesk } from './burst-buy.js';
import { BURST_SELL_KEY, burstSellProblems, keptBurstSell, parseBurstSell, type BurstSell } from '../strategy/burst-sell.js';
import { burstSellWatch, type BurstSellDesk } from './burst-sell.js';
import { BTC_LEVEL_DELTA_KEY, btcLevelDeltaProblems, keptBtcLevelDelta, parseBtcLevelDelta, type BtcLevelDelta } from '../strategy/btc-level-delta.js';
import { logTelegram } from '../notify/telegram-log.js';
import { noteError } from '../observability/errors.js';
import { deskLog } from '../observability/desk-log.js';
import { heardFills } from '../delta/private-shadow.js';
import { alertFor, bookWentFlat, daySummaryFor, deskAlarmAlert, noStopBatchAlert, moveExitAlert, sessionLossAlert, sessionPauseAlert, sessionRecomputeAlert, sessionTrimAlert, sessionWarnAlert, slippageAlert } from '../notify/messages.js';
import { NoStopBatch } from '../notify/no-stop-batch.js';
import { TelegramNotifier, isReportAlert } from '../notify/telegram.js';
import { BEST_TRADE_MIN_PREMIUM_USD } from '../domain/best-trade.js';
import { isRateLimited, type ExchangePort } from './exchange/port.js';
import { UNDERLYING_WATCH_MS, UnderlyingWatch, watchedOf } from './underlying-watch.js';
import { QUOTA_LADDER, noteLoginAccount, notePass, quotaKeyOf, quotaUsedPctOf } from '../observability/desk-metrics.js';
import { ENTRY_WATCH_MS, EntryWatch } from './entry-watch.js';
import { FILL_WAKE_MS, FillWake, type HeardOrder } from './fill-wake.js';
import { LEG_AUDIT_MS, LegAudit } from './leg-audit.js';
import { OptionStopWatch, STOP_WATCH_MS, stopWatchedOf } from './stop-watch.js';
import { GLOBAL_MAX_OPEN_KEY, globalMaxOpenOf } from '../strategy/types.js';
import { PAUSE_RESUME_GAP_PCT, SESSION_FIXED_KEY, SESSION_LOSS_KEY, SESSION_LOSS_TICK_MS, SessionLossGuard, type SessionNear, type SessionTrim, parseSessionLoss, sessionLossProblems, type RecomputeAnswer, type SessionHit, type SessionLoss, type SessionLossNow } from './session-loss.js';
import type { ExchangeOrder, ExchangePosition, TradeState } from './types.js';
import type { TradePlan } from './engine.js';

/**
 * The one live trading service.
 *
 * Which exchange it drives is decided here: DELTA_LIVE_TRADING must be on *and*
 * a default broker account must be present (delta/accounts.ts). Anything else
 * is paper, and the desk says which one it is on every screen.
 *
 * The poll loop is deliberately dumb: every second, ask the engine to step each
 * open trade. All the judgement lives in the engine, where it is tested.
 */

const POLL_MS = 1_000;
/**
 * The most trades a pass reads a second, past the point a pass fits its second (6 Nov 2026). A poll is a row out of the
 * journal, and it was Delta's two lookups that spaced them: read off one shared book (`getRestingOrder`), 250 trades on each
 * of four accounts would be a thousand rows a second on the thread and the eight connections everything else uses. So
 * 20 ms apart: ~5 s round at 250 trades, on a pass that took ~25 s. Stops do not wait for it: `stopWatch` has its own tick.
 */
const PASS_PACE_ABOVE = 50;
const PASS_PACE_MS = 20;
export const passPaceMs = (trades: number): number => (trades > PASS_PACE_ABOVE ? PASS_PACE_MS : 0);
/** How often the day's P&L is written down. A minute draws a day in 720 points. */
const MTM_SAMPLE_MS = 60_000;
/** The setting for Telegram reports only (`TradingService.reportsOnly`). */
export const TELEGRAM_REPORTS_ONLY_KEY = 'telegram_reports_only';
/**
 * A buy (bought to open: the burst buys): its plan says so, or its entry fill does. Not the session loss limit's
 * (16 Dec 2026): not counted in its loss, not closed by its square-off, and not stopped by its entry block.
 */
export const isBuyRecord = (r: Pick<TradeRecord, 'plan' | 'state'>): boolean =>
  r.plan?.action === 'buy' || (r.state.fills ?? []).find((f) => f.role === 'entry')?.side === 'buy';
/** At most this often the stop watch reads the open trades again after one was protected or closed outside the loop. */
export const WATCH_REREAD_MS = 3_000;
/** How often the fill wake says how it stands, while anything was heard. */
const WAKE_SUMMARY_MS = 15 * 60_000;
/** Long enough that a one-second poll is one call; short enough to feel live. */
/*
 * The display caches, sized for a status that is refreshed in the background
 * once a second: everything a single refresh reads is reused within it, and
 * nothing is older than two seconds when the screen reads it.
 */
const POSITIONS_TTL_MS = 1_500;
const QUOTE_TTL_MS = 1_500;
const BALANCE_TTL_MS = 2_500;
/** How long one status answer serves every poll that arrives after it. */
export const STATUS_TTL_MS = 900;
/** How often the status is refreshed in the background, whether or not anyone asks. */
const STATUS_REFRESH_MS = 1_000;
/** A background answer older than this is not served; the request waits for a fresh one. */
const STATUS_STALE_MS = 4_000;
/** Where the chosen short cap is kept, so it outlives a restart. */
export const SHORT_CAP_KEY = 'max_short_contracts';
/** Where the day's loss budget chosen for an account is kept, in USD. Unset or empty, it is half the balance. */
export const LOSS_LIMIT_KEY = 'daily_loss_limit_usd';
/** Whether the day's loss budget stops new orders on an account: '0' is off, anything else is on. */
export const LOSS_LIMIT_ON_KEY = 'daily_loss_limit_on';
/** The most a loss budget may be set to: a typo guard, nothing more. */
export const MAX_LOSS_LIMIT_USD = 1_000_000;

/**
 * The session square-off's hands (22 Nov 2026): this many trades closed at once, each on a different contract. 21 Nov's
 * square-offs held 11-13 contracts an account; three hands take ~5 minutes to under 2 without two closes ever meeting
 * on one contract.
 */
export const SQUARE_OFF_HANDS = 3;
/**
 * The extra hands work only while the account's login is under this share of its Delta quota: over it, one hand, one
 * trade at a time, as before. A close is ~25 units whatever the pace; the hands only spend them sooner, so they step
 * back well before the stop watch's line (`QUOTA_LADDER`).
 */
export const SQUARE_OFF_PARALLEL_QUOTA_PCT = 60;
/** How long a hand waits before looking again: for room in the quota, or for a contract another hand holds. */
export const SQUARE_OFF_IDLE_MS = 100;
/** At most this long waited at a time inside a wait Delta named (429), before looking again. */
export const SQUARE_OFF_RATE_WAIT_MAX_MS = 5_000;
/**
 * A close Delta's rate limit refused is tried again, after the wait it named, up to this many times (25 Nov 2026: the
 * BTC-move exit's 440 closes at 14:02 IST left 37 positions open, each tried once and dropped).
 */
export const CLOSE_RATE_RETRIES = 6;
/**
 * Reading the protected trades back after a start (18 Dec 2026): one a second an account, and none while the login is past
 * this share of its quota -- the loops and the new sales' stops come first.
 */
const RECHECK_PACE_MS = 1_000;
const RECHECK_QUOTA_PCT = 75;
const RECHECK_HOLD_MS = 5_000;
/** Stops brought inside their contract's close-out, at most this many a pass (`holdStopsInside`). */
const STOPS_INSIDE_PER_PASS = 10;

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** What the screen is told about the day's loss budget on one account. */
export type LossLimit = { on: boolean; inForceUsd: number; defaultUsd: number; chosenUsd: number | null };
export type DeskMode = 'live' | 'paper';

export type ModeSwitch =
  | { ok: true; mode: DeskMode }
  | { ok: false; mode: DeskMode; reason: string };

export type TradingServiceDeps = {
  store: PgTradeStore;
  /** Loaded before this is built: every getter below reads it synchronously. */
  settings: Settings;
  limits?: Partial<RiskLimits>;
  /** The default broker account's key, or null: with none, the desk is paper only. */
  creds?: Creds | null;
  /** That account's id, stamped on every trade placed and every P&L reading taken while the desk is on it. */
  accountId?: number | null;
  /** The phone, shared by every account's desk: one sender, one repeat guard. Absent, this desk makes its own. */
  notifier?: TelegramNotifier | null;
};

export class TradingService {
  readonly store: PgTradeStore;
  /** The desk's remembered choices: the mode, the cap, the alert switches. */
  readonly settings: Settings;
  /** Live unless the environment forbids it or there are no credentials. */
  private currentMode: DeskMode;
  /** The real exchange, signed with this desk's own broker account's key; null on a desk with no account. */
  private readonly live: ExchangePort | null;
  /** This account's login, whose own share of Delta's quota its watches read (`quotaKeyOf`). */
  private quotaKey = 'none';
  /** The default broker account's id, or null with none: what a new trade and a P&L reading are stamped with. */
  private currentAccountId: number | null;
  get accountId(): number | null { return this.currentAccountId; }
  private readonly paperExchange: PaperExchange;
  private readonly engine: TradeEngine;
  private timer: NodeJS.Timeout | null = null;
  private feedOk = true;
  private stepping = false;
  /** Last BTC spot seen, for the margin and liquidation model. */
  private lastSpot: number | null = null;
  /** Last balance seen, so the daily-loss limit can be set from it. */
  private lastBalance: number | null = null;
  /**
   * Contracts short across the book at the last look.
   *
   * Only ever used to work out how many *more* the margin could carry. The
   * gates count the real position from `getPositions()`; this is a display-side
   * figure and must never be mistaken for one.
   */
  private lastShortContracts = 0;
  /** Delta's margin in use (wallet balance less what is free) as last read; null where the exchange cannot say. */
  private lastMarginUsedUsd: number | null = null;
  readonly alarms: { tradeId: string; message: string; at: number }[] = [];
  /** Phone alerts when an entry or an exit fills. Null unless TG_TOKEN and TG_CHAT_ID are both set. */
  readonly notifier: TelegramNotifier | null;

  /**
   * Whether fill alerts actually go out.
   *
   * Separate from whether Telegram is *configured*, and deliberately so: a bot
   * token in `.env` says messages can be sent, and this says somebody wants
   * them right now. Turning them off on a quiet afternoon should not mean
   * editing a file and restarting the desk -- and an alert you have silenced
   * for a reason is not an alert you want back at the next deploy, so the
   * choice is remembered in the journal rather than in memory.
   *
   * It silences the desk's own messages only. The trading engine is untouched:
   * positions still open, protect and close exactly as before.
   */
  get alertsOn(): boolean {
    return this.settings.get('alerts_enabled') !== '0';
  }

  setAlertsOn(on: boolean): Promise<void> {
    return this.settings.set('alerts_enabled', on ? '1' : '0');
  }

  /**
   * Telegram for the reports only (16 Dec 2026, owner: "telegram message send pana vena report matum anupu trade alter
   * vera alert send pana vena"): with alerts on, only the day's report (and security news) goes out (`isReportAlert`).
   */
  get reportsOnly(): boolean {
    return this.settings.get(TELEGRAM_REPORTS_ONLY_KEY) === '1';
  }

  setReportsOnly(on: boolean): Promise<void> {
    return this.settings.set(TELEGRAM_REPORTS_ONLY_KEY, on ? '1' : '0');
  }

  constructor({ store, settings, limits = {}, creds = null, accountId = null, notifier }: TradingServiceDeps) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    this.store = store;
    this.settings = settings;
    this.notifier = notifier !== undefined ? notifier : config.telegram
      ? new TelegramNotifier({
          ...config.telegram,
          // Reports only: the rest dropped before it is queued (the setting read at each alert).
          allow: (a) => !self.reportsOnly || isReportAlert(a),
          onError: (message, context) => noteError({ source: 'server', level: 'warn', message, where: 'telegram', context }),
          // Every message, as it went: the Telegram log (notify/telegram-log.ts).
          onResult: (r) => { void logTelegram(r); },
        })
      : null;
    this.live = creds ? new DeltaExchange(creds) : null;
    this.quotaKey = quotaKeyOf(creds);
    this.currentAccountId = accountId;
    noteLoginAccount(this.quotaKey, accountId);
    this.paperExchange = new PaperExchange({ balanceUsd: 1_000 });
    // A mode chosen in the browser outlives a restart; without one, the
    // environment decides.
    const remembered = this.settings.get('mode') as DeskMode | null;
    const wanted = remembered ?? (config.liveTradingDefault ? 'live' : 'paper');
    this.currentMode = wanted === 'live' && this.live && !config.paperLocked ? 'live' : 'paper';

    this.engine = new TradeEngine({
      // The stop at Delta, the desk its fallback (29 Nov 2026); DESK_STOP_AT=desk puts the stop back on the desk's offer watch.
      stopAt: stopAtFromEnv(process.env.DESK_STOP_AT),
      // Delta's rate limit met with the exits left resting and retried at its named wait (2 Dec 2026); off unless DESK_QUOTA_SAFE=on.
      quotaSafe: quotaSafeFromEnv(process.env.DESK_QUOTA_SAFE),
      closeGuard: closeGuardFromEnv(process.env.DESK_CLOSE_GUARD),
      // The desk's own stop closes of one contract as one order (18 Dec 2026, close-together.ts): this account's switch.
      closeTogetherFrom: () => { const s = this.closeTogetherSetting; return s.on ? s.min : null; },
      // What the private socket heard of this account's fills (18 Dec 2026): asked when the REST reads explain nothing.
      heardFills: (symbol, stem, ids) => (this.currentMode === 'live' && this.currentAccountId !== null
        ? heardFills(this.currentAccountId, symbol, stem, ids) : Promise.resolve([])),
      // Resolved on every call rather than captured, so flipping the switch
      // moves the whole engine at once instead of leaving half of it behind.
      exchange: new Proxy({} as ExchangePort, {
        get: (_t, key: string) => (this.exchange as unknown as Record<string, unknown>)[key],
      }),
      store: this.store,
      now: () => Date.now(),
      // Re-read on every gate check, so the limit follows the account rather
      // than whatever it was when the process started.
      limits: { ...DEFAULT_LIMITS, ...limits, get maxDailyLossUsd() {
        return limits.maxDailyLossUsd ?? self.dailyLossGateUsd;
      }, get maxShortContracts() {
        // Same reasoning as the loss limit: read at the moment the gate runs,
        // so changing the setting takes effect on the next order rather than
        // on the next restart.
        return limits.maxShortContracts ?? self.maxShortContracts;
      } },
      tradingEnabled: true,
      // A session squared off at its loss limit: no new entry on this account until it ends (session-loss.ts).
      entryBlock: () => this.sessionGuard.entryBlock(),
      feedHealthy: () => this.feedOk,
      // Today's booked P&L on the account being traded: the daily-loss gate is that account's, not the day's across accounts.
      dayPnlUsd: () => this.store.realisedSince(startOfDayIst(), this.currentAccountId),
      spot: () => this.currentSpot(),
      // The option's own candles, for a stop the strategy asked to watch on
      // the close rather than on the touch.
      candles: (symbol, startSec, endSec, resolution) => candles(symbol, startSec, endSec, resolution),
      // A stop's look judged on the live board when it is fresh (engine `BOARD_QUOTE_FRESH_MS`). Live only: a paper
      // desk's own book is what its fills are made on.
      boardQuote: (symbol) => (this.mode === 'live' ? cachedQuote(symbol) : null),
      // The perpetual's last trade off the tape, for a signal strategy's exits on the underlying.
      underlying: () => lastPerp(),
      // Every trade of the perp since a moment, off the same tape: a touch between two looks is still a touch.
      underlyingRange: (sinceMs) => perpRange(sinceMs),
      onSwallowed: (what, order, error) => {
        noteError({
          source: 'trading',
          level: 'warn',
          message: `${what} failed: ${error.message}`,
          where: 'engine',
          context: { orderId: order.orderId, symbol: order.symbol ?? null },
        });
      },
      /*
       * An alarm goes three places, because until 27 Sep 2026 it went to one and
       * that one was invisible.
       *
       * It was pushed onto `this.alarms` -- fifty entries in memory, returned by
       * `/api/trade/status`, drawn by no component, gone on restart. So the
       * safeguard docs/decisions/0006-target-is-a-price-stop-is-an-exit.md describes as raising "an alarm, once, where
       * the alerts already go" did not go where the alerts go. A stop asked at
       * 56.5 filled at 65 that day and was found by reading fills by hand.
       *
       * Now: the array as before (cheap, and the status route already serves
       * it), the error log so it survives a restart and can be read after the
       * fact, and the phone, which is what "where the alerts already go" meant.
       */
      onAlarm: (t, message, plan, kind = 'notice') => {
        this.alarms.unshift({ tradeId: t.tradeId, message, at: Date.now() });
        this.alarms.length = Math.min(this.alarms.length, 50);

        noteError({
          source: 'trading',
          level: 'warn',
          where: 'trade-alarm',
          message,
          context: { tradeId: t.tradeId, symbol: t.symbol ?? null },
        });

        // Never let a failed alert touch the trade: the same rule the fill
        // notifications follow.
        try {
          if (!this.notifier || !this.alertsOn) return;
          // The trade's own alarm is said by its event's problem alert (NO STOP-LOSS): not a second time, and not as a
          // fill. Only an exit that filled far from its level is "EXIT MISSED ITS PRICE" (10 Nov 2026).
          if (kind === 'state') return;
          const alert = kind === 'slippage' ? slippageAlert : deskAlarmAlert;
          this.notifier.notify(alert(this.alertContext(), t, plan, message, Date.now()));
        } catch { /* an alert is never worth a trade */ }
      },
      // The mode is read at the moment of the fill, not captured, so a paper
      // fill can never reach the phone dressed as a live one.
      onEvent: async (event, before, after, plan) => {
        // A close sent -- by the stop watch, the perp's watch, the clock or a hand -- is followed up off the loop (25 Oct 2026).
        // Due its follow-up `CLOSE_FOLLOW_UP_MS` after it was sent (22 Nov 2026, `CLOSE_WATCH_PER_LOOK`).
        if (event.t === 'exit_submitted' && after.position !== 0) this.entryWatch.add(after.tradeId, true, after.closing?.submittedAt ?? event.at);
        // A strategy's sale gone flat: a hit for the burst buy when its stop or a BTC move exit closed it (15 Dec 2026, trading/burst-buy.ts).
        if (before.position < 0 && after.position === 0 && plan.origin === 'strategy' && (plan.optionSide === 'CE' || plan.optionSide === 'PE')) {
          try { burstWatch()?.noteClose(event.at ?? Date.now(), plan.optionSide, after.exitWinner ?? null, after.exitReason ?? null); } catch { /* never worth a trade */ }
          // The burst sell counts the same closes, on its own (17 Dec 2026, trading/burst-sell.ts).
          try { burstSellWatch()?.noteClose(event.at ?? Date.now(), plan.optionSide, after.exitWinner ?? null, after.exitReason ?? null); } catch { /* never worth a trade */ }
        }
        // A signal strategy's trade out on its option's stop or target: the runner may sell again (1 Nov 2026, `REENTRY_KEY`).
        if (before.position !== 0 && after.position === 0 && plan.origin === 'strategy' && plan.signal) {
          const rec = after.exitWinner === 'stop_loss' ? null : await this.store.get(after.tradeId);
          const by = optionExitOf(after, rec?.events ?? []);
          if (by) announceOptionExit({ plan, state: after, by });
        }
        if (!this.notifier || !this.alertsOn) return;
        const alert = alertFor(event, before, after, plan, this.alertContext());
        // "NO STOP-LOSS": held a moment, so several at once are one message (21 Nov 2026, `no-stop-batch.ts`).
        if (alert && alert.key.endsWith(':problem:no-stop')) {
          const held = Math.abs(after.position);
          this.noStops.add({ tradeId: after.tradeId, alert, plan, held, short: after.position < 0, alarm: after.alarm ?? '' });
        } else if (alert) this.notifier.notify(alert);
        // Only a closing event can end the day, so only then is the book read.
        // The journal is already written, so the store sees this trade closed.
        if (before.position !== 0 && after.position === 0) {
          const open = await this.openTrades();
          if (bookWentFlat(before, after, open.map((r) => r.state))) await this.announceDay(open.length);
        }
      },
    });
  }

  /**
   * What every alert is told about the desk as it is: paper or live, and -- with more than one broker account
   * saved -- the name of the one it is trading on, so a fill on the phone says whose it is.
   */
  private alertContext(): { mode: DeskMode; account?: string | null; deskUrl: string | null } {
    let account: string | null = null;
    try {
      const all = brokerAccounts().list();
      if (all.length > 1 && this.currentAccountId !== null) account = all.find((a) => a.id === this.currentAccountId)?.name ?? null;
    } catch { /* the accounts are not loaded (a test's desk): no name to say */ }
    return { mode: this.currentMode, account, deskUrl: config.deskUrl };
  }

  /** One strategy's trades touched since the start of the IST day. */
  async tradesTodayFor(strategyId: string, now = Date.now()): Promise<TradeRecord[]> {
    return (await this.store.between(startOfDayIst(now), now + 1)).filter((r) => r.plan.strategyId === strategyId);
  }

  /** One message for the whole day, sent when nothing is held any more. */
  private async announceDay(workingOrders: number): Promise<void> {
    const now = Date.now();
    const dayStart = startOfDayIst(now);
    const summary = daySummaryFor(await this.store.between(dayStart, now + 1, 500, this.currentAccountId), {
      mode: this.currentMode, dayStart, at: now, spot: this.currentSpot(), workingOrders,
    });
    if (summary && this.alertsOn) this.notifier?.notify(summary);
  }

  get mode(): DeskMode { return this.currentMode; }
  /** Whether live is reachable at all: credentials present, env not forbidding. */
  get canGoLive(): boolean { return this.live !== null && !config.paperLocked; }
  private get exchange(): ExchangePort {
    return this.currentMode === 'live' && this.live ? this.live : this.paperExchange;
  }

  /**
   * Move the desk between the real exchange and the simulator.
   *
   * Refused while anything is open, and that is the important part: a position
   * lives on one book or the other, and switching underneath it would leave the
   * engine polling an exchange that has never heard of the order it is holding.
   */
  async setMode(next: DeskMode): Promise<ModeSwitch> {
    if (next === this.currentMode) return { ok: true, mode: this.currentMode };
    if (next === 'live' && !this.live) {
      return { ok: false, mode: this.currentMode, reason: 'No broker account in use. Add one under Logs → Accounts.' };
    }
    if (next === 'live' && config.paperLocked) {
      return { ok: false, mode: this.currentMode, reason: 'DELTA_LIVE_TRADING=0 forbids live trading on this server.' };
    }
    const open = await this.openTrades();
    if (open.length > 0) {
      return {
        ok: false,
        mode: this.currentMode,
        reason: `Close ${open.length} open ${open.length === 1 ? 'position' : 'positions'} first — a position cannot move between books.`,
      };
    }
    // Written first: a mode the screen was told is set, is set.
    await this.settings.set('mode', next);
    this.currentMode = next;
    return { ok: true, mode: this.currentMode };
  }

  /**
   * Start stepping, and pick up anything that was live when the process died.
   *
   * The loops and the watches first, the reading back beside them (18 Dec 2026). It was the other way round: every open
   * trade read back from Delta one by one -- some seven minutes for 1,100 -- before the loop, the entry watch, the stop
   * watch, the session limit or the BTC-move exit ran, while the strategies sold on. On 18 Dec 69 sales waited over a minute
   * for their stop, the longest over ten. Each trade is read back in its own queue, so a loop and this cannot cross.
   */
  async start(): Promise<TradeState[]> {
    this.stopped = false;
    this.timer ??= setInterval(() => { void this.step(); }, POLL_MS);
    this.timer.unref?.();
    this.mtmTimer ??= setInterval(() => { void this.sampleMtm(); }, MTM_SAMPLE_MS);
    this.mtmTimer.unref?.();
    // A signal trade's SL and TGT on the perp, looked at far more often than the loop can poll.
    this.watchTimer ??= setInterval(() => { this.underlyingWatch.tick(); }, UNDERLYING_WATCH_MS);
    this.watchTimer.unref?.();
    // And on the trade itself: every print of the perp is a look, so a level is acted on as it trades, not a tick later.
    this.stopPerpWatch ??= onPerpPrint(() => { this.underlyingWatch.tick(); });
    // The trades that cannot wait for the loop: a working entry, a position without its target yet.
    this.entryTimer ??= setInterval(() => { this.entryWatch.tick(); }, ENTRY_WATCH_MS);
    this.entryTimer.unref?.();
    // A sold option's own stop: the board in memory against every stop once a second, not once a pass -- over the
    // trades read again since one was protected or closed outside the loop.
    this.stopTimer ??= setInterval(() => { this.stopWatch.tick(); void this.rereadWatches(); }, STOP_WATCH_MS);
    this.stopTimer.unref?.();
    // A fill heard on the private socket: its trade polled now (`fill-wake.ts`). Idle unless the socket is in `wake`.
    this.wakeTimer ??= setInterval(() => { this.fillWake.tick(); this.sayWakes(); }, FILL_WAKE_MS);
    this.wakeTimer.unref?.();
    // Every open short's stop and target against the book Delta last listed (`leg-audit.ts`): a trade whose order is
    // not there is polled now, not when the pass comes round to it. Live only: paper's book is the simulator's own.
    this.auditTimer ??= setInterval(() => { if (this.currentMode === 'live') void this.legAudit.look(); }, LEG_AUDIT_MS);
    this.auditTimer.unref?.();
    // The session loss limit (session-loss.ts): a day already stopped stays stopped across a restart; nothing read while
    // it is off or outside every session.
    await this.sessionGuard.restore().catch(() => {});
    this.sessionTimer ??= setInterval(() => { void this.sessionGuard.tick().catch(() => {}); }, SESSION_LOSS_TICK_MS);
    this.sessionTimer.unref?.();
    // The BTC-move exit (move-exit.ts, 22 Nov 2026): looked at every few seconds, memory only; nothing done while it is off.
    this.moveTimer ??= setInterval(() => { void this.moveExit.tick(); }, MOVE_EXIT_TICK_MS);
    this.moveTimer.unref?.();
    await this.store.pruneMtm(Date.now());
    const began = Date.now();
    const recovered = await this.engine.recover(() => this.recheckTurn()).catch(() => []);
    deskLog('info', `Read back ${recovered.length} open trades after the start in ${Math.round((Date.now() - began) / 1000)} s.`, { accountId: this.currentAccountId });
    return recovered;
  }

  private stopped = false;
  /** The turn of one more protected trade to be read back after a start: paced, and waiting while the quota is needed. False: stop. */
  private async recheckTurn(): Promise<boolean> {
    if (this.currentMode !== 'live') return !this.stopped;
    await pause(RECHECK_PACE_MS);
    while (!this.stopped && this.quotaUsedPct() >= RECHECK_QUOTA_PCT) await pause(RECHECK_HOLD_MS);
    return !this.stopped;
  }

  stop() {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.mtmTimer) { clearInterval(this.mtmTimer); this.mtmTimer = null; }
    if (this.watchTimer) { clearInterval(this.watchTimer); this.watchTimer = null; }
    if (this.entryTimer) { clearInterval(this.entryTimer); this.entryTimer = null; }
    if (this.stopTimer) { clearInterval(this.stopTimer); this.stopTimer = null; }
    if (this.wakeTimer) { clearInterval(this.wakeTimer); this.wakeTimer = null; }
    if (this.auditTimer) { clearInterval(this.auditTimer); this.auditTimer = null; }
    if (this.sessionTimer) { clearInterval(this.sessionTimer); this.sessionTimer = null; }
    if (this.moveTimer) { clearInterval(this.moveTimer); this.moveTimer = null; }
    if (this.stopPerpWatch) { this.stopPerpWatch(); this.stopPerpWatch = null; }
    if (this.statusTimer) { clearInterval(this.statusTimer); this.statusTimer = null; }
  }

  private mtmTimer: NodeJS.Timeout | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private entryTimer: NodeJS.Timeout | null = null;
  private stopTimer: NodeJS.Timeout | null = null;
  private wakeTimer: NodeJS.Timeout | null = null;
  private auditTimer: NodeJS.Timeout | null = null;
  private sessionTimer: NodeJS.Timeout | null = null;
  private moveTimer: NodeJS.Timeout | null = null;

  /**
   * The BTC-move exit (move-exit.ts, owner 22 Nov 2026): a sale near the market bought back when BTC runs against it, the
   * session square-off's way -- worst first, a few hands, never two on one contract, the quota gate. Off until set.
   */
  readonly moveExit = new MoveExitWatch({
    setting: () => this.moveExitSetting,
    openTrades: () => this.openTrades(),
    perpNow: () => lastPerp(),
    // Every sample written for the replay (22 Dec 2026): it reads the move exit's own prices, not the minute's average.
    record: (at, price) => { void recordPerpSample(at, price); },
    perpAtMinute: async (minute) => (await perpAtMinutes([minute])).get(minute) ?? null,
    // The slow exit by the minute (14 Dec 2026): the record's minute averages, read together; a minute just finished waits
    // for its average (21 Dec 2026), so every account judges the same figure.
    perpMinutes: (minutes) => perpAverages(minutes),
    // The OI check (14 Dec 2026): read from the desk's own perp record, only while the fast exit has hits.
    oiChange: (at, minutes) => perpOiUsdChangePct(at, minutes),
    held: (r) => this.sayMoveHeld(r),
    close: async (picks, why) => {
      const byId = new Map(picks.map((p) => [p.tradeId, p] as const));
      const done = await this.closeAll(picks.map((p) => p.tradeId), (id) => why(byId.get(id)!), 'worst-first');
      return { closed: done.closed, failed: done.failed };
    },
    said: (r) => this.sayMoveExit(r),
  });

  /** This account's BTC-move exit as kept; off until it is set. */
  get moveExitSetting(): MoveExit {
    return parseMoveExit(accountSetting(this.settings, MOVE_EXIT_KEY, this.currentAccountId));
  }

  /** Change this account's BTC-move exit. Checked first; nothing kept that will not read. */
  async setMoveExit(x: unknown): Promise<{ ok: true; moveExit: MoveExit } | { ok: false; reason: string }> {
    const bad = moveExitProblems(x);
    if (bad.length) return { ok: false, reason: bad.join(' ') };
    // The hours it watches (22 Nov 2026): kept as given, null for all day / to the expiry; its rows by time (30 Nov 2026)
    // in the day's order, none kept without rows.
    const kept: MoveExit = keptMoveExit(x as MoveExit);
    await this.settings.set(accountKey(MOVE_EXIT_KEY, this.currentAccountId), JSON.stringify(kept));
    return { ok: true, moveExit: this.moveExitSetting };
  }

  /** This account's distance rule as kept (strategy/distance-delta.ts); off until it is set. */
  get distanceDeltaSetting(): DistanceDelta {
    return parseDistanceDelta(accountSetting(this.settings, DISTANCE_DELTA_KEY, this.currentAccountId));
  }

  /** Change this account's distance rule. Checked first; nothing kept that will not read. */
  async setDistanceDelta(x: unknown): Promise<{ ok: true; distanceDelta: DistanceDelta } | { ok: false; reason: string }> {
    const bad = distanceDeltaProblems(x);
    if (bad.length) return { ok: false, reason: bad.join(' ') };
    const v = x as DistanceDelta;
    const kept: DistanceDelta = { on: v.on, ref: v.ref, zoneLo: v.zoneLo, zoneHi: v.zoneHi, near: v.near, fall: v.fall, zoneDelta: v.zoneDelta, fallDelta: v.fallDelta };
    await this.settings.set(accountKey(DISTANCE_DELTA_KEY, this.currentAccountId), JSON.stringify(kept));
    return { ok: true, distanceDelta: this.distanceDeltaSetting };
  }

  /** This account's distance skip as kept (strategy/distance-skip.ts, 7 Dec 2026); off until it is set. */
  get distanceSkipSetting(): DistanceSkip {
    return parseDistanceSkip(accountSetting(this.settings, DISTANCE_SKIP_KEY, this.currentAccountId));
  }

  /** Change this account's distance skip. Checked first; nothing kept that will not read. */
  async setDistanceSkip(x: unknown): Promise<{ ok: true; distanceSkip: DistanceSkip } | { ok: false; reason: string }> {
    const bad = distanceSkipProblems(x);
    if (bad.length) return { ok: false, reason: bad.join(' ') };
    await this.settings.set(accountKey(DISTANCE_SKIP_KEY, this.currentAccountId), JSON.stringify(keptDistanceSkip(x as DistanceSkip)));
    return { ok: true, distanceSkip: this.distanceSkipSetting };
  }

  /** This account's 4-hour trend guard as kept (strategy/trend-guard.ts, 12 Dec 2026); off until it is set. */
  get trendGuardSetting(): TrendGuard {
    return parseTrendGuard(accountSetting(this.settings, TREND_GUARD_KEY, this.currentAccountId));
  }

  /** Change this account's 4-hour trend guard. Checked first; nothing kept that will not read. */
  async setTrendGuard(x: unknown): Promise<{ ok: true; trendGuard: TrendGuard } | { ok: false; reason: string }> {
    const bad = trendGuardProblems(x);
    if (bad.length) return { ok: false, reason: bad.join(' ') };
    await this.settings.set(accountKey(TREND_GUARD_KEY, this.currentAccountId), JSON.stringify(keptTrendGuard(x as TrendGuard)));
    return { ok: true, trendGuard: this.trendGuardSetting };
  }

  /** This account's "close stops together" as kept (close-together.ts, 18 Dec 2026); off until it is set. */
  get closeTogetherSetting(): CloseTogether {
    return parseCloseTogether(accountSetting(this.settings, CLOSE_TOGETHER_KEY, this.currentAccountId));
  }

  /** Change this account's "close stops together". Checked first; nothing kept that will not read. */
  async setCloseTogether(x: unknown): Promise<{ ok: true; closeTogether: CloseTogether } | { ok: false; reason: string }> {
    const bad = closeTogetherProblems(x);
    if (bad.length) return { ok: false, reason: bad.join(' ') };
    await this.settings.set(accountKey(CLOSE_TOGETHER_KEY, this.currentAccountId), JSON.stringify(keptCloseTogether(x as CloseTogether)));
    return { ok: true, closeTogether: this.closeTogetherSetting };
  }

  /** This account's wipe-out re-entry skip as kept (strategy/wipe-skip.ts, 12 Dec 2026); off until it is set. */
  get wipeSkipSetting(): WipeSkip {
    return parseWipeSkip(accountSetting(this.settings, WIPE_SKIP_KEY, this.currentAccountId));
  }

  /** Change this account's wipe-out re-entry skip. Checked first; nothing kept that will not read. */
  async setWipeSkip(x: unknown): Promise<{ ok: true; wipeSkip: WipeSkip } | { ok: false; reason: string }> {
    const bad = wipeSkipProblems(x);
    if (bad.length) return { ok: false, reason: bad.join(' ') };
    await this.settings.set(accountKey(WIPE_SKIP_KEY, this.currentAccountId), JSON.stringify(keptWipeSkip(x as WipeSkip)));
    return { ok: true, wipeSkip: this.wipeSkipSetting };
  }

  /** This account's leverage by option price as kept (strategy/leverage-price.ts, 17 Dec 2026); off until it is set. */
  get leveragePriceSetting(): LeverageByPrice {
    return parseLeveragePrice(accountSetting(this.settings, LEVERAGE_PRICE_KEY, this.currentAccountId));
  }

  /** Change this account's leverage by option price. Checked first; nothing kept that will not read. */
  async setLeveragePrice(x: unknown): Promise<{ ok: true; leveragePrice: LeverageByPrice } | { ok: false; reason: string }> {
    const bad = leveragePriceProblems(x);
    if (bad.length) return { ok: false, reason: bad.join(' ') };
    await this.settings.set(accountKey(LEVERAGE_PRICE_KEY, this.currentAccountId), JSON.stringify(keptLeveragePrice(x as LeverageByPrice)));
    return { ok: true, leveragePrice: this.leveragePriceSetting };
  }

  /**
   * The leverage a strategy's sale of this contract goes out at: the contract's own where the account already has a sale on
   * it, else by its price with the rule on, else 200x. `open`: the account's open trades, where the caller has just read them.
   */
  async saleLeverageFor(symbol: string, price: number | null, open?: readonly TradeRecord[]): Promise<ReturnType<typeof saleLeverage>> {
    const held = (open ?? await this.openTrades()).filter((t) => t.plan.symbol === symbol).map((t) => ({ origin: t.plan.origin, leverage: t.plan.leverage }));
    return saleLeverage(this.leveragePriceSetting, price, held);
  }

  /** This account's afternoon flow skip as kept (strategy/flow-skip.ts, 11 Dec 2026); on until it is switched off. */
  get flowSkipSetting(): FlowSkip {
    return parseFlowSkip(accountSetting(this.settings, FLOW_SKIP_KEY, this.currentAccountId));
  }

  /** Change this account's afternoon flow skip. Checked first; nothing kept that will not read. */
  async setFlowSkip(x: unknown): Promise<{ ok: true; flowSkip: FlowSkip } | { ok: false; reason: string }> {
    const bad = flowSkipProblems(x);
    if (bad.length) return { ok: false, reason: bad.join(' ') };
    await this.settings.set(accountKey(FLOW_SKIP_KEY, this.currentAccountId), JSON.stringify(keptFlowSkip(x as FlowSkip)));
    return { ok: true, flowSkip: this.flowSkipSetting };
  }

  /** This account's BTC-level delta as kept (strategy/btc-level-delta.ts, 11 Dec 2026); off until it is set. */
  get btcLevelDeltaSetting(): BtcLevelDelta {
    return parseBtcLevelDelta(accountSetting(this.settings, BTC_LEVEL_DELTA_KEY, this.currentAccountId));
  }

  /** Change this account's BTC-level delta. Checked first; nothing kept that will not read. */
  async setBtcLevelDelta(x: unknown): Promise<{ ok: true; btcLevelDelta: BtcLevelDelta } | { ok: false; reason: string }> {
    const bad = btcLevelDeltaProblems(x);
    if (bad.length) return { ok: false, reason: bad.join(' ') };
    await this.settings.set(accountKey(BTC_LEVEL_DELTA_KEY, this.currentAccountId), JSON.stringify(keptBtcLevelDelta(x as BtcLevelDelta)));
    return { ok: true, btcLevelDelta: this.btcLevelDeltaSetting };
  }

  /**
   * This account's desk as the burst buy's live rows use it (trading/burst-buy.ts, 15 Dec 2026): a row bought at a limit
   * (`origin: 'burst'`, the engine's one buy; nothing put behind it), sold at the market by the desk's close, and read back.
   */
  get burstDesk(): BurstDesk {
    return {
      place: async (x) => {
        const r = await this.place({
          symbol: x.symbol, optionSide: x.side, strike: x.strike, expiryTs: x.expiryTs, lots: x.lots, action: 'buy', origin: 'burst', strategyName: x.name,
          limitPrice: x.limitPrice, timeoutMs: BURST_FILL_MS, marketFallback: false, takeProfitPrice: null, stopPrice: null,
          ...(x.capPrice !== undefined ? { followCap: x.capPrice, followSlip: x.slip ?? BURST_SLIP } : {}),
        });
        if (r.ok) return { ok: true, tradeId: r.state.tradeId };
        const failures = r.precheck.ok ? [] : r.precheck.failures;
        return { ok: false, why: failures.map((f) => f.message).join(' ') || r.state.note || 'refused' };
      },
      close: (tradeId, why) => this.close(tradeId, undefined, why),
      trade: async (tradeId) => {
        const rec = await this.store.get(tradeId);
        if (!rec) return null;
        const t = rec.state;
        return { position: t.position, entrySize: t.entrySize, entryAvgPrice: t.entryAvgPrice, exitSize: t.exitSize, exitAvgPrice: t.exitAvgPrice, done: isDone(t), note: t.note };
      },
    };
  }

  /**
   * This account's desk as the burst sell's live sales use it (trading/burst-sell.ts, 17 Dec 2026): sold at a limit at its
   * own leverage (`origin: 'burst-sell'`), the desk's ordinary gates over it -- the margin, the session loss limit, the
   * short cap -- and its stop at Delta from the fill, following it, held inside the close-out (`stopMaxPoints`); the stop
   * moved down as the rule has it; closed by the desk's close; and read back.
   */
  get burstSellDesk(): BurstSellDesk {
    return {
      place: async (x) => {
        const r = await this.place({
          symbol: x.symbol, optionSide: x.side, strike: x.strike, expiryTs: x.expiryTs, lots: x.lots, action: 'sell', origin: 'burst-sell', strategyName: x.name,
          leverage: x.leverage, limitPrice: x.limitPrice, timeoutMs: BURST_FILL_MS, marketFallback: false,
          stopLossPct: x.stopPct / 100, ...(x.stopMaxPoints !== null ? { stopMaxPoints: x.stopMaxPoints } : {}),
          ...(x.targetPct !== null ? { takeProfitPct: x.targetPct / 100 } : {}),
        });
        if (r.ok) return { ok: true, tradeId: r.state.tradeId };
        const failures = r.precheck.ok ? [] : r.precheck.failures;
        return { ok: false, why: failures.map((f) => f.message).join(' ') || r.state.note || 'refused' };
      },
      close: (tradeId, why) => this.close(tradeId, undefined, why),
      // To a price, under the one sold too (at cost, then trailed): the engine's own move, not the ticket's (`updateExits`
      // refuses a stop at or under the entry, which on an order typed by hand is a mistake).
      moveStop: (tradeId, price) => this.engine.updateProtection(tradeId, { stopPrice: price }),
      trade: async (tradeId) => {
        const rec = await this.store.get(tradeId);
        if (!rec) return null;
        const t = rec.state;
        return {
          position: t.position, entrySize: t.entrySize, entryAvgPrice: t.entryAvgPrice, exitSize: t.exitSize, exitAvgPrice: t.exitAvgPrice, done: isDone(t), note: t.note,
          stopPrice: rec.plan.stopPrice, closing: t.phase === 'exit_pending' || !!t.closing, winner: t.exitWinner ?? null,
        };
      },
    };
  }

  /**
   * The burst buy as kept (strategy/burst-buy.ts, 15 Dec 2026): one setting for the whole desk (owner, 15 Dec 2026:
   * "acocunt wise vaikatha"), every account following it with the rows' lots. Until it is saved that way, this account's
   * own as kept before; off until it is set.
   */
  get burstBuySetting(): BurstBuy {
    const id = this.currentAccountId;
    return parseBurstBuy(this.settings.get(BURST_BUY_KEY) ?? (id === null ? null : this.settings.get(accountKey(BURST_BUY_KEY, id))));
  }
  /**
   * Keep a new burst buy setting for the whole desk, after checking it. One rule since 17 Dec 2026 (owner: "rule 1 rul2 remove
   * keep build alone buy burst"): the second rule's key (`signal_burst_buy_2`) is no longer read or written.
   */
  async setBurstBuy(x: unknown): Promise<{ ok: true; burstBuy: BurstBuy; applied: number } | { ok: false; reason: string }> {
    const bad = burstBuyProblems(x);
    if (bad.length) return { ok: false, reason: bad.join(' ') };
    await this.settings.set(BURST_BUY_KEY, JSON.stringify(keptBurstBuy(x as BurstBuy)));
    // The buys still open take the new exits at once (24 Dec 2026): stop, target, time held and trail, by their row.
    const applied = await applyExitsToOpen(this.burstBuySetting).catch(() => 0);
    return { ok: true, burstBuy: this.burstBuySetting, applied };
  }

  /** The burst sell as kept (strategy/burst-sell.ts, 17 Dec 2026): one setting for the whole desk, paper or live; off until set. */
  get burstSellSetting(): BurstSell {
    return parseBurstSell(this.settings.get(BURST_SELL_KEY));
  }
  async setBurstSell(x: unknown): Promise<{ ok: true; burstSell: BurstSell } | { ok: false; reason: string }> {
    const bad = burstSellProblems(x);
    if (bad.length) return { ok: false, reason: bad.join(' ') };
    await this.settings.set(BURST_SELL_KEY, JSON.stringify(keptBurstSell(x as BurstSell)));
    return { ok: true, burstSell: this.burstSellSetting };
  }

  /** This account's weekend delta as kept (strategy/weekend-delta.ts, 14 Dec 2026); off until it is set. */
  get weekendDeltaSetting(): WeekendDelta {
    return parseWeekendDelta(accountSetting(this.settings, WEEKEND_DELTA_KEY, this.currentAccountId));
  }

  /** Change this account's weekend delta. Checked first; nothing kept that will not read. */
  async setWeekendDelta(x: unknown): Promise<{ ok: true; weekendDelta: WeekendDelta } | { ok: false; reason: string }> {
    const bad = weekendDeltaProblems(x);
    if (bad.length) return { ok: false, reason: bad.join(' ') };
    await this.settings.set(accountKey(WEEKEND_DELTA_KEY, this.currentAccountId), JSON.stringify(keptWeekendDelta(x as WeekendDelta)));
    return { ok: true, weekendDelta: this.weekendDeltaSetting };
  }

  /** This account's lots by the day of the week as kept (strategy/weekday-lots.ts, 21 Dec 2026); off until it is set. */
  get weekdayLotsSetting(): WeekdayLots {
    return parseWeekdayLots(accountSetting(this.settings, WEEKDAY_LOTS_KEY, this.currentAccountId));
  }

  /** Change this account's lots by the day of the week. Checked first; nothing kept that will not read. */
  async setWeekdayLots(x: unknown): Promise<{ ok: true; weekdayLots: WeekdayLots } | { ok: false; reason: string }> {
    const bad = weekdayLotsProblems(x);
    if (bad.length) return { ok: false, reason: bad.join(' ') };
    await this.settings.set(accountKey(WEEKDAY_LOTS_KEY, this.currentAccountId), JSON.stringify(keptWeekdayLots(x as WeekdayLots)));
    return { ok: true, weekdayLots: this.weekdayLotsSetting };
  }

  /** This account's sell burst lots as kept (strategy/cluster-lots.ts, 21 Dec 2026); off until it is set. */
  get clusterLotsSetting(): ClusterLots {
    return parseClusterLots(accountSetting(this.settings, CLUSTER_LOTS_KEY, this.currentAccountId));
  }

  /** Change this account's sell burst lots. Checked first; nothing kept that will not read. */
  async setClusterLots(x: unknown): Promise<{ ok: true; clusterLots: ClusterLots } | { ok: false; reason: string }> {
    const bad = clusterLotsProblems(x);
    if (bad.length) return { ok: false, reason: bad.join(' ') };
    await this.settings.set(accountKey(CLUSTER_LOTS_KEY, this.currentAccountId), JSON.stringify(keptClusterLots(x as ClusterLots)));
    return { ok: true, clusterLots: this.clusterLotsSetting };
  }

  /** The lots this account's enabled signal strategies are set to, on average; null with none, or not read. */
  async strategyLots(): Promise<number | null> {
    return this.store.configuredLots(this.currentAccountId).catch(() => null);
  }

  /** The OI check letting the fast exit's hits go (14 Dec 2026): the log only, once a minute at most. */
  private sayMoveHeld(r: { picks: MovePick[]; oiChangePct: number; s: MoveExit; at: number }): void {
    const sides = [...new Set(r.picks.map((p) => p.side))].join(' and ');
    deskLog('info', `BTC-move exit held: OI +${r.oiChangePct.toFixed(2)}% in ${r.s.oiSkip?.minutes ?? 30} min (over ${r.s.oiSkip?.pct ?? 0}%) -- ${r.picks.length} ${sides} sales left to their own stops.`,
      { moveExit: 'held', accountId: this.currentAccountId, picks: r.picks.length, oiChangePct: r.oiChangePct });
  }

  /** A BTC-move exit, said: the log, the error page, the phone. */
  private sayMoveExit(r: { picks: MovePick[]; closed: number; failed: number; s: MoveExit; at: number }): void {
    const sides = [...new Set(r.picks.map((p) => p.side))].join(' and ');
    const move = r.picks[0]!.movePct;
    const hours = r.s.from || r.s.to ? ` (watching ${r.s.from ?? 'all night'} – ${r.s.to ?? '17:30'})` : '';
    const message = `BTC-move exit${r.picks.some((p) => p.slow) ? ' (slow)' : ''}: BTC ${move >= 0 ? '+' : ''}${move.toFixed(2)}% in ${r.s.minutes} min -- ${r.closed} of ${r.picks.length} ${sides} sales within ${r.s.nearPct}% of BTC bought back${r.failed ? `, ${r.failed} failed` : ''}${hours}.`;
    deskLog('warn', message, { moveExit: 'closed', accountId: this.currentAccountId, picks: r.picks, closed: r.closed, failed: r.failed, setting: r.s });
    noteError({ source: 'trading', level: 'warn', where: 'move-exit', message, context: { accountId: this.currentAccountId, closed: r.closed, failed: r.failed, setting: r.s } });
    if (this.notifier && this.alertsOn) this.notifier.notify(moveExitAlert(r, this.alertContext()));
  }
  private stopPerpWatch: (() => void) | null = null;

  /**
   * The session loss limit on this account (session-loss.ts, 4 Nov 2026): its sessions read from the settings each
   * look, the day's net valued on the live board, and at the limit the account squared off (`closeAll`).
   */
  readonly sessionGuard = new SessionLossGuard({
    now: () => Date.now(),
    rule: () => this.sessionLossSetting,
    // What a limit in per cent is of: max open × the margin one position takes -- never the wallet, which may hold more.
    pctBaseUsd: async () => (await this.sessionPctBase(true)).totalUsd,
    // Worked out again by hand: as a session's start would, from the lots the strategies trade now (20 Nov 2026).
    pctModelUsd: async () => (await this.sessionPctBase(false, true)).totalUsd,
    recomputed: (r) => this.sayRecompute(r),
    netUsd: () => this.netTodayOnBoard(),
    // The sales' own day (16 Dec 2026): the limit does not count the buys, here nor in `netTodayOnBoard`.
    netUsdAt: (at) => this.store.mtmNetAt(istDate(at), at, this.currentAccountId, true),
    // Its own words (22 Nov 2026), so the history can say "Session limit" apart from a "Close all" by hand.
    // The trade losing most first (22 Nov 2026, `worst-first.ts`): the positions doing the damage go in the first seconds.
    // Sales only (16 Dec 2026): the buys are not counted by the limit, so not closed by it either.
    squareOff: (only) => this.closeAll(only, 'session limit square off', 'worst-first', undefined, true),
    // The session's limit kept beside the setting, so a restart in the session reads it back (gap #2, 7 Nov 2026).
    fixedLimit: {
      get: async (key) => {
        try { const v = JSON.parse(accountSetting(this.settings, SESSION_FIXED_KEY, this.currentAccountId) ?? 'null') as { key?: string; limitInr?: number } | null; return v?.key === key && Number.isFinite(v.limitInr) ? v.limitInr! : null; } catch { return null; }
      },
      set: async (key, limitInr) => { await this.settings.set(accountKey(SESSION_FIXED_KEY, this.currentAccountId), JSON.stringify({ key, limitInr })); },
    },
    retried: (left, tries) => noteError({
      source: 'trading', level: 'warn', where: 'session-loss/square-off',
      message: left > 0 ? 'Session square-off: positions still open, trying again.' : 'Session square-off: the account is flat.',
      context: { accountId: this.currentAccountId, left, tries },
    }),
    record: (h) => this.store.addSessionLossHit(h, this.currentAccountId),
    hitsOn: (day) => this.store.sessionLossHitsOn(day, this.currentAccountId),
    said: (h) => this.sayHit(h),
    // The board's age over the positions held, for the short hold far over the line (22 Nov 2026): memory only.
    quoteAgeMs: () => this.oldestQuoteAgeMs(),
    warned: (w) => this.sayNear('warn', w),
    entriesPaused: (p) => this.sayNear(p.on ? 'pause' : 'resume', p, p.first),
    // The early square-off (22 Nov 2026): the worst share of the positions, once a session, at its line.
    trim: (share) => this.trimWorst(share),
    trimmed: (t) => this.sayTrim(t),
  });

  /** An early square-off, said: the log, the error page, the phone. */
  private sayTrim(t: SessionTrim): void {
    const rs = (x: number) => `₹${Math.round(x).toLocaleString('en-IN')}`;
    const message = `Session ${t.from}–${t.to}: early square-off at ${Math.floor(t.pct)}% of the limit (${rs(t.lossInr)} of ${rs(t.limitInr)}) -- `
      + `the worst ${t.share}%: ${t.closed} of ${t.held} positions closed${t.failed ? `, ${t.failed} failed` : ''}.${t.report ? ` ${t.report}` : ''}`;
    deskLog('warn', message, { sessionLoss: 'trim', accountId: this.currentAccountId, ...t });
    noteError({ source: 'trading', level: 'warn', where: 'session-loss/early', message, context: { accountId: this.currentAccountId, ...t } });
    if (this.notifier && this.alertsOn) this.notifier.notify(sessionTrimAlert(t, this.alertContext()));
  }

  /** The oldest board quote among the open positions, in ms; null when one has none (`cachedQuote`, never a call). */
  private async oldestQuoteAgeMs(now = Date.now()): Promise<number | null> {
    let oldest = 0;
    for (const rec of await this.openTrades()) {
      if (rec.state.position === 0) continue;
      const q = cachedQuote(rec.state.symbol);
      if (!q || !(q.ts > 0)) return null;
      oldest = Math.max(oldest, now - q.ts);
    }
    return oldest;
  }

  /**
   * Near a session's limit, said (22 Nov 2026): at `WARN_AT_PCT` once a session, on the phone and in the log; new entries
   * held (`pauseAt`) -- the first time a session on the phone, every time in the log -- and let go, in the log.
   */
  private sayNear(kind: 'warn' | 'pause' | 'resume', n: SessionNear, first = true): void {
    const rs = (x: number) => `₹${Math.round(x).toLocaleString('en-IN')}`;
    const pauseAt = this.sessionLossSetting.pauseAt ?? null;
    const message = kind === 'warn'
      ? `Session ${n.from}–${n.to}: lost ${rs(n.lossInr)} of its ${rs(n.limitInr)} limit (${Math.floor(n.pct)}%).`
      : kind === 'pause'
        ? `Session ${n.from}–${n.to}: new entries paused at ${Math.floor(n.pct)}% of the limit (${rs(n.lossInr)} of ${rs(n.limitInr)}).`
        : `Session ${n.from}–${n.to}: new entries back on, the loss at ${Math.floor(n.pct)}% of the limit.`;
    deskLog('warn', message, { sessionLoss: kind, accountId: this.currentAccountId, ...n });
    if (!this.notifier || !this.alertsOn) return;
    if (kind === 'warn') this.notifier.notify(sessionWarnAlert(n, this.alertContext()));
    else if (kind === 'pause' && first && pauseAt !== null) this.notifier.notify(sessionPauseAlert(n, pauseAt, pauseAt - PAUSE_RESUME_GAP_PCT, this.alertContext()));
  }

  /** This account's sessions as kept; off with none until they are set. */
  get sessionLossSetting(): SessionLoss {
    return parseSessionLoss(accountSetting(this.settings, SESSION_LOSS_KEY, this.currentAccountId));
  }

  /** Change this account's sessions. Checked first; nothing kept that will not read. */
  async setSessionLoss(x: unknown): Promise<{ ok: true; sessionLoss: SessionLoss } | { ok: false; reason: string }> {
    const bad = sessionLossProblems(x);
    if (bad.length) return { ok: false, reason: bad.join(' ') };
    const v = x as SessionLoss;
    const kept: SessionLoss = {
      on: v.on, sessions: v.sessions.map((s) => ({ from: s.from, to: s.to, limit: s.limit, unit: s.unit })),
      // The near-limit pause (22 Nov 2026): kept only as a number; null or absent is off.
      ...(typeof v.pauseAt === 'number' ? { pauseAt: v.pauseAt } : {}),
      // The early square-off (22 Nov 2026): kept only as its two numbers; null or absent is off.
      ...(v.soft && typeof v.soft === 'object' ? { soft: { at: v.soft.at, share: v.soft.share } } : {}),
    };
    // In a session the line only goes up (owner, 21 Nov 2026): a save that would lower it is refused, in words.
    const lowers = await this.sessionGuard.wouldLower(kept).catch(() => null);
    if (lowers) return { ok: false, reason: lowers };
    await this.settings.set(accountKey(SESSION_LOSS_KEY, this.currentAccountId), JSON.stringify(kept));
    return { ok: true, sessionLoss: this.sessionLossSetting };
  }

  /**
   * What a session limit in per cent is of, now (owner, 4 Nov 2026: "max open 200 is about ₹8,000; the % of that, not the
   * wallet -- it may hold extra money", then "'At most open', not max open"): this account's "At most open" -- the cap
   * over all its strategies on the Strategy screen (`signal_max_open`), not a strategy's own -- times the margin one
   * position takes.
   * That margin is Delta's own -- its margin in use over the positions open -- while ten or more are open to measure it
   * by; else the desk's model at its leverage (`fundsRequiredPerContract`, BTC at its last price) times the lots the
   * account's enabled signal strategies are set to (7 Nov 2026; until then the lots of its recent trades, which kept a
   * move to 2 lots at the 1-lot limit until 100 trades had gone at 2), or with none set, those of its recent trades. `fresh` reads Delta's
   * wallet first (once a session); the card reads what the status last read. Null: no max open set, or nothing to price by.
   */
  /** `modelOnly` (20 Nov 2026): the desk's model × the lots configured, never Delta's measured margin -- a session start's figure. */
  async sessionPctBase(fresh = false, modelOnly = false): Promise<{ maxOpen: number; perPositionUsd: number | null; source: 'delta' | 'model' | null; totalUsd: number | null }> {
    if (fresh) await this.balance().catch(() => null);
    const maxOpen = globalMaxOpenOf(accountSetting(this.settings, GLOBAL_MAX_OPEN_KEY, this.currentAccountId));
    const holding = modelOnly ? 0 : (await this.openTrades()).filter((r) => r.state.position !== 0).length;
    const measured = holding >= 10 && (this.lastMarginUsedUsd ?? 0) > 0 ? this.lastMarginUsedUsd! / holding : null;
    const spot = this.currentSpot();
    // The model is a contract's margin: times the lots this account's strategies trade, so 2-lot strategies count twice --
    // or the day's own, where the weekday lots are on (21 Dec 2026).
    const lots = measured !== null ? 1
      : weekdayLotsAt(this.weekdayLotsSetting, Date.now())?.lots ?? (await this.store.configuredLots(this.currentAccountId).catch(() => null)) ?? await this.store.recentAvgLots(this.currentAccountId).catch(() => 1);
    const model = spot && spot > 0 ? fundsRequiredPerContract({ spot, premium: 0, leverage: DEFAULT_LEVERAGE }) * lots : null;
    const perPositionUsd = measured ?? model;
    return {
      maxOpen, perPositionUsd, source: measured !== null ? 'delta' : model !== null ? 'model' : null,
      totalUsd: maxOpen > 0 && perPositionUsd !== null ? maxOpen * perPositionUsd : null,
    };
  }

  /** The session limit now, and its last square-offs: what the card shows. */
  async sessionLossView(): Promise<{ setting: SessionLoss; now: SessionLossNow; blocked: string | null; hits: SessionHit[]; pctBase: Awaited<ReturnType<TradingService['sessionPctBase']>>; buys: { n: number; netInr: number } | null }> {
    return {
      // The base as the line is worked out (21 Nov 2026: the model × the lots set), so the card's "≈ ₹" is the line to be.
      setting: this.sessionLossSetting, now: this.sessionGuard.status(), blocked: this.sessionGuard.entryBlock(), pctBase: await this.sessionPctBase(false, true),
      hits: await this.store.sessionLossHits(this.currentAccountId, 20),
      buys: await this.buysTodayOnBoard().catch(() => null),
    };
  }

  /**
   * The day's buys (the burst buys) on their own, the session limit leaves out (16 Dec 2026): how many, and their net in
   * rupees -- booked, open at the bid as if sold now, less charges. Null with none today. What the card shows beside the
   * session's loss, so the figure it counts and the one it does not are both in sight.
   */
  private async buysTodayOnBoard(now = Date.now()): Promise<{ n: number; netInr: number } | null> {
    const dayStart = startOfDayIst(now);
    const b = await this.store.buysSince(dayStart, this.currentAccountId, this.currentSpot());
    if (b.n === 0) return null;
    let openUsd = 0;
    for (const rec of await this.openTrades()) {
      if (!isBuyRecord(rec) || rec.state.position === 0) continue;
      const q = cachedQuote(rec.state.symbol) ?? await this.quoteForDisplay(rec.state.symbol, now);
      const px = closePriceOf(rec.state.position, q, q?.mark ?? midOf(q?.bid ?? null, q?.ask ?? null));
      openUsd += (unrealisedPnlUsd({
        entryPrice: rec.state.entryAvgPrice, markPrice: px,
        size: rec.state.position, contractValue: rec.state.contractValue, long: true,
      }) ?? 0) - this.toCloseUsd(rec, px);
    }
    return { n: b.n, netInr: (b.realisedUsd - b.chargesUsd + openUsd) * USDINR };
  }

  /**
   * The session loss limit's figure: "Net today" as the header has it -- booked, open, less charges (`todayFigures`) --
   * without the day's buys (the burst buys, bought to open; 16 Dec 2026, owner: "session loss limit la not include buy
   * trades"): the sales' own day. The open trades are priced on the live board in memory, not asked of Delta: read every
   * few seconds while a session is on, it must cost nothing. A contract the board does not have is asked for as the
   * screen asks.
   */
  private async netTodayOnBoard(now = Date.now()): Promise<number> {
    const dayStart = startOfDayIst(now);
    const spot = this.currentSpot();
    const [booked, buys] = await Promise.all([
      this.store.realisedBreakdownSince(dayStart, this.currentAccountId), this.store.buysSince(dayStart, this.currentAccountId, spot),
    ]);
    let unrealisedUsd = 0, toCloseUsd = 0;
    for (const rec of await this.openTrades()) {
      if (isBuyRecord(rec)) continue;
      const q = cachedQuote(rec.state.symbol) ?? await this.quoteForDisplay(rec.state.symbol, now);
      const px = closePriceOf(rec.state.position, q, q?.mark ?? midOf(q?.bid ?? null, q?.ask ?? null));
      unrealisedUsd += unrealisedPnlUsd({
        entryPrice: rec.state.entryAvgPrice, markPrice: px,
        size: rec.state.position, contractValue: rec.state.contractValue, long: rec.state.position > 0,
      }) ?? 0;
      toCloseUsd += this.toCloseUsd(rec, px);
    }
    const chargesUsd = await this.store.chargesSince(dayStart, this.currentAccountId, spot) - buys.chargesUsd + toCloseUsd;
    return booked.realisedUsd - buys.realisedUsd + unrealisedUsd - chargesUsd;
  }

  /** What closing an open trade at `price` would pay Delta: its fee and GST on that fill (`fillChargesUsd`). */
  private toCloseUsd(rec: TradeRecord, price: number | null): number {
    if (price === null || rec.state.position === 0) return 0;
    return fillChargesUsd({ price, contracts: rec.state.position, contractValue: rec.state.contractValue, spot: this.currentSpot() }).totalUsd;
  }

  /** A square-off by the session limit, said: the log, the error page, the phone. */
  /** "NO STOP-LOSS" for several trades in the same few seconds, as one message (`no-stop-batch.ts`, 21 Nov 2026). */
  private readonly noStops = new NoStopBatch<TradePlan>({
    notify: (a) => { if (this.notifier && this.alertsOn) this.notifier.notify(a); },
    many: (items, at) => noStopBatchAlert(this.alertContext(), items, at),
  });

  private sayRecompute(r: Extract<RecomputeAnswer, { ok: true }>): void {
    const at = Date.now();
    const rs = (n: number | null) => (n === null ? 'none' : `₹${Math.round(n).toLocaleString('en-IN')}`);
    const message = `Session loss limit ${r.from}–${r.to} worked out again by hand: ${rs(r.beforeInr)} -> ${rs(r.afterInr)} (${r.limit}% with the lots traded now; lost so far ${rs(Math.max(0, r.lossInr))}).`;
    deskLog('info', message, { sessionLoss: 'recomputed', accountId: this.currentAccountId, ...r });
    if (this.notifier && this.alertsOn) this.notifier.notify(sessionRecomputeAlert({ ...r, at }, this.alertContext()));
  }

  /** The session's limit as `recompute` would make it now (`apply` false), or made so (`apply` true): see `SessionLossGuard`. */
  sessionLossRecompute(apply: boolean): Promise<RecomputeAnswer> {
    return apply ? this.sessionGuard.recompute() : this.sessionGuard.recomputePreview();
  }

  private sayHit(h: SessionHit): void {
    const message = `Session loss limit ${h.from}–${h.to}: lost ₹${Math.round(h.lossInr).toLocaleString('en-IN')} of ₹${Math.round(h.limitInr).toLocaleString('en-IN')} -- squared off (${h.closed} closed, ${h.cancelled} entries pulled${h.failed ? `, ${h.failed} failed` : ''}); no new entry today.`;
    deskLog('warn', message, { sessionLoss: 'hit', accountId: this.currentAccountId, ...h });
    noteError({ source: 'trading', level: 'warn', where: 'session-loss', message, context: { accountId: this.currentAccountId, ...h } });
    if (this.notifier && this.alertsOn) this.notifier.notify(sessionLossAlert(h, this.alertContext()));
  }

  /**
   * The urgent trades (`entry-watch.ts`): a working entry and a position
   * without its target yet, polled four times a second on their own instead of
   * waiting their turn in the loop. When one settles, the SL and TGT watch
   * reads the open trades again, so its levels are armed at once.
   */
  readonly entryWatch = new EntryWatch({
    poll: (tradeId) => this.engine.poll(tradeId),
    quotaUsedPct: () => this.quotaUsedPct(),
    onSettled: () => this.watchesStale(),
  });

  /**
   * A fill heard on Delta's private socket wakes its trade's poll at once (`fill-wake.ts`, `DELTA_PRIVATE_WS=wake`,
   * 11 Nov 2026): the stop and target go on behind a filled entry, and the stop behind a filled target comes off,
   * without waiting up to a whole pass for the trade's turn. The poll is the loop's own; REST is still the record.
   */
  readonly fillWake = new FillWake({
    poll: (tradeId) => this.engine.poll(tradeId),
    quotaUsedPct: () => this.quotaUsedPct(),
    onSettled: () => this.watchesStale(),
  });

  /**
   * The book Delta last listed against every open short's stop and target, every `LEG_AUDIT_MS` (`leg-audit.ts`,
   * 13 Nov 2026): a trade whose order is not on it is woken through the fill wake -- the same poll a cancel heard on the
   * socket gets, paced the same way -- and that poll puts back what is missing. Nothing read beyond the shared book.
   */
  readonly legAudit = new LegAudit({
    book: () => (this.exchange.getRestingBook ? this.exchange.getRestingBook() : Promise.resolve(null)),
    open: () => this.openTrades(),
    wake: (tradeId) => { this.fillWake.nudge(tradeId); },
    quotaUsedPct: () => this.quotaUsedPct(),
  });

  /**
   * What the private socket heard on this account (index.ts, `wake` only): handed to the wake while this desk is
   * running and live. On paper the venue is the simulator, and the socket's orders are none of its trades.
   */
  hearOrder(e: HeardOrder): boolean {
    if (this.currentMode !== 'live' || !this.wakeTimer) return false;
    return this.fillWake.hear(e);
  }

  /**
   * A trade protected, or closed, outside the loop -- by the entry watch or a wake: the perp watch reads the open trades
   * again now, and the option stop watch at its next look (`rereadWatches`). Until 11 Nov 2026 the stop watch had only
   * the loop's read, so with 300 open a new trade's stop was judged by the desk only up to fifteen minutes after its
   * entry (the stop at Delta, further out, rested all the while).
   */
  private watchesStale(): void {
    this.underlyingWatch.stale();
    this.watchesOwed = true;
  }
  private watchesOwed = false;
  private watchesReading = false;
  private watchesReadAt = Number.NEGATIVE_INFINITY;

  /** The stop watch's trades read again, when owed: at most every `WATCH_REREAD_MS`, one read at a time. Never throws. */
  private async rereadWatches(now = Date.now()): Promise<void> {
    if (!this.watchesOwed || this.watchesReading || now - this.watchesReadAt < WATCH_REREAD_MS) return;
    this.watchesOwed = false;
    this.watchesReading = true;
    this.watchesReadAt = now;
    try {
      this.stopWatch.note(stopWatchedOf(await this.store.open()));
    } catch {
      this.watchesOwed = true;                      // the loop's read still comes; this tries again first
    } finally {
      this.watchesReading = false;
    }
  }

  /** The wakes, said in the log every `WAKE_SUMMARY_MS` while anything was heard (and the metrics route has them always). */
  private sayWakes(now = Date.now()): void {
    if (now - this.wakesSaidAt < WAKE_SUMMARY_MS) return;
    const m = this.fillWake.metrics();
    if (m.counts.heard === this.wakesSaidHeard) return;
    this.wakesSaidAt = now;
    this.wakesSaidHeard = m.counts.heard;
    const c = m.counts, t = m.heardToSettledMs;
    deskLog('info', `fill wake, account ${this.currentAccountId ?? '-'}: ${c.heard} heard (${c.notOurs} not the desk's), ${c.polls} polls, `
      + `${c.settled} settled (${c.firstPoll} on the first poll, heard to done ${t.p50 ?? '-'} ms median, ${t.p95 ?? '-'} ms p95), `
      + `${c.retries} retries, ${c.unconfirmed} left to the loop, ${c.stale} stale, ${c.quotaWaits} quota waits, ${c.failed} failed`,
    { fillWake: m, accountId: this.currentAccountId });
  }
  private wakesSaidAt = 0;
  private wakesSaidHeard = 0;

  /**
   * The fast watch on the sold options' own stops (`stop-watch.ts`): the offers the desk holds in memory against
   * every open short's stop, once a second; a trade at its stop is handed to the engine's own check at once and
   * every few seconds while it stays there, instead of waiting its turn in the loop. The loop below still
   * judges the same stops on every pass.
   */
  readonly stopWatch = new OptionStopWatch({
    asks: cachedAsks,
    check: (symbol, tradeIds) => this.engine.checkStops(symbol, tradeIds),
    quotaUsedPct: () => this.quotaUsedPct(),
    // Said where the errors go, once an episode: a stop the watch could not look at is a stop left to the loop.
    // And each episode, start and end, to the server log (22 Oct 2026): the error row folds them into one.
    onStandDown: (why) => {
      const message = why.kind === 'board'
        ? 'Stop watch stood down: the ticker board is not fresh, so stops are judged by the loop alone until it is.'
        : 'Stop watch stood down: Delta\'s call quota is nearly used, so stops at their level (not yet a run) wait for the loop.';
      noteError({ source: 'trading', level: 'warn', where: 'stop-watch', message, context: { ...why } });
      deskLog('warn', message, { stopWatch: 'down', accountId: this.accountId, ...why });
    },
    onStandUp: (was) => deskLog('info', `Stop watch working again after ${(was.forMs / 1000).toFixed(1)} s stood down (${was.kind === 'board' ? 'ticker board not fresh' : 'quota'}).`, {
      stopWatch: 'up', accountId: this.accountId, kind: was.kind, since: was.since, forMs: was.forMs,
    }),
  });

  /**
   * The fast watch on the signal trades' perp levels (`underlying-watch.ts`):
   * the perp's last trade off the tape against every open trade's SL and TGT,
   * ten times a second, and the engine's own exit for whichever is through.
   * The loop below still judges the same levels on every pass.
   */
  readonly underlyingWatch = new UnderlyingWatch({
    open: async () => watchedOf(await this.store.open()),
    price: () => lastPerp(),
    exit: (tradeId, seen) => this.engine.exitOnUnderlying(tradeId, seen),
  });

  /**
   * The premium floor the best-pick card cuts its pool at. Remembered in the
   * journal (`best_trade_min_premium`), so it survives a deploy.
   *
   * The card is all that is left of the best pick: its phone alert and its
   * automatic trade were removed on 4 Oct 2026 -- both had been off since the
   * signal strategies took over, and a watcher that read the whole board every
   * minute to decide to do nothing was load for no purpose.
   */
  get bestTradeMinPremiumUsd(): number {
    const v = Number(this.settings.get('best_trade_min_premium'));
    return Number.isFinite(v) && v > 0 ? v : BEST_TRADE_MIN_PREMIUM_USD;
  }

  /**
   * The day so far, in one place: booked, still open, and Delta's charges on
   * every fill since the day began. `netUsd` is what the day has actually made
   * if it closed right now.
   *
   * One computation, read by the status route for the header and written down
   * by the sampler for the line -- so the number on the header and the last
   * point on the graph can never be two different numbers.
   */
  async todayFigures(now = Date.now(), open?: readonly TradeRecord[]): Promise<Omit<MtmSample, 'at' | 'day'> & { lossUsd: number; profitUsd: number; salesNetUsd: number }> {
    const dayStart = startOfDayIst(now);
    // The account the desk is on: "today" on the screen and in the day's line is that account's day.
    const breakdown = await this.store.realisedBreakdownSince(dayStart, this.currentAccountId);
    const realisedUsd = breakdown.realisedUsd;
    const lossUsd = breakdown.lossUsd;
    const profitUsd = breakdown.profitUsd;
    const positions = await this.positionsForDisplay(now);
    let unrealisedUsd = 0, toCloseUsd = 0;
    // The buys' share of the open and of closing it (16 Dec 2026): taken off for the sales' own day (`salesNetUsd`).
    let buysOpenUsd = 0;
    // The caller's own list when it has just read one (the status, the sampler): the same trades, not read twice.
    for (const rec of open ?? await this.openTrades()) {
      const live = positions.find((p) => p.symbol === rec.state.symbol) ?? null;
      const quote = await this.quoteForDisplay(rec.state.symbol, now);
      // If closed now (5 Nov 2026): bought back at the ask, a long sold at the bid; the mark only with that side unquoted.
      const px = closePriceOf(rec.state.position, quote, live?.markPrice ?? quote?.mark ?? midOf(quote?.bid ?? null, quote?.ask ?? null));
      const pnl = unrealisedPnlUsd({
        // This trade's own contracts, never Delta's row for the symbol: two trades may hold one contract
        // (decision 0011), and each counted both -- "Net today" disagreed with the Open P&L above it (2 Oct 2026).
        entryPrice: rec.state.entryAvgPrice, markPrice: px,
        size: rec.state.position, contractValue: rec.state.contractValue, long: rec.state.position > 0,
      }) ?? 0;
      const toClose = this.toCloseUsd(rec, px);
      unrealisedUsd += pnl;
      toCloseUsd += toClose;
      if (isBuyRecord(rec)) buysOpenUsd += pnl - toClose;
    }
    // Off the day's states the journal holds between writes (`chargesSince`): no trade is read again to add its fees.
    // And the charges closing what is open would pay: the day is what closing everything now would leave (5 Nov 2026).
    const spot = this.currentSpot();
    const chargesUsd = await this.store.chargesSince(dayStart, this.currentAccountId, spot) + toCloseUsd;
    const netUsd = realisedUsd + unrealisedUsd - chargesUsd;
    const buys = await this.store.buysSince(dayStart, this.currentAccountId, spot);
    const salesNetUsd = netUsd - (buys.realisedUsd - buys.chargesUsd + buysOpenUsd);
    return { realisedUsd, lossUsd, profitUsd, unrealisedUsd, chargesUsd, netUsd, salesNetUsd };
  }

  /**
   * Write the day down, once a minute.
   *
   * Only while there is something to say: a position open, or a day that has
   * booked or paid something. A flat desk on a quiet Sunday writes nothing,
   * and its line has no points rather than a thousand zeros.
   */
  async sampleMtm(now = Date.now()): Promise<void> {
    try {
      const open = await this.openTrades();
      const f = await this.todayFigures(now, open);
      if (open.length === 0 && f.realisedUsd === 0 && f.chargesUsd === 0) return;
      await this.store.sampleMtm({ at: now, day: istDate(now), ...f }, this.currentAccountId);
    } catch (e) {
      noteError({
        source: 'trading', level: 'warn', where: 'service/sampleMtm',
        message: `mtm sample not written: ${(e as Error).message}`, context: {},
      });
    }
  }

  private async step() {
    if (this.stepping) return;          // a slow exchange must not stack polls
    this.stepping = true;
    const began = performance.now();
    let polled = 0;
    // Where the pass's time goes (8 Nov 2026, desk-metrics `PassParts`): measured only, nothing here changes what it does.
    const parts = { account: this.currentAccountId, openMs: 0, pollsMs: 0, slowestPollMs: 0, leftoversMs: 0, orphansMs: 0 };
    try {
      const open = await this.store.open();
      parts.openMs = performance.now() - began;
      polled = open.length;
      // What was just read is what the fast watch looks at until the next pass.
      this.underlyingWatch.note(watchedOf(open));
      this.entryWatch.note(open);
      this.stopWatch.note(stopWatchedOf(open));
      await this.holdStopsInside(open);
      const paceMs = passPaceMs(open.length);
      for (const rec of open) {
        const pollAt = performance.now();
        await this.engine.poll(rec.state.tradeId).catch(() => {});
        const took = performance.now() - pollAt;
        parts.pollsMs += took;
        parts.slowestPollMs = Math.max(parts.slowestPollMs, took);
        // Only what the poll did not take already: a poll that went to Delta has been its own pause.
        const rest = paceMs - took;
        if (rest > 0) await new Promise((resolve) => setTimeout(resolve, rest));
      }
      // A finished trade whose other exit could not be confirmed off the book is
      // not polled any more; this is what keeps trying it.
      const leftoversAt = performance.now();
      await this.engine.sweepLeftovers().catch(() => {});
      parts.leftoversMs = performance.now() - leftoversAt;
      // And the exits nobody wants any more -- left behind by a closed trade, or replaced beside the one in use --
      // taken off Delta's book once a minute (`sweepOrphans`).
      const orphansAt = performance.now();
      const swept = await this.engine.sweepOrphans().catch(() => [] as string[]);
      parts.orphansMs = performance.now() - orphansAt;
      if (swept.length > 0) {
        noteError({
          source: 'trading', level: 'warn', where: 'service/sweepOrphans',
          message: `Took ${swept.length} exit order${swept.length === 1 ? '' : 's'} no open trade wanted off Delta's book.`,
          context: { accountId: this.currentAccountId, clientOrderIds: swept.slice(0, 20) },
        });
      }
      this.feedOk = true;
    } catch {
      this.feedOk = false;
    } finally {
      this.stepping = false;
      // How long the pass took, for the gauge: a pass over a second makes the next one late.
      notePass(performance.now() - began, polled, Date.now(), parts);
    }
  }

  /**
   * Stops that a falling average has left past their contract's close-out, brought inside it (18 Dec 2026,
   * `stopsPastCloseOut`): a few a pass, each one edit at Delta, and none while the quota is past the stops' line.
   */
  private async holdStopsInside(open: readonly TradeRecord[]): Promise<void> {
    for (const s of stopsPastCloseOut(open).slice(0, STOPS_INSIDE_PER_PASS)) {
      if (this.quotaUsedPct() >= QUOTA_LADDER.stop) return;
      await this.engine.holdStopInside(s.tradeId, s.stopMaxPoints).catch(() => {});
    }
  }

  /** This account's own share of Delta's five-minute quota, in percent: each login has its own (21 Oct 2026). */
  quotaUsedPct(): number { return quotaUsedPctOf(this.quotaKey); }

  // ------------------------------------------------------------------ api
  async place(input: PlaceInput) {
    const plan = orderPlan(input, `${input.symbol}-${nextTradeMs()}`);
    // Which account this is placed as, written down where it is known: the journal's `broker_account_id`.
    if (this.currentAccountId !== null) plan.accountId = this.currentAccountId;
    // And what was done with the option: sold, unless the caller asked to buy it (a BUY-side strategy).
    plan.action = input.action === 'buy' ? 'buy' : 'sell';
    const res = await this.engine.open(plan);
    // Working from this moment: watched closely for its fill, without waiting for the loop to read it.
    if (res.ok) this.entryWatch.add(res.state.tradeId);
    return res;
  }

  /**
   * Make a contract ready to be sold before its order is due (the engine's `warm`): product looked up,
   * leverage set. Sends no order. A signal strategy calls it when a signal appears and it will enter at the zone.
   */
  async warmEntry(symbol: string, price: number | null = null): Promise<boolean> {
    // At the leverage the sale would go at (17 Dec 2026): a contract already sold on is never set to another.
    const at = await this.saleLeverageFor(symbol, price).catch(() => null);
    return at === null ? false : this.engine.warm(symbol, at.leverage);
  }

  /** Whether that order would be taken, without sending it. */
  async wouldPlace(input: PlaceInput) {
    return this.engine.previewOpen(orderPlan(input, `preview-${input.symbol}-${Date.now()}`));
  }

  /** Buy back at the market: `lots` of it, or all of it when none is given. */
  /** Close one trade, or `lots` of it. `reason` is written on the close and said in the exit alert. */
  close(tradeId: string, lots?: number, reason = 'manual exit') { return this.engine.closeNow(tradeId, reason, lots); }
  /** What closing that many would book. Sends nothing. */
  previewClose(tradeId: string, lots?: number) { return this.engine.previewClose(tradeId, lots); }
  /** Sell more of what an open trade holds, under the same trade. */
  addToPosition(tradeId: string, req: AddRequest) { return this.engine.addToPosition(tradeId, req); }
  /** What that add would do and whether the gates would take it. Sends nothing. */
  previewAdd(tradeId: string, req: Pick<AddRequest, 'size' | 'limitPrice' | 'floorPrice'>) {
    return this.engine.previewAdd(tradeId, req);
  }
  cancel(tradeId: string) { return this.engine.cancelEntry(tradeId); }
  /** Stop a working add now, keeping whatever it has already sold. */
  cancelAdd(tradeId: string) { return this.engine.cancelAdd(tradeId); }

  /**
   * Move the exits on an open position.
   *
   * Percentages or points in, prices out, measured off the price the position
   * was actually opened at -- not off the mark, which would move the stop every
   * time the option did. A leg asked about neither way is left where it is.
   */
  /** Bought to open, read off its fills: the edit sheet's percentages mean the mirror for one. */
  async isLongTrade(tradeId: string): Promise<boolean> {
    const rec = await this.store.get(tradeId);
    return rec !== null && rec !== undefined && isLong(rec.state);
  }

  async updateExits(tradeId: string, ask: ExitAsk, exitStage?: string) {
    const rec = await this.store.get(tradeId);
    if (!rec) return null;
    const entry = rec.state.entryAvgPrice;
    if (entry === null) return rec.state;
    // A bought position is not this desk's to manage (21 Oct 2026: it only sells): its exits are not moved, it is closed by hand.
    if (isLong(rec.state)) throw new ExitAskError('This desk only sells options: a bought position is not managed here -- close it by hand.');
    // Asked for as prices, the levels must sit the right side of the entry.
    const wrong = exitPriceProblem(entry, ask);
    if (wrong) throw new ExitAskError(wrong);
    // A share or a distance keeps following the fill (a later add moves the
    // average); a level typed as a price on an open position is pinned there.
    const follow: ExitAsk = {};
    if (!((ask.takeProfitAt ?? 0) > 0) && (ask.takeProfitPct !== undefined || ask.takeProfitPoints !== undefined)) {
      follow.takeProfitPct = ask.takeProfitPct ?? 0;
      follow.takeProfitPoints = ask.takeProfitPoints ?? 0;
    }
    if (!((ask.stopAt ?? 0) > 0) && (ask.stopLossPct !== undefined || ask.stopLossPoints !== undefined)) {
      follow.stopLossPct = ask.stopLossPct ?? 0;
      follow.stopLossPoints = ask.stopLossPoints ?? 0;
    }
    // A stop moved as a share or a distance keeps the hold inside the close-out it was placed with (`ExitAsk.stopMaxPoints`).
    const held = rec.plan.exitAsk?.stopMaxPoints;
    return this.engine.updateProtection(tradeId, protectionFor(entry, held !== undefined ? { ...ask, stopMaxPoints: held } : ask), follow, exitStage);
  }

  /** A strategy's time step, said on the trade's journal (`TradeEngine.noteExitStep`). */
  noteExitStep(tradeId: string, note: { kind: 'schedule' | 'moved'; title: string; detail?: string }) {
    return this.engine.noteExitStep(tradeId, note);
  }

  /**
   * Square off: buy back every position, pull every working order.
   *
   * One trade at a time, and a failure on one does not stop the rest -- the
   * whole point of reaching for this is that something has gone wrong, and
   * getting three of four positions closed beats getting none. What failed is
   * named in the answer so it can be dealt with by hand.
   *
   * Orders are pulled before positions are bought back, so a target sitting on
   * the book cannot fill halfway through and leave the size wrong.
   */
  /**
   * `why`: the close reason each trade keeps -- "square off" for Close all, the session guard's own words for its square-off.
   * `order`: 'worst-first' takes the trade losing most now before each close (`worst-first.ts`, the session square-off,
   * 22 Nov 2026); 'as-opened', the default, keeps the trades' own order (Close all by hand).
   */
  /**
   * `most` (the early square-off, 22 Nov 2026): close at most this many positions, the worst first, and pull no working
   * entry -- only a session square-off's order takes it.
   */
  async closeAll(only?: readonly string[], why: string | ((tradeId: string) => string) = 'square off', order: 'as-opened' | 'worst-first' = 'as-opened', most?: number, salesOnly = false): Promise<{
    cancelled: string[];
    closed: string[];
    failed: { tradeId: string; reason: string }[];
    /** The session square-off's fills against the ask at each close, and how long it took, in words (`fillReport`). */
    report?: string;
  }> {
    const out: { cancelled: string[]; closed: string[]; failed: { tradeId: string; reason: string }[]; report?: string } = { cancelled: [], closed: [], failed: [] };
    // `only`: the trades a session square-off could not close, tried again; none of the others.
    const keep = only ? new Set(only) : null;
    // `salesOnly`: the session square-off's -- the buys (burst buys) are not the session limit's: they keep their own
    // stop and target and stay open (16 Dec 2026, owner: "session loss limit la not include buy trades").
    const open = (await this.openTrades()).filter((r) => (!keep || keep.has(r.state.tradeId)) && !(salesOnly && isBuyRecord(r)));

    // Working entries pulled -- not by the early square-off, which closes the worst positions and nothing else.
    for (const rec of most === undefined ? open.filter((r) => r.state.position === 0) : []) {
      try {
        await this.engine.cancelEntry(rec.state.tradeId);
        out.cancelled.push(rec.state.tradeId);
      } catch (e) {
        out.failed.push({ tradeId: rec.state.tradeId, reason: (e as Error).message });
      }
    }

    // How many times each trade's close met Delta's rate limit: tried again after its wait, up to `CLOSE_RATE_RETRIES`.
    const limited = new Map<string, number>();
    /** One close. `retry`: the rate limit refused it and it may be tried again -- it is counted nowhere yet. */
    const closeOne = async (rec: TradeRecord): Promise<TradeState | null | 'retry'> => {
      const id = rec.state.tradeId;
      const again = () => {
        const n = (limited.get(id) ?? 0) + 1;
        limited.set(id, n);
        return n <= CLOSE_RATE_RETRIES;
      };
      try {
        // Each trade's own words where they differ (the BTC-move exit names its strike and the move, 22 Nov 2026).
        const after = await this.engine.closeNow(id, typeof why === 'function' ? why(id) : why);
        if (after && after.position !== 0) {
          // Refused by the rate limit (the engine says so on the trade, 25 Nov 2026): nothing was sent; again, after the wait.
          if (isRateLimited(new Error(`${after.alarm ?? ''} ${after.note ?? ''}`)) && again()) return 'retry';
          out.failed.push({ tradeId: id, reason: `still holding ${after.position}` });
        } else {
          out.closed.push(id);
        }
        return after;
      } catch (e) {
        if (isRateLimited(e) && again()) return 'retry';
        out.failed.push({ tradeId: id, reason: (e as Error).message });
        return null;
      }
    };
    const left = open.filter((r) => r.state.position !== 0);
    // Close all by hand: one at a time, in the trades' own order, as it always was -- a rate-limited one waited out and
    // tried again in its place.
    if (order !== 'worst-first') {
      for (const rec of left) {
        while ((await closeOne(rec)) === 'retry') await pause(Math.max(this.rateLimitWaitMs(), SQUARE_OFF_IDLE_MS));
      }
      return out;
    }

    /*
     * The session square-off (22 Nov 2026, owner: "A + B + C build panu"). On 21 Nov each account's 257-308 trades took
     * five to six minutes one at a time (~1.1 s each: ~0.6 s taking the target and stop off and checking, ~0.5 s to the
     * fill), on 11-13 contracts.
     *  - Worst first: before each close, the trade losing most now among those free to go (`worst-first.ts`).
     *  - A few hands (`SQUARE_OFF_HANDS`), each on a different contract, never two on one: a trade's share of a contract
     *    is Delta's net less its siblings' (`syncPosition`), and a sibling's close in flight would make that read wrong.
     *    The extra hands work only while the login is under `SQUARE_OFF_PARALLEL_QUOTA_PCT` of its quota; over it, the
     *    first hand goes on alone, one at a time, as before.
     *  - Delta's named wait (429) is waited out here, not spent failing trade after trade inside it.
     *  - The account's time steps stand aside meanwhile (`isSquaringOff`): no target is moved on a trade about to close.
     * Each trade is still closed the same way (`closeNow`): its exits off, checked, then bought back.
     */
    this.squaringOff++;
    const began = Date.now();
    // Each close's fill against the ask the board held as it began (22 Nov 2026): whether a contract's book was walked.
    const fills: SquareOffFill[] = [];
    // How many may still be taken: all of them, or the early square-off's `most`.
    let quota = most === undefined ? Infinity : Math.max(0, Math.floor(most));
    try {
      // Contracts being closed by any square-off on this account now, the early one and the whole one alike.
      const busy = this.closingContracts;
      const lossOf = (r: TradeRecord) => this.openLossUsd(r);
      const hand = async (n: number) => {
        while (left.length && quota > 0) {
          const wait = this.rateLimitWaitMs();
          if (wait > 0) { await pause(Math.min(wait, SQUARE_OFF_RATE_WAIT_MAX_MS)); continue; }
          if (n > 0 && this.quotaUsedPct() >= SQUARE_OFF_PARALLEL_QUOTA_PCT) { await pause(SQUARE_OFF_IDLE_MS); continue; }
          const free = left.filter((r) => !busy.has(r.state.symbol));
          if (!free.length) { await pause(SQUARE_OFF_IDLE_MS); continue; }
          const rec = free[Math.max(0, worstIndex(free, lossOf))]!;
          left.splice(left.indexOf(rec), 1);
          quota--;
          busy.add(rec.state.symbol);
          const askAt = this.squareOffQuote(rec.state.symbol)?.ask ?? null;
          const startedAt = Date.now();
          try {
            const after = await closeOne(rec);
            // The rate limit refused it: back in the queue, taken again once Delta's wait is over (the loop waits it out).
            if (after === 'retry') { left.push(rec); quota++; continue; }
            const mine = (after?.fills ?? []).filter((f) => f.side === 'buy' && f.ts >= startedAt - 1_000 && f.role !== 'entry');
            const size = mine.reduce((n, f) => n + f.size, 0);
            fills.push({
              tradeId: rec.state.tradeId, symbol: rec.state.symbol, askAt, size,
              fillAvg: size > 0 ? mine.reduce((n, f) => n + f.price * f.size, 0) / size : null, ms: Date.now() - startedAt,
            });
          } finally { busy.delete(rec.state.symbol); }
        }
      };
      await Promise.all(Array.from({ length: SQUARE_OFF_HANDS }, (_, n) => hand(n)));
    } finally {
      this.squaringOff--;
    }
    if (fills.length) {
      const r = fillReport(fills, Date.now() - began);
      out.report = r.words;
      deskLog('info', `${typeof why === 'function' ? 'BTC-move exit' : 'Session square-off'} fills: ${r.words}`, { sessionLoss: 'fills', accountId: this.currentAccountId, ...r.stats, rows: fills });
    }
    return out;
  }

  /** A session square-off running on this account: its time steps stand aside (`StrategyExitStepper`, `paused`). */
  private squaringOff = 0;
  /**
   * The contracts a session square-off is closing a trade on now, shared by every one running (22 Nov 2026): the early
   * square-off and the whole one can run at once, and two closes must never meet on one contract (`syncPosition`).
   */
  private readonly closingContracts = new Set<string>();

  /**
   * The early square-off (`SoftSquareOff`): the `share` per cent of the open positions losing most, bought back the
   * session square-off's way -- worst first, a few hands, never two on one contract -- and nothing else. At least one.
   */
  async trimWorst(share: number): Promise<{ held: number; closed: string[]; failed: { tradeId: string; reason: string }[]; report?: string }> {
    // The sales held: the buys are not the session limit's (16 Dec 2026), not counted in its share nor closed by it.
    const held = (await this.openTrades()).filter((r) => r.state.position !== 0 && !isBuyRecord(r)).length;
    if (held === 0) return { held, closed: [], failed: [] };
    const n = Math.max(1, Math.ceil((held * share) / 100));
    const done = await this.closeAll(undefined, `session limit square off (early: the worst ${share}%)`, 'worst-first', n, true);
    return { held, closed: done.closed, failed: done.failed, ...(done.report ? { report: done.report } : {}) };
  }
  isSquaringOff(): boolean { return this.squaringOff > 0; }

  /** How long Delta has told this account's login to wait, in ms; 0 when it may call (`rateLimitWaitMs`). */
  private rateLimitWaitMs(): number { return rateLimitWaitMsOf(this.quotaKey); }

  /** A contract's quote as the board holds it, for ranking a square-off: memory only, never a call. A test replaces it. */
  squareOffQuote: (symbol: string) => { bid: number | null; ask: number | null; mark: number | null } | null = (symbol) => cachedQuote(symbol);

  /** What an open trade has lost now in USD, bought back at the ask (`closePriceOf`); a gain is negative. Null unpriced. */
  private openLossUsd(rec: TradeRecord): number | null {
    const q = this.squareOffQuote(rec.state.symbol);
    if (!q) return null;
    const px = closePriceOf(rec.state.position, q, q.mark ?? midOf(q.bid, q.ask));
    const pnl = unrealisedPnlUsd({
      entryPrice: rec.state.entryAvgPrice, markPrice: px,
      size: rec.state.position, contractValue: rec.state.contractValue, long: rec.state.position > 0,
    });
    return pnl === null ? null : -pnl;
  }
  reconcile(tradeId: string) { return this.engine.reconcile(tradeId); }
  /** Remembered on the way past, so the margin model has a spot to work from. */
  noteSpot(spot: number | null) { if (spot && spot > 0) this.lastSpot = spot; }

  /**
   * BTC's price for the desk's own arithmetic -- a trade's worst case with no stop, charges, the margin a short
   * needs: the perp's last trade off the live socket when fresh, else the last price a screen noted.
   *
   * It was only ever the last price a screen noted (the Live screen's board), so after a restart, until someone
   * opened that screen, there was none: a signal trade with no option stop was refused -- "the worst case cannot
   * be priced yet" -- eight minutes after a deploy, with the desk's own feed live the whole time (2 Oct 2026).
   */
  private currentSpot(): number | null {
    const l = lastPerp();
    if (l && l.price > 0 && Date.now() - l.at <= 15_000) {
      this.lastSpot = l.price;
      return l.price;
    }
    return this.lastSpot;
  }

  /**
   * Positions for the screen, cached for under a second.
   *
   * The desk polls this once a second so the mark and the P&L tick; without a
   * cache that is one call per second per open tab, and Delta counts them.
   *
   * Deliberately *not* used by the engine. Protection and reconciliation ask
   * `exchange.getPositions()` directly, because those decide whether contracts
   * exist and must never read a figure from a moment ago.
   */
  private positionsCache: { rows: ExchangePosition[]; at: number } | null = null;

  async positionsForDisplay(now = Date.now()): Promise<ExchangePosition[]> {
    if (this.positionsCache && now - this.positionsCache.at < POSITIONS_TTL_MS) {
      return this.positionsCache.rows;
    }
    const rows = await this.exchange.getPositions().catch(() => this.positionsCache?.rows ?? []);
    this.positionsCache = { rows, at: now };
    this.lastShortContracts = rows.reduce((n, x) => n + (x.size < 0 ? -x.size : 0), 0);
    return rows;
  }

  /**
   * A quote for the screen, cached for under a second.
   *
   * The order ticket polls this while it is open so the book in front of you is
   * the book you are trading against. Same reasoning as the positions cache:
   * one call a second however many tabs are watching.
   */
  private quoteCache = new Map<string, { quote: Awaited<ReturnType<ExchangePort['getQuote']>>; at: number }>();

  async quoteForDisplay(symbol: string, now = Date.now()) {
    const hit = this.quoteCache.get(symbol);
    if (hit && now - hit.at < QUOTE_TTL_MS) return hit.quote;
    const quote = await this.exchange.getQuote(symbol).catch(() => hit?.quote ?? null);
    this.quoteCache.set(symbol, { quote, at: now });
    if (this.quoteCache.size > 50) this.quoteCache.clear();
    return quote;
  }

  /**
   * The orders resting for a symbol, cached like the rest.
   *
   * The screen needs these because the plan and the book can disagree, and
   * when they do the book is the one that will fill.
   */
  private ordersCache = new Map<string, { rows: ExchangeOrder[]; at: number }>();

  async openOrdersForDisplay(symbol: string, now = Date.now()): Promise<ExchangeOrder[]> {
    const hit = this.ordersCache.get(symbol);
    if (hit && now - hit.at < QUOTE_TTL_MS) return hit.rows;
    const rows = await this.exchange.getOpenOrders(symbol).catch(() => hit?.rows ?? []);
    this.ordersCache.set(symbol, { rows, at: now });
    if (this.ordersCache.size > 50) this.ordersCache.clear();
    return rows;
  }

  quote(symbol: string) { return this.exchange.getQuote(symbol); }
  get spot() { return this.currentSpot(); }
  product(symbol: string) { return this.exchange.getProduct(symbol); }
  positions() { return this.exchange.getPositions(); }
  async balance() {
    // The wallet where the exchange has one: the same one read as the balance alone (Delta's `getBalanceUsd` is its
    // wallet's `available`), and it says the margin in use as well -- which the short ceiling is priced with.
    if (this.exchange.getWalletUsd) {
      const w = await this.exchange.getWalletUsd();
      this.lastBalance = w.available;
      this.lastMarginUsedUsd = Math.max(0, w.balance - w.available);
      return w.available;
    }
    const usd = await this.exchange.getBalanceUsd();
    this.lastBalance = usd;
    return usd;
  }

  /**
   * The balance for the screen, cached like the positions.
   *
   * `balance()` above is what the gates read and stays a real read. This one
   * feeds the account card, which is polled once a second -- and on 16
   * September that poll was taking a second to answer, because every request
   * asked Delta for the balance again. Two seconds of staleness on a number
   * that moves with fills is nothing; a screen that lags its own poll is not.
   */
  private balanceCache: { usd: number; at: number } | null = null;

  /** Delta's wallet balance and what is free, cached as the balance is; null where the exchange cannot say. */
  private walletCache: { v: { balance: number; available: number } | null; at: number } | null = null;
  async walletForDisplay(now = Date.now()): Promise<{ balance: number; available: number } | null> {
    if (this.walletCache && now - this.walletCache.at < BALANCE_TTL_MS) return this.walletCache.v;
    const v = this.exchange.getWalletUsd ? await this.exchange.getWalletUsd().catch(() => this.walletCache?.v ?? null) : null;
    this.walletCache = { v, at: now };
    return v;
  }

  async balanceForDisplay(now = Date.now()): Promise<number> {
    if (this.balanceCache && now - this.balanceCache.at < BALANCE_TTL_MS) return this.balanceCache.usd;
    const usd = await this.balance();
    this.balanceCache = { usd, at: now };
    return usd;
  }

  /**
   * One computation of something expensive at a time, shared by everyone who
   * asks while it runs, and kept for `ttlMs` after.
   *
   * The status route fans out to Delta -- balance, positions, a quote and the
   * book per open symbol -- and is polled once a second by every open tab. The
   * per-read caches under it were 800ms, so a request that took a second to
   * answer missed every one of them, and two tabs meant two fan-outs. Measured
   * before this: 355 status calls in fifteen minutes averaging 994ms, which is
   * a poll saturating its own server. With this, the second caller inside a
   * second gets the first caller's answer, and the fan-out happens at most once
   * a second however many are watching.
   */
  private coalesced = new Map<string, { at: number; value: unknown; inflight: Promise<unknown> | null }>();

  /**
   * The status, refreshed in the background and read instantly.
   *
   * `coalesce` stopped two tabs doing two fan-outs. It did not stop the
   * fan-out being on the request path: with reads cached under a second and a
   * poll every second, every poll still waited ~850ms for Delta, and the
   * screen was always a request behind. Measured on the deployed build:
   * 139 calls in ten minutes, averaging 853ms, worst 3.6s.
   *
   * So the server now refreshes the status itself, once a second, whether or
   * not anyone is looking -- the same stale-while-revalidate the ticker cache
   * has used since the start -- and a request returns the last answer at
   * once. It waits only when there is no answer yet, or the last one is over
   * four seconds old, which is a Delta outage rather than a poll.
   */
  private statusLast: { at: number; value: unknown } | null = null;
  private statusCompute: (() => Promise<unknown>) | null = null;
  private statusTimer: NodeJS.Timeout | null = null;

  /**
   * The route registers how the status is computed; the service keeps it fresh.
   *
   * Registered once, and it is every account's: the computation asks `tradingService()` for the desk, so run
   * as this desk (`statusHere`) it is this account's status. Each desk keeps its own answer fresh.
   */
  provideStatus(compute: () => Promise<unknown>): void {
    this.statusCompute = compute;
    statusForEveryDesk = compute;
    this.beginStatus();
    for (const d of tradingServices()) d.beginStatus();
  }

  /** Start keeping this desk's status fresh, once there is a way to compute it. */
  beginStatus(): void {
    if (!this.statusHere()) return;
    this.statusTimer ??= setInterval(() => { void this.refreshStatus(); }, STATUS_REFRESH_MS);
    this.statusTimer.unref?.();
    void this.refreshStatus();
  }

  /** The status computation, run as this desk: its own, or the one registered for every desk. */
  private statusHere(): (() => Promise<unknown>) | null {
    // The shared one is for the desks the process runs, not for a desk somebody built on its own (a test's).
    const compute = this.statusCompute ?? (singleton === this || [...desks.values()].includes(this) ? statusForEveryDesk : null);
    return compute ? () => deskContext.run(this, compute) : null;
  }

  private async refreshStatus(now = Date.now()): Promise<void> {
    const compute = this.statusHere();
    if (!compute) return;
    try {
      const value = await this.coalesce('status', STATUS_TTL_MS, compute, now);
      this.statusLast = { at: now, value };
    } catch {
      // A refresh that fails leaves the last good answer in place; the route's
      // staleness rule decides whether that is still worth serving.
    }
  }

  async status<T>(now = Date.now()): Promise<T> {
    if (this.statusLast && now - this.statusLast.at < STATUS_STALE_MS) return this.statusLast.value as T;
    const compute = this.statusHere();
    if (!compute) throw new Error('status not provided');
    const value = await this.coalesce('status', STATUS_TTL_MS, compute, now);
    this.statusLast = { at: now, value };
    return value as T;
  }

  async coalesce<T>(key: string, ttlMs: number, compute: () => Promise<T>, now = Date.now()): Promise<T> {
    const hit = this.coalesced.get(key);
    if (hit?.inflight) return hit.inflight as Promise<T>;
    if (hit && now - hit.at < ttlMs) return hit.value as T;
    // Aged from when the read *started*, not when it returned: a slow answer is
    // already old by the time it arrives, and dating it later would let a
    // second-old figure serve a further second.
    const inflight = compute().then(
      (value) => { this.coalesced.set(key, { at: now, value, inflight: null }); return value; },
      (e) => { this.coalesced.set(key, { at: hit?.at ?? 0, value: hit?.value, inflight: null }); throw e; },
    );
    this.coalesced.set(key, { at: hit?.at ?? 0, value: hit?.value, inflight });
    return inflight;
  }

  /** Half of what is in the account: the loss budget an account has until one is chosen for it. */
  get dailyLossDefaultUsd(): number { return dailyLossLimitFor(this.lastBalance); }

  /** The loss budget chosen for the account being traded, in USD, if one was. */
  get dailyLossSetting(): number | null {
    const n = Number(accountSetting(this.settings, LOSS_LIMIT_KEY, this.currentAccountId) || NaN);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  /** Whether the day's loss budget stops new orders on this account. On, until it is switched off. */
  get dailyLossOn(): boolean {
    return accountSetting(this.settings, LOSS_LIMIT_ON_KEY, this.currentAccountId) !== '0';
  }

  /** What the desk will let today lose: the amount chosen, else half the account. The figure, on or off. */
  get dailyLossLimitUsd(): number { return this.dailyLossSetting ?? this.dailyLossDefaultUsd; }

  /** What the order gate is held to: the budget, or no bound at all while it is switched off. */
  get dailyLossGateUsd(): number { return this.dailyLossOn ? this.dailyLossLimitUsd : Infinity; }

  /** What is left of today's budget on this account, after `realisedUsd` booked today. Null: switched off. */
  lossRoomUsd(realisedUsd: number): number | null {
    return this.dailyLossOn ? this.dailyLossLimitUsd + Math.min(0, realisedUsd) : null;
  }

  get lossLimit(): LossLimit {
    return { on: this.dailyLossOn, inForceUsd: this.dailyLossLimitUsd, defaultUsd: this.dailyLossDefaultUsd, chosenUsd: this.dailyLossSetting };
  }

  /**
   * Change the day's loss budget on this account: switch it on or off, set an amount, or go back to half the
   * account (`usd: null`).
   *
   * The owner's to set (13 Oct 2026: "loss budget naa UI set pandra maari venum"). Until then it was half the
   * balance and nothing else, and on an afternoon that had lost more than that every signal was refused with no
   * way to say "carry on" short of a deposit. Unlike the short cap there is no ceiling to hold it under -- the
   * margin bounds a position, nothing bounds a choice about a day -- so the only refusals are a figure that is
   * not a positive amount, and a typo.
   *
   * It takes effect on the next order: the gate reads the setting each time it runs.
   */
  async setDailyLoss(ask: { on?: boolean; usd?: number | null }): Promise<{ ok: true; lossLimit: LossLimit } | { ok: false; reason: string }> {
    if (ask.usd !== undefined && ask.usd !== null && !(Number.isFinite(ask.usd) && ask.usd > 0 && ask.usd <= MAX_LOSS_LIMIT_USD)) {
      return { ok: false, reason: `The loss budget must be an amount above 0, up to $${MAX_LOSS_LIMIT_USD.toLocaleString('en-US')}.` };
    }
    // Empty is "no choice": a setting cannot be deleted, and an account with none of its own reads the desk-wide one.
    if (ask.usd !== undefined) await this.settings.set(accountKey(LOSS_LIMIT_KEY, this.currentAccountId), ask.usd === null ? '' : String(ask.usd));
    if (ask.on !== undefined) await this.settings.set(accountKey(LOSS_LIMIT_ON_KEY, this.currentAccountId), ask.on ? '1' : '0');
    this.forgetStatus();
    return { ok: true, lossLimit: this.lossLimit };
  }

  /**
   * Drop the status held for the polls, so the next one is worked out afresh.
   *
   * For a change made on the screen that the status itself reports: answered from the copy held for up to a
   * second, the card showed the old budget beside the switch that had just changed it. An answer already being
   * worked out is left to finish -- it is replaced at the next refresh, a second later.
   */
  private forgetStatus(): void {
    this.statusLast = null;
    if (!this.coalesced.get('status')?.inflight) this.coalesced.delete('status');
  }

  /** The last balance seen, for screens that price a size before it is sent. */
  get lastBalanceUsd(): number | null { return this.lastBalance; }

  /**
   * Contracts this account's margin could carry short, all in.
   *
   * What is already short counts towards it: the margin behind those contracts
   * is committed, not spent, so the ceiling is what is free plus what is
   * standing. Priced at the desk's own default leverage, which is the most it
   * will ever send without being told otherwise.
   *
   * `null` until a spot and a balance have both been seen -- a ceiling guessed
   * from nothing is exactly the decoration this is meant to avoid.
   */
  get shortCeilingContracts(): number | null {
    const spot = this.currentSpot();
    if (spot === null || this.lastBalance === null) return null;
    // Premium 0: the fee is a fraction of it, and this is a capacity figure
    // rather than the cost of one particular option.
    const per = fundsRequiredPerContract({
      spot, premium: 0, leverage: DEFAULT_LEVERAGE,
    });
    if (!(per > 0)) return null;
    // At what Delta is charging per contract on the shorts held, where that is the dearer (`ceilingMarginPerContract`).
    const each = ceilingMarginPerContract(per, this.lastMarginUsedUsd, this.lastShortContracts);
    return Math.floor(this.lastBalance / each) + this.lastShortContracts;
  }

  /** The cap the desk has been asked to hold itself to on the account it is trading on, if any. */
  get shortCapSetting(): number | null {
    const raw = accountSetting(this.settings, SHORT_CAP_KEY, this.currentAccountId);
    if (raw === null) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
  }

  /** The cap actually in force: the setting, never above what margin allows. */
  get maxShortContracts(): number {
    return maxShortContractsFor(this.shortCeilingContracts, this.shortCapSetting);
  }

  /**
   * Change the cap. The server decides, the browser only asks.
   *
   * Returns the reason when it will not, so the screen can say why rather than
   * showing a number that quietly did not take.
   */
  async setShortCap(contracts: number): Promise<{ ok: true; cap: number } | { ok: false; reason: string }> {
    if (!Number.isFinite(contracts) || contracts < 1 || Math.floor(contracts) !== contracts) {
      return { ok: false, reason: 'The cap must be a whole number of contracts, at least 1.' };
    }
    const ceiling = this.shortCeilingContracts;
    if (ceiling !== null && contracts > ceiling) {
      return {
        ok: false,
        reason: `Margin covers ${ceiling} contracts at ${DEFAULT_LEVERAGE}x. A cap above that could never stop anything.`,
      };
    }
    // Kept for the account it was set on: its ceiling is that account's margin.
    await this.settings.set(accountKey(SHORT_CAP_KEY, this.currentAccountId), String(contracts));
    return { ok: true, cap: this.maxShortContracts };
  }

  list(limit = 50): Promise<TradeRecord[]> { return this.store.recent(limit); }
  async openTrades(): Promise<TradeRecord[]> { return (await this.store.open()).filter((r) => !isDone(r.state)); }

  /** One trade as the journal has it, or null. */
  trade(tradeId: string): Promise<TradeRecord | null> { return this.store.get(tradeId); }

  /** Paper mode only: lets the desk seed the simulated book from live quotes. */
  paper(): PaperExchange | null {
    return this.currentMode === 'paper' ? this.paperExchange : null;
  }
}

/** An exit asked for in a way that cannot stand -- a person's mistake, answered 400, not logged as a fault. */
export class ExitAskError extends Error {}

/*
 * ------------------------------------------------------------------ a desk per broker account
 *
 * Every active broker account trades at once (owner, 5 Oct 2026: "default is only which tab opens; once an
 * account is activated it trades"). A `TradingService` is one account's desk -- its own exchange, signed with
 * its own key, its own engine and poll loop, its own balance, limits and caches -- and there is one per active
 * account, each handed the journal through a store that sees only its own trades (`PgTradeStore.scoped`).
 * With no account at all there is the one desk there always was, on paper, seeing every trade.
 *
 * `tradingService()` is "the desk this piece of work is for": inside a request for an account, a trade or a
 * strategy it is that account's desk (`runAsDesk`); anywhere else it is the default account's. So the routes,
 * the scheduler and the alerts ask for the desk exactly as before and each reaches the right one.
 */
let singleton: TradingService | null = null;
/** One desk per active account, by account id. Empty on a desk with no account: `singleton` is then the only desk. */
const desks = new Map<number, TradingService>();
const deskContext = new AsyncLocalStorage<TradingService>();
/** How a desk's status is computed, registered once by the routes and run as each desk in turn. */
let statusForEveryDesk: (() => Promise<unknown>) | null = null;
/** The whole journal, for the screens that read every account's trades together ("All accounts"). Read-only use. */
let wholeJournal: PgTradeStore | null = null;
let deskLimits: Partial<RiskLimits> = {};

/** Do this piece of work as one account's desk: `tradingService()` inside it is that desk. */
export const runAsDesk = <T>(desk: TradingService, fn: () => T): T => deskContext.run(desk, fn);

/**
 * The desk of one broker account, or null when that account is not trading (switched off, removed, its key
 * unreadable). No account named (a strategy or a trade from a desk that had none): the default account's.
 */
export function tradingServiceFor(accountId: number | null | undefined): TradingService | null {
  if (!singleton) throw new Error('tradingServiceFor() before initTradingService(): the desk is built at boot, in index.ts');
  if (accountId === null || accountId === undefined || desks.size === 0) return singleton;
  return desks.get(accountId) ?? null;
}

/** Whether this account has a desk of its own running: it is switched on, its key opens, and it trades. */
export const deskOpen = (accountId: number): boolean => desks.has(accountId);

/** Every desk there is: one per active account, or the single one of a desk with no account. */
export const tradingServices = (): TradingService[] => (desks.size ? [...desks.values()] : singleton ? [singleton] : []);

/** The journal across every account, for reading. */
export const journal = (): PgTradeStore => {
  if (!wholeJournal) throw new Error('journal() before initTradingService()');
  return wholeJournal;
};

function deskFor(a: { id: number }, creds: Creds, settings: Settings, notifier: TelegramNotifier | null): TradingService {
  return new TradingService({ store: journal().scoped(a.id), settings, limits: deskLimits, creds, accountId: a.id, notifier });
}

/**
 * An account was switched on (or added): give it a desk and start it. Nothing if it already has one. The first
 * account of a desk that had none takes over from the paper-only desk there was.
 */
export async function openDesk(accountId: number): Promise<TradingService | null> {
  if (!singleton) return null;
  const existing = desks.get(accountId);
  if (existing) return existing;
  const creds = brokerAccounts().credsOf(accountId);
  const a = brokerAccounts().get(accountId);
  if (!creds || !a || !a.active) return null;
  const first = desks.size === 0;
  const before: TradingService = singleton;
  const desk = deskFor(a, creds, before.settings, before.notifier);
  desks.set(accountId, desk);
  if (first) { before.stop(); singleton = desk; }
  desk.beginStatus();
  if (started) await desk.start();
  return desk;
}

/** An account was switched off: its desk stops. Ask `openTrades()` of it first -- a desk holding a position is not closed. */
export function closeDesk(accountId: number): void {
  const desk = desks.get(accountId);
  if (!desk) return;
  desk.stop();
  desks.delete(accountId);
  if (singleton === desk) {
    const next: TradingService | undefined = desks.values().next().value;
    // None left trading: the paper-only desk of a desk with no account, over the whole journal.
    singleton = next ?? new TradingService({ store: journal(), settings: desk.settings, limits: deskLimits, notifier: desk.notifier });
  }
  if (started && desks.size === 0) void currentDesk().start();
}

/** Which desk answers when no account is named: the default account's, when it is trading. */
export function setPrimaryDesk(accountId: number): void {
  const desk = desks.get(accountId);
  if (desk) singleton = desk;
}

let started = false;
/** Start every desk: each picks up what was open on its own account and begins stepping. */
export async function startTradingServices(): Promise<void> {
  started = true;
  await Promise.all(tradingServices().map((d) => d.start()));
}

/**
 * Paper or live, for the whole desk: every account moves together, and none moves while any holds a position
 * (the rule `setMode` holds for one account, held across all of them).
 */
export async function setDeskMode(next: DeskMode): Promise<ModeSwitch> {
  const all = tradingServices();
  const now = all[0]?.mode ?? 'paper';
  for (const d of all) {
    if (d.mode === next) continue;
    const open = await d.openTrades();
    if (open.length > 0) {
      return { ok: false, mode: now, reason: `Close ${open.length} open ${open.length === 1 ? 'position' : 'positions'} first — a position cannot move between books.` };
    }
  }
  let last: ModeSwitch = { ok: true, mode: next };
  for (const d of all) {
    last = await d.setMode(next);
    if (!last.ok) return last;
  }
  return last;
}

/**
 * Build the process's desk: the journal migrated, the settings loaded, the
 * engine wired. Called once from the composition root before anything that
 * might ask for it -- a route, the scheduler, a sign-in alert.
 */
/**
 * The millisecond a trade id is stamped with, never the same one twice.
 *
 * A trade id is used once, and a second order under an id already taken is
 * read as the first one re-sent -- so two strategies placing the same contract
 * in the same millisecond would have had the second silently dropped. Now two
 * strategies may hold one contract (decision 0011), so the id moves on by a
 * millisecond rather than repeat.
 */
let lastTradeMs = 0;
export function nextTradeMs(now = Date.now()): number {
  lastTradeMs = Math.max(now, lastTradeMs + 1);
  return lastTradeMs;
}

export async function initTradingService(limits: Partial<RiskLimits> = {}): Promise<TradingService> {
  if (singleton) return tradingService();
  const settings = await deskSettings().load();
  // The broker accounts before the desks: which exchange each drives is decided as it is built.
  const accounts = await initBrokerAccounts(settings);
  wholeJournal = await PgTradeStore.open();
  deskLimits = limits;
  const trading = accounts.list().filter((a) => a.active && accounts.credsOf(a.id) !== null);
  if (trading.length === 0) {
    // No account trading: the one desk there always was, on paper, seeing the whole journal.
    singleton = new TradingService({ store: wholeJournal, settings, limits });
    return tradingService();
  }
  // The default account's desk first: it makes the phone's sender, and the rest share it.
  const order = [...trading].sort((x, y) => Number(y.isDefault) - Number(x.isDefault) || x.id - y.id);
  for (const a of order) {
    const shared: TradingService | null = singleton;
    const desk: TradingService = new TradingService({
      store: wholeJournal.scoped(a.id), settings, limits, creds: accounts.credsOf(a.id), accountId: a.id,
      ...(shared ? { notifier: shared.notifier } : {}),
    });
    desks.set(a.id, desk);
    singleton ??= desk;
  }
  return tradingService();
}

/** The desk in force right now -- the real object, for the places that must hold one. */
const currentDesk = (): TradingService => {
  const desk = deskContext.getStore() ?? singleton;
  if (!desk) throw new Error('tradingService() before initTradingService(): the desk is built at boot, in index.ts');
  return desk;
};

/*
 * What `tradingService()` hands out: not one desk, but whichever is in force when it is used. A route file
 * takes it once, when the routes are registered, and every request through it then reaches the desk of the
 * account that request is about.
 */
const deskHandle = new Proxy({} as TradingService, {
  get: (_t, key) => {
    const desk = currentDesk();
    const v = Reflect.get(desk, key, desk);
    return typeof v === 'function' ? v.bind(desk) : v;
  },
  set: (_t, key, value) => Reflect.set(currentDesk(), key, value),
  has: (_t, key) => Reflect.has(currentDesk(), key),
});

/** The desk, once `initTradingService()` has run. Asking earlier is a boot-order bug. */
export const tradingService = (): TradingService => {
  if (!singleton) throw new Error('tradingService() before initTradingService(): the desk is built at boot, in index.ts');
  return deskHandle;
};
