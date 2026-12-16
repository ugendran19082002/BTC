import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { tradeView } from '../../src/http/routes/trade.routes.js';
import { closePool } from '../../src/db/pool.js';
import { rig, ceProduct, planFor, quote } from '../trading/harness.js';
import { initialTrade, replay } from '../../src/trading/machine.js';
import type { TradeRecord } from '../../src/trading/engine.js';

after(closePool);

/**
 * What the position card is told, for one trade.
 *
 * 30 Sep 2026, two fixes. "If closed now" was priced at the mark, a price no
 * close prints: buying a short back pays the offer, which is what the close
 * sheet has always used. And the P&L was sized from Delta's row for the
 * contract, which with two strategies on one strike (decision 0011) is both
 * trades' contracts, not this one's.
 */

const CE = ceProduct().symbol;

async function shortAt(entry: number) {
  const r = rig({ quotes: [quote(CE, entry, entry + 0.5)] });
  const plan = planFor(ceProduct(), {
    lots: 100, stopPrice: null, takeProfitPrice: null,
    entry: { type: 'limit', limitPrice: entry, timeoutMs: 0, marketFallback: false, chase: null },
  });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  return r.store.peek(plan.tradeId)!;
}

test('[critical] "If closed now" buys back at the offer, not the mark', async () => {
  const rec = await shortAt(20);
  const q = quote(CE, 9, 11, { mark: 10 });
  const v = tradeView(rec, [], 0.001, q, 80_000);
  const atAsk = tradeView(rec, [], 0.001, { ...q, mark: 11 }, 80_000);
  assert.equal(v.live.netIfClosedUsd, atAsk.live.netIfClosedUsd, 'the same whatever the mark says: it is the ask');
  assert.ok(v.live.netIfClosedUsd! < v.live.unrealisedPnl!, 'paying the offer is worse than the mark says');
});

test('with no offer on the book it falls back to the mark, rather than a blank', async () => {
  const rec = await shortAt(20);
  const v = tradeView(rec, [], 0.001, quote(CE, 9, 0, { mark: 10, ask: null as unknown as number }), 80_000);
  assert.notEqual(v.live.netIfClosedUsd, null);
});

test('[critical] the P&L is this trade\'s own contracts, not Delta\'s row for the whole contract', async () => {
  const rec = await shortAt(20);
  const alone = tradeView(rec, [{ symbol: CE, size: -100, entryPrice: 20 } as never], 0.001, quote(CE, 9, 11, { mark: 10 }), 80_000);
  const shared = tradeView(rec, [{ symbol: CE, size: -200, entryPrice: 20 } as never], 0.001, quote(CE, 9, 11, { mark: 10 }), 80_000);
  assert.equal(shared.live.unrealisedPnl, alone.live.unrealisedPnl, 'another strategy\'s 100 on the same strike is not this card\'s');
  // At the ask, 11, not the mark, 10 (5 Nov 2026).
  assert.equal(alone.live.unrealisedPnl, (20 - 11) * 100 * 0.001);
});

test('[critical] the open P&L is at the price a close trades at: a short at the ask, whatever the mark (5 Nov 2026)', async () => {
  const rec = await shortAt(20);
  const q = quote(CE, 9, 11, { mark: 10 });
  const v = tradeView(rec, [{ symbol: CE, size: -100, entryPrice: 20, markPrice: 10 } as never], 0.001, q, 80_000);
  const otherMark = tradeView(rec, [{ symbol: CE, size: -100, entryPrice: 20, markPrice: 6 } as never], 0.001, { ...q, mark: 6 }, 80_000);
  assert.equal(v.live.unrealisedPnl, (20 - 11) * 100 * 0.001);
  assert.equal(otherMark.live.unrealisedPnl, v.live.unrealisedPnl, 'the mark moving does not move it');
  // No offer on the book: the mark, rather than a blank.
  const noAsk = tradeView(rec, [], 0.001, quote(CE, 9, 0, { mark: 10, ask: null as unknown as number }), 80_000);
  assert.equal(noAsk.live.unrealisedPnl, (20 - 10) * 100 * 0.001);
});

test('[critical] two trades on one contract: each card shows its own target and stop -- a trade with no stop shows none', async () => {
  // 2 Oct 2026: three signal trades on the 86,000 PE; one stop of 183.40 on the book, and every card said "Stop 183.40".
  const withStop = await shortAt(38.1);
  const noStop = { ...withStop, state: { ...withStop.state, tradeId: 'b', protection: { takeProfit: 'b-tp', stopLoss: null } } };
  const a = { ...withStop, state: { ...withStop.state, protection: { takeProfit: 'a-tp', stopLoss: 'a-sl' } } };
  const order = (id: string, type: 'limit' | 'stop_limit', at: number) => ({
    orderId: id, clientOrderId: id, symbol: CE, productId: 1, side: 'buy' as const, type, size: 2, filledSize: 0, averageFillPrice: null,
    limitPrice: type === 'limit' ? at : at + 20, stopPrice: type === 'limit' ? null : at, status: 'open' as const, reduceOnly: true, createdAt: 0, updatedAt: 0,
  });
  const book = [order('a-sl', 'stop_limit', 183.4), order('a-tp', 'limit', 1.9), order('b-tp', 'limit', 2.5)];
  const va = tradeView(a, [], 0.001, quote(CE, 20, 30), 86_000, book);
  const vb = tradeView(noStop, [], 0.001, quote(CE, 20, 30), 86_000, book);
  assert.deepEqual(va.onBook, { target: 1.9, stop: 183.4 });
  assert.deepEqual(vb.onBook, { target: 2.5, stop: null }, "B's own target, and no stop -- not A's 183.40");
  assert.equal(vb.ifExits!.stop, null);
  // an order nobody owns (placed by hand) is still read as the trade's, as the engine reads it
  const hand = { ...order('x', 'stop_limit', 150), clientOrderId: null };
  assert.equal(tradeView(noStop, [], 0.001, quote(CE, 20, 30), 86_000, [hand]).onBook!.stop, 150);
});

test('[critical] a perp SL close is named as one -- not "manual", though the desk closes at market -- from the state or the journal', async () => {
  const rec = await shortAt(38.1);
  const closed = (state: object, events: unknown[] = []) => ({
    ...rec,
    state: { ...rec.state, position: 0, exitSize: rec.state.entrySize, exitWinner: 'manual', ...state },
    events: [...rec.events, ...events],
  }) as typeof rec;
  const why = "BTC perp at 86,010.00 reached the signal's stop 86,019.00";
  assert.equal(tradeView(closed({ exitReason: why })).exitBy, 'perp-sl', 'from the state');
  // a trade closed before the state kept the reason: the journal still has it
  const old = tradeView(closed({ exitReason: undefined }, [{ t: 'exit_submitted', clientOrderId: 'x', reason: why, at: 1 }]));
  assert.equal(old.exitBy, 'perp-sl');
  assert.equal(old.exitReason, why);
  assert.equal(tradeView(closed({ exitReason: 'manual exit' })).exitBy, 'manual', 'a close by hand is still one');
  assert.equal(tradeView(closed({ exitReason: null, exitWinner: 'take_profit' })).exitBy, 'option-tgt');
  assert.equal(tradeView(rec).exitBy, null, 'open: no exit yet');
});

test('[critical] a target Delta would not take is said, with why -- until one is placed', async () => {
  const rec = await shortAt(38.1);
  const failed = { ...rec, events: [...rec.events, { t: 'protection_failed', reason: 'take_profit: reduce only order would exceed position', at: 2 }] } as typeof rec;
  assert.equal(tradeView(failed).protectionProblem, 'take_profit: reduce only order would exceed position');
  const placedSince = { ...failed, events: [...failed.events, { t: 'protection_placed', takeProfit: 'x', stopLoss: null, size: 2, at: 3 }] } as typeof rec;
  assert.equal(tradeView(placedSince).protectionProblem, null, 'placed since: no problem now');
});

test('[critical] an old bought position still reads as bought, priced at the bid; a short\'s card as ever (21 Oct 2026: selling only)', async () => {
  // Nothing is bought any more: one from the history -- or bought by hand -- is a record with a long position.
  const s0 = initialTrade({ tradeId: 'old-long', symbol: CE, productId: ceProduct().productId, optionSide: 'CE', requestedSize: 1, at: 0 });
  const state = replay(s0, [{ t: 'fill', role: 'entry', side: 'buy', size: 1, price: 40, orderId: 'b', at: 1 }]);
  const rec = { plan: planFor(ceProduct(), { tradeId: 'old-long', lots: 1, action: 'buy', accountId: 2, stopPrice: null, takeProfitPrice: null }), events: [], state } as TradeRecord;
  const q = quote(CE, 44, 46, { mark: 45 });
  const v = tradeView(rec, [], 0.001, q, 80_000, []);
  assert.equal(v.plan.action, 'buy');
  assert.equal(v.plan.accountId, 2);
  // A bought position is sold at the bid: the same whatever the offer or the mark says.
  const other = tradeView(rec, [], 0.001, { ...q, ask: 60, mark: 50 }, 80_000, []);
  assert.equal(v.live.netIfClosedUsd, other.live.netIfClosedUsd);
  const short = tradeView(await shortAt(20), [], 0.001, quote(CE, 9, 11, { mark: 10 }), 80_000);
  assert.deepEqual([short.plan.action, short.plan.accountId], ['sell', null]);
});

/**
 * A waiting order's time limit (owner, 14 Oct 2026: "is a waiting order's expiry shown -- desk and phone?").
 * It was not on either: the card said where the order rested and since when, never until when or what then.
 */
test('[critical] an order waiting to fill says when it was sent, when it gives up, and what follows', async () => {
  const waiting = async (entry: { timeoutMs: number; marketFallback: boolean; chase: { steps: number; everyMs: number; maxCrossSpreadPct: number | null } | null }) => {
    // Offered well over the book: it rests and does not fill.
    const r = rig({ quotes: [quote(CE, 20, 20.5)] });
    const plan = planFor(ceProduct(), { lots: 10, stopPrice: null, takeProfitPrice: null, entry: { type: 'limit', limitPrice: 40, ...entry } });
    const sentAt = r.now();
    await r.engine.open(plan);
    const rec = r.store.peek(plan.tradeId)!;
    assert.equal(rec.state.phase, 'entry_pending');
    return { view: tradeView(rec, [], 0.001, quote(CE, 20, 20.5), 80_000), sentAt };
  };
  // a signal strategy's order: five minutes, walking toward the bid for five seconds on the way, the rest cancelled
  const signal = await waiting({ timeoutMs: 300_000, marketFallback: false, chase: { steps: 5, everyMs: 1_000, maxCrossSpreadPct: 0.5 } });
  assert.deepEqual(signal.view.entryWait, { sentAt: signal.sentAt, deadline: signal.sentAt + 300_000, then: 'cancel', chaseMs: 5_000 });
  // a timed entry that crosses at the end of its wait
  const crossing = await waiting({ timeoutMs: 30_000, marketFallback: true, chase: null });
  assert.deepEqual(crossing.view.entryWait, { sentAt: crossing.sentAt, deadline: crossing.sentAt + 30_000, then: 'market', chaseMs: null });
  // an order with no limit rests until it fills or is cancelled: no deadline, nothing follows
  const resting = await waiting({ timeoutMs: 0, marketFallback: false, chase: null });
  assert.deepEqual(resting.view.entryWait, { sentAt: resting.sentAt, deadline: null, then: null, chaseMs: null });
  // a position that is in is not waiting: nothing is said of a limit that no longer applies
  assert.equal('entryWait' in tradeView(await shortAt(20), [], 0.001, quote(CE, 9, 11), 80_000), false);
});

test('the card is told the margin a short holds: spot ÷ leverage per contract, and none without a spot (16 Dec 2026)', async () => {
  const rec = await shortAt(20);
  const v = tradeView(rec, [], 0.001, quote(CE, 9, 11, { mark: 10 }), 80_000);
  const lev = Math.min(Math.max(rec.plan.leverage ?? 1, 1), 200);
  assert.ok(Math.abs(v.live.marginUsd! - (80_000 / lev) * 0.001 * 100) < 1e-9, `margin ${v.live.marginUsd} at ${lev}x`);
  assert.equal(tradeView(rec, [], 0.001, quote(CE, 9, 11, { mark: 10 }), null).live.marginUsd, null);
});
