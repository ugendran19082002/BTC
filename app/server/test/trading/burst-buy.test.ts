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
  assert.match(B.burstBuyProblems({ ...rule, legs: [{ ...leg, trail: { move: 10, by: 5, unit: 'x' } }] }).join(' '), /points or %/);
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
  assert.equal(placed[0]!.expiryTs, Date.parse('2026-12-15T12:00:00Z'), 'the day\'s contract, 17:30 IST');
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
  assert.deepEqual([r[2]!.status, r[2]!.skip_why], ['skipped', 'not filled on Delta: entry timed out']);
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
