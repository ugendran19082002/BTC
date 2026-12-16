import { after, test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * Burst buys in the replay (owner, 15 Dec 2026: "add enable/disable replay for burst buy"): a session day's burst buys
 * worked out from the replayed closes of every account, with the live rule code, in the live order.
 */

const B = await import('../../src/strategy/burst-buy.js');
const R = await import('../../src/replay/burst.js');
const { closePool } = await import('../../src/db/pool.js');
after(async () => { await closePool(); });

const DAY = '2026-12-10', CONTRACT = '101226';
const IST = (hm: string) => Date.parse(`${DAY}T${hm}:00+05:30`);
const END = B.sessionEndOf(CONTRACT);
const ce = (strike: number, delta: number, bid: number, ask: number) => ({ symbol: `C-BTC-${strike}-${CONTRACT}`, bid, ask, delta, spot: 92_000, mark: (bid + ask) / 2 });
const pe = (strike: number, delta: number, bid: number, ask: number) => ({ symbol: `P-BTC-${strike}-${CONTRACT}`, bid, ask, delta, spot: 92_000, mark: (bid + ask) / 2 });
const BOOK = [ce(91_500, 0.62, 49, 50), ce(91_000, 0.71, 79, 80), ce(94_000, 0.14, 9, 10), pe(92_500, 0.61, 59, 60), pe(90_000, 0.14, 9, 10)];

/** A flat market: the same book whenever asked, even taker flow, and the bids each contract walks through from its buy. */
function deps(paths: Record<string, [string, number][]>, minutes = (from: number, to: number) => {
  const xs = []; for (let t = from; t < to; t += 60_000) xs.push({ at: t, buy: 50, sell: 50 }); return xs;
}) {
  return {
    now: () => END + 3_600_000,
    flow: async (from: number, to: number) => minutes(from, to),
    book: async () => BOOK,
    quotes: async (symbol: string, after: number, upTo: number) =>
      (paths[symbol] ?? []).map(([hm, bid]) => ({ at: IST(hm), bid, spot: 92_000 })).filter((q) => q.at > after && q.at <= upTo),
  };
}
/** `n` stops on a side, one a second from `hm`. */
const burst = (side: 'CE' | 'PE', hm: string, n: number, by: 'sl' | 'btc-move' | 'tgt' = 'sl') =>
  Array.from({ length: n }, (_, i) => ({ at: IST(hm) + i * 1_000, side, by }));

const rule1 = { ...B.BURST_BUY_DEFAULT, on: true, hits: 100, windowMin: 3, flowMax: 7, blowMax: 150, moveMax: 1.5, volMax: 3.5, delta: 0.6,
  legs: [{ lots: 3, targetPct: null, stopPct: 50, holdMin: null, trail: null }, { lots: 3, targetPct: 300, stopPct: 50, holdMin: null, trail: null }] };
const rule2 = { ...B.BURST_BUY_DEFAULT, on: true, hits: 100, windowMin: 5, flowMax: 4, blowMax: 100, moveMax: null, volMax: 3.5, delta: 0.7,
  legs: [{ lots: 6, targetPct: 50, stopPct: 50, holdMin: null, trail: null }] };
const accounts = [1, 2].map((id) => ({ id, rule: rule1, rule2 }));

test('[critical] a burst in the replay: rule 1 bought at the offer, each row to its own exit; rule 2 not where rule 1 bought', async () => {
  const sym = `C-BTC-91500-${CONTRACT}`;
  const rows = await R.replayBurstDay(burst('CE', '10:00', 100), accounts, deps({ [sym]: [['10:05', 120], ['10:30', 210], ['12:00', 90], ['17:29', 150]] }));
  const one = rows.filter((r) => r.account === 1);
  const r1 = one.filter((r) => r.ruleNo === 1);
  assert.equal(r1.length, 2, 'one record per exit row');
  assert.ok(r1.every((r) => r.status === 'bought' && r.symbol === sym && r.entry === 50 && r.buyAt === IST('10:02')), 'the 0.6 delta call, at its offer, the minute after the burst');
  assert.deepEqual(r1.map((r) => [r.leg, r.exitWhy, r.exit]), [[1, 'end', 150], [2, 'target', 210]], 'row 1 held to the end; row 2 out at +300%');
  const m = (x: number) => (x - 50) * 3 * 0.001 * 88;   // rupees before charges at 3 lots
  assert.ok(r1[0]!.netInr < m(150) && r1[0]!.netInr > m(150) - 20, 'net after charges');
  const r2 = one.filter((r) => r.ruleNo === 2);
  assert.equal(r2.length, 1);
  assert.equal(r2[0]!.status, 'skipped');
  assert.match(r2[0]!.skipWhy!, /^rule 1 bought CE on this account \(trigger 10:01\): not bought twice$/);
  assert.equal(rows.filter((r) => r.account === 2).length, 3, 'every account with the rule on');
});

test('[critical] rule 2 "also buy on rule 1\'s bursts" in the replay: bought on top of rule 1, at its own delta and exit', async () => {
  const sym = `C-BTC-91500-${CONTRACT}`;
  const both = [{ id: 1, rule: rule1, rule2: { ...rule2, alsoRule1: true } }];
  const rows = await R.replayBurstDay(burst('CE', '10:00', 100), both, deps({ [sym]: [['10:05', 120], ['10:30', 210], ['12:00', 90], ['17:29', 150]] }));
  const r2 = rows.filter((r) => r.ruleNo === 2);
  assert.equal(r2.length, 1);
  assert.notEqual(r2[0]!.status, 'skipped', String(r2[0]!.skipWhy));
  assert.equal(rows.filter((r) => r.ruleNo === 1 && r.status === 'bought').length, 2, 'rule 1 still bought');
});

test('[critical] the late trail and first burst a side only in the replay, as on the desk', async () => {
  const sym = `C-BTC-91500-${CONTRACT}`;
  const path: [string, number][] = [['10:05', 120], ['10:30', 210], ['16:00', 300], ['16:35', 200], ['16:50', 140], ['17:29', 100]];
  const late = [{ id: 1, rule: { ...rule1, lateTrail: { at: '16:30', pct: 30 } } }];
  const r = (await R.replayBurstDay(burst('CE', '10:00', 100), late, deps({ [sym]: path }))).filter((x) => x.ruleNo === 1);
  assert.deepEqual(r.map((x) => [x.leg, x.exitWhy, x.exit]), [[1, 'late', 140], [2, 'target', 210]], 'row 1: 30% under 200 (its best since 16:30), not under 300 from before it');
  const off = (await R.replayBurstDay(burst('CE', '10:00', 100), [{ id: 1, rule: rule1 }], deps({ [sym]: path }))).filter((x) => x.ruleNo === 1);
  assert.deepEqual(off.map((x) => [x.leg, x.exitWhy]), [[1, 'end'], [2, 'target']], 'off: held to 17:29');
  const twice = [...burst('CE', '10:00', 100), ...burst('CE', '10:40', 100)];
  const first = (await R.replayBurstDay(twice, [{ id: 1, rule: { ...rule1, firstOnly: true } }], deps({ [sym]: path }))).filter((x) => x.ruleNo === 1);
  assert.deepEqual([...new Set(first.map((x) => x.status))], ['bought', 'skipped']);
  assert.match(first.find((x) => x.status === 'skipped')!.skipWhy!, /^first burst a side only: rule 1 already had a CE burst this session \(trigger 10:01\)$/);
  const both = (await R.replayBurstDay(twice, [{ id: 1, rule: rule1 }], deps({ [sym]: path }))).filter((x) => x.ruleNo === 1);
  assert.ok(both.every((x) => x.status === 'bought'), 'off: both bought');
});

test('[critical] lots by time of day in the replay, as on the desk', async () => {
  const sym = `C-BTC-91500-${CONTRACT}`;
  const sized = [{ id: 1, rule: { ...rule1, sizeByTime: [{ until: '11:00', pct: 150 }, { until: '14:00', pct: 100 }, { until: null, pct: 50 }] } }];
  const path: [string, number][] = [['10:05', 120], ['10:30', 210], ['15:05', 120], ['15:30', 210], ['17:29', 150]];
  const am = (await R.replayBurstDay(burst('CE', '10:00', 100), sized, deps({ [sym]: path }))).filter((x) => x.ruleNo === 1);
  assert.deepEqual(am.map((x) => x.lots), [5, 5], '3 lots a row at 150%: 5 each (a half up)');
  const pm = (await R.replayBurstDay(burst('CE', '15:00', 100), sized, deps({ [sym]: path }))).filter((x) => x.ruleNo === 1);
  assert.deepEqual(pm.map((x) => x.lots), [2, 2], 'at 50%: 2 each');
  const flat = (await R.replayBurstDay(burst('CE', '10:00', 100), [{ id: 1, rule: rule1 }], deps({ [sym]: path }))).filter((x) => x.ruleNo === 1);
  assert.deepEqual(flat.map((x) => x.lots), [3, 3], 'off: the rows\' lots');
});

test('[critical] only stops and BTC move exits count; fewer than the hits, or spread too wide, buy nothing', async () => {
  assert.deepEqual(await R.replayBurstDay(burst('CE', '10:00', 150, 'tgt'), accounts, deps({})), [], 'target exits are not hits');
  assert.deepEqual(await R.replayBurstDay(burst('CE', '10:00', 99), accounts, deps({})), []);
  const mixed = [...burst('PE', '11:00', 60, 'sl'), ...burst('PE', '11:01', 40, 'btc-move')];
  const rows = await R.replayBurstDay(mixed, accounts, deps({}));
  assert.ok(rows.some((r) => r.ruleNo === 1 && r.side === 'PE'), 'a stop and a move exit count alike');
});

test('[critical] the checks in the live order and words: a volume blow-off skips both rules; rule 2 buys when rule 1 is skipped', async () => {
  // The last 15 minutes at 5x the volume of the 4 hours before.
  const surge = (from: number, to: number) => {
    const xs = []; for (let t = from; t < to; t += 60_000) xs.push({ at: t, buy: t >= to - 15 * 60_000 ? 250 : 50, sell: t >= to - 15 * 60_000 ? 250 : 50 }); return xs;
  };
  const rows = await R.replayBurstDay(burst('CE', '10:00', 100), [{ id: 1, rule: rule1, rule2 }], deps({}, surge));
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.status === 'skipped' && /^volume: 5\.00× its 4-hour normal in the last 15 minutes, over 3\.5× \(a blow-off\)$/.test(r.skipWhy!)));
  assert.equal(rows[0]!.vol, 5);
  // Rule 2 with no volume line: bought, the 0.7 delta call, out at +50%.
  const sym = `C-BTC-91000-${CONTRACT}`;
  const got = await R.replayBurstDay(burst('CE', '10:00', 100), [{ id: 1, rule: rule1, rule2: { ...rule2, volMax: null } }], deps({ [sym]: [['10:10', 100], ['10:20', 125]] }, surge));
  const b = got.find((r) => r.ruleNo === 2)!;
  assert.deepEqual([b.status, b.symbol, b.entry, b.exitWhy, b.exit], ['bought', sym, 80, 'target', 125]);
});

test('a row whose exit is not reached yet is open (today, still trading); the stop is reached at the bid', async () => {
  const sym = `P-BTC-92500-${CONTRACT}`;
  const d = deps({ [sym]: [['11:10', 50], ['11:20', 29]] });
  const rows = await R.replayBurstDay(burst('PE', '11:00', 100), [{ id: 1, rule: rule1, rule2: null }], d);
  assert.deepEqual(rows.map((r) => [r.leg, r.status, r.exitWhy, r.exit]), [[1, 'bought', 'stop', 29], [2, 'bought', 'stop', 29]], '−50% of 60 is 30');
  const today = await R.replayBurstDay(burst('PE', '11:00', 100), [{ id: 1, rule: rule1, rule2: null }], { ...deps({ [sym]: [['11:10', 50]] }), now: () => IST('12:00') });
  assert.ok(today.every((r) => r.status === 'open' && r.exit === null && r.netInr === 0));
});

test('rule 1 off: rule 2 counts on its own and buys', async () => {
  const sym = `C-BTC-91000-${CONTRACT}`;
  const rows = await R.replayBurstDay(burst('CE', '10:00', 100), [{ id: 1, rule: { ...rule1, on: false }, rule2 }], deps({ [sym]: [['10:10', 120]] }));
  assert.deepEqual(rows.map((r) => [r.ruleNo, r.status, r.exitWhy]), [[2, 'bought', 'target']]);
});
