import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orderPlan, type PlaceInput } from '../../src/trading/order-plan.js';
import { initialTrade } from '../../src/trading/machine.js';
import { clientId, ENTRY_EXPIRED_WAIT_MS, ENTRY_NOWHERE_MS, EXPIRED_AFTER_MS } from '../../src/trading/engine.js';
import type { EngineDeps } from '../../src/trading/engine.js';
import { rig, ceProduct, quote, EXPIRY_TS, type Rig } from './harness.js';

/**
 * Entries cut off by a deploy between the trade's first save and its order (18 Dec 2026, 11:48:07 IST, four of them in one
 * second). Two never reached Delta and read "waiting" until the owner cancelled them at 17:40, after the contract had
 * expired; two had reached it and filled. The desk must tell one from the other, and never drop a position.
 */
const CE = 'C-BTC-80000-080926';
const WINDOW_MS = 300_000;
const base: PlaceInput = { symbol: CE, optionSide: 'CE', strike: 80_000, expiryTs: EXPIRY_TS, lots: 1, leverage: 200 };
const CID = clientId('T', 'entry');

/** The trade as the stopped desk left it: saved, nothing written after. */
async function cutOff(opts: { heardFills?: EngineDeps['heardFills'] } = {}): Promise<Rig> {
  const r = rig({ products: [ceProduct()], quotes: [quote(CE, 15, 15.5)], ...opts });
  const plan = orderPlan({ ...base, limitPrice: 15.5, timeoutMs: WINDOW_MS, takeProfitPct: 0.8, stopLossPct: 3 }, 'T');
  await r.store.save({
    plan, events: [],
    state: initialTrade({ tradeId: 'T', symbol: CE, productId: 111, optionSide: 'CE', requestedSize: 1, at: r.now() }),
  });
  return r;
}
/** The same, with the order on Delta's book. */
async function reached(opts: { heardFills?: EngineDeps['heardFills'] } = {}): Promise<Rig> {
  const r = await cutOff(opts);
  await r.ex.placeOrder({ clientOrderId: CID, symbol: CE, productId: 111, side: 'sell', type: 'limit', size: 1, limitPrice: 15.5, role: 'entry' });
  return r;
}
/** Every look-up by client id, the book and the history stop showing the entry. */
function hide(r: Rig) {
  const byId = r.ex.getOrderByClientId.bind(r.ex), open = r.ex.getOpenOrders.bind(r.ex), history = r.ex.getOrderHistory.bind(r.ex);
  r.ex.getOrderByClientId = async (c, s) => (c === CID ? null : byId(c, s));
  r.ex.getOpenOrders = async (s) => (await open(s)).filter((o) => o.clientOrderId !== CID);
  r.ex.getOrderHistory = async (s, n) => (await history(s, n)).filter((o) => o.clientOrderId !== CID);
}
async function pollFor(r: Rig, ms: number, every = 5_000) {
  for (let t = 0; t < ms; t += every) { r.advance(every); r.ex.tick(quote(CE, 15, 15.2, { ts: r.now() })); await r.engine.poll('T'); }
}
const state = (r: Rig) => r.store.peek('T')!.state;

test('[critical] saved and never sent: ended two minutes on, its place under "at most open" given back, nothing sent', async () => {
  const r = await cutOff();
  await r.engine.recover();
  await pollFor(r, ENTRY_NOWHERE_MS - 10_000);
  assert.equal(state(r).phase, 'precheck', 'not before two minutes of looking');
  await pollFor(r, 20_000);
  assert.equal(state(r).phase, 'aborted');
  assert.equal(state(r).position, 0);
  assert.match(state(r).note ?? '', /never reached Delta/);
  assert.equal((await r.store.open()).length, 0);
  assert.equal((await r.ex.getOrderHistory(CE, 50)).length + (await r.ex.getOpenOrders(CE)).length, 0, 'no order was sent');
});

test('[critical] it had reached Delta and filled: an open trade with its stop and target, never given up', async () => {
  const r = await reached();
  r.ex.tick(quote(CE, 15.5, 16, { ts: r.now() }));
  await pollFor(r, ENTRY_NOWHERE_MS + 30_000);
  assert.equal(state(r).phase, 'protected');
  assert.equal(state(r).position, -1);
  assert.equal(state(r).entryOrderId, CID);
  assert.ok(state(r).protection.stopLoss && state(r).protection.takeProfit);
  assert.equal(r.store.peek('T')!.events[0]!.t, 'entry_submitted', 'written down as sent');
});

test('[critical] it had reached Delta and still rests: its window runs from when it was saved, then it is cancelled', async () => {
  const r = await reached();
  await pollFor(r, WINDOW_MS - 10_000);
  assert.equal(state(r).phase, 'entry_pending', 'a working entry like any other');
  await pollFor(r, 20_000);
  assert.equal(state(r).phase, 'aborted');
  assert.equal((await r.ex.getOpenOrders(CE)).length, 0, 'off the book');
});

test('[critical] the look-ups miss it but it filled: found behind the contract\'s fills', async () => {
  const r = await reached();
  r.ex.tick(quote(CE, 15.5, 16, { ts: r.now() }));
  hide(r);
  await pollFor(r, ENTRY_NOWHERE_MS + 30_000);
  assert.equal(state(r).position, -1);
  assert.ok(state(r).protection.stopLoss);
});

test('[critical] a fill whose order cannot be looked up decides nothing; answered later, it is the trade\'s', async () => {
  const r = await reached();
  r.ex.tick(quote(CE, 15.5, 16, { ts: r.now() }));
  hide(r);
  const byOrder = r.ex.getOrderById.bind(r.ex);
  r.ex.getOrderById = async () => { throw new Error('No answer from Delta'); };
  await pollFor(r, 3 * ENTRY_NOWHERE_MS);
  assert.equal(state(r).phase, 'precheck', 'waited for');
  r.ex.getOrderById = byOrder;
  await pollFor(r, 10_000);
  assert.equal(state(r).position, -1);
});

for (const [what, broken] of [
  ['the look-up', (r: Rig) => { r.ex.getOrderByClientId = async () => { throw new Error('No answer'); }; }],
  ['the resting book', (r: Rig) => { r.ex.getRestingBook = async () => null; }],
  ['the fills', (r: Rig) => { r.ex.getFills = async () => { throw new Error('No answer'); }; }],
] as const) {
  test(`[critical] ${what} cannot be read: nothing given up`, async () => {
    const r = await cutOff();
    broken(r);
    await pollFor(r, 3 * ENTRY_NOWHERE_MS);
    assert.equal(state(r).phase, 'precheck');
  });
}

test('[critical] heard filled on the private socket while every read says nothing: an open trade', async () => {
  const r = await cutOff({ heardFills: async () => [{ orderId: '77', clientOrderId: CID, side: 'sell', size: 1, price: 15.5, at: 1 }] });
  await pollFor(r, ENTRY_NOWHERE_MS + 10_000);
  assert.equal(state(r).entrySize, 1);
  assert.equal(state(r).entryAvgPrice, 15.5);
  assert.notEqual(state(r).phase, 'aborted');
});

test('[critical] the contract expired and Delta still cannot be asked: ended ten minutes on, not left waiting', async () => {
  const r = await cutOff();
  r.ex.getOrderByClientId = async () => { throw new Error('No answer'); };
  r.advance(EXPIRY_TS * 1000 + EXPIRED_AFTER_MS - r.now());
  await r.engine.poll('T');
  assert.equal(state(r).phase, 'precheck');
  await pollFor(r, ENTRY_EXPIRED_WAIT_MS - 10_000);
  assert.equal(state(r).phase, 'precheck', 'looked for first');
  await pollFor(r, 20_000);
  assert.equal(state(r).phase, 'aborted');
  assert.match(state(r).note ?? '', /contract expired/);
});
