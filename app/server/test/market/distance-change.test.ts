import { test } from 'node:test';
import assert from 'node:assert/strict';
import { distanceChangeNow, sidesOf } from '../../src/market/distance-change.js';

/** Distance changes (owner, 23 Dec 2026): the 0.14-delta strike's distance on each side now, each window back and the desk's marks. */
const strikes = (spot: number, ce: [number, number][], pe: [number, number][]) => [
  ...ce.map(([strike, delta]) => ({ cp: 'C' as const, strike, delta, spot })),
  ...pe.map(([strike, delta]) => ({ cp: 'P' as const, strike, delta, spot })),
];

test('[critical] each side read on its own: the strike at 0.14 between the two around it, in per cent and in points of that minute\'s BTC', () => {
  // CE 0.10 at 51,000 and 0.20 at 50,500 -> 0.14 at 50,800 (800 pts, 1.6%); PE -0.10 at 49,000 and -0.20 at 49,500 -> 49,200 (800 pts).
  const r = sidesOf(strikes(50_000, [[51_000, 0.1], [50_500, 0.2]], [[49_000, -0.1], [49_500, -0.2]]), 0.14);
  assert.equal(r.cePts, 800); assert.equal(r.pePts, 800);
  assert.ok(Math.abs(r.ce! - 1.6) < 1e-9 && Math.abs(r.pe! - 1.6) < 1e-9);
  assert.equal(r.spot, 50_000);
  assert.deepEqual(sidesOf([], 0.14), { ce: null, pe: null, cePts: null, pePts: null, spot: null });
});

test('[critical] now, every window back (1 min to 12 h) and the two marks; a minute with no record reads nothing; the settlement read a minute after', async () => {
  const NOW = Date.UTC(2026, 11, 23, 5, 0); // 10:30 IST
  const asked: number[] = [];
  const read = async (ms: number) => {
    asked.push(ms);
    if (ms === NOW - 720 * 60_000) return null;
    const far = ms === NOW ? 1 : 2; // now nearer than before: 800 pts against 1,600
    return { at: Math.floor(ms / 60_000) * 60_000, expiry: ms > Date.UTC(2026, 11, 22, 12, 0) ? '231226' : '221226', xs: strikes(50_000, [[50_000 + 1000 * far, 0.1], [50_000 + 500 * far, 0.2]], [[50_000 - 1000 * far, -0.1], [50_000 - 500 * far, -0.2]]) };
  };
  const dayStart = Date.UTC(2026, 11, 22, 12, 0);
  const r = await distanceChangeNow(NOW, 0.14, { entryMs: Date.UTC(2026, 11, 23, 1, 30), dayStartMs: dayStart }, read);
  assert.equal(r.now.cePts, 800); assert.equal(r.expiry, '231226');
  assert.deepEqual(r.rows.map((x) => x.minutes ?? x.mark), [1, 5, 15, 30, 60, 120, 240, 360, 720, 'entry', 'dayStart']);
  assert.equal(r.rows[0]!.cePts, 1600);
  assert.equal(r.rows[8]!.ce, null, '12 h back: no record');
  assert.equal(r.rows.find((x) => x.mark === 'dayStart')!.asked, dayStart + 60_000);
  assert.equal(r.rows.find((x) => x.mark === 'dayStart')!.expiry, '231226', 'the new contract\'s first minute');
  const bare = await distanceChangeNow(NOW, 0.14, {}, read);
  assert.equal(bare.rows.length, 9, 'no marks asked, none read');
});

test('windows count back from the minute "now" read: a late newest minute never makes 1 min back the same minute', async () => {
  const NOW = Date.UTC(2026, 11, 23, 5, 0, 5); // 10:30:05 IST, the 10:30 minute not written yet
  const read = async (ms: number) => {
    const at = Math.min(Math.floor(ms / 60_000) * 60_000, Date.UTC(2026, 11, 23, 4, 59)); // newest written: 10:29
    return { at, expiry: '231226', xs: strikes(50_000, [[51_000, 0.1], [50_500, 0.2]], [[49_000, -0.1], [49_500, -0.2]]) };
  };
  const r = await distanceChangeNow(NOW, 0.14, {}, read);
  assert.equal(r.now.at, Date.UTC(2026, 11, 23, 4, 59));
  assert.equal(r.rows[0]!.at, Date.UTC(2026, 11, 23, 4, 58), '1 min before the 10:29 reading');
});
