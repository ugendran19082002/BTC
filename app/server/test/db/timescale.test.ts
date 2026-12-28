import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { closePool, query, rows } from '../../src/db/pool.js';
import { droppedByTimescale, forgetTimescaleState, isTsTable, pruneOlderThan, TS_DAY_MS, TS_TABLES } from '../../src/db/timescale.js';
import { dayWindows, indexForNew, KEEP_MS } from '../../src/db/timescale-convert.js';
import { quotes10sSchema, QUOTES_10S_KEEP_MS } from '../../src/market/quotes-10s.js';
import { OPTION_SNAPSHOT_1M_KEEP_MS, OPTION_SNAPSHOT_KEEP_MS } from '../../src/market/option-snapshots.js';

/**
 * TimescaleDB on the recorder tables (23 Dec 2026). The test database is plain PostgreSQL, so this proves the side
 * that runs until the convert: nothing changes, the old DELETE still prunes. The convert itself was proven on a
 * TimescaleDB container (writes during the swap, same answers, undo, retention, compression, desk_ro).
 */

after(() => closePool());

test('[critical] on a plain table the old DELETE still prunes', async () => {
  await quotes10sSchema();
  forgetTimescaleState();
  const now = 1_800_000_000_000;
  await query(`INSERT INTO option_quotes_10s (at, symbol, bid, held) VALUES ($1, 'OLD', 1, false), ($2, 'NEW', 1, false)`, [now - QUOTES_10S_KEEP_MS - 10 * TS_DAY_MS, now]);   // past the keep (90 days since 28 Dec 2026)
  assert.equal(await droppedByTimescale('option_quotes_10s'), false);
  await pruneOlderThan('option_quotes_10s', now - QUOTES_10S_KEEP_MS);
  const left = (await rows<{ symbol: string }>(`SELECT symbol FROM option_quotes_10s ORDER BY symbol`)).map((r) => r.symbol);
  assert.deepEqual(left, ['NEW']);
});

test('keep times are the recorders\' own, so retention drops exactly what the DELETE did', () => {
  assert.equal(KEEP_MS.option_quotes_10s, QUOTES_10S_KEEP_MS);
  assert.equal(KEEP_MS.option_snapshots, OPTION_SNAPSHOT_KEEP_MS);
  assert.equal(KEEP_MS.option_snapshots_1m, OPTION_SNAPSHOT_1M_KEEP_MS);
  assert.deepEqual(Object.keys(KEEP_MS).sort(), [...TS_TABLES].sort());
});

test('only the three recorder tables may be converted', () => {
  assert.ok(isTsTable('option_quotes_10s'));
  assert.ok(!isTsTable('trades'));
  assert.ok(!isTsTable('option_quotes_10s; DROP TABLE trades'));
});

test('the new table\'s indexes are the old ones with _ts names, and anything unexpected is refused', () => {
  assert.equal(
    indexForNew('CREATE INDEX option_quotes_10s_at ON public.option_quotes_10s USING btree (at)', 'option_quotes_10s_at', 'option_quotes_10s'),
    'CREATE INDEX option_quotes_10s_at_ts ON public.option_quotes_10s_ts USING btree (at)',
  );
  assert.equal(
    indexForNew('CREATE UNIQUE INDEX u ON public.option_snapshots USING btree (expiry, at)', 'u', 'option_snapshots'),
    'CREATE UNIQUE INDEX u_ts ON public.option_snapshots_ts USING btree (expiry, at)',
  );
  assert.throws(() => indexForNew('CREATE INDEX x ON public.other USING btree (at)', 'x', 'option_snapshots'));
});

test('day windows cover the span exactly once, cut at day boundaries', () => {
  const lo = 3 * TS_DAY_MS + 5_000;
  const hi = 5 * TS_DAY_MS + 7_000;
  const w = dayWindows(lo, hi);
  assert.deepEqual(w, [[lo, 4 * TS_DAY_MS], [4 * TS_DAY_MS, 5 * TS_DAY_MS], [5 * TS_DAY_MS, hi]]);
  assert.deepEqual(dayWindows(hi, hi), []);
});
