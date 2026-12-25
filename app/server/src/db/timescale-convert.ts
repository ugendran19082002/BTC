import pg from 'pg';
import { config } from '../config.js';
import { OPTION_SNAPSHOT_1M_KEEP_MS, OPTION_SNAPSHOT_KEEP_MS } from '../market/option-snapshots.js';
import { QUOTES_10S_KEEP_MS } from '../market/quotes-10s.js';
import { isTsTable, TS_COMPRESS_AFTER_MS, TS_DAY_MS, TS_TABLES, type TsTable } from './timescale.js';

/**
 * The one-time convert of a recorder table to a TimescaleDB hypertable (step 3 of the plan, 23 Dec 2026), and its undo.
 * Run by hand, one table per run, inside the api container at night with every account flat:
 *
 *   node dist/db/timescale-convert.js status
 *   node dist/db/timescale-convert.js convert <table> [--compress-now]
 *   node dist/db/timescale-convert.js undo <table>
 *   node dist/db/timescale-convert.js drop-plain <table>
 *
 * Not `create_hypertable(migrate_data => true)`: that holds the table locked while it moves every row (9 minutes for
 * the 10-second table in the rehearsal), and every write the desk makes meanwhile fails at its 15-second statement
 * limit. Instead a new hypertable `<table>_ts` is built beside it, filled a day at a time while the desk keeps writing
 * to the old one, counted against it, and the names are swapped in one short transaction that first takes the last
 * minutes' rows. A writer waiting on that lock re-reads the name when it gets it, so it writes into the new table. The
 * old table stays as `<table>_plain`: `undo` swaps it back in seconds, `drop-plain` frees its disk once all is well.
 *
 * Its own connection, without the pool's 15-second limit: a day's copy of the 10-second table runs longer.
 */

export const KEEP_MS: Record<TsTable, number> = {
  option_snapshots: OPTION_SNAPSHOT_KEEP_MS,
  option_snapshots_1m: OPTION_SNAPSHOT_1M_KEEP_MS,
  option_quotes_10s: QUOTES_10S_KEEP_MS,
};
/**
 * Days this close to the keep cutoff are not compressed by hand (24 Dec 2026): the recorder's clean-up DELETEs there
 * until it sees the retention job, and compressing a day needs a lock that fights that DELETE ("deadlock detected" on
 * the first live run). The compression policy takes them later; retention drops them anyway.
 */
export const NEAR_CUTOFF_MS = 2 * TS_DAY_MS;
/** The policies' first run waits this long, so the API (which re-checks every 10 minutes) has stopped its DELETE first. */
export const POLICY_START_DELAY = '15 minutes';
/** A day whose compress is refused by a lock is tried this many times, then left to the compression policy. */
export const COMPRESS_TRIES = 4;

/** Whether a day [start, end) is compressed by hand now: older than the compress age and clear of the keep cutoff. Pure. */
export function compressNowDay(start: number, end: number, now: number, keepMs: number): boolean {
  return end <= now - TS_COMPRESS_AFTER_MS && start >= now - keepMs + NEAR_CUTOFF_MS;
}

/** A lock fight (deadlock, lock timeout) worth another try, not a real fault. Pure. */
export const isLockFight = (e: unknown): boolean => ['40P01', '55P03'].includes((e as { code?: string })?.code ?? '');

/** The first free name for the hypertable put aside by an undo. */
export function asideName(t: string, taken: (name: string) => boolean): string {
  for (let n = 1; n < 100; n++) { const name = n === 1 ? `${t}_hyper` : `${t}_hyper_${n}`; if (!taken(name)) return name; }
  throw new Error(`${t}: no free name to put the hypertable aside`);
}

/** Rows newer than this are taken inside the swap: older ones no writer touches any more (the five-minute bucket is the widest). */
export const SETTLED_MS = 15 * 60_000;

type Index = { name: string; def: string; pk: boolean };
const say = (s: string) => console.log(`${new Date().toISOString()} ${s}`);

/** The index statement for the new table: same columns, the name and table given `_ts`. Pure. */
export function indexForNew(def: string, name: string, table: string): string {
  const re = new RegExp(`^CREATE (UNIQUE )?INDEX ${name} ON (public\\.)?${table} `);
  if (!re.test(def)) throw new Error(`unexpected index definition: ${def}`);
  return def.replace(re, (_m, u) => `CREATE ${u ?? ''}INDEX ${name}_ts ON public.${table}_ts `);
}

/** The day windows to copy, oldest first: [from, to) pieces of at most a day covering [lo, hi). Pure. */
export function dayWindows(lo: number, hi: number): [number, number][] {
  const out: [number, number][] = [];
  for (let a = Math.floor(lo / TS_DAY_MS) * TS_DAY_MS; a < hi; a += TS_DAY_MS) {
    const w: [number, number] = [Math.max(a, lo), Math.min(a + TS_DAY_MS, hi)];
    if (w[0] < w[1]) out.push(w);
  }
  return out;
}

async function client(): Promise<pg.Client> {
  if (!config.databaseUrl) throw new Error('DATABASE_URL is not set');
  const c = new pg.Client({ connectionString: config.databaseUrl, application_name: 'btc-desk-timescale-convert' });
  await c.connect();
  await c.query(`SET statement_timeout = 0; SET lock_timeout = '30s'`);
  return c;
}

const one = async <T>(c: pg.Client, sql: string, p: unknown[] = []): Promise<T> => (await c.query(sql, p)).rows[0] as T;
const exists = async (c: pg.Client, t: string) => !!(await one<{ r: string | null }>(c, `SELECT to_regclass($1) AS r`, [`public.${t}`])).r;
const isHyper = async (c: pg.Client, t: string) =>
  Number((await one<{ n: string }>(c, `SELECT count(*) AS n FROM timescaledb_information.hypertables WHERE hypertable_schema = 'public' AND hypertable_name = $1`, [t])).n) > 0;
const count = async (c: pg.Client, t: string, lo: number, hi: number) =>
  Number((await one<{ n: string }>(c, `SELECT count(*) AS n FROM ${t} WHERE at >= $1 AND at < $2`, [lo, hi])).n);

async function indexesOf(c: pg.Client, t: string): Promise<Index[]> {
  const pk = await one<{ name: string } | undefined>(c,
    `SELECT conname AS name FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'p'`, [`public.${t}`]);
  const r = await c.query<{ indexname: string; indexdef: string }>(
    `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = $1 ORDER BY indexname`, [t]);
  return r.rows.map((x) => ({ name: x.indexname, def: x.indexdef, pk: x.indexname === pk?.name }));
}

async function ready(c: pg.Client): Promise<void> {
  const pre = await one<{ v: string }>(c, `SELECT current_setting('shared_preload_libraries') AS v`);
  if (!/timescaledb/.test(pre.v)) throw new Error('timescaledb is not in shared_preload_libraries: step 2 (the image switch) first');
  await c.query(`CREATE EXTENSION IF NOT EXISTS timescaledb`);
  await c.query(`CREATE OR REPLACE FUNCTION unix_ms_now() RETURNS bigint LANGUAGE sql STABLE AS 'SELECT (extract(epoch from now()) * 1000)::bigint'`);
}

async function grantReaders(c: pg.Client, t: string): Promise<void> {
  const ro = await one<{ n: string }>(c, `SELECT count(*) AS n FROM pg_roles WHERE rolname = 'desk_ro'`);
  if (Number(ro.n)) await c.query(`GRANT SELECT ON ${t} TO desk_ro`);
}

export async function convert(t: TsTable, opts: { compressNow?: boolean } = {}): Promise<void> {
  const c = await client();
  try {
    await ready(c);
    if (!(await exists(c, t))) throw new Error(`${t} does not exist`);
    if (await isHyper(c, t)) throw new Error(`${t} is already a hypertable`);
    if (await exists(c, `${t}_plain`)) throw new Error(`${t}_plain already exists: an earlier convert or undo is not cleaned up`);
    if (await exists(c, `${t}_ts`)) { say(`dropping a half-built ${t}_ts from an earlier run`); await c.query(`DROP TABLE ${t}_ts`); }
    const idx = await indexesOf(c, t);
    const pk = idx.find((i) => i.pk);
    if (!pk) throw new Error(`${t} has no primary key`);
    const pkDef = (await one<{ d: string }>(c, `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = $1 AND conrelid = $2::regclass`, [pk.name, `public.${t}`])).d;
    if (!/\bat\b/.test(pkDef)) throw new Error(`${t}'s primary key does not include at: ${pkDef}`);

    say(`${t}: building ${t}_ts (${idx.length} indexes, primary key ${pkDef})`);
    await c.query(`CREATE TABLE ${t}_ts (LIKE ${t} INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`);
    await c.query(`ALTER TABLE ${t}_ts ADD CONSTRAINT ${pk.name}_ts ${pkDef}`);
    for (const i of idx.filter((x) => !x.pk)) await c.query(indexForNew(i.def, i.name, t));
    await c.query(`SELECT create_hypertable('${t}_ts', by_range('at', ${TS_DAY_MS}), create_default_indexes => false)`);
    await c.query(`SELECT set_integer_now_func('${t}_ts', 'unix_ms_now')`);

    const settled = Date.now() - SETTLED_MS;
    const lo = Number((await one<{ m: string | null }>(c, `SELECT min(at) AS m FROM ${t}`)).m ?? settled);
    await c.query(`SET synchronous_commit = off`);
    const wins = dayWindows(lo, settled);
    let n = 0;
    for (const [k, [a, b]] of wins.entries()) {
      const s = Date.now();
      const r = await c.query(`INSERT INTO ${t}_ts SELECT * FROM ${t} WHERE at >= $1 AND at < $2`, [a, b]);
      n += r.rowCount ?? 0;
      say(`  copied ${new Date(a).toISOString().slice(0, 10)}: ${r.rowCount} rows in ${((Date.now() - s) / 1000).toFixed(1)}s (${k + 1}/${wins.length})`);
    }
    await c.query(`SET synchronous_commit = on`);

    // Counted where the old table's own clean-up cannot be taking rows away meanwhile (a day inside its keep time).
    const from = Math.max(lo, Date.now() - KEEP_MS[t] + TS_DAY_MS);
    const [was, now] = [await count(c, t, from, settled), await count(c, `${t}_ts`, from, settled)];
    say(`${t}: ${n} rows copied; check from ${new Date(from).toISOString()}: plain ${was}, new ${now}`);
    if (was !== now) { await c.query(`DROP TABLE ${t}_ts`); throw new Error(`${t}: counts differ (${was} vs ${now}); new table dropped, nothing changed`); }

    const s = Date.now();
    await c.query('BEGIN');
    try {
      await c.query(`SET LOCAL lock_timeout = '10s'`);
      await c.query(`LOCK TABLE ${t} IN EXCLUSIVE MODE`);
      const tail = await c.query(`INSERT INTO ${t}_ts SELECT * FROM ${t} WHERE at >= $1 ON CONFLICT DO NOTHING`, [settled]);
      for (const i of idx) {
        if (i.pk) await c.query(`ALTER TABLE ${t} RENAME CONSTRAINT ${i.name} TO ${i.name}_plain`);
        else await c.query(`ALTER INDEX ${i.name} RENAME TO ${i.name}_plain`);
      }
      await c.query(`ALTER TABLE ${t} RENAME TO ${t}_plain`);
      await c.query(`ALTER TABLE ${t}_ts RENAME TO ${t}`);
      for (const i of idx) {
        if (i.pk) await c.query(`ALTER TABLE ${t} RENAME CONSTRAINT ${i.name}_ts TO ${i.name}`);
        else await c.query(`ALTER INDEX ${i.name}_ts RENAME TO ${i.name}`);
      }
      await grantReaders(c, t);
      await c.query('COMMIT');
      say(`${t}: swapped in ${Date.now() - s} ms (last ${tail.rowCount} rows taken inside the lock); old table kept as ${t}_plain`);
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    }

    await c.query(`ALTER TABLE ${t} SET (timescaledb.compress, timescaledb.compress_segmentby = 'symbol', timescaledb.compress_orderby = 'at')`);
    // Compressed by hand before the policy exists, so its background job cannot be compressing the same day.
    if (opts.compressNow) await compressNow(c, t);
    const start = `now() + interval '${POLICY_START_DELAY}'`;
    await c.query(`SELECT add_compression_policy('${t}', compress_after => ${TS_COMPRESS_AFTER_MS}::bigint, if_not_exists => true, initial_start => ${start})`);
    await c.query(`SELECT add_retention_policy('${t}', drop_after => ${KEEP_MS[t]}::bigint, if_not_exists => true, initial_start => ${start})`);
    say(`${t}: compression after ${TS_COMPRESS_AFTER_MS / TS_DAY_MS} days and retention after ${KEEP_MS[t] / TS_DAY_MS} days set (first run in ${POLICY_START_DELAY})`);
  } finally {
    await c.end();
  }
}

/**
 * Compress the days older than the compress age now, one at a time, rather than wait for the policy -- but not the days
 * near the keep cutoff (`compressNowDay`), and a day refused by a lock fight is tried again, then left to the policy.
 */
async function compressNow(c: pg.Client, t: TsTable): Promise<void> {
  const s = Date.now();
  const r = await c.query<{ c: string; a: string; b: string; now: string }>(
    `SELECT format('%I.%I', chunk_schema, chunk_name) AS c, range_start_integer AS a, range_end_integer AS b, unix_ms_now() AS now
       FROM timescaledb_information.chunks
      WHERE hypertable_schema = 'public' AND hypertable_name = $1 AND NOT is_compressed ORDER BY range_start_integer`, [t]);
  let done = 0, near = 0, left = 0;
  for (const x of r.rows) {
    if (!compressNowDay(Number(x.a), Number(x.b), Number(x.now), KEEP_MS[t])) { if (Number(x.b) <= Number(x.now) - TS_COMPRESS_AFTER_MS) near++; continue; }
    for (let i = 1; ; i++) {
      try {
        await c.query(`SET lock_timeout = '5s'`);
        await c.query(`SELECT compress_chunk($1::regclass)`, [x.c]);
        done++;
        break;
      } catch (e) {
        if (/already compressed/.test((e as Error).message)) break;
        if (!isLockFight(e)) throw e;
        if (i >= COMPRESS_TRIES) { say(`${t}: ${x.c} left to the compression policy (${(e as Error).message})`); left++; break; }
        await new Promise((ok) => setTimeout(ok, 2000 * i));
      } finally {
        await c.query(`SET lock_timeout = '30s'`);
      }
    }
  }
  const size = await one<{ s: string }>(c, `SELECT pg_size_pretty(hypertable_size('${t}')) AS s`);
  say(`${t}: ${done} days compressed in ${((Date.now() - s) / 1000).toFixed(0)}s (${near} near the keep cutoff and ${left} refused by locks left to the policy); size now ${size.s}`);
}

/** Put the plain table back: the rows written since the swap go into it first, then the names swap again. */
export async function undo(t: TsTable): Promise<void> {
  const c = await client();
  try {
    if (!(await exists(c, `${t}_plain`))) throw new Error(`${t}_plain does not exist: nothing to go back to`);
    if (!(await isHyper(c, t))) throw new Error(`${t} is not a hypertable`);
    const taken = new Set((await c.query<{ n: string }>(`SELECT relname AS n FROM pg_class WHERE relname LIKE $1`, [`${t}_hyper%`])).rows.map((x) => x.n));
    const aside = asideName(t, (n) => taken.has(n));
    const plainIdx = await indexesOf(c, `${t}_plain`);
    const hyperIdx = await indexesOf(c, t);
    const since = Number((await one<{ m: string | null }>(c, `SELECT max(at) AS m FROM ${t}_plain`)).m ?? 0);
    await c.query('BEGIN');
    try {
      await c.query(`SET LOCAL lock_timeout = '10s'`);
      await c.query(`LOCK TABLE ${t} IN EXCLUSIVE MODE`);
      const back = await c.query(`INSERT INTO ${t}_plain SELECT * FROM ${t} WHERE at > $1 ON CONFLICT DO NOTHING`, [since]);
      for (const i of hyperIdx) {
        if (i.pk) await c.query(`ALTER TABLE ${t} RENAME CONSTRAINT ${i.name} TO ${i.name}_${aside.slice(t.length + 1)}`);
        else await c.query(`ALTER INDEX ${i.name} RENAME TO ${i.name}_${aside.slice(t.length + 1)}`);
      }
      await c.query(`ALTER TABLE ${t} RENAME TO ${aside}`);
      await c.query(`ALTER TABLE ${t}_plain RENAME TO ${t}`);
      for (const i of plainIdx) {
        const name = i.name.replace(/_plain$/, '');
        if (i.pk) await c.query(`ALTER TABLE ${t} RENAME CONSTRAINT ${i.name} TO ${name}`);
        else await c.query(`ALTER INDEX ${i.name} RENAME TO ${name}`);
      }
      await c.query('COMMIT');
      say(`${t}: plain table back (${back.rowCount} newer rows carried over); the hypertable is kept as ${aside} -- drop it with DROP TABLE ${aside} once checked`);
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    }
    await c.query(`SELECT remove_retention_policy('${aside}', if_exists => true)`);
    await c.query(`SELECT remove_compression_policy('${aside}', if_exists => true)`);
  } finally {
    await c.end();
  }
}

/** Free the old plain table's disk, once the hypertable has run a while. */
export async function dropPlain(t: TsTable): Promise<void> {
  const c = await client();
  try {
    if (!(await isHyper(c, t))) throw new Error(`${t} is not a hypertable: the plain copy is all there is`);
    if (!(await exists(c, `${t}_plain`))) throw new Error(`${t}_plain does not exist`);
    const size = await one<{ s: string }>(c, `SELECT pg_size_pretty(pg_total_relation_size('public.${t}_plain')) AS s`);
    await c.query(`DROP TABLE ${t}_plain`);
    say(`${t}_plain dropped (${size.s} freed)`);
  } finally {
    await c.end();
  }
}

export async function status(): Promise<void> {
  const c = await client();
  try {
    const ext = await one<{ v: string | null }>(c, `SELECT (SELECT extversion FROM pg_extension WHERE extname = 'timescaledb') AS v`);
    say(`timescaledb extension: ${ext.v ?? 'not installed'}`);
    for (const t of TS_TABLES) {
      const hyper = ext.v ? await isHyper(c, t) : false;
      const size = hyper
        ? (await one<{ s: string }>(c, `SELECT pg_size_pretty(hypertable_size('${t}')) AS s`)).s
        : (await one<{ s: string }>(c, `SELECT pg_size_pretty(pg_total_relation_size('public.${t}')) AS s`)).s;
      const extra = hyper
        ? (await one<{ n: string; z: string }>(c, `SELECT count(*) AS n, count(*) FILTER (WHERE is_compressed) AS z FROM timescaledb_information.chunks WHERE hypertable_name = $1`, [t]))
        : null;
      const plain = await exists(c, `${t}_plain`);
      say(`${t}: ${hyper ? `hypertable, ${extra!.n} days (${extra!.z} compressed)` : 'plain'}, ${size}${plain ? `; old copy ${t}_plain kept` : ''}`);
    }
  } finally {
    await c.end();
  }
}

async function main(argv: string[]): Promise<void> {
  const [cmd, table, ...rest] = argv;
  if (cmd === 'status') return status();
  if (!table || !isTsTable(table)) throw new Error(`usage: status | convert <table> [--compress-now] | undo <table> | drop-plain <table>; tables: ${TS_TABLES.join(', ')}`);
  if (cmd === 'convert') return convert(table, { compressNow: rest.includes('--compress-now') });
  if (cmd === 'undo') return undo(table);
  if (cmd === 'drop-plain') return dropPlain(table);
  throw new Error(`unknown command ${cmd}`);
}

if (process.argv[1] && /timescale-convert\.(js|ts)$/.test(process.argv[1])) {
  main(process.argv.slice(2)).then(() => process.exit(0), (e) => { console.error(`FAILED: ${(e as Error).message}`); process.exit(1); });
}
