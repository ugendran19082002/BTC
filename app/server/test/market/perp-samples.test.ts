import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { PERP_SAMPLES_KEEP_MS, perpSamplesBetween, perpSamplesSchema, recordPerpSample, resetPerpSamplesForTest } from '../../src/market/perp-samples.js';
import { closePool, query } from '../../src/db/pool.js';

/** The move exit's own perp samples, kept for the replay (22 Dec 2026): 10:56:03, BTC 45,189. */
const T0 = Date.UTC(2026, 11, 22, 5, 26, 3);

beforeEach(async () => { await perpSamplesSchema(); await query('TRUNCATE perp_samples'); resetPerpSamplesForTest(); });
after(() => closePool());

test('[critical] each sample once, by the time the socket heard it; read back oldest first; a bad one is not written', async () => {
  await recordPerpSample(T0, 45_189, T0);
  await recordPerpSample(T0, 45_189, T0 + 5_000);       // the same price heard once, looked at twice
  resetPerpSamplesForTest();
  await recordPerpSample(T0, 45_200, T0 + 5_000);       // a second account's watch on the same moment: the first kept
  await recordPerpSample(T0 + 4_000, 45_225, T0 + 5_000);
  await recordPerpSample(T0 + 8_000, NaN, T0 + 10_000);
  await recordPerpSample(T0 + 9_000, 0, T0 + 10_000);
  assert.deepEqual(await perpSamplesBetween(T0 - 1, T0 + 60_000), [{ at: T0, px: 45_189 }, { at: T0 + 4_000, px: 45_225 }]);
  assert.deepEqual(await perpSamplesBetween(T0, T0 + 60_000), [{ at: T0 + 4_000, px: 45_225 }], 'after `from`, up to `to`');
});

test('[critical] kept two months: the old ones go on the hourly prune', async () => {
  await recordPerpSample(T0 - PERP_SAMPLES_KEEP_MS - 1_000, 45_000, T0 - 3_700_000);
  resetPerpSamplesForTest();
  await recordPerpSample(T0, 45_189, T0);
  assert.deepEqual((await perpSamplesBetween(0, T0 + 1)).map((x) => x.at), [T0]);
});
