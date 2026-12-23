import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Replay speed (owner, 23 Dec 2026: "A + B + C"): the replay day process's file cache of market reads (day-cache.ts) and
 * the two daily series the worker keeps (series.ts). What matters: the replay gets exactly the rows the database would
 * give, the live desk is never served from a file, and a day still running is never kept.
 */

const { closePool, query, rows } = await import('../../src/db/pool.js');
const DC = await import('../../src/replay/engine/day-cache.js');
const SE = await import('../../src/replay/engine/series.js');
const { replaySchema } = await import('../../src/replay/store.js');
const W = await import('../../src/replay/worker.js');
const { optionSnapshotsSchema } = await import('../../src/market/option-snapshots.js');
const { quotes10sSchema } = await import('../../src/market/quotes-10s.js');

await replaySchema();
await optionSnapshotsSchema();
await quotes10sSchema();
await query('CREATE TABLE IF NOT EXISTS dc_probe (at BIGINT PRIMARY KEY, v DOUBLE PRECISION)');

after(async () => { await closePool(); });

const H = 3_600_000, DAY = 86_400_000;
const NOW = Date.parse('2026-12-23T07:00:00Z');
const SQL = 'SELECT at, v FROM dc_probe WHERE at >= $1 AND at <= $2 ORDER BY at';
const files = (dir: string) => readdirSync(dir).flatMap((s) => readdirSync(join(dir, s)).map((n) => join(dir, s, n)));
const reset = async (vals: [number, number][]) => {
  await query('DELETE FROM dc_probe');
  for (const [at, v] of vals) await query('INSERT INTO dc_probe (at, v) VALUES ($1, $2)', [at, v]);
};

test('[critical] without REPLAY_CACHE_DIR every read goes to the database (the live API never sets it)', async () => {
  delete process.env.REPLAY_CACHE_DIR;
  await reset([[1, 1.5]]);
  assert.deepEqual(await DC.marketRows(SQL, [0, 10], 10, NOW), [{ at: 1, v: 1.5 }]);
  await query('UPDATE dc_probe SET v = 2.5');
  assert.deepEqual(await DC.marketRows(SQL, [0, 10], 10, NOW), [{ at: 1, v: 2.5 }]);
});

test('[critical] a settled read is kept and given back exactly; other values miss; a running span is never kept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dc-'));
  process.env.REPLAY_CACHE_DIR = dir;
  try {
    await reset([[1, 0.1 + 0.2], [2, 1e-17], [3, -4.25]]);
    const until = NOW - DC.SETTLED_MS;
    const first = await DC.marketRows(SQL, [0, 10], until, NOW);
    assert.deepEqual(first, await rows(SQL, [0, 10]));
    assert.equal(files(dir).length, 1);
    // Changed in the database: a kept read gives back what it kept, to the last bit.
    await query('UPDATE dc_probe SET v = 9');
    const again = await DC.marketRows<{ at: number; v: number }>(SQL, [0, 10], until, NOW);
    assert.deepEqual(again, first);
    assert.equal(again[0]!.v, 0.1 + 0.2);
    // Other values: another read, its own file.
    assert.deepEqual(await DC.marketRows(SQL, [0, 2], until, NOW), [{ at: 1, v: 9 }, { at: 2, v: 9 }]);
    assert.equal(files(dir).length, 2);
    // Not settled yet (the last moment less than SETTLED_MS ago): read each time, never kept.
    const live = NOW - DC.SETTLED_MS + 1;
    assert.deepEqual(await DC.marketRows(SQL, [0, 3], live, NOW), [{ at: 1, v: 9 }, { at: 2, v: 9 }, { at: 3, v: 9 }]);
    await query('UPDATE dc_probe SET v = 7');
    assert.deepEqual((await DC.marketRows<{ v: number }>(SQL, [0, 3], live, NOW)).map((r) => r.v), [7, 7, 7]);
    assert.equal(files(dir).length, 2);
  } finally { delete process.env.REPLAY_CACHE_DIR; }
});

test('[critical] a broken or expired file is read again from the database, never an error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dc-'));
  process.env.REPLAY_CACHE_DIR = dir;
  try {
    await reset([[1, 1]]);
    const until = NOW - DAY;
    await DC.marketRows(SQL, [0, 10], until, NOW);
    const [f] = files(dir);
    writeFileSync(f!, 'not a cache file');
    await query('UPDATE dc_probe SET v = 2');
    assert.deepEqual(await DC.marketRows(SQL, [0, 10], until, NOW), [{ at: 1, v: 2 }]);
    // Rewritten by that read: served from it now.
    await query('UPDATE dc_probe SET v = 3');
    assert.deepEqual(await DC.marketRows(SQL, [0, 10], until, NOW), [{ at: 1, v: 2 }]);
    // Older than REPLAY_CACHE_MAX_DAYS (14): read again.
    const old = (NOW - 15 * DAY) / 1000;
    utimesSync(f!, old, old);
    assert.deepEqual(await DC.marketRows(SQL, [0, 10], until, NOW), [{ at: 1, v: 3 }]);
  } finally { delete process.env.REPLAY_CACHE_DIR; }
});

test('pruneDayCache keeps the folder under its size, oldest first, and drops dead temp files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dc-'));
  const now = Date.now();
  const put = (name: string, bytes: number, ageMs: number) => {
    const sub = join(dir, name.slice(0, 2));
    mkdirSync(sub, { recursive: true });
    const f = join(sub, name); writeFileSync(f, Buffer.alloc(bytes)); const t = (now - ageMs) / 1000; utimesSync(f, t, t);
  };
  process.env.REPLAY_CACHE_MAX_GB = String(2500 / 2 ** 30);
  try {
    put('aa1.v8z', 1000, 3 * H);
    put('bb1.v8z', 1000, 2 * H);
    put('cc1.v8z', 1000, 1 * H);
    put('dd1.v8z.9.tmp', 10, 2 * H);
    put('dd2.v8z.9.tmp', 10, 60_000);   // still being written: kept
    const r = DC.pruneDayCache(dir, now);
    assert.equal(r.files, 2);
    assert.equal(r.bytes, 2000);
    assert.deepEqual(files(dir).map((f) => f.slice(dir.length + 4)).sort(), ['bb1.v8z', 'cc1.v8z', 'dd2.v8z.9.tmp']);
  } finally { delete process.env.REPLAY_CACHE_MAX_GB; }
});

// ---- series ----

const day = '2026-12-20';
const { start, end } = SE.spanOfDay(day);
const sym = (cp: string, k: number) => `${cp}-BTC-${k}-201226`;
async function board() {
  await query('DELETE FROM option_snapshots_1m');
  await query('DELETE FROM option_quotes_10s');
  await query('DELETE FROM replay_series');
  await query('DELETE FROM replay_series_days');
  const put = (at: number, cp: string, k: number, delta: number, iv: number) => query(
    `INSERT INTO option_snapshots_1m (at, symbol, expiry, cp, strike, spot, mark_iv, delta) VALUES ($1, $2, '201226', $3, $4, 88000, $5, $6)`,
    [at, sym(cp, k), cp, k, iv, delta]);
  // Three minutes a session day, in the day before, the day, and past its end (the tail), a few strikes each.
  for (const t of [start - 2 * 60_000, start, start + 60_000, end - 60_000, end, end + 5 * 60_000, end + 30 * 60_000]) {
    await put(t, 'C', 87000, 0.62, 0.41 + t % 7 / 100);
    await put(t, 'C', 88000, 0.51, 0.4 + t % 3 / 100);   // nearest 0.5: the one read
    await put(t, 'C', 89000, 0.36, 0.39);
    await put(t, 'P', 88000, -0.49, 0.9);                  // a put: never read
    await put(t, 'C', 90000, 0.2, 0.5);                    // out of the band: never read
    for (const s of [0, 10_000]) {
      await query('INSERT INTO option_quotes_10s (at, symbol, spot) VALUES ($1, $2, $3), ($1, $4, $5)', [t + s, sym('C', 88000), 88000.5 + s / 1e4, sym('P', 88000), 88000.25]);
    }
  }
}

test('daysNeeded: the session days a span touches, the last day\'s tail counted as its own', () => {
  assert.deepEqual(SE.daysNeeded(start, end), ['2026-12-20']);
  assert.deepEqual(SE.daysNeeded(start - 1, end), ['2026-12-19', '2026-12-20']);
  // The fill covers [start, end + FILL_TAIL_MS): a read up to just under that is the day's; one up to it needs the next.
  assert.deepEqual(SE.daysNeeded(start, end + SE.FILL_TAIL_MS - 1), ['2026-12-20']);
  assert.deepEqual(SE.daysNeeded(start, end + SE.FILL_TAIL_MS), ['2026-12-20', '2026-12-21']);
  assert.equal(SE.seriesDayOf(end - 1), '2026-12-20');
  assert.equal(SE.seriesDayOf(end), '2026-12-21');
});

test('[critical] a filled series gives exactly what the replay\'s own statement gives; not filled, null', async () => {
  await board();
  assert.equal(await SE.seriesRows('atm_iv_1m', start, end, false, NOW), null);
  await SE.fillSeriesDay('atm_iv_1m', day, NOW);
  await SE.fillSeriesDay('spot_10s', day, NOW);
  // The statements as replay.ts / run-one.ts run them, over spans inside the day (and its tail).
  const ivSql = (open: boolean) => `SELECT DISTINCT ON (at) at, mark_iv AS iv FROM option_snapshots_1m
     WHERE at ${open ? '>' : '>='} $1 AND at <= $2 AND cp = 'C' AND mark_iv > 0 AND delta BETWEEN 0.35 AND 0.65 ORDER BY at, abs(delta - 0.5)`;
  for (const [lo, hi, open] of [[start, end, false], [start, end, true], [start + 60_000, end + 5 * 60_000, true]] as const) {
    const want = (await rows<{ at: number; iv: number }>(ivSql(open), [lo, hi])).map((r) => ({ at: Number(r.at), v: Number(r.iv) }));
    assert.ok(want.length >= 3);
    assert.deepEqual(await SE.seriesRows('atm_iv_1m', lo, hi, open, NOW), want);
    const sp = (await rows<{ at: number; px: number }>(`SELECT at, max(spot) AS px FROM option_quotes_10s WHERE at ${open ? '>' : '>='} $1 AND at <= $2 AND spot > 0 GROUP BY at ORDER BY at`, [lo, hi]))
      .map((r) => ({ at: Number(r.at), v: Number(r.px) }));
    assert.deepEqual(await SE.seriesRows('spot_10s', lo, hi, open, NOW), sp);
  }
  // A span reaching into a day not filled (the day before, past the tail): null, the statement runs instead.
  assert.equal(await SE.seriesRows('atm_iv_1m', start - 2 * 60_000, end, false, NOW), null);
  assert.equal(await SE.seriesRows('atm_iv_1m', start, end + 30 * 60_000, false, NOW), null);
  // Switched off by hand: always the statement.
  process.env.REPLAY_SERIES = '0';
  try { assert.equal(await SE.seriesRows('atm_iv_1m', start, end, false, NOW), null); } finally { delete process.env.REPLAY_SERIES; }
});

test('fillSeries: the day just over at any hour (after 15 minutes), older days only out of trading hours, a few at a time', async () => {
  await board();
  const ist = (d: string, hm: string) => Date.parse(`${d}T${hm}:00+05:30`);
  // 17:40 IST on the 20th: the 20th is over (17:30 + 15 min not yet) -> the 19th is the newest done.
  const at1740 = ist('2026-12-20', '17:40');
  let done = await SE.fillSeries(at1740, 2);
  assert.deepEqual([...new Set(done.map((d) => d.day))], ['2026-12-19', '2026-12-18', '2026-12-17']);
  // 17:50: the 20th is done now; then older ones, two more.
  done = await SE.fillSeries(ist('2026-12-20', '17:50'), 2);
  assert.deepEqual([...new Set(done.map((d) => d.day))], ['2026-12-20', '2026-12-16', '2026-12-15']);
  // Trading hours (the 21st, 11:00): the 20th is there; older ones wait.
  await query("DELETE FROM replay_series_days WHERE day < '2026-12-20'");
  done = await SE.fillSeries(ist('2026-12-21', '11:00'), 2);
  assert.deepEqual(done, []);
  const d20 = await rows<{ kind: string; rows: number }>("SELECT kind, rows FROM replay_series_days WHERE day = '2026-12-20' ORDER BY kind");
  assert.deepEqual(d20.map((r) => r.kind), ['atm_iv_1m', 'spot_10s']);
  assert.ok(d20.every((r) => r.rows > 0));
});

test('keepSeries: looks every SERIES_EVERY_MS; a failed fill pauses the next tries for SERIES_RETRY_MS, then tries again', async () => {
  let calls = 0;
  const boom = async () => { calls++; throw new Error('statement timeout'); };
  const t = Date.parse('2026-12-23T13:00:00Z');
  const err = console.error; console.error = () => {};
  try {
    assert.equal(await W.keepSeries(t, boom), 'failed');
    assert.equal(await W.keepSeries(t + 15_000, boom), 'paused');
    assert.equal(await W.keepSeries(t + W.SERIES_RETRY_MS - 1, boom), 'paused');
    assert.equal(calls, 1);
    assert.equal(await W.keepSeries(t + W.SERIES_RETRY_MS, async () => []), 'nothing');
    assert.equal(await W.keepSeries(t + W.SERIES_RETRY_MS + W.SERIES_EVERY_MS - 1, async () => []), 'paused');
    assert.equal(await W.keepSeries(t + W.SERIES_RETRY_MS + W.SERIES_EVERY_MS, async () => []), 'nothing');
  } finally { console.error = err; }
});

// Replay speed D (owner, 23 Dec 2026): a value made only from kept reads -- a replayed day's finished board -- kept too.
test('[critical] speed D: a value is kept only with the switch on and only when every read behind it was a kept read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dv-'));
  process.env.REPLAY_CACHE_DIR = dir;
  const parts = ['2026-12-20', 1, 2, 'x'];
  const value = { series: new Map([['P80000', { at: Float64Array.from([1, 2]), bid: Float64Array.from([Number.NaN, 0.1 + 0.2]) }]]), n: 3 };
  try {
    await reset([[1, 1]]);
    const until = NOW - DC.SETTLED_MS;
    // Switch off (the default): nothing kept, nothing read.
    delete process.env.REPLAY_BOARD_CACHE;
    const t0 = DC.newReadTrail();
    await DC.marketRows(SQL, [0, 10], until, NOW, t0);
    DC.keepDayValue('v', parts, value, t0);
    assert.equal(DC.keptDayValue('v', parts), null);
    assert.equal(files(dir).length, 1);
    process.env.REPLAY_BOARD_CACHE = '1';
    // A read of a running span behind it: never kept.
    const t1 = DC.newReadTrail();
    await DC.marketRows(SQL, [0, 10], until, NOW, t1);
    await DC.marketRows(SQL, [0, 11], NOW, NOW, t1);
    assert.equal(t1.kept, false);
    DC.keepDayValue('v', parts, value, t1);
    assert.equal(DC.keptDayValue('v', parts), null);
    // Every read kept: kept, and given back exactly (maps, number columns, NaN, the last bit).
    const t2 = DC.newReadTrail();
    await DC.marketRows(SQL, [0, 10], until, NOW, t2);
    assert.equal(t2.kept, true);
    assert.ok(Number.isFinite(t2.oldest));
    DC.keepDayValue('v', parts, value, t2);
    const got = DC.keptDayValue<typeof value>('v', parts);
    assert.ok(got);
    assert.deepEqual(got, value);
    assert.ok(Number.isNaN(got!.series.get('P80000')!.bid[0]!));
    assert.equal(got!.series.get('P80000')!.bid[1], 0.1 + 0.2);
    // Other parts (another day, changed code) or another name: a miss.
    assert.equal(DC.keptDayValue('v', [...parts.slice(0, 3), 'y']), null);
    assert.equal(DC.keptDayValue('w', parts), null);
    // As old as its oldest read may be: past the cache's age, made again.
    assert.equal(DC.keptDayValue('v', parts, Date.now() + 15 * DAY), null);
    // The switch off again: not read.
    delete process.env.REPLAY_BOARD_CACHE;
    assert.equal(DC.keptDayValue('v', parts), null);
  } finally { delete process.env.REPLAY_CACHE_DIR; delete process.env.REPLAY_BOARD_CACHE; }
});

test('[critical] speed D: without REPLAY_CACHE_DIR nothing is kept even with the switch on (the live API)', async () => {
  delete process.env.REPLAY_CACHE_DIR;
  process.env.REPLAY_BOARD_CACHE = '1';
  try {
    const t = DC.newReadTrail();
    await DC.marketRows(SQL, [0, 10], NOW - DC.SETTLED_MS, NOW, t);
    assert.equal(t.kept, false);
    assert.equal(DC.dayValueOn(), false);
    DC.keepDayValue('v', [1], { a: 1 }, t);
    assert.equal(DC.keptDayValue('v', [1]), null);
  } finally { delete process.env.REPLAY_BOARD_CACHE; }
});
