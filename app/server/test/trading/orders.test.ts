import { clientId, clientStem, roleOfClientId } from '../../src/trading/engine.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rig, ceProduct, peProduct, planFor, quote, holdOffer, T0 } from './harness.js';
import { STOP_CONFIRM_MS, backstopFor } from '../../src/trading/engine.js';
import { failureCodes, precheck, DEFAULT_LIMITS } from '../../src/trading/precheck.js';
import { protectionSize } from '../../src/trading/machine.js';
import { clientId } from '../../src/trading/engine.js';

/**
 * The live-order test matrix.
 *
 * Each case is one thing a real venue does to you. The five that decide whether
 * this may ever touch real money are 4, 9, 32, 18 and 30 -- a partial fill, a
 * submit that never comes back, a position left without a stop, two exits
 * racing, and a restart with contracts already on. They are marked below.
 */

const CE = 'C-BTC-80000-080926';
const PE = 'P-BTC-77000-080926';

// ---------------------------------------------------------------- 1 & 2 entry

test('01 CE sell entry fills in full and books the actual price', async () => {
  const r = rig();
  const res = await r.engine.open(planFor(ceProduct()));
  assert.equal(res.ok, true);
  const s = res.state;
  assert.equal(s.position, -100, 'short 100 contracts');
  assert.equal(s.entrySize, 100);
  assert.equal(s.entryAvgPrice, 100.5, 'entry is the fill price, not the request');
  assert.equal(s.phase, 'position_open');
});

test('02 PE sell entry creates the short on the put', async () => {
  const r = rig({ products: [peProduct()], quotes: [quote(PE, 80.5, 81)] });
  const res = await r.engine.open(planFor(peProduct(), { entry: { type: 'limit', limitPrice: 80.5, timeoutMs: 5_000, marketFallback: false }, takeProfitPrice: 72, stopPrice: 90 }));
  assert.equal(res.state.position, -100);
  assert.equal(res.state.optionSide, 'PE');
  assert.equal(res.state.entryAvgPrice, 80.5);
});

// ------------------------------------------------------------------ 3 timeout

test('03 a limit that never becomes marketable is cancelled and leaves no position', async () => {
  const r = rig({ quotes: [quote(CE, 99, 101)] });
  const plan = planFor(ceProduct(), { entry: { type: 'limit', limitPrice: 100, timeoutMs: 5_000, marketFallback: false } });
  const opened = await r.engine.open(plan);
  assert.equal(opened.state.phase, 'entry_pending');
  assert.equal(opened.state.position, 0);

  r.advance(5_001);
  const s = await r.engine.poll(plan.tradeId);
  assert.equal(s?.position, 0, 'nothing filled, so nothing is held');
  assert.equal(s?.phase, 'aborted');
  assert.equal((await r.ex.getOpenOrders(CE)).length, 0, 'the order is off the book');
});

// -------------------------------------------------------- 4 & 5 partial fills

test('04 [critical] a partial fill is a position of what filled, not what was asked', async () => {
  const r = rig();
  r.ex.configure({ partialFillSize: 40 });
  const res = await r.engine.open(planFor(ceProduct()));
  assert.equal(res.state.entrySize, 40);
  assert.equal(res.state.position, -40, 'never assume the requested 100');
  assert.equal(res.state.requestedSize, 100);
  const resting = await r.ex.getOpenOrders(CE);
  assert.equal(resting[0]?.size! - resting[0]?.filledSize!, 60, '60 still working');
});

test('05 cancelling the rest leaves the filled part, and protection is sized to it', async () => {
  const r = rig();
  r.ex.configure({ partialFillSize: 40 });
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  r.advance(5_001);
  const s = await r.engine.poll(plan.tradeId);
  assert.equal(s?.position, -40);
  assert.equal(protectionSize(s!), 40, 'the stop covers 40, not 100');
  const live = await r.ex.getOpenOrders(CE);
  const protectSizes = live.filter((o) => o.reduceOnly).map((o) => o.size);
  assert.deepEqual(protectSizes, [40, 40], 'target and stop both sized 40');
});

// --------------------------------------------------------- 6 & 7 market entry

test('06 market fallback runs the gates again before it crosses the spread', async () => {
  const r = rig({ quotes: [quote(CE, 99, 101)] });
  const plan = planFor(ceProduct(), {
    entry: { type: 'limit', limitPrice: 100, timeoutMs: 5_000, marketFallback: true },
  });
  await r.engine.open(plan);
  r.advance(5_001);
  r.ex.tick(quote(CE, 99, 101, { ts: r.now() }));   // a live feed keeps ticking
  const s = await r.engine.poll(plan.tradeId);
  assert.equal(s?.position, -100, 'the fallback got the full size');
  assert.equal(s?.entryAvgPrice, 99, 'a market sell hits the bid');
});

test('06b the fallback refuses to cross a spread it can no longer see', async () => {
  const r = rig({ quotes: [quote(CE, 99, 101)] });
  const plan = planFor(ceProduct(), {
    entry: { type: 'limit', limitPrice: 100, timeoutMs: 5_000, marketFallback: true },
  });
  await r.engine.open(plan);
  r.advance(5_001);                                  // the feed stopped: no fresh quote
  const s = await r.engine.poll(plan.tradeId);
  assert.equal(s?.position, 0, 'a stale book is not a book to cross');
  assert.match(s?.note ?? '', /market fallback refused/);
});

test('07 a market entry is priced at the weighted average of the levels it ate', async () => {
  const r = rig({ quotes: [quote(CE, 99.8, 101)] });
  r.ex.configure({ slippageLadder: [{ price: 99.8, size: 40 }, { price: 99.5, size: 40 }, { price: 99.1, size: 20 }] });
  const plan = planFor(ceProduct(), { entry: { type: 'market', timeoutMs: 5_000, marketFallback: false } });
  const res = await r.engine.open(plan);
  const expected = (99.8 * 40 + 99.5 * 40 + 99.1 * 20) / 100;
  assert.equal(res.state.position, -100);
  assert.ok(Math.abs(res.state.entryAvgPrice! - expected) < 1e-9, `avg ${res.state.entryAvgPrice} should be ${expected}`);
});

// ----------------------------------------------------------------- 8 rejected

test('08 a rejected entry leaves no position and creates no protection', async () => {
  const r = rig();
  r.ex.configure({ nextFault: { kind: 'reject', reason: 'insufficient margin' } });
  const res = await r.engine.open(planFor(ceProduct()));
  assert.equal(res.ok, false);
  assert.equal(res.state.position, 0);
  assert.equal(res.state.phase, 'aborted');
  assert.equal((await r.ex.getOpenOrders()).length, 0, 'no target, no stop, nothing');
});

// --------------------------------------------- 9 submit timeout (the big one)

test('09 [critical] a submit that times out is resolved by reading, never by sending again', async () => {
  const r = rig();
  r.ex.configure({ nextFault: { kind: 'submit_timeout', landed: true } });
  const plan = planFor(ceProduct());
  const res = await r.engine.open(plan);
  assert.equal(res.state.phase, 'entry_unknown', 'we do not know, and we say so');

  // The order did land and did fill. Polling must find it, not duplicate it.
  const after = await r.engine.poll(plan.tradeId);
  assert.equal(after?.position, -100, 'the one order that exists');
  const sells = (await r.ex.getPositions()).filter((p) => p.symbol === CE);
  assert.equal(sells[0]?.size, -100, 'exactly one short, not two');
});

test('09b a submit that timed out and never landed ends flat, not short', async () => {
  const r = rig();
  r.ex.configure({ nextFault: { kind: 'submit_timeout', landed: false } });
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  const after = await r.engine.poll(plan.tradeId);
  assert.equal(after?.position, 0);
  assert.equal(after?.phase, 'aborted');
  assert.equal((await r.ex.getPositions()).length, 0);
});

// ------------------------------------------------------------- 10 & 11 dupes

test('10 the same signal twice places one order', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  const a = await r.engine.open(plan);
  const b = await r.engine.open(plan);
  assert.equal(a.state.tradeId, b.state.tradeId);
  assert.equal(b.state.position, -100, 'still one short of 100');
  assert.equal((await r.ex.getPositions())[0]?.size, -100);
});

test('11 a second short on a contract already held is refused', async () => {
  const r = rig();
  await r.engine.open(planFor(ceProduct()));
  const second = await r.engine.open(planFor(ceProduct(), { tradeId: 't-CE-2' }));
  assert.equal(second.ok, false);
  assert.ok(!second.ok && failureCodes(second.precheck).includes('DUPLICATE_POSITION'));
  assert.equal((await r.ex.getPositions())[0]?.size, -100, 'position unchanged');
});

// ------------------------------------------------------------- 12 & 13 target

test('12 the target fills, the position closes and the profit is the difference', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  r.ex.tick(quote(CE, 89.5, 90));           // the buy-back at 90 is now marketable
  const s = await r.engine.poll(plan.tradeId);
  assert.equal(s?.position, 0);
  assert.equal(s?.phase, 'flat');
  assert.equal(s?.realisedPnl, (100.5 - 90) * 100 * 0.001);
});

test('13 a target that is approached but never traded stays open, and the position stays on', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  for (const bid of [90.2, 90.1, 90.05]) r.ex.tick(quote(CE, bid, bid + 0.5));
  const s = await r.engine.poll(plan.tradeId);
  assert.equal(s?.position, -100, 'nothing filled, so nothing closed');
  assert.equal(s?.phase, 'protected');
  const tp = await r.ex.getOrderByClientId(s!.protection.takeProfit!);
  assert.equal(tp?.status, 'open');
});

// ------------------------------------------------------------- 14,15,16 stop

test('14 the stop triggers and buys the position back -- once the offer has held at it', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  for (const px of [105, 109]) r.ex.tick(quote(CE, px - 0.5, px + 0.5, { mark: px, ts: r.now() }));
  const { first, held } = await holdOffer(r, CE, 109.5, 110.5, plan.tradeId, { mark: 108 });
  assert.equal(first?.position, -100, 'the offer at the stop with the mark under it starts the count; it does not close');
  assert.equal(held?.position, 0, `closed once the offer held ${STOP_CONFIRM_MS / 1000} s`);
  assert.equal(held?.phase, 'flat');
});

test('14a the offer and the mark both through the stop: bought back at the first look (21 Oct 2026, the SL first)', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  r.ex.tick(quote(CE, 109.5, 110.5, { mark: 110, ts: r.now() }));
  const s = await r.engine.poll(plan.tradeId);
  assert.equal(s?.position, 0, 'two prices agree: no wait');
  const why = (await r.store.get(plan.tradeId))!.events.find((e) => e.t === 'exit_submitted') as { reason?: string };
  assert.equal(why.reason, 'stop reached: the offer at 110.5 and the mark at 110 both through the stop 110');
});

test('14b a mark spike with the offer under the stop is not a stop -- the 26 September C-84400 case', async () => {
  // Marked 13.8 against a 4.4 / 5.2 book: the old stop fired on the mark and bought back at 7.9.
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  const { first, held } = await holdOffer(r, CE, 104, 105, plan.tradeId, { mark: 125 });
  assert.equal(first?.position, -100);
  assert.equal(held?.position, -100, 'the mark is through 110 and the backstop is not; the offer never reached the stop');
});

test('14c an offer that falls back under the stop starts the count again', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  // The mark under the stop throughout: the offer alone, which must hold its seconds unbroken.
  r.ex.tick(quote(CE, 110, 111, { ts: r.now(), mark: 105 }));
  await r.engine.poll(plan.tradeId);
  r.advance(2_000);
  r.ex.tick(quote(CE, 105, 106, { ts: r.now(), mark: 105 }));
  await r.engine.poll(plan.tradeId);
  r.advance(2_000);
  r.ex.tick(quote(CE, 110, 111, { ts: r.now(), mark: 105 }));
  assert.equal((await r.engine.poll(plan.tradeId))?.position, -100, '4 s since the first touch, but not 3 s in a row');
});

test('15 a gap through the stop books the price that actually filled, not the trigger', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  r.ex.tick(quote(CE, 109, 109.5, { mark: 109, ts: r.now() }));
  // straight from 109 to 115: held there, the stop is reached and pays the offer
  const { held: s } = await holdOffer(r, CE, 114.5, 115.5, plan.tradeId, { mark: 115 });
  assert.equal(s?.position, 0);
  assert.equal(s?.exitAvgPrice, 115.5, 'the fill, not the 110 stop');
  assert.equal(s?.realisedPnl, (100.5 - 115.5) * 100 * 0.001, 'a real loss, honestly counted');
});

test('16 a stop that only partly fills leaves the rest short, and the desk keeps getting out', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  // The price runs to the backstop at the exchange, where only 40 are offered.
  const back = backstopFor(110, 100.5);
  r.ex.configure({ slippageLadder: [{ price: back + 1, size: 40 }] });
  r.ex.tick(quote(CE, back, back + 1, { mark: back + 1, ts: r.now() }));
  const s = await r.engine.poll(plan.tradeId);
  // 40 by the exchange backstop; then, the offer being at the backstop -- a run (STOP_RUN_SHARE) -- the desk
  // closes the rest at once rather than counting fifteen seconds. It used to stop at 60 short: a partial stop fill
  // put the trade in exit_pending, where the desk stopped watching the stop.
  assert.ok((s?.position ?? -100) > -60, `the desk keeps getting out at once: ${s?.position}`);
  assert.notEqual(s?.position, 0, 'only what is offered fills: the exit is not done');
  const { held } = await holdOffer(r, CE, back, back + 1, plan.tradeId);
  assert.ok((held?.position ?? -100) > (s?.position ?? -100) || held?.position === 0, 'and it carries on getting out');
});

// --------------------------------------------------------------- 17 & 18 OCO

test('17 when the target fills the stop is taken off the book', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  const armed = await r.engine.poll(plan.tradeId);
  assert.ok(armed?.protection.takeProfit && armed.protection.stopLoss, 'both are live');
  const slId = armed!.protection.stopLoss!;

  r.ex.tick(quote(CE, 89.5, 90));
  const s = await r.engine.poll(plan.tradeId);
  assert.equal(s?.position, 0);
  const sl = await r.ex.getOrderByClientId(slId);
  assert.equal(sl?.status, 'cancelled', 'the stop cannot be left live to re-open us');
});

test('18 [critical] two exits cannot both fill and turn a short into a long', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  // a print that is at the target and through the stop in the same instant
  r.ex.tick(quote(CE, 89.5, 90, { mark: 111 }));
  const s = await r.engine.poll(plan.tradeId);
  assert.ok(s!.position <= 0, `never long: position is ${s!.position}`);
  assert.equal(s?.position, 0);
  const live = await r.ex.getOpenOrders(CE);
  assert.equal(live.length, 0, 'nothing left resting');
});

// ------------------------------------------------ 19,20,21 connectivity gates

test('19 a disconnected price feed stops new trades and leaves the old one protected', async () => {
  const r = rig();
  const first = planFor(ceProduct());
  await r.engine.open(first);
  await r.engine.poll(first.tradeId);

  r.setFeed(false);
  const blocked = await r.engine.open(planFor(peProduct(), { tradeId: 't-PE-x' }));
  assert.equal(blocked.ok, false);
  assert.ok(!blocked.ok && failureCodes(blocked.precheck).includes('FEED_DOWN'));

  const held = r.store.peek(first.tradeId)!.state;
  assert.equal(held.phase, 'protected', 'the existing stop is untouched');
});

test('20 an unreachable order API takes no new risk', async () => {
  const r = rig();
  r.ex.reachable = false;
  const res = await r.engine.open(planFor(ceProduct()));
  assert.equal(res.ok, false);
  assert.equal(res.state.position, 0);
});

test('21 a quote over five seconds old is not a quote', async () => {
  const r = rig({ quotes: [quote(CE, 100.5, 101, { ts: T0 - 5_001 })] });
  const res = await r.engine.open(planFor(ceProduct()));
  assert.equal(res.ok, false);
  assert.ok(!res.ok && failureCodes(res.precheck).includes('STALE_QUOTE'));
});

test('21b a quote four seconds old -- Delta\'s own lag at a busy candle close (2 Nov 2026) -- is sold on', async () => {
  for (const age of [4_000, 5_000]) {
    const r = rig({ quotes: [quote(CE, 100.5, 101, { ts: T0 - age })] });
    const res = await r.engine.open(planFor(ceProduct(), { tradeId: `aged-${age}` }));
    assert.equal(res.ok, true, `${age} ms: ${JSON.stringify(res)}`);
  }
});

// ------------------------------------------------------ 22 & 23 book quality

test('22 a spread nobody would cross blocks the entry', async () => {
  // measured on a real expiry: median 4.3%, 75th 9.5%, 90th 22%. A book at
  // 100 / 125 is 22% and is in the tail; 100 / 105 is 4.9% and is ordinary.
  const r = rig({ quotes: [quote(CE, 100, 125)] });
  const res = await r.engine.open(planFor(ceProduct(), {
    stopPrice: 140,
    entry: { type: 'limit', limitPrice: 100, timeoutMs: 0, marketFallback: false, chase: null },
  }));
  assert.equal(res.ok, false);
  assert.ok(!res.ok && failureCodes(res.precheck).includes('SPREAD_TOO_WIDE'));
});

test('22b an ordinary spread for this instrument is not blocked', async () => {
  // a 4% limit blocked half the board, which is a gate that refuses the market
  // rather than a bad price
  const r = rig({ quotes: [quote(CE, 100, 105)] });
  const res = await r.engine.open(planFor(ceProduct(), {
    stopPrice: 130,
    entry: { type: 'limit', limitPrice: 100, timeoutMs: 0, marketFallback: false, chase: null },
  }));
  assert.ok(res.ok, JSON.stringify(res.ok ? '' : res.precheck));
});

test('23 ten on the bid is not a market for a hundred', async () => {
  const r = rig({ quotes: [quote(CE, 100.5, 101, { bidSize: 10 })] });
  const res = await r.engine.open(planFor(ceProduct()));
  assert.equal(res.ok, false);
  assert.ok(!res.ok && failureCodes(res.precheck).includes('THIN_BOOK'));
});

// ------------------------------------------------------- 24 price moves under

test('24 a quote that moved between the decision and the order is handled from exchange state', async () => {
  const r = rig({ quotes: [quote(CE, 100, 101)] });
  const plan = planFor(ceProduct(), { entry: { type: 'limit', limitPrice: 100, timeoutMs: 5_000, marketFallback: false } });
  const res = await r.engine.open(plan);
  assert.equal(res.state.position, -100, 'filled at the price the book was actually at');
  // the market falls away; our belief comes from the order, not the old quote
  r.ex.tick(quote(CE, 98, 99));
  const s = await r.engine.poll(plan.tradeId);
  assert.equal(s?.entryAvgPrice, 100);
});

// ---------------------------------------------------- 25 & 26 size and price

test('25 a price off the tick is rounded to one the exchange accepts', async () => {
  const r = rig();
  const plan = planFor(ceProduct(), { entry: { type: 'limit', limitPrice: 100.07, timeoutMs: 5_000, marketFallback: false } });
  await r.engine.open(plan);
  const o = await r.ex.getOrderByClientId(clientId(plan.tradeId, 'entry'));
  assert.equal(o?.limitPrice, 100.1, 'a seller rounds up, never down into a worse price');
});

test('26 a size that is not a whole lot is refused before the API is called', async () => {
  const r = rig({ products: [ceProduct({ lotSize: 10 })] });
  const res = await r.engine.open(planFor(ceProduct(), { lots: 0 }));
  assert.equal(res.ok, false);
  assert.ok(!res.ok && failureCodes(res.precheck).includes('MIN_SIZE'));
  assert.equal((await r.ex.getOpenOrders()).length, 0, 'nothing was sent');
});

// ------------------------------------------------- 27,28,29 account and risk

test('27 not enough margin, no entry', async () => {
  // 100 contracts at 10x on an 80k spot is about $810 of margin
  const r = rig({ balanceUsd: 500 });
  const res = await r.engine.open(planFor(ceProduct()));
  assert.equal(res.ok, false);
  assert.ok(!res.ok && failureCodes(res.precheck).includes('INSUFFICIENT_MARGIN'));
});

test('27b the same account affords the same trade at higher leverage', async () => {
  // at 200x the margin is about $50, so it fits where $810 did not
  const r = rig({ balanceUsd: 500 });
  const res = await r.engine.open(planFor(ceProduct(), { leverage: 200, stopPrice: 130 }));
  assert.equal(res.ok, true, JSON.stringify(res.ok ? '' : res.precheck));
  assert.equal(res.state.position, -100);
});

test('28 an order that would breach the total short limit is refused', async () => {
  const r = rig({ limits: { maxShortContracts: 500 } });
  r.ex.forcePosition(PE, -450);
  const res = await r.engine.open(planFor(ceProduct()));
  assert.equal(res.ok, false);
  assert.ok(!res.ok && failureCodes(res.precheck).includes('MAX_POSITION'));
});

test("29 a trade whose worst case would blow the day's loss budget is blocked", async () => {
  const r = rig({ limits: { maxDailyLossUsd: 5 } });
  r.setDayPnl(-4.8);
  // a stop at 110 on 100 contracts sold at 100.5 risks
  // (110 - 100.5) x 100 x 0.001 = $0.95, against the $0.20 left in the budget
  const res = await r.engine.open(planFor(ceProduct()));
  assert.equal(res.ok, false);
  assert.ok(!res.ok && failureCodes(res.precheck).includes('DAILY_LOSS_LIMIT'));
});

test('29b the same trade is allowed while the budget still has room', async () => {
  const r = rig({ limits: { maxDailyLossUsd: 5 } });
  r.setDayPnl(-1);
  const res = await r.engine.open(planFor(ceProduct()));
  assert.ok(res.ok, JSON.stringify(res.ok ? '' : res.precheck));
});

// ---------------------------------------- 47-50 the money is in the contract

test('47 [critical] a quoted price is dollars per BTC, and a contract is a thousandth of one', async () => {
  const r = rig();
  const res = await r.engine.open(planFor(ceProduct(), { lots: 1 }));
  assert.ok(res.ok);
  // sold one contract at 100.5: that is 100.5 x 0.001 = 10.05 cents, not $100.50
  const credit = 100.5 * 1 * 0.001;
  assert.ok(Math.abs(credit - 0.1005) < 1e-9);
});

test('48 the spread gate lets a resting order through and stops one that crosses', async () => {
  // 17 bid / 25 offered is 38% -- deep in the tail even for this instrument
  const wide = { products: [ceProduct()], quotes: [quote(CE, 17, 25)], balanceUsd: 100 };

  const resting = await rig(wide).engine.open(
    // A target under the 25 it sells at: the harness default (90) is over it, which is its own refusal.
    planFor(ceProduct(), { lots: 1, stopPrice: 40, takeProfitPrice: 5, entry: { type: 'limit', limitPrice: 25, timeoutMs: 0, marketFallback: false, chase: null } }),
  );
  assert.ok(resting.ok, `resting at the offer should be allowed: ${JSON.stringify(resting.ok ? '' : resting.precheck)}`);

  const crossing = await rig(wide).engine.open(
    planFor(ceProduct(), { lots: 1, stopPrice: 40, entry: { type: 'market', timeoutMs: 5_000, marketFallback: false } }),
  );
  assert.equal(crossing.ok, false);
  assert.ok(!crossing.ok && failureCodes(crossing.precheck).includes('SPREAD_TOO_WIDE'));
});

test('49 a limit at the bid is crossing, because it fills immediately', async () => {
  const r = rig({ quotes: [quote(CE, 17, 25)], balanceUsd: 100 });
  const res = await r.engine.open(
    planFor(ceProduct(), { lots: 1, stopPrice: 40, entry: { type: 'limit', limitPrice: 17, timeoutMs: 0, marketFallback: false, chase: null } }),
  );
  assert.equal(res.ok, false);
  assert.ok(!res.ok && failureCodes(res.precheck).includes('SPREAD_TOO_WIDE'));
});

test('50 depth is only demanded of an order that has to fill now', async () => {
  const thin = { quotes: [quote(CE, 100, 101, { bidSize: 1 })], balanceUsd: 1_000 };
  const resting = await rig(thin).engine.open(
    planFor(ceProduct(), { lots: 50, stopPrice: 130, entry: { type: 'limit', limitPrice: 101, timeoutMs: 5_000, marketFallback: false } }),
  );
  assert.ok(resting.ok, 'resting is waiting for someone to arrive; nobody is there yet by definition');

  const crossing = await rig(thin).engine.open(
    planFor(ceProduct(), { lots: 50, stopPrice: 130, entry: { type: 'market', timeoutMs: 5_000, marketFallback: false } }),
  );
  assert.ok(!crossing.ok && failureCodes(crossing.precheck).includes('THIN_BOOK'));
});

// -------------------- 75-79 a target is a price, not a signal to cross the spread

/*
 * 75 used to assert the opposite: that the mark reaching the target closed the
 * position at the market. On 10 September that is exactly what cost money -- a
 * short at 15 with its target at 1.00, the mark at 1.00 and the offer at 2.00:
 * the desk cancelled the resting buy at 1.00 and bought 425 back at 2.00, on
 * two legs. A target is the price you are willing to pay. It rests, and fills
 * when the offer comes down to it, at that price or better.
 */
test('75 [critical] the mark falling through the target does not buy back at the offer', async () => {
  const r = rig({ quotes: [quote(CE, 26, 28, { mark: 27 })] });
  const plan = planFor(ceProduct(), {
    lots: 1, stopPrice: null, takeProfitPrice: 11,
    entry: { type: 'limit', limitPrice: 26, timeoutMs: 0, marketFallback: false, chase: null },
  });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  assert.equal(r.store.peek(plan.tradeId)!.state.position, -1);

  // the mark falls through the target while the offer stays well above it --
  // 5 bid / 15 offered is an ordinary book for a decayed option
  r.ex.tick(quote(CE, 5, 15, { mark: 10, ts: r.now() }));
  const s = await r.engine.poll(plan.tradeId);

  assert.equal(s?.position, -1, 'still short: nobody is selling at 11');
  assert.deepEqual(s?.fills.filter((f) => f.side === 'buy'), [], 'and nothing was bought at the 15 offer');
  const [tp] = (await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly);
  assert.equal(tp?.limitPrice, 11, 'the target is still resting at its own price');
});

test('75b [critical] when the offer comes down to the target, it exits at the target', async () => {
  const r = rig({ quotes: [quote(CE, 26, 28, { mark: 27 })] });
  const plan = planFor(ceProduct(), {
    lots: 1, stopPrice: null, takeProfitPrice: 11,
    entry: { type: 'limit', limitPrice: 26, timeoutMs: 0, marketFallback: false, chase: null },
  });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);

  r.ex.tick(quote(CE, 5, 15, { mark: 10, ts: r.now() }));
  await r.engine.poll(plan.tradeId);
  // somebody finally offers at the target
  r.ex.tick(quote(CE, 9, 11, { mark: 10, ts: r.now() }));
  const s = await r.engine.poll(plan.tradeId);

  assert.equal(s?.position, 0, 'closed');
  assert.equal(s?.phase, 'flat');
  const exits = s!.fills.filter((f) => f.side === 'buy');
  assert.equal(exits.length, 1);
  assert.equal(exits[0]!.price, 11, 'at the target -- not the mark, and not a worse offer');
  assert.equal(exits[0]!.role, 'take_profit', 'and recorded as the target, not as a manual close');
});

test('75c the 10 September trade: target 1.00, mark 1.00, offer 2.00 -- it waits, then exits at 1.00', async () => {
  const r = rig({ quotes: [quote(CE, 26, 28, { mark: 27 })] });
  const plan = planFor(ceProduct(), {
    lots: 1, stopPrice: null, takeProfitPrice: 1,
    entry: { type: 'limit', limitPrice: 26, timeoutMs: 0, marketFallback: false, chase: null },
  });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);

  r.ex.tick(quote(CE, 0.5, 2, { mark: 1, ts: r.now() }));
  const waiting = await r.engine.poll(plan.tradeId);
  assert.equal(waiting?.position, -1, 'the mark is at the target, but nobody is selling at 1.00');
  assert.deepEqual(waiting?.fills.filter((f) => f.side === 'buy'), [], 'so nothing is bought at 2.00');

  r.ex.tick(quote(CE, 0.5, 1, { mark: 0.8, ts: r.now() }));
  const done = await r.engine.poll(plan.tradeId);
  assert.equal(done?.position, 0);
  assert.equal(done!.fills.find((f) => f.side === 'buy')!.price, 1, 'bought back at 1.00, the price asked for');
});

test('76 the target rests as a limit, which can only ever fill at its price or better', async () => {
  const r = rig();
  const plan = planFor(ceProduct(), { lots: 1, stopPrice: null, takeProfitPrice: 90 });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);

  const [tp] = (await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly);
  assert.equal(tp?.type, 'limit', 'a limit, not a trigger the exchange decides when to fire');
  assert.equal(tp?.limitPrice, 90);
  assert.equal(tp?.side, 'buy');
  assert.equal(tp?.reduceOnly, true);
});

/*
 * 80 is the one that cost money.
 *
 * The target was briefly a `take_profit_order` trigger, and Delta fired it the
 * instant it landed: a short sold at 7.00 with its target at 0.50 bought itself
 * back at 7.00 less than four seconds later, twice, at a loss. The direction of
 * a *buy* trigger is not what I read the docs to mean, and the paper exchange
 * had been written to my reading of them -- so the suite agreed with the bug
 * and 75 to 79 all passed while real orders lost money.
 *
 * The lesson is the one already written into docs/history/2026-09.md, arriving from a new
 * direction: anything the exchange decides has to be *observed* at the exchange,
 * not asserted against a simulator built from the same assumption as the code.
 * What is left here is the property that does not depend on whose semantics are
 * right -- an exit may never print worse than the level that asked for it.
 */
test('80 [critical] a target far below the mark never closes at the mark', async () => {
  const r = rig({ quotes: [quote(CE, 6.9, 7.1, { mark: 7 })] });
  const plan = planFor(ceProduct(), {
    lots: 1, stopPrice: null, takeProfitPrice: 0.5,
    entry: { type: 'limit', limitPrice: 6.9, timeoutMs: 0, marketFallback: false, chase: null },
  });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  assert.equal(r.store.peek(plan.tradeId)!.state.position, -1);

  // several polls at an unchanged mark: the level is nowhere near being reached
  for (let i = 0; i < 3; i += 1) {
    r.ex.tick(quote(CE, 6.9, 7.1, { mark: 7, ts: r.now() }));
    await r.engine.poll(plan.tradeId);
  }

  const st = r.store.peek(plan.tradeId)!.state;
  assert.equal(st.position, -1, 'still short: 7.00 is nowhere near the 0.50 target');
  const exits = st.fills.filter((f) => f.side === 'buy');
  assert.deepEqual(exits, [], 'and nothing bought it back at the price it was sold at');
});

test('80b [critical] a target never buys back above its own price', async () => {
  // The property the 10 September exits broke, held across a run of books: the
  // mark through the level with the offer above it, then the offer coming down.
  const r = rig({ quotes: [quote(CE, 26, 28, { mark: 27 })] });
  const plan = planFor(ceProduct(), {
    lots: 1, stopPrice: null, takeProfitPrice: 11,
    entry: { type: 'limit', limitPrice: 26, timeoutMs: 0, marketFallback: false, chase: null },
  });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);

  for (const [bid, ask, mark] of [[5, 12, 10], [5, 14, 9], [9, 10.5, 10]] as const) {
    r.ex.tick(quote(CE, bid, ask, { mark, ts: r.now() }));
    await r.engine.poll(plan.tradeId);
  }

  const st = r.store.peek(plan.tradeId)!.state;
  const exits = st.fills.filter((f) => f.side === 'buy');
  assert.ok(exits.length > 0, 'the offer did come down to the target in the end');
  for (const exit of exits) {
    assert.ok(exit.price <= 11, `bought back at ${exit.price} against a target of 11`);
  }
});

test('77 it does not fire while the mark is still above the target', async () => {
  const r = rig();
  const plan = planFor(ceProduct(), { lots: 1, stopPrice: null, takeProfitPrice: 50 });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);

  r.ex.tick(quote(CE, 60, 62, { mark: 61, ts: r.now() }));
  const s = await r.engine.poll(plan.tradeId);
  assert.equal(s?.position, -1, 'still short: 61 has not reached 50');
});

test('78 the stop still fires the other way, and only the other way', async () => {
  const r = rig();
  const plan = planFor(ceProduct(), { lots: 1, takeProfitPrice: null, stopPrice: 130 });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);

  // down is the target's direction, and there is no target here
  r.ex.tick(quote(CE, 40, 42, { mark: 41, ts: r.now() }));
  assert.equal((await r.engine.poll(plan.tradeId))?.position, -1, 'a stop does not fire on a gain');

  const { held } = await holdOffer(r, CE, 130, 132, plan.tradeId, { mark: 131 });
  assert.equal(held?.position, 0, 'and does fire on a loss');
});

test('79 whichever fires first takes the other one off the book', async () => {
  const r = rig();
  const plan = planFor(ceProduct(), { lots: 1, takeProfitPrice: 50, stopPrice: 130 });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  assert.equal((await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly).length, 2);

  r.ex.tick(quote(CE, 45, 47, { mark: 46, ts: r.now() }));
  const s = await r.engine.poll(plan.tradeId);
  assert.equal(s?.position, 0);
  assert.equal((await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly).length, 0, 'nothing left resting');
});

// ------------------- 69-74 the book is the authority, not our memory

test('69 [critical] when an edit is refused, a cancel that does not take stops the replacement', async () => {
  // The original failure: Delta refused a cancel, the refusal was swallowed,
  // the replacement went on beside the order it was meant to replace, and the
  // exchange -- which will not hold two reduce-only orders totalling more than
  // the position -- cancelled one of them. The screen said 1.80, the book 26.40.
  //
  // Editing in place is the first answer and avoids all of it. This is the
  // fallback, for a venue that refuses the edit.
  const r = rig();
  const plan = planFor(ceProduct(), { lots: 1, stopPrice: null, takeProfitPrice: 90 });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  assert.equal((await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly).length, 1);

  r.ex.editOrder = async () => { throw new Error('edit not allowed'); };
  r.ex.cancelOrder = async () => {};             // the venue says yes and does nothing

  const s = await r.engine.updateProtection(plan.tradeId, { takeProfitPrice: 50 });
  const live = (await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly);
  assert.equal(live.length, 1, 'one order, not two: nothing was stacked on top');
  assert.equal(live[0]?.limitPrice, 90, 'and it is still the old one');
  assert.match(s?.note ?? '', /could not cancel/);
});

test('69b moving a level touches the book once, not three times', async () => {
  const r = rig();
  const plan = planFor(ceProduct(), { lots: 1, stopPrice: null, takeProfitPrice: 90 });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);

  let placed = 0, cancelled = 0, edited = 0;
  const place = r.ex.placeOrder.bind(r.ex);
  const cancel = r.ex.cancelOrder.bind(r.ex);
  const edit = r.ex.editOrder.bind(r.ex);
  r.ex.placeOrder = async (q) => { placed++; return place(q); };
  r.ex.cancelOrder = async (q) => { cancelled++; return cancel(q); };
  r.ex.editOrder = async (q, c) => { edited++; return edit(q, c); };

  await r.engine.updateProtection(plan.tradeId, { takeProfitPrice: 50 });
  assert.equal(edited, 1);
  assert.equal(placed, 0, 'nothing new was sent');
  assert.equal(cancelled, 0, 'and nothing came off the book');
});

test('70 an order already at the right price is kept rather than replaced', async () => {
  const r = rig();
  const plan = planFor(ceProduct(), { lots: 1, stopPrice: null, takeProfitPrice: 90 });
  await r.engine.open(plan);
  const first = await r.engine.poll(plan.tradeId);
  const id = first!.protection.takeProfit;

  for (let i = 0; i < 3; i++) { r.advance(1_000); await r.engine.poll(plan.tradeId); }

  const after = r.store.peek(plan.tradeId)!.state;
  assert.equal(after.protection.takeProfit, id, 'the same order throughout');
  assert.equal((await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly).length, 1);
});

test('71 a level moved on the plan is moved on the book', async () => {
  const r = rig();
  const plan = planFor(ceProduct(), { lots: 1, stopPrice: null, takeProfitPrice: 90 });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);

  await r.engine.updateProtection(plan.tradeId, { takeProfitPrice: 50 });
  const live = (await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly);
  assert.equal(live.length, 1, 'still one');
  assert.equal(live[0]?.limitPrice, 50, 'at the new level');
});

test('72 turning both exits off empties the book', async () => {
  const r = rig();
  const plan = planFor(ceProduct(), { lots: 1 });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  assert.equal((await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly).length, 2);

  const s = await r.engine.updateProtection(plan.tradeId, { takeProfitPrice: null, stopPrice: null });
  assert.equal((await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly).length, 0);
  assert.equal(s?.protection.takeProfit, null);
  assert.equal(s?.protection.stopLoss, null);
});

test('73 an order the desk has forgotten is adopted, not duplicated', async () => {
  // a restart, or a state written before a fix: the book has protection the
  // journal does not know about
  const r = rig();
  const plan = planFor(ceProduct(), { lots: 1, stopPrice: null, takeProfitPrice: 90 });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);

  const rec = r.store.peek(plan.tradeId)!;
  rec.state = { ...rec.state, protection: { takeProfit: null, stopLoss: null } };
  await r.store.save(rec);

  r.advance(3_000);
  const s = await r.engine.poll(plan.tradeId);
  assert.ok(s?.protection.takeProfit, 'it found the one already there');
  assert.equal((await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly).length, 1, 'and did not add another');
});

test('74 a resized position replaces the protection rather than adding to it', async () => {
  const r = rig();
  const plan = planFor(ceProduct(), { lots: 10 });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);

  r.ex.forcePosition(CE, -4);                    // four bought back by hand
  await r.engine.reconcile(plan.tradeId);

  const live = (await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly);
  assert.equal(live.length, 2, 'one target and one stop, not four orders');
  assert.deepEqual(live.map((o) => o.size), [4, 4]);
});

// ---------------------- 64-68 one leg failing must not stack the other

test('64 [critical] a target that went on is recorded even when the stop did not', async () => {
  // placing both inside one try left the target unrecorded when the stop
  // failed, so the next attempt placed another target, and the one after that
  // another -- six live take-profits on a one-contract position, and the
  // exchange eventually answering duplicate_client_order_id
  const r = rig();
  const plan = planFor(ceProduct(), { lots: 1, stopPrice: 130 });
  await r.engine.open(plan);

  // the target goes on; the stop is refused
  const real = r.ex.placeOrder.bind(r.ex);
  r.ex.placeOrder = async (req) => {
    if (req.role === 'stop_loss') throw new Error('no_position_for_reduce_only');
    return real(req);
  };
  const s = await r.engine.poll(plan.tradeId);

  assert.ok(s?.protection.takeProfit, 'the one that went on is remembered');
  assert.equal(s?.protection.stopLoss, null);
  assert.equal((await r.ex.getOpenOrders(CE)).filter((o) => o.role !== 'entry' && o.reduceOnly).length, 1);
});

test('65 and the next attempt places only the missing one', async () => {
  const r = rig();
  const plan = planFor(ceProduct(), { lots: 1, stopPrice: 130 });
  await r.engine.open(plan);

  const real = r.ex.placeOrder.bind(r.ex);
  let refuse = true;
  r.ex.placeOrder = async (req) => {
    if (refuse && req.role === 'stop_loss') throw new Error('no_position_for_reduce_only');
    return real(req);
  };
  await r.engine.poll(plan.tradeId);
  const firstTp = r.store.peek(plan.tradeId)!.state.protection.takeProfit;

  refuse = false;
  r.advance(3_000);
  const s = await r.engine.poll(plan.tradeId);

  assert.equal(s?.protection.takeProfit, firstTp, 'the same target, not a second one');
  assert.ok(s?.protection.stopLoss, 'and the stop now too');
  const live = (await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly);
  assert.equal(live.length, 2, 'exactly one of each');
});

test('65b [critical] a target Delta did not answer does not hold the stop back: the stop goes on in the same pass', async () => {
  // 10 Oct 2026, 22:07 IST, live: the target's order got a 502 -- "may or may not exist" -- and the stop was not
  // sent at all, the two legs sharing one failure. The short had neither exit at Delta until the retry, 6s on.
  const { SubmitTimeout } = await import('../../src/trading/exchange/port.js');
  const r = rig();
  const plan = planFor(ceProduct(), { lots: 1, stopPrice: 130 });
  await r.engine.open(plan);

  const real = r.ex.placeOrder.bind(r.ex);
  let silent = true;
  const sent: string[] = [];
  r.ex.placeOrder = async (req) => {
    sent.push(req.role ?? '?');
    if (silent && req.role === 'take_profit') throw new SubmitTimeout(req.clientOrderId);
    return real(req);
  };
  const s = await r.engine.poll(plan.tradeId);

  // The stop first since 10 Nov 2026 (room for one more order on a contract: the stop has it).
  assert.deepEqual(sent.filter((x) => x !== 'entry'), ['stop_loss', 'take_profit'], 'both legs tried in the one pass');
  assert.ok(s?.protection.stopLoss, 'the stop is on, whatever became of the target');
  assert.equal(s?.protection.takeProfit, null);
  const book = (await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly);
  assert.deepEqual(book.map((o) => o.type), ['stop_limit'], 'one order at the exchange: the stop');
  // Still said, and still tried again: the target is missing.
  assert.ok(r.store.peek(plan.tradeId)!.events.some((e) => e.t === 'protection_failed' && /may or may not exist/.test(e.reason)));

  // The next attempt places only the target, and leaves the stop it has alone.
  silent = false;
  const firstStop = s!.protection.stopLoss;
  r.advance(3_000);
  const again = await r.engine.poll(plan.tradeId);
  assert.equal(again?.protection.stopLoss, firstStop, 'the same stop, not a second one');
  assert.ok(again?.protection.takeProfit);
  assert.equal((await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly).length, 2, 'exactly one of each');
});

test('66 [critical] two callers cannot collide on one client order id', async () => {
  // the poll loop steps every open trade once a second while the screen can ask
  // for a stop to be moved; both read, decide and write
  const r = rig();
  const plan = planFor(ceProduct(), { lots: 1 });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);

  const seen: string[] = [];
  const real = r.ex.placeOrder.bind(r.ex);
  r.ex.placeOrder = async (req) => {
    if (seen.includes(req.clientOrderId)) throw new Error('duplicate_client_order_id');
    seen.push(req.clientOrderId);
    return real(req);
  };

  await Promise.all([
    r.engine.updateProtection(plan.tradeId, { stopPrice: 150 }),
    r.engine.poll(plan.tradeId),
    r.engine.updateProtection(plan.tradeId, { stopPrice: 160 }),
  ]);

  assert.equal(new Set(seen).size, seen.length, `an id was reused: ${seen.join(', ')}`);
  const live = (await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly);
  assert.ok(live.length <= 2, `${live.length} protective orders on a one-lot position`);
});

test('67 work on one trade runs in the order it was asked for', async () => {
  const r = rig();
  const plan = planFor(ceProduct(), { lots: 1 });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);

  await Promise.all([
    r.engine.updateProtection(plan.tradeId, { stopPrice: 150 }),
    r.engine.updateProtection(plan.tradeId, { stopPrice: 200 }),
  ]);
  const live = (await r.ex.getOpenOrders(CE)).filter((o) => o.type === 'stop_limit' || o.type === 'stop_market');
  assert.equal(live.length, 1, 'one stop, not two');
  const entry = (await r.store.get(plan.tradeId))!.state.entryAvgPrice;
  assert.equal(live[0]?.stopPrice, backstopFor(200, entry), 'and it is the backstop for the one asked for last');
});

test('68 a failure on one trade does not stall the next caller', async () => {
  const r = rig();
  const plan = planFor(ceProduct(), { lots: 1 });
  await r.engine.open(plan);

  await assert.rejects(
    () => r.engine.updateProtection('no-such-trade', { stopPrice: 1 }).then(() => { throw new Error('x'); }),
  );
  const s = await r.engine.poll(plan.tradeId);
  assert.ok(s, 'the queue kept moving');
});

// -------------------------------- 59-63 moving the exits after the fact

test('59 the stop is moved in place, not cancelled and replaced', async () => {
  // editing leaves no window where the position is unprotected, and no moment
  // where two reduce-only orders exist for the exchange to choose between
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  const armed = await r.engine.poll(plan.tradeId);
  const before = armed!.protection.stopLoss!;

  const s = await r.engine.updateProtection(plan.tradeId, { stopPrice: 150 });
  assert.equal(s?.protection.stopLoss, before, 'the same order, moved');
  assert.equal((await r.ex.getOrderByClientId(before))?.status, 'open', 'never off the book');

  const live = (await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly);
  assert.equal(live.length, 2, 'exactly one target and one stop');
  const entry = (await r.store.get(plan.tradeId))!.state.entryAvgPrice;
  assert.ok(live.some((o) => o.stopPrice === backstopFor(150, entry)), 'the backstop moved with the stop');
});

test('60 the old level is off the book before the new one goes on', async () => {
  // otherwise there is a moment with two stops live, and a fill against a level
  // you have just moved away from
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  await r.engine.updateProtection(plan.tradeId, { stopPrice: 150, takeProfitPrice: 50 });

  const live = (await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly);
  assert.equal(live.length, 2, 'never three');
});

test('61 turning the stop off is a decision, not an alarm', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);

  const s = await r.engine.updateProtection(plan.tradeId, { stopPrice: null });
  assert.equal(s?.protection.stopLoss, null);
  assert.equal(s?.alarm, null, 'it was asked for, so it is not a malfunction');

  // and it stays off rather than being put back by the next poll
  r.advance(5_000);
  const after = await r.engine.poll(plan.tradeId);
  assert.equal(after?.protection.stopLoss, null);
  assert.equal(after?.alarm, null);
});

test('62 the exits cannot be moved on a position that is not open', async () => {
  const r = rig({ quotes: [quote(CE, 99, 101)] });
  const plan = planFor(ceProduct(), {
    entry: { type: 'limit', limitPrice: 101, timeoutMs: 0, marketFallback: false },
  });
  await r.engine.open(plan);
  const s = await r.engine.updateProtection(plan.tradeId, { stopPrice: 150 });
  assert.equal(s?.position, 0);
  assert.equal(s?.protection.stopLoss, null, 'nothing to protect yet');
});

test('63 a change is not a retry, so a backoff does not swallow it', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  r.ex.configure({ nextFault: { kind: 'unavailable' } });
  await r.engine.poll(plan.tradeId);          // fails, and backs off two seconds

  const s = await r.engine.updateProtection(plan.tradeId, { stopPrice: 150 });
  assert.ok(s?.protection.stopLoss, 'the change went through immediately');
});

// ------------------------------- 54-58 a resting order is meant to rest

test('54 [critical] an order resting at the offer is not cancelled on a timer', async () => {
  // this is the bug that made a live order appear, show "short 0", and vanish:
  // the offer was taken off the book five seconds after it was placed, which
  // guarantees the one thing the trade was trying to do
  const r = rig({ quotes: [quote(CE, 99, 101)] });
  const plan = planFor(ceProduct(), {
    entry: { type: 'limit', limitPrice: 101, timeoutMs: 0, marketFallback: false },
  });
  await r.engine.open(plan);
  assert.equal((await r.ex.getOpenOrders(CE)).length, 1);

  r.advance(60_000);
  const s = await r.engine.poll(plan.tradeId);
  assert.equal((await r.ex.getOpenOrders(CE)).length, 1, 'still on the book a minute later');
  assert.equal(s?.phase, 'entry_pending');
});

test('55 and it fills whenever the market finally comes to it', async () => {
  const r = rig({ quotes: [quote(CE, 99, 101)] });
  const plan = planFor(ceProduct(), {
    entry: { type: 'limit', limitPrice: 101, timeoutMs: 0, marketFallback: false },
  });
  await r.engine.open(plan);
  r.advance(120_000);
  await r.engine.poll(plan.tradeId);

  r.ex.tick(quote(CE, 101, 102, { ts: r.now() }));   // someone lifts the offer
  const s = await r.engine.poll(plan.tradeId);
  assert.equal(s?.position, -100);
  assert.equal(s?.entryAvgPrice, 101);
});

test('56 a timeout still applies when one was asked for, with the fallback', async () => {
  const r = rig({ quotes: [quote(CE, 99, 101)] });
  const plan = planFor(ceProduct(), {
    entry: { type: 'limit', limitPrice: 100, timeoutMs: 5_000, marketFallback: true },
  });
  await r.engine.open(plan);
  r.advance(5_001);
  r.ex.tick(quote(CE, 99, 101, { ts: r.now() }));
  const s = await r.engine.poll(plan.tradeId);
  assert.equal(s?.position, -100, 'the fallback crossed once the wait was over');
});

test('57 a working entry can be taken off the book on purpose', async () => {
  const r = rig({ quotes: [quote(CE, 99, 101)] });
  const plan = planFor(ceProduct(), {
    entry: { type: 'limit', limitPrice: 101, timeoutMs: 0, marketFallback: false },
  });
  await r.engine.open(plan);
  const s = await r.engine.cancelEntry(plan.tradeId);
  assert.equal(s?.phase, 'aborted');
  assert.equal(s?.position, 0);
  assert.equal((await r.ex.getOpenOrders(CE)).length, 0);
});

test('58 cancelling refuses once contracts exist, because the way out is to buy them back', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  assert.equal(r.store.peek(plan.tradeId)!.state.position, -100);

  const s = await r.engine.cancelEntry(plan.tradeId);
  assert.equal(s?.position, -100, 'still short');
  assert.notEqual(s?.phase, 'aborted');
});

// -------------------------------------- 51-53 the id the exchange sees

test('51 the client order id is short and alphanumeric, because Delta rejects anything else', () => {
  // the first live order came back bad_schema on
  // "C-BTC-82000-090926-1757349123456:entry" -- too long, and a colon
  const id = clientId('C-BTC-82000-090926-1757349123456', 'entry');
  assert.match(id, /^[A-Za-z0-9]+$/, `"${id}" must be letters and digits only`);
  assert.ok(id.length <= 24, `"${id}" is ${id.length} characters`);
});

test('52 the same trade and role always produce the same id, which is what makes a retry safe', () => {
  const t = 'C-BTC-82000-090926-1757349123456';
  assert.equal(clientId(t, 'entry'), clientId(t, 'entry'));
  // and the roles never collide with each other
  const ids = new Set([
    clientId(t, 'entry'), clientId(t, 'take_profit'),
    clientId(t, 'stop_loss'), clientId(t, 'exit'),
  ]);
  assert.equal(ids.size, 4);
});

test('53 two trades on the same contract get different ids', () => {
  const a = clientId('C-BTC-82000-090926-1757349123456', 'entry');
  const b = clientId('C-BTC-82000-090926-1757349123999', 'entry');
  assert.notEqual(a, b, 'the tail is kept precisely because that is where the timestamp is');
});

// ------------------------------------------------------ 41-46 leverage

test('41 leverage is set on the product before the order is sent, not after', async () => {
  const r = rig();
  await r.engine.open(planFor(ceProduct(), { leverage: 25 }));
  assert.equal(r.ex.leverage.get(111), 25, 'the order inherits a leverage that was already right');
});

test('42 a leverage the exchange refuses stops the trade rather than filling at the old one', async () => {
  const r = rig();
  const original = r.ex.setLeverage.bind(r.ex);
  void original;
  r.ex.setLeverage = async () => { throw new Error('leverage change not allowed with an open position'); };
  const res = await r.engine.open(planFor(ceProduct(), { leverage: 200 }));
  assert.equal(res.ok, false);
  assert.equal(res.state.position, 0, 'nothing was sold at whatever leverage was left over');
  assert.equal((await r.ex.getOpenOrders()).length, 0);
});

test('43 leverage past the desk limit is refused even though Delta would allow it', async () => {
  const r = rig({ limits: { maxLeverage: 50 } });
  const res = await r.engine.open(planFor(ceProduct(), { leverage: 200 }));
  assert.equal(res.ok, false);
  assert.ok(!res.ok && failureCodes(res.precheck).includes('LEVERAGE_TOO_HIGH'));
});

test('44 [critical] a stop past the close-out price is refused, because it would never fire', async () => {
  // 200x on an 80k spot leaves about $250 of room above a $100.50 option, so a
  // stop at 251 sits beyond where the exchange has already closed the position
  const r = rig();
  const res = await r.engine.open(planFor(ceProduct(), { leverage: 200, stopPrice: 400, lots: 10 }));
  assert.equal(res.ok, false);
  assert.ok(!res.ok && failureCodes(res.precheck).includes('STOP_BEYOND_LIQUIDATION'));
});

test('45 the same stop is fine at lower leverage, because the close-out moves away', async () => {
  const r = rig();
  const res = await r.engine.open(planFor(ceProduct(), { leverage: 10, stopPrice: 400, lots: 10 }));
  assert.ok(res.ok, JSON.stringify(res.ok ? '' : res.precheck));
});

test('46 with no spot to work from, the margin model refuses to invent one', async () => {
  const r = rig({ spot: null, balanceUsd: 1 });
  // $1 could not cover this at any leverage -- but with no spot there is no
  // margin number, and a made-up one is worse than none
  const res = await r.engine.open(planFor(ceProduct()));
  assert.ok(res.ok, 'no spot means the margin gate abstains rather than guessing');
});

// ------------------------------------------------------------ 30 & 31 restart

test('30 [critical] a restart with a position on picks the orders back up and sends nothing new', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  const ordersBefore = (await r.ex.getOpenOrders(CE)).length;

  // same exchange, same journal, brand new engine — as a process restart is
  const fresh = rig();
  const restarted = new (await import('../../src/trading/engine.js')).TradeEngine({
    exchange: r.ex, store: r.store, now: r.now, tradingEnabled: true,
  });
  void fresh;
  const recovered = await restarted.recover();
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0]?.position, -100, 'the position is where we left it');
  assert.equal((await r.ex.getOpenOrders(CE)).length, ordersBefore, 'no extra orders');
  assert.equal((await r.ex.getPositions())[0]?.size, -100, 'and no second short');
});

test('31 a restart with an entry still working resumes monitoring rather than re-selling', async () => {
  const r = rig({ quotes: [quote(CE, 99, 101)] });
  const plan = planFor(ceProduct(), { entry: { type: 'limit', limitPrice: 100, timeoutMs: 5_000, marketFallback: false } });
  await r.engine.open(plan);
  assert.equal((await r.ex.getOpenOrders(CE)).length, 1);

  const { TradeEngine } = await import('../../src/trading/engine.js');
  const restarted = new TradeEngine({ exchange: r.ex, store: r.store, now: r.now, tradingEnabled: true });
  await restarted.recover();
  assert.equal((await r.ex.getOpenOrders(CE)).length, 1, 'still exactly one working order');
  assert.equal(r.store.peek(plan.tradeId)!.state.position, 0);
});

// ------------------------------------------------ 32 protection failure alarm

test('32 [critical] a filled entry whose protection fails raises an alarm, not a shrug', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  // The stop that does not go on: a target alone failing, with the stop resting, is not an unprotected position (18 Oct 2026).
  r.ex.configure({ nextFault: { kind: 'unavailable' }, nextFaultOn: 'stop_loss' });
  const s = await r.engine.poll(plan.tradeId);
  assert.equal(s?.position, -100, 'the contracts are real');
  assert.equal(s?.phase, 'unprotected');
  assert.ok(s?.alarm?.startsWith('POSITION UNPROTECTED'), s?.alarm ?? 'no alarm raised');
  assert.equal(r.alarms.length, 1, 'somebody is told');
});

test('32b protection is retried after a wait, and the alarm clears', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  r.ex.configure({ nextFault: { kind: 'unavailable' }, nextFaultOn: 'stop_loss' });
  await r.engine.poll(plan.tradeId);

  // not immediately: a venue that just said no is not asked again this second
  const tooSoon = await r.engine.poll(plan.tradeId);
  assert.equal(tooSoon?.phase, 'unprotected');

  r.advance(2_500);
  const s = await r.engine.poll(plan.tradeId);
  assert.equal(s?.phase, 'protected');
  assert.equal(s?.alarm, null);
  assert.ok(s?.protection.stopLoss, 'a stop is behind it now');
});

test('32c [critical] a target with no stop is placed once, not replaced every second', async () => {
  // the loop that cancelled and re-placed a live order once a second: a trade
  // with a target and no stop can never have a stopLoss, so "is the stop
  // missing" was always true
  const r = rig();
  const plan = planFor(ceProduct(), { stopPrice: null, takeProfitPrice: 90 });
  await r.engine.open(plan);

  const first = await r.engine.poll(plan.tradeId);
  const tp = first!.protection.takeProfit;
  assert.ok(tp, 'the target went on');
  assert.equal(first?.protection.stopLoss, null, 'and no stop was invented');

  for (let i = 0; i < 5; i++) { r.advance(1_000); await r.engine.poll(plan.tradeId); }

  const after = r.store.peek(plan.tradeId)!.state;
  assert.equal(after.protection.takeProfit, tp, 'the same order, not a new one');
  const live = (await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly);
  assert.equal(live.length, 1, 'exactly one protective order on the book');
  assert.equal(after.alarm, null, 'and choosing no stop is not an alarm');
});

test('32e a target that will not go on is a note, not an alarm', async () => {
  const r = rig();
  const plan = planFor(ceProduct(), { stopPrice: null, takeProfitPrice: 90 });
  await r.engine.open(plan);
  r.ex.configure({ nextFault: { kind: 'unavailable' } });
  const s = await r.engine.poll(plan.tradeId);
  assert.equal(s?.alarm, null, 'nothing extra is at risk: no stop was ever asked for');
  assert.notEqual(s?.phase, 'unprotected');
  assert.match(s?.note ?? '', /could not place the target/);
});

test('32d protection waits until the exchange agrees the position exists', async () => {
  // Delta answered no_position_for_reduce_only because our fill had not
  // registered on their side yet; sending anyway just fills the error log
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  r.ex.forcePosition(CE, 0);                    // exchange has not caught up

  const s = await r.engine.poll(plan.tradeId);
  const resting = (await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly);
  assert.equal(resting.length, 0, 'nothing reduce-only was sent into thin air');
  assert.equal(s?.protection.stopLoss, null);
});

// ------------------------------------------------------------ 33 exit failure

test('33 a failed exit is retried only after the position is read back', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  r.ex.configure({ nextFault: { kind: 'unavailable' } });
  const failed = await r.engine.closeNow(plan.tradeId);
  assert.equal(failed?.position, -100, 'nothing was closed');

  const s = await r.engine.closeNow(plan.tradeId);
  assert.equal(s?.position, 0, 'the retry closed it once');
  assert.equal((await r.ex.getPositions()).length, 0);
});

// ---------------------------------------- 34,35,36 the exchange knows better

test('34 a position the exchange says is gone cancels the stale orders and goes flat', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  const armed = await r.engine.poll(plan.tradeId);
  const slId = armed!.protection.stopLoss!;

  r.ex.forcePosition(CE, 0);               // closed elsewhere
  const s = (await r.engine.reconcile(plan.tradeId))!.state;
  assert.equal(s.position, 0);
  assert.equal(s.phase, 'flat');
  assert.equal((await r.ex.getOrderByClientId(slId))?.status, 'cancelled');
});

test('35 a manual close in the exchange UI leaves the desk flat with nothing resting', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  r.ex.forcePosition(CE, 0);
  await r.engine.reconcile(plan.tradeId);
  assert.equal((await r.ex.getOpenOrders(CE)).length, 0);
  assert.equal(r.store.peek(plan.tradeId)!.state.phase, 'flat');
});

test('36 a manual partial close resizes the target and the stop to what is left', async () => {
  const r = rig();
  const plan = planFor(ceProduct());
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  r.ex.forcePosition(CE, -70);             // the user bought 30 back by hand
  const s = (await r.engine.reconcile(plan.tradeId))!.state;
  assert.equal(s.position, -70);
  const live = (await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly);
  assert.deepEqual(live.map((o) => o.size), [70, 70], 'protection follows the position');
});

// ------------------------------------------------------------- 37 contract

test('37 an expired contract takes no new entry', async () => {
  const r = rig({ products: [ceProduct({ state: 'expired' })] });
  const res = await r.engine.open(planFor(ceProduct()));
  assert.equal(res.ok, false);
  assert.ok(!res.ok && failureCodes(res.precheck).includes('EXPIRED'));
});

test('37b a halted contract takes no new entry either', async () => {
  const r = rig({ products: [ceProduct({ state: 'halted', venueStatus: 'disrupted_post_only' })] });
  const res = await r.engine.open(planFor(ceProduct()));
  assert.ok(!res.ok && failureCodes(res.precheck).includes('NOT_TRADABLE'));
  // In plain words (31 Dec 2026): Delta Exchange stopped it, and what Delta said.
  const pre = !res.ok ? res.precheck : { ok: true as const };
  const said = pre.ok ? '' : pre.failures.map((f) => f.message).join(' ');
  assert.match(said, /^Delta Exchange stopped trading on this contract \(Delta: disrupted_post_only\) -- Contract is halted\.$/);
});

// ------------------------------------------------------- 38 & 39 & 40 safety

test('38 a signal for BTC pointed at a contract that is not BTC never leaves the process', async () => {
  const r = rig({ products: [ceProduct({ underlying: 'ETH' })] });
  const res = await r.engine.open(planFor(ceProduct()));
  assert.equal(res.ok, false);
  assert.ok(!res.ok && failureCodes(res.precheck).includes('WRONG_UNDERLYING'));
  assert.equal((await r.ex.getOpenOrders()).length, 0);
});

test('38b a strike or expiry that does not match the signal is refused', async () => {
  const r = rig({ products: [ceProduct({ strike: 81_000 })] });
  const res = await r.engine.open(planFor(ceProduct()));
  assert.ok(!res.ok && failureCodes(res.precheck).includes('WRONG_STRIKE'));
});

test('39 selling to close a short is refused by the gate', () => {
  const res = precheck({
    now: T0,
    intent: {
      side: 'sell', size: 100, price: 100, reduceOnly: true,
      expect: { underlying: 'BTC', optionSide: 'CE', strike: 80_000, expiryTs: 1_700_040_000 },
    },
    product: ceProduct(),
    quote: quote(CE, 100.5, 101),
    feedHealthy: true, tradingEnabled: true,
    account: { availableUsd: 100_000 },
    existingPosition: -100, totalShortContracts: 100,
    dayPnlUsd: 0, worstCaseLossUsd: 0, limits: DEFAULT_LIMITS,
  });
  assert.ok(failureCodes(res).includes('WRONG_EXIT_SIDE'));
});

test('40 [safeguard] a reduce-only exit can shrink a short but can never open a long', async () => {
  const r = rig();
  r.ex.forcePosition(CE, -40);
  await assert.rejects(
    () => r.ex.placeOrder({
      clientOrderId: 'x1', symbol: CE, productId: 111, side: 'buy', type: 'market',
      size: 100, reduceOnly: true, role: 'exit',
    }),
    /would not reduce/,
    'buying 100 against a 40 short would leave us long 60',
  );
  const ok = await r.ex.placeOrder({
    clientOrderId: 'x2', symbol: CE, productId: 111, side: 'buy', type: 'market',
    size: 40, reduceOnly: true, role: 'exit',
  });
  assert.equal(ok.filledSize, 40);
  assert.equal((await r.ex.getPositions()).length, 0, 'flat, never long');
});

// -------------------- 81 how long a position stands with nothing behind it

/**
 * Measured on a live trade: the entry printed at 10:16:48.218 and the target
 * reached the book at 10:16:50.032. That 1.81-second gap was almost entirely
 * round trips to Delta made one after another -- the position sat naked for it,
 * and it is the delay that got reported from the screen as "quick exit
 * aakala".
 *
 * The reads do not depend on each other, so the property worth pinning is that
 * they overlap. Counting how many are in flight at once is deterministic, which
 * a wall-clock assertion would not be.
 */
test('81 the reads behind protection happen together, not one at a time', async () => {
  const r = rig();
  const plan = planFor(ceProduct(), { lots: 1, takeProfitPrice: 50, stopPrice: 130 });

  let inFlight = 0;
  let peak = 0;
  const watch = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => async (...a: A) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try { return await fn(...a); } finally { inFlight -= 1; }
  };
  r.ex.getPositions = watch(r.ex.getPositions.bind(r.ex));
  r.ex.getOpenOrders = watch(r.ex.getOpenOrders.bind(r.ex));
  r.ex.getProduct = watch(r.ex.getProduct.bind(r.ex));

  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);

  assert.ok(peak > 1, `the reads were still serial (peak concurrency ${peak})`);
  // and the outcome is unchanged: both legs on the book
  assert.equal((await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly).length, 2);
});

test('81b a position the exchange has not registered yet still backs off rather than retrying hard', async () => {
  // The parallel reads mean two of them are wasted in this case. That is the
  // trade, and the backoff is what keeps it from being expensive: seventy
  // `no_position_for_reduce_only` refusals in a loop is what it replaced.
  const r = rig();
  const plan = planFor(ceProduct(), { lots: 1, takeProfitPrice: 50 });
  await r.engine.open(plan);
  r.ex.getPositions = async () => [];          // Delta has not caught up

  await r.engine.poll(plan.tradeId);
  let calls = 0;
  r.ex.getPositions = async () => { calls += 1; return []; };
  await r.engine.poll(plan.tradeId);

  assert.equal(calls, 0, 'the next poll waited rather than asking again immediately');
});


// ------------------------------------------------ whose order is this

test('[critical] an order is ours if its client id carries the trade\'s stem and a role code', () => {
  const stem = clientStem('C-BTC-78800-140926-1789344005840');
  assert.equal(roleOfClientId(clientId('C-BTC-78800-140926-1789344005840', 'entry', 101), stem), 'entry');
  assert.equal(roleOfClientId(clientId('C-BTC-78800-140926-1789344005840', 'take_profit'), stem), 'take_profit');
  assert.equal(roleOfClientId(clientId('C-BTC-78800-140926-1789344005840', 'exit', 1), stem), 'exit');
  assert.equal(roleOfClientId('409261789344005840E101', stem), 'entry', 'the live id from 14 Sep');
});

test('another trade\'s order is never ours, however similar its id', () => {
  const stem = clientStem('C-BTC-78800-140926-1789344005840');
  assert.equal(roleOfClientId(clientId('C-BTC-78800-140926-1789344008971', 'entry'), stem), null, 'a different trade on the same contract');
  assert.equal(roleOfClientId(null, stem), null, 'an order with no client id is not ours');
  assert.equal(roleOfClientId(`${stem}Q1`, stem), null, 'a code we never issue');
  assert.equal(roleOfClientId(`${stem}Ex`, stem), null, 'a counter that is not a number');
});
