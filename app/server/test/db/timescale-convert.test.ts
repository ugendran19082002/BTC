import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asideName, compressNowDay, isLockFight, NEAR_CUTOFF_MS } from '../../src/db/timescale-convert.js';
import { TS_COMPRESS_AFTER_MS, TS_DAY_MS } from '../../src/db/timescale.js';

/**
 * The convert tool's guards added after the first live run (24 Dec 2026): compressing the oldest day fought the
 * recorder's clean-up DELETE ("deadlock detected"), so days near the keep cutoff are left to the policy, a lock fight is
 * retried, and an undo after an earlier undo finds a free name.
 */

const NOW = Date.parse('2026-12-25T12:00:00Z');
const KEEP = 90 * TS_DAY_MS;

test('[critical] days near the keep cutoff are never compressed by hand: the clean-up DELETE works there', () => {
  const oldest = NOW - KEEP;
  assert.equal(compressNowDay(oldest, oldest + TS_DAY_MS, NOW, KEEP), false);
  assert.equal(compressNowDay(oldest + TS_DAY_MS, oldest + 2 * TS_DAY_MS, NOW, KEEP), false);
  assert.equal(compressNowDay(oldest + NEAR_CUTOFF_MS, oldest + NEAR_CUTOFF_MS + TS_DAY_MS, NOW, KEEP), true);
});

test('days younger than the compress age stay uncompressed (the writers still add there)', () => {
  const end = NOW - TS_COMPRESS_AFTER_MS + 1;
  assert.equal(compressNowDay(end - TS_DAY_MS, end, NOW, KEEP), false);
  assert.equal(compressNowDay(end - TS_DAY_MS - 1, end - 1, NOW, KEEP), true);
});

test('a short keep (30 days, the 10-second table before 28 Dec 2026): the middle days are compressed, both ends are not', () => {
  const keep = 30 * TS_DAY_MS;
  const days = Array.from({ length: 30 }, (_, i) => NOW - keep + i * TS_DAY_MS).filter((a) => compressNowDay(a, a + TS_DAY_MS, NOW, keep));
  assert.equal(days.length, 26);
});

test('[critical] a deadlock or a lock timeout is a lock fight (retried); anything else is a real fault', () => {
  assert.equal(isLockFight({ code: '40P01' }), true);
  assert.equal(isLockFight({ code: '55P03' }), true);
  assert.equal(isLockFight({ code: '23505' }), false);
  assert.equal(isLockFight(new Error('boom')), false);
  assert.equal(isLockFight(null), false);
});

test('[critical] undo after an earlier undo puts the hypertable aside under a free name', () => {
  assert.equal(asideName('option_snapshots', () => false), 'option_snapshots_hyper');
  const taken = new Set(['option_snapshots_hyper', 'option_snapshots_hyper_2']);
  assert.equal(asideName('option_snapshots', (n) => taken.has(n)), 'option_snapshots_hyper_3');
});
