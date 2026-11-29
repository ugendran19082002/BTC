import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXCHANGE_STOP_GUARD_X, EXCHANGE_STOP_WAIT_MS, backstopFor, stopAtFromEnv } from '../../src/trading/engine.js';
import { stopFillLimit } from '../../src/trading/money.js';
import type { PlaceOrderRequest } from '../../src/trading/types.js';
import { rig, ceProduct, planFor, quote } from './harness.js';

/**
 * The stop at Delta, the desk its fallback (owner, 29 Nov 2026: "SL trigger Delta side-la, namma side fallback mattum").
 * At 13:52 the P-59000's offer went from 68 to 339 in forty seconds; the desk saw 339 first, took Delta's backstop off
 * and bought back at the market at 389.9 -- the backstop, a limit at 180, would have filled at 14:01. With the stop at
 * Delta the order there is the stop itself, armed by the mark; an offer alone does not close anything; and the desk buys
 * back only when Delta's stop has not: the mark through the stop for two minutes, or at the guard inside the close-out.
 */
const CE = ceProduct().symbol;
const STOP = 110;

async function opened(premium = 100.5, stopPrice = STOP) {
  const r = rig({ stopAt: 'exchange', quotes: [quote(CE, premium, premium + 0.5, { mark: premium + 0.2 })] });
  const asked: PlaceOrderRequest[] = [];
  const place = r.ex.placeOrder.bind(r.ex);
  r.ex.placeOrder = async (req) => { asked.push(req); return place(req); };
  const plan = planFor(ceProduct(), { tradeId: 't', lots: 1, stopPrice, takeProfitPrice: premium * 0.5, entry: { type: 'limit', limitPrice: premium, timeoutMs: 5_000, marketFallback: false } });
  const o = await r.engine.open(plan);
  assert.equal(o.ok, true, JSON.stringify(o).slice(0, 200));
  for (let i = 0; i < 4; i++) { r.advance(1_250); await r.engine.poll('t'); }
  return { r, asked, plan };
}
const stopLeg = async (r: ReturnType<typeof rig>) => (await r.ex.getOpenOrders(CE)).find((o) => o.type === 'stop_limit');
const exits = (r: ReturnType<typeof rig>) => r.events.filter((e) => e.event.t === 'exit_submitted').map((e) => (e.event as { reason?: string }).reason ?? '');

test('[critical] DESK_STOP_AT: the stop is at Delta unless it says desk', () => {
  assert.equal(stopAtFromEnv(undefined), 'exchange');
  assert.equal(stopAtFromEnv(''), 'exchange');
  assert.equal(stopAtFromEnv('exchange'), 'exchange');
  assert.equal(stopAtFromEnv(' Desk '), 'desk');
});

test('[critical] the order at Delta is the stop itself, a limit 15% through, armed by the mark at any premium', async () => {
  for (const premium of [10, 100.5]) {
    const { r, asked } = await opened(premium, premium * 1.1);
    const leg = await stopLeg(r);
    assert.ok(leg, `${premium}: a stop at Delta`);
    assert.equal(leg!.stopPrice, Math.ceil(premium * 1.1 * 10 - 1e-9) / 10, `${premium}: at the stop, not the backstop further out`);
    assert.equal(leg!.limitPrice, stopFillLimit('buy', leg!.stopPrice!, 0.1), `${premium}: 15% through`);
    assert.equal(asked.find((x) => x.role === 'stop_loss')?.triggerOn, 'mark', `${premium}: armed by the mark, even under 20`);
  }
});

test('[critical] a stop step moves the order at Delta in place: the same order, the new stop and its limit', async () => {
  const { r } = await opened();
  const before = await stopLeg(r);
  await r.engine.updateProtection('t', { stopPrice: 130 });
  const after = await stopLeg(r);
  assert.equal(after?.orderId, before?.orderId, 'edited, not cancelled and placed again');
  assert.equal(after?.stopPrice, 130);
  assert.equal(after?.limitPrice, stopFillLimit('buy', 130, 0.1));
});

test('[critical] the offer alone through the stop closes nothing: Delta\'s stop stays and the position is held', async () => {
  const { r } = await opened();
  // 13:52: the offer runs on an empty book, the mark has not followed.
  for (let i = 0; i < 6; i++) {
    r.advance(1_000);
    r.ex.tick(quote(CE, 300, 339, { mark: 105, ts: r.now() }));
    await r.engine.checkStops(CE, ['t']);
    await r.engine.poll('t');
  }
  assert.deepEqual(exits(r), [], 'no close from the desk');
  assert.ok(await stopLeg(r), 'Delta\'s stop still resting');
  assert.equal(r.store.peek('t')!.state.position, -1, 'still short');
});

test('[critical] the mark at the stop with a book to fill: Delta\'s own stop buys it back, the desk sends nothing', async () => {
  const { r } = await opened();
  r.advance(1_000);
  r.ex.tick(quote(CE, 114, 115, { mark: 112, ts: r.now() }));
  for (let i = 0; i < 3; i++) { await r.engine.poll('t'); r.advance(1_000); }
  const st = r.store.peek('t')!.state;
  assert.equal(st.position, 0, 'flat');
  assert.equal(st.exitWinner, 'stop_loss', 'Delta\'s stop did it');
  assert.deepEqual(exits(r), [], 'no close from the desk');
});

test('[critical] a gap past the limit: Delta\'s stop waits; two minutes on with the mark still through, the desk closes it', async () => {
  const { r } = await opened();
  const gap = () => r.ex.tick(quote(CE, 150, 160, { mark: 120, ts: r.now() }));
  r.advance(1_000); gap();
  await r.engine.checkStops(CE, ['t']);
  r.advance(EXCHANGE_STOP_WAIT_MS - 1_000); gap();
  await r.engine.checkStops(CE, ['t']);
  assert.deepEqual(exits(r), [], 'still Delta\'s to fill, a second short of the wait');
  r.advance(1_000); gap();
  await r.engine.checkStops(CE, ['t']);
  const said = exits(r);
  assert.equal(said.length, 1, 'the desk closes once');
  assert.match(said[0]!, /stop fallback: the mark has been through the stop 110 for 120 s/);
});

test('[critical] the mark at the guard -- the backstop inside the close-out, never past it -- the desk closes at once', async () => {
  const { r } = await opened();
  const entry = r.store.peek('t')!.state.entryAvgPrice;
  const guard = Math.min(STOP * EXCHANGE_STOP_GUARD_X, backstopFor(STOP, entry));
  r.advance(1_000);
  r.ex.tick(quote(CE, guard + 50, guard + 60, { mark: guard + 1, ts: r.now() }));
  await r.engine.checkStops(CE, ['t']);
  const said = exits(r);
  assert.equal(said.length, 1);
  assert.match(said[0]!, /stop fallback: the mark at .* and Delta's stop has not bought it back/);
});

test('the mark back under the stop starts the wait again', async () => {
  const { r } = await opened();
  r.advance(1_000); r.ex.tick(quote(CE, 150, 160, { mark: 120, ts: r.now() }));
  await r.engine.checkStops(CE, ['t']);
  r.advance(60_000); r.ex.tick(quote(CE, 104, 105, { mark: 104, ts: r.now() }));
  await r.engine.poll('t');
  r.advance(1_000); r.ex.tick(quote(CE, 150, 160, { mark: 120, ts: r.now() }));
  await r.engine.checkStops(CE, ['t']);
  r.advance(EXCHANGE_STOP_WAIT_MS - 5_000); r.ex.tick(quote(CE, 150, 160, { mark: 120, ts: r.now() }));
  await r.engine.checkStops(CE, ['t']);
  assert.deepEqual(exits(r), [], 'the two minutes run from when the mark came back through');
});

// ------------------------------------------------ the book at an exit's fill (29 Nov 2026: "close ana time ask bid market price")
test('[critical] an exit\'s fill carries the board\'s book as it was seen; an entry\'s does not', async () => {
  const board = { bid: 114, ask: 115, mark: 112 };
  const r = rig({ stopAt: 'exchange', quotes: [quote(CE, 100.5, 101, { mark: 100.7 })], boardQuote: () => ({ ...quote(CE, board.bid, board.ask, { mark: board.mark }), ts: 1_234 }) });
  const plan = planFor(ceProduct(), { tradeId: 't', lots: 1, stopPrice: STOP, takeProfitPrice: 50 });
  assert.equal((await r.engine.open(plan)).ok, true);
  for (let i = 0; i < 3; i++) { r.advance(1_250); await r.engine.poll('t'); }
  r.advance(1_000);
  r.ex.tick(quote(CE, 114, 115, { mark: 112, ts: r.now() }));
  for (let i = 0; i < 3; i++) { await r.engine.poll('t'); r.advance(1_000); }
  const fills = r.events.map((e) => e.event).filter((e) => e.t === 'fill') as { role: string; book?: unknown }[];
  const entry = fills.find((f) => f.role === 'entry'), exit = fills.find((f) => f.role === 'stop_loss');
  assert.ok(entry && exit, JSON.stringify(fills));
  assert.equal(entry!.book, undefined, 'the entry has its book on entry_submitted already');
  assert.deepEqual(exit!.book, { bid: 114, ask: 115, mark: 112, at: 1_234 });
});
