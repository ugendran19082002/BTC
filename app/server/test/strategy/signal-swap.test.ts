import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SIGNAL_SWAP_DEFAULT, signalSwapOf, signalSwapPctAt, signalSwapProblem, minutesOf } from '../../src/strategy/types.js';

const day = (pct: number) => [{ from: '07:00', to: '17:29', pct }];

/** Swap on every signal (owner, 20 Nov 2026): the setting, per account, off unless set. */
test('[critical] off unless set; 90% kept and 20 a minute by default, one row over the day', () => {
  assert.deepEqual(SIGNAL_SWAP_DEFAULT, { on: false, pct: 90, perMin: 20, sessions: day(90) });
  assert.deepEqual(signalSwapOf(null), SIGNAL_SWAP_DEFAULT);
  assert.deepEqual(signalSwapOf(''), SIGNAL_SWAP_DEFAULT);
  assert.deepEqual(signalSwapOf('not json'), SIGNAL_SWAP_DEFAULT);
  assert.deepEqual(signalSwapOf('[1]'), SIGNAL_SWAP_DEFAULT);
});

test('a saved setting reads back; a number out of range falls back to its default', () => {
  assert.deepEqual(signalSwapOf('{"on":true,"pct":80,"perMin":10}'), { on: true, pct: 80, perMin: 10, sessions: day(80) });
  assert.deepEqual(signalSwapOf('{"on":true,"pct":99,"perMin":120}'), { on: true, pct: 99, perMin: 120, sessions: day(99) });
  assert.deepEqual(signalSwapOf('{"on":true,"pct":100,"perMin":0}'), { on: true, pct: 90, perMin: 20, sessions: day(90) });
  assert.deepEqual(signalSwapOf('{"on":"yes","pct":49.5}'), { on: false, pct: 90, perMin: 20, sessions: day(90) });
});

test('[critical] the live setting saved before the time rows reads as 07:00 to 17:29 at its own share: nothing changes', () => {
  const live = signalSwapOf('{"on":true,"pct":75,"perMin":100}');
  assert.deepEqual(live.sessions, day(75));
  for (const at of ['07:00', '09:00', '12:30', '16:59', '17:29']) assert.equal(signalSwapPctAt(live, minutesOf(at)), 75, at);
});

// The owner's ladder (30 Nov 2026): 07-09 81%, 09-11 79%, 12-13 77%, 13-14:30 75%, 14:30-16 74%, 16-17:29 74%.
const LADDER = '{"on":true,"pct":81,"perMin":100,"sessions":[{"from":"09:00","to":"11:00","pct":79},{"from":"07:00","to":"09:00","pct":81},'
  + '{"from":"12:00","to":"13:00","pct":77},{"from":"13:00","to":"14:30","pct":75},{"from":"14:30","to":"16:00","pct":74},{"from":"16:00","to":"17:29","pct":74}]}';

test('[critical] time rows: each minute takes its row, the later row where two meet, none in a gap', () => {
  const s = signalSwapOf(LADDER);
  assert.deepEqual(s.sessions.map((r) => r.from), ['07:00', '09:00', '12:00', '13:00', '14:30', '16:00'], 'kept in time order');
  const at = (hhmm: string) => signalSwapPctAt(s, minutesOf(hhmm));
  assert.equal(at('07:00'), 81);
  assert.equal(at('08:59'), 81);
  assert.equal(at('09:00'), 79, 'where 07-09 and 09-11 meet, the later row');
  assert.equal(at('11:00'), 79, 'the "to" minute is in');
  assert.equal(at('11:30'), null, 'no row covers 11:01-11:59: no swap then');
  assert.equal(at('12:00'), 77);
  assert.equal(at('13:00'), 75);
  assert.equal(at('14:30'), 74);
  assert.equal(at('17:29'), 74);
  assert.equal(at('06:59'), null);
});

test('a bad row read back is dropped; none good left, one row over the day', () => {
  const s = signalSwapOf('{"on":true,"pct":75,"sessions":[{"from":"9:00","to":"11:00","pct":79},{"from":"12:00","to":"11:00","pct":77},{"from":"13:00","to":"14:00","pct":100},{"from":"14:00","to":"15:00","pct":80}]}');
  assert.deepEqual(s.sessions, [{ from: '14:00', to: '15:00', pct: 80 }]);
  assert.deepEqual(signalSwapOf('{"on":true,"pct":75,"sessions":[]}').sessions, day(75));
  assert.deepEqual(signalSwapOf('{"on":true,"pct":75,"sessions":"x"}').sessions, day(75));
});

test('what cannot be saved says why in words; null is back to the default and can', () => {
  assert.equal(signalSwapProblem(null), null);
  assert.equal(signalSwapProblem({ on: true }), null);
  assert.equal(signalSwapProblem({ on: true, pct: 80, perMin: 5 }), null);
  assert.equal(signalSwapProblem({ on: false, pct: 50 }), null);
  assert.equal(signalSwapProblem(JSON.parse(LADDER)), null);
  assert.match(signalSwapProblem({ on: 'yes' })!, /on: true or false/);
  assert.match(signalSwapProblem({ on: true, pct: 49 })!, /whole per cent from 50 to 99/);
  assert.match(signalSwapProblem({ on: true, pct: 100 })!, /whole per cent from 50 to 99/);
  assert.match(signalSwapProblem({ on: true, pct: 85.5 })!, /whole per cent from 50 to 99/);
  assert.match(signalSwapProblem({ on: true, perMin: 0 })!, /1 to 120/);
  assert.match(signalSwapProblem({ on: true, perMin: 121 })!, /1 to 120/);
  assert.match(signalSwapProblem([1])!, /\{"on": true/);
  assert.match(signalSwapProblem('on')!, /\{"on": true/);
});

test('time rows that cannot be saved say why', () => {
  const p = (sessions: unknown) => signalSwapProblem({ on: true, sessions });
  assert.match(p([])!, /at least one time row/);
  assert.match(p('x')!, /at least one time row/);
  assert.match(p(Array.from({ length: 9 }, (_, i) => ({ from: `0${i}:00`, to: `0${i}:30`, pct: 80 })))!, /At most 8/);
  assert.match(p([{ from: '9:00', to: '11:00', pct: 80 }])!, /HH:MM/);
  assert.match(p([{ from: '11:00', to: '11:00', pct: 80 }])!, /the to after the from/);
  assert.match(p([{ from: '07:00', to: '09:00', pct: 100 }])!, /whole % from 50 to 99/);
  assert.match(p([{ from: '07:00', to: '10:00', pct: 80 }, { from: '09:30', to: '11:00', pct: 79 }])!, /07:00–10:00 and 09:30–11:00 overlap/);
  assert.equal(p([{ from: '07:00', to: '09:00', pct: 80 }, { from: '09:00', to: '11:00', pct: 79 }]), null, 'rows that meet are fine');
});
