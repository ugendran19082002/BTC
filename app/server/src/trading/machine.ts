import type { Fill, OrderRole, TradeEvent, TradePhase, TradeState, OptionSide } from './types.js';

/**
 * The trade lifecycle as a pure reducer.
 *
 * Two rules run through all of it:
 *
 *  1. The position is *counted from fills*, never assumed from what we asked
 *     for. A request for 100 that fills 40 is a position of 40. Everything
 *     downstream -- the stop size, the target size, the P&L -- reads the count.
 *
 *  2. `reconciled` is the exchange speaking, and it always wins. If it says the
 *     position is zero, the position is zero, whatever we thought a moment ago.
 *
 * Nothing here does I/O, so every case in the test matrix can be built by hand.
 */

export function initialTrade(args: {
  tradeId: string;
  symbol: string;
  productId: number;
  optionSide: OptionSide;
  requestedSize: number;
  at: number;
  /** False when the trade deliberately runs without a stop. */
  wantsProtection?: boolean;
  /** BTC per contract. Delta's daily options are 0.001. */
  contractValue?: number;
}): TradeState {
  return {
    tradeId: args.tradeId,
    symbol: args.symbol,
    productId: args.productId,
    optionSide: args.optionSide,
    contractValue: args.contractValue ?? 0.001,
    phase: 'precheck',
    position: 0,
    requestedSize: args.requestedSize,
    entrySize: 0,
    entryAvgPrice: null,
    exitSize: 0,
    exitAvgPrice: null,
    entryOrderId: null,
    protection: { takeProfit: null, stopLoss: null },
    wantsProtection: args.wantsProtection ?? true,
    exitWinner: null,
    realisedPnl: 0,
    fills: [],
    note: null,
    alarm: null,
    adding: null,
    addedSize: 0,
    updatedAt: args.at,
  };
}

export const isExit = (role: OrderRole) => role !== 'entry';

/** Size-weighted, over the fills that actually happened. */
function averageOf(fills: Fill[], want: (f: Fill) => boolean): { size: number; avg: number | null } {
  let size = 0;
  let notional = 0;
  for (const f of fills) {
    if (!want(f)) continue;
    size += f.size;
    notional += f.size * f.price;
  }
  return { size, avg: size > 0 ? notional / size : null };
}

/**
 * Bought to open (a long), read off the record itself: its entry fills are buys. Every trade before
 * 5 Oct 2026 was sold to open, so an entry that is a sale -- or a trade with no fill yet -- is a short.
 */
export const isLong = (s: Pick<TradeState, 'fills'>): boolean =>
  s.fills.find((f) => f.role === 'entry')?.side === 'buy';

/**
 * Sold to open: profit is (what we took in) - (what we paid to get out), over the size actually closed.
 * Bought to open, it is the other way round: (what it was sold for) - (what was paid for it).
 */
function realised(
  entryAvg: number | null,
  exitAvg: number | null,
  closed: number,
  contractValue: number,
  long = false,
): number {
  if (entryAvg === null || exitAvg === null || closed <= 0) return 0;
  return (long ? exitAvg - entryAvg : entryAvg - exitAvg) * closed * contractValue;
}

export function applyEvent(prev: TradeState, e: TradeEvent): TradeState {
  const s: TradeState = { ...prev, fills: [...prev.fills], protection: { ...prev.protection }, updatedAt: e.at };

  switch (e.t) {
    case 'precheck_failed':
      return { ...s, phase: 'aborted', note: e.reason };

    case 'entry_submitted':
      return { ...s, phase: 'entry_pending', entryOrderId: e.clientOrderId, requestedSize: e.size };

    case 'entry_submit_unknown':
      // We do not know whether the exchange has this order. Sending another one
      // is how you end up short twice. The engine must reconcile from here.
      return {
        ...s,
        phase: 'entry_unknown',
        note: 'submit timed out — position and orders must be read back before anything else',
      };

    case 'entry_rejected':
      return { ...s, phase: 'aborted', note: e.reason };

    case 'fill': {
      s.fills.push({ orderId: e.orderId, role: e.role, side: e.side, size: e.size, price: e.price, ts: e.at });
      // The perp where it went in (the first entry fill) and where it came out (the last exit fill).
      if (e.perp != null) {
        if (e.role === 'entry') s.perpEntry ??= e.perp;
        else s.perpExit = e.perp;
      }
      const entry = averageOf(s.fills, (f) => f.role === 'entry');
      const exit = averageOf(s.fills, (f) => isExit(f.role));
      s.entrySize = entry.size;
      s.entryAvgPrice = entry.avg;
      s.exitSize = exit.size;
      s.exitAvgPrice = exit.avg;
      // short position: everything sold, less everything bought back (negative while held).
      // long position: everything bought, less everything sold back (positive while held).
      // Written this way round so a fully closed trade is 0 and never -0.
      const long = isLong(s);
      s.position = long ? entry.size - exit.size : exit.size - entry.size;
      s.realisedPnl = realised(s.entryAvgPrice, s.exitAvgPrice, exit.size, s.contractValue, long);

      if (isExit(e.role)) {
        if (s.position === 0) {
          s.closing = null;
          // The exit that closes the position is the winner; the other leg is
          // now a live order with nothing to protect, so it has to go.
          if (s.exitWinner === null) s.exitWinner = e.role === 'exit' ? 'manual' : e.role;
          s.phase = 'flat';
          s.alarm = null;
          return s;
        }
        /*
         * Part of the position bought back, part still short.
         *
         * A target or stop that fills in pieces is still working: its order
         * rests on for the rest. It used to win on its first piece, which took
         * the stop off as its "sibling" and put the trade in exit_pending --
         * where the desk neither re-protects nor watches the stop. On 11
         * September a 425 target filled 203 and left 222 short; with a stop,
         * those 222 would have had none. The trade stays as it was, and the
         * engine resizes the other leg to what is left.
         *
         * A market exit in pieces is different: siblings were cancelled before
         * it was sent, and it is still closing.
         */
        if (e.role === 'exit') {
          const closing = s.closing ?? null;
          /*
           * A close asked for by size, and it has bought back what it asked
           * for: this is not a close that failed halfway, it is the close
           * doing exactly what it was sent to do.
           *
           * The position that is left is a position again -- so the trade goes
           * back to `position_open`, which is what "held, with no protection
           * on it yet" means here, and the next poll puts a target and a stop
           * back over what is left. `exitWinner` stays null on purpose: it
           * exists to cancel the losing leg of a race, and nothing raced.
           */
          if (closing && !closing.all && closing.heldBefore - Math.abs(s.position) >= closing.size) {
            s.closing = null;
            s.phase = 'position_open';
            return s;
          }
          if (s.exitWinner === null) s.exitWinner = 'manual';
          s.phase = 'exit_pending';
        }
        return s;
      }

      // an entry fill. While an add is working, the entry itself is finished --
      // an add is refused until it is -- so every entry fill now is the add's.
      if (s.adding) s.addedSize = (s.addedSize ?? 0) + e.size;
      if (s.phase === 'entry_pending' || s.phase === 'entry_unknown' || s.phase === 'precheck') {
        s.phase = 'position_open';
      }
      return s;
    }

    case 'entry_timeout':
      // Not a state of its own: the engine cancels, and the cancel result is
      // what moves us on. Recorded so the reason survives a restart.
      return { ...s, note: 'entry not filled in time — cancelling the rest' };

    case 'entry_withdrawn':
      // As the timeout: the cancel's result moves us on; the reason is kept.
      return { ...s, note: `entry withdrawn — ${e.reason}` };

    case 'entry_cancelled':
      if (s.entrySize === 0) return { ...s, phase: 'aborted', note: 'entry cancelled unfilled — no position taken' };
      return {
        ...s,
        phase: s.phase === 'entry_pending' || s.phase === 'entry_unknown' ? 'position_open' : s.phase,
        note: `filled ${s.entrySize} of ${s.requestedSize}, cancelled the remaining ${e.remaining}`,
      };

    case 'protection_placed':
      return {
        ...s,
        phase: s.position === 0 ? 'flat' : 'protected',
        protection: {
          takeProfit: e.takeProfit,
          stopLoss: e.stopLoss,
          // Falls back to the position at the moment it was placed, so a record
          // written before this field existed still reads sensibly.
          size: e.size ?? Math.abs(s.position),
          // The level the stop rests at, so a change of level is seen -- not only a missing order.
          ...(e.stopAt !== undefined ? { stopAt: e.stopAt } : {}),
        },
        alarm: null,
      };

    case 'protection_failed':
      // Only an alarm when a stop was asked for. A trade that chose to run
      // without one is not malfunctioning, and a target that failed to go on
      // leaves nothing extra at risk -- the note records it either way.
      if (s.position === 0) return { ...s, phase: 'flat', alarm: null };
      if (!s.wantsProtection) return { ...s, note: `could not place the target: ${e.reason}` };
      // The target alone, with the stop resting at the exchange: the position is covered, its target is not on (18 Oct 2026:
      // 49 "POSITION UNPROTECTED" alarms over positions whose stops never moved, in Delta's cancel-only half hour).
      if (e.leg === 'take_profit' && s.protection.stopLoss) return { ...s, note: `could not place the target: ${e.reason}` };
      // A change refused with the stop left resting where it was (`stopRests`, 2 Dec 2026): covered, not unprotected.
      if (e.stopRests && s.protection.stopLoss) {
        const was = s.phase === 'unprotected';
        return { ...s, phase: was ? 'protected' : s.phase, alarm: was ? null : s.alarm, note: `exits not moved yet: ${e.reason} -- the stop is still on` };
      }
      // A close that did not go out (25 Nov 2026, 14:02 IST: the BTC-move exit's 440 closes met Delta's rate limit, and
      // 37 positions whose stop and target were never taken off -- their cancels refused too -- sat "unprotected" for half
      // an hour, their targets no longer stepped): with the stop still resting the position is covered. No close works.
      if (e.close && s.protection.stopLoss) return { ...s, phase: 'protected', closing: null, alarm: null, note: `${e.reason} -- the stop is still on` };
      if (e.close) return { ...s, phase: 'unprotected', closing: null, alarm: `POSITION UNPROTECTED: ${e.reason}` };
      return { ...s, phase: 'unprotected', alarm: `POSITION UNPROTECTED: ${e.reason}` };

    case 'exit_submitted':
      return {
        ...s,
        // Only a close the desk sent carries this; a protection leg filling is
        // not "a close working", it is the plan happening.
        closing: e.closing ?? s.closing ?? null,
        exitReason: e.reason ?? s.exitReason ?? null,
        phase: s.position === 0 ? s.phase : 'exit_pending',
      };

    case 'sibling_cancelled': {
      const protection = { ...s.protection };
      if (e.role === 'take_profit') protection.takeProfit = null;
      if (e.role === 'stop_loss') protection.stopLoss = null;
      return { ...s, protection };
    }

    case 'reconciled': {
      // The exchange's number, not ours.
      const position = e.position;
      const covered = Boolean(s.protection.takeProfit || s.protection.stopLoss);
      const phase: TradePhase =
        position === 0
          ? s.entrySize > 0 ? 'flat' : 'aborted'
          : covered || !s.wantsProtection ? 'protected' : 'unprotected';
      return {
        ...s,
        position,
        phase,
        // The exchange's number is the whole truth about what is held, so
        // whatever the desk thought was still buying back is over.
        closing: null,
        alarm: phase === 'unprotected' ? 'POSITION UNPROTECTED: no live stop after reconcile' : null,
        note: e.note ?? s.note,
      };
    }

    case 'add_submitted':
      return { ...s, adding: e.add };

    case 'add_done':
      return {
        ...s,
        adding: null,
        note: e.filled > 0 ? `added ${e.filled}: ${e.reason}` : `add not filled: ${e.reason}`,
      };

    case 'aborted':
      return { ...s, phase: 'aborted', note: e.reason };

    // A note of what a time step did. The step itself moved the plan and the book; this only says so.
    case 'exit_step':
      return { ...prev };
  }
}

export const replay = (init: TradeState, events: TradeEvent[]): TradeState =>
  events.reduce(applyEvent, init);

/**
 * Rebuild the derived figures from the fills.
 *
 * The fills are the record; the position, the averages and the realised P&L are
 * a cache of them. When the arithmetic behind that cache is corrected -- as it
 * was when the contract size was found missing from realised P&L -- rows
 * written under the old rule keep the old answer forever unless something
 * recomputes them. This does, on the way out of the store, so history is right
 * the moment the code is.
 */
/**
 * What this trade booked from `since` on: each exit fill at or after it, against the entry average -- the
 * same arithmetic as `realisedPnl`, only over the buy-backs of the period. A trade closed yesterday and
 * touched today books nothing today; one half-closed yesterday books only today's half (2 Oct 2026: the
 * day's "Booked" summed every trade updated today, whole).
 */
export function realisedSinceOf(s: TradeState, since: number): number {
  return realisedBreakdownSinceOf(s, since).realisedUsd;
}

export function realisedBreakdownSinceOf(s: TradeState, since: number): { realisedUsd: number; profitUsd: number; lossUsd: number } {
  const entry = averageOf(s.fills, (f) => f.role === 'entry').avg;
  if (entry === null) return { realisedUsd: 0, profitUsd: 0, lossUsd: 0 };
  let profitUsd = 0;
  let lossUsd = 0;
  const long = isLong(s);
  for (const f of s.fills.filter((f) => isExit(f.role) && f.ts >= since)) {
    const pnl = (long ? f.price - entry : entry - f.price) * f.size * (s.contractValue ?? 0.001);
    if (pnl > 0) profitUsd += pnl;
    else if (pnl < 0) lossUsd += Math.abs(pnl);
  }
  return { realisedUsd: profitUsd - lossUsd, profitUsd, lossUsd };
}

export function recompute(s: TradeState): TradeState {
  const entry = averageOf(s.fills, (f) => f.role === 'entry');
  const exit = averageOf(s.fills, (f) => isExit(f.role));
  return {
    ...s,
    entrySize: entry.size,
    entryAvgPrice: entry.avg,
    exitSize: exit.size,
    exitAvgPrice: exit.avg,
    realisedPnl: realised(entry.avg, exit.avg, exit.size, s.contractValue ?? 0.001, isLong(s)),
  };
}

/** How many contracts a stop or a target must cover right now. Never the request. */
export const protectionSize = (s: TradeState): number => Math.abs(s.position);

/** A trade asked for a stop, holds contracts, and has no stop. */
export const needsProtection = (s: TradeState): boolean =>
  s.wantsProtection && s.position !== 0 && !s.protection.stopLoss;

/** True while the engine must not send anything until it has read the exchange. */
export const mustReconcile = (s: TradeState): boolean => s.phase === 'entry_unknown';

export const isDone = (s: TradeState): boolean => s.phase === 'flat' || s.phase === 'aborted';
