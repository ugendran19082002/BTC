import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { DISTANCE_SKIP_DEFAULT, distanceSkipProblems, distanceSkipWhy, keptDistanceSkip, parseDistanceSkip, skipRowAt, type DistanceSkip } from '../../src/strategy/distance-skip.js';
import { SIGNAL_REASONS, signalReasons } from '../../src/strategy/signal-reasons.js';
import { closePool } from '../../src/db/pool.js';

/**
 * The distance skip (owner, 7 Dec 2026, "csc"): no new sale while its own side's 0.14 delta strike sits at or over the
 * session's line from BTC -- 4% to 10:00, 3.5% to 13:00, 3% to 15:00, 2.5% to the close. Off until set.
 */
const ON: DistanceSkip = { ...DISTANCE_SKIP_DEFAULT, on: true };
const m = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3));
after(async () => { await closePool(); });

test('[critical] the setting: off until set, with the replay\'s sessions; refused in words; unreadable reads as off', () => {
  assert.deepEqual(DISTANCE_SKIP_DEFAULT, {
    on: false, ref: 0.14,
    rows: [
      { from: '07:00', to: '10:00', atLeast: 4.3, under: null }, { from: '10:00', to: '13:00', atLeast: 3.5, under: null },
      { from: '13:00', to: '15:00', atLeast: 3, under: null }, { from: '15:00', to: null, atLeast: 2.5, under: null },
    ],
  });
  assert.deepEqual(distanceSkipProblems(ON), []);
  assert.match(distanceSkipProblems({ ...ON, on: 1 }).join(' '), /on or off/);
  assert.match(distanceSkipProblems({ ...ON, ref: 0.9 }).join(' '), /reference delta is 0.02 to 0.5/);
  assert.match(distanceSkipProblems({ ...ON, rows: [] }).join(' '), /1 to 8 sessions/);
  assert.match(distanceSkipProblems({ ...ON, rows: [{ from: '7:00', to: '10:00', atLeast: 4 }] }).join(' '), /starts at a time, HH:MM/);
  assert.match(distanceSkipProblems({ ...ON, rows: [{ from: '10:00', to: '09:00', atLeast: 4 }] }).join(' '), /ends after it starts/);
  assert.match(distanceSkipProblems({ ...ON, rows: [{ from: '07:00', to: '10:00', atLeast: 0.2 }] }).join(' '), /line is 0.5% to 10%/);
  assert.match(distanceSkipProblems({ ...ON, rows: [{ from: '07:00', to: '11:00', atLeast: 4 }, { from: '10:00', to: null, atLeast: 3 }] }).join(' '), /starts before the one above it ends/);
  assert.match(distanceSkipProblems({ ...ON, rows: [{ from: '07:00', to: null, atLeast: 4 }, { from: '15:00', to: null, atLeast: 3 }] }).join(' '), /Only the last session runs to the close/);
  assert.match(distanceSkipProblems(null).join(' '), /switch/);
  assert.deepEqual(parseDistanceSkip(JSON.stringify(ON)), ON);
  assert.deepEqual(parseDistanceSkip('{nope'), DISTANCE_SKIP_DEFAULT);
  assert.deepEqual(parseDistanceSkip(JSON.stringify({ ...ON, rows: [{ from: 'x', to: null, atLeast: 3 }] })), DISTANCE_SKIP_DEFAULT);
  assert.deepEqual(parseDistanceSkip(null), DISTANCE_SKIP_DEFAULT);
  // Only its own fields kept.
  assert.deepEqual(keptDistanceSkip({ ...ON, extra: 1, rows: [{ from: '07:00', to: null, atLeast: 3, note: 'x' }] } as never), { on: true, ref: 0.14, rows: [{ from: '07:00', to: null, atLeast: 3, under: null }] });
});

test('[critical] the too-close line (13 Dec 2026): saved before it existed reads as none; 0.1–5%, under the too-far line; a side nearer BTC is not sold', () => {
  // A setting kept before 13 Dec (no `under`): read as before, every session with none -- live behaviour unchanged.
  const old = { on: true, ref: 0.14, rows: [{ from: '07:00', to: '10:00', atLeast: 4.3 }, { from: '15:00', to: null, atLeast: 2.5 }] };
  const read = parseDistanceSkip(JSON.stringify(old));
  assert.deepEqual(read.rows.map((r) => r.under), [null, null]);
  assert.equal(distanceSkipWhy(read, 'CE', 0.2, m('16:00')), null, 'no too-close line: a near strike sells as before');
  const near: DistanceSkip = { ...ON, rows: ON.rows.map((r) => (r.from >= '13:00' ? { ...r, under: 0.6 } : r)) };
  assert.deepEqual(distanceSkipProblems(near), []);
  assert.match(distanceSkipProblems({ ...ON, rows: [{ from: '07:00', to: null, atLeast: 3, under: 0.05 }] }).join(' '), /too-close line is 0.1% to 5%/);
  assert.match(distanceSkipProblems({ ...ON, rows: [{ from: '07:00', to: null, atLeast: 3, under: 3 }] }).join(' '), /under its too-far line/);
  assert.match(distanceSkipProblems({ ...ON, rows: [{ from: '07:00', to: null, atLeast: 3, under: 'x' }] }).join(' '), /0.1% to 5%, or blank/);
  assert.deepEqual(parseDistanceSkip(JSON.stringify(near)), near);
  // 13 Dec 2026: the call 0.57% from BTC at 16:00 (line under 0.6%) -- skipped, said so; 0.6% exactly sells; before 13:00 no line.
  assert.equal(distanceSkipWhy(near, 'CE', 0.57, m('16:00')), 'distance skip: the CE 0.14 delta strike is 0.57% from BTC, under 0.6% (15:00–close) -- too close to sell now');
  assert.equal(distanceSkipWhy(near, 'CE', 0.6, m('16:00')), null);
  assert.equal(distanceSkipWhy(near, 'PE', 0.45, m('09:00')), null, 'the morning session has no too-close line');
  assert.match(distanceSkipWhy(near, 'PE', 2.6, m('16:00'))!, /at or over 2.5%/, 'the too-far line still holds');
  assert.equal(distanceSkipWhy({ ...near, on: false }, 'CE', 0.2, m('16:00')), null, 'off');
  assert.deepEqual(signalReasons('skipped', `#55 Pulled wall SELL | ${distanceSkipWhy(near, 'CE', 0.57, m('16:00'))} · block 2, from 1:00 PM`), ['distance-skip']);
});

test('[critical] the session the clock is in: from its start up to (not at) its end; the last to the close; none before 07:00', () => {
  assert.equal(skipRowAt(ON, m('06:59')), null);
  assert.equal(skipRowAt(ON, m('07:00'))!.atLeast, 4.3);
  assert.equal(skipRowAt(ON, m('09:59'))!.atLeast, 4.3);
  assert.equal(skipRowAt(ON, m('10:00'))!.atLeast, 3.5);
  assert.equal(skipRowAt(ON, m('13:00'))!.atLeast, 3);
  assert.equal(skipRowAt(ON, m('15:00'))!.atLeast, 2.5);
  assert.equal(skipRowAt(ON, m('23:30'))!.atLeast, 2.5);
});

test('[critical] a side at or over its session\'s line is not sold -- each side by its own distance; off, no session or no reading: sold', () => {
  // 4 Dec 2026 style: the put's strike 3.8% out at 11:00 (line 3.5%) -- skipped; the call's 2.1% -- sold.
  const why = distanceSkipWhy(ON, 'PE', 3.8, m('11:00'));
  assert.equal(why, 'distance skip: the PE 0.14 delta strike is 3.80% from BTC, at or over 3.5% (10:00–13:00) -- too far out to sell now');
  assert.equal(distanceSkipWhy(ON, 'CE', 2.1, m('11:00')), null);
  // At the line exactly: skipped (the replay's "d >= line").
  assert.notEqual(distanceSkipWhy(ON, 'CE', 3.5, m('11:00')), null);
  // The same 3.8% before 10:00 (line 4.3%, 4% until 8 Dec 2026): sold; 4.2% then is sold too, 4.3% is not; after 15:00 (2.5%) even 2.6% is skipped.
  assert.equal(distanceSkipWhy(ON, 'PE', 3.8, m('09:30')), null);
  assert.equal(distanceSkipWhy(ON, 'PE', 4.2, m('08:00')), null);
  assert.match(distanceSkipWhy(ON, 'PE', 4.3, m('08:00'))!, /at or over 4.3% \(07:00–10:00\)/);
  assert.match(distanceSkipWhy(ON, 'PE', 2.6, m('16:00'))!, /at or over 2.5% \(15:00–close\)/);
  assert.equal(distanceSkipWhy({ ...ON, on: false }, 'PE', 9, m('11:00')), null, 'off');
  assert.equal(distanceSkipWhy(ON, 'PE', 9, m('06:00')), null, 'no session');
  assert.equal(distanceSkipWhy(ON, 'PE', null, m('11:00')), null, 'no reading: sold as before');
  // Counted under its own kind on the Not taken tab, block words and all.
  assert.deepEqual(signalReasons('skipped', `#55 Pulled wall SELL | ${why} · block 2, from 1:00 PM`), ['distance-skip']);
  assert.ok((SIGNAL_REASONS as readonly string[]).includes('distance-skip'));
});

test('the desk keeps the setting per account, refused in words when it will not read', async () => {
  const { TradingService } = await import('../../src/trading/service.js');
  const { MemoryTradeStore } = await import('../../src/trading/engine.js');
  const { SettingsCache } = await import('../../src/db/settings.js');
  const svc = new TradingService({ settings: await new SettingsCache().load(), store: new MemoryTradeStore() as never, notifier: null });
  assert.deepEqual(svc.distanceSkipSetting, DISTANCE_SKIP_DEFAULT);
  assert.match((await svc.setDistanceSkip({ ...ON, rows: [{ from: '07:00', to: null, atLeast: 20 }] }) as { reason: string }).reason, /0.5% to 10%/);
  assert.deepEqual(await svc.setDistanceSkip(ON), { ok: true, distanceSkip: ON });
  assert.deepEqual(svc.distanceSkipSetting, ON);
  await svc.setDistanceSkip(DISTANCE_SKIP_DEFAULT);
  assert.deepEqual(svc.distanceSkipSetting, DISTANCE_SKIP_DEFAULT);
});
