import { after, test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * The burst buy (owner, 15 Dec 2026): 125 stops / move exits on one side in 3 minutes, flow calm, buy that side at 0.6
 * delta, out at +100%, −50%, 120 minutes held or the session's end. Paper: written down, nothing sent.
 */

const B = await import('../../src/strategy/burst-buy.js');
const W = await import('../../src/trading/burst-buy.js');
const { closePool, query, rows } = await import('../../src/db/pool.js');
after(async () => { W.stopBurstWatch(); await closePool(); });

const IST = (day: string, hm: string) => Date.parse(`${day}T${hm}:00+05:30`);
const rule = { ...B.BURST_BUY_DEFAULT, on: true };

test('[critical] the setting: off until set, paper only, every number checked; a bad one reads as off', () => {
  assert.equal(B.BURST_BUY_DEFAULT.on, false);
  assert.deepEqual(B.burstBuyProblems(rule), []);
  assert.match(B.burstBuyProblems({ ...rule, mode: 'live' }).join(' '), /Paper only/);
  assert.equal(B.burstBuyProblems({ ...rule, hits: 5 }).length, 1);
  assert.equal(B.burstBuyProblems({ ...rule, stopPct: 100 }).length, 1);
  assert.deepEqual(B.burstBuyProblems({ ...rule, flowMax: null, holdMin: null }), [], 'flow check and time limit can be off');
  assert.equal(B.parseBurstBuy(JSON.stringify({ ...rule, delta: 2 })).on, false);
  assert.deepEqual(B.parseBurstBuy(JSON.stringify(rule)), rule);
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

test('[critical] out at the first of: time held, target, stop, the session\'s end', () => {
  const t = IST('2026-12-15', '10:03'), end = B.sessionEndOf('151226');
  assert.equal(end, IST('2026-12-15', '17:29'));
  assert.equal(B.burstExitAt(rule, 100, t, end, t + 60_000, 199), null);
  assert.equal(B.burstExitAt(rule, 100, t, end, t + 60_000, 200), 'target');
  assert.equal(B.burstExitAt(rule, 100, t, end, t + 60_000, 50), 'stop');
  assert.equal(B.burstExitAt(rule, 100, t, end, t + 120 * 60_000, 250), 'time', 'the time limit is read first, as studied');
  assert.equal(B.burstExitAt({ ...rule, holdMin: null }, 100, t, end, end, 120), 'end');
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
  // Totals: a buy is open or closed; a skipped trigger is not a buy.
  const open = { ...list[0]!, status: 'open' as const, netInr: null, openNetInr: -120 };
  const t = W.burstTotals([...list, ...(await W.burstRows(2, t0 - 1, now + 1)), open]);
  assert.deepEqual([t.bought, t.open, t.skipped, t.closed, t.wins, Math.round(t.net), t.openNet], [2, 1, 1, 1, 1, Math.round(x!.net_inr), -120]);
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
