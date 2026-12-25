import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { closePool, query } from '../../src/db/pool.js';
import { burstLots, burstSales, busiest, replayDay, replayLotDays, resetLotDaysForTest } from '../../src/report/lot-days.js';
import { replaySchema, saveReplayDay } from '../../src/replay/store.js';
import { fundsRequiredPerContract } from '../../src/trading/margin.js';
import { initTradingService, tradingService } from '../../src/trading/service.js';

/** The Lots menu's days (owner, 21 Dec 2026): the busiest moment's margin and the day's net, at one lot a sale. */
before(async () => { await initTradingService(); });
after(async () => { tradingService().stop(); await closePool(); });
const near = (a: number, b: number, why?: string) => assert.ok(Math.abs(a - b) < 1e-6, `${why ?? ''} ${a} vs ${b}`);
const ist = (day: string, t: string) => Date.parse(`${day}T${t}:00+05:30`);

test('[critical] the busiest moment: what is open at once, a close giving its margin back before a sale of the same moment', () => {
  assert.deepEqual(busiest([]), { usd: 0, at: null, open: 0 });
  assert.deepEqual(busiest([{ from: 1, until: 5, usd: 10 }, { from: 3, until: 9, usd: 20 }, { from: 5, until: 6, usd: 15 }]), { usd: 35, at: 5, open: 2 });
  assert.deepEqual(busiest([{ from: 4, until: 4, usd: 10 }]), { usd: 0, at: null, open: 0 }, 'opened and closed at once holds nothing');
});

test('[critical] a replayed day: divided by its lots; a contract keeps its first sale\'s leverage while it is open', () => {
  const lev = { on: true, rows: [{ from: 40, leverage: 100 }], below: 200 };
  const day = '2026-12-10';
  const t = (from: string, until: string, entry: number, net_inr: number, strike = 80_000) => ({ side: 'PE', strike, lots: 2, entry_at: ist(day, from), exit_at: ist(day, until), entry, net_inr });
  const m = (premium: number, leverage: number) => fundsRequiredPerContract({ spot: 80_000, premium, leverage });
  const d = replayDay(day, lev, [t('09:00', '12:00', 50, 85), t('10:00', '11:00', 20, -340), t('13:00', '14:00', 20, 85)])!;
  assert.equal(d.lots, 2);
  near(d.net1Usd!, -1, 'the net at one lot: -170 rupees at 2 lots');
  // 10:00: the second sale on the same contract goes at the first one's 100x, not its own price's 200x.
  near(d.peak1Usd, m(50, 100) + m(20, 100));
  assert.equal(d.peakAt, ist(day, '10:00'));
  assert.equal(replayDay(day, lev, []), null);
});

test('[critical] 22 Dec 2026: every sale\'s margin at BTC now, not the strike; kept at 1 to 5 lots', () => {
  const lev = { on: false, rows: [], below: 200 };
  const day = '2026-12-10';
  const tr = [{ side: 'PE', strike: 60_000, lots: 1, entry_at: ist(day, '09:00'), exit_at: ist(day, '10:00'), entry: 30, net_inr: 85 }];
  const at60 = replayDay(day, lev, tr)!, at45 = replayDay(day, lev, tr, { spot: 45_000 })!;
  near(at60.peak1Usd, fundsRequiredPerContract({ spot: 60_000, premium: 30, leverage: 200 }));
  near(at45.peak1Usd, fundsRequiredPerContract({ spot: 45_000, premium: 30, leverage: 200 }));
  assert.ok(at45.peak1Usd < at60.peak1Usd * 0.8, 'BTC a quarter lower: a quarter less margin');
  assert.equal(at45.peaks.length, 5);
  near(at45.peaks[2]!.usd, at45.peak1Usd * 3); near(at45.nets[4]!, 5);
  assert.equal(at45.burst, null, 'no rule asked');
});

test('[critical] 22 Dec 2026: the sell burst lots -- the 3rd PE in 2 min before 13:00 and after at 2 lots; at 2 lots and more nothing more; another side, after 13:00 or a day not picked, not raised', () => {
  const lev = { on: false, rows: [], below: 200 };
  const day = '2026-12-21'; // a Monday
  const rule = { on: true, count: 3, minutes: 2, lots: 2, until: '13:00', days: ['mon'] as ('mon')[] };
  const t = (side: string, hhmm: string, net_inr = 85) => ({ side, strike: 45_000, lots: 1, entry_at: ist(day, hhmm), exit_at: ist(day, '15:00'), entry: 20, net_inr });
  const tr = [t('PE', '10:00'), t('PE', '10:01'), t('CE', '10:01'), t('PE', '10:01'), t('PE', '10:01'), t('PE', '13:00'), t('PE', '13:00'), t('PE', '13:01')];
  const raised = burstSales(tr, { days: rule.days, hours: { count: 3, minutes: 2, lots: 2, until: 780, pm: null } });
  assert.deepEqual(raised, [false, false, false, true, true, false, false, false], 'the 3rd and 4th PE before 13:00; the CE and from 13:00 not');
  assert.deepEqual(burstSales(tr, { days: ['tue'], hours: { count: 3, minutes: 2, lots: 2, until: 780, pm: null } }), tr.map(() => false), 'Monday not picked');
  // The afternoon window (22 Dec 2026): 13:01 is the 3rd PE in 2 min (13:00, 13:00, 13:01) and within 13:00-14:00; the 13:00 two are only 1st and 2nd.
  assert.deepEqual(burstSales(tr, { days: rule.days, hours: { count: 3, minutes: 2, lots: 2, until: 780, pm: { from: 780, until: 840, count: 3, minutes: 2, lots: 2 } } }), [false, false, false, true, true, false, false, true]);
  // Its own figures: 2 in 2 min at 3 lots from 13:00 -- the second 13:00 PE and 13:01 at 3; the morning's two at 2.
  assert.deepEqual(burstLots(tr, { days: rule.days, hours: { count: 3, minutes: 2, lots: 2, until: 780, pm: { from: 780, until: 840, count: 2, minutes: 2, lots: 3 } } }), [0, 0, 0, 2, 2, 0, 3, 3]);
  // The strong burst (25 Dec 2026): 4 in 1 min as well at 3 lots -- only the 4th PE by 10:01 (10:00, 10:01, 10:01, 10:01).
  assert.deepEqual(burstLots(tr, { days: rule.days, hours: { count: 3, minutes: 2, lots: 2, until: 780, pm: null, strong: { count: 4, minutes: 1, lots: 3 } } }), [0, 0, 0, 2, 3, 0, 0, 0]);
  const d = replayDay(day, lev, tr, { spot: 45_000, burst: rule })!;
  const lot = fundsRequiredPerContract({ spot: 45_000, premium: 20, leverage: 200 });
  assert.equal(d.burst!.sales, 2);
  near(d.peaks[0]!.usd, lot * 8); near(d.burst!.peaks[0]!.usd, lot * 10, 'two sales at 2 lots');
  near(d.burst!.nets[0]!, 10, 'net: 8 sales + 2 more lots, 1 dollar each');
  near(d.burst!.peaks[1]!.usd, d.peaks[1]!.usd, 'at 2 lots a burst adds nothing');
  near(d.burst!.peaks[2]!.usd, d.peaks[2]!.usd);
  // A replay made with the rule on keeps the raised sales at 2 lots: they are read back as one lot of the day.
  const made = tr.map((x, i) => (raised[i] ? { ...x, lots: 2, net_inr: 170 } : x));
  const back = replayDay(day, lev, made, { spot: 45_000, burst: rule, madeWith: rule })!;
  assert.equal(back.lots, 1);
  near(back.peaks[0]!.usd, d.peaks[0]!.usd); near(back.nets[0]!, d.nets[0]!);
  near(back.burst!.peaks[0]!.usd, d.burst!.peaks[0]!.usd);
});

test('[critical] replay days: the settings\' as they are now first, else the newest; one made while its day ran never', async () => {
  await replaySchema();
  const A = 990_002, days = ['2026-11-20', '2026-11-21', '2026-11-22'], now = ist('2026-11-25', '10:00');
  const lev = { on: false, rows: [], below: 200 };
  const save = (day: string, settingsHash: string, at: number, netInr: number) => saveReplayDay(
    { account: A, day, settingsHash, own: false, runId: 1, book: '10s', settingsAt: 1, replayedAt: at, note: '', engine: 'study-1', skips: null },
    [{ side: 'PE', strike: 80_000, lots: 1, entryAt: ist(day, '09:00'), entry: 30, exitAt: ist(day, '10:00'), exit: 3, netInr, chargesInr: 0, by: 'tgt', reason: '', method: null, tf: null }]);
  try {
    await save(days[0]!, 'a'.repeat(16), ist(days[0]!, '18:00'), 85); await save(days[0]!, 'b'.repeat(16), ist(days[1]!, '18:00'), 170);
    await save(days[1]!, 'b'.repeat(16), ist(days[1]!, '18:00'), 255);
    await save(days[2]!, 'a'.repeat(16), ist(days[2]!, '12:00'), 340);
    resetLotDaysForTest();
    const got = (await replayLotDays(days, [A], new Map([[A, 'a'.repeat(16)]]), () => lev, now)).get(A)!;
    assert.deepEqual(got.map((d) => [d.day, Math.round(d.net1Usd! * 100) / 100, d.old === true]), [[days[0], 1, false], [days[1], 3, true]]);
  } finally {
    await query('DELETE FROM replay_trades WHERE broker_account_id = $1', [A]);
    await query('DELETE FROM replay_days WHERE broker_account_id = $1', [A]);
    resetLotDaysForTest();
  }
});
