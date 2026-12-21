import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { closePool, query } from '../../src/db/pool.js';
import { busiest, replayDay, replayLotDays, resetLotDaysForTest } from '../../src/report/lot-days.js';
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
