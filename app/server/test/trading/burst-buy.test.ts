import { after, test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * The burst buy (owner, 15 Dec 2026): 125 stops / move exits on one side in 3 minutes, flow calm, buy that side at 0.6
 * delta, out at +100%, −50%, 120 minutes held or the session's end. Split into exit rows, each with its own target, stop,
 * time and trail; paper (written down, nothing sent) or live (each row its own order on the desk).
 */

const B = await import('../../src/strategy/burst-buy.js');
const W = await import('../../src/trading/burst-buy.js');
const { closePool, query, rows } = await import('../../src/db/pool.js');
after(async () => { W.stopBurstWatch(); await closePool(); });

const IST = (day: string, hm: string) => Date.parse(`${day}T${hm}:00+05:30`);
const rule = { ...B.BURST_BUY_DEFAULT, on: true };

test('[critical] the setting: off until set, paper or live, every number checked per row; a bad one reads as off; one kept before the rows reads as its one row', () => {
  assert.equal(B.BURST_BUY_DEFAULT.on, false);
  assert.equal(B.BURST_BUY_DEFAULT.mode, 'paper');
  assert.deepEqual(B.burstBuyProblems(rule), []);
  assert.deepEqual(B.burstBuyProblems({ ...rule, mode: 'live' }), []);
  assert.match(B.burstBuyProblems({ ...rule, mode: 'real' }).join(' '), /Paper or live/);
  assert.equal(B.burstBuyProblems({ ...rule, hits: 5 }).length, 1);
  const leg = B.BURST_BUY_DEFAULT.legs[0]!;
  assert.match(B.burstBuyProblems({ ...rule, legs: [leg, { ...leg, stopPct: 100 }] }).join(' '), /^Row 2: the stop is 5% to 95%/);
  assert.deepEqual(B.burstBuyProblems({ ...rule, flowMax: null, legs: [{ lots: 4, targetPct: null, stopPct: null, holdMin: null, trail: null }] }), [], 'no target, stop or time: held to the end');
  assert.match(B.burstBuyProblems({ ...rule, legs: [] }).join(' '), /1 to 6 exit rows/);
  assert.match(B.burstBuyProblems({ ...rule, legs: [{ ...leg, lots: 300 }, { ...leg, lots: 300 }] }).join(' '), /at most 500 \(now 600\)/);
  assert.match(B.burstBuyProblems({ ...rule, legs: [{ ...leg, stopPct: null, trail: { move: 10, by: 5, unit: 'pt' } }] }).join(' '), /a trail moves the stop: give the stop too/);
  assert.match(B.burstBuyProblems({ ...rule, legs: [{ ...leg, trail: { move: 10, by: 5, unit: 'x' } }] }).join(' '), /points, %, % from peak or stop to entry/);
  assert.equal(B.parseBurstBuy(JSON.stringify({ ...rule, delta: 2 })).on, false);
  assert.deepEqual(B.parseBurstBuy(JSON.stringify(rule)), rule);
  // As kept on 15 Dec before the rows (High's): one row, nothing lost.
  const old = { on: true, mode: 'paper', hits: 125, windowMin: 3, rearmMin: 30, flowMax: 2, delta: 0.6, lots: 100, targetPct: 100, stopPct: 50, holdMin: null, lastEntry: '17:20' };
  assert.deepEqual(B.parseBurstBuy(JSON.stringify(old)).legs, [{ lots: 100, targetPct: 100, stopPct: 50, holdMin: null, trail: null }]);
  assert.equal(B.parseBurstBuy(JSON.stringify(old)).on, true);
});

test('[critical] the trigger: 125 on one side within 3 minutes, once per 30 minutes per side, the buy at the next minute, none from 17:20', () => {
  const c = new B.BurstCounter();
  const t0 = IST('2026-12-15', '10:00');
  let r = { trigger: false, hits: 0, buyAt: 0 };
  for (let i = 0; i < 124; i++) r = c.note(t0 + i * 1_000, 'CE', rule);
  assert.equal(r.trigger, false);
  assert.equal(c.note(t0 + 30_000, 'PE', rule).trigger, false, 'the other side is its own count');
  r = c.note(t0 + 124_500, 'CE', rule);
  assert.equal(r.trigger, true);
  assert.equal(r.hits, 125);
  assert.equal(r.buyAt, IST('2026-12-15', '10:03'));
  assert.equal(c.note(t0 + 125_000, 'CE', rule).trigger, false, 'quiet for 30 minutes after a trigger');
  // Spread over more than 3 minutes: no trigger.
  const d = new B.BurstCounter();
  let any = false;
  for (let i = 0; i < 200; i++) any = d.note(t0 + i * 2_000, 'PE', rule).trigger || any;
  assert.equal(any, false);
  // From 17:20 (the buy's minute): written off, no buy.
  const e = new B.BurstCounter();
  const late = IST('2026-12-15', '17:19');
  for (let i = 0; i < 125; i++) r = e.note(late + i * 400, 'CE', rule);
  assert.equal(r.trigger, false);
  // The evening (17:30 on) starts the next session: early in it, not past 17:20.
  const f = new B.BurstCounter();
  const eve = IST('2026-12-15', '18:05');
  for (let i = 0; i < 125; i++) r = f.note(eve + i * 400, 'CE', rule);
  assert.equal(r.trigger, true, 'an evening burst buys');
  assert.equal(B.beforeLastEntry(IST('2026-12-15', '17:19'), '17:20'), true);
  assert.equal(B.beforeLastEntry(IST('2026-12-15', '17:20'), '17:20'), false);
  assert.equal(B.beforeLastEntry(IST('2026-12-15', '17:29'), '17:20'), false);
  assert.equal(B.beforeLastEntry(IST('2026-12-15', '17:30'), '17:20'), true);
  assert.equal(B.beforeLastEntry(IST('2026-12-16', '02:00'), '17:20'), true);
});

test('flow rising: the last 5 minutes\' taker-buy share less the 10 before, toward the move', () => {
  const at = IST('2026-12-15', '10:03');
  const m = (min: number, buy: number, sell: number) => ({ at: at - min * 60_000, buy, sell });
  const xs = [...[15, 14, 13, 12, 11, 10, 9, 8, 7, 6].map((k) => m(k, 50, 50)), ...[5, 4, 3, 2, 1].map((k) => m(k, 60, 40))];
  assert.equal(Math.round(B.flowRising(xs, at, 'CE')), 10);
  assert.equal(Math.round(B.flowRising(xs, at, 'PE')), -10);
});

test('the strike: the session\'s own contract, the side\'s delta nearest 0.6, with an offer', () => {
  const book = [
    { symbol: 'C-BTC-45000-151226', bid: 900, ask: 905, delta: 0.58, spot: 45300 },
    { symbol: 'C-BTC-44800-151226', bid: 1000, ask: 1010, delta: 0.63, spot: 45300 },
    { symbol: 'C-BTC-45000-161226', bid: 1200, ask: 1210, delta: 0.6, spot: 45300 },
    { symbol: 'P-BTC-45600-151226', bid: 800, ask: 810, delta: -0.6, spot: 45300 },
  ];
  assert.equal(B.sessionContract(IST('2026-12-15', '10:00')), '151226');
  assert.equal(B.sessionContract(IST('2026-12-15', '17:31')), '161226', 'after 17:30 the next day\'s contract');
  assert.equal(B.pickBurstStrike(book, 'CE', '151226', 0.6)?.symbol, 'C-BTC-45000-151226');
  assert.equal(B.pickBurstStrike(book, 'PE', '151226', 0.6)?.symbol, 'P-BTC-45600-151226');
});

test('[critical] out at the first of: time held, target, stop, the session\'s end; a blank one not checked', () => {
  const t = IST('2026-12-15', '10:03'), end = B.sessionEndOf('151226');
  const leg = B.BURST_BUY_DEFAULT.legs[0]!;
  assert.equal(end, IST('2026-12-15', '17:29'));
  assert.equal(B.burstExitAt(leg, 100, t, end, t + 60_000, 199), null);
  assert.equal(B.burstExitAt(leg, 100, t, end, t + 60_000, 200), 'target');
  assert.equal(B.burstExitAt(leg, 100, t, end, t + 60_000, 50), 'stop');
  assert.equal(B.burstExitAt(leg, 100, t, end, t + 120 * 60_000, 250), 'time', 'the time limit is read first, as studied');
  const bare = { lots: 4, targetPct: null, stopPct: null, holdMin: null, trail: null };
  assert.equal(B.burstExitAt(bare, 100, t, end, t + 300 * 60_000, 900), null, 'no target, no stop, no time: held');
  assert.equal(B.burstExitAt(bare, 100, t, end, t + 300 * 60_000, 1), null);
  assert.equal(B.burstExitAt(bare, 100, t, end, end, 120), 'end');
});

test('[critical] the trail: for every whole move over the price bought (its best bid), the stop up a step; points or %', () => {
  const pt = { lots: 4, targetPct: null, stopPct: 50, holdMin: null, trail: { move: 20, by: 10, unit: 'pt' as const } };
  assert.equal(B.burstStopAt(pt, 100, 100), 50);
  assert.equal(B.burstStopAt(pt, 100, 119), 50, 'not a whole move yet');
  assert.equal(B.burstStopAt(pt, 100, 120), 60);
  assert.equal(B.burstStopAt(pt, 100, 165), 80, 'three moves: three steps');
  const pct = { ...pt, trail: { move: 50, by: 40, unit: 'pct' as const } };
  assert.equal(B.burstStopAt(pct, 200, 300), 180, '+50% once: the stop up 40% of 200');
  assert.equal(B.burstStopAt({ ...pt, stopPct: null }, 100, 500), null);
  const t = IST('2026-12-15', '10:03'), end = B.sessionEndOf('151226');
  assert.equal(B.burstExitAt(pt, 100, t, end, t + 60_000, 81, 165), null);
  assert.equal(B.burstExitAt(pt, 100, t, end, t + 60_000, 80, 165), 'trail', 'the stop moved up by the trail, then reached');
  assert.equal(B.burstExitAt(pt, 100, t, end, t + 60_000, 50, 110), 'stop', 'never moved: the stop itself');
});

test('[critical] % from peak (16 Dec 2026): the row\'s own stop until the best bid is up `move`%, then `by`% under the best, only up', () => {
  const peak = { lots: 4, targetPct: null, stopPct: 50, holdMin: null, trail: { move: 100, by: 40, unit: 'peak' as const } };
  // The owner's 15 Dec example: the put bought at 535.
  assert.equal(B.burstStopAt(peak, 535, 535), 267.5, 'at the buy: the 50% stop');
  assert.equal(B.burstStopAt(peak, 535, 800), 267.5, 'up 50%: not doubled yet, still the 50% stop');
  assert.ok(Math.abs(B.burstStopAt(peak, 535, 1_070)! - 642) < 1e-9, 'doubled: 60% of the best bid');
  assert.ok(Math.abs(B.burstStopAt(peak, 535, 1_342)! - 805.2) < 1e-9, 'a new high: the stop up');
  const t = IST('2026-12-15', '09:39'), end = B.sessionEndOf('151226');
  assert.equal(B.burstExitAt(peak, 535, t, end, t + 60_000, 1_000, 1_342), null, 'falling, above the stop: held');
  assert.equal(B.burstExitAt(peak, 535, t, end, t + 60_000, 793, 1_342), 'trail', 'at or under 805: sold as a trail');
  assert.equal(B.burstExitAt(peak, 535, t, end, t + 60_000, 260, 600), 'stop', 'never doubled: the 50% stop itself');
  // Never under the row's own stop, however deep the trail.
  assert.equal(B.burstStopAt({ ...peak, trail: { move: 10, by: 95, unit: 'peak' as const } }, 100, 120), 50);
  assert.deepEqual(B.burstBuyProblems({ ...rule, legs: [peak] }), []);
  assert.match(B.burstBuyProblems({ ...rule, legs: [{ ...peak, trail: { move: 100, by: 100, unit: 'peak' } }] }).join(' '), /1% to 95% under the best bid/);
  assert.deepEqual(B.keptBurstBuy({ ...rule, legs: [peak] }).legs[0].trail, { move: 100, by: 40, unit: 'peak' }, 'kept as chosen');
});

test('[critical] stop to entry (22 Dec 2026: "price 60% reach entry level move SL"): the row\'s own stop until the best bid is up `move`%, then the price bought + `by`%, held there', () => {
  const be = { lots: 20, targetPct: null, stopPct: 40, holdMin: null, trail: { move: 60, by: 0, unit: 'entry' as const } };
  // 22 Dec's buy: 709.5.
  assert.ok(Math.abs(B.burstStopAt(be, 709.5, 709.5)! - 425.7) < 1e-9, 'at the buy: the 40% stop');
  assert.ok(Math.abs(B.burstStopAt(be, 709.5, 913)! - 425.7) < 1e-9, 'up 28.7%: not +60% yet, still the 40% stop');
  assert.equal(B.burstStopAt(be, 709.5, 709.5 * 1.6), 709.5, 'up 60%: the stop at the price bought');
  assert.equal(B.burstStopAt(be, 709.5, 709.5 * 4), 709.5, 'far higher: it stays at the price bought (no trail)');
  assert.ok(Math.abs(B.burstStopAt({ ...be, trail: { move: 60, by: 30, unit: 'entry' as const } }, 100, 170)! - 130) < 1e-9, 'a lock: the price bought + 30%');
  const t = IST('2026-12-22', '10:57'), end = B.sessionEndOf('221226');
  assert.equal(B.burstExitAt(be, 100, t, end, t + 60_000, 120, 170), null, 'came back but above the price bought: held');
  assert.equal(B.burstExitAt(be, 100, t, end, t + 60_000, 99, 170), 'trail', 'back to the price bought: sold as a moved stop');
  assert.equal(B.burstExitAt(be, 100, t, end, t + 60_000, 59, 150), 'stop', 'never +60%: the 40% stop itself');
  assert.deepEqual(B.burstBuyProblems({ ...rule, legs: [be] }), []);
  assert.match(B.burstBuyProblems({ ...rule, legs: [{ ...be, trail: { move: 60, by: 60, unit: 'entry' } }] }).join(' '), /less than the start/);
  assert.match(B.burstBuyProblems({ ...rule, legs: [{ ...be, trail: { move: 0, by: 0, unit: 'entry' } }] }).join(' '), /stop to entry starts 1%/);
  assert.match(B.burstBuyProblems({ ...rule, legs: [{ ...be, stopPct: null }] }).join(' '), /give the stop too/);
  assert.deepEqual(B.keptBurstBuy({ ...rule, legs: [be], lateTrail: { at: '15:00', pct: 30 } }).legs[0].trail, { move: 60, by: 0, unit: 'entry' }, 'kept as chosen');
});

test('[critical] stop to entry with more steps (24 Dec 2026: "+60% -> stop +30% + +80% -> stop at entry"): the highest lock of the steps reached; a stop never comes down', () => {
  const two = { lots: 20, targetPct: null, stopPct: 60, holdMin: null, trail: { move: 60, by: 30, unit: 'entry' as const, more: [{ move: 80, by: 0 }] } };
  const near = (a: number | null, b: number) => a !== null && Math.abs(a - b) < 1e-9;
  // Today's buy: 501.3.
  assert.ok(near(B.burstStopAt(two, 501.3, 519), 501.3 * 0.4), 'below +60%: the 60% stop');
  assert.ok(near(B.burstStopAt(two, 501.3, 501.3 * 1.6), 501.3 * 1.3), 'at +60%: +30% locked');
  assert.ok(near(B.burstStopAt(two, 501.3, 501.3 * 1.8), 501.3 * 1.3), 'at +80%: the entry step is lower -- the stop stays at +30%');
  // A ladder that does lock more: +60 -> +30, then +80 -> +50, +100 -> +70.
  const ladder = { ...two, trail: { move: 60, by: 30, unit: 'entry' as const, more: [{ move: 80, by: 50 }, { move: 100, by: 70 }] } };
  assert.ok(near(B.burstStopAt(ladder, 100, 179), 130));
  assert.ok(near(B.burstStopAt(ladder, 100, 180), 150));
  assert.ok(near(B.burstStopAt(ladder, 100, 250), 170));
  assert.deepEqual(B.burstBuyProblems({ ...rule, legs: [two] }), []);
  assert.deepEqual(B.burstBuyProblems({ ...rule, legs: [ladder] }), []);
  assert.deepEqual(B.keptBurstBuy({ ...rule, legs: [two] }).legs[0].trail, { move: 60, by: 30, unit: 'entry', more: [{ move: 80, by: 0 }] }, 'kept with its steps');
  for (const more of [[{ move: 50, by: 0 }], [{ move: 80, by: 80 }], [{ move: 80, by: 0 }, { move: 70, by: 0 }], Array.from({ length: 5 }, (_, i) => ({ move: 70 + i * 10, by: 0 }))]) {
    assert.ok(B.burstBuyProblems({ ...rule, legs: [{ ...two, trail: { ...two.trail, more } }] }).length > 0, JSON.stringify(more));
  }
  // Another kind of trail keeps no steps.
  assert.deepEqual(B.keptBurstBuy({ ...rule, legs: [{ ...two, trail: { move: 100, by: 20, unit: 'peak' as const, more: [{ move: 150, by: 10 }] } }] }).legs[0].trail, { move: 100, by: 20, unit: 'peak' });
});

test('[critical] the late trail (16 Dec 2026: "EXPIRY varikum hold pana danger"): from its time, a row still held is sold `pct`% under its best bid since then; it works beside the target, the step trail and % from peak; off by default', () => {
  const day = '2026-12-15', end = B.sessionEndOf('151226'), t = IST(day, '10:03');
  const lt = { at: '16:30', pct: 30 };
  assert.equal(B.lateFromOf('16:30', end, t), IST(day, '16:30'), 'on the session\'s last day');
  assert.equal(B.lateFromOf('16:30', end, IST(day, '16:45')), IST(day, '16:45'), 'bought after it: from the buy');
  assert.equal(B.lateAt(lt, end, t, IST(day, '16:29'), 500, null), null, 'not before its time');
  assert.deepEqual(B.lateAt(lt, end, t, IST(day, '16:31'), 500, 600), { peak: 600, pct: 30 });
  assert.equal(B.lateAt(null, end, t, IST(day, '16:31'), 500, 600), null, 'off: nothing');
  const held = { lots: 7, targetPct: null, stopPct: 50, holdMin: null, trail: null };
  // Held: best 600 since 16:30, sold at 30% under it (420); 421 held.
  assert.equal(B.burstExitAt(held, 400, t, end, IST(day, '16:50'), 421, 900, { peak: 600, pct: 30 }), null);
  assert.equal(B.burstExitAt(held, 400, t, end, IST(day, '16:50'), 420, 900, { peak: 600, pct: 30 }), 'late');
  // The target first, as ever: a row at its target is sold at the target, the late trail does not take it.
  const tgt = { ...held, targetPct: 50 };
  assert.equal(B.burstExitAt(tgt, 400, t, end, IST(day, '16:50'), 600, 600, { peak: 900, pct: 30 }), 'target');
  // The row's own stop (and its trails) before the late trail: the step trail, % from peak.
  const step = { ...held, trail: { move: 20, by: 10, unit: 'pct' as const } };
  // Step trail: 7 whole +20% moves to 1,000 put the stop at 200 + 7 × 40 = 480; the late line is 700.
  assert.equal(B.burstExitAt(step, 400, t, end, IST(day, '16:50'), 470, 1_000, { peak: 1_000, pct: 30 }), 'trail', 'under both: the row\'s own trailed stop is read first');
  assert.equal(B.burstExitAt(step, 400, t, end, IST(day, '16:50'), 520, 1_000, { peak: 1_000, pct: 30 }), 'late', 'over the step stop, under the late line: the late trail');
  const peak = { ...held, trail: { move: 100, by: 40, unit: 'peak' as const } };
  assert.equal(B.burstExitAt(peak, 400, t, end, IST(day, '16:50'), 470, 1_000, { peak: 1_000, pct: 30 }), 'trail', '% from peak at 600 reached first');
  assert.equal(B.burstExitAt(peak, 400, t, end, IST(day, '16:50'), 650, 1_000, { peak: 900, pct: 30 }), null, 'over both lines: held');
  assert.equal(B.burstExitAt(peak, 400, t, end, IST(day, '16:50'), 620, 1_000, { peak: 900, pct: 30 }), 'late', 'the late line (630) over the peak trail\'s (600): the late trail');
  // Kept and checked; off unless set.
  assert.deepEqual(B.keptBurstBuy({ ...rule, lateTrail: lt }).lateTrail, lt);
  assert.equal('lateTrail' in B.keptBurstBuy(rule), false, 'off by default: nothing kept');
  assert.equal('lateTrail' in B.keptBurstBuy({ ...rule, lateTrail: null }), false);
  assert.match(B.burstBuyProblems({ ...rule, lateTrail: { at: '17:30', pct: 30 } }).join(' '), /before 17:29/);
  assert.match(B.burstBuyProblems({ ...rule, lateTrail: { at: '16:30', pct: 99 } }).join(' '), /5% to 95%/);
  assert.deepEqual(B.burstBuyProblems({ ...rule, lateTrail: lt }), []);
});

test('[critical] first burst a side only (16 Dec 2026, the 12:37 second burst): kept only when on, checked', () => {
  assert.equal(B.keptBurstBuy({ ...rule, firstOnly: true }).firstOnly, true);
  assert.equal('firstOnly' in B.keptBurstBuy({ ...rule, firstOnly: false }), false, 'off: nothing kept');
  assert.equal('firstOnly' in B.keptBurstBuy(rule), false, 'off by default');
  assert.deepEqual(B.burstBuyProblems({ ...rule, firstOnly: 'yes' }), ['First burst a side only is on or off.']);
});

test('[critical] the watcher: a burst writes a paper buy per account with the rule on (flow not calm: skipped, with why), followed to its exit; nothing when off', async () => {
  const t0 = IST('2026-12-15', '10:00');
  let now = t0;
  const accounts = [{ id: 1, rule }, { id: 2, rule: { ...rule, flowMax: 0.5 } }, { id: 3, rule: { ...rule, on: false } }];
  const quotes: { at: number; bid: number; spot: number }[] = [];
  await W.burstSchema();
  await query('DELETE FROM burst_buys');
  const w = W.startBurstWatch({
    now: () => now, accounts: () => accounts, inCharge: () => true,
    // Rising 1.0 toward an up move: calm under 2, not under 0.5.
    flow: async (from, to) => { const out = []; for (let a = from; a < to; a += 60_000) out.push({ at: a, buy: a >= to - 5 * 60_000 ? 51 : 50, sell: a >= to - 5 * 60_000 ? 49 : 50 }); return out; },
    book: async () => [{ symbol: 'C-BTC-45000-151226', bid: 95, ask: 100, delta: 0.6, spot: 45300 }],
    quotes: async (_s, after, upTo) => quotes.filter((q) => q.at > after && q.at <= upTo),
  });
  for (let i = 0; i < 125; i++) w.noteClose(t0 + i * 1_000, 'CE', i % 2 ? 'stop_loss' : null, i % 2 ? null : 'BTC move exit: BTC 0.8% up in 10 min');
  // Closes that are not stops or move exits are not hits.
  for (let i = 0; i < 50; i++) w.noteClose(t0 + i * 1_000, 'PE', 'take_profit', null);
  assert.equal(w.counter.count('CE', t0 + 125_000, 3), 125);
  assert.equal(w.counter.count('PE', t0 + 125_000, 3), 0);
  w.stop();   // the timer is not waited for: the buy is made by hand at its minute
  await w.buy('CE', t0 + 124_000, 125, IST('2026-12-15', '10:03'));
  const made = await rows<{ broker_account_id: string; status: string; skip_why: string | null; entry: number | null; lots: number | null }>('SELECT broker_account_id, status, skip_why, entry, lots FROM burst_buys ORDER BY broker_account_id');
  assert.deepEqual(made.map((x) => [Number(x.broker_account_id), x.status]), [[1, 'open'], [2, 'skipped']]);
  assert.match(made[1]!.skip_why ?? '', /flow rising 1\.00, not under 0\.5/);
  assert.deepEqual([made[0]!.entry, made[0]!.lots], [100, 100]);
  // The bid walks up to +100%: sold there, after both fills' charges.
  const e = IST('2026-12-15', '10:03');
  quotes.push({ at: e + 10_000, bid: 150, spot: 45400 }, { at: e + 20_000, bid: 201, spot: 45600 }, { at: e + 30_000, bid: 260, spot: 45700 });
  now = e + 40_000;
  assert.equal(await w.look(), 1);
  const [x] = await rows<{ status: string; exit: number; exit_why: string; gross_inr: number; net_inr: number }>("SELECT status, exit, exit_why, gross_inr, net_inr FROM burst_buys WHERE status <> 'skipped'");
  assert.deepEqual([x!.status, x!.exit, x!.exit_why], ['closed', 201, 'target']);
  assert.equal(Math.round(x!.gross_inr), Math.round((201 - 100) * 100 * 0.001 * 85));
  assert.ok(x!.net_inr < x!.gross_inr, 'charges taken off');
  const list = await W.burstRows(1, t0 - 1, now + 1);
  assert.equal(list.length, 1);
  assert.equal(list[0]!.exitWhy, 'target');
  assert.deepEqual(await W.burstRows(2, t0 - 1, now + 1).then((xs) => xs.map((r) => r.status)), ['skipped'], 'each account its own');
  // Totals: a buy (its rows together) is open or closed; a skipped trigger is not a buy.
  const open = { ...list[0]!, id: 99, leg: 2, status: 'open' as const, netInr: null, openNetInr: -120 };
  const t = W.burstTotals([...list, ...(await W.burstRows(2, t0 - 1, now + 1)), open]);
  assert.deepEqual([t.bought, t.rows, t.open, t.skipped, t.closed, t.wins, Math.round(t.net), t.openNet], [1, 2, 1, 1, 1, 1, Math.round(x!.net_inr), -120]);
  await query('DELETE FROM burst_buys');
});

test('[critical] not the live desk (no desk lock): nothing counted, nothing written', async () => {
  const w = W.startBurstWatch({
    now: () => 0, accounts: () => [{ id: 1, rule }], inCharge: () => false,
    flow: async () => [], book: async () => [], quotes: async () => [],
  });
  for (let i = 0; i < 200; i++) w.noteClose(IST('2026-12-15', '10:00') + i, 'CE', 'stop_loss', null);
  assert.equal(w.counter.count('CE', IST('2026-12-15', '10:01'), 3), 0);
  assert.equal(await w.look(), 0);
});

const BOOK = [{ symbol: 'C-BTC-45000-151226', bid: 95, ask: 100, delta: 0.6, spot: 45300 }];
const calm = async (from: number, to: number) => { const out = []; for (let a = from; a < to; a += 60_000) out.push({ at: a, buy: 50, sell: 50 }); return out; };
type Row = { leg: number; status: string; lots: number; exit: number | null; exit_why: string | null; peak: number | null; trade_id: string | null; skip_why: string | null; entry: number | null };
const legRows = () => rows<Row>('SELECT leg, status, lots, exit, exit_why, peak, trade_id, skip_why, entry FROM burst_buys WHERE leg IS NOT NULL ORDER BY leg');

test('[critical] the rows (owner\'s example): 12 lots in 3 rows -- 4 and 4 at +100%, 4 held to the end with no target -- each sold on its own; one trails its stop', async () => {
  await W.burstSchema();
  await (await import('../../src/market/quotes-10s.js')).quotes10sSchema();
  await query('DELETE FROM burst_buys');
  const e = IST('2026-12-15', '10:03');
  let now = e;
  const quotes: { at: number; bid: number; spot: number }[] = [];
  const legs = [
    { lots: 4, targetPct: 100, stopPct: 50, holdMin: null, trail: null },
    { lots: 4, targetPct: 100, stopPct: 50, holdMin: null, trail: null },
    { lots: 4, targetPct: null, stopPct: 50, holdMin: null, trail: { move: 50, by: 50, unit: 'pct' as const } },
  ];
  const w = W.startBurstWatch({
    now: () => now, accounts: () => [{ id: 1, rule: { ...rule, legs } }], inCharge: () => true,
    flow: calm, book: async () => BOOK, quotes: async (_s, after, upTo) => quotes.filter((q) => q.at > after && q.at <= upTo),
  });
  await w.buy('CE', e - 30_000, 130, e);
  assert.deepEqual((await legRows()).map((r) => [r.leg, r.status, r.lots, r.entry]), [[1, 'open', 4, 100], [2, 'open', 4, 100], [3, 'open', 4, 100]]);
  // 100 → 210: rows 1 and 2 at their target; row 3 has no target, its stop trailed up two steps (+50% twice: 50 → 150).
  quotes.push({ at: e + 10_000, bid: 160, spot: 1 }, { at: e + 20_000, bid: 210, spot: 1 });
  now = e + 30_000;
  assert.equal(await w.look(), 2);
  let r = await legRows();
  assert.deepEqual(r.map((x) => [x.leg, x.status, x.exit, x.exit_why]), [[1, 'closed', 160, null], [2, 'closed', 160, null], [3, 'open', null, null]].map((x, i) => i < 2 ? [x[0], 'closed', 210, 'target'] : x));
  assert.equal(r[2]!.peak, 210);
  const shown = (await W.burstRows(1, e - 60_000, now + 1)).find((x) => x.leg === 3)!;
  assert.equal(shown.stopNow, 150, 'its stop now, as the screen shows it');
  // Back down to 150: the trailed stop sells row 3 -- not the end of the session, and not its own −50%.
  quotes.push({ at: e + 40_000, bid: 170, spot: 1 }, { at: e + 50_000, bid: 150, spot: 1 });
  now = e + 60_000;
  assert.equal(await w.look(), 1);
  r = await legRows();
  assert.deepEqual([r[2]!.status, r[2]!.exit, r[2]!.exit_why], ['closed', 150, 'trail']);
  const t = W.burstTotals(await W.burstRows(1, e - 60_000, now + 1));
  assert.deepEqual([t.bought, t.rows, t.closed, t.wins], [1, 3, 3, 3]);
  w.stop();
  await query('DELETE FROM burst_buys');
});

test('[critical] each row its accounts (owner: "row la account choose"): a row bought only on its accounts, none chosen is every account; an account no row is for writes nothing', async () => {
  assert.deepEqual(B.burstBuyProblems({ ...rule, legs: [{ lots: 4, targetPct: 100, stopPct: 50, holdMin: null, trail: null, accounts: [] }] }), ['Row 1: its accounts are one or more accounts, each once, or every account.']);
  assert.deepEqual(B.burstBuyProblems({ ...rule, legs: [{ lots: 4, targetPct: 100, stopPct: 50, holdMin: null, trail: null, accounts: [2, 2] }] }), ['Row 1: its accounts are one or more accounts, each once, or every account.']);
  assert.deepEqual(B.keptBurstBuy({ ...rule, legs: [{ lots: 4, targetPct: 100, stopPct: 50, holdMin: null, trail: null, accounts: [3, 1] }] }).legs[0]!.accounts, [1, 3]);
  assert.equal('accounts' in B.keptBurstBuy({ ...rule, legs: [{ lots: 4, targetPct: 100, stopPct: 50, holdMin: null, trail: null, accounts: null }] }).legs[0]!, false, 'every account: nothing kept');
  await W.burstSchema();
  await query('DELETE FROM burst_buys');
  const e = IST('2026-12-15', '10:03');
  const legs = [
    { lots: 25, targetPct: 100, stopPct: 50, holdMin: null, trail: null },
    { lots: 5, targetPct: null, stopPct: 50, holdMin: null, trail: null, accounts: [1, 3] },
    { lots: 7, targetPct: 100, stopPct: 50, holdMin: null, trail: null, accounts: [9] },
  ];
  const one = { ...rule, legs };
  const w = W.startBurstWatch({
    now: () => e, accounts: () => [1, 2, 3, 4].map((id) => ({ id, rule: one })), inCharge: () => true,
    flow: calm, book: async () => BOOK, quotes: async () => [],
  });
  await w.buy('CE', e - 30_000, 125, e);
  const made = await rows<{ a: string; leg: number; lots: number }>('SELECT broker_account_id AS a, leg, lots FROM burst_buys ORDER BY broker_account_id, leg');
  assert.deepEqual(made.map((x) => [Number(x.a), x.leg, x.lots]), [[1, 1, 25], [1, 2, 5], [2, 1, 25], [3, 1, 25], [3, 2, 5], [4, 1, 25]]);
  // A row only for account 9: accounts 1-4 with no other row would write nothing at all.
  await query('DELETE FROM burst_buys');
  const w2 = W.startBurstWatch({
    now: () => e, accounts: () => [{ id: 1, rule: { ...rule, legs: [legs[2]!] } }], inCharge: () => true,
    flow: calm, book: async () => BOOK, quotes: async () => [],
  });
  await w2.buy('CE', e - 30_000, 125, e);
  assert.equal((await rows('SELECT 1 FROM burst_buys')).length, 0);
  w.stop(); w2.stop();
});

test('[critical] not blown up (owner: "not blown up check build panu"): the side\'s 07:00 delta-0.14 strike up more than the line since 07:00 -- skipped, said; off, or before 07:00: bought; the figure kept either way', async () => {
  // The measure: the 07:00 strike nearest 0.14 on the session's contract, its mark now against then.
  const at07 = [
    { symbol: 'C-BTC-46000-151226', bid: 9, ask: 11, delta: 0.15, spot: 1, mark: 10 },
    { symbol: 'C-BTC-46500-151226', bid: 5, ask: 7, delta: 0.09, spot: 1, mark: 6 },
    { symbol: 'C-BTC-46000-161226', bid: 9, ask: 11, delta: 0.14, spot: 1, mark: 99 },
    { symbol: 'P-BTC-44000-151226', bid: 9, ask: 11, delta: -0.14, spot: 1, mark: 20 },
  ];
  const later = [{ symbol: 'C-BTC-46000-151226', bid: 16, ask: 18, delta: 0.3, spot: 1, mark: 17 }, { symbol: 'P-BTC-44000-151226', bid: 4, ask: 6, delta: -0.05, spot: 1, mark: 5 }];
  assert.deepEqual(B.blowUpPct(at07, later, 'CE', '151226'), { pct: 70, symbol: 'C-BTC-46000-151226' });
  assert.equal(Math.round(B.blowUpPct(at07, later, 'PE', '151226')!.pct), -75);
  assert.equal(B.blowUpPct(at07, [], 'CE', '151226'), null, 'no mark now: not measured');
  assert.equal(B.blowUpPct([{ ...at07[0]!, mark: null }], later, 'CE', '151226'), null, 'no mark at 07:00: not measured');
  assert.equal(B.blowFromOf('151226'), IST('2026-12-15', '07:00'));
  assert.deepEqual(B.burstBuyProblems({ ...rule, blowMax: -1 }), ['The blown-up line is 0% to 10,000%, or off.']);
  assert.equal(B.keptBurstBuy({ ...rule }).blowMax ?? null, rule.blowMax ?? null);
  const { blowMax: _drop, ...before } = { ...rule, blowMax: 60 };
  assert.equal(B.keptBurstBuy(before as typeof rule).blowMax, null, 'a setting from before the line: off');

  await W.burstSchema();
  await query('DELETE FROM burst_buys');
  const e = IST('2026-12-15', '10:03');
  const now = [...later.map((r) => ({ ...r })), ...BOOK];
  const w = W.startBurstWatch({
    now: () => e, inCharge: () => true, flow: calm, quotes: async () => [],
    accounts: () => [{ id: 1, rule: { ...rule, blowMax: 60 } }, { id: 2, rule: { ...rule, blowMax: null } }, { id: 3, rule: { ...rule, blowMax: 80 } }],
    book: async (at) => (at < IST('2026-12-15', '07:01') ? at07 : now),
  });
  await w.buy('CE', e - 30_000, 125, e);
  const got = await rows<{ a: string; status: string; skip_why: string | null; blow: number | null }>('SELECT broker_account_id AS a, status, skip_why, blow FROM burst_buys ORDER BY broker_account_id');
  assert.deepEqual(got.map((x) => [Number(x.a), x.status, x.blow]), [[1, 'skipped', 70], [2, 'open', 70], [3, 'open', 70]]);
  assert.equal(got[0]!.skip_why, 'blown up: C-BTC-46000-151226 (delta 0.14 at 07:00) up 70% since 07:00, over 60%');
  assert.equal((await W.burstRows(2, e - 60_000, e + 1))[0]!.blow, 70);
  // Before 07:00: not measured, bought.
  await query('DELETE FROM burst_buys');
  const early = IST('2026-12-15', '06:40');
  await w.buy('CE', early - 30_000, 125, early);
  assert.deepEqual((await rows<{ status: string; blow: number | null }>('SELECT status, blow FROM burst_buys WHERE broker_account_id = 1')).map((x) => [x.status, x.blow]), [['open', null]]);
  w.stop();
  await query('DELETE FROM burst_buys');
});

test('[critical] not late (owner: "Wide 4h ≤ 1.5%"): BTC already moved more than the line toward the side over the last 4 hours -- skipped, said; off, away from the side, or no spot: bought; the figure kept either way', async () => {
  // The measure: the book's spot at the buy minute against 4 hours before, signed toward the side (up for CE, down for PE).
  assert.equal(B.BURST_MOVE_MIN, 240);
  assert.equal(B.moveTowardPct(45_000, 45_900, 'CE')!.toFixed(2), '2.00');
  assert.equal(B.moveTowardPct(45_000, 45_900, 'PE')!.toFixed(2), '-2.00');
  assert.equal(B.moveTowardPct(45_000, 44_100, 'PE')!.toFixed(2), '2.00');
  assert.equal(B.moveTowardPct(null, 44_100, 'PE'), null, 'no spot then: not measured');
  assert.equal(B.moveTowardPct(45_000, 0, 'CE'), null, 'no spot now: not measured');
  assert.equal(B.spotOf([{ symbol: 'x', bid: 1, ask: 2, delta: 0.5, spot: null }, { symbol: 'y', bid: 1, ask: 2, delta: 0.5, spot: 45_000 }]), 45_000);
  assert.equal(B.spotOf([]), null);
  // The setting: off until set; 0% to 50%; one kept before the line reads as off.
  assert.equal(B.BURST_BUY_DEFAULT.moveMax, null);
  assert.deepEqual(B.burstBuyProblems({ ...rule, moveMax: 1.5 }), []);
  assert.deepEqual(B.burstBuyProblems({ ...rule, moveMax: 60 }), ['The 4-hour move line is 0% to 50%, or off.']);
  assert.equal(B.keptBurstBuy({ ...rule, moveMax: 1.5 }).moveMax, 1.5);
  const { moveMax: _drop, ...before } = { ...rule, moveMax: 1.5 };
  assert.equal(B.keptBurstBuy(before as typeof rule).moveMax, null, 'a setting from before the line: off');
  assert.equal(B.parseBurstBuy(JSON.stringify({ ...rule, moveMax: 1.5 })).moveMax, 1.5);

  await W.burstSchema();
  await query('DELETE FROM burst_buys');
  const e = IST('2026-12-15', '10:03'), back = e - B.BURST_MOVE_MIN * 60_000 + 10_000;
  let then: typeof BOOK = BOOK.map((r) => ({ ...r, spot: 45_000 }));
  const now = BOOK.map((r) => ({ ...r, spot: 45_900 }));   // BTC +2.00% in the 4 hours: toward CE
  const w = W.startBurstWatch({
    now: () => e, inCharge: () => true, flow: calm, quotes: async () => [],
    accounts: () => [{ id: 1, rule: { ...rule, moveMax: 1.5 } }, { id: 2, rule: { ...rule, moveMax: null } }, { id: 3, rule: { ...rule, moveMax: 2.5 } }],
    book: async (at) => (at === back ? then : now),
  });
  await w.buy('CE', e - 30_000, 125, e);
  const got = await rows<{ a: string; status: string; skip_why: string | null; move4h: number | null }>('SELECT broker_account_id AS a, status, skip_why, move4h FROM burst_buys ORDER BY broker_account_id');
  assert.deepEqual(got.map((x) => [Number(x.a), x.status, x.move4h]), [[1, 'skipped', 2], [2, 'open', 2], [3, 'open', 2]]);
  assert.equal(got[0]!.skip_why, 'late: BTC already up 2.00% in the last 4 hours, over 1.5%');
  assert.equal((await W.burstRows(3, e - 60_000, e + 1))[0]!.move4h, 2);
  // No spot 4 hours back: not measured, bought.
  await query('DELETE FROM burst_buys');
  then = BOOK.map((r) => ({ ...r, spot: null as unknown as number }));
  await w.buy('CE', e - 30_000, 125, e);
  assert.deepEqual((await rows<{ status: string; move4h: number | null }>('SELECT status, move4h FROM burst_buys WHERE broker_account_id = 1')).map((x) => [x.status, x.move4h]), [['open', null]]);
  w.stop();
  await query('DELETE FROM burst_buys');
});

test('[critical] the volume check (owner: "+ volume check (> 3.5 times)"): the last 15 minutes\' volume per minute against the 4 hours before; over the line: skipped, said; off or not measured: bought; the figure kept', async () => {
  const e = IST('2026-12-15', '10:36');
  // 225 minutes at 100 a minute, then 15 at 400: 4.0×.
  const surge = async (from: number, to: number) => { const out = []; for (let a = from; a < to; a += 60_000) out.push({ at: a, buy: a >= e - 15 * 60_000 ? 200 : 50, sell: a >= e - 15 * 60_000 ? 200 : 50 }); return out; };
  assert.equal(B.BURST_VOL_NOW_MIN, 15);
  assert.equal(B.BURST_VOL_BASE_MIN, 240);
  assert.equal(B.volumeSurge(await surge(e - 240 * 60_000, e), e), 4);
  assert.equal(B.volumeSurge(await calm(e - 240 * 60_000, e), e), 1);
  assert.equal(B.volumeSurge(await calm(e - 15 * 60_000, e), e), null, 'nothing older to compare with: not measured');
  assert.equal(B.volumeSurge([], e), null);
  assert.equal(B.BURST_BUY_DEFAULT.volMax, null);
  assert.deepEqual(B.burstBuyProblems({ ...rule, volMax: 3.5 }), []);
  assert.deepEqual(B.burstBuyProblems({ ...rule, volMax: 0.2 }), ['The volume line is 0.5 to 100 times, or off.']);
  assert.equal(B.keptBurstBuy({ ...rule, volMax: 3.5 }).volMax, 3.5);
  assert.equal(B.parseBurstBuy(JSON.stringify({ ...rule, volMax: undefined })).volMax, null, 'a setting from before it: off');

  await W.burstSchema();
  await query('DELETE FROM burst_buys');
  let minutes = surge;
  const w = W.startBurstWatch({
    now: () => e, inCharge: () => true, book: async () => BOOK, quotes: async () => [], flow: (a, b) => minutes(a, b),
    accounts: () => [{ id: 1, rule: { ...rule, volMax: 3.5 } }, { id: 2, rule: { ...rule, volMax: null } }, { id: 3, rule: { ...rule, volMax: 4.5 } }],
  });
  await w.buy('CE', e - 30_000, 100, e);
  const got = await rows<{ broker_account_id: string; status: string; skip_why: string | null; vol: number | null; rule_no: number }>(
    'SELECT broker_account_id, status, skip_why, vol, rule_no FROM burst_buys ORDER BY broker_account_id');
  assert.deepEqual(got.map((x) => [Number(x.broker_account_id), x.status, x.vol, x.rule_no]), [[1, 'skipped', 4, 1], [2, 'open', 4, 1], [3, 'open', 4, 1]]);
  assert.equal(got[0]!.skip_why, 'volume: 4.00× its 4-hour normal in the last 15 minutes, over 3.5× (a blow-off)');
  assert.equal((await W.burstRows(1, e - 60_000, e + 1))[0]!.vol, 4);
  // No volume minutes at all: not measured, bought.
  await query('DELETE FROM burst_buys');
  minutes = async () => [];
  await w.buy('CE', e - 30_000, 100, e);
  assert.deepEqual((await rows<{ status: string; vol: number | null }>('SELECT status, vol FROM burst_buys WHERE broker_account_id = 1')).map((x) => [x.status, x.vol]), [['open', null]],
    'no volume minutes: not measured, bought');
  w.stop();
  await query('DELETE FROM burst_buys');
});

test('[critical] the 15-minute move and IV checks (owner, 17 Dec 2026: "Best B ... IV ≤ 80%, BTC 15-min move ≤ 1%"): over a line: skipped, said; off or not measured: bought; the figures kept; one rule, the second rule\'s key not read', async () => {
  assert.equal(B.BURST_MOVE15_MIN, 15);
  assert.equal(B.BURST_BUY_DEFAULT.move15Max, null);
  assert.equal(B.BURST_BUY_DEFAULT.ivMax, null);
  assert.deepEqual(B.burstBuyProblems({ ...rule, move15Max: 1, ivMax: 80 }), []);
  assert.deepEqual(B.burstBuyProblems({ ...rule, move15Max: 25 }), ['The 15-minute move line is 0% to 20%, or off.']);
  assert.deepEqual(B.burstBuyProblems({ ...rule, ivMax: 0 }), ['The IV line is 1% to 500%, or off.']);
  assert.deepEqual([B.keptBurstBuy({ ...rule, move15Max: 1, ivMax: 80 }).move15Max, B.keptBurstBuy({ ...rule, move15Max: 1, ivMax: 80 }).ivMax], [1, 80]);
  const { move15Max: _a, ivMax: _b, ...before } = { ...rule, move15Max: 1, ivMax: 80 };
  assert.deepEqual([B.keptBurstBuy(before as typeof rule).move15Max, B.keptBurstBuy(before as typeof rule).ivMax], [null, null], 'a setting from before the lines: off');
  assert.equal('alsoRule1' in B.keptBurstBuy({ ...rule, alsoRule1: true } as typeof rule), false, 'the second rule\'s switch is not kept');
  assert.equal('BURST_BUY_2_KEY' in B, false, 'one rule: no second key');
  assert.equal(B.burstCheckFail({ ...rule, flowMax: null, move15Max: 1, ivMax: 80 }, { side: 'PE', flow: 0, blown: null, surged: null, moved: null, moved15: 1.4, iv: 70 }),
    'jumped: BTC already down 1.40% in the last 15 minutes, over 1%');
  assert.equal(B.burstCheckFail({ ...rule, flowMax: null, move15Max: 1, ivMax: 80 }, { side: 'CE', flow: 0, blown: null, surged: null, moved: null, moved15: 0.5, iv: 85.25 }), 'IV 85.3% (at the money), over 80%');
  assert.equal(B.burstCheckFail({ ...rule, flowMax: null, move15Max: 1, ivMax: 80 }, { side: 'CE', flow: 0, blown: null, surged: null, moved: null }), null, 'not measured: not checked');

  await W.burstSchema();
  await query('DELETE FROM burst_buys');
  const e = IST('2026-12-15', '10:03'), back = e - 15 * 60_000 + 10_000;
  const then = BOOK.map((r) => ({ ...r, spot: 45_000 })), now = BOOK.map((r) => ({ ...r, spot: 45_540 }));   // BTC +1.20% in 15 minutes
  let iv: number | null = 72;
  const w = W.startBurstWatch({
    now: () => e, inCharge: () => true, flow: calm, quotes: async () => [], iv: async () => iv,
    accounts: () => [{ id: 1, rule: { ...rule, move15Max: 1 } }, { id: 2, rule: { ...rule, move15Max: 1.5, ivMax: 70 } }, { id: 3, rule: { ...rule, move15Max: 1.5, ivMax: 80 } }],
    book: async (at) => (at === back ? then : now),
  });
  await w.buy('CE', e - 30_000, 100, e);
  const got = await rows<{ a: string; status: string; skip_why: string | null; move15: number | null; iv: number | null; rule_no: number }>(
    'SELECT broker_account_id AS a, status, skip_why, move15, iv, rule_no FROM burst_buys ORDER BY broker_account_id');
  assert.deepEqual(got.map((x) => [Number(x.a), x.status, x.move15, x.iv, x.rule_no]), [[1, 'skipped', 1.2, 72, 1], [2, 'skipped', 1.2, 72, 1], [3, 'open', 1.2, 72, 1]]);
  assert.equal(got[0]!.skip_why, 'jumped: BTC already up 1.20% in the last 15 minutes, over 1%');
  assert.equal(got[1]!.skip_why, 'IV 72.0% (at the money), over 70%');
  const listed = (await W.burstRows(3, e - 60_000, e + 1))[0]!;
  assert.deepEqual([listed.move15, listed.iv], [1.2, 72]);
  // No IV on the record: not measured, bought.
  await query('DELETE FROM burst_buys');
  iv = null;
  await w.buy('CE', e - 30_000, 100, e);
  assert.deepEqual((await rows<{ status: string; iv: number | null }>('SELECT status, iv FROM burst_buys WHERE broker_account_id = 2')).map((x) => [x.status, x.iv]), [['open', null]]);
  w.stop();
  await query('DELETE FROM burst_buys');
});

test('[critical] first burst a side only, on the desk: the side\'s second trigger of the rule this session skipped, said; the other side and the next session bought; off, bought again', async () => {
  await W.burstSchema();
  await query('DELETE FROM burst_buys');
  const e1 = IST('2026-12-15', '12:02'), e2 = IST('2026-12-15', '12:38');
  const one = { ...rule, hits: 100, flowMax: 7, firstOnly: true, legs: [{ lots: 5, targetPct: 50, stopPct: 40, holdMin: null, trail: null }] };
  let acc = [{ id: 1, rule: one }];
  const w = W.startBurstWatch({ now: () => e2, inCharge: () => true, book: async () => BOOK, quotes: async () => [], flow: calm, accounts: () => acc });
  await w.buy('CE', e1 - 30_000, 100, e1);
  await w.buy('CE', e2 - 30_000, 100, e2);
  const got = await rows<{ status: string; skip_why: string | null }>('SELECT status, skip_why FROM burst_buys ORDER BY trigger_at');
  assert.deepEqual(got.map((x) => x.status), ['open', 'skipped']);
  assert.equal(got[1]!.skip_why, 'first burst a side only: already a CE burst this session (trigger 12:01)');
  // The next session: not held back by today's (its own contract is not on this test's book, so it says that instead).
  const next = IST('2026-12-16', '09:00');
  await w.buy('CE', next - 30_000, 100, next);
  assert.doesNotMatch((await rows<{ skip_why: string | null }>('SELECT skip_why FROM burst_buys ORDER BY trigger_at DESC LIMIT 1'))[0]!.skip_why ?? '', /first burst/);
  // The other side: bought.
  await w.buy('PE', e2 - 30_000, 100, e2);
  assert.doesNotMatch((await rows<{ skip_why: string | null }>("SELECT skip_why FROM burst_buys WHERE side = 'PE'"))[0]!.skip_why ?? '', /first burst/);
  // Off: the second burst is bought.
  await query('DELETE FROM burst_buys');
  acc = [{ id: 1, rule: { ...one, firstOnly: false } }];
  await w.buy('CE', e1 - 30_000, 100, e1);
  await w.buy('CE', e2 - 30_000, 100, e2);
  assert.deepEqual((await rows<{ status: string }>('SELECT status FROM burst_buys ORDER BY trigger_at')).map((x) => x.status), ['open', 'open']);
  await query('DELETE FROM burst_buys');
});

test('[critical] the late trail on the desk: switched on after the buy, it reaches the row; its best since 16:30 kept between looks; sold there, said "late"', async () => {
  await W.burstSchema();
  await query('DELETE FROM burst_buys');
  const e = IST('2026-12-15', '10:03');
  let now = e;
  const held = { ...rule, hits: 100, flowMax: 7, legs: [{ lots: 7, targetPct: null, stopPct: 50, holdMin: null, trail: null }] };
  let acc = [{ id: 1, rule: held }];
  const quotes: { at: number; bid: number; spot: number }[] = [];
  const w = W.startBurstWatch({ now: () => now, inCharge: () => true, book: async () => BOOK, flow: calm, accounts: () => acc,
    quotes: async (_s, after, upTo) => quotes.filter((q) => q.at > after && q.at <= upTo) });
  w.stop();
  await w.buy('CE', e - 30_000, 100, e);
  // Before 16:30 a fall from 300 to 200 sells nothing (the trail is not on yet, and not started).
  quotes.push({ at: IST('2026-12-15', '15:00'), bid: 300, spot: 1 }, { at: IST('2026-12-15', '16:00'), bid: 200, spot: 1 }, { at: IST('2026-12-15', '16:35'), bid: 260, spot: 1 });
  now = IST('2026-12-15', '16:36');
  assert.equal(await w.look(), 0);
  // Switched on now: its best since 16:30 is read back (260), and kept.
  acc = [{ id: 1, rule: { ...held, lateTrail: { at: '16:30', pct: 30 } } }];
  quotes.push({ at: IST('2026-12-15', '16:40'), bid: 250, spot: 1 });
  now = IST('2026-12-15', '16:41');
  assert.equal(await w.look(), 0, '250: over 30% under 260');
  assert.equal((await rows<{ late_peak: number }>('SELECT late_peak FROM burst_buys'))[0]!.late_peak, 260);
  quotes.push({ at: IST('2026-12-15', '16:45'), bid: 182, spot: 1 });
  now = IST('2026-12-15', '16:46');
  assert.equal(await w.look(), 1);
  const [x] = await rows<{ status: string; exit: number; exit_why: string }>('SELECT status, exit, exit_why FROM burst_buys');
  assert.deepEqual([x!.status, x!.exit, x!.exit_why], ['closed', 182, 'late'], '182 = 30% under 260: sold, said "late"');
  await query('DELETE FROM burst_buys');
});

test('[critical] lots by time of day (16 Dec 2026: "150 before 11:00, 100 to 14:00, 50 after"): each row\'s lots at the band\'s %; off by default; checked', async () => {
  const end = B.sessionEndOf('151226'), at = (hm: string) => IST('2026-12-15', hm);
  const bands = [{ until: '11:00', pct: 150 }, { until: '14:00', pct: 100 }, { until: null, pct: 50 }];
  assert.equal(B.sizePctAt({ sizeByTime: bands }, at('09:38'), end), 150);
  assert.equal(B.sizePctAt({ sizeByTime: bands }, at('11:00'), end), 100, 'at 11:00: the next band');
  assert.equal(B.sizePctAt({ sizeByTime: bands }, at('16:08'), end), 50);
  assert.equal(B.sizePctAt({ sizeByTime: bands }, IST('2026-12-14', '20:00'), end), 150, 'the evening before is early in the session');
  assert.equal(B.sizePctAt({}, at('09:38'), end), 100, 'off: the rows\' lots');
  assert.deepEqual([B.sizedLots(7, 150), B.sizedLots(3, 150), B.sizedLots(5, 150), B.sizedLots(7, 50), B.sizedLots(3, 50), B.sizedLots(1, 40)], [11, 5, 8, 4, 2, 0]);
  assert.deepEqual(B.keptBurstBuy({ ...rule, sizeByTime: bands }).sizeByTime, bands);
  assert.equal('sizeByTime' in B.keptBurstBuy(rule), false, 'off by default');
  assert.deepEqual(B.burstBuyProblems({ ...rule, sizeByTime: bands }), []);
  assert.match(B.burstBuyProblems({ ...rule, sizeByTime: [{ until: '14:00', pct: 100 }, { until: '11:00', pct: 150 }, { until: null, pct: 50 }] }).join(' '), /band 2: a time before 17:29, after the band before it/);
  assert.match(B.burstBuyProblems({ ...rule, sizeByTime: [{ until: '11:00', pct: 150 }] }).join(' '), /last band runs to the session's end/);
  assert.match(B.burstBuyProblems({ ...rule, sizeByTime: [{ until: null, pct: 400 }] }).join(' '), /0% to 300%/);
  // On the desk: the rows' lots scaled at the buy; a row at 0 lots written as skipped, said.
  await W.burstSchema();
  await query('DELETE FROM burst_buys');
  const two = { ...rule, hits: 100, flowMax: 7, sizeByTime: [bands[0]!, bands[1]!, { until: null, pct: 40 }], legs: [{ lots: 7, targetPct: null, stopPct: 50, holdMin: null, trail: null }, { lots: 1, targetPct: 300, stopPct: 50, holdMin: null, trail: null }] };
  const w = W.startBurstWatch({ now: () => at('16:08'), inCharge: () => true, book: async () => BOOK, quotes: async () => [], flow: calm, accounts: () => [{ id: 1, rule: two }] });
  await w.buy('CE', at('10:02'), 100, at('10:03'));
  await w.buy('CE', at('16:07'), 100, at('16:08'));
  const got = await rows<{ entry_at: string; lots: number; status: string; skip_why: string | null }>('SELECT entry_at, lots, status, skip_why FROM burst_buys ORDER BY trigger_at, leg');
  assert.deepEqual(got.map((x) => [x.lots, x.status]), [[11, 'open'], [2, 'open'], [3, 'open'], [0, 'skipped']], '10:03: 150% (7 → 11, 1 → 2); 16:08: 40% (7 → 3, 1 → 0)');
  assert.equal(got[3]!.skip_why, 'lots by time: 40% of 1 lots at this time is none');
  await query('DELETE FROM burst_buys');
});

test('[critical] the first buy (16 Dec 2026: "last buy time iruku first buy time venum"): no trigger before it, counted from the session\'s 17:30 start; off by default; checked', () => {
  const s = { ...rule, hits: 3, windowMin: 3, rearmMin: 0, firstEntry: '07:00', lastEntry: '17:20' };
  const fire = (hm: string, day = '2026-12-16') => { const c = new B.BurstCounter(); let r = { trigger: false } as { trigger: boolean }; for (let i = 0; i < 3; i++) r = c.note(IST(day, hm) + i * 1_000, 'CE', s); return r.trigger; };
  assert.equal(fire('06:30'), false, 'before 07:00: not bought');
  assert.equal(fire('07:05'), true);
  assert.equal(fire('16:00'), true);
  assert.equal(fire('17:25'), false, 'after the last buy: as before');
  assert.equal(fire('21:00', '2026-12-15'), false, 'the evening before is early in the session: before 07:00');
  assert.equal(fire('06:30') === fire('06:30'), true);
  const off = { ...s, firstEntry: null };
  const c = new B.BurstCounter(); let r = { trigger: false } as { trigger: boolean };
  for (let i = 0; i < 3; i++) r = c.note(IST('2026-12-16', '06:30') + i * 1_000, 'CE', off);
  assert.equal(r.trigger, true, 'off: any time');
  assert.equal(B.afterFirstEntry(IST('2026-12-16', '06:59'), '07:00'), false);
  assert.equal(B.afterFirstEntry(IST('2026-12-16', '07:00'), '07:00'), true);
  assert.equal(B.keptBurstBuy({ ...rule, firstEntry: '07:00' }).firstEntry, '07:00');
  assert.equal('firstEntry' in B.keptBurstBuy(rule), false, 'off by default');
  assert.deepEqual(B.burstBuyProblems({ ...rule, firstEntry: '07:00' }), []);
  assert.match(B.burstBuyProblems({ ...rule, firstEntry: '17:25' }).join(' '), /first buy comes before the last buy/);
  assert.match(B.burstBuyProblems({ ...rule, firstEntry: '7am' }).join(' '), /first buy is a time/);
});

test('[critical] live: each row its own buy on the desk at the offer + 2%, its fill what it cost; at its exit the desk closes it, at the close\'s fill; refused or not filled: said, nothing followed', async () => {
  await W.burstSchema();
  await query('DELETE FROM burst_buys');
  const e = IST('2026-12-15', '10:03');
  let now = e;
  const quotes: { at: number; bid: number; spot: number }[] = [];
  type T = { position: number; entrySize: number; entryAvgPrice: number | null; exitSize: number; exitAvgPrice: number | null; done: boolean; note: string | null };
  const trades = new Map<string, T>();
  const placed: { lots: number; limitPrice: number; name: string; expiryTs: number }[] = [], closed: string[] = [];
  let n = 0;
  const desk: import('../../src/trading/burst-buy.js').BurstDesk = {
    place: async (x) => {
      placed.push({ lots: x.lots, limitPrice: x.limitPrice, name: x.name, expiryTs: x.expiryTs });
      if (x.lots === 9) return { ok: false, why: 'Needs $95.00 to buy, have $10.00.' };
      const id = `T${++n}`;
      trades.set(id, { position: 0, entrySize: 0, entryAvgPrice: null, exitSize: 0, exitAvgPrice: null, done: false, note: null });
      return { ok: true, tradeId: id };
    },
    close: async (id) => { closed.push(id); },
    trade: async (id) => trades.get(id) ?? null,
  };
  const legs = [{ lots: 4, targetPct: 100, stopPct: 50, holdMin: null, trail: null }, { lots: 9, targetPct: 100, stopPct: 50, holdMin: null, trail: null }, { lots: 3, targetPct: null, stopPct: 50, holdMin: 60, trail: null }];
  const w = W.startBurstWatch({
    now: () => now, accounts: () => [{ id: 1, rule: { ...rule, mode: 'live' as const, legs } }], desk: (a) => (a === 1 ? desk : null), inCharge: () => true,
    flow: calm, book: async () => BOOK, quotes: async (_s, after, upTo) => quotes.filter((q) => q.at > after && q.at <= upTo),
  });
  await w.buy('CE', e - 30_000, 130, e);
  assert.deepEqual(placed.map((p) => [p.lots, p.limitPrice, p.name]), [[4, 102, 'Burst buy CE row 1/3'], [9, 102, 'Burst buy CE row 2/3'], [3, 102, 'Burst buy CE row 3/3']]);
  assert.equal(placed[0]!.expiryTs, Date.parse('2026-12-15T12:00:00Z') / 1_000, 'the day\'s contract, 17:30 IST, in seconds');
  let r = await legRows();
  assert.deepEqual(r.map((x) => [x.leg, x.status, x.trade_id]), [[1, 'open', 'T1'], [2, 'skipped', null], [3, 'open', 'T2']]);
  assert.match(r[1]!.skip_why!, /^Delta refused the buy: Needs \$95/);
  // Not filled yet: nothing judged, even at the target.
  quotes.push({ at: e + 10_000, bid: 205, spot: 1 });
  now = e + 15_000;
  assert.equal(await w.look(), 0);
  assert.deepEqual(closed, []);
  // T1 filled 4 at 101; T2's 30 s ran out with nothing: not filled.
  trades.set('T1', { position: 4, entrySize: 4, entryAvgPrice: 101, exitSize: 0, exitAvgPrice: null, done: false, note: null });
  trades.set('T2', { position: 0, entrySize: 0, entryAvgPrice: null, exitSize: 0, exitAvgPrice: null, done: true, note: 'entry timed out' });
  quotes.push({ at: e + 20_000, bid: 203, spot: 1 });
  now = e + 25_000;
  assert.equal(await w.look(), 0);
  r = await legRows();
  assert.deepEqual([r[0]!.status, r[0]!.entry, r[0]!.exit_why], ['closing', 101, 'target'], 'at +100% of its own fill (202): the desk asked to close');
  assert.deepEqual(closed, ['T1']);
  // Row 3 not filled: chased (16 Dec 2026) -- sent again at the offer now + 2% (the book's 100: 102), the row following the new order.
  assert.deepEqual([r[2]!.status, r[2]!.trade_id], ['open', 'T3']);
  assert.deepEqual(placed.slice(-1).map((p) => [p.lots, p.limitPrice, p.name]), [[3, 102, 'Burst buy CE row 3/3 (again 1)']]);
  // The close filled at 200: the row closed at that price.
  trades.set('T1', { position: 0, entrySize: 4, entryAvgPrice: 101, exitSize: 4, exitAvgPrice: 200, done: true, note: null });
  now = e + 35_000;
  assert.equal(await w.look(), 1);
  const [x] = await rows<{ status: string; exit: number; exit_why: string; gross_inr: number }>('SELECT status, exit, exit_why, gross_inr FROM burst_buys WHERE leg = 1');
  assert.deepEqual([x!.status, x!.exit, x!.exit_why], ['closed', 200, 'target']);
  assert.equal(Math.round(x!.gross_inr), Math.round((200 - 101) * 4 * 0.001 * 85));
  w.stop();
  await query('DELETE FROM burst_buys');
});

test('[critical] the bounded chase (owner, 16 Dec 2026: "best pratice apply"): an unfilled live buy sent again at the offer + 2%, never over the first offer + 10%, at most twice, within 2 minutes; an offer over the line waited out; then skipped, said; every row capped at the first offer + 10% for the engine\'s follow', async () => {
  await W.burstSchema();
  await query('DELETE FROM burst_buys');
  const e = IST('2026-12-15', '12:02');
  let now = e, ask = 100;
  const placed: { limitPrice: number; name: string; cap?: number }[] = [];
  const trades = new Map<string, { position: number; entrySize: number; entryAvgPrice: number | null; exitSize: number; exitAvgPrice: number | null; done: boolean; note: string | null }>();
  let n = 0;
  const desk: import('../../src/trading/burst-buy.js').BurstDesk = {
    place: async (x) => { placed.push({ limitPrice: x.limitPrice, name: x.name, cap: x.capPrice }); const id = `C${++n}`; trades.set(id, { position: 0, entrySize: 0, entryAvgPrice: null, exitSize: 0, exitAvgPrice: null, done: false, note: null }); return { ok: true, tradeId: id }; },
    close: async () => {}, trade: async (id) => trades.get(id) ?? null,
  };
  const unfilled = (id: string) => trades.set(id, { position: 0, entrySize: 0, entryAvgPrice: null, exitSize: 0, exitAvgPrice: null, done: true, note: 'entry cancelled unfilled — no position taken' });
  const book = async () => BOOK.map((b) => (b.ask === 100 ? { ...b, ask } : b));
  const w = W.startBurstWatch({
    now: () => now, accounts: () => [{ id: 1, rule: { ...rule, mode: 'live' as const, legs: [{ lots: 5, targetPct: 50, stopPct: 40, holdMin: null, trail: null }] } }],
    desk: () => desk, inCharge: () => true, flow: calm, book, quotes: async () => [],
  });
  await w.buy('CE', e - 7_000, 100, e);
  assert.deepEqual(placed.map((p) => [p.limitPrice, p.cap]), [[102, 110.00000000000001]]);
  // The first order lapsed with the offer at 112 (over 110): waited out, not skipped.
  unfilled('C1'); ask = 112; now = e + 50_000;
  await w.look();
  let [r] = await rows<{ status: string; trade_id: string; chases: number; skip_why: string | null }>('SELECT status, trade_id, chases, skip_why FROM burst_buys');
  assert.deepEqual([r!.status, r!.trade_id, r!.chases, placed.length], ['open', 'C1', 0, 1]);
  // Back to 103: sent again at min(103 + 2%, 110) = 105.06.
  ask = 103; now = e + 70_000;
  await w.look();
  [r] = await rows('SELECT status, trade_id, chases, skip_why FROM burst_buys');
  assert.deepEqual([r!.status, r!.trade_id, r!.chases], ['open', 'C2', 1]);
  assert.ok(Math.abs(placed[1]!.limitPrice - 105.06) < 1e-9);
  assert.equal(placed[1]!.name, 'Burst buy CE row 1/1 (again 1)');
  // Lapsed again at 101: once more (102.02), the last try.
  unfilled('C2'); ask = 101; now = e + 90_000;
  await w.look();
  assert.ok(Math.abs(placed[2]!.limitPrice - 103.02) < 1e-9);
  // The last try lapsed: skipped, with the tries said.
  unfilled('C3'); now = e + 100_000;
  await w.look();
  [r] = await rows('SELECT status, trade_id, chases, skip_why FROM burst_buys');
  assert.deepEqual([r!.status, r!.chases, placed.length], ['skipped', 2, 3]);
  assert.equal(r!.skip_why, 'not filled on Delta: entry cancelled unfilled — no position taken (sent again 2×)');
  // The offer over the cap until the 2 minutes are up: skipped, said so.
  await query('DELETE FROM burst_buys'); placed.length = 0; ask = 100; now = e;
  await w.buy('CE', e + 300_000 - 7_000, 100, e + 300_000);
  const [c] = await rows<{ trade_id: string }>('SELECT trade_id FROM burst_buys');
  unfilled(c!.trade_id); ask = 120; now = e + 300_000 + 60_000;
  await w.look();
  now = e + 300_000 + 125_000;
  await w.look();
  [r] = await rows('SELECT status, trade_id, chases, skip_why FROM burst_buys');
  assert.equal(r!.status, 'skipped');
  assert.match(r!.skip_why!, /the offer stayed over 110 \(first offer \+ 10%\) for 2 min: not chased past it$/);
  // Past 2 minutes from the buy minute: not chased at all.
  await query('DELETE FROM burst_buys'); placed.length = 0; ask = 100; now = e;
  await w.buy('CE', e + 600_000 - 7_000, 100, e + 600_000);
  const first = placed.length;
  const [p] = await rows<{ trade_id: string | null }>('SELECT trade_id FROM burst_buys');
  assert.ok(p?.trade_id, 'bought');
  {
    unfilled(p!.trade_id!); now = e + 600_000 + 130_000;
    await w.look();
    assert.equal(placed.length, first, 'time up: nothing sent again');
    const [q] = await rows<{ status: string }>('SELECT status FROM burst_buys');
    assert.equal(q!.status, 'skipped');
  }
  w.stop();
  await query('DELETE FROM burst_buys');
});

test('[critical] live, the final setting (owner 15 Dec: "Wide + 4h", split): row 1 sold at +300%, row 2 held to 17:29 and sold; a part fill followed at what filled; a close still working after a minute asked again', async () => {
  await W.burstSchema();
  await query('DELETE FROM burst_buys');
  const e = IST('2026-12-15', '10:36'), end = IST('2026-12-15', '17:29');
  let now = e;
  const quotes: { at: number; bid: number; spot: number }[] = [];
  type T = { position: number; entrySize: number; entryAvgPrice: number | null; exitSize: number; exitAvgPrice: number | null; done: boolean; note: string | null };
  const trades = new Map<string, T>();
  const closed: string[] = [];
  let n = 0;
  const desk: import('../../src/trading/burst-buy.js').BurstDesk = {
    place: async () => {
      const id = `T${++n}`;
      trades.set(id, { position: 0, entrySize: 0, entryAvgPrice: null, exitSize: 0, exitAvgPrice: null, done: false, note: null });
      return { ok: true, tradeId: id };
    },
    close: async (id) => { closed.push(id); },
    trade: async (id) => trades.get(id) ?? null,
  };
  const legs = [{ lots: 2, targetPct: 300, stopPct: 50, holdMin: null, trail: null }, { lots: 2, targetPct: null, stopPct: 50, holdMin: null, trail: null }];
  const s = { ...rule, mode: 'live' as const, windowMin: 3, hits: 100, flowMax: 7, blowMax: 150, moveMax: 1.5, legs };
  assert.deepEqual(B.burstBuyProblems(s), [], 'the final setting is one the screen can save');
  const w = W.startBurstWatch({
    now: () => now, accounts: () => [{ id: 1, rule: s }], desk: (a) => (a === 1 ? desk : null), inCharge: () => true,
    flow: calm, book: async () => BOOK, quotes: async (_s, after, upTo) => quotes.filter((q) => q.at > after && q.at <= upTo),
  });
  await w.buy('CE', e - 30_000, 100, e);
  const read = () => rows<{ leg: number; status: string; lots: number; entry: number; exit: number | null; exit_why: string | null; closing_at: string | null; gross_inr: number | null }>(
    'SELECT leg, status, lots, entry, exit, exit_why, closing_at, gross_inr FROM burst_buys ORDER BY leg');
  assert.deepEqual((await read()).map((x) => [x.leg, x.status, x.lots]), [[1, 'open', 2], [2, 'open', 2]]);
  // Row 1 filled 2 at 100; row 2 only 1 of 2, at 101 (the rest cancelled at its 30 s).
  trades.set('T1', { position: 2, entrySize: 2, entryAvgPrice: 100, exitSize: 0, exitAvgPrice: null, done: false, note: null });
  trades.set('T2', { position: 1, entrySize: 1, entryAvgPrice: 101, exitSize: 0, exitAvgPrice: null, done: false, note: null });
  // Up 150% (no exit yet), then 410: row 1's +300% (400) reached; row 2 has no target, held.
  quotes.push({ at: e + 10_000, bid: 250, spot: 1 }, { at: e + 20_000, bid: 410, spot: 1 });
  now = e + 25_000;
  assert.equal(await w.look(), 0);
  let r = await read();
  assert.deepEqual([r[0]!.status, r[0]!.exit_why], ['closing', 'target']);
  assert.deepEqual([r[1]!.status, r[1]!.lots, r[1]!.entry], ['open', 1, 101], 'the part fill: followed at the 1 lot it bought, at its price');
  assert.deepEqual(closed, ['T1']);
  trades.set('T1', { position: 0, entrySize: 2, entryAvgPrice: 100, exitSize: 2, exitAvgPrice: 405, done: true, note: null });
  now = e + 35_000;
  assert.equal(await w.look(), 1);
  // Down to 60 in the afternoon: over its stop (50.5), held; at 17:29 sold, whatever the price.
  quotes.push({ at: e + 3 * 3_600_000, bid: 60, spot: 1 }, { at: end, bid: 600, spot: 1 });
  now = end - 60_000;
  assert.equal(await w.look(), 0);
  assert.equal((await read())[1]!.status, 'open', 'before 17:29, above its stop: held');
  now = end + 5_000;
  await w.look();
  r = await read();
  assert.deepEqual([r[1]!.status, r[1]!.exit_why], ['closing', 'end']);
  assert.deepEqual(closed, ['T1', 'T2']);
  // Still holding 25 s on: not asked again yet; past a minute: asked again.
  now = end + 30_000;
  await w.look();
  assert.deepEqual(closed, ['T1', 'T2']);
  now = end + 66_000;
  await w.look();
  assert.deepEqual(closed, ['T1', 'T2', 'T2'], 'the close still working after a minute: sent again');
  trades.set('T2', { position: 0, entrySize: 1, entryAvgPrice: 101, exitSize: 1, exitAvgPrice: 590, done: true, note: null });
  now = end + 75_000;
  assert.equal(await w.look(), 1);
  r = await read();
  assert.deepEqual(r.map((x) => [x.status, x.exit, x.exit_why]), [['closed', 405, 'target'], ['closed', 590, 'end']]);
  assert.equal(Math.round(r[0]!.gross_inr!), Math.round((405 - 100) * 2 * 0.001 * 85));
  assert.equal(Math.round(r[1]!.gross_inr!), Math.round((590 - 101) * 1 * 0.001 * 85), 'its money on the lot it held, not the 2 asked');
  w.stop();
  await query('DELETE FROM burst_buys');
});

test('[critical] live, closed on the desk by anything else (a square off): read off its trade as closed by the desk; live with no desk running: skipped, nothing sent', async () => {
  await W.burstSchema();
  await query('DELETE FROM burst_buys');
  const e = IST('2026-12-15', '10:03');
  const trades = new Map([['T9', { position: 0, entrySize: 0, entryAvgPrice: null as number | null, exitSize: 0, exitAvgPrice: null as number | null, done: false, note: null }]]);
  const desk = { place: async () => ({ ok: true as const, tradeId: 'T9' }), close: async () => undefined, trade: async (id: string) => trades.get(id) ?? null };
  const live = { ...rule, mode: 'live' as const };
  const w = W.startBurstWatch({
    now: () => e + 60_000, accounts: () => [{ id: 1, rule: live }, { id: 2, rule: live }], desk: (a) => (a === 1 ? desk : null), inCharge: () => true,
    flow: calm, book: async () => BOOK, quotes: async () => [],
  });
  await w.buy('CE', e - 30_000, 130, e);
  const skipped = await rows<{ skip_why: string }>("SELECT skip_why FROM burst_buys WHERE broker_account_id = 2");
  assert.match(skipped[0]!.skip_why, /desk is not running here: nothing sent/);
  trades.set('T9', { position: 0, entrySize: 100, entryAvgPrice: 100, exitSize: 100, exitAvgPrice: 120, done: true, note: null });
  assert.equal(await w.look(), 1);
  const [x] = await rows<{ status: string; exit: number; exit_why: string }>('SELECT status, exit, exit_why FROM burst_buys WHERE broker_account_id = 1');
  assert.deepEqual([x!.status, x!.exit, x!.exit_why], ['closed', 120, 'desk']);
  w.stop();
  await query('DELETE FROM burst_buys');
});

test('[critical] live sale charged on BTC at the sale (24 Dec 2026, owner: "not tally amount"): the exit\'s BTC saved, else the book\'s BTC now, else BTC at the buy -- never the fee cap', async () => {
  await W.burstSchema();
  await query('DELETE FROM burst_buys');
  const e = IST('2026-12-15', '10:03');
  const trades = new Map([['T1', { position: 0, entrySize: 0, entryAvgPrice: null as number | null, exitSize: 0, exitAvgPrice: null as number | null, done: false, note: null }]]);
  const desk = { place: async () => ({ ok: true as const, tradeId: 'T1' }), close: async () => undefined, trade: async (id: string) => trades.get(id) ?? null };
  let quotes: { at: number; bid: number | null; spot: number | null }[] = [];
  const w = W.startBurstWatch({
    now: () => e + 60_000, accounts: () => [{ id: 1, rule: { ...rule, mode: 'live' as const } }], desk: () => desk, inCharge: () => true,
    flow: calm, book: async () => BOOK, quotes: async () => quotes,
  });
  await w.buy('CE', e - 30_000, 130, e);
  type R = { spot_in: number | null; spot_out: number | null; gross_inr: number; charges_inr: number; net_inr: number };
  const read = async () => (await rows<R>('SELECT spot_in, spot_out, gross_inr, charges_inr, net_inr FROM burst_buys'))[0]!;
  const spotIn = (await read()).spot_in;
  // 1) Sold by its own exit: BTC saved when the exit was reached.
  await query("UPDATE burst_buys SET status = 'closing', exit_why = 'trail', spot_out = 48130");
  trades.set('T1', { position: 0, entrySize: 20, entryAvgPrice: 501.3, exitSize: 20, exitAvgPrice: 750, done: true, note: null });
  assert.equal(await w.look(), 1);
  let x = await read();
  const want = W.burstMoney(501.3, 750, 20, spotIn, 48130);
  assert.deepEqual([x.spot_out, +x.charges_inr.toFixed(4), +x.net_inr.toFixed(4)], [48130, +want.charges.toFixed(4), +want.net.toFixed(4)]);
  assert.ok(x.charges_inr < W.burstMoney(501.3, 750, 20, spotIn, null).charges / 2, 'not the 3.5%-of-premium cap');
  // 2) Closed by the desk (a square off): BTC on the book now, kept on the row.
  await query("UPDATE burst_buys SET status = 'open', exit_why = NULL, exit_at = NULL, spot_out = NULL");
  quotes = [{ at: e + 30_000, bid: 740, spot: 48100 }, { at: e + 50_000, bid: 745, spot: null }];
  assert.equal(await w.look(), 1);
  x = await read();
  assert.deepEqual([x.spot_out, +x.charges_inr.toFixed(4)], [48100, +W.burstMoney(501.3, 750, 20, spotIn, 48100).charges.toFixed(4)], 'the latest quote with a BTC price');
  // 3) No BTC on the book either: BTC at the buy.
  await query("UPDATE burst_buys SET status = 'open', exit_why = NULL, exit_at = NULL, spot_out = NULL");
  quotes = [];
  assert.equal(await w.look(), 1);
  x = await read();
  assert.deepEqual([x.spot_out, +x.charges_inr.toFixed(4)], [spotIn, +W.burstMoney(501.3, 750, 20, spotIn, spotIn).charges.toFixed(4)]);
  w.stop();
  await query('DELETE FROM burst_buys');
});

test('[critical] a saved setting\'s exits go onto the buys still open (24 Dec 2026, owner: "setting update pana ... trades reflect aakunum udana instant"): stop, target, time held, trail by row; lots kept; a row being sold left alone', async () => {
  await W.burstSchema();
  await query('DELETE FROM burst_buys');
  const e = IST('2026-12-15', '10:03');
  const live = { ...rule, mode: 'live' as const };
  const desk = { place: async () => ({ ok: true as const, tradeId: 'T7' }), close: async () => undefined, trade: async () => null };
  const w = W.startBurstWatch({
    now: () => e + 60_000, accounts: () => [{ id: 1, rule: live }, { id: 2, rule: live }], desk: () => desk, inCharge: () => true,
    flow: calm, book: async () => BOOK, quotes: async () => [],
  });
  await w.buy('CE', e - 30_000, 130, e);
  await query("UPDATE burst_buys SET status = 'closing' WHERE broker_account_id = 2");
  const lotsBefore = (await rows<{ lots: number }>("SELECT (rule->>'lots')::int AS lots FROM burst_buys WHERE broker_account_id = 1"))[0]!.lots;
  const trail = { move: 40, by: 20, unit: 'entry' as const, more: [{ move: 60, by: 40 }] };
  const next = { ...live, legs: [{ ...live.legs[0]!, lots: lotsBefore + 7, stopPct: 55, targetPct: 150, holdMin: 90, trail }] };
  assert.equal(await W.applyExitsToOpen(next), 1, 'the open row only');
  const r = await rows<{ acc: string; rule: import('../../src/strategy/burst-buy.js').BurstLeg }>('SELECT broker_account_id AS acc, rule FROM burst_buys ORDER BY broker_account_id');
  assert.deepEqual([r[0]!.rule.stopPct, r[0]!.rule.targetPct, r[0]!.rule.holdMin, r[0]!.rule.trail, r[0]!.rule.lots], [55, 150, 90, trail, lotsBefore], 'new exits, its own lots');
  assert.notDeepEqual(r[1]!.rule.trail, trail, 'being sold: left alone');
  assert.equal(await W.applyExitsToOpen(next), 0, 'already the same: nothing written');
  w.stop();
  await query('DELETE FROM burst_buys');
});

test('[critical] an open row\'s late trail on the list (24 Dec 2026, position card): when it starts, its %, the best bid since then and the stop it makes', async () => {
  await W.burstSchema();
  await query('DELETE FROM burst_buys');
  const e = IST('2026-12-15', '10:03');
  const w = W.startBurstWatch({
    now: () => e + 60_000, accounts: () => [{ id: 1, rule }], desk: () => null, inCharge: () => true,
    flow: calm, book: async () => BOOK, quotes: async () => [],
  });
  await w.buy('CE', e - 30_000, 130, e);
  const lt = { at: '15:00', pct: 30 };
  const from = IST('2026-12-15', '15:00');
  let [r] = await W.burstRows(null, e - 3_600_000, e + 3_600_000, lt, from - 60_000);
  assert.deepEqual([r!.late!.from, r!.late!.pct, r!.late!.peak, r!.late!.stop], [from, 30, null, null], 'not started: no stop yet');
  await query('UPDATE burst_buys SET late_peak = 200');
  [r] = await W.burstRows(null, e - 3_600_000, e + 3_600_000, lt, from + 60_000);
  assert.deepEqual([r!.late!.peak, +r!.late!.stop!.toFixed(6)], [200, 140], 'started: 30% under 200');
  assert.ok(typeof r!.endAt === 'number');
  [r] = await W.burstRows(null, e - 3_600_000, e + 3_600_000, null, from + 60_000);
  assert.equal(r!.late, null, 'no late trail: none');
  w.stop();
  await query('DELETE FROM burst_buys');
});

test('[critical] buy at once (owner, 22 Dec 2026: "jump aaka thaduka ... buy edukama poria kudathu"): on, the buy goes out the moment the burst is counted, at the offer + 5%, chased to the first offer + 15%; off, at the next minute at + 2% / 10% as before; kept only when on, checked', async () => {
  assert.equal(B.keptBurstBuy({ ...rule, fast: true }).fast, true);
  assert.equal('fast' in B.keptBurstBuy({ ...rule, fast: false }), false, 'off: not kept');
  assert.match(B.burstBuyProblems({ ...rule, fast: 'yes' }).join(' '), /Buy at once is on or off/);
  assert.deepEqual(W.burstPricing({ fast: true }), { slip: 0.05, chaseMax: 0.15 });
  assert.deepEqual(W.burstPricing({}), { slip: 0.02, chaseMax: 0.10 });
  await W.burstSchema();
  await query('DELETE FROM burst_buys');
  const t0 = IST('2026-12-15', '10:00');
  let now = t0;
  const placed: { limitPrice: number; capPrice?: number; slip?: number; at: number }[] = [];
  const desk: import('../../src/trading/burst-buy.js').BurstDesk = {
    place: async (x) => { placed.push({ limitPrice: x.limitPrice, capPrice: x.capPrice, slip: x.slip, at: now }); return { ok: true, tradeId: `F${placed.length}` }; },
    close: async () => undefined, trade: async () => null,
  };
  let fast = true;
  const w = W.startBurstWatch({
    now: () => now, accounts: () => [{ id: 1, rule: { ...rule, mode: 'live' as const, fast } }], desk: () => desk, inCharge: () => true,
    flow: calm, book: async () => BOOK, quotes: async () => [],
  });
  for (let i = 0; i < 125; i++) { now = t0 + i * 1_000; w.noteClose(now, 'CE', 'stop_loss', null); }
  for (let k = 0; k < 50 && !placed.length; k++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(placed.length, 1, 'sent at once, no wait for the minute');
  const p = placed[0]!;
  assert.deepEqual([+p.limitPrice.toFixed(2), +p.capPrice!.toFixed(2), p.slip, p.at], [105, 115, 0.05, t0 + 124_000]);
  const [r] = await rows<{ entry_at: string; status: string }>('SELECT entry_at, status FROM burst_buys');
  assert.deepEqual([Number(r!.entry_at), r!.status], [t0 + 124_000, 'open'], 'bought at the burst, not at the next minute');
  w.stop();
  await query('DELETE FROM burst_buys');
  // Off: nothing sent at the burst (the next minute's timer, as before); by hand at its minute, + 2% / 10%.
  fast = false; placed.length = 0;
  const w2 = W.startBurstWatch({
    now: () => now, accounts: () => [{ id: 1, rule: { ...rule, mode: 'live' as const, fast } }], desk: () => desk, inCharge: () => true,
    flow: calm, book: async () => BOOK, quotes: async () => [],
  });
  const t1 = t0 + 3_600_000;
  for (let i = 0; i < 125; i++) { now = t1 + i * 1_000; w2.noteClose(now, 'CE', 'stop_loss', null); }
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(placed.length, 0, 'off: waits for the next minute');
  w2.stop();
  await w2.buy('CE', t1 + 124_000, 125, t1 + 180_000);
  assert.deepEqual([+placed[0]!.limitPrice.toFixed(2), +placed[0]!.capPrice!.toFixed(2), placed[0]!.slip], [102, 110, 0.02]);
  await query('DELETE FROM burst_buys');
});
