import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BTC_LEVEL_DELTA_DEFAULT, belowHigh, btcHighAt, btcLevelAt, btcLevelDeltaProblems, btcLevelPick, btcSessionAt, highDaysNeeded, keptBtcLevelDelta,
  parseBtcLevelDelta, resetBtcHighCacheForTest, sessionCovers, type BtcLevelDelta,
} from '../../src/strategy/btc-level-delta.js';
import { closePool, query } from '../../src/db/pool.js';

/**
 * The BTC-level delta (owner, 11 Dec 2026; by the fall from BTC's 30-day high since 13 Dec): the delta of a new sale read
 * from a table of "% below the high" rows by time sessions, per account; a blank cell keeps the strategy's own. Off until
 * set, with the owner's 13 Dec table offered.
 */
const ON: BtcLevelDelta = { ...BTC_LEVEL_DELTA_DEFAULT, on: true };
const m = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3));
after(async () => { await closePool(); });

test('[critical] off by default with the owner\'s 13 Dec table; refused in words: window, rows from 0 rising, session limits', () => {
  assert.equal(BTC_LEVEL_DELTA_DEFAULT.on, false);
  assert.equal(BTC_LEVEL_DELTA_DEFAULT.windowDays, 30);
  assert.deepEqual(BTC_LEVEL_DELTA_DEFAULT.sessions, [{ from: '07:00', to: '13:00' }, { from: '13:00', to: '17:30' }]);
  assert.deepEqual(BTC_LEVEL_DELTA_DEFAULT.levels.map((l) => [l.from, ...l.deltas]),
    [[0, 0.13, 0.11], [17.5, 0.12, 0.1], [25, 0.11, 0.09], [32, 0.09, 0.08], [40, 0.08, 0.07]]);
  assert.deepEqual(btcLevelDeltaProblems(ON), []);
  assert.match(btcLevelDeltaProblems(null).join(' '), /switch/);
  assert.match(btcLevelDeltaProblems({ ...ON, lowerOnly: 'no' }).join(' '), /Lower only/);
  for (const w of [14, 61, 30.5, undefined]) assert.match(btcLevelDeltaProblems({ ...ON, windowDays: w }).join(' '), /15 to 60 days/, `window ${w}`);
  assert.deepEqual(btcLevelDeltaProblems({ ...ON, windowDays: 45 }), []);
  assert.match(btcLevelDeltaProblems({ ...ON, sessions: [] }).join(' '), /1 to 4 time sessions/);
  assert.match(btcLevelDeltaProblems({ ...ON, sessions: [{ from: '7:00', to: '13:00' }, ON.sessions[1]] }).join(' '), /HH:MM/);
  assert.match(btcLevelDeltaProblems({ ...ON, sessions: [{ from: '13:00', to: '13:00' }, ON.sessions[1]] }).join(' '), /different times/);
  assert.match(btcLevelDeltaProblems({ ...ON, levels: [{ from: 5, deltas: [0.1, 0.1] }] }).join(' '), /first row starts at 0%/);
  assert.match(btcLevelDeltaProblems({ ...ON, levels: [{ from: 0, deltas: [0.1, 0.1] }, { from: 101, deltas: [0.1, 0.1] }] }).join(' '), /0 to 100/);
  assert.match(btcLevelDeltaProblems({ ...ON, levels: [{ from: 0, deltas: [0.1, 0.1] }, { from: 20, deltas: [0.1, 0.1] }, { from: 20, deltas: [0.1, 0.1] }] }).join(' '), /above the row before/);
  assert.match(btcLevelDeltaProblems({ ...ON, levels: [{ from: 0, deltas: [0.1] }] }).join(' '), /one delta for each session/);
  // The owner's limits: morning 0.08–0.13, afternoon (a session starting 13:00–17:30) 0.07–0.11; blank is kept.
  assert.match(btcLevelDeltaProblems({ ...ON, levels: [{ from: 0, deltas: [0.14, null] }] }).join(' '), /session 1 \(07:00–13:00\): a delta is 0.08 to 0.13/);
  assert.match(btcLevelDeltaProblems({ ...ON, levels: [{ from: 0, deltas: [0.07, null] }] }).join(' '), /0.08 to 0.13/);
  assert.match(btcLevelDeltaProblems({ ...ON, levels: [{ from: 0, deltas: [null, 0.12] }] }).join(' '), /session 2 \(13:00–17:30\): a delta is 0.07 to 0.11/);
  assert.match(btcLevelDeltaProblems({ ...ON, levels: [{ from: 0, deltas: [null, 0.06] }] }).join(' '), /0.07 to 0.11/);
  assert.deepEqual(btcLevelDeltaProblems({ ...ON, levels: [{ from: 0, deltas: [0.08, 0.07] }, { from: 10, deltas: [0.13, 0.11] }] }), [], 'the edges are in');
  assert.deepEqual(btcLevelDeltaProblems({ ...ON, levels: [{ from: 0, deltas: [null, null] }] }), [], 'a blank cell is kept');
  // The 11 Dec price table no longer reads: off, with the owner's table.
  const old = { on: true, lowerOnly: false, sessions: [{ from: '17:30', to: '13:00' }, { from: '13:00', to: '17:30' }], levels: [{ from: 0, deltas: [0.07, 0.05] }, { from: 60_000, deltas: [0.13, 0.09] }] };
  assert.deepEqual(parseBtcLevelDelta(JSON.stringify(old)), BTC_LEVEL_DELTA_DEFAULT);
  assert.deepEqual(parseBtcLevelDelta(JSON.stringify(ON)), ON);
  assert.deepEqual(parseBtcLevelDelta('{nope'), BTC_LEVEL_DELTA_DEFAULT);
  assert.deepEqual(parseBtcLevelDelta(null), BTC_LEVEL_DELTA_DEFAULT);
  assert.deepEqual(keptBtcLevelDelta({ ...ON, extra: 1 } as BtcLevelDelta), ON, 'only its own fields kept');
});

test('[critical] sessions; the fall from the high; the row is the highest the fall is at or over, edges included', () => {
  const am = ON.sessions[0]!, pm = ON.sessions[1]!;
  assert.equal(sessionCovers(am, m('07:00')), true);
  assert.equal(sessionCovers(am, m('06:59')), false);
  assert.equal(sessionCovers(am, m('13:00')), false);
  assert.equal(sessionCovers(pm, m('13:00')), true);
  assert.equal(sessionCovers(pm, m('17:29')), true);
  assert.equal(sessionCovers(pm, m('17:30')), false);
  assert.equal(sessionCovers({ from: '17:30', to: '07:00' }, m('02:00')), true, 'over midnight');
  assert.equal(btcSessionAt(ON, m('12:59')), 0);
  assert.equal(btcSessionAt(ON, m('14:00')), 1);
  assert.equal(btcSessionAt(ON, m('18:00')), null);
  assert.equal(belowHigh(75_000, 100_000), 25);
  assert.equal(belowHigh(101_000, 100_000), 0, 'over the high: 0');
  const row = (btc: number) => ON.levels[btcLevelAt(ON, belowHigh(btc, 100_000))!]!.from;
  assert.deepEqual([row(100_000), row(82_501), row(82_500), row(75_000), row(68_000), row(68_001), row(60_000), row(30_000)], [0, 0, 17.5, 25, 32, 25, 40, 40]);
  assert.equal(btcLevelAt({ ...ON, levels: [{ from: 0, deltas: [0.1, 0.1] }] }, 0), 0);
});

test('[critical] the pick: 47,944 under a 70,304 high is the 25% row; no high, off, no price, no session keep the strategy\'s own; lower only', () => {
  const am = btcLevelPick(ON, 47_944, 70_304, m('09:00'), 0.11);
  assert.equal(am.delta, 0.11);
  assert.equal(ON.levels[am.level!]!.from, 25);
  assert.equal(Math.round(am.below! * 10) / 10, 31.8);
  assert.equal(am.why, '31.8% below 30-day high (70,304), row 25%, 07:00–13:00 → delta 0.11');
  assert.equal(btcLevelPick(ON, 47_944, 70_304, m('14:00'), 0.09).delta, 0.09);
  assert.equal(btcLevelPick(ON, 69_000, 70_304, m('09:00'), 0.11).delta, 0.13, 'set: above the strategy\'s own too');
  const gap = btcLevelPick(ON, 47_944, null, m('09:00'), 0.11);
  assert.equal(gap.delta, null);
  assert.match(gap.why, /30-day high unavailable: the strategy's own/);
  assert.match(btcLevelPick({ ...ON, windowDays: 45 }, 47_944, null, m('09:00'), 0.11).why, /45-day high unavailable/);
  assert.equal(btcLevelPick({ ...ON, on: false }, 47_944, 70_304, m('09:00'), 0.11).delta, null);
  assert.equal(btcLevelPick(ON, null, 70_304, m('09:00'), 0.11).delta, null);
  assert.match(btcLevelPick(ON, 47_944, 70_304, m('18:00'), 0.11).why, /no session now/);
  const blank: BtcLevelDelta = { ...ON, levels: [{ from: 0, deltas: [null, 0.1] }] };
  assert.equal(btcLevelPick(blank, 47_944, 70_304, m('09:00'), 0.11).delta, null);
  assert.match(btcLevelPick(blank, 47_944, 70_304, m('09:00'), 0.11).why, /blank/);
  const low: BtcLevelDelta = { ...ON, lowerOnly: true };
  assert.equal(btcLevelPick(low, 69_000, 70_304, m('09:00'), 0.12).delta, null, 'lower only: 0.13 is not under 0.12');
  assert.match(btcLevelPick(low, 69_000, 70_304, m('09:00'), 0.12).why, /lower only/);
  assert.equal(btcLevelPick(low, 47_944, 70_304, m('09:00'), 0.12).delta, 0.11);
});

test('[critical] the high is read from the perp record; under 5/6 of the window\'s days on record it is unavailable', async () => {
  const { flowSchema } = await import('../../src/market/flow.js');
  await flowSchema();
  // A quiet stretch far in the past, so the desk's own rows are not in the window.
  const NOW = Date.UTC(2001, 0, 31, 6);
  const day = 86_400_000;
  await query('DELETE FROM perp_snapshots WHERE at > $1 AND at <= $2', [NOW - 60 * day, NOW]);
  try {
    assert.equal(highDaysNeeded(30), 25);
    for (let k = 0; k < 24; k++) await query('INSERT INTO perp_snapshots (at, spot) VALUES ($1, $2)', [NOW - k * day - 3_600_000, k === 10 ? 70_304 : 60_000]);
    resetBtcHighCacheForTest();
    assert.deepEqual(await btcHighAt(NOW, 30), { high: null, days: 24, windowDays: 30 }, '24 of 30 days: unavailable');
    await query('INSERT INTO perp_snapshots (at, spot) VALUES ($1, $2)', [NOW - 24 * day - 3_600_000, 60_000]);
    assert.equal((await btcHighAt(NOW, 30)).high, null, 'read once per 10 minutes');
    resetBtcHighCacheForTest();
    assert.deepEqual(await btcHighAt(NOW, 30), { high: 70_304, days: 25, windowDays: 30 });
    resetBtcHighCacheForTest();
    assert.equal((await btcHighAt(NOW, 15)).high, 70_304, '15 days: the 10th day back is in');
    assert.equal((await btcHighAt(NOW - 15 * day, 15)).high, null, 'too few days that far back (10 of 15)');
  } finally {
    await query('DELETE FROM perp_snapshots WHERE at > $1 AND at <= $2', [NOW - 60 * day, NOW]);
    resetBtcHighCacheForTest();
  }
});

test('the desk keeps the setting per account, refused in words when it will not read', async () => {
  const { TradingService } = await import('../../src/trading/service.js');
  const { MemoryTradeStore } = await import('../../src/trading/engine.js');
  const { SettingsCache } = await import('../../src/db/settings.js');
  const svc = new TradingService({ settings: await new SettingsCache().load(), store: new MemoryTradeStore() as never, notifier: null });
  assert.deepEqual(svc.btcLevelDeltaSetting, BTC_LEVEL_DELTA_DEFAULT);
  assert.match((await svc.setBtcLevelDelta({ ...ON, levels: [] }) as { reason: string }).reason, /1 to 20 rows/);
  assert.deepEqual(await svc.setBtcLevelDelta(ON), { ok: true, btcLevelDelta: ON });
  assert.deepEqual(svc.btcLevelDeltaSetting, ON);
  await svc.setBtcLevelDelta(BTC_LEVEL_DELTA_DEFAULT);
});
