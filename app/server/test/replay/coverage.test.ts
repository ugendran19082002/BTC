import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { atIst, coverageDays, resetCoverageMemoForTest, type CoverageRead } from '../../src/replay/engine/replay.js';

/**
 * The replay's day coverage, remembered once a day is over (24 Dec 2026, server audit): the same answer as counting the whole
 * range every time, but a finished day is counted once; today is counted again each run.
 */
const DAY = 86_400_000;
const bucket = (t: number) => Math.floor((t + 19_800_000 + 23_400_000) / DAY);
// Minutes recorded per desk day (the day that closes 17:30 on the date): 21 Dec full, 22 Dec half, 23 Dec none, 24 Dec running.
const MIN: Record<string, number> = { '2026-12-21': 1_440, '2026-12-22': 700, '2026-12-23': 0, '2026-12-24': 300 };
const reader = (first: number | null = atIst('2026-12-20', '17:30')) => {
  const asked: [string, string][] = [];
  const day = (t: number) => new Date(t + 19_800_000 + 23_400_000).toISOString().slice(0, 10);
  const read: CoverageRead = {
    first: async () => first,
    count: async (a, b) => {
      asked.push([day(a), day(b - 1)]);
      const out: { d: number; n: number }[] = [];
      for (let t = a; t < b; t += DAY) if (MIN[day(t)]) out.push({ d: bucket(t), n: MIN[day(t)]! });
      return out;
    },
  };
  return { read, asked };
};
const NOW = atIst('2026-12-24', '11:00');

beforeEach(() => resetCoverageMemoForTest());

test('[critical] the same days and sources as a full count', async () => {
  const { read } = reader();
  const c = await coverageDays('2026-12-21', '2026-12-24', read, NOW);
  assert.equal(c.firstRecorded, '2026-12-21');
  assert.deepEqual(Object.fromEntries(Object.entries(c.days).map(([d, x]) => [d, [x.minutes, x.source]])), {
    '2026-12-21': [1_440, 'bid/ask'], '2026-12-22': [700, 'partly mark'], '2026-12-23': [0, 'mark'], '2026-12-24': [300, 'partly mark'],
  });
});

test('[critical] a finished day is counted once; the running day every time; the answer stays the same', async () => {
  const { read, asked } = reader();
  const a = await coverageDays('2026-12-21', '2026-12-24', read, NOW);
  const b = await coverageDays('2026-12-21', '2026-12-24', read, NOW + 60_000);
  assert.deepEqual(b, a);
  assert.deepEqual(asked, [['2026-12-21', '2026-12-24'], ['2026-12-24', '2026-12-24']]);
  // A shorter range inside it asks nothing more for its finished days.
  await coverageDays('2026-12-21', '2026-12-22', read, NOW + 120_000);
  assert.equal(asked.length, 2);
});

test('a day just closed is counted again until 15 minutes after its 17:30 close; remembered days are asked again after 6 hours', async () => {
  const { read, asked } = reader();
  const close = atIst('2026-12-24', '17:30');
  await coverageDays('2026-12-24', '2026-12-24', read, close + 5 * 60_000);
  await coverageDays('2026-12-24', '2026-12-24', read, close + 10 * 60_000);
  assert.equal(asked.length, 2);
  await coverageDays('2026-12-24', '2026-12-24', read, close + 20 * 60_000);
  await coverageDays('2026-12-24', '2026-12-24', read, close + 30 * 60_000);
  assert.equal(asked.length, 3);
  await coverageDays('2026-12-24', '2026-12-24', read, close + 20 * 60_000 + 6 * 3_600_000);
  assert.equal(asked.length, 4);
});

test('days before the oldest minute still kept read 0 without a read; no record at all is no read', async () => {
  const { read, asked } = reader(atIst('2026-12-22', '17:30'));
  const c = await coverageDays('2026-12-21', '2026-12-22', read, NOW);
  assert.equal(c.days['2026-12-21']!.minutes, 0);
  assert.equal(c.days['2026-12-22']!.minutes, 0);
  assert.deepEqual(asked, []);
  const none = reader(null);
  const n = await coverageDays('2026-12-21', '2026-12-24', none.read, NOW);
  assert.equal(n.firstRecorded, null);
  assert.equal(none.asked.length, 0);
  assert.ok(Object.values(n.days).every((x) => x.minutes === 0));
});
