import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BTC_LEVEL_DELTA_DEFAULT, btcLevelAt, btcLevelDeltaProblems, btcLevelPick, btcSessionAt, keptBtcLevelDelta, parseBtcLevelDelta, sessionCovers,
  type BtcLevelDelta,
} from '../../src/strategy/btc-level-delta.js';
import { closePool } from '../../src/db/pool.js';

/**
 * The BTC-level delta (owner, 11 Dec 2026): the delta of a new sale read from a table of BTC levels by time sessions, per
 * account; a blank cell keeps the strategy's own. Off until set, with the owner's table offered.
 */
const ON: BtcLevelDelta = { ...BTC_LEVEL_DELTA_DEFAULT, on: true };
const m = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3));
after(async () => { await closePool(); });

test('[critical] the setting: off until set, with the owner\'s table; refused in words; unreadable reads as off', () => {
  assert.equal(BTC_LEVEL_DELTA_DEFAULT.on, false);
  assert.deepEqual(BTC_LEVEL_DELTA_DEFAULT.sessions, [{ from: '17:30', to: '13:00' }, { from: '13:00', to: '17:30' }]);
  assert.deepEqual(BTC_LEVEL_DELTA_DEFAULT.levels.find((l) => l.from === 60_000)?.deltas, [0.13, 0.09]);
  assert.deepEqual(btcLevelDeltaProblems(ON), []);
  assert.match(btcLevelDeltaProblems(null).join(' '), /switch/);
  assert.match(btcLevelDeltaProblems({ ...ON, lowerOnly: 'no' }).join(' '), /Lower only/);
  assert.match(btcLevelDeltaProblems({ ...ON, sessions: [] }).join(' '), /1 to 4 time sessions/);
  assert.match(btcLevelDeltaProblems({ ...ON, sessions: [{ from: '7:00', to: '13:00' }, ON.sessions[1]] }).join(' '), /HH:MM/);
  assert.match(btcLevelDeltaProblems({ ...ON, sessions: [{ from: '13:00', to: '13:00' }, ON.sessions[1]] }).join(' '), /different times/);
  assert.match(btcLevelDeltaProblems({ ...ON, levels: [{ from: 50_000, deltas: [0.1, 0.1] }, { from: 50_000, deltas: [0.1, 0.1] }] }).join(' '), /above the level before/);
  assert.match(btcLevelDeltaProblems({ ...ON, levels: [{ from: 0, deltas: [0.1] }] }).join(' '), /one delta for each session/);
  assert.match(btcLevelDeltaProblems({ ...ON, levels: [{ from: 0, deltas: [0.9, null] }] }).join(' '), /0.02 to 0.5, or blank/);
  assert.deepEqual(btcLevelDeltaProblems({ ...ON, levels: [{ from: 0, deltas: [null, 0.05] }] }), [], 'a blank cell is kept');
  assert.deepEqual(parseBtcLevelDelta(JSON.stringify(ON)), ON);
  assert.deepEqual(parseBtcLevelDelta('{nope'), BTC_LEVEL_DELTA_DEFAULT);
  assert.deepEqual(parseBtcLevelDelta(JSON.stringify({ ...ON, sessions: [] })), BTC_LEVEL_DELTA_DEFAULT);
  assert.deepEqual(parseBtcLevelDelta(null), BTC_LEVEL_DELTA_DEFAULT);
  assert.deepEqual(keptBtcLevelDelta({ ...ON, extra: 1 } as BtcLevelDelta), ON, 'only its own fields kept');
});

test('[critical] sessions run over midnight; the level is the highest BTC is at or over', () => {
  const am = ON.sessions[0]!, pm = ON.sessions[1]!;
  assert.equal(sessionCovers(am, m('07:00')), true);
  assert.equal(sessionCovers(am, m('02:00')), true, 'night entries are the morning');
  assert.equal(sessionCovers(am, m('18:00')), true);
  assert.equal(sessionCovers(am, m('13:00')), false);
  assert.equal(sessionCovers(pm, m('13:00')), true);
  assert.equal(sessionCovers(pm, m('17:29')), true);
  assert.equal(sessionCovers(pm, m('17:30')), false);
  assert.equal(btcSessionAt(ON, m('12:59')), 0);
  assert.equal(btcSessionAt(ON, m('14:00')), 1);
  assert.equal(btcSessionAt({ ...ON, sessions: [{ from: '07:00', to: '10:00' }], levels: [{ from: 0, deltas: [0.1] }] }, m('11:00')), null);
  assert.equal(ON.levels[btcLevelAt(ON, 48_000)!]!.from, 45_000);
  assert.equal(ON.levels[btcLevelAt(ON, 50_000)!]!.from, 50_000);
  assert.equal(ON.levels[btcLevelAt(ON, 120_000)!]!.from, 95_000);
  assert.equal(btcLevelAt({ ...ON, levels: [{ from: 40_000, deltas: [0.1, 0.1] }] }, 39_000), null);
});

test('[critical] the pick: the table\'s cell; blank, off, no price or no session keep the strategy\'s own; lower only', () => {
  assert.deepEqual([btcLevelPick(ON, 48_000, m('09:00'), 0.12).delta, btcLevelPick(ON, 48_000, m('14:00'), 0.09).delta], [0.07, 0.05]);
  assert.equal(btcLevelPick(ON, 82_000, m('09:00'), 0.12).delta, 0.14, 'set: above the strategy\'s own too');
  assert.match(btcLevelPick(ON, 48_000, m('09:00'), 0.12).why, /BTC 48,000 in 45,000–50,000, 17:30–13:00 → delta 0.07/);
  assert.equal(btcLevelPick({ ...ON, on: false }, 48_000, m('09:00'), 0.12).delta, null);
  assert.equal(btcLevelPick(ON, null, m('09:00'), 0.12).delta, null);
  const blank: BtcLevelDelta = { ...ON, levels: [{ from: 0, deltas: [null, 0.05] }] };
  assert.equal(btcLevelPick(blank, 48_000, m('09:00'), 0.12).delta, null);
  assert.match(btcLevelPick(blank, 48_000, m('09:00'), 0.12).why, /blank/);
  const low: BtcLevelDelta = { ...ON, lowerOnly: true };
  assert.equal(btcLevelPick(low, 82_000, m('09:00'), 0.12).delta, null, 'lower only: 0.14 is not under 0.12');
  assert.match(btcLevelPick(low, 82_000, m('09:00'), 0.12).why, /lower only/);
  assert.equal(btcLevelPick(low, 48_000, m('09:00'), 0.12).delta, 0.07);
});

test('the desk keeps the setting per account, refused in words when it will not read', async () => {
  const { TradingService } = await import('../../src/trading/service.js');
  const { MemoryTradeStore } = await import('../../src/trading/engine.js');
  const { SettingsCache } = await import('../../src/db/settings.js');
  const svc = new TradingService({ settings: await new SettingsCache().load(), store: new MemoryTradeStore() as never, notifier: null });
  assert.deepEqual(svc.btcLevelDeltaSetting, BTC_LEVEL_DELTA_DEFAULT);
  assert.match((await svc.setBtcLevelDelta({ ...ON, levels: [] }) as { reason: string }).reason, /BTC levels/);
  assert.deepEqual(await svc.setBtcLevelDelta(ON), { ok: true, btcLevelDelta: ON });
  assert.deepEqual(svc.btcLevelDeltaSetting, ON);
  await svc.setBtcLevelDelta(BTC_LEVEL_DELTA_DEFAULT);
});
