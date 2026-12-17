import { after, test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * Burst sells in the replay (owner, 17 Dec 2026: "replay screen add sell burst enable button"): the paper desk's own rule on
 * the replayed closes -- held to the same answers as `trading/burst-sell.ts` gives for the same burst and the same offers.
 */
const B = await import('../../src/strategy/burst-buy.js');
const S = await import('../../src/strategy/burst-sell.js');
const R = await import('../../src/replay/burst-sell.js');
const W = await import('../../src/trading/burst-sell.js');
const { closePool, query, rows } = await import('../../src/db/pool.js');
after(async () => { W.stopBurstSellWatch(); await closePool(); });

const DAY = '2026-12-10', C = '101226';
const IST = (hm: string) => Date.parse(`${DAY}T${hm}:00+05:30`);
const END = B.sessionEndOf(C);
const CALL = `C-BTC-88000-${C}`, PUT = `P-BTC-96000-${C}`;
const BOOK = [{ symbol: CALL, bid: 4_000, ask: 4_020, delta: 0.98, spot: 92_000 }, { symbol: PUT, bid: 4_010, ask: 4_030, delta: -0.97, spot: 92_000 }];
const burst = (side: 'CE' | 'PE', hm: string, n = 100, by: 'sl' | 'slow-move' | 'tgt' = 'sl') => Array.from({ length: n }, (_, i) => ({ at: IST(hm) + i * 1_000, side, by }));
const r1 = { ...B.BURST_BUY_DEFAULT, on: false, hits: 100, windowMin: 3, flowMax: 7 };
const rules = { 1: r1, 2: { ...r1, windowMin: 5 } };
const on = { ...S.BURST_SELL_DEFAULT, on: true };
const flat = async (from: number, to: number) => { const xs = []; for (let t = from; t < to; t += 60_000) xs.push({ at: t, buy: 50, sell: 50 }); return xs; };
type Path = [string, number | null][];
const deps = (paths: Record<string, Path>, now = END + 3_600_000) => ({
  now: () => now, flow: flat, book: async () => BOOK,
  offers: async (sym: string, after: number, upTo: number) => (paths[sym] ?? []).map(([hm, ask]) => ({ at: IST(hm), ask, spot: 91_000 })).filter((q) => q.at > after && q.at <= upTo),
});

test('[critical] puts stopped: the deep call sold once for both rules, on each account, bought back at the trailed stop; 150% of the lots before 11:00', async () => {
  const out = await R.replayBurstSellDay(burst('PE', '10:00'), on, rules, [1, 2], deps({ [CALL]: [['10:05', 3_500], ['10:30', null], ['11:00', 2_000], ['12:00', 2_900], ['13:00', 3_010], ['14:00', 500]] }));
  assert.deepEqual(out.map((r) => [r.account, r.ruleNo, r.burst, r.side, r.status, r.strike, r.lots, r.entry, r.exit, r.exitWhy]), [1, 2].map((a) => [a, 1, 'PE', 'CE', 'sold', 88_000, 15, 4_000, 3_010, 'trail']));
  const m = W.burstSellMoney(4_000, 3_010, 15, 92_000, 91_000);
  assert.equal(out[0]!.netInr, m.net);
  assert.ok(Math.abs(out[0]!.marginInr - 92_000 / 20 * 0.001 * 15 * 85) < 1e-6);
  const t = R.burstSellSum(out);
  assert.deepEqual([t.bursts, t.sales, t.wins, t.skipped, Math.round(t.net)], [1, 2, 2, 0, Math.round(m.net * 2)]);
});

test('[critical] the same answer as the paper desk: one burst, the same book and offers, followed by both', async () => {
  const path: Path = [['10:05', 3_600], ['10:20', 2_700], ['10:40', 3_900], ['10:50', 4_001], ['12:00', 100]];
  const [rep] = await R.replayBurstSellDay(burst('PE', '10:00'), on, rules, [1], deps({ [CALL]: path }));
  let now = IST('10:02');
  await W.burstSellSchema();
  await query('DELETE FROM burst_sells');
  const w = W.startBurstSellWatch({ ...deps({ [CALL]: path }), now: () => now, setting: () => on, rules: () => rules, accounts: () => [1], inCharge: () => true });
  await w.sell('PE', rep!.triggerAt, rep!.hits, rep!.sellAt, 1);
  for (const hm of ['10:06', '10:30', '10:45', '13:00']) { now = IST(hm); await w.look(); }
  const [d] = await rows<{ entry: number; exit: number; exit_at: string; exit_why: string; net_inr: number; lots: number }>('SELECT * FROM burst_sells');
  assert.deepEqual([d!.entry, d!.exit, Number(d!.exit_at), d!.exit_why, d!.lots], [rep!.entry, rep!.exit, rep!.exitAt, rep!.exitWhy, rep!.lots]);
  assert.equal(rep!.exitWhy, 'cost');
  assert.ok(Math.abs(d!.net_inr - rep!.netInr) < 1e-6);
  await query('DELETE FROM burst_sells');
});

test('[critical] not sold: the rule\'s check failing, after the last sale, too few stops, targets; the re-arm; held to the end; open while the day trades', async () => {
  const none = deps({});
  const tight = { 1: { ...r1, flowMax: 0 }, 2: { ...r1, windowMin: 5, flowMax: 0 } };
  const skipped = await R.replayBurstSellDay(burst('PE', '10:00'), on, tight, [1, 2], none);
  assert.deepEqual(skipped.map((r) => [r.account, r.ruleNo, r.status]), [[null, 1, 'skipped'], [null, 2, 'skipped']]);
  assert.match(skipped[0]!.skipWhy!, /flow rising/);
  assert.deepEqual(await R.replayBurstSellDay(burst('PE', '14:05'), on, rules, [1], none), []);
  assert.deepEqual(await R.replayBurstSellDay([...burst('PE', '10:00', 99), ...burst('PE', '10:00', 50, 'tgt')], on, rules, [1], none), []);
  // A second burst on the side 45 minutes on, past both re-arms: sold again; the call side's burst sells the put. Each held to the last offer.
  const end = deps({ [CALL]: [['17:20', 3_000]], [PUT]: [['17:29', 5_000]] });
  const more = await R.replayBurstSellDay([...burst('PE', '10:00'), ...burst('PE', '10:45'), ...burst('CE', '12:00')], on, rules, [1], end);
  assert.deepEqual(more.map((r) => [r.burst, r.side, r.lots, r.exit, r.exitWhy]), [['PE', 'CE', 15, 3_000, 'end'], ['PE', 'CE', 15, 3_000, 'end'], ['CE', 'PE', 10, 5_000, 'end']]);
  assert.equal((await R.replayBurstSellDay([...burst('PE', '10:00'), ...burst('PE', '10:45')], { ...on, rearmMin: 120 }, rules, [1], end)).length, 1);
  const today = await R.replayBurstSellDay(burst('PE', '10:00'), on, rules, [1], deps({ [CALL]: [['10:30', 3_500]] }, IST('10:31')));
  assert.deepEqual(today.map((r) => [r.status, r.netInr]), [['open', 0]]);
  // The accounts the setting names only; rule 2's bursts only.
  const own = await R.replayBurstSellDay(burst('PE', '10:00'), { ...on, accounts: [2], bursts: 2 }, rules, [1, 2], end);
  assert.deepEqual(own.map((r) => [r.account, r.ruleNo]), [[2, 2]]);
});
