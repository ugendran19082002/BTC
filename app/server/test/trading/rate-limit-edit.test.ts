import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rig, ceProduct, planFor, quote } from './harness.js';
import { RATE_RETRY_MARGIN_MS, quotaSafeFromEnv } from '../../src/trading/engine.js';

/**
 * Exits moved into Delta's rate limit (2 Dec 2026, 12:30-12:35 IST). The 12:30 step moved every open trade's target and
 * its stop (250% -> 500%) at once, ~390 trades a login; account 1's quota reached 117%. Each refused edit fell back to
 * cancel-and-replace, the cancels were refused too ("could not cancel the stop loss already on the book"), and positions
 * whose stops never moved were called "POSITION UNPROTECTED"; the retries backed off to 22-34 s for a limit that cleared
 * in 5. With `quotaSafe` (DESK_QUOTA_SAFE=on): the order rests where it is, the position stays protected, and the change
 * goes on just after Delta's named wait.
 */

const CE = ceProduct().symbol;

async function opened(quotaSafe: boolean) {
  const r = rig({ quotaSafe });
  const plan = planFor(ceProduct(), { lots: 2 });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  assert.equal(r.store.peek(plan.tradeId)!.state.phase, 'protected');
  return { r, plan };
}

const stopsOn = async (r: ReturnType<typeof rig>) =>
  (await r.ex.getOpenOrders(CE)).filter((o) => o.type === 'stop_market' || o.type === 'stop_limit');

test('DESK_QUOTA_SAFE reads on / 1 / true / yes as on, anything else as off', () => {
  for (const v of ['on', 'ON', '1', 'true', 'yes', ' on ']) assert.equal(quotaSafeFromEnv(v), true, v);
  for (const v of [undefined, '', 'off', '0', 'false', 'no', 'desk']) assert.equal(quotaSafeFromEnv(v), false, String(v));
});

test('[critical] quotaSafe: a stop\'s edit refused by the rate limit leaves the stop resting where it was -- no cancel into the same refusal, not called unprotected', async () => {
  const { r, plan } = await opened(true);
  const before = await stopsOn(r);
  assert.equal(before.length, 1);
  const was = before[0]!.stopPrice!;
  const sid = r.store.peek(plan.tradeId)!.state.protection.stopLoss;
  r.ex.configure({ rateLimitEdits: 10, rateLimitCancels: 10 });
  const s = await r.engine.updateProtection(plan.tradeId, { stopPrice: was + 20 });
  assert.equal(s?.phase, 'protected', 'its stop never came off');
  assert.equal(s?.alarm, null);
  assert.equal(s?.protection.stopLoss, sid, 'the same stop is the record');
  assert.match(s?.note ?? '', /rate limit reached.*the stop is still on/);
  const after = await stopsOn(r);
  assert.equal(after.length, 1, 'one stop, not cancelled, nothing beside it');
  assert.equal(after[0]!.stopPrice, was, 'resting at its old level');
  assert.equal(r.alarms.filter((a) => /UNPROTECTED/.test(a.message)).length, 0, 'no unprotected alarm for a covered position');
});

test('[critical] quotaSafe: the change goes on just after Delta\'s named wait (5 s), not after a back-off', async () => {
  const { r, plan } = await opened(true);
  const was = (await stopsOn(r))[0]!.stopPrice!;
  r.ex.configure({ rateLimitEdits: 2 });
  await r.engine.updateProtection(plan.tradeId, { stopPrice: was + 20 });
  r.ex.configure({ rateLimitEdits: 0 });
  // Inside the wait: nothing is sent into the refusal.
  r.advance(4_000);
  r.ex.tick(quote(CE, 100.5, 101, { ts: r.now() }));
  await r.engine.poll(plan.tradeId);
  assert.equal((await stopsOn(r))[0]!.stopPrice, was, 'not yet: inside the wait');
  // Just after it: moved.
  r.advance(1_000 + RATE_RETRY_MARGIN_MS);
  r.ex.tick(quote(CE, 100.5, 101, { ts: r.now() }));
  const s = await r.engine.poll(plan.tradeId);
  const now = await stopsOn(r);
  assert.equal(now.length, 1);
  assert.ok(now[0]!.stopPrice! > was, `moved: ${was} -> ${now[0]!.stopPrice}`);
  assert.equal(s?.phase, 'protected');
});

test('[critical] quotaSafe off (the default): as before -- a refused edit goes the long way, and a refused cancel is still called unprotected', async () => {
  const { r, plan } = await opened(false);
  const was = (await stopsOn(r))[0]!.stopPrice!;
  r.ex.configure({ rateLimitEdits: 10, rateLimitCancels: 10 });
  const s = await r.engine.updateProtection(plan.tradeId, { stopPrice: was + 20 });
  assert.equal(s?.phase, 'unprotected', 'unchanged behaviour with the switch off');
  assert.match(s?.alarm ?? '', /POSITION UNPROTECTED/);
});
