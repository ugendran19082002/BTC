import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DISTANCE_DELTA_DEFAULT, distanceAt, distanceDeltaProblems, distanceReadings, distanceRuleOn, parseDistanceDelta, readingDistance, sideDistancesAt, sideReadings,
  resetDistanceCacheForTest, sideDistance, type DistanceDelta,
} from '../../src/strategy/distance-delta.js';
import { selectLegs, type Candidate } from '../../src/strategy/select.js';
import { DEFAULT_CONFIG, type Strategy } from '../../src/strategy/types.js';
import { closePool, query } from '../../src/db/pool.js';
import { optionSnapshotsSchema } from '../../src/market/option-snapshots.js';

/**
 * The distance rule (owner, 30 Nov 2026, after the 29 Nov strike-distance R&D): the setting kept and refused, the
 * reference delta's distance from BTC, when the rule is on -- 29 Nov's own readings -- and the strike it then sells.
 */
const ON: DistanceDelta = { ...DISTANCE_DELTA_DEFAULT, on: true };

test('[critical] the setting: off until set, the replay\'s numbers; refused in words; unreadable reads as off', () => {
  assert.deepEqual(DISTANCE_DELTA_DEFAULT, { on: false, ref: 0.14, zoneLo: 0.5, zoneHi: 0.8, near: 1.1, fall: 0.1, zoneDelta: 0.08, fallDelta: 0.1 });
  assert.deepEqual(distanceDeltaProblems(ON), []);
  assert.match(distanceDeltaProblems({ ...ON, zoneLo: 0.9 }).join(' '), /first under the second/);
  assert.match(distanceDeltaProblems({ ...ON, zoneDelta: 0.9 }).join(' '), /zone's delta is 0.02 to 0.5/);
  assert.match(distanceDeltaProblems({ ...ON, fallDelta: 0 }).join(' '), /fall's delta is 0.02 to 0.5/);
  assert.match(distanceDeltaProblems({ ...ON, on: 'yes' }).join(' '), /on or off/);
  assert.match(distanceDeltaProblems(null).join(' '), /switch/);
  assert.deepEqual(parseDistanceDelta(JSON.stringify(ON)), ON);
  assert.deepEqual(parseDistanceDelta('{nope'), DISTANCE_DELTA_DEFAULT);
  assert.deepEqual(parseDistanceDelta(JSON.stringify({ ...ON, near: 99 })), DISTANCE_DELTA_DEFAULT);
  assert.deepEqual(parseDistanceDelta(null), DISTANCE_DELTA_DEFAULT);
  // Kept before 30 Nov 2026 with one delta for both: read as each's own.
  const { zoneDelta: _z, fallDelta: _f, ...old } = ON;
  assert.deepEqual(parseDistanceDelta(JSON.stringify({ ...old, delta: 0.1 })), { ...ON, zoneDelta: 0.1, fallDelta: 0.1 });
});

test('[critical] the reference delta\'s distance: between the two strikes around it, the call and the put averaged', () => {
  // Put 0.10 at 59,000 and 0.16 at 59,200, BTC 60,000: 0.13 falls at 59,100, 1.5% away.
  const p = [{ strike: 59_000, delta: -0.10, spot: 60_000 }, { strike: 59_200, delta: -0.16, spot: 60_000 }, { strike: 58_000, delta: -0.02, spot: 60_000 }];
  assert.ok(Math.abs(sideDistance(p, 0.13)! - 1.5) < 1e-9);
  assert.equal(sideDistance([p[0]!], 0.13), null, 'no strike on the other side of the delta');
  // Call 0.13 at 60,900 (1.5%) and put at 1.5%: 1.5; with the call alone, the call's.
  const c = [{ strike: 60_800, delta: 0.16, spot: 60_000 }, { strike: 61_000, delta: 0.10, spot: 60_000 }];
  const both = [...p.map((x) => ({ ...x, cp: 'P' as const })), ...c.map((x) => ({ ...x, cp: 'C' as const }))];
  assert.ok(Math.abs(readingDistance(both, 0.13)! - 1.5) < 1e-9);
  assert.equal(readingDistance([], 0.13), null);
});

test('[critical] when the rule is on: 29 Nov, minute by minute (0.14 delta, half hours)', () => {
  // Off through the morning (far, or near but closing in slowly); on from 11:30 (0.12 closer in the hour), and in the zone from 12:30.
  const day: [string, number, number | null, boolean][] = [
    ['07:00', 1.44, null, false], ['09:00', 1.08, 1.16, false], ['11:00', 0.92, 1.01, false],
    ['11:30', 0.85, 0.97, true], ['12:00', 0.80, 0.92, true], ['12:30', 0.77, 0.85, true], ['13:00', 0.69, 0.80, true],
  ];
  for (const [t, now, hourAgo, on] of day) assert.equal(distanceRuleOn(ON, now, hourAgo).on, on, t);
  // Each its own delta: the fall 0.10 (11:30), the zone 0.08 (12:30) -- the zone first where both hold.
  assert.deepEqual([distanceRuleOn(ON, 0.85, 0.97).by, distanceRuleOn(ON, 0.85, 0.97).delta], ['fall', 0.1]);
  assert.deepEqual([distanceRuleOn(ON, 0.77, 0.90).by, distanceRuleOn(ON, 0.77, 0.90).delta], ['zone', 0.08]);
  assert.equal(distanceRuleOn(ON, 1.3, 1.5).delta, null);
  assert.match(distanceRuleOn(ON, 0.85, 0.97).why, /0.12 closer than an hour ago/);
  assert.match(distanceRuleOn(ON, 0.77, null).why, /inside 0.50%–0.80%/);
  assert.equal(distanceRuleOn(ON, 0.45, 0.46).on, false, 'under the zone and not falling: the strategy\'s own');
  assert.equal(distanceRuleOn({ ...ON, on: false }, 0.7, 1.0).on, false, 'switched off');
  assert.equal(distanceRuleOn(ON, null, 1.0).on, false, 'no reading: the strategy\'s own');
});

test('[critical] the rule\'s deltas sell strikes further out: the fall\'s one step, the zone\'s further', () => {
  const leg = (strike: number, delta: number, sellPrice: number): Candidate => ({ cp: 'P', strike, sellPrice, pOtm: 0.9, moneyness: 'OTM', delta } as Candidate);
  const board = [leg(59_200, -0.16, 60), leg(59_000, -0.13, 45), leg(58_800, -0.10, 32), leg(58_600, -0.08, 24), leg(58_400, -0.06, 17)];
  const st = { id: 's', name: 's', enabled: true, accountId: 1, config: { ...DEFAULT_CONFIG, trigger: 'signal', strikeRule: 'delta', delta: { max: 0.13 }, legs: 'PE' } } as unknown as Strategy;
  const at = (max: number) => selectLegs({ ...st, config: { ...st.config, delta: { max } } }, board, { spot: 59_500 }).legs[0]!.strike;
  assert.equal(at(0.13), 59_000, 'the strategy\'s own');
  assert.equal(at(ON.fallDelta), 58_800, 'the fall');
  assert.equal(at(ON.zoneDelta), 58_600, 'the zone');
});

// 29 Nov 2026 20:30 IST: the 291126 expiry has settled, the 301126 is the nearest to come.
const T = Date.UTC(2026, 10, 29, 15, 0);
before(async () => {
  await optionSnapshotsSchema();
  await query('TRUNCATE option_snapshots_1m');
  // Two minutes an hour apart, BTC 60,000, the 301126 expiry (still to come) and an expired one; and puts around 0.14.
  const ins = async (at: number, expiry: string, strike: number, delta: number) => query(
    `INSERT INTO option_snapshots_1m (at, symbol, expiry, cp, strike, spot, mark, bid, ask, delta) VALUES ($1, $2, $3, 'P', $4, 60000, 10, 9, 11, $5)`,
    [at, `P-BTC-${strike}-${expiry}`, expiry, strike, delta]);
  for (const [at, near] of [[T, 59_520], [T - 3_600_000, 59_340]] as const) {
    await ins(at, '301126', near, -0.16); await ins(at, '301126', near - 200, -0.12);
    await ins(at, '291126', near, -0.5); await ins(at, '291126', near - 200, -0.4);   // an expiry gone: left out
  }
});
after(async () => { await query('TRUNCATE option_snapshots_1m'); await closePool(); });

test('[critical] read off the desk\'s minute record: the nearest expiry still to come, the newest fresh minute; once a minute', async () => {
  resetDistanceCacheForTest();
  // 0.14 halfway between 59,520 (0.16) and 59,320 (0.12): 59,420, 0.967% from 60,000.
  const now = await distanceAt(T + 30_000, 0.14);
  assert.ok(now !== null && Math.abs(now - (580 / 60_000) * 100) < 1e-6, String(now));
  assert.equal(await distanceAt(T + 10 * 60_000, 0.14), null, 'nothing fresh: no reading');
  let asked = 0;
  const read = async (ms: number, ref: number) => { asked++; return distanceAt(ms, ref); };
  const a = await distanceReadings(T + 5_000, 0.14, read);
  const b = await distanceReadings(T + 50_000, 0.14, read);
  assert.equal(asked, 2, 'the two readings asked once for the minute');
  assert.deepEqual(a, b);
  assert.ok(a.hourAgo !== null && Math.abs(a.hourAgo - (760 / 60_000) * 100) < 1e-6);
  // 0.97% now, 1.27% an hour ago: under 1.1% and 0.30 closer -- on.
  assert.equal(distanceRuleOn(ON, a.now, a.hourAgo).on, true);
});

test('[critical] the call\'s and the put\'s distance each on its own (7 Dec 2026), the rule\'s average unchanged; once a minute', async () => {
  resetDistanceCacheForTest();
  // Two hours on: calls 0.14 halfway between 60,800 (0.12) and 60,600 (0.16) = 60,700 (1.1667%); puts 59,420 (0.9667%).
  const T2 = T + 2 * 3_600_000;
  const put = (strike: number, delta: number) => query(
    `INSERT INTO option_snapshots_1m (at, symbol, expiry, cp, strike, spot, mark, bid, ask, delta) VALUES ($1, $2, '301126', 'P', $3, 60000, 10, 9, 11, $4)`,
    [T2, `P-BTC-${strike}-301126`, strike, delta]);
  const call = (strike: number, delta: number) => query(
    `INSERT INTO option_snapshots_1m (at, symbol, expiry, cp, strike, spot, mark, bid, ask, delta) VALUES ($1, $2, '301126', 'C', $3, 60000, 10, 9, 11, $4)`,
    [T2, `C-BTC-${strike}-301126`, strike, delta]);
  await put(59_520, -0.16); await put(59_320, -0.12); await call(60_600, 0.16); await call(60_800, 0.12);
  try {
    const s = await sideDistancesAt(T2 + 30_000, 0.14);
    assert.ok(s.ce !== null && Math.abs(s.ce - (700 / 60_000) * 100) < 1e-6, String(s.ce));
    assert.ok(s.pe !== null && Math.abs(s.pe - (580 / 60_000) * 100) < 1e-6, String(s.pe));
    const avg = await distanceAt(T2 + 30_000, 0.14);
    assert.ok(avg !== null && Math.abs(avg - (s.ce! + s.pe!) / 2) < 1e-9, 'the rule still reads the two averaged');
    assert.deepEqual(await sideDistancesAt(T2 + 10 * 60_000, 0.14), { ce: null, pe: null }, 'nothing fresh: no reading');
    // Only puts at a minute: the call's side is no reading, the put's still read.
    assert.deepEqual(await sideDistancesAt(T + 30_000, 0.14), { ce: null, pe: (580 / 60_000) * 100 });
    // Screens polling: one read a minute.
    const a = await sideReadings(T2 + 5_000, 0.14);
    await query('DELETE FROM option_snapshots_1m WHERE at = $1', [T2]);
    assert.deepEqual(await sideReadings(T2 + 50_000, 0.14), a, 'the same minute: the first read kept');
  } finally {
    await query('DELETE FROM option_snapshots_1m WHERE at = $1', [T2]);
    resetDistanceCacheForTest();
  }
});

test('the desk keeps the setting per account, refused in words when it will not read', async () => {
  const { TradingService } = await import('../../src/trading/service.js');
  const { MemoryTradeStore } = await import('../../src/trading/engine.js');
  const { SettingsCache } = await import('../../src/db/settings.js');
  const svc = new TradingService({ settings: await new SettingsCache().load(), store: new MemoryTradeStore() as never, notifier: null });
  assert.deepEqual(svc.distanceDeltaSetting, DISTANCE_DELTA_DEFAULT);
  assert.match((await svc.setDistanceDelta({ ...ON, zoneDelta: 2 }) as { reason: string }).reason, /0.02 to 0.5/);
  assert.deepEqual(await svc.setDistanceDelta(ON), { ok: true, distanceDelta: ON });
  assert.deepEqual(svc.distanceDeltaSetting, ON);
  await svc.setDistanceDelta(DISTANCE_DELTA_DEFAULT);
});
