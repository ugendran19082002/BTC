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
const on = { ...S.BURST_SELL_DEFAULT, on: true, hits: 100, windowMin: 3, flowMax: 7 };
const flat = async (from: number, to: number) => { const xs = []; for (let t = from; t < to; t += 60_000) xs.push({ at: t, buy: 50, sell: 50 }); return xs; };
type Path = [string, number | null][];
const deps = (paths: Record<string, Path>, now = END + 3_600_000) => ({
  now: () => now, flow: flat, book: async () => BOOK,
  offers: async (sym: string, after: number, upTo: number) => (paths[sym] ?? []).map(([hm, ask]) => ({ at: IST(hm), ask, spot: 91_000 })).filter((q) => q.at > after && q.at <= upTo),
});

test('[critical] puts stopped: the deep call sold once on its own trigger, on each account, bought back at the trailed stop; 150% of the lots before 11:00', async () => {
  const out = await R.replayBurstSellDay(burst('PE', '10:00'), on, [1, 2], deps({ [CALL]: [['10:05', 3_500], ['10:30', null], ['11:00', 2_000], ['12:00', 2_900], ['13:00', 3_010], ['14:00', 500]] }));
  assert.deepEqual(out.map((r) => [r.account, r.burst, r.side, r.status, r.strike, r.lots, r.entry, r.exit, r.exitWhy]), [1, 2].map((a) => [a, 'PE', 'CE', 'sold', 88_000, 15, 4_000, 3_010, 'trail']));
  const m = W.burstSellMoney(4_000, 3_010, 15, 92_000, 91_000);
  assert.equal(out[0]!.netInr, m.net);
  assert.ok(Math.abs(out[0]!.marginInr - 92_000 / 20 * 0.001 * 15 * 85) < 1e-6);
  const t = R.burstSellSum(out);
  assert.deepEqual([t.bursts, t.sales, t.wins, t.skipped, Math.round(t.net)], [1, 2, 2, 0, Math.round(m.net * 2)]);
});

test('[critical] the same answer as the paper desk: one burst, the same book and offers, followed by both', async () => {
  const path: Path = [['10:05', 3_600], ['10:20', 2_700], ['10:40', 3_900], ['10:50', 4_001], ['12:00', 100]];
  const [rep] = await R.replayBurstSellDay(burst('PE', '10:00'), on, [1], deps({ [CALL]: path }));
  let now = IST('10:02');
  await W.burstSellSchema();
  await query('DELETE FROM burst_sells');
  const w = W.startBurstSellWatch({ ...deps({ [CALL]: path }), now: () => now, setting: () => on, accounts: () => [1], inCharge: () => true });
  await w.sell('PE', rep!.triggerAt, rep!.hits, rep!.sellAt);
  for (const hm of ['10:06', '10:30', '10:45', '13:00']) { now = IST(hm); await w.look(); }
  const [d] = await rows<{ entry: number; exit: number; exit_at: string; exit_why: string; net_inr: number; lots: number }>('SELECT * FROM burst_sells');
  assert.deepEqual([d!.entry, d!.exit, Number(d!.exit_at), d!.exit_why, d!.lots], [rep!.entry, rep!.exit, rep!.exitAt, rep!.exitWhy, rep!.lots]);
  assert.equal(rep!.exitWhy, 'cost');
  assert.ok(Math.abs(d!.net_inr - rep!.netInr) < 1e-6);
  await query('DELETE FROM burst_sells');
});

test('[critical] the limits (18 Dec 2026), as the desk has them: no more than so many open at once, or a day; blank, all sold', async () => {
  const hits = [...burst('PE', '10:00'), ...burst('CE', '10:30'), ...burst('PE', '11:30')];
  const paths = deps({ [CALL]: [['10:20', 3_900], ['11:00', 6_000], ['12:00', 3_900]], [PUT]: [['10:40', 3_900], ['13:00', 3_900]] });
  const run = async (x: object) => (await R.replayBurstSellDay(hits, { ...on, ...x }, [1, 2], paths)).map((r) => [r.account, r.burst, r.status === 'skipped' ? r.skipWhy : r.status]);
  const sold = (b: 'PE' | 'CE') => [1, 2].map((a) => [a, b, 'sold']);
  assert.deepEqual(await run({}), [...sold('PE'), ...sold('CE'), ...sold('PE')]);
  // The first call is stopped out at 11:00, so at 11:30 only the put is open.
  assert.deepEqual(await run({ maxOpen: 2 }), [...sold('PE'), ...sold('CE'), ...sold('PE')]);
  assert.deepEqual(await run({ maxOpen: 1 }), [...sold('PE'), [null, 'CE', 'limit: 1 open now, the most at once is 1'], ...sold('PE')]);
  assert.deepEqual(await run({ maxPerDay: 2 }), [...sold('PE'), ...sold('CE'), [null, 'PE', 'limit: 2 sold today, the most a day is 2']]);
});

test('[critical] not sold: its own check failing, after the last sale, too few stops, targets; the re-arm; held to the end; open while the day trades', async () => {
  const none = deps({});
  const skipped = await R.replayBurstSellDay(burst('PE', '10:00'), { ...on, flowMax: 0 }, [1, 2], none);
  assert.deepEqual(skipped.map((r) => [r.account, r.status]), [[null, 'skipped']]);
  assert.match(skipped[0]!.skipWhy!, /flow rising/);
  assert.deepEqual(await R.replayBurstSellDay(burst('PE', '14:05'), on, [1], none), []);
  assert.deepEqual(await R.replayBurstSellDay([...burst('PE', '10:00', 99), ...burst('PE', '10:00', 50, 'tgt')], on, [1], none), []);
  // A second burst on the side 45 minutes on, past both re-arms: sold again; the call side's burst sells the put. Each held to the last offer.
  const end = deps({ [CALL]: [['17:20', 3_000]], [PUT]: [['17:29', 5_000]] });
  const more = await R.replayBurstSellDay([...burst('PE', '10:00'), ...burst('PE', '10:45'), ...burst('CE', '12:00')], on, [1], end);
  assert.deepEqual(more.map((r) => [r.burst, r.side, r.lots, r.exit, r.exitWhy]), [['PE', 'CE', 15, 3_000, 'end'], ['PE', 'CE', 15, 3_000, 'end'], ['CE', 'PE', 10, 5_000, 'end']]);
  assert.equal((await R.replayBurstSellDay([...burst('PE', '10:00'), ...burst('PE', '10:45')], { ...on, rearmMin: 120 }, [1], end)).length, 1);
  const today = await R.replayBurstSellDay(burst('PE', '10:00'), on, [1], deps({ [CALL]: [['10:30', 3_500]] }, IST('10:31')));
  assert.deepEqual(today.map((r) => [r.status, r.netInr]), [['open', 0]]);
  // The accounts the setting names only; its own hits (150 not reached by 100).
  const own = await R.replayBurstSellDay(burst('PE', '10:00'), { ...on, accounts: [2] }, [1, 2], end);
  assert.deepEqual(own.map((r) => r.account), [2]);
  assert.deepEqual(await R.replayBurstSellDay(burst('PE', '10:00'), { ...on, hits: 150 }, [1], end), []);
  // Its own 15-minute move and IV checks, as on the desk: puts stopped, BTC down 1.10% in 15 minutes (93,023 → 92,000).
  const back = IST('10:02') - 15 * 60_000 + 10_000;
  const moved = { ...end, book: async (at: number) => (at === back ? BOOK.map((x) => ({ ...x, spot: 93_023 })) : BOOK), iv: async () => 85 };
  const jumped = await R.replayBurstSellDay(burst('PE', '10:00'), { ...on, move15Max: 1 }, [1], moved);
  assert.deepEqual(jumped.map((r) => [r.status, r.skipWhy, r.move15, r.iv]), [['skipped', 'jumped: BTC already down 1.10% in the last 15 minutes, over 1%', 1.1, 85]]);
  assert.deepEqual((await R.replayBurstSellDay(burst('PE', '10:00'), { ...on, move15Max: 1.5, ivMax: 80 }, [1], moved)).map((r) => r.skipWhy), ['IV 85.0% (at the money), over 80%']);
});
