/**
 * The vocabulary of a live trade.
 *
 * Everything here is data. No function in this file talks to an exchange, so a
 * test can build any situation -- a partial fill, a gap through the stop, a
 * restart with an open position -- without a network.
 */

export type OptionSide = 'CE' | 'PE';
export type OrderSide = 'buy' | 'sell';
/**
 * `stop_market` and `take_profit_market` are both triggered orders: they sit
 * dormant until the mark reaches a level, then buy at the market.
 *
 * A target used to be a plain resting `limit` buy, and that is a different
 * thing entirely. A limit buy at 1.10 fills only when somebody *offers* at or
 * below 1.10 -- so on a book of 0.50 bid / 1.50 offered it sits there while the
 * mark falls straight through 1.10 and keeps going. Which is exactly what
 * happened: a position marked at 1.00 against a target of 1.10, still open.
 */
export type OrderType = 'limit' | 'market' | 'stop_market' | 'stop_limit' | 'take_profit_market';
/*
 * `stop_limit` is what the desk actually places for a stop now. `stop_market`
 * stays readable: orders placed before 12 September 2026 are still on the book,
 * and a leg the reconciler cannot recognise is a leg it cannot cancel.
 *
 * The change was forced by Delta. A stop market order is validated for price
 * impact when it is *placed*, and an option with no orderbook has nothing to
 * validate against -- so Delta answered `unsupported` and the position had no
 * stop on the exchange at all. A limit order is accepted with no book.
 */
/*
 * Nothing places a `take_profit_market` any more -- Delta fired them the moment
 * they landed, which cost real money, so the target rests as a plain limit and
 * the level is watched by the engine instead. The type stays because orders
 * placed before that are still readable: a leg this desk cannot recognise on
 * the way back is a leg the reconciler cannot cancel.
 */

/** What the exchange says about one order. Local belief never overrides this. */
export type OrderStatus =
  | 'pending'      // we have sent it and have not heard back
  | 'open'         // resting on the book
  | 'partial'      // some size done, some resting
  | 'filled'
  | 'cancelled'
  | 'rejected'
  | 'unknown';     // the request timed out; we do not know if it exists

export type OrderRole = 'entry' | 'take_profit' | 'stop_loss' | 'exit';

export type PlaceOrderRequest = {
  /** Ours, not the exchange's. The same id is never sent twice with a different
   * intent, which is what makes a retry safe after a network timeout. */
  clientOrderId: string;
  symbol: string;
  productId: number;
  side: OrderSide;
  type: OrderType;
  /** Contracts, not lots. Whole numbers only. */
  size: number;
  /** Required for `limit` and `stop_limit`; ignored otherwise. Already rounded to the tick. */
  limitPrice?: number;
  /** Required for `stop_market` and `stop_limit`: the level that arms it. */
  stopPrice?: number;
  /** An exit must never be able to open a position on the other side. */
  reduceOnly?: boolean;
  /**
   * What a stop order is armed by at the venue: Delta's mark (the default) or the last trade (21 Oct 2026, the
   * backstop of a cheap option: `backstopTriggerFor`). Ignored for other orders.
   */
  triggerOn?: 'mark' | 'last';
  role: OrderRole;
};

export type ExchangeOrder = {
  orderId: string;
  clientOrderId: string | null;
  symbol: string;
  /** Needed to cancel it: Delta wants the product alongside the order id. */
  productId: number;
  side: OrderSide;
  type: OrderType;
  size: number;
  /** Contracts done so far. */
  filledSize: number;
  /** Size-weighted average of the actual fills, not the price we asked for. */
  averageFillPrice: number | null;
  limitPrice: number | null;
  stopPrice: number | null;
  status: OrderStatus;
  reduceOnly: boolean;
  createdAt: number;
  updatedAt: number;
  /** Present when the exchange refused it. */
  reason?: string;
};

export type ExchangePosition = {
  symbol: string;
  productId: number;
  /** Negative is short. Zero means flat; the row may not exist at all. */
  size: number;
  entryPrice: number | null;
  /** The exchange's own mark-to-market. Its number, not a second opinion. */
  unrealisedPnl: number | null;
  /** What the option is worth right now, by the exchange's mark. */
  markPrice: number | null;
  /** Where the exchange would close the position out. */
  liquidationPrice: number | null;
};

export type ProductSpec = {
  symbol: string;
  productId: number;
  underlying: string;      // 'BTC'
  optionSide: OptionSide;
  strike: number;
  /** Epoch seconds. */
  expiryTs: number;
  /** Smallest price increment the exchange will accept. */
  tickSize: number;
  /** Contracts per lot. */
  lotSize: number;
  /** BTC per contract, for margin and P&L. */
  contractValue: number;
  state: 'live' | 'expired' | 'halted' | 'unknown';
  /**
   * Delta's own words for a contract it does not trade (31 Dec 2026): its `trading_status`, or its `state` when that is
   * not live -- so a refusal can say what Delta said ("Delta Exchange stopped ... (Delta: disrupted_post_only)").
   */
  venueStatus?: string;
};

export type Quote = {
  symbol: string;
  bid: number | null;
  ask: number | null;
  bidSize: number | null;
  askSize: number | null;
  mark: number | null;
  /** When this quote was produced, epoch ms. Staleness is measured from here. */
  ts: number;
};

/** A single fill, kept individually so an average is computed and never assumed. */
export type Fill = {
  orderId: string;
  role: OrderRole;
  side: OrderSide;
  size: number;
  price: number;
  ts: number;
};

/**
 * Where a trade is in its life.
 *
 * `unprotected` is not a normal step. It means contracts are at risk with no
 * stop behind them, and it is the one phase that should wake somebody up.
 */
export type TradePhase =
  | 'precheck'
  | 'entry_pending'
  | 'entry_unknown'     // submit timed out; reconcile before doing anything else
  | 'position_open'     // filled, protection not on yet
  | 'unprotected'       // filled, protection FAILED -- alarm
  | 'protected'
  | 'exit_pending'
  | 'flat'
  | 'aborted';          // never held a position

export type ProtectionOrders = {
  takeProfit: string | null;   // clientOrderId
  stopLoss: string | null;
  /**
   * Contracts the resting protection actually covers.
   *
   * Without this, a target placed while 26 contracts were filled still read as
   * "protected" once the entry finished at 425, and nothing ever resized it --
   * 399 contracts on the book with no exit behind them. An id proves an order
   * exists; only the size proves it covers the position.
   */
  size?: number;
  /**
   * The trigger the stop order rests at at Delta -- the backstop (8 Oct 2026). An id proves the stop exists; this
   * proves it rests where it should. Absent on a record from before it was kept, which is then re-placed once.
   */
  stopAt?: number | null;
};

/**
 * A buy-back working against this position, when there is one.
 *
 * Kept because "how much of it is being closed" cannot be read from the
 * position alone. A close for the whole position ends the trade; a close for
 * part of it leaves a position that still wants a target and a stop, and the
 * two have to be told apart the moment the fill lands rather than guessed at
 * from the numbers afterwards.
 *
 * Absent on records written before closing part of a position was possible,
 * which reads as "the whole of it" -- what those closes were.
 */
export type ExitWorking = {
  clientOrderId: string;
  /** Contracts asked for. */
  size: number;
  /** Contracts held when it was sent, so "enough bought back" is answerable. */
  heldBefore: number;
  /** False when this close deliberately leaves part of the position on. */
  all: boolean;
  submittedAt: number;
  /**
   * One order closing several trades of a contract (18 Dec 2026, `close-together.ts`): this trade's part of it is the lots
   * from `offset` to `offset + size` of its fill. Absent on a close of the trade's own.
   */
  offset?: number;
};

export type TradeState = {
  tradeId: string;
  symbol: string;
  productId: number;
  optionSide: OptionSide;
  /**
   * BTC per contract, carried on the trade.
   *
   * The machine needs it to turn a price difference into money, and it has to
   * be the value from the day the trade was opened rather than whatever the
   * product says now -- a journal that reprices history is not a journal.
   */
  contractValue: number;
  phase: TradePhase;
  /** Signed contracts we believe we hold. Short is negative. */
  position: number;
  /** What we asked for at entry, in contracts. */
  requestedSize: number;
  entrySize: number;
  entryAvgPrice: number | null;
  exitSize: number;
  exitAvgPrice: number | null;
  entryOrderId: string | null;
  protection: ProtectionOrders;
  /**
   * Whether this trade asked for a **stop**.
   *
   * Specifically a stop, not protection in general. A target that fails to go
   * on is a nuisance; a stop that fails to go on is contracts at risk with
   * nothing behind them, and only the second is an alarm. Conflating them
   * reported "POSITION UNPROTECTED" for a trade that had deliberately chosen to
   * run without a stop, which is how a real alarm gets ignored.
   */
  wantsProtection: boolean;
  /** Set once an exit is winning, so the loser can be cancelled exactly once. */
  exitWinner: OrderRole | 'manual' | null;
  realisedPnl: number;
  fills: Fill[];
  /** Why we stopped, or what is wrong. Shown to a human. */
  note: string | null;
  /** Raised when a position is live with no protection behind it. */
  alarm: string | null;
  /**
   * A sell working to add to this position, when there is one.
   *
   * Only ever one at a time, and never while the entry itself is still working.
   * Absent on records written before adds existed, which reads as none.
   */
  adding?: AddWorking | null;
  /** Contracts added to the position after its entry, across every add. Absent reads as 0. */
  addedSize?: number;
  /**
   * A buy-back working against this position, when there is one.
   *
   * Cleared the moment it has bought back what it asked for. While it is set
   * the desk does not re-protect, because a resting stop plus a reduce-only
   * buy for the same contracts is two orders closing one position.
   */
  closing?: ExitWorking | null;
  /**
   * Why the desk last closed, in its words ("BTC perp at 84,590 reached the
   * signal's stop 84,600"), from the close it sent. For the exit alert and the
   * screens; absent on a target or stop that filled at Delta.
   */
  exitReason?: string | null;
  /**
   * The BTC perp's last trade at this trade's first entry fill and its last exit fill, for a trade with exits on
   * the perp (a signal strategy's): the points the trade actually went in and came out at, on the perp.
   */
  perpEntry?: number | null;
  perpExit?: number | null;
  updatedAt: number;
};

/**
 * One add to an open position: more of the same contract, sold under the same
 * trade, so the position, its average price, its target and its stop stay one
 * thing -- as they are on Delta, which nets a contract into one position.
 */
export type AddWorking = {
  clientOrderId: string;
  /**
   * The id the exchange gave it in the acknowledgement, when there was one.
   * The lookup of last resort: an order the venue has numbered is an order the
   * venue has, whatever a filtered query says. Absent on an add whose submit
   * got no answer, and on records written before it was kept.
   */
  orderId?: string;
  /** Contracts asked for. */
  size: number;
  /** Where the sell started. */
  limitPrice: number;
  submittedAt: number;
  /** Epoch ms. Whatever has not filled by then is cancelled. */
  deadline: number;
  /** Walked toward the bid like an entry, never below `floorPrice`. Null rests where it started. */
  chase: { steps: number; everyMs: number; maxCrossSpreadPct: number | null } | null;
  floorPrice: number;
  /** True when the submit got no answer: the order is looked for, never sent again. */
  unknown: boolean;
  /**
   * Contracts the entry had sold before this add. Entry fills past this many
   * are the add's -- the entry is finished before an add may start, so nothing
   * else can be selling.
   */
  entrySizeBefore: number;
  /** What caused it: the other leg's target, or a person at the desk. */
  source: AddSource;
};

/**
 * Where an add came from.
 *
 * The strategy adds when the other leg's target buys contracts back, and says
 * which leg and how many; a person adds from the position card and needs no
 * reason. Records written before the second kind existed carry the first shape
 * and read as it -- nothing in them changes.
 */
export type AddSource =
  | { tradeId: string; optionSide: OptionSide; boughtBack: number }
  | { manual: true };

/** True for an add a person asked for, as opposed to one the strategy made. */
export const isManualAdd = (s: AddSource): s is { manual: true } => 'manual' in s;

export type TradeEvent =
  | { t: 'precheck_failed'; reason: string; at: number }
  | {
      t: 'entry_submitted'; clientOrderId: string; size: number; at: number;
      /**
       * The option's book as the gates read it, a moment before the order went (4 Oct 2026). Kept so the
       * cost of an entry can be measured -- the fill against this bid, ask and their middle -- before
       * anything about how entries are priced is changed. Absent on older rows and when no quote was read.
       */
      quote?: { bid: number | null; ask: number | null; mark: number | null; at: number };
      /** The limit the order was sent at; absent for a market order. */
      limitPrice?: number;
    }
  | { t: 'entry_submit_unknown'; at: number }
  | { t: 'entry_rejected'; reason: string; at: number }
  | {
      t: 'fill'; role: OrderRole; side: OrderSide; size: number; price: number; orderId: string; at: number;
      /** The BTC perp's last trade (fresh) the moment this fill was seen -- a signal trade's perp entry and exit. */
      perp?: number | null;
      /**
       * The book on the desk's board the moment an exit's fill was seen (29 Nov 2026: "close ana time ask bid market price"):
       * bid, ask, mark and the board's own time for them. Absent on an entry, with no board, and on fills before it.
       */
      book?: { bid: number | null; ask: number | null; mark: number | null; at: number } | null;
    }
  | { t: 'entry_timeout'; at: number }
  /** A signal's entry taken off the book unfilled because the perp reached the signal's stop or target first (18 Oct 2026). */
  | { t: 'entry_withdrawn'; reason: string; at: number }
  | { t: 'entry_cancelled'; remaining: number; at: number }
  | {
      t: 'protection_placed';
      takeProfit: string | null;
      stopLoss: string | null;
      /** Contracts it covers, so a later fill can be seen to have outgrown it. */
      size?: number;
      /** The trigger the stop order rests at -- the backstop (8 Oct 2026). Absent on a record from before it was kept. */
      stopAt?: number | null;
      at: number;
    }
  /**
   * `leg`: the one leg that failed where only one did (18 Oct 2026). A target that did not go on while the stop rests
   * is a note, not an unprotected position (`machine.ts`). Absent: the stop, both, or not said (an older record).
   */
  | {
      t: 'protection_failed'; reason: string; at: number; leg?: 'take_profit' | 'stop_loss';
      /**
       * A close of the desk's own that did not go out (25 Nov 2026): refused, or given up after `MAX_CLOSE_TRIES`. With
       * the stop still resting -- its cancel never went through -- the position is covered and stays protected; with
       * none, it is unprotected and the stop goes back on. Either way no close is working any more.
       */
      close?: boolean;
      /**
       * The stop's change did not go on, but the stop already at Delta was left resting where it was (2 Dec 2026, 12:35
       * IST: the 12:30 step's edits met Delta's rate limit, the desk fell back to cancel-and-replace, the cancels were
       * refused too, and three positions whose stops never moved were called "POSITION UNPROTECTED"). Written only with
       * `DESK_QUOTA_SAFE` on: the position is covered, and the change is tried again once Delta's wait is over.
       */
      stopRests?: boolean;
    }
  | {
      t: 'exit_submitted';
      role: OrderRole | 'manual';
      clientOrderId: string;
      /**
       * What this close is buying back, when it is a close the desk sent.
       * Absent on protection legs, and on events written before part of a
       * position could be closed -- both of which mean the whole position.
       */
      closing?: ExitWorking;
      /** Why the desk closed, in words, when it was the desk's own decision (a stop, an underlying level, the exit time). */
      reason?: string;
      /**
       * Who judged a stop on the option's offer (22 Oct 2026): the fast watch, a look a second (`stop-watch.ts`), or
       * the loop's own pass over each trade -- which is all there is while the watch stands down. Absent on any other
       * close, and on events written before.
       */
      via?: 'watch' | 'loop';
      /** How old the quote the stop was judged on was, by Delta's own time (`market/venue-time.ts`), in ms. */
      quoteAgeMs?: number;
      /** Where that quote came from: the board in memory (the socket, dated by Delta), or a request to Delta. */
      quoteFrom?: 'board' | 'rest';
      at: number;
    }
  /** `reason`: the exchange's own, where it cancelled the order itself (Delta's `cancellation_reason`). */
  | { t: 'sibling_cancelled'; role: OrderRole; at: number; reason?: string }
  /** The exchange's own answer. It always wins over what we thought. */
  | { t: 'reconciled'; position: number; at: number; note?: string }
  /** More of the same contract was sent, to add to the position. */
  | { t: 'add_submitted'; add: AddWorking; at: number }
  /** The add is over: filled, cut off at its window, refused, or never found. */
  | { t: 'add_done'; filled: number; reason: string; at: number }
  | { t: 'aborted'; reason: string; at: number }
  /**
   * A strategy's time-based exits, said on the trade (owner, 12 Oct 2026: "the phone's timeline should show the
   * dynamic target -- only when it is on"). Written by the exit stepper alone, so only a trade of a strategy with
   * time steps ever has one: `schedule` once, what the day's steps are; `moved` each time a step moves its target
   * or stop. A note and nothing more -- it changes nothing about the trade (`applyEvent` passes it through).
   */
  /*
   * A time step's note; a target held off the book (`kind: 'held'`, 14 Oct 2026): `until` the moment it may go back,
   * null for the rest of the trade -- written down rather than remembered, so a restart keeps the hold; or an exit the
   * trade no longer wanted, swept off the book (`kind: 'swept'`). None of them changes the trade's state.
   */
  /**
   * `held`'s `sharedWith`: the contract's other open trades when the target was held (18 Oct 2026) -- fewer of them
   * later is room on the position again, and `released` ends the hold (`releaseHeldTarget`).
   */
  | {
    t: 'exit_step'; kind: 'schedule' | 'moved' | 'held' | 'released' | 'swept'; title: string; detail?: string; until?: number | null; sharedWith?: number;
    /** `held`'s cause (19 Oct 2026): Delta's "no reduce-only room" -- ended once the room is read back -- or a run of cancels with none. */
    cause?: 'no-room' | 'churn';
    at: number;
  };
