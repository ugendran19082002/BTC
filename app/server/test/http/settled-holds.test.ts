import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signalCountsIn, forgetSignalCounts, SIGNAL_DAY_SETTLED_MS } from '../../src/http/routes/strategy.routes.js';
import { heldFor, REPORT_CLOSED_HOLD_MS } from '../../src/http/routes/report.routes.js';
import { signalCounts } from '../../src/strategy/signal-reasons.js';

/*
 * What is held longer since the speed audit (23 Dec 2026), and only where the figures cannot change: a settled day's
 * signal counts, and a report whose range ended two days ago or more. Anything still moving is read as before.
 */

const DAY = 86_400_000, IST = 19_800_000;
const midnight = (iso: string) => Date.parse(`${iso}T00:00:00+05:30`);

// Signals at fixed moments; the store's read stood in by a filter over them, counting each call.
const lines = [
  { at: midnight('2026-12-10') + 3_600_000, status: 'placed', detail: 'placed' },
  { at: midnight('2026-12-10') + 7_200_000, status: 'skipped', detail: 'skipped: spread 40% over the 30% most' },
  { at: midnight('2026-12-11') + 60_000, status: 'placed', detail: 'placed · swapped: bought back C-BTC' },
  { at: midnight('2026-12-12') + 5 * 3_600_000, status: 'skipped', detail: 'skipped: BTC moved 3.1% in 4h (trend guard)' },
  { at: midnight('2026-12-13') - 1, status: 'placed', detail: 'placed' },
];
const reader = () => {
  const asked: { from: number; to: number }[] = [];
  const read = async (r: { from: number; to: number }) => { asked.push(r); return lines.filter((l) => l.at >= r.from && l.at < r.to); };
  return { asked, read };
};

test('[critical] signal counts read day by day are the counts of the range read whole', async () => {
  forgetSignalCounts();
  const { read } = reader();
  // From the middle of a day to the middle of another: the edges are partial days.
  for (const r of [
    { from: midnight('2026-12-10'), to: midnight('2026-12-13') },
    { from: midnight('2026-12-10') + 5_000_000, to: midnight('2026-12-12') + 6 * 3_600_000 },
    { from: midnight('2026-12-11') + 1, to: midnight('2026-12-11') + 2 },
  ]) {
    const whole = signalCounts(lines.filter((l) => l.at >= r.from && l.at < r.to));
    assert.deepEqual(await signalCountsIn(r, undefined, midnight('2026-12-14') + 12 * 3_600_000, read), whole);
  }
});

test('[critical] a settled day is read once; a day still settling is read every time', async () => {
  forgetSignalCounts();
  const now = midnight('2026-12-13') + 2 * DAY + 12 * 3_600_000; // 15 Dec noon: 10 and 11 Dec settled, 12 Dec not
  const r = { from: midnight('2026-12-10'), to: midnight('2026-12-13') };
  const { asked, read } = reader();
  const first = await signalCountsIn(r, undefined, now, read);
  assert.equal(asked.length, 3, 'one read a day');
  const again = await signalCountsIn(r, undefined, now, read);
  assert.deepEqual(again, first);
  assert.equal(asked.length, 4, 'only the unsettled 12 Dec read again');
  assert.equal(asked[3]!.from, midnight('2026-12-12'));
  assert.ok(midnight('2026-12-12') + DAY > now - SIGNAL_DAY_SETTLED_MS);
  // Another account's strategies are another key.
  await signalCountsIn(r, ['high-1'], now, read);
  assert.equal(asked.length, 7);
  // The IST day boundary, not UTC's.
  assert.equal((asked[1]!.from + IST) % DAY, 0);
});

test('a report range held ten minutes only when it ended two days ago or more', () => {
  const now = midnight('2026-12-23') + 11 * 3_600_000;
  const settled = heldFor({ to: '2026-12-21' }, now);
  assert.equal(heldFor({ to: '2026-12-01' }, now), settled);
  assert.notEqual(heldFor({ to: '2026-12-22' }, now), settled, 'yesterday may still be settling');
  assert.notEqual(heldFor({ to: '2026-12-23' }, now), settled);
  assert.equal(REPORT_CLOSED_HOLD_MS, 600_000);
});
