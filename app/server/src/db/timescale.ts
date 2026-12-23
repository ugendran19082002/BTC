import { rows, query } from './pool.js';

/**
 * TimescaleDB on the big market tables (owner, 23 Dec 2026: "TimescaleDB ... best pratice and safe and safe disk").
 *
 * The three recorders (`option_quotes_10s`, `option_snapshots_1m`, `option_snapshots`) are plain tables until the
 * one-time convert (`timescale-convert.ts`) turns each into a hypertable of one-day pieces, compressed after
 * `TS_COMPRESS_AFTER_MS`, with a retention policy that drops whole days older than the table's keep time -- the same
 * keep times as before. The rehearsal on a copy (23 Dec): 12.2 GB -> 2.7 GB, same answers, same speed.
 *
 * Until then nothing here changes anything: the recorders' clean-up asks `droppedByTimescale` and, while the answer is
 * no, runs the DELETE it always has. Once a table has a retention policy the DELETE is skipped -- it would only fight
 * the policy, and a DELETE on a compressed day unpacks it. No switch to set: the database's own state decides, so the
 * code cannot disagree with the table it is pruning.
 */

export const TS_DAY_MS = 86_400_000;
/** Days older than this are compressed: today and yesterday stay plain, the only days the desk still writes. */
export const TS_COMPRESS_AFTER_MS = 2 * TS_DAY_MS;
/** The tables the convert may touch, and nothing else: their names go into SQL text. */
export const TS_TABLES = ['option_snapshots', 'option_snapshots_1m', 'option_quotes_10s'] as const;
export type TsTable = (typeof TS_TABLES)[number];
export const isTsTable = (t: string): t is TsTable => (TS_TABLES as readonly string[]).includes(t);

/** How long an answer is kept: the state changes once, by hand, at night. */
const RECHECK_MS = 10 * 60_000;
const seen = new Map<string, { on: boolean; at: number }>();

/**
 * Whether TimescaleDB drops this table's old days itself: the extension is installed and a retention job names the
 * table. False on any doubt (no extension, the catalog not readable, an error), which keeps the old DELETE.
 */
export async function droppedByTimescale(table: string, now = Date.now()): Promise<boolean> {
  const memo = seen.get(table);
  if (memo && now - memo.at < RECHECK_MS) return memo.on;
  let on = false;
  try {
    const r = await rows<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_extension WHERE extname = 'timescaledb'`,
    );
    if (r[0]?.n) {
      const j = await rows<{ n: number }>(
        `SELECT count(*)::int AS n FROM timescaledb_information.jobs
          WHERE proc_name = 'policy_retention' AND hypertable_schema = 'public' AND hypertable_name = $1`,
        [table],
      );
      on = (j[0]?.n ?? 0) > 0;
    }
  } catch {
    on = false;
  }
  seen.set(table, { on, at: now });
  return on;
}

/** Forget the answers (tests; the convert's own process after it changes a table). */
export function forgetTimescaleState(): void {
  seen.clear();
}

/** Take a recorder's rows older than `cutoff` off: by the old DELETE, unless TimescaleDB drops its days. */
export async function pruneOlderThan(table: TsTable, cutoff: number): Promise<void> {
  if (await droppedByTimescale(table)) return;
  await query(`DELETE FROM ${table} WHERE at < $1`, [cutoff]);
}
