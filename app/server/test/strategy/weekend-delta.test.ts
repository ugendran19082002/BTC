import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WEEKEND_DELTA_DEFAULT, isWeekendIst, keptWeekendDelta, parseWeekendDelta, weekendDeltaAt, weekendDeltaProblems, type WeekendDelta } from '../../src/strategy/weekend-delta.js';

/** The weekend delta (owner, 14 Dec 2026): Saturday and Sunday (IST), the morning's and, from 13:00, the afternoon's. Off until set. */
const ON: WeekendDelta = { on: true, am: 0.1, pm: 0.08 };
const ist = (s: string) => Date.parse(`${s}+05:30`);

test('[critical] off by default at 0.09 and 0.09; refused in words; what will not read is off', () => {
  assert.deepEqual(WEEKEND_DELTA_DEFAULT, { on: false, am: 0.09, pm: 0.09 });
  assert.deepEqual(weekendDeltaProblems(ON), []);
  assert.match(weekendDeltaProblems(null).join(' '), /switch/);
  assert.match(weekendDeltaProblems({ ...ON, on: 1 }).join(' '), /on or off/);
  assert.match(weekendDeltaProblems({ ...ON, am: 0.9 }).join(' '), /morning delta is 0.03 to 0.15/);
  assert.match(weekendDeltaProblems({ ...ON, pm: 0.02 }).join(' '), /afternoon delta is 0.03 to 0.15/);
  assert.match(weekendDeltaProblems({ on: true, am: '0.09', pm: Number.NaN }).join(' '), /morning.*afternoon/);
  for (const raw of [null, undefined, '', 'x', '{"on":true}', '{"on":true,"am":9,"pm":0.09}']) assert.deepEqual(parseWeekendDelta(raw), WEEKEND_DELTA_DEFAULT);
  assert.deepEqual(parseWeekendDelta(JSON.stringify(ON)), ON);
  assert.deepEqual(keptWeekendDelta({ ...ON, extra: 1 } as WeekendDelta), ON);
});

test('[critical] the weekend is Saturday and Sunday by the IST clock, not UTC\'s', () => {
  assert.equal(isWeekendIst(ist('2026-12-18T23:59:00')), false); // Friday
  assert.equal(isWeekendIst(ist('2026-12-19T00:00:00')), true); // Saturday in IST, still Friday in UTC
  assert.equal(isWeekendIst(ist('2026-12-20T23:59:00')), true);
  assert.equal(isWeekendIst(ist('2026-12-21T00:00:00')), false); // Monday in IST, still Sunday in UTC
});

test('[critical] morning until 13:00, afternoon from it; nothing on a weekday or when off', () => {
  assert.equal(weekendDeltaAt(ON, ist('2026-12-19T07:00:00'))?.delta, 0.1);
  assert.equal(weekendDeltaAt(ON, ist('2026-12-19T12:59:59'))?.delta, 0.1);
  const pm = weekendDeltaAt(ON, ist('2026-12-20T13:00:00'));
  assert.equal(pm?.delta, 0.08);
  assert.equal(pm?.why, 'weekend afternoon → delta 0.08');
  assert.equal(weekendDeltaAt(ON, ist('2026-12-18T10:00:00')), null);
  assert.equal(weekendDeltaAt({ ...ON, on: false }, ist('2026-12-19T10:00:00')), null);
});
