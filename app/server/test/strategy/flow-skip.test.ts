import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FLOW_SKIP_DEFAULT, flowReading, flowSkipHours, flowSkipProblems, flowSkipWhy, keptFlowSkip, parseFlowSkip, resetFlowSkipCacheForTest, volumeRatio,
  type FlowReading, type FlowSkip,
} from '../../src/strategy/flow-skip.js';
import { SIGNAL_REASONS, signalReasons } from '../../src/strategy/signal-reasons.js';
import { closePool, query } from '../../src/db/pool.js';

/**
 * The afternoon flow skip (owner, 11 Dec 2026, "xfv", "default on"): from 13:00 no call while funding is at or over 0.60,
 * no put while it is at or under −0.60, nothing while the last 15 minutes' volume is 2.09× the last 2 hours'.
 */
const m = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3));
const R = (x: Partial<FlowReading>): FlowReading => ({ funding: null, fundingAt: null, volRatio: null, shortBars: 15, longBars: 120, ...x });
after(async () => { await closePool(); });

test('[critical] the setting: on by default, 13:00–17:30, funding 0.60, volume 2.09×; refused in words; unreadable reads as the default', () => {
  assert.deepEqual(FLOW_SKIP_DEFAULT, { on: true, from: '13:00', to: '17:30', funding: { on: true, line: 0.6 }, volume: { on: true, ratio: 2.09 } });
  assert.deepEqual(flowSkipProblems(FLOW_SKIP_DEFAULT), []);
  assert.match(flowSkipProblems(null).join(' '), /switch/);
  assert.match(flowSkipProblems({ ...FLOW_SKIP_DEFAULT, from: '1pm' }).join(' '), /HH:MM/);
  assert.match(flowSkipProblems({ ...FLOW_SKIP_DEFAULT, to: '13:00' }).join(' '), /different times/);
  assert.match(flowSkipProblems({ ...FLOW_SKIP_DEFAULT, funding: { on: true, line: 9 } }).join(' '), /funding line is 0.05 to 5/);
  assert.match(flowSkipProblems({ ...FLOW_SKIP_DEFAULT, volume: { on: 'yes', ratio: 2 } }).join(' '), /volume check is on or off/);
  assert.match(flowSkipProblems({ ...FLOW_SKIP_DEFAULT, volume: { on: true, ratio: 1 } }).join(' '), /1.1 to 10/);
  const off: FlowSkip = { ...FLOW_SKIP_DEFAULT, on: false };
  assert.deepEqual(parseFlowSkip(JSON.stringify(off)), off, 'switched off is kept off');
  assert.deepEqual(parseFlowSkip(null), FLOW_SKIP_DEFAULT, 'never set: on');
  assert.deepEqual(parseFlowSkip('{nope'), FLOW_SKIP_DEFAULT);
  assert.deepEqual(keptFlowSkip({ ...FLOW_SKIP_DEFAULT, extra: 1 } as FlowSkip), FLOW_SKIP_DEFAULT);
});

test('[critical] the skip: funding stops the side it favours, a volume surge both; morning, off or no reading sells', () => {
  const S = FLOW_SKIP_DEFAULT;
  assert.equal(flowSkipHours(S, m('12:59')), false);
  assert.equal(flowSkipHours(S, m('13:00')), true);
  assert.equal(flowSkipHours(S, m('17:30')), false);
  assert.match(flowSkipWhy(S, 'CE', R({ funding: 0.75 }), m('14:00'))!, /^flow skip: funding 0.75 at or over 0.6 favours a rise -- no call sold \(13:00–17:30\)/);
  assert.equal(flowSkipWhy(S, 'PE', R({ funding: 0.75 }), m('14:00')), null, 'the put still sells');
  assert.match(flowSkipWhy(S, 'PE', R({ funding: -0.6 }), m('14:00'))!, /no put sold/);
  assert.equal(flowSkipWhy(S, 'CE', R({ funding: -0.6 }), m('14:00')), null);
  assert.equal(flowSkipWhy(S, 'CE', R({ funding: 0.59 }), m('14:00')), null, 'under the line');
  for (const side of ['CE', 'PE'] as const) assert.match(flowSkipWhy(S, side, R({ volRatio: 2.2 }), m('15:00'))!, /volume over the last 15 minutes 2.20× .* nothing sold/);
  assert.equal(flowSkipWhy(S, 'CE', R({ volRatio: 2.0 }), m('15:00')), null);
  assert.equal(flowSkipWhy(S, 'CE', R({ funding: 0.9, volRatio: 3 }), m('10:00')), null, 'the morning sells');
  assert.equal(flowSkipWhy({ ...S, on: false }, 'CE', R({ funding: 0.9 }), m('14:00')), null);
  assert.equal(flowSkipWhy({ ...S, funding: { on: false, line: 0.6 } }, 'CE', R({ funding: 0.9 }), m('14:00')), null, 'funding check off');
  assert.equal(flowSkipWhy({ ...S, volume: { on: false, ratio: 2.09 } }, 'CE', R({ volRatio: 3 }), m('14:00')), null, 'volume check off');
  assert.equal(flowSkipWhy(S, 'CE', R({}), m('14:00')), null, 'no reading: sells');
  assert.ok(SIGNAL_REASONS.includes('flow-skip'));
  assert.deepEqual(signalReasons('skipped', flowSkipWhy(S, 'CE', R({ funding: 0.8 }), m('14:00'))!), ['flow-skip']);
});

test('[critical] the volume ratio: finished minutes only, 15 against 120, too few of either reads as none', () => {
  const start = 1_000 * 60_000;
  const bars = Array.from({ length: 120 }, (_, i) => ({ at: start - (i + 1) * 60_000, volume: i < 15 ? 30 : 10 }));
  const r = volumeRatio([...bars, { at: start, volume: 9_999 }], start);
  assert.equal(r.shortBars, 15); assert.equal(r.longBars, 120);
  assert.ok(Math.abs(r.ratio! - 30 / ((15 * 30 + 105 * 10) / 120)) < 1e-9, 'the minute still running is not read');
  assert.equal(volumeRatio(bars.slice(0, 80), start).ratio, null, 'under 90 of the 120');
  assert.equal(volumeRatio(bars.slice(20), start).ratio, null, 'under 12 of the 15');
});

test('the reading from the desk\'s record: funding × 100 from the last snapshot, the volume ratio from the minute rows', async () => {
  const { flowSchema } = await import('../../src/market/flow.js');
  await flowSchema();
  const now = 1_700_000_000_000 + 37_000;
  const minute = Math.floor(now / 60_000) * 60_000;
  try {
    await query('INSERT INTO perp_snapshots (at, funding_rate) VALUES ($1, 0.0075) ON CONFLICT (at) DO UPDATE SET funding_rate = 0.0075', [minute - 3 * 60_000]);
    for (let i = 1; i <= 120; i++) {
      await query(`INSERT INTO trade_flow_1m (at, buy_volume, sell_volume, buy_count, sell_count, large_buy_volume, large_sell_volume)
        VALUES ($1, $2, $2, 1, 1, 0, 0) ON CONFLICT (at) DO NOTHING`, [minute - i * 60_000, i <= 15 ? 15 : 5]);
    }
    resetFlowSkipCacheForTest();
    const r = await flowReading(now);
    assert.ok(Math.abs(r.funding! - 0.75) < 1e-9);
    assert.ok(r.volRatio! > 2.09);
    resetFlowSkipCacheForTest();
    const stale = await flowReading(now + 20 * 60_000);
    assert.equal(stale.funding, null, 'a snapshot over 11 minutes old is not read');
  } finally {
    await query('DELETE FROM perp_snapshots WHERE at = $1', [minute - 3 * 60_000]);
    await query('DELETE FROM trade_flow_1m WHERE at >= $1 AND at < $2', [minute - 120 * 60_000, minute]);
    resetFlowSkipCacheForTest();
  }
});

test('the desk keeps the setting per account, refused in words when it will not read', async () => {
  const { TradingService } = await import('../../src/trading/service.js');
  const { MemoryTradeStore } = await import('../../src/trading/engine.js');
  const { SettingsCache } = await import('../../src/db/settings.js');
  const svc = new TradingService({ settings: await new SettingsCache().load(), store: new MemoryTradeStore() as never, notifier: null });
  assert.deepEqual(svc.flowSkipSetting, FLOW_SKIP_DEFAULT);
  assert.match((await svc.setFlowSkip({ ...FLOW_SKIP_DEFAULT, funding: { on: true, line: 0 } }) as { reason: string }).reason, /0.05 to 5/);
  const off = { ...FLOW_SKIP_DEFAULT, on: false };
  assert.deepEqual(await svc.setFlowSkip(off), { ok: true, flowSkip: off });
  assert.deepEqual(svc.flowSkipSetting, off);
  await svc.setFlowSkip(FLOW_SKIP_DEFAULT);
});
