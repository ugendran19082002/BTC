import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { closePool, query } from '../../src/db/pool.js';
import { flowSchema } from '../../src/market/flow.js';
import { indexSchema } from '../../src/market/index-1m.js';
import { MINUTE_AVERAGE_WAIT_MS, perpAtMinutes, perpAverages } from '../../src/market/perp-minute.js';

/**
 * 21 Dec 2026, 14:30: BTC's 14:29 average was 1.56% under the one 90 minutes before, its mark only 1.38%. The accounts that
 * looked before the average was written took the mark for the whole minute and missed the slow exit.
 */
after(() => closePool());

const MIN = 60_000, M = Date.parse('2026-12-21T08:59:00Z');   // 14:29 IST
const mark = (at: number, v: number) => query('INSERT INTO index_1m (at, price, mark) VALUES ($1, $2, $2)', [at, v]);
const average = (at: number, v: number) => query(
  'INSERT INTO trade_flow_1m (at, buy_volume, sell_volume, buy_count, sell_count, large_buy_volume, large_sell_volume, vwap) VALUES ($1, 1, 1, 1, 1, 0, 0, $2)', [at, v]);

test('[critical] the slow exit\'s minute: absent until its average is written, never the mark in the meantime', async () => {
  await flowSchema(); await indexSchema();
  await mark(M, 45_370.8);
  const end = M + MIN;
  assert.equal((await perpAverages([M], end + 2_000)).has(M), false, 'no average yet: nothing to judge, not the mark');
  assert.equal((await perpAverages([M], end + MINUTE_AVERAGE_WAIT_MS - 1)).has(M), false);
  await average(M, 45_289.7);
  assert.equal((await perpAverages([M], end + 6_000)).get(M), 45_289.7, 'every account reads the average');
});

test('the mark stands in once the wait is over, and for an older minute the tape missed; other readers as before', async () => {
  const late = M + 5 * MIN, old = M - 90 * MIN;
  await mark(late, 45_340); await mark(old, 46_005);
  assert.equal((await perpAverages([late], late + MIN + MINUTE_AVERAGE_WAIT_MS)).get(late), 45_340);
  const got = await perpAverages([old, late], late + MIN + 1_000);
  assert.equal(got.get(old), 46_005); assert.equal(got.has(late), false);
  assert.equal((await perpAtMinutes([late])).get(late), 45_340, 'perpAtMinutes itself is unchanged');
});
