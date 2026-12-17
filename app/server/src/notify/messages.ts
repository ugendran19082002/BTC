import type { TradePlan, TradeRecord } from '../trading/engine.js';
import { premiumUsd } from '../trading/margin.js';
import { tradeCharges } from '../trading/charges.js';
import { isManualAdd, type AddWorking, type OrderRole, type OrderSide, type TradeEvent, type TradeState } from '../trading/types.js';
import { USDINR } from '../domain/score.js';

/**
 * What a fill, and a finished day, look like on a phone.
 *
 * Pure: events and trades go in, a message or nothing comes out. No clock, no
 * network, no environment -- so every message this desk can send is pinned by a
 * test, the same way the order body sent to Delta is.
 *
 * Fills are announced, and so are the few problems somebody has to act on. A
 * submitted order, a stop placed, a gate saying no to a tapped order: none of
 * those need a phone to buzz, and a channel that buzzes for them is a channel
 * that gets muted -- which is exactly when the alert that matters goes unread.
 */

export type Alert = {
  /**
   * Alerts with the same key replace each other until one is sent. A 425-lot
   * order that fills in nine pieces is one entry on the phone, not nine.
   */
  key: string;
  /** Telegram HTML: only <b>, <i> and the trade's own <a href> link, and every `&` written as `&amp;`. */
  text: string;
  /**
   * How long nothing else is said under this key once this has been sent.
   *
   * For the alerts the desk raises from a retry loop. The engine tries a
   * refused stop again every few seconds, and every attempt that fails raises
   * the alarm afresh -- without this, "NO STOP-LOSS" arrives once a retry
   * instead of once, and the alert that matters most is the one that gets
   * muted. Left unset for fills, where each message says something new.
   */
  repeatAfterMs?: number;
};

/**
 * A problem the desk keeps retrying is worth saying again, as a reminder,
 * about four times an hour -- not once every two seconds.
 */
export const PROBLEM_REPEAT_MS = 15 * 60_000;

/**
 * `account`: the broker account's name, said in the footer when the desk has more than one. `deskUrl`: where the
 * desk is reached (config `DESK_URL`); with it, a fill's message links to that trade on the phone.
 */
export type AlertContext = { mode: 'live' | 'paper'; account?: string | null; deskUrl?: string | null };

/**
 * An exit that printed a long way from the price that asked for it.
 *
 * `engine.ts` has raised this since 24 September 2026, after a stop asked at 70
 * filled at 79 and nothing said so. It reached `service.onAlarm`, which pushed
 * it onto an in-memory array of fifty and did nothing else — not the phone, not
 * the error log, not even a log line, and gone on the next restart. `/api/trade/
 * status` returned the array and no component ever drew it.
 *
 * So the safeguard existed and could not be observed, and on 27 September a stop
 * asked at 56.5 filled at 65 — 8.5 points, 15% through its own trigger — and was
 * again found only by reading the day's fills by hand. This is the alert it
 * should have been all along.
 *
 * `repeatAfterMs` is set because a violent exit can print in several pieces and
 * each one raises this; the phone wants the first, not all five.
 */
export function slippageAlert(
  ctx: AlertContext,
  trade: TradeState,
  plan: TradePlan,
  message: string,
  at: number,
): Alert {
  return {
    key: `${trade.tradeId}:problem:slippage`,
    repeatAfterMs: PROBLEM_REPEAT_MS,
    text: problemText(ctx, '⚠️', `EXIT MISSED ITS PRICE · ${contract(plan)}`, [
      escape(message),
      'The order was filled — this is what it cost against the level that asked for it,',
      'not a failure to exit.',
    ], at, plan),
  };
}

/**
 * Anything else the desk raised about a trade (10 Nov 2026): a target held off the book, a cancel Delta did not
 * confirm, a close that left contracts on. Said in its own words -- it went out as "EXIT MISSED ITS PRICE ... the
 * order was filled" until then, about fills that never happened. Once, then a reminder, as the other problems.
 */
export function deskAlarmAlert(
  ctx: AlertContext,
  trade: TradeState,
  plan: TradePlan,
  message: string,
  at: number,
): Alert {
  return {
    key: `${trade.tradeId}:problem:alarm`,
    repeatAfterMs: PROBLEM_REPEAT_MS,
    text: problemText(ctx, '⚠️', `DESK ALERT · ${contract(plan)}`, [escape(message)], at, plan),
  };
}

type FillEvent = Extract<TradeEvent, { t: 'fill' }>;

export function alertFor(
  event: TradeEvent,
  before: TradeState,
  after: TradeState,
  plan: TradePlan,
  ctx: AlertContext,
): Alert | null {
  // More of the same contract, appended to an open position: its own message,
  // so the morning's entry alert is not rewritten into something it was not.
  const add = event.t === 'fill' && event.role === 'entry' ? (after.adding ?? null)
    : event.t === 'add_done' ? (before.adding ?? null)
      : null;
  if (add) {
    if (event.t === 'add_done' && addFilledSince(after, add) === 0) {
      return { key: addKey(after, add), text: addNotFilledText(add, event.reason, event.at, after, plan, ctx) };
    }
    return { key: addKey(after, add), text: addText(add, after, plan, ctx, event.t === 'add_done' ? event.reason : null) };
  }
  if (event.t === 'fill') {
    return event.role === 'entry'
      ? { key: entryKey(after), text: entryText(event, after, plan, ctx) }
      : { key: exitKey(after), text: exitText(event.role, event.side, after, plan, ctx) };
  }
  // The earlier alert said "still working". Once the rest is cancelled that is
  // no longer true, and a stale alert is one that teaches you to ignore them.
  if (event.t === 'entry_cancelled' && after.entrySize > 0) {
    return { key: entryKey(after), text: entryText(null, after, plan, ctx) };
  }
  // Flat on the exchange with no exit fill of ours behind it: a stop that fired
  // while the desk was down, or a close made on Delta's own screen.
  if (event.t === 'reconciled' && before.position !== 0 && after.position === 0) {
    return { key: exitKey(after), text: reconciledText(after, plan, ctx) };
  }
  return problemAlertFor(event, before, after, plan, ctx);
}

/**
 * What went wrong with real consequences, and nothing else.
 *
 * Delta refused an order; the desk does not know whether an order exists; an
 * exit did not go through; a position is open with no stop behind it. A gate
 * refusing a hand-placed order is not here -- the screen already said so, to
 * the person who tapped. A scheduled one is reported by the run's own alert.
 */
function problemAlertFor(
  event: TradeEvent,
  before: TradeState,
  after: TradeState,
  plan: TradePlan,
  ctx: AlertContext,
): Alert | null {
  /*
   * A key per kind of problem, not one per trade: a rejection and a missing
   * stop are different news, and the quiet period each earns is its own. They
   * shared a key while the only thing it did was coalesce a burst, and sharing
   * it now would let a stop alarm silence the rejection behind it.
   */
  const key = (kind: string) => `${after.tradeId}:problem:${kind}`;
  const held = Math.abs(after.position);
  const side = after.position < 0 ? 'short' : 'long';

  // A scheduled entry that ran out of window. A hand-placed one was cancelled
  // by the person who placed it, and needs no message.
  if (event.t === 'entry_cancelled' && after.entrySize === 0 && plan.strategyId) {
    return { key: key('not-filled'), text: problemText(ctx, 'ℹ️', `NOT FILLED · ${contract(plan)}`, [
      'The entry window closed before the order filled, so it was cancelled. Nothing was sold.',
      'Usually the spread stayed too wide to sell at the bid.',
    ], event.at, plan) };
  }

  if (event.t === 'entry_rejected') {
    return {
      key: key('rejected'), repeatAfterMs: PROBLEM_REPEAT_MS,
      text: problemText(ctx, '🚨', `ORDER REJECTED · ${contract(plan)}`, [
        `Delta refused the order: <i>${escape(event.reason)}</i>`,
        held > 0 ? `${qty(held)} had already filled — that part is still open.` : 'Nothing was sold.',
      ], event.at, plan),
    };
  }
  if (event.t === 'entry_submit_unknown') {
    return {
      key: key('unknown'), repeatAfterMs: PROBLEM_REPEAT_MS,
      text: problemText(ctx, '⚠️', `ORDER STATUS UNKNOWN · ${contract(plan)}`, [
        'Delta did not answer when the order was sent.',
        'The desk reads the account back before doing anything else, so no second order is sent.',
      ], event.at, plan),
    };
  }
  // An exit was asked for and did not go: the position is still there.
  if (event.t === 'protection_failed' && before.phase === 'exit_pending' && held > 0) {
    return {
      key: key('exit-failed'), repeatAfterMs: PROBLEM_REPEAT_MS,
      text: problemText(ctx, '🚨', `EXIT FAILED · ${contract(plan)}`, [
        `Could not close: <i>${escape(event.reason)}</i>`,
        `Still ${side} <b>${qty(held)}</b>. Tap Close now again, or close it on Delta.`,
      ], event.at, plan),
    };
  }
  /*
   * Newly unprotected.
   *
   * The comparison here catches the ordinary case: the same alarm, raised
   * again, says nothing new. It is not enough on its own, because the alarm
   * carries the exchange's words for why the stop could not go on, and those
   * change between attempts -- and a retry that places the target and then
   * fails on the stop clears the alarm and raises it again in one pass. Both
   * read as a new alarm. `repeatAfterMs` is what makes this once, then a
   * reminder: see `PROBLEM_REPEAT_MS`.
   */
  if (after.alarm && after.alarm !== before.alarm && held > 0) {
    return {
      key: key('no-stop'), repeatAfterMs: PROBLEM_REPEAT_MS,
      text: problemText(ctx, '🚨', `NO STOP-LOSS · ${contract(plan)}`, [
        `<i>${escape(after.alarm)}</i>`,
        `${side === 'short' ? 'Short' : 'Long'} <b>${qty(held)}</b> with nothing protecting it. The desk keeps retrying — check Delta now.`,
      ], event.at, plan),
    };
  }
  return null;
}

/**
 * Several trades left without a stop in the same few seconds, said once (21 Nov 2026, 09:01:35-58 IST: seventeen
 * "NO STOP-LOSS" messages in 23 seconds, one a trade, as Delta pulled the stops of two puts at once): how many, on which
 * contracts and how much short, and why -- the words of the first. Each trade still has its own repeat guard (the batch,
 * `no-stop-batch.ts`); this is only how they are put to the phone together.
 */
export function noStopBatchAlert(
  ctx: AlertContext,
  items: readonly { plan: TradePlan; held: number; short: boolean; alarm: string }[],
  at: number,
): Alert {
  const by = new Map<string, { n: number; held: number; short: boolean }>();
  for (const x of items) {
    const k = contract(x.plan);
    const g = by.get(k) ?? { n: 0, held: 0, short: x.short };
    g.n += 1; g.held += x.held;
    by.set(k, g);
  }
  return {
    key: `no-stop-batch:${ctx.account ?? ''}:${at}`,
    repeatAfterMs: PROBLEM_REPEAT_MS,
    text: lines(
      headline(ctx, '🚨', `NO STOP-LOSS · ${items.length} trades`), '',
      ...[...by].map(([k, g]) => `<b>${escape(k)}</b>: ${g.n} trade${g.n === 1 ? '' : 's'}, ${g.short ? 'short' : 'long'} <b>${qty(g.held)}</b>`),
      '', `<i>${escape(items[0]!.alarm)}</i>`,
      'Nothing protecting them. The desk keeps retrying, and closes at the market what it cannot protect — check Delta now.', '',
      `🕒 ${istTime(at)} IST · ${ctx.mode === 'live' ? 'LIVE' : 'PAPER'}`,
    ),
  };
}

const problemText = (ctx: AlertContext, icon: string, title: string, body: string[], at: number, plan: TradePlan) =>
  lines(headline(ctx, icon, title), '', ...body, footer(at, plan, ctx));

const entryKey = (s: TradeState) => `${s.tradeId}:entry`;
const addKey = (s: TradeState, add: AddWorking) => `${s.tradeId}:add:${add.clientOrderId}`;

/** The add's own fills: every entry contract past the ones sold before it. */
function addFilledSince(s: TradeState, add: AddWorking): { size: number; avg: number; pieces: number } | 0 {
  let skip = add.entrySizeBefore;
  let size = 0;
  let notional = 0;
  let pieces = 0;
  for (const f of s.fills) {
    if (f.role !== 'entry') continue;
    const past = Math.max(0, f.size - skip);
    skip = Math.max(0, skip - f.size);
    if (past === 0) continue;
    size += past;
    notional += past * f.price;
    pieces += 1;
  }
  return size === 0 ? 0 : { size, avg: notional / size, pieces };
}

function addText(add: AddWorking, s: TradeState, plan: TradePlan, ctx: AlertContext, doneReason: string | null): string {
  const got = addFilledSince(s, add);
  const size = got === 0 ? 0 : got.size;
  const avg = got === 0 ? null : got.avg;
  const credit = premiumUsd(avg ?? 0, size, s.contractValue);
  return lines(
    headline(ctx, '➕', `ADDED · ${contract(plan)}`),
    expiry(plan),
    '',
    `Sold <b>${qty(size)}</b> more of ${qty(add.size)} @ <b>${price(avg ?? add.limitPrice)}</b>${got !== 0 && got.pieces > 1 ? ' avg' : ''}`,
    size >= add.size ? null
      : doneReason === null ? '⏳ The rest of the add is still working'
        : `✖️ The other ${qty(add.size - size)} were not sold (${escape(doneReason)})`,
    `Premium collected: <b>${inr(credit)}</b> (${usd(credit)})`,
    isManualAdd(add.source)
      ? 'Added by hand from the desk'
      : `Because the ${add.source.optionSide} target bought back ${qty(add.source.boughtBack)}`,
    '',
    `Now short <b>${qty(Math.abs(s.position))}</b> @ <b>${price(s.entryAvgPrice ?? 0)}</b> avg — target and stop cover all of it`,
    exits(plan),
    footer(s.updatedAt, plan, ctx),
  );
}

function addNotFilledText(add: AddWorking, reason: string, at: number, s: TradeState, plan: TradePlan, ctx: AlertContext): string {
  return problemText(ctx, 'ℹ️', `ADD NOT FILLED · ${contract(plan)}`, [
    `Tried to sell ${qty(add.size)} more at ${price(add.limitPrice)} or better (never under ${price(add.floorPrice)}), `
      + (isManualAdd(add.source)
        ? 'asked for by hand from the desk.'
        : `because the ${add.source.optionSide} target bought back ${qty(add.source.boughtBack)}.`),
    `Nothing was sold: <i>${escape(reason)}</i>.`,
    `Still short ${qty(Math.abs(s.position))}, unchanged.`,
  ], at, plan);
}
const exitKey = (s: TradeState) => `${s.tradeId}:exit`;

// -------------------------------------------------------------- the day

export type DayContext = {
  mode: 'live' | 'paper';
  /** Where the trading day began, epoch ms: 05:30 IST, when the daily contract opens. */
  dayStart: number;
  /** When the summary is written. */
  at: number;
  /**
   * BTC spot, for the fee on the notional. Null prices the fee from the premium
   * cap alone -- which is the branch that binds on options this cheap anyway.
   */
  spot: number | null;
  /** Orders still resting with no position behind them. */
  workingOrders: number;
};

/**
 * This event closed a position, and nothing is held any more.
 *
 * A strategy day closes two legs a moment apart. The first closing is not the
 * end of anything, and a summary sent then would be wrong by the second leg.
 */
export const bookWentFlat = (before: TradeState, after: TradeState, open: TradeState[]): boolean =>
  before.position !== 0 && after.position === 0 && open.every((s) => s.position === 0);

/**
 * The whole day in one message, once the last position has closed.
 *
 * Charges are Delta's fee plus 18% GST on every fill, by the formula that
 * reproduces the account statement to the last digit -- and still labelled an
 * estimate, because the exchange's statement is the only authority on what was
 * actually charged.
 */
export function daySummaryFor(trades: TradeRecord[], ctx: DayContext): Alert | null {
  const closed = trades
    .filter((r) => r.state.entrySize > 0 && r.state.position === 0 && r.state.updatedAt >= ctx.dayStart)
    .sort((a, b) => openedAt(a.state) - openedAt(b.state));
  if (closed.length === 0) return null;

  const rows = closed.map((r) => ({
    rec: r,
    collected: premiumUsd(r.state.entryAvgPrice ?? 0, r.state.entrySize, r.state.contractValue),
    // A position closed on Delta with no exit fill of ours has no price to
    // count from. Its P&L is unknown, which is not the same as zero.
    known: r.state.exitSize > 0,
    gross: r.state.realisedPnl,
    charges: feesUsd(r.state, r.plan, ctx.spot),
  }));
  const counted = rows.filter((x) => x.known);
  const total = (pick: (x: (typeof rows)[number]) => number, of = rows) => of.reduce((n, x) => n + pick(x), 0);

  const collected = total((x) => x.collected);
  const gross = total((x) => x.gross, counted);
  const charges = total((x) => x.charges);
  const net = gross - charges;
  const won = counted.filter((x) => rupees(x.gross) > 0).length;
  const lost = counted.filter((x) => rupees(x.gross) < 0).length;
  const even = counted.length - won - lost;
  const unknown = rows.length - counted.length;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

  return {
    key: `day:${istDateKey(ctx.dayStart)}`,
    text: lines(
      headline(ctx, '📊', `DAY SUMMARY · ${istLongDate(ctx.dayStart)}`),
      `✔️ All positions closed · ${ctx.mode === 'live' ? 'LIVE' : 'PAPER — simulated'}`,
      '',
      `Trades: <b>${closed.length}</b> · ✅ ${won} won · 🔻 ${lost} lost${even ? ` · ${even} even` : ''}`,
      `Premium collected: <b>${inr(collected)}</b> (${usd(collected)})`,
      '',
      `Gross P&amp;L: ${signedMoney(gross, true)}`,
      `Charges (est.): ${charges > 0 ? '-' : ''}${inr(charges)} (${charges > 0 ? '-' : ''}${usd(charges)})`,
      `${pnlIcon(net)} <b>Net P&amp;L: ${signedMoney(net, false)}</b>`,
      gross > 0 && collected > 0 ? `Kept ${percent(gross / collected)} of the premium` : null,
      unknown > 0 ? `⚠️ ${plural(unknown, 'trade')} closed on Delta without a fill — not in the P&amp;L totals` : null,
      '',
      '<b>Trades</b>',
      ...rows.map(tradeLine),
      ctx.workingOrders > 0 ? `\n⏳ ${plural(ctx.workingOrders, 'order')} still working, no position yet` : null,
      '',
      `🕒 ${istTime(ctx.at)} IST · charges are estimates; Delta's statement is final`,
    ),
  };
}

function tradeLine(x: { rec: TradeRecord; known: boolean; gross: number }): string {
  const s = x.rec.state;
  const how = s.exitWinner === 'take_profit' ? '✅'
    : s.exitWinner === 'stop_loss' ? '🛑'
      : s.exitWinner === 'manual' ? '⏹'
        : '⌛';
  const out = s.exitAvgPrice === null ? 'closed on Delta' : price(s.exitAvgPrice);
  const result = x.known ? `${sign(rupees(x.gross))}${inr(x.gross)}` : 'P&amp;L unknown';
  return `${how} ${contract(x.rec.plan)} · ${qty(s.entrySize)} @ ${price(s.entryAvgPrice ?? 0)} → ${out} · ${result}`;
}

const openedAt = (s: TradeState) => s.fills.find((f) => f.role === 'entry')?.ts ?? s.updatedAt;

/** Delta's fee and GST on every fill -- the same formula as the statement. */
const feesUsd = (s: TradeState, _plan: TradePlan, spot: number | null): number => tradeCharges(s, { spot }).totalUsd;

// -------------------------------------------------------------- the fills

function entryText(e: FillEvent | null, s: TradeState, plan: TradePlan, ctx: AlertContext): string {
  const side = e?.side ?? s.fills.find((f) => f.role === 'entry')?.side ?? 'sell';
  const avg = s.entryAvgPrice ?? e?.price ?? 0;
  const pieces = s.fills.filter((f) => f.role === 'entry').length;
  const wanted = Math.max(s.requestedSize, s.entrySize);
  const credit = premiumUsd(avg, s.entrySize, s.contractValue);

  return lines(
    headline(ctx, side === 'sell' ? '🟢' : '🔵', `${side === 'sell' ? 'SOLD' : 'BOUGHT'} ${contract(plan)}`),
    expiry(plan),
    '',
    `Filled <b>${qty(s.entrySize)}</b> of ${qty(wanted)} @ <b>${price(avg)}</b>${pieces > 1 ? ' avg' : ''}`,
    s.entrySize >= wanted ? null
      : e === null ? `✖️ The other ${qty(wanted - s.entrySize)} were cancelled`
        : '⏳ The rest of the order is still working',
    `Premium ${side === 'sell' ? 'collected' : 'paid'}: <b>${inr(credit)}</b> (${usd(credit)})`,
    signalLine(plan),
    '',
    perpLine(plan),
    exits(plan),
    tradeLink(s, ctx),
    footer(s.updatedAt, plan, ctx),
  );
}

function exitText(
  role: Exclude<OrderRole, 'entry'>,
  side: OrderSide,
  s: TradeState,
  plan: TradePlan,
  ctx: AlertContext,
): string {
  /*
   * A target that fills in pieces can send more than one message, when the
   * pieces are further apart than the hold. On 11 September "TARGET HIT ·
   * Bought back 200" at 09:08 was followed by "TARGET HIT · Bought back 203" at
   * 09:09 -- which read as 403 bought back, when it was 3 more.
   * Every figure here is the total so far, so a part-filled exit says so: how
   * many of how many, booked so far, and what is still resting.
   */
  const part = s.position !== 0;
  // A close asked for by size has done its job the moment it fills: the rest of
  // the position is meant to be there, and the trade goes back to holding it.
  // A close that is still working sits in `exit_pending`, and only that one
  // says "exit working" underneath.
  const partOnPurpose = part && role === 'exit' && s.phase !== 'exit_pending';
  const [icon, title] = role === 'take_profit' ? (part ? ['🎯', 'TARGET PART-FILLED'] : ['✅', 'TARGET HIT'])
    : role === 'stop_loss' ? ['🛑', part ? 'STOP-LOSS PART-FILLED' : 'STOP-LOSS HIT']
      // Deliberately not "closed by strategy" or "closed by you": the desk's
      // own stop watch closes at market too, and a title that guesses the
      // reason is a title that is sometimes wrong.
      : ['⏹', partOnPurpose ? 'PART CLOSED AT MARKET' : 'CLOSED AT MARKET'];
  const held = `${s.position < 0 ? 'short' : 'long'} <b>${qty(Math.abs(s.position))}</b>`;

  return lines(
    headline(ctx, icon, `${title} · ${contract(plan)}`),
    expiry(plan),
    '',
    `${side === 'buy' ? 'Bought back' : 'Sold back'} <b>${qty(s.exitSize)}</b>${part ? ` of ${qty(s.entrySize)}` : ''}`
      + ` @ <b>${price(s.exitAvgPrice ?? 0)}</b>  (entry ${price(s.entryAvgPrice ?? 0)})`,
    part ? `${pnlIcon(s.realisedPnl)} Booked so far: ${signedMoney(s.realisedPnl, true)}` : pnlLine(s.realisedPnl),
    // Why the desk closed it, when it was the desk's decision: the perp level, the stop watch, the exit time.
    role === 'exit' && s.exitReason ? `ℹ️ ${escape(s.exitReason)}` : null,
    signalLine(plan),
    perpLine(plan),
    !part ? '✔️ Position is <b>flat</b>'
      : partOnPurpose ? `📉 Still ${held} — the rest stays on, with its target and stop put back over it`
        : role === 'take_profit' && plan.takeProfitPrice !== null
          ? `⏳ Still ${held} — target resting at ${price(plan.takeProfitPrice)}`
          : `⏳ Still ${held} — exit working`,
    tradeLink(s, ctx),
    footer(s.updatedAt, plan, ctx),
  );
}

function reconciledText(s: TradeState, plan: TradePlan, ctx: AlertContext): string {
  return lines(
    headline(ctx, '⏹', `POSITION CLOSED · ${contract(plan)}`),
    expiry(plan),
    '',
    'Delta shows no position. It was closed outside the desk — a stop that fired while the desk was offline, or a close on Delta itself.',
    s.exitSize > 0
      ? pnlLine(s.realisedPnl)
      : 'P&amp;L could not be counted from fills — check Delta for the closing price.',
    tradeLink(s, ctx),
    footer(s.updatedAt, plan, ctx),
  );
}

// ------------------------------------------------------------------- pieces

const lines = (...ls: (string | null)[]) => ls.filter((l) => l !== null).join('\n');

/**
 * The trade on the phone (6 Oct 2026): `/m?trade=<id>` opens its whole journal there. Only when the desk knows
 * its own address; the origin comes from `URL` and the id is encoded, so nothing here needs escaping.
 */
const tradeLink = (s: TradeState, ctx: AlertContext): string | null =>
  ctx.deskUrl ? `📱 <a href="${ctx.deskUrl}/m?trade=${encodeURIComponent(s.tradeId)}">Open this trade</a>` : null;

function headline(ctx: { mode: 'live' | 'paper' }, icon: string, title: string): string {
  // A paper fill must never be mistakable for a real one, even from the lock
  // screen, where only the first line shows.
  return ctx.mode === 'paper' ? `🧪 <b>PAPER</b> · ${icon} <b>${title}</b>` : `${icon} <b>${title}</b>`;
}

const contract = (plan: TradePlan) =>
  `${escape(plan.expect.underlying)} ${plan.expect.strike.toLocaleString('en-US')} ${plan.optionSide}`;

const expiry = (plan: TradePlan) => `<i>Expiry ${istDate(plan.expect.expiryTs * 1_000)}</i>`;

function exits(plan: TradePlan): string {
  const target = plan.takeProfitPrice === null ? 'No target' : `🎯 Target ${price(plan.takeProfitPrice)}`;
  // Same rule as the engine's alarm: running without a stop is allowed, but it
  // is said out loud every time rather than left for someone to notice.
  const stop = plan.stopPrice === null ? '⚠️ <b>No stop-loss</b>' : `🛑 Stop ${price(plan.stopPrice)}`;
  // A signal strategy's trade exits on the perp; the option's own levels are the backstop at Delta.
  return `${hasPerpExits(plan) ? 'Option backstop: ' : ''}${target}   ${stop}`;
}

const hasPerpExits = (plan: TradePlan) => Boolean(plan.underlying && (plan.underlying.stop !== null || plan.underlying.target !== null));
const btc = (n: number | null) => (n === null ? '—' : price(n));

/**
 * The signal a signal strategy traded, by its side and its time frame: "BUY · 15m, without the chain". Never by its
 * method (owner, 20 Oct 2026: "my strategies are private -- no signal name or method name on Telegram"); the trade's
 * own page on the desk says which.
 */
function signalLine(plan: TradePlan): string | null {
  const g = plan.signal;
  if (!g) return null;
  const way = g.mode === 'mtf' ? 'with the timeframe chain' : `${escape(g.tf)}, without the chain`;
  return `📡 Signal <b>${g.dir === 1 ? 'BUY' : 'SELL'}</b> · ${way}`;
}

/** The trade's real exits, on the BTC perpetual: the signal's SL and TGT. */
function perpLine(plan: TradePlan): string | null {
  if (!hasPerpExits(plan)) return null;
  const u = plan.underlying!;
  return `📈 BTC perp  🛑 SL <b>${btc(u.stop)}</b>   🎯 TGT <b>${btc(u.target)}</b>`;
}

/** What the footer calls each origin. "best-pick" is a slug; nobody reads slugs. */
const ORIGIN_WORDS: Record<string, string> = {
  manual: 'manual',
  strategy: 'strategy',
  'best-pick': 'best pick, automatic',
  burst: 'burst buy, automatic',
  'burst-sell': 'burst sell, automatic',
};

function footer(at: number, plan: TradePlan, ctx: AlertContext): string {
  const kind = plan.origin ?? (plan.strategyId ? 'strategy' : 'manual');
  // Which strategy, by name: "strategy" alone does not say which of five.
  const origin = kind === 'strategy' && plan.strategyName ? `strategy “${escape(plan.strategyName)}”` : ORIGIN_WORDS[kind];
  const mode = ctx.mode === 'live' ? 'LIVE' : 'PAPER — simulated, no real order';
  // Whose fill it is, where the desk has more than one account to trade on.
  const account = ctx.account ? ` · account “${escape(ctx.account)}”` : '';
  return `🕒 ${istTime(at)} IST · ${origin}${account} · ${mode}`;
}

const pnlLine = (usdPnl: number) => `${pnlIcon(usdPnl)} P&amp;L: ${signedMoney(usdPnl, true)}`;

const pnlIcon = (usdPnl: number) => (rupees(usdPnl) > 0 ? '🟢' : rupees(usdPnl) < 0 ? '🔴' : '⚪');

function signedMoney(usdAmount: number, boldRupees: boolean): string {
  const s = sign(rupees(usdAmount));
  const r = `${s}${inr(usdAmount)}`;
  return `${boldRupees ? `<b>${r}</b>` : r} (${s}${usd(usdAmount)})`;
}

// ---------------------------------------------------------- auto-trading

export type RunOutcome = {
  strategy: string;
  status: 'placed' | 'failed' | 'refused' | 'skipped';
  /** The run's own words: which legs, or why none. */
  detail: string;
  /** Legs that could not be placed, each with its reason. */
  failedLegs: string[];
  at: number;
};

/**
 * What an automatic run did, when it needs saying.
 *
 * A run that placed everything is announced by its fills, so it sends nothing
 * here. One that failed, went on one-sided, or stood aside is told -- the last
 * because a silent phone cannot tell "stood aside" from "was not running".
 */
export function runAlertFor(r: RunOutcome, ctx: AlertContext): Alert | null {
  const key = `run:${r.strategy}:${istDateKey(r.at)}`;
  const foot = `🕒 ${istTime(r.at)} IST · auto-trading · ${ctx.mode === 'live' ? 'LIVE' : 'PAPER'}`;
  const legs = r.failedLegs.map((f) => `• ${escape(f)}`);
  if (r.status === 'failed') {
    return { key, text: lines(
      headline(ctx, '🚨', `AUTO-TRADE FAILED · ${escape(r.strategy)}`), '',
      'No order could be placed, so nothing was sold today.', ...legs, '', foot,
    ) };
  }
  if (r.status === 'placed' && legs.length > 0) {
    return { key, text: lines(
      headline(ctx, '⚠️', `AUTO-TRADE PARTLY PLACED · ${escape(r.strategy)}`), '',
      'Some legs went on and some did not:', ...legs, 'The legs that went on are kept.', '', foot,
    ) };
  }
  if (r.status === 'refused' || r.status === 'skipped') {
    return { key, text: lines(
      headline(ctx, 'ℹ️', `STOOD ASIDE TODAY · ${escape(r.strategy)}`), '',
      escape(r.detail), 'No order was placed.', '', foot,
    ) };
  }
  return null;
}

/**
 * A signal strategy's order the desk's own gates turned down: one signal, not the day -- the strategy goes on taking
 * the next. Until 27 Oct 2026 it went out in a clock run's words, AUTO-TRADE FAILED and "nothing was sold today",
 * with the order and without the gate's reason (owner: "auto trade failed alert, what it means I do not understand").
 */
export function signalRefusedAlert(strategy: string, what: string, reason: string, at: number, ctx: AlertContext): Alert {
  return {
    key: `signal-refused:${strategy}:${istDateKey(at)}`,
    text: lines(
      headline(ctx, '⚠️', `SIGNAL NOT TAKEN · ${escape(strategy)}`), '',
      `${escape(what)} — refused: ${escape(reason)}`,
      'Only this signal: the strategy goes on taking the next ones.', '',
      `🕒 ${istTime(at)} IST · auto-trading · ${ctx.mode === 'live' ? 'LIVE' : 'PAPER'}`,
    ),
  };
}

/**
 * The day's ledger did not agree with Delta's wallet (ledger/ledger.ts, checked at 11:59 PM IST): the two nets, the
 * difference and where it lies. Once a day an account, and only on a live day -- a paper day has nothing on Delta.
 */
export function ledgerAlert(o: { account: string; day: string; deskUsd: number; deltaUsd: number; detail: string }): Alert {
  const diff = o.deskUsd - o.deltaUsd;
  return {
    key: `ledger:${o.account}:${o.day}`,
    text: lines(
      `⚠️ <b>LEDGER OFF · ${escape(o.account)} · ${escape(o.day)}</b>`, '',
      `Desk ${signedMoney(o.deskUsd, true)} · Delta ${signedMoney(o.deltaUsd, true)} · off by ${inr(diff)} (${usd(diff)})`,
      escape(o.detail), '',
      'Open the Ledger on the phone to see the day side by side, and sync it again.',
    ),
  };
}

/**
 * An account squared off by its session loss limit (trading/session-loss.ts, 4 Nov 2026): which session, what it lost
 * against its limit, what was closed, and that it takes no new entry for the rest of the day. Once a day.
 */
export function sessionLossAlert(h: { day: string; from: string; to: string; limitInr: number; lossInr: number; at: number; closed: number; cancelled: number; failed: number }, ctx: AlertContext): Alert {
  const rs = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
  return {
    key: `session-loss:${ctx.account ?? ''}:${h.day}:${h.from}`,
    text: lines(
      headline(ctx, '🛑', `SESSION LOSS LIMIT · ${escape(h.from)}–${escape(h.to)}`), '',
      `Lost ${rs(h.lossInr)} this session, at its ${rs(h.limitInr)} limit: the account's sales were squared off.`,
      `${h.closed} position${h.closed === 1 ? '' : 's'} bought back, ${h.cancelled} working entr${h.cancelled === 1 ? 'y' : 'ies'} pulled${h.failed ? ` · <b>${h.failed} could not be closed -- check them on Delta</b>` : ''}.`,
      'No new sale on this account for the rest of today; burst buys are apart (not counted, left open). Tomorrow it trades as usual.', '',
      `🕒 ${istTime(h.at)} IST · ${ctx.mode === 'live' ? 'LIVE' : 'PAPER'}`,
    ),
  };
}

/**
 * A session's loss at `WARN_AT_PCT` of its limit (trading/session-loss.ts, 22 Nov 2026): said once a session, before the
 * square-off rather than after it, so there is time to look.
 */
export function sessionWarnAlert(w: { from: string; to: string; limitInr: number; lossInr: number; pct: number; at: number }, ctx: AlertContext): Alert {
  const rs = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
  return {
    key: `session-warn:${ctx.account ?? ''}:${w.from}:${istDateKey(w.at)}`,
    text: lines(
      headline(ctx, '⚠️', `SESSION LOSS AT ${Math.floor(w.pct)}% · ${escape(w.from)}–${escape(w.to)}`), '',
      `Lost ${rs(w.lossInr)} of this session's ${rs(w.limitInr)} limit.`,
      `At ${rs(w.limitInr)} the account is squared off and takes no new entry today.`, '',
      `🕒 ${istTime(w.at)} IST · ${ctx.mode === 'live' ? 'LIVE' : 'PAPER'}`,
    ),
  };
}

/**
 * New entries held near a session's limit (trading/session-loss.ts `pauseAt`, 22 Nov 2026): said the first time in a
 * session. The positions held are left as they are.
 */
export function sessionPauseAlert(p: { from: string; to: string; limitInr: number; lossInr: number; pct: number; at: number }, pauseAt: number, resumeAt: number, ctx: AlertContext): Alert {
  const rs = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
  return {
    key: `session-pause:${ctx.account ?? ''}:${p.from}:${istDateKey(p.at)}`,
    text: lines(
      headline(ctx, '⏸', `NEW ENTRIES PAUSED · ${escape(p.from)}–${escape(p.to)}`), '',
      `Lost ${rs(p.lossInr)} of this session's ${rs(p.limitInr)} limit (${Math.floor(p.pct)}%, paused at ${pauseAt}%).`,
      `No new entry until the loss is back under ${resumeAt}%. Open positions are left as they are.`, '',
      `🕒 ${istTime(p.at)} IST · ${ctx.mode === 'live' ? 'LIVE' : 'PAPER'}`,
    ),
  };
}

/**
 * The early square-off (trading/session-loss.ts `SoftSquareOff`, 22 Nov 2026): the worst share of the positions bought
 * back at its line, once a session. The rest are held; at the limit the whole account is squared off as ever.
 */
export function sessionTrimAlert(t: { from: string; to: string; limitInr: number; lossInr: number; pct: number; at: number; softAt: number; share: number; held: number; closed: number; failed: number }, ctx: AlertContext): Alert {
  const rs = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
  return {
    key: `session-trim:${ctx.account ?? ''}:${t.from}:${istDateKey(t.at)}`,
    text: lines(
      headline(ctx, '✂️', `EARLY SQUARE-OFF · ${escape(t.from)}–${escape(t.to)}`), '',
      `Lost ${rs(t.lossInr)} of this session's ${rs(t.limitInr)} limit (${Math.floor(t.pct)}%, early at ${t.softAt}%).`,
      `The worst ${t.share}% bought back: ${t.closed} of ${t.held} positions${t.failed ? ` · <b>${t.failed} could not be closed</b>` : ''}. The rest are held.`,
      `At ${rs(t.limitInr)} the whole account is squared off and takes no new entry today.`, '',
      `🕒 ${istTime(t.at)} IST · ${ctx.mode === 'live' ? 'LIVE' : 'PAPER'}`,
    ),
  };
}

/**
 * The BTC-move exit (trading/move-exit.ts, 22 Nov 2026): BTC ran against the sales near the market, and they were bought
 * back before their option stops -- said once a look that closed any.
 */
export function moveExitAlert(r: { picks: { side: 'CE' | 'PE'; strike: number; movePct: number; slow?: true }[]; closed: number; failed: number; s: { pct: number; minutes: number; nearPct: number }; at: number }, ctx: AlertContext): Alert {
  const move = r.picks[0]?.movePct ?? 0;
  const sides = [...new Set(r.picks.map((p) => p.side))].join(' and ');
  const strikes = [...new Set(r.picks.map((p) => p.strike))].sort((a, b) => a - b);
  return {
    // The slow exit (14 Dec 2026) says its own, so a fast and a slow close in one minute are both heard.
    key: `move-exit:${ctx.account ?? ''}:${Math.floor(r.at / 60_000)}${r.picks.some((p) => p.slow) ? ':slow' : ''}`,
    text: lines(
      headline(ctx, '⚡', `BTC-MOVE EXIT${r.picks.some((p) => p.slow) ? ' (SLOW)' : ''} · ${escape(sides)}`), '',
      `BTC ${move >= 0 ? '+' : ''}${move.toFixed(2)}% in ${r.s.minutes} min (rule: ${r.s.pct}%), against the sales near it.`,
      `${r.closed} of ${r.picks.length} bought back${r.failed ? ` · <b>${r.failed} could not be closed</b>` : ''} -- strikes ${escape(strikes.slice(0, 8).join(', '))}${strikes.length > 8 ? ' …' : ''} (within ${r.s.nearPct}% of BTC).`,
      'Sales further out are left to their own stops and targets.', '',
      `🕒 ${istTime(r.at)} IST · ${ctx.mode === 'live' ? 'LIVE' : 'PAPER'}`,
    ),
  };
}

/**
 * A session's limit worked out again by hand (trading/session-loss.ts `recompute`, 20 Nov 2026): from what to what, and
 * the loss so far -- so a limit that moved is never a surprise on the phone.
 */
export function sessionRecomputeAlert(r: { from: string; to: string; limit: number; beforeInr: number | null; afterInr: number; lossInr: number; at: number }, ctx: AlertContext): Alert {
  const rs = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
  return {
    key: `session-recompute:${ctx.account ?? ''}:${r.from}:${r.at}`,
    text: lines(
      headline(ctx, '↻', `SESSION LIMIT WORKED OUT AGAIN · ${escape(r.from)}–${escape(r.to)}`), '',
      `${r.limit}% of the "At most open" margin, with the lots the strategies trade now: ${r.beforeInr === null ? 'none' : rs(r.beforeInr)} → <b>${rs(r.afterInr)}</b>.`,
      `Lost so far this session: ${rs(Math.max(0, r.lossInr))}. Kept for the rest of the session.`, '',
      `🕒 ${istTime(r.at)} IST · ${ctx.mode === 'live' ? 'LIVE' : 'PAPER'}`,
    ),
  };
}

/** The entry window closed with nothing tried: the desk or the price feed was down the whole time. */
export function missedEntryAlert(
  strategy: string, entryTime: string, graceMin: number, at: number, ctx: AlertContext,
): Alert {
  return {
    key: `missed:${strategy}:${istDateKey(at)}`,
    text: lines(
      headline(ctx, '🚨', `ENTRY MISSED · ${escape(strategy)}`), '',
      `Nothing was entered between ${escape(entryTime)} and ${graceMin} minutes after it.`,
      'The desk could not read a live board in that time — it was not running, or Delta’s price feed was down. No order was placed today.',
      '',
      `🕒 ${istTime(at)} IST · auto-trading · ${ctx.mode === 'live' ? 'LIVE' : 'PAPER'}`,
    ),
  };
}

// ---------------------------------------------------- desk health (19 Nov 2026)

/** "2 min 10 s", "45 s", "1 h 05 min": how long something lasted, for a person. */
const lasted = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${pad(s % 60)} s`;
  return `${Math.floor(s / 3600)} h ${pad(Math.floor((s % 3600) / 60))} min`;
};

/**
 * The trading thread was held (observability/health-watch.ts): every hold of `FREEZE_ALERT_MS` or more since the last
 * such message, at most one message in ten minutes. Said once the thread is free again -- a thread that is held cannot
 * speak -- and while it was held nothing new was sent from it; a process held past the desk lock sends nothing at all.
 */
export function freezeAlert(holds: readonly { at: number; ms: number }[], at: number): Alert {
  const worst = holds.reduce((m, h) => Math.max(m, h.ms), 0);
  return {
    key: 'health:freeze',
    text: lines(
      `🧊 <b>TRADING THREAD HELD · ${(worst / 1000).toFixed(1)} s</b>`, '',
      holds.length === 1
        ? `It stopped for ${(worst / 1000).toFixed(1)} s at ${istTime(holds[0]!.at)} IST, and is running again.`
        : `It stopped ${holds.length} times (${holds.slice(0, 6).map((h) => `${istTime(h.at)} ${(h.ms / 1000).toFixed(1)} s`).join(', ')}${holds.length > 6 ? ', ...' : ''}), and is running again.`,
      'Stops and targets wait while it is held. The minute lines in the server log say what it was doing.', '',
      `🕒 ${istTime(at)} IST`,
    ),
  };
}

/**
 * A feed went quiet, or an account's private socket stopped (observability/health-watch.ts), and -- under the same key,
 * so the two read as a pair -- when it came back. `what`: the feed in words ("Option tickers", "Private socket · High").
 */
export function feedAlert(o: { key: string; what: string; down: boolean; since: number; lastAt: number | null; at: number; effect: string }): Alert {
  return {
    key: `health:${o.key}`,
    text: o.down
      ? lines(
        `📡 <b>FEED DOWN · ${escape(o.what)}</b>`, '',
        o.lastAt === null ? 'Nothing heard from Delta since the desk started.' : `Nothing heard from Delta for ${lasted(o.at - o.lastAt)} (last at ${istTime(o.lastAt)} IST).`,
        escape(o.effect), '',
        `🕒 ${istTime(o.at)} IST`,
      )
      : lines(
        `✅ <b>FEED BACK · ${escape(o.what)}</b>`, '',
        `Down for ${lasted(o.at - o.since)}; heard again at ${istTime(o.at)} IST.`,
      ),
  };
}

/**
 * The desk's open position on a contract is not what Delta holds (trading/position-check.ts), the same on two reads a
 * minute apart -- or, with `rows` empty, that it agrees again. Per account, under one key, so a fix replaces the alarm.
 */
export function positionCheckAlert(o: { account: string; rows: readonly { symbol: string; desk: number; delta: number }[]; at: number }): Alert {
  const n = (x: number) => (x > 0 ? `+${x}` : `${x}`);
  return {
    key: `positions:${o.account}`,
    text: o.rows.length
      ? lines(
        `⚠️ <b>POSITIONS OFF · ${escape(o.account)}</b>`, '',
        ...o.rows.slice(0, 15).map((r) => `${escape(r.symbol)}: desk ${n(r.desk)} · Delta ${n(r.delta)}`),
        o.rows.length > 15 ? `... and ${o.rows.length - 15} more` : null, '',
        'The same on two reads a minute apart. A position opened by hand in Delta\'s app shows here too; anything else, check the trade on the desk and on Delta.', '',
        `🕒 ${istTime(o.at)} IST`,
      )
      : lines(`✅ <b>POSITIONS AGREE · ${escape(o.account)}</b>`, '', `Desk and Delta hold the same again, at ${istTime(o.at)} IST.`),
  };
}

// -------------------------------------------------------------- formatting

/** Prices -- the option's and the perp's -- always to two decimals (owner, 2 Oct 2026): 90.00, 100.50, 84,612.37. */
const price = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qty = (n: number) => n.toLocaleString('en-US');

/** Rupees to the paisa, signed -- the one number every sign and icon is decided from. */
const rupees = (usdAmount: number) => Math.round(usdAmount * USDINR * 100) / 100;

/** Rupees main, dollars small, at the desk's own rate -- always to the paisa, two decimals. */
function inr(usdAmount: number): string {
  const r = Math.abs(rupees(usdAmount));
  return `₹${r.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const usd = (usdAmount: number) => `$${Math.abs(usdAmount).toFixed(2)}`;
const sign = (n: number) => (n > 0 ? '+' : n < 0 ? '-' : '');
const percent = (f: number) => `${(f * 100).toFixed(f * 100 < 10 ? 1 : 0)}%`;

/*
 * India time by arithmetic rather than Intl. IST has no daylight saving, so the
 * offset is a constant -- and Intl's short month for September is "Sep" or
 * "Sept" depending on the locale data the image ships, which is not something a
 * message format should quietly change with.
 */
const IST_OFFSET_MS = 5.5 * 3_600_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ist = (ms: number) => new Date(ms + IST_OFFSET_MS);
const pad = (n: number) => String(n).padStart(2, '0');

const istTime = (ms: number) => { const d = ist(ms); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
const istDate = (ms: number) => { const d = ist(ms); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; };
const istLongDate = (ms: number) => {
  const d = ist(ms);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};
const istDateKey = (ms: number) => {
  const d = ist(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
};

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
