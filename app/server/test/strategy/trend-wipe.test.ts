import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { TREND_GUARD_DEFAULT, keptTrendGuard, parseTrendGuard, trendGuardHours, trendGuardProblems, trendGuardWhy, type TrendGuard } from '../../src/strategy/trend-guard.js';
import { WIPE_SKIP_DEFAULT, keptWipeSkip, parseWipeSkip, wipeSkipHours, wipeSkipProblems, wipeSkipWhy, type WipeReading, type WipeSkip } from '../../src/strategy/wipe-skip.js';
import { SIGNAL_REASONS, signalReasons } from '../../src/strategy/signal-reasons.js';
import { closePool } from '../../src/db/pool.js';

/** The 4-hour trend guard and the wipe-out re-entry skip (owner, 12 Dec 2026): per account, off until set. */
const m = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3));
after(async () => { await closePool(); });

test('[critical] trend guard: off by default (3% over 4 h); refused in words; the side the trend runs at is held back', () => {
  assert.deepEqual(TREND_GUARD_DEFAULT, { on: false, pct: 3, minutes: 240 });
  const ON: TrendGuard = { ...TREND_GUARD_DEFAULT, on: true };
  assert.deepEqual(trendGuardProblems(ON), []);
  assert.match(trendGuardProblems(null).join(' '), /switch/);
  assert.match(trendGuardProblems({ ...ON, pct: 0 }).join(' '), /0.5% to 20%/);
  assert.match(trendGuardProblems({ ...ON, minutes: 30 }).join(' '), /60 to 720/);
  assert.deepEqual(parseTrendGuard(JSON.stringify(ON)), ON);
  assert.deepEqual(parseTrendGuard('{x'), TREND_GUARD_DEFAULT);
  assert.deepEqual(keptTrendGuard({ ...ON, extra: 1 } as TrendGuard), ON);
  assert.match(trendGuardWhy(ON, 'CE', 51_500, 50_000)!, /^the perp is up 3.00% over 4 h \(50,000 to 51,500\) -- the trend guard sells no call after a rise of 3% or more/);
  assert.equal(trendGuardWhy(ON, 'PE', 51_500, 50_000), null, 'a rise holds puts back not');
  assert.match(trendGuardWhy(ON, 'PE', 48_000, 50_000)!, /down 4.00% .* sells no put/);
  assert.equal(trendGuardWhy(ON, 'CE', 51_400, 50_000), null, '2.8%: under the line');
  assert.equal(trendGuardWhy(TREND_GUARD_DEFAULT, 'CE', 60_000, 50_000), null, 'off');
  assert.equal(trendGuardWhy(ON, 'CE', 51_500, null), null, 'no reading');
  assert.equal(trendGuardWhy(ON, null, 51_500, 50_000), null, 'not a sale');
  assert.ok(SIGNAL_REASONS.includes('trend-guard'));
  assert.deepEqual(signalReasons('skipped', trendGuardWhy(ON, 'CE', 51_500, 50_000)!), ['trend-guard']);
});

test('[critical] trend guard From (owner, 23 Dec 2026: "3% from 11:00"): kept, read, refused in words; holds back only from its time', () => {
  const ON: TrendGuard = { on: true, pct: 3, minutes: 240 };
  const F: TrendGuard = { ...ON, from: '11:00' };
  assert.deepEqual(trendGuardProblems(F), []);
  assert.deepEqual(parseTrendGuard(JSON.stringify(F)), F);
  assert.deepEqual(parseTrendGuard(JSON.stringify(ON)), ON, 'kept before From: all day, read as it was');
  assert.deepEqual(keptTrendGuard({ ...ON, from: '00:00' }), ON, 'midnight is all day, left out');
  for (const t of ['1100', '25:00', 11, '']) assert.match(trendGuardProblems({ ...ON, from: t }).join(' '), /From is a time/, String(t));
  assert.deepEqual(parseTrendGuard(JSON.stringify({ ...ON, from: 'x' })), TREND_GUARD_DEFAULT);
  assert.equal(trendGuardHours(ON, m('07:00')), true);
  assert.equal(trendGuardHours(F, m('10:59')), false);
  assert.equal(trendGuardHours(F, m('11:00')), true);
  assert.equal(trendGuardHours(F, m('16:15')), true);
});

test('[critical] wipe-out skip: off by default; only with the side nearly empty AND quiet volume or IV still jumping', () => {
  assert.deepEqual(WIPE_SKIP_DEFAULT, { on: false, maxOpen: 19, volRatio: 0.67, ivPts: 2.9, ivMinutes: 30, from: '07:00', to: '17:30' });
  const ON: WipeSkip = { ...WIPE_SKIP_DEFAULT, on: true };
  const R = (x: Partial<WipeReading>): WipeReading => ({ openOnSide: 10, volRatio: 1, ivNow: 0.4, ivBefore: 0.4, ...x });
  assert.deepEqual(wipeSkipProblems(ON), []);
  assert.match(wipeSkipProblems({ ...ON, maxOpen: 1.5 }).join(' '), /whole number/);
  assert.match(wipeSkipProblems({ ...ON, volRatio: 2 }).join(' '), /0.05 to 1/);
  assert.match(wipeSkipProblems({ ...ON, ivPts: 0 }).join(' '), /0.5 to 30/);
  assert.match(wipeSkipProblems({ ...ON, to: '07:00' }).join(' '), /different times/);
  assert.deepEqual(parseWipeSkip(JSON.stringify(ON)), ON);
  assert.deepEqual(parseWipeSkip(null), WIPE_SKIP_DEFAULT);
  assert.deepEqual(keptWipeSkip({ ...ON, x: 1 } as WipeSkip), ON);
  assert.equal(wipeSkipHours(ON, m('06:59')), false);
  assert.equal(wipeSkipHours(ON, m('17:29')), true);
  assert.match(wipeSkipWhy(ON, 'CE', R({ openOnSide: 12, volRatio: 0.6 }), m('08:00'))!, /^wipe-out skip: only 12 CE open \(19 or fewer\) and volume over the last 15 minutes is 0.60× .* no call sold/);
  assert.match(wipeSkipWhy(ON, 'PE', R({ openOnSide: 0, ivNow: 0.45, ivBefore: 0.41 }), m('14:00'))!, /ATM IV is up 4.0 pts over 30 min .* no put sold/);
  assert.equal(wipeSkipWhy(ON, 'CE', R({ openOnSide: 20, volRatio: 0.5 }), m('08:00')), null, 'side not empty');
  assert.equal(wipeSkipWhy(ON, 'CE', R({ openOnSide: 5 }), m('08:00')), null, 'normal market');
  assert.equal(wipeSkipWhy(ON, 'CE', R({ openOnSide: 5, volRatio: null, ivNow: null }), m('08:00')), null, 'no readings');
  assert.equal(wipeSkipWhy(ON, 'CE', R({ openOnSide: 5, volRatio: 0.5 }), m('18:00')), null, 'outside the hours');
  assert.equal(wipeSkipWhy(WIPE_SKIP_DEFAULT, 'CE', R({ openOnSide: 5, volRatio: 0.5 }), m('08:00')), null, 'off');
  assert.deepEqual(signalReasons('skipped', wipeSkipWhy(ON, 'CE', R({ openOnSide: 1, volRatio: 0.5 }), m('08:00'))!), ['wipe-skip']);
});

test('the desk keeps both per account, refused in words when they will not read', async () => {
  const { TradingService } = await import('../../src/trading/service.js');
  const { MemoryTradeStore } = await import('../../src/trading/engine.js');
  const { SettingsCache } = await import('../../src/db/settings.js');
  const svc = new TradingService({ settings: await new SettingsCache().load(), store: new MemoryTradeStore() as never, notifier: null });
  assert.deepEqual(svc.trendGuardSetting, TREND_GUARD_DEFAULT);
  assert.match((await svc.setTrendGuard({ ...TREND_GUARD_DEFAULT, pct: 99 }) as { reason: string }).reason, /0.5% to 20%/);
  assert.deepEqual(await svc.setTrendGuard({ ...TREND_GUARD_DEFAULT, on: true }), { ok: true, trendGuard: { ...TREND_GUARD_DEFAULT, on: true } });
  await svc.setTrendGuard(TREND_GUARD_DEFAULT);
  assert.deepEqual(svc.wipeSkipSetting, WIPE_SKIP_DEFAULT);
  assert.match((await svc.setWipeSkip({ ...WIPE_SKIP_DEFAULT, from: 'x' }) as { reason: string }).reason, /HH:MM/);
  assert.deepEqual(await svc.setWipeSkip({ ...WIPE_SKIP_DEFAULT, on: true }), { ok: true, wipeSkip: { ...WIPE_SKIP_DEFAULT, on: true } });
  await svc.setWipeSkip(WIPE_SKIP_DEFAULT);
});
