import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONTRACT_STOP_TO, UNPRICED_FLAT_WAIT_MS, clientStem, partOf, stopsPastCloseOut, type HeardOrder, type TradeRecord } from '../../src/trading/engine.js';
import { closeTogetherProblems, parseCloseTogether, CLOSE_TOGETHER_DEFAULT } from '../../src/trading/close-together.js';
import type { PlaceOrderRequest } from '../../src/trading/types.js';
import { rig, ceProduct, planFor, quote } from './harness.js';

/**
 * The fixes of the 18 Dec 2026 full check: the desk's stop closes of one contract as one order (16 Dec 14:48), the fill
 * of a position gone at Delta found before it is written off, the "stop is on" note never lost, stops held inside the
 * contract's close-out, and trades read back after a start beside the loops.
 */
const CE = ceProduct().symbol;
const IDS = [0, 1, 2, 3].map((i) => `${CE}-170000000000${i}`);

async function four(from: number | null = 3, over: Parameters<typeof rig>[0] = {}, lots = 1) {
  const r = rig({ stopAt: 'exchange', closeGuard: true, limits: { allowPyramiding: true }, quotes: [quote(CE, 100.5, 101, { mark: 100.7 })], closeTogetherFrom: () => from, ...over });
  const asked: PlaceOrderRequest[] = [];
  const place = r.ex.placeOrder.bind(r.ex);
  r.ex.placeOrder = async (req) => { asked.push(req); return place(req); };
  for (const tradeId of IDS) {
    const o = await r.engine.open(planFor(ceProduct(), { tradeId, lots, stopPrice: 110, takeProfitPrice: 50, entry: { type: 'limit', limitPrice: 100.5, timeoutMs: 5_000, marketFallback: false } }));
    assert.equal(o.ok, true, JSON.stringify(o).slice(0, 300));
    await r.engine.poll(tradeId);
  }
  for (const id of IDS) { r.advance(1_000); await r.engine.poll(id); assert.equal(r.store.peek(id)!.state.phase, 'protected'); }
  asked.length = 0;
  return { r, asked };
}
/** 14:48: the mark past every stop's limit and past the guard, the offer too far for Delta's stops to fill. */
const spike = (r: ReturnType<typeof rig>) => { r.advance(1_000); r.ex.tick(quote(CE, 290, 300, { mark: 295, ts: r.now() })); };
const closes = (asked: PlaceOrderRequest[]) => asked.filter((x) => x.role === 'exit');
const held = async (r: ReturnType<typeof rig>) => (await r.ex.getPositions()).find((p) => p.symbol === CE)?.size ?? 0;

test('[critical] four stops past a spike are bought back by one order, and each trade books its own part', async () => {
  const { r, asked } = await four(3, {}, 5);
  spike(r);
  assert.deepEqual((await r.engine.checkStops(CE, IDS)).sort(), [...IDS].sort());
  assert.equal(closes(asked).length, 1, 'one order');
  assert.deepEqual([closes(asked)[0]!.size, closes(asked)[0]!.reduceOnly, closes(asked)[0]!.side], [20, true, 'buy']);
  assert.equal(await held(r), 0, 'flat at Delta');
  for (const id of IDS) {
    const { state } = r.store.peek(id)!;
    assert.deepEqual([state.phase, state.position, state.exitSize, state.exitAvgPrice, state.exitWinner], ['flat', 0, 5, 300, 'manual'], id);
  }
  assert.equal((await r.ex.getOpenOrders(CE)).length, 0, 'no exit left resting');
});

test('[critical] switched off, or too few of them: each trade closes on its own order, as before', async () => {
  for (const from of [null, 5]) {
    const { r, asked } = await four(from);
    spike(r);
    await r.engine.checkStops(CE, IDS);
    assert.equal(closes(asked).length, 4, `from ${from}`);
    assert.equal(await held(r), 0);
  }
});

test('[critical] Delta holds something else than the trades add up to: no shared order is sent', async () => {
  const { r, asked } = await four();
  r.ex.forcePosition(CE, -3);
  spike(r);
  await r.engine.checkStops(CE, IDS);
  assert.ok(closes(asked).every((x) => x.size === 1), 'only closes of one trade each');
  assert.ok(await held(r) <= 0, 'never long');
});

test('[critical] a trade on the contract that is not at its stop keeps its position and its exits', async () => {
  const { r, asked } = await four();
  spike(r);
  await r.engine.checkStops(CE, IDS.slice(0, 3));
  assert.deepEqual(closes(asked).map((x) => x.size), [3]);
  assert.equal(await held(r), -1);
  const last = r.store.peek(IDS[3]!)!.state;
  assert.deepEqual([last.phase, last.position], ['protected', -1]);
  assert.equal((await r.ex.getOpenOrders(CE)).length, 2, 'its target and its stop');
});

test('[critical] the shared order fills in part: the rest goes at the market, and nothing is bought twice', async () => {
  const { r, asked } = await four();
  r.ex.configure({ slippageLadder: [{ price: 300, size: 2 }, { price: 900, size: 50 }] });
  spike(r);
  await r.engine.checkStops(CE, IDS);
  assert.equal(closes(asked).reduce((n, x) => Math.max(n, x.size), 0), 4);
  assert.equal(await held(r), 0);
  const got = IDS.map((id) => r.store.peek(id)!.state);
  assert.ok(got.every((s) => s.position === 0 && s.exitSize === 1), JSON.stringify(got.map((s) => [s.position, s.exitSize])));
});

test('[critical] no answer to the shared order, and it had landed: each trade finds its part, none is closed again', async () => {
  const { r, asked } = await four();
  r.ex.configure({ nextFault: { kind: 'submit_timeout', landed: true }, nextFaultOn: 'exit' });
  spike(r);
  await r.engine.checkStops(CE, IDS);
  assert.equal(closes(asked).length, 1, 'nothing sent beside the one unanswered');
  for (let i = 0; i < 3; i++) { spike(r); await r.engine.checkStops(CE, IDS); for (const id of IDS) await r.engine.poll(id); }
  assert.equal(await held(r), 0, 'flat, never long');
  assert.equal(closes(asked).length, 1);
  for (const id of IDS) assert.deepEqual([r.store.peek(id)!.state.position, r.store.peek(id)!.state.exitAvgPrice], [0, 300]);
});

test('[critical] no answer to the shared order, and it never landed: the trades are closed on the next looks', async () => {
  const { r } = await four();
  r.ex.configure({ nextFault: { kind: 'submit_timeout', landed: false }, nextFaultOn: 'exit' });
  spike(r);
  await r.engine.checkStops(CE, IDS);
  assert.equal(await held(r), -4);
  for (let i = 0; i < 4; i++) { spike(r); await r.engine.checkStops(CE, IDS); for (const id of IDS) await r.engine.poll(id); }
  assert.equal(await held(r), 0);
});

test('[critical] the shared order refused by the rate limit: nothing is lost, and the trades close once it is over', async () => {
  const { r } = await four();
  r.ex.configure({ nextFault: { kind: 'rate_limited' }, nextFaultOn: 'exit' });
  spike(r);
  await r.engine.checkStops(CE, IDS);
  for (let i = 0; i < 4; i++) { r.advance(6_000); spike(r); await r.engine.checkStops(CE, IDS); for (const id of IDS) await r.engine.poll(id); }
  assert.equal(await held(r), 0);
  for (const id of IDS) assert.equal(r.store.peek(id)!.state.position, 0);
});

test('[critical] a stop that fills while the exits come off is booked as the stop, and is not bought twice', async () => {
  const { r, asked } = await four();
  spike(r);
  const cancel = r.ex.cancelOrder.bind(r.ex);
  let once = false;
  r.ex.cancelOrder = async (o) => {
    if (!once) { once = true; r.ex.tick(quote(CE, 110, 111, { mark: 295, ts: r.now() })); r.ex.tick(quote(CE, 290, 300, { mark: 295, ts: r.now() })); }
    return cancel(o);
  };
  await r.engine.checkStops(CE, IDS);
  for (let i = 0; i < 3; i++) { spike(r); for (const id of IDS) await r.engine.poll(id); }
  assert.equal(await held(r), 0, 'flat, never long');
  assert.ok(closes(asked).reduce((n, x) => n + x.size, 0) <= 4);
  for (const id of IDS) assert.deepEqual([r.store.peek(id)!.state.position, r.store.peek(id)!.state.exitSize], [0, 1], id);
});

test('the part of a shared order is read off the trade\'s own notes', async () => {
  const { r, asked } = await four(3, {}, 2);
  spike(r);
  await r.engine.checkStops(CE, IDS);
  const cid = closes(asked)[0]!.clientOrderId;
  assert.deepEqual(IDS.map((id) => partOf(r.store.peek(id)!, cid)!.offset).sort(), [0, 2, 4, 6]);
  assert.equal(partOf(r.store.peek(IDS[0]!)!, 'another'), null);
});

// ------------------------------------------------------------------ a position gone, and how it closed
test('[critical] gone at Delta with its reads unanswered: the fill the private socket heard is booked', async () => {
  const heard: HeardOrder[] = [];
  const { r } = await four(null, { heardFills: async (_s, stem) => heard.filter((h) => h.clientOrderId.startsWith(stem)) });
  const id = IDS[0]!;
  heard.push({ orderId: 'D1', clientOrderId: `${clientStem(id)}S0`, side: 'buy', size: 1, price: 139, at: r.now() });
  r.ex.forcePosition(CE, 0);
  r.ex.getOrderHistory = async () => { throw new Error('no answer'); };
  const { state } = (await r.engine.reconcile(id))!;
  assert.deepEqual([state.phase, state.position, state.exitAvgPrice, state.exitWinner], ['flat', 0, 139, 'stop_loss']);
});

test('[critical] gone at Delta and nothing can be read: kept, not written off at nothing -- until the wait is over', async () => {
  const { r } = await four(null);
  const id = IDS[0]!;
  r.ex.forcePosition(CE, 0);
  r.ex.getOrderHistory = async () => { throw new Error('no answer'); };
  assert.equal((await r.engine.reconcile(id))!.state.position, -1, 'kept');
  r.advance(UNPRICED_FLAT_WAIT_MS + 1);
  assert.equal((await r.engine.reconcile(id))!.state.position, 0, 'and settled after it');
});

// ------------------------------------------------------------------ the note that went missing
test('[critical] a poll while the sale is still being written leaves the trade alone, and the stop\'s note is kept', async () => {
  const r = rig({ stopAt: 'exchange', quotes: [quote(CE, 100.5, 101)] });
  const place = r.ex.placeOrder.bind(r.ex);
  let during: unknown = 'not asked';
  r.ex.placeOrder = async (req) => {
    const ack = await place(req);
    if (req.role === 'entry') during = await r.engine.poll('t');
    return ack;
  };
  await r.engine.open(planFor(ceProduct(), { tradeId: 't', lots: 1 }));
  assert.equal((during as { phase: string }).phase, 'precheck', 'answered at once, nothing done');
  await r.engine.poll('t');
  const notes = r.store.peek('t')!.events.map((e) => e.t);
  assert.deepEqual(notes.slice(0, 3), ['entry_submitted', 'fill', 'protection_placed']);
});

// ------------------------------------------------------------------ the contract's close-out
const short = (id: string, entry: number, over: { lev?: number; max?: number; spot?: number | null; pct?: number } = {}): TradeRecord => {
  const max = over.max ?? 115.3;
  return {
    plan: { ...planFor(ceProduct(), { tradeId: id }), leverage: over.lev ?? 175, exitAsk: { stopLossPct: over.pct ?? 2.5, stopMaxPoints: max }, stopPrice: Math.min(entry * (1 + (over.pct ?? 2.5)), entry + max) },
    state: { tradeId: id, position: -1, entryAvgPrice: entry, perpEntry: over.spot === undefined ? 44_850 : over.spot, phase: 'protected' },
    events: [],
  } as unknown as TradeRecord;
};

test('[critical] a sale far over its contract\'s average has its stop brought inside the contract\'s close-out; the rest stay', () => {
  // 18 Dec, P-BTC-44000: 24 sales near 33, one at 49 -- stop 164.3 against a close-out near 161.8.
  const open = [...Array.from({ length: 24 }, (_, i) => short(`a${i}`, 33)), short('far', 49)];
  const out = stopsPastCloseOut(open);
  assert.deepEqual(out.map((x) => x.tradeId), ['far']);
  const avg = (24 * 33 + 49) / 25, room = 44_850 * 0.5 / 175;
  assert.ok(49 + out[0]!.stopMaxPoints <= avg + room * CONTRACT_STOP_TO + 1e-9, 'inside the contract\'s room');
  assert.deepEqual(stopsPastCloseOut([...open.slice(0, 24), short('near', 49, { max: avg + room * 0.97 - 49 })]), [], 'one still inside it is left where it is');
  assert.deepEqual(stopsPastCloseOut([short('far', 49)]), [], 'alone on its contract it is its own average');
  assert.deepEqual(stopsPastCloseOut([...open, short('x', 33, { spot: null })]), [], 'BTC at an entry not known: nothing moved');
});

test('[critical] the stop at Delta moves to the tighter hold, says so, and never moves out', async () => {
  const r = rig({ stopAt: 'exchange', quotes: [quote(CE, 100.5, 101, { mark: 100.7 })] });
  await r.engine.open(planFor(ceProduct(), { tradeId: 't', lots: 1, stopPrice: 301.5, takeProfitPrice: 50, exitAsk: { stopLossPct: 2, takeProfitPct: 0.5, stopMaxPoints: 180 } }));
  await r.engine.poll('t'); r.advance(1_000); await r.engine.poll('t');
  const stop = async () => (await r.ex.getOpenOrders(CE)).find((o) => o.type === 'stop_limit')?.stopPrice;
  assert.equal(await stop(), 280.5);
  await r.engine.holdStopInside('t', 150);
  assert.equal(await stop(), 250.5);
  assert.match(JSON.stringify(r.store.peek('t')!.events.at(-1)), /stop 280\.5 → 250\.5/);
  await r.engine.holdStopInside('t', 170);
  assert.equal(await stop(), 250.5, 'never out again');
});

// ------------------------------------------------------------------ after a start
test('[critical] read back after a start: the trade without its exits first, the protected ones in turn, and an end to it', async () => {
  const { r } = await four(null);
  const bare = IDS[3]!;
  const rec = r.store.peek(bare)!;
  rec.state = { ...rec.state, phase: 'position_open', protection: { ...rec.state.protection, stopLoss: null } };
  const seen: string[] = [];
  const reconcile = r.engine.reconcile.bind(r.engine);
  r.engine.reconcile = async (id) => { seen.push(id); return reconcile(id); };
  let turns = 0;
  await r.engine.recover(async () => ++turns <= 2);
  assert.equal(seen[0], bare, 'first, with no turn waited for');
  assert.equal(seen.length, 3, 'then two, and stopped when told to');
});

// ------------------------------------------------------------------ the setting
test('the setting: off until set, kept only when it reads', () => {
  assert.deepEqual(parseCloseTogether(null), CLOSE_TOGETHER_DEFAULT);
  assert.equal(CLOSE_TOGETHER_DEFAULT.on, false);
  assert.deepEqual(parseCloseTogether('{"on":true,"min":4}'), { on: true, min: 4 });
  for (const raw of ['{', '{"on":true,"min":1}', '{"on":"yes","min":3}']) assert.deepEqual(parseCloseTogether(raw), CLOSE_TOGETHER_DEFAULT);
  assert.deepEqual(closeTogetherProblems({ on: true, min: 3 }), []);
  assert.equal(closeTogetherProblems({ on: 1, min: 2.5 }).length, 2);
});
