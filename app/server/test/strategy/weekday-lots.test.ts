import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WEEKDAY_LOTS_DEFAULT, keptWeekdayLots, lotDayAt, parseWeekdayLots, weekdayLotsAt, weekdayLotsProblems, type WeekdayLots } from '../../src/strategy/weekday-lots.js';

/** The weekday lots (owner, 21 Dec 2026): a new sale's lots by the day of the week (IST); a blank day, the strategy's own. Off until set. */
const ON: WeekdayLots = { on: true, mon: 2, tue: 3, wed: 1, thu: null, fri: 2, sat: 1, sun: 1 };
const ist = (s: string) => Date.parse(`${s}+05:30`);

test('[critical] off by default with one lot a day; refused in words; what will not read is off', () => {
  assert.deepEqual(WEEKDAY_LOTS_DEFAULT, { on: false, mon: 1, tue: 1, wed: 1, thu: 1, fri: 1, sat: 1, sun: 1 });
  assert.deepEqual(weekdayLotsProblems(ON), []);
  assert.deepEqual(weekdayLotsProblems(WEEKDAY_LOTS_DEFAULT), []);
  assert.match(weekdayLotsProblems(null).join(' '), /switch/);
  assert.match(weekdayLotsProblems({ ...ON, on: 1 }).join(' '), /on or off/);
  for (const n of [0, -1, 1.5, 11, '2', Number.NaN, undefined]) assert.match(weekdayLotsProblems({ ...ON, mon: n }).join(' '), /Monday's lots are a whole number, 1 to 10/, String(n));
  const { tue: _tue, ...without } = ON;
  for (const raw of [null, undefined, '', 'x', '{"on":true}', JSON.stringify(without), JSON.stringify({ ...ON, fri: 99 })]) assert.deepEqual(parseWeekdayLots(raw), WEEKDAY_LOTS_DEFAULT);
  assert.deepEqual(parseWeekdayLots(JSON.stringify(ON)), ON);
  assert.deepEqual(keptWeekdayLots({ ...ON, extra: 1 } as WeekdayLots), ON);
});

test('[critical] the day is the IST day, not UTC\'s', () => {
  assert.equal(lotDayAt(ist('2026-12-20T23:59:00')), 'sun');
  assert.equal(lotDayAt(ist('2026-12-21T00:00:00')), 'mon'); // still Sunday in UTC
  assert.equal(lotDayAt(ist('2026-12-21T23:59:00')), 'mon');
  assert.equal(lotDayAt(ist('2026-12-22T00:00:00')), 'tue');
});

test('[critical] each day its own lots; a blank day and off give the strategy\'s own', () => {
  const at = (day: string) => weekdayLotsAt(ON, ist(`2026-12-${day}T10:00:00`))?.lots ?? null;
  assert.deepEqual(['21', '22', '23', '24', '25', '26', '27'].map(at), [2, 3, 1, null, 2, 1, 1]);
  assert.equal(weekdayLotsAt(ON, ist('2026-12-21T10:00:00'))?.why, 'Monday → 2 lots');
  assert.equal(weekdayLotsAt(ON, ist('2026-12-23T10:00:00'))?.why, 'Wednesday → 1 lot');
  assert.equal(weekdayLotsAt({ ...ON, on: false }, ist('2026-12-21T10:00:00')), null);
});
