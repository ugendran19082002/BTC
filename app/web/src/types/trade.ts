/** Mirrors app/server/src/trading/types.ts. Kept flat and readable on purpose. */

export type OptionSide = 'CE' | 'PE';
export type OrderSide = 'buy' | 'sell';

export type TradePhase =
  | 'precheck'
  | 'entry_pending'
  | 'entry_unknown'
  | 'position_open'
  | 'unprotected'
  | 'protected'
  | 'exit_pending'
  | 'flat'
  | 'aborted';

export type Fill = {
  orderId: string;
  role: string;
  side: OrderSide;
  size: number;
  price: number;
  ts: number;
};

/** Where an order came from. The screens label every position and order with it. */
export type TradeOrigin = 'manual' | 'strategy' | 'best-pick' | 'burst' | 'burst-sell';

export type Trade = {
  tradeId: string;
  /** Whose trade it is, set here when several accounts' positions are shown together ("All accounts"). */
  account?: { id: number; name: string };
  symbol: string;
  productId: number;
  optionSide: OptionSide;
  phase: TradePhase;
  /** Signed contracts. Short is negative. */
  position: number;
  requestedSize: number;
  entrySize: number;
  entryAvgPrice: number | null;
  exitSize: number;
  exitAvgPrice: number | null;
  protection: { takeProfit: string | null; stopLoss: string | null };
  realisedPnl: number;
  fills: Fill[];
  note: string | null;
  /** Set when contracts are live with no stop behind them. */
  alarm: string | null;
  /** Contracts added to the position after its entry. Absent from older records. */
  addedSize?: number;
  /**
   * What the resting exits would leave, all in: booked, plus what buying back
   * at that level books, less every charge. Null when the book could not be
   * read or there is no such order; the same arithmetic as `netIfClosedUsd`
   * with the target or the stop in place of the mark.
   */
  /** What the resting target, the resting stop (the backstop at Delta) and the desk's own stop would leave. `deskStop` absent on an older server. */
  ifExits?: { target: number | null; stop: number | null; deskStop?: number | null } | null;
  /** A sell working to add to the position, when there is one. */
  adding?: {
    size: number;
    limitPrice: number;
    floorPrice: number;
    deadline: number;
    /** The other leg's target, or a person at the desk. */
    source: { tradeId: string; optionSide: OptionSide; boughtBack: number } | { manual: true };
  } | null;
  /** Why the desk last closed it, in its words, when it was the desk's decision (the perp level, the stop watch, the exit time). */
  exitReason?: string | null;
  /** The last time the exchange would not take this trade's target or stop, and why; null once one was placed since. */
  protectionProblem?: string | null;
  /** Which exit closed it, named by the server from the close reason and the filling order. Null while open. */
  exitBy?: 'perp-sl' | 'perp-tgt' | 'option-tgt' | 'option-sl' | 'window-end' | 'swap-cap' | 'swap-every' | 'session' | 'btc-move' | 'square-off' | 'manual' | null;
  /** The BTC perp's last trade as the option's first entry fill and last exit fill landed (signal trades). */
  perpEntry?: number | null;
  perpExit?: number | null;
  /** An order still waiting to fill: when it was sent, when it gives up and what follows (`lib/entry-wait.ts`). Absent once it is in, and on an older server. */
  entryWait?: import('@/lib/entry-wait').EntryWait;
  updatedAt: number;
  plan?: {
    lots: number;
    /**
     * Who asked for this trade. Absent only on a record from before the field
     * existed, where "manual" is what it always meant.
     */
    origin?: TradeOrigin;
    /** Sold or bought to open; absent on a trade from before the label, which was sold. */
    action?: 'sell' | 'buy';
    /** Which saved strategy, when a strategy opened it. */
    strategyId?: string | null;
    /** The strategy's name -- its current one, looked up by id; the name it was placed under once it is deleted. */
    strategyName?: string | null;
    /** A signal strategy's trade: the signal it traded. */
    signal?: TradeSignal | null;
    /** A signal strategy's trade: its real exits, the signal's SL and TGT on the BTC perp. */
    underlying?: {
      dir: 1 | -1; stop: number | null; target: number | null; source: string;
      /** The perp's price as the option filled in; `entryApprox`: the perp that minute, for a trade from before it was kept. */
      entry?: number | null; entryApprox?: boolean;
    } | null;
    entry: { type: 'limit' | 'market'; limitPrice?: number; timeoutMs: number; marketFallback: boolean };
    takeProfitPrice: number | null;
    stopPrice: number | null;
    /**
     * Why there is no stop, where a fixed one was overtaken by the fill.
     *
     * `stopAt: 70` means seventy whatever the entry -- until the entry fills at
     * seventy-five, and the stop is suddenly under the position. The engine
     * refuses to place it rather than closing the trade a second after opening
     * it, and this is what it says instead. Absent from an older server.
     */
    exitProblem?: string | null;
    /**
     * How each exit was asked for: a leg here follows the fill (a % or points);
     * a leg absent is a fixed price. Absent from an older server.
     */
    exitAsk?: { takeProfitPct?: number; takeProfitPoints?: number; stopLossPct?: number; stopLossPoints?: number } | null;
    leverage?: number;
    /**
     * A bought option's own target and stop, off the price paid: a share (0.5 = 50%), points, or a price.
     * The target rests at Delta as a sale; the stop is judged by the desk on the bid. Absent on a short.
     */
    longExits?: {
      target?: { mode: 'pct' | 'points' | 'price'; value: number } | null;
      stop?: { mode: 'pct' | 'points' | 'price'; value: number } | null;
    } | null;
    /** The broker account the trade was placed as. Absent from an older server, null from before accounts. */
    accountId?: number | null;
  };
  /** The exchange's own figures, not a second opinion computed here. */
  live?: {
    markPrice: number | null;
    /**
     * The book, both sides.
     *
     * Closing a short is a *buy*, so the ask is what leaving costs — the same
     * reason the board shows a seller the bid. The gap between the two is the
     * cost of leaving, and on a thin far strike that gap is most of the
     * decision.
     */
    bid?: number | null;
    ask?: number | null;
    unrealisedPnl: number | null;
    /** Share of the credit already decayed away. 0.35 means a third is banked. */
    decayed: number | null;
    liquidationPrice: number | null;
    /** What Delta reports. Kept for comparison; not what the screen shows. */
    exchangePnl?: number | null;
    /** What closing everything now would leave, after every charge in and out. */
    netIfClosedUsd?: number | null;
    /** The money this position holds at Delta: spot ÷ leverage per contract for a sale, the premium for a buy. Absent from an older server. */
    marginUsd?: number | null;
  };
  /** Delta's fee + 18% GST, per fill, by the statement's own formula. */
  charges?: { entryUsd: number; exitUsd: number; paidUsd: number; toCloseUsd: number };
  /** Booked P&L after the charges paid so far. */
  netRealisedUsd?: number;
  /**
   * The protective orders actually resting on the exchange.
   *
   * Not the plan. The plan is what was asked for; this is what will fill.
   */
  onBook?: { target: number | null; stop: number | null } | null;
  /**
   * A sold option's stop, its last line (1 Dec 2026; server `backstopOf`): the most the desk's fallback buys back at,
   * kept inside the close-out. Null for a buy, or with no stop; absent from an older server.
   */
  guard?: { backstop: number | null } | null;
};

export type Quote = {
  symbol: string;
  bid: number | null;
  ask: number | null;
  bidSize: number | null;
  askSize: number | null;
  mark: number | null;
  ts: number;
};

export type ProductSpec = {
  symbol: string;
  productId: number;
  underlying: string;
  optionSide: OptionSide;
  strike: number;
  expiryTs: number;
  tickSize: number;
  lotSize: number;
  contractValue: number;
  state: 'live' | 'expired' | 'halted' | 'unknown';
  /** Delta's own words for a contract it does not trade (server `ProductSpec.venueStatus`, 31 Dec 2026). */
  venueStatus?: string;
};

export type PrecheckFailure = { code: string; message: string };

export type ExchangePosition = {
  symbol: string;
  productId: number;
  size: number;
  entryPrice: number | null;
  unrealisedPnl: number | null;
  markPrice?: number | null;
  liquidationPrice?: number | null;
};

/** An open trade as the header's short answer carries it (`GET /api/trade/status?view=brief`, 19 Dec 2026). */
export type BriefTrade = Pick<Trade, 'tradeId' | 'symbol' | 'position' | 'alarm' | 'updatedAt' | 'account'> & {
  live?: Pick<NonNullable<Trade['live']>, 'unrealisedPnl'>;
};
/** The status with each open trade cut to that: every figure is the whole answer's. A whole status is one too. */
export type BriefStatus = Omit<TradeStatus, 'open'> & { open: BriefTrade[] };

export type TradeStatus = {
  mode: 'live' | 'paper';
  live: boolean;
  /** Whether the switch can be thrown at all from this server. */
  canGoLive: boolean;
  /** Why it cannot be thrown right now, if it cannot. */
  switchBlockedBy: string | null;
  balanceUsd: number | null;
  /** Delta's wallet balance (its app's FNO wallet / account value); null where the exchange does not say. */
  walletUsd?: number | null;
  /** Delta's margin in use: the wallet balance less what is available. */
  marginUsedUsd?: number | null;
  /** Every open position added up. */
  unrealisedPnlUsd?: number;
  /** Booked since 00:00 IST (`startOfDayIst`), in USD. */
  realisedTodayUsd?: number;
  /** Losses booked since 00:00 IST, in USD. */
  lossTodayUsd?: number;
  /** The day so far, since 00:00 IST (the market's "today" move is from 05:30, Delta's UTC day): booked, still open, Delta's charges, and the net of all three -- if everything closed now: open at the ask, the charges to close in `chargesUsd` (5 Nov 2026). */
  today?: { realisedUsd: number; unrealisedUsd: number; chargesUsd: number; netUsd: number; lossUsd?: number; profitUsd?: number };
  positions: ExchangePosition[];
  open: Trade[];
  alarms: { tradeId: string; message: string; at: number }[];
  /**
   * Fill alerts. `configured` is whether Telegram is set up on the server at
   * all — a deployment question — and `on` is whether messages are wanted right
   * now. Absent on a server that predates the switch, which reads as on.
   */
  /** `reportsOnly` (16 Dec 2026): with alerts on, only the day's report goes to Telegram. */
  alerts?: { configured: boolean; on: boolean; reportsOnly?: boolean };
  /**
   * How much more this account can sell, and buy, right now: the order gates' own numbers, worked out before an
   * order. Absent on a server from before it.
   */
  room?: TradeRoom;
  /**
   * Set only on a status made here by adding several accounts' together (lib/merge-status.ts, the "All accounts"
   * tab): who is in it, each one's own figures, and the day's loss budget left -- each account's own limit less
   * its own losses, added up, since one account at its limit does not use up another's.
   */
  combined?: {
    accounts: { id: number; name: string; totalUsd: number | null; availableUsd: number | null; openPnlUsd: number; netTodayUsd: number; positions: number }[];
    lossLeftUsd: number;
    lossLimitUsd: number;
  };
  limits: {
    maxLeverage: number;
    maxQuoteAgeMs: number;
    maxSpreadPct: number;
    minBookCoverage: number;
    maxShortContracts: number;
    maxDailyLossUsd: number;
    /** Whether the day's loss budget stops new orders (13 Oct 2026). Absent on a server from before the switch: on. */
    dailyLossOn?: boolean;
    minPremiumUsd: number;
    allowPyramiding: boolean;
  };
};

export type OrderDraft = {
  symbol: string;
  side: OptionSide;
  strike: number;
  expiryTs: number;
  lots: number;
  /** 1 to 200. Sets the margin, and how close the close-out sits. */
  leverage: number;
  /** null means take the book at market. */
  limitPrice: number | null;
  /** 0 to 0.99. Zero means no target. */
  takeProfitPct?: number;
  /** 0 upwards; above 1 is allowed. Zero means no stop. */
  stopLossPct?: number;
  /** The target as points under the entry. Above zero, it replaces the percentage. */
  takeProfitPoints?: number;
  /** The stop as points over the entry. Above zero, it replaces the percentage. */
  stopLossPoints?: number;
  /** The target as the price itself. Wins over points and percentage. */
  takeProfitPrice?: number;
  /** The stop as the price itself: sold at 16, 70 is 54 points over. */
  stopPrice?: number;
  /**
   * Seconds to wait for a resting order before crossing the spread.
   * Zero means wait for as long as it takes.
   */
  convertToMarketAfterSec?: number;
};

export type Preview = {
  mode: 'live' | 'paper';
  ok: boolean;
  failures: PrecheckFailure[];
  quote: Quote | null;
  product: ProductSpec | null;
  size: number;
  /** BTC per contract. A quoted price times this is the money. */
  contractValue: number;
  creditUsd: number;
  /** Delta's fee + 18% GST to open this order. */
  entryChargesUsd?: number | null;
  worstCaseLossUsd: number | null;
  stopPrice: number | null;
  takeProfitPrice: number | null;
  /** What you keep if the target fills. */
  targetProfitUsd: number | null;
  leverage: number;
  spot: number | null;
  /** Margin the exchange will hold for the whole position, in USD. */
  marginUsd: number | null;
  /** Where the exchange closes the position out. Above where you sold. */
  liquidationPrice: number | null;
  /** Lots the balance could carry at this leverage. */
  maxLots: number | null;
};

/** What adding to a position would do, priced, with every gate's answer. */
/**
 * What closing this many contracts would book, from the server's own
 * arithmetic. Mirrors `trading/close-preview.ts`.
 *
 * The figures are about *this close*, not the trade: what it books, what
 * leaving costs, and the two netted. What was banked before and paid before
 * stays out of them -- the card's own "if closed now" answers that.
 */
export type ClosePreview = {
  ok: boolean;
  reason: string | null;
  held: number;
  lots: number;
  remaining: number;
  closesAll: boolean;
  buysBackAt: number | null;
  /** True when the price shown is the mark, because the book had no offer. */
  atMark: boolean;
  bookedUsd: number | null;
  chargesUsd: number | null;
  netUsd: number | null;
};

export type AddPreview = {
  mode: 'live' | 'paper';
  ok: boolean;
  /** Why not, in words. With no failures it is the trade itself that cannot take an add. */
  reason: string | null;
  failures: PrecheckFailure[];
  /** Where the sell starts, and the lowest it may walk to. */
  startPrice: number;
  floorPrice: number;
  /** The book as it is, so the sheet can say what the walk will actually do. */
  bid?: number | null;
  ask?: number | null;
  /** False when the floor is at or above the start: the order rests, it never crosses. */
  canWalk?: boolean;
  quote?: Quote | null;
  size?: number;
  newSize?: number;
  newAvgPrice?: number;
  creditUsd?: number;
  entryChargesUsd?: number;
  marginUsd?: number | null;
};

export type AddDraft = {
  tradeId: string;
  lots: number;
  /** null starts at the offer. A typed price is also the floor. */
  limitPrice: number | null;
  chaseSeconds?: number;
  timeoutMin?: number;
};

export type PlaceResult =
  | { mode: 'live' | 'paper'; ok: true; trade: Trade }
  | { mode: 'live' | 'paper'; ok: false; failures: PrecheckFailure[]; trade: Trade };

export type OrderStatus = 'completed' | 'pending' | 'rejected' | 'cancelled';

/** A trade as it appears in the order book, looking backwards. */
export type OrderRecord = Trade & {
  status: OrderStatus;
  /** One line saying what happened. */
  outcome: string;
  /** A cancelled order whose own wait ran out with nothing filled: shown as "Expired", not as one taken off by hand. */
  expired?: boolean;
  openedAt: number;
};

export type OrderHistory = {
  from: string;
  to: string;
  counts: Partial<Record<OrderStatus, number>>;
  trades: OrderRecord[];
};

/** The signal a signal strategy traded (server: trading/engine.ts `TradeSignal`). */
export type TradeSignal = {
  method: string; n: number; name: string; mode: 'mtf' | 'single'; tf: string; dir: 1 | -1; triggerTime: number;
  /** The strike's delta when it was sold, as a size (30 Nov 2026; server `TradeSignal.delta`). Absent before it was kept. */
  delta?: number | null;
  /** The delta was read off the option's minute record at the entry: a trade from before it was kept. */
  deltaApprox?: boolean;
};

/** Status `room`: the room left to sell on one account (server: trade.routes.ts `roomOf`). Selling only. */
export type TradeRoom = {
  freeUsd: number | null;
  sell: { limit: number; held: number; byLimit: number; byMargin: number | null; perLotUsd: number | null; lots: number };
};
