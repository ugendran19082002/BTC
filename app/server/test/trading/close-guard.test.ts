import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rig, ceProduct, planFor, quote, type Rig } from './harness.js';
import { CLOSE_HOLD_MS, EXPIRED_AFTER_MS, closeGuardFromEnv, contractExpiryOf } from '../../src/trading/engine.js';
import { OrderRejected, SubmitTimeout } from '../../src/trading/exchange/port.js';

/**
 * The close guard (16 Dec 2026, owner: "fix all best pratice and deploy"). At the 14:48 crash a buy-back of a 1-lot sale
 * went out, Delta gave no answer, the stop watch sent a second one ten seconds later, and both filled: the sale became a
 * 1-lot long. Then 456 buy-backs Delta refused for having no position to reduce, one every few seconds for 48 minutes.
 */

const CE = ceProduct().symbol;
async function sold(closeGuard: boolean) {
  const r = rig({ quotes: [quote(CE, 100.5, 101)], closeGuard });
  const plan = planFor(ceProduct(), { tradeId: 'T', takeProfitPrice: 20, stopPrice: 110 });
  assert.equal((await r.engine.open(plan)).ok, true);
  await r.engine.poll('T');
  await r.engine.poll('T');
  return r;
}
/** Every exit order sent, counted; `answer` decides what Delta says to each. */
function exits(r: Rig, answer: (n: number) => Error | null) {
  const place = r.ex.placeOrder.bind(r.ex);
  const sent: number[] = [];
  r.ex.placeOrder = async (req) => {
    if (req.role !== 'exit') return place(req);
    sent.push(r.now());
    const e = answer(sent.length);
    if (e) throw e;
    return place(req);
  };
  return sent;
}

test('the switch: on unless DESK_CLOSE_GUARD is off', () => {
  assert.equal(closeGuardFromEnv(undefined), true);
  assert.equal(closeGuardFromEnv(''), true);
  assert.equal(closeGuardFromEnv('on'), true);
  for (const v of ['off', 'OFF', '0', 'false', 'no']) assert.equal(closeGuardFromEnv(v), false, v);
});

test('[critical] a buy-back with no answer: no second one beside it while Delta cannot say what became of it; once it says the order is not there, the next goes', async () => {
  const r = await sold(true);
  const sent = exits(r, (n) => (n === 1 ? new SubmitTimeout('no answer to POST /v2/orders') : null));
  const look = r.ex.getOrderByClientId.bind(r.ex);
  let silent = true;
  r.ex.getOrderByClientId = async (id, sym) => { if (silent) throw new SubmitTimeout(id); return look(id, sym); };
  await r.engine.closeNow('T', 'stop reached');
  assert.equal(sent.length, 1);
  r.advance(10_000);
  await r.engine.closeNow('T', 'stop reached: again, ten seconds on');
  assert.equal(sent.length, 1, 'no second buy-back while the first is unanswered (14:48:46)');
  silent = false;   // Delta answers: no such order
  r.advance(10_000);
  const after = await r.engine.closeNow('T', 'stop reached');
  assert.equal(sent.length, 2, 'known not there: the close goes');
  assert.equal(after!.position, 0, 'and closes it');
});

test('[critical] without the guard (DESK_CLOSE_GUARD=off), as before: the second buy-back is sent beside the unanswered one', async () => {
  const r = await sold(false);
  const sent = exits(r, (n) => (n === 1 ? new SubmitTimeout('no answer to POST /v2/orders') : null));
  r.ex.getOrderByClientId = async (id) => { throw new SubmitTimeout(id); };
  await r.engine.closeNow('T', 'stop reached');
  r.advance(10_000);
  await r.engine.closeNow('T', 'stop reached');
  assert.equal(sent.length, 2);
});

test('[critical] a buy-back that is working at Delta is not doubled; one that filled leaves nothing to close', async () => {
  const r = await sold(true);
  // The first buy-back reaches Delta and fills there, but its answer is lost.
  const sent = exits(r, () => null);
  const place = r.ex.placeOrder.bind(r.ex);
  let lose = true;
  r.ex.placeOrder = async (req) => { const ack = await place(req); if (req.role === 'exit' && lose) { lose = false; throw new SubmitTimeout(req.clientOrderId); } return ack; };
  await r.engine.closeNow('T', 'stop reached');
  r.advance(10_000);
  const after = await r.engine.closeNow('T', 'stop reached: again');
  assert.equal(sent.length, 1, 'one buy-back only: the first was found filled');
  assert.equal(after!.position, 0, 'flat, never long');
});

test('[critical] Delta: nothing to reduce -- the trade read again, and no other buy-back of it for a minute (not one a second); after the minute, tried again', async () => {
  const r = await sold(true);
  const sent = exits(r, () => new OrderRejected('no_position_for_reduce_only'));
  await r.engine.closeNow('T', 'btc move exit (slow)');
  assert.equal(sent.length, 1);
  for (let i = 0; i < 10; i++) { r.advance(2_000); await r.engine.closeNow('T', 'btc move exit (slow)'); }
  assert.equal(sent.length, 1, 'held: twenty seconds of asks, nothing sent');
  r.advance(CLOSE_HOLD_MS);
  await r.engine.closeNow('T', 'btc move exit (slow)');
  assert.equal(sent.length, 2, 'the hold over: asked again');
});

test('[critical] a contract past its expiry (17 Dec 2026: 2,760 refused closes each on two expired P-43400 records): nothing sent, the record written flat as settled by Delta', async () => {
  const r = await sold(true);
  const sent = exits(r, () => new OrderRejected('invalid_contract'));
  const plan = (await r.store.get('T'))!.plan;
  const expiry = contractExpiryOf(plan)!;
  assert.ok(expiry > 0);
  // Before expiry: the close is sent as ever.
  if (r.now() < expiry) {
    await r.engine.closeNow('T', 'exit time');
    assert.equal(sent.length, 1);
    r.advance(expiry - r.now());
  }
  const before = sent.length;
  r.advance(EXPIRED_AFTER_MS);
  const after = await r.engine.closeNow('T', "the strategy's exit time, 5:29 PM");
  assert.equal(sent.length, before, 'nothing sent on an expired contract');
  assert.equal(after!.position, 0);
  assert.equal(after!.phase, 'flat');
  assert.equal(after!.alarm, null, 'no "POSITION UNPROTECTED" left');
  const ev = (await r.store.get('T'))!.events.at(-1)!;
  assert.equal(ev.t, 'reconciled');
  assert.match((ev as { note?: string }).note ?? '', /expired .* settled by Delta; nothing sent/);
});

test('expiry read from the plan (seconds) or the symbol', () => {
  assert.equal(contractExpiryOf({ symbol: 'P-BTC-43400-161226', expect: { expiryTs: 1797422400 } }), 1797422400000);
  assert.equal(contractExpiryOf({ symbol: 'P-BTC-43400-161226' }), Date.parse('2026-12-16T12:00:00Z'));
  assert.equal(contractExpiryOf({ symbol: 'nonsense' }), null);
});

test('[critical] without the guard (DESK_CLOSE_GUARD=off), as before: an expired contract is still asked', async () => {
  const r = await sold(false);
  const sent = exits(r, () => new OrderRejected('invalid_contract'));
  const expiry = contractExpiryOf((await r.store.get('T'))!.plan)!;
  if (r.now() < expiry + EXPIRED_AFTER_MS) r.advance(expiry + EXPIRED_AFTER_MS - r.now());
  await r.engine.closeNow('T', 'exit time');
  assert.equal(sent.length, 1);
});
