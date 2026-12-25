import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLUSTER_LOTS_DEFAULT, CLUSTER_STRONG_TESTED, ClusterLog, clusterMinutes, clusterDayOn, clusterHours, clusterLotsFor, clusterLotsProblems, clusterMarginWhy, keptClusterLots, parseClusterLots, type ClusterLots } from '../../src/strategy/cluster-lots.js';

/** The sell burst lots (owner, 21 Dec 2026: "A: 11+ sales in 2 min, before 13:00"): more lots for a sale in a burst of same-side sales. */
const ON: ClusterLots = { ...CLUSTER_LOTS_DEFAULT, on: true };
const ist = (s: string) => Date.parse(`2026-12-21T${s}+05:30`);

test('[critical] off by default at the tested rule; refused in words; what will not read is off', () => {
  assert.deepEqual(CLUSTER_LOTS_DEFAULT, { on: false, count: 11, minutes: 2, lots: 2, until: '13:00', days: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] });
  assert.deepEqual(clusterLotsProblems(ON), []);
  assert.match(clusterLotsProblems(null).join(' '), /switch/);
  assert.match(clusterLotsProblems({ ...ON, on: 'yes' }).join(' '), /on or off/);
  for (const n of [1, 0, 2.5, 201]) assert.match(clusterLotsProblems({ ...ON, count: n }).join(' '), /count of sales is a whole number, 2 to 200/, String(n));
  for (const n of [0, 31, 1.5]) assert.match(clusterLotsProblems({ ...ON, minutes: n }).join(' '), /minutes are a whole number, 1 to 30/, String(n));
  for (const n of [1, 11, 2.5]) assert.match(clusterLotsProblems({ ...ON, lots: n }).join(' '), /lots in a burst are a whole number, 2 to 10/, String(n));
  for (const t of ['1300', '24:00', '9:00', '']) assert.match(clusterLotsProblems({ ...ON, until: t }).join(' '), /HH:MM/, t);
  for (const raw of [null, undefined, '', 'x', '{"on":true}', JSON.stringify({ ...ON, lots: 99 })]) assert.deepEqual(parseClusterLots(raw), CLUSTER_LOTS_DEFAULT);
  assert.deepEqual(parseClusterLots(JSON.stringify(ON)), ON);
  assert.deepEqual(keptClusterLots({ ...ON, extra: 1 } as ClusterLots), ON);
});

test('[critical] the days (owner, 21 Dec 2026: "days select"): kept in week order, every day where none were kept; refused when empty, repeated or unknown; off on a day not picked', () => {
  for (const d of [[], ['mon', 'mon'], ['monday'], 'mon', [1]]) assert.match(clusterLotsProblems({ ...ON, days: d }).join(' '), /at least one day, each once/, JSON.stringify(d));
  assert.deepEqual(clusterLotsProblems({ ...ON, days: ['fri', 'mon'] }), []);
  assert.deepEqual(keptClusterLots({ ...ON, days: ['fri', 'mon'] }).days, ['mon', 'fri']);
  const { days: _d, ...old } = ON;
  assert.deepEqual(clusterLotsProblems(old), [], 'a setting without days is every day');
  assert.deepEqual(parseClusterLots(JSON.stringify(old)), ON);
  // 21 Dec 2026 is a Monday (IST).
  const notMon: ClusterLots = { ...ON, days: ['tue', 'wed', 'thu', 'fri', 'sat', 'sun'] };
  assert.equal(clusterDayOn(notMon, 'mon'), false);
  assert.equal(clusterLotsFor(notMon, 30, ist('10:00:00'), 1), null, 'Monday not picked');
  assert.equal(clusterLotsFor({ ...ON, days: ['mon'] }, 30, ist('10:00:00'), 1)?.lots, 2, 'Monday only');
  // 00:30 IST on Tuesday 22 Dec is Tuesday's, not the desk day's Monday.
  assert.equal(clusterLotsFor({ ...ON, days: ['mon'] }, 30, Date.parse('2026-12-22T00:30:00+05:30'), 1), null);
});

test('[critical] the 11th sale on a side in 2 minutes before 13:00 takes 2 lots; the 10th, after 13:00, off, or already 2, its own', () => {
  assert.equal(clusterLotsFor(ON, 9, ist('10:00:00'), 1), null, 'the 10th');
  const at11 = clusterLotsFor(ON, 10, ist('10:00:00'), 1)!;
  assert.equal(at11.lots, 2);
  assert.equal(at11.why, 'sell burst: 11 sales on this side in 2 min (11+) → 2 lots');
  assert.equal(clusterLotsFor(ON, 30, ist('12:59:59'), 1)?.lots, 2);
  assert.equal(clusterLotsFor(ON, 30, ist('13:00:00'), 1), null, 'from 13:00');
  assert.equal(clusterLotsFor({ ...ON, on: false }, 30, ist('10:00:00'), 1), null);
  assert.equal(clusterLotsFor(ON, 30, ist('10:00:00'), 2), null, 'a sale already at 2 lots is not raised');
  assert.equal(clusterLotsFor({ ...ON, lots: 3 }, 30, ist('10:00:00'), 2)?.lots, 3);
  assert.equal(clusterHours(ON, 779), true);
  assert.equal(clusterHours(ON, 780), false);
});

test('[critical] the log counts one account\'s one side in the window, the moment itself included; the other side and account apart', () => {
  const log = new ClusterLog();
  const t = ist('10:00:00');
  for (let i = 0; i < 5; i++) log.note(1, 'PE', t - i * 20_000);   // 10:00:00 back to 09:58:40
  log.note(1, 'PE', t - 130_000);                                   // 09:57:50: outside 2 minutes
  log.note(1, 'CE', t);
  log.note(2, 'PE', t);
  assert.equal(log.count(1, 'PE', t, 2), 5);
  assert.equal(log.count(1, 'PE', t, 3), 6);
  assert.equal(log.count(1, 'CE', t, 2), 1);
  assert.equal(log.count(2, 'PE', t, 2), 1);
  assert.equal(log.count(3, 'PE', t, 2), 0);
});

test('[critical] the extra lots only where the free margin holds them; free margin unknown, never', () => {
  assert.equal(clusterMarginWhy(50, 20), null);
  assert.equal(clusterMarginWhy(20, 20), null);
  assert.match(clusterMarginWhy(19.5, 20)!, /free margin \$19.50 short of the extra lots' \$20.00, sold at its own lots/);
  assert.match(clusterMarginWhy(null, 20)!, /free margin not known/);
});

test('[critical] the afternoon window (owner, 22 Dec 2026: "afternoon ku high and medium venum"): kept, read, refused in words; raises within it only', () => {
  const PM: ClusterLots = { ...ON, pm: { from: '14:00', until: '16:15', count: 11, minutes: 2, lots: 2 } };
  assert.deepEqual(clusterLotsProblems(PM), []);
  assert.deepEqual(parseClusterLots(JSON.stringify(PM)), PM);
  assert.deepEqual(keptClusterLots({ ...PM, pm: { ...PM.pm!, x: 1 } as never }), PM);
  assert.deepEqual(parseClusterLots(JSON.stringify({ ...ON, pm: { from: '14:00', until: '16:15' } })), PM, 'a window kept without its own figures takes the morning\'s');
  const { pm: _p, ...old } = ON;
  assert.deepEqual(parseClusterLots(JSON.stringify(old)), ON, 'a setting kept before the window has none');
  assert.deepEqual(parseClusterLots(JSON.stringify({ ...ON, pm: null })), ON, 'null is none, left out');
  for (const pm of [{ from: '1400', until: '16:15' }, { from: '14:00' }, 'x']) assert.match(clusterLotsProblems({ ...ON, pm }).join(' '), /two times, HH:MM/, JSON.stringify(pm));
  assert.match(clusterLotsProblems({ ...ON, pm: { from: '16:15', until: '14:00' } }).join(' '), /starts before it ends/);
  assert.match(clusterLotsProblems({ ...ON, pm: { from: '12:00', until: '16:15' } }).join(' '), /at or after 13:00/);
  assert.deepEqual(parseClusterLots(JSON.stringify({ ...ON, pm: { from: '16:15', until: '14:00' } })), CLUSTER_LOTS_DEFAULT);
  assert.equal(clusterLotsFor(PM, 30, ist('13:30:00'), 1), null, '13:00-14:00 is out');
  assert.equal(clusterLotsFor(PM, 30, ist('14:00:00'), 1)?.lots, 2);
  assert.equal(clusterLotsFor(PM, 30, ist('16:14:59'), 1)?.lots, 2);
  assert.equal(clusterLotsFor(PM, 30, ist('16:15:00'), 1), null);
  assert.equal(clusterLotsFor(PM, 30, ist('12:59:00'), 1)?.lots, 2, 'the morning stays');
  assert.equal(clusterHours(PM, 840), true);
  assert.equal(clusterHours(ON, 840), false);
});

test('[critical] morning and afternoon apart (owner, 22 Dec 2026: "morning vera afternoon vera"): each window counts in its own minutes to its own count, at its own lots', () => {
  const MED: ClusterLots = { ...ON, count: 25, minutes: 15, pm: { from: '14:00', until: '16:15', count: 11, minutes: 2, lots: 3 } };
  assert.deepEqual(clusterLotsProblems(MED), []);
  assert.equal(clusterLotsFor(MED, 10, ist('10:00:00'), 1), null, 'the morning wants 25');
  const seen: number[] = [];
  const am = clusterLotsFor(MED, (m) => (seen.push(m), 24), ist('10:00:00'), 1)!;
  assert.deepEqual([am.lots, seen], [2, [15]]);
  assert.equal(am.why, 'sell burst: 25 sales on this side in 15 min (25+) → 2 lots');
  const pm = clusterLotsFor(MED, (m) => (seen.push(m), 10), ist('14:30:00'), 1)!;
  assert.deepEqual([pm.lots, seen], [3, [15, 2]]);
  assert.equal(pm.why, 'sell burst: 11 sales on this side in 2 min (11+) → 3 lots');
  assert.equal(clusterLotsFor(MED, 9, ist('14:30:00'), 1), null, 'the 10th in the afternoon');
  for (const [k, v, re] of [['count', 1, /afternoon count/], ['minutes', 31, /afternoon minutes/], ['lots', 11, /afternoon lots/]] as const) {
    assert.match(clusterLotsProblems({ ...MED, pm: { ...MED.pm!, [k]: v } }).join(' '), re, k);
  }
});

test('[critical] the strong burst (owner, 25 Dec 2026: "yes build version A"): kept, read, refused in words; a morning burst sale fast as well goes at its lots; afternoon, never', () => {
  const A: ClusterLots = { ...ON, count: 25, minutes: 15, lots: 3, pm: { from: '14:00', until: '16:15', count: 10, minutes: 20, lots: 3 }, strong: { ...CLUSTER_STRONG_TESTED } };
  assert.deepEqual(CLUSTER_STRONG_TESTED, { count: 11, minutes: 2, lots: 4 });
  assert.deepEqual(clusterLotsProblems(A), []);
  assert.deepEqual(parseClusterLots(JSON.stringify(A)), A);
  assert.equal('strong' in keptClusterLots({ ...A, strong: null }), false, 'left out where there is none, so old saves fingerprint the same');
  assert.equal('strong' in clusterMinutes({ ...A, strong: undefined }), false);
  for (const g of [{ count: 1, minutes: 2, lots: 4 }, { count: 11, minutes: 0, lots: 4 }, { count: 11, minutes: 2, lots: 11 }, 'x']) assert.ok(clusterLotsProblems({ ...A, strong: g }).some((p) => /strong burst/.test(p)), JSON.stringify(g));
  assert.match(clusterLotsProblems({ ...A, strong: { count: 11, minutes: 2, lots: 3 } }).join(' '), /more than the burst's 3/);
  // Counts by minutes: 30 in 15, and in 2 the figure given.
  const by = (in2: number) => (minutes: number) => (minutes === 2 ? in2 : 30) - 1;
  const big = clusterLotsFor(A, by(12), ist('09:00:00'), 1)!;
  assert.equal(big.lots, 4);
  assert.match(big.why, /30 sales on this side in 15 min \(25\+\) and 12 in 2 min \(11\+\) → 4 lots/);
  assert.equal(clusterLotsFor(A, by(10), ist('09:00:00'), 1)?.lots, 3, '10 in 2 min: the burst only');
  assert.equal(clusterLotsFor(A, (m) => (m === 2 ? 20 : 10), ist('09:00:00'), 1), null, 'fast but small: no burst at all');
  assert.equal(clusterLotsFor(A, by(12), ist('14:30:00'), 1)?.lots, 3, 'the afternoon has no strong burst');
  assert.equal(clusterLotsFor(A, 40, ist('09:00:00'), 1)?.lots, 3, 'a bare count is the window\'s own minutes: strong not asked');
  assert.equal(clusterLotsFor(A, by(12), ist('09:00:00'), 4), null, 'already at 4');
});
