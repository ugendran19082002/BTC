import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { pnlDays, pnlStats, recentMoney, stopPnlThread, usePnlThread, warmPnl } from '../../src/report/pnl-run.js';
import { clearTradesRange } from '../../src/report/trades-range.js';
import { closedNet, daysReport, tradeStats } from '../../src/trading/pnl-history.js';
import { closePool, query } from '../../src/db/pool.js';
import { initTradingService, journal, tradingService } from '../../src/trading/service.js';
import { istDate } from '../../src/strategy/schedule.js';

/**
 * The P&L reports' own thread (19 Dec 2026), on the database: the figures are, to the last digit, those worked from each
 * trade's whole plan and state, as they were until then -- in the thread and here -- and the strategies' week holds every
 * trade of the week, not the newest 5,000.
 */
const DAY = 86_400_000, NOW = Date.now();
const range = { from: istDate(NOW - 20 * DAY), to: istDate(NOW) };
const ask = (o: object = {}) => ({ ...range, account: null, spot: 45_000, strategies: null, methods: null, tfs: null, ...o });
const dayFrom = NOW - 6 * 3_600_000;

before(async () => {
  await initTradingService();
  await query('DELETE FROM trades');
  // 900 a day for twenty days, 18,000 as the live week had: calls and puts, sold and bought, won and lost, some still open,
  // one part-closed, one with no signal, one aborted with no fill.
  await query(`
    INSERT INTO trades (trade_id, symbol, phase, position, plan, state, updated_at, broker_account_id)
    SELECT 'p-' || d || '-' || i, 'P-BTC-70000-010126', 'flat', CASE WHEN i % 50 = 0 THEN -1 ELSE 0 END,
      jsonb_strip_nulls(jsonb_build_object('tradeId', 'p-' || d || '-' || i, 'action', 'sell', 'accountId', 1 + i % 4, 'strategyId', CASE WHEN i % 11 > 0 THEN 's' || i % 9 END, 'strategyName', CASE WHEN i % 11 > 0 THEN 'Strategy ' || i % 9 END,
        'signal', CASE WHEN i % 11 > 0 THEN jsonb_build_object('method', 'm' || i % 7, 'n', i % 7, 'name', 'Method ' || i % 7, 'mode', CASE WHEN i % 5 = 0 THEN 'mtf' ELSE 'single' END, 'tf', CASE WHEN i % 2 = 0 THEN '15m' ELSE '5m' END, 'dir', 1) END)),
      jsonb_build_object('tradeId', 'p-' || d || '-' || i, 'phase', 'flat', 'position', CASE WHEN i % 50 = 0 THEN -1 ELSE 0 END, 'optionSide', CASE WHEN i % 3 = 0 THEN 'CE' ELSE 'PE' END, 'contractValue', 0.001,
        'realisedPnl', 999, 'fills', CASE WHEN i % 97 = 0 THEN '[]'::jsonb ELSE jsonb_build_array(
          jsonb_build_object('ts', t - 3600000, 'role', 'entry', 'side', CASE WHEN i % 13 = 0 THEN 'buy' ELSE 'sell' END, 'size', 1 + i % 3, 'price', 20 + i % 37, 'orderId', 'a' || i),
          jsonb_build_object('ts', t, 'role', CASE WHEN i % 4 = 0 THEN 'stop_loss' ELSE 'take_profit' END, 'side', CASE WHEN i % 13 = 0 THEN 'sell' ELSE 'buy' END, 'size', 1 + i % 3, 'price', CASE WHEN i % 4 = 0 THEN 61 ELSE 3.5 END, 'orderId', 'b' || i)) END),
      t, CASE WHEN i % 10 = 0 THEN NULL ELSE (SELECT min(id) FROM broker_accounts) END
      FROM (SELECT d, i, $1::bigint - d * $2::bigint - i * 1000 - 1000 AS t FROM generate_series(0, 19) d, generate_series(1, 900) i) x`, [NOW, DAY]);
});
afterEach(async () => { await stopPnlThread(); clearTradesRange(); });
after(async () => { await query('DELETE FROM trades'); tradingService().stop(); await closePool(); });

/** As it was: every trade whole, from the journal's own read. */
const whole = () => journal().between(NOW - 30 * DAY, NOW + 1, 100_000, null, { events: false });

test('[critical] the days and the statistics are the whole trades\' own, to the last digit: in the thread, kept, and here', async () => {
  const records = await whole();
  assert.equal(records.length, 18_000);
  const days = daysReport(records, { ...range, spot: 45_000 }), stats = tradeStats(records, { ...range, spot: 45_000 });
  assert.ok(stats.overall.trades > 15_000 && stats.byOption.length === 2 && stats.byAction.length === 2 && stats.byTimeframe.length === 3);
  const trouble: string[] = [];
  for (const where of ['here', 'thread', 'thread, its days kept']) {
    if (where === 'thread') usePnlThread((m) => trouble.push(m));
    const { truncated, ...d } = await pnlDays(ask());
    assert.equal(truncated, false);
    assert.deepEqual(d, days, where);
    const s = await pnlStats(ask());
    assert.deepEqual(s.stats, stats, where);
    assert.equal(s.methodNames.get('m3'), '#3 Method 3');
    assert.equal(s.strategyNames.get('s4'), 'Strategy 4');
  }
  assert.deepEqual(trouble, []);
});

test('[critical] a filter narrows the figures and the other lists, never its own', async () => {
  const records = await whole();
  usePnlThread();
  const s = await pnlStats(ask({ strategies: ['s4'], tfs: ['chain'] }));
  const mine = records.filter((r) => r.plan.strategyId === 's4'), chain = records.filter((r) => r.plan.signal?.mode === 'mtf');
  const of = (rs: typeof records) => tradeStats(rs, { ...range, spot: 45_000 });
  assert.deepEqual(s.stats, of(mine.filter((r) => r.plan.signal?.mode === 'mtf')));
  assert.deepEqual(s.strategies, of(chain).byStrategy);
  assert.deepEqual(s.timeframes, of(mine).byTimeframe);
});

test('[critical] the strategies\' week holds every trade of the seven days, not the newest 5,000', async () => {
  const week = new Map<string, { n: number; net: number; today: number }>();
  for (const r of await whole()) {
    const c = closedNet(r, 45_000), id = r.plan.strategyId;
    if (!c || !id || c.at < NOW - 7 * DAY) continue;
    const w = week.get(id) ?? { n: 0, net: 0, today: 0 };
    w.n++; w.net += c.netUsd; if (c.at >= dayFrom) w.today++;
    week.set(id, w);
  }
  assert.ok([...week.values()].reduce((n, w) => n + w.n, 0) > 5_000);
  usePnlThread();
  const money = await recentMoney({ now: NOW, dayFrom, spot: 45_000 });
  assert.equal(money.size, week.size);
  for (const [id, w] of week) {
    assert.equal(money.get(id)!.week.n, w.n, id);
    assert.ok(Math.abs(money.get(id)!.week.net - w.net) < 1e-9, id);
    assert.equal(money.get(id)!.today.n, w.today, id);
  }
});

test('[critical] a thread that will not start: worked here, said once; read ahead only in the thread', async () => {
  const trouble: string[] = [];
  usePnlThread((m) => trouble.push(m), new URL('./no-such-worker.ts', import.meta.url));
  const d = await pnlDays(ask());
  assert.equal(d.days.length, daysReport(await whole(), { ...range, spot: 45_000 }).days.length);
  assert.ok(trouble.some((m) => m.startsWith('no P&L thread could be started')));
  await warmPnl({ now: NOW, dayFrom, ...range });
});
