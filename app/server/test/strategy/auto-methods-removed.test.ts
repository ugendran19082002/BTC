import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { query, rows, closePool } from '../../src/db/pool.js';
import { SettingsCache } from '../../src/db/settings.js';
import { StrategyStore } from '../../src/strategy/store.js';
import { DEFAULT_CONFIG, tfLabel } from '../../src/strategy/types.js';

/**
 * The methods' daily update, removed (owner, 19 Dec 2026). Pinned: the database step takes its settings out and nothing
 * else -- every strategy's methods, its switch and the rest of its settings as they were, and the log of changes whole.
 */
after(() => closePool());

test('[critical] the step takes the update out of each strategy and leaves its methods, its settings and the log', async () => {
  await new SettingsCache().load();
  let store = await StrategyStore.open();
  const signal = { mode: 'single', tf: '5m', tfs: ['5m'], methods: ['bos', 'breakout', 'pullback'], target: 'tp1', maxOpen: 9, action: 'sell' };
  const base = { ...DEFAULT_CONFIG, trigger: 'signal', lots: 2, signal };
  await store.save({ id: 'with', name: 'With', enabled: true, accountId: null, groupId: null, config: base as never });
  await store.save({ id: 'without', name: 'Without', enabled: false, accountId: null, groupId: null, config: base as never });
  await store.logMethodUpdate({ at: 5, strategyId: 'with', strategyName: 'With', accountId: null, source: 'daily', tf: '5m', rule: { winPct: 75, minTrades: 3, days: 7 }, from: '2026-12-01', to: '2026-12-03', before: ['bos'], after: signal.methods, records: [], note: null });
  // As the database was: the update's settings in one strategy, the skipped days in the settings, the step not yet run.
  await query(`UPDATE strategies SET config = jsonb_set(config, '{signal,autoMethods}', '{"on":true,"at":"21:00","exclude":{"on":true,"methods":["bos"]}}') WHERE id = 'with'`);
  await query(`INSERT INTO settings (key, value) VALUES ('auto_methods_skip_days', '["2026-11-04"]'), ('strike_max', '20') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  const raw = () => rows<{ id: string; enabled: boolean; config: { signal: Record<string, unknown> }; updated_at: string }>("SELECT id, enabled, config, updated_at FROM strategies WHERE id IN ('with', 'without') ORDER BY id");
  const before = await raw();
  // Read before the step has run: not there either.
  assert.equal('autoMethods' in (await store.get('with'))!.config.signal!, false);

  await query("DELETE FROM schema_migrations WHERE id = 'strategy-016-auto-methods-removed'");
  store = await StrategyStore.open();
  assert.ok(store.applied.includes('strategy-016-auto-methods-removed'));
  const now = await raw();
  for (const [i, x] of now.entries()) {
    const { autoMethods: _gone, ...rest } = before[i]!.config.signal;
    assert.deepEqual(x, { ...before[i]!, config: { ...before[i]!.config, signal: rest } });
  }
  assert.deepEqual((await store.get('with'))!.config.signal!.methods, signal.methods);
  assert.deepEqual((await rows<{ key: string }>("SELECT key FROM settings WHERE key IN ('auto_methods_skip_days', 'strike_max')")).map((r) => r.key), ['strike_max']);
  assert.deepEqual((await store.methodUpdates()).map((u) => [u.source, u.after]), [['daily', signal.methods]]);
});

test('a rule\'s time frame in a word: the chain, one, or several joined', () => {
  assert.equal(tfLabel({ mode: 'mtf', tf: '15m' } as never), 'chain');
  assert.equal(tfLabel({ mode: 'single', tf: '15m' } as never), '15m');
  assert.equal(tfLabel({ mode: 'single', tf: '15m', tfs: ['15m', '1h'] } as never), '15m+1h');
});
