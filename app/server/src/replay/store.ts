import { one, rows, query, type Param } from '../db/pool.js';
import { migrate, type Migration } from '../db/migrate.js';
import { EXIT_KINDS, type ExitKind, type RealTrade } from './real.js';
import type { ReplaySkips } from './skip-reasons.js';

/**
 * What the Replay screen keeps (owner, 15 Dec 2026): each session day replayed, every replayed trade, and the runs that
 * made them -- and (the same day: "save the old settings' replay, save the current one") every replay kept under the
 * settings it was run with, so an old settings' replay is never overwritten by a new one and any two can be compared.
 *
 * A run is asked for (the nightly one after the close, a range from the screen, the one-time backfill from 13 Oct) and
 * waits in `replay_jobs` until the replay worker takes it -- one at a time, a partial unique index on `running`
 * makes sure, whichever process asks. The worker writes each day it finishes: the day's row in `replay_days` (one per
 * account, day and settings) and its trades in `replay_trades`, both replaced as a whole when that same day is run
 * again with the same settings (by a newer engine).
 */

const MIGRATIONS: Migration[] = [{
  id: 'replay-002-store',
  up: `
    CREATE TABLE IF NOT EXISTS replay_jobs (
      id            BIGINT  GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      kind          TEXT    NOT NULL CHECK (kind IN ('nightly', 'button', 'backfill')),
      from_day      TEXT    NOT NULL,
      to_day        TEXT    NOT NULL,
      accounts      JSONB   NOT NULL DEFAULT '[]',
      status        TEXT    NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
      done_days     INTEGER NOT NULL DEFAULT 0,
      total_days    INTEGER NOT NULL DEFAULT 0,
      current_day   TEXT,
      error         TEXT,
      requested_at  BIGINT  NOT NULL,
      started_at    BIGINT,
      finished_at   BIGINT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS replay_jobs_one_running ON replay_jobs ((true)) WHERE status = 'running';
    CREATE INDEX IF NOT EXISTS replay_jobs_by_time ON replay_jobs (requested_at DESC);
    CREATE TABLE IF NOT EXISTS replay_days (
      broker_account_id BIGINT  NOT NULL,
      day               TEXT    NOT NULL,
      run_id            BIGINT  NOT NULL,
      book              TEXT    NOT NULL CHECK (book IN ('10s', '1m')),
      settings_at       BIGINT  NOT NULL,
      replayed_at       BIGINT  NOT NULL,
      note              TEXT    NOT NULL DEFAULT '',
      PRIMARY KEY (broker_account_id, day)
    );
    CREATE TABLE IF NOT EXISTS replay_trades (
      broker_account_id BIGINT  NOT NULL,
      day               TEXT    NOT NULL,
      n                 INTEGER NOT NULL,
      side              TEXT    NOT NULL CHECK (side IN ('CE', 'PE')),
      strike            DOUBLE PRECISION NOT NULL,
      lots              INTEGER NOT NULL,
      entry_at          BIGINT  NOT NULL,
      entry             DOUBLE PRECISION NOT NULL,
      exit_at           BIGINT  NOT NULL,
      exit              DOUBLE PRECISION,
      by_kind           TEXT    NOT NULL,
      by_raw            TEXT    NOT NULL DEFAULT '',
      net_inr           DOUBLE PRECISION NOT NULL,
      charges_inr       DOUBLE PRECISION NOT NULL DEFAULT 0,
      method            TEXT,
      tf                TEXT,
      PRIMARY KEY (broker_account_id, day, n)
    );
  `,
}, {
  /*
   * Saved per settings (owner, 15 Dec 2026: "replay logs -- the old settings' replay saved, the current replay saved"):
   * a replayed day is kept per account, day AND settings fingerprint (the SHA-256 of the account's settings and
   * strategies, keys in order: plan.ts), so a replay with new settings is added beside the old ones, never over them,
   * and the same day with the same settings is never run twice. `own`: these were the settings live on that day. The
   * settings are kept once per fingerprint in `replay_settings`, with an optional label. A run carries its kind of
   * settings, the fingerprints it was asked with and the exact account-days to do. The worker says it is alive in
   * `replay_worker`. Both day tables were empty when this was written (no worker had run), so their keys are remade.
   */
  id: 'replay-003-saved',
  up: `
    ALTER TABLE replay_days ADD COLUMN IF NOT EXISTS settings_hash TEXT NOT NULL DEFAULT '';
    ALTER TABLE replay_days ADD COLUMN IF NOT EXISTS engine TEXT NOT NULL DEFAULT '';
    ALTER TABLE replay_days ADD COLUMN IF NOT EXISTS own BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE replay_days DROP CONSTRAINT IF EXISTS replay_days_pkey;
    ALTER TABLE replay_days ADD PRIMARY KEY (broker_account_id, day, settings_hash);
    ALTER TABLE replay_trades ADD COLUMN IF NOT EXISTS settings_hash TEXT NOT NULL DEFAULT '';
    ALTER TABLE replay_trades DROP CONSTRAINT IF EXISTS replay_trades_pkey;
    ALTER TABLE replay_trades ADD PRIMARY KEY (broker_account_id, day, settings_hash, n);
    CREATE TABLE IF NOT EXISTS replay_settings (
      hash       TEXT   PRIMARY KEY,
      account_id BIGINT NOT NULL,
      value      JSONB  NOT NULL,
      first_seen BIGINT NOT NULL,
      label      TEXT   NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS replay_settings_by_account ON replay_settings (account_id, first_seen DESC);
    ALTER TABLE replay_jobs ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'now' CHECK (mode IN ('now', 'then'));
    ALTER TABLE replay_jobs ADD COLUMN IF NOT EXISTS hashes JSONB NOT NULL DEFAULT '{}';
    ALTER TABLE replay_jobs ADD COLUMN IF NOT EXISTS work JSONB NOT NULL DEFAULT '[]';
    ALTER TABLE replay_jobs ADD COLUMN IF NOT EXISTS reused INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE IF NOT EXISTS replay_worker (
      id      INTEGER PRIMARY KEY CHECK (id = 1),
      seen_at BIGINT  NOT NULL,
      engine  TEXT    NOT NULL,
      note    TEXT    NOT NULL DEFAULT ''
    );
  `,
}, {
  /*
   * The signals a replayed day did not take, by reason (owner, 15 Dec 2026: "not taken filter skip count type wise ...
   * real, replay ... db"): one small JSON per account-day and settings -- `{ taken, swaps, byReason: { 'sl-min': n, ... } }`
   * (`skip-reasons.ts`) -- beside the day it counts, replaced with it. NULL: replayed before the count was kept; the
   * screen says so and counts it at the day's next replay. A column, not a table: it is only ever read with its day.
   */
  id: 'replay-004-skips',
  up: `ALTER TABLE replay_days ADD COLUMN IF NOT EXISTS skips JSONB;`,
}, {
  /*
   * Replayed again from the start (owner, 16 Dec 2026: "replay again, not reused -- a button; clicked, replay from the
   * first; the default the best practice"): a run asked with `fresh` replays every account-day of its range, those
   * already saved with the same settings too (each replaced as a whole), not only the missing and the old.
   */
  id: 'replay-005-fresh',
  up: `ALTER TABLE replay_jobs ADD COLUMN IF NOT EXISTS fresh BOOLEAN NOT NULL DEFAULT false;`,
}, {
  /*
   * The replay's two daily series kept (owner, 23 Dec 2026: "replay speed A + B + C", part B; engine/series.ts): the ATM
   * IV a minute at a time and the 10-second book's BTC, worked out once per session day by the worker and read by the
   * replay in place of its two slowest statements. `replay_series_days`: the days done, the only ones read from here.
   */
  id: 'replay-006-series',
  up: `
    CREATE TABLE IF NOT EXISTS replay_series (
      kind TEXT NOT NULL,
      at   BIGINT NOT NULL,
      v    DOUBLE PRECISION NOT NULL,
      PRIMARY KEY (kind, at)
    );
    CREATE TABLE IF NOT EXISTS replay_series_days (
      kind      TEXT NOT NULL,
      day       TEXT NOT NULL,
      rows      INTEGER NOT NULL,
      filled_at BIGINT NOT NULL,
      PRIMARY KEY (kind, day)
    );`,
}];

let ready: Promise<void> | null = null;
export function replaySchema(): Promise<void> {
  if (ready) return ready;
  ready = migrate(MIGRATIONS).then(() => {}, (e) => { ready = null; throw e; });
  return ready;
}

export function kindOfReplay(by: string): ExitKind {
  switch (by) {
    case 'option-tgt': case 'tgt': return 'tgt';
    case 'option-sl': case 'sl': case 'perp-sl': return 'sl';
    case 'btc-move': return 'btc-move';
    case 'btc-move-slow': case 'slow-move': return 'slow-move';
    case 'swap-every': return 'swap-every';
    case 'swap-cap': return 'swap-cap';
    case 'window-end': case 'square-off': case 'session-limit': return 'square-off';
    default: return 'other';
  }
}

export type ReplayTrade = Omit<RealTrade, 'id' | 'reason'> & { id: string; reason: string };

/** A day's figures, real or replayed: the same arithmetic on both sides. */
export type DaySummary = {
  net: number; profit: number; loss: number; charges: number; trades: number; wins: number; winPct: number;
  byExit: Record<ExitKind, { n: number; inr: number }>;
};

export function summarise(trades: readonly { netInr: number; chargesInr: number; by: ExitKind }[]): DaySummary {
  const byExit = Object.fromEntries(EXIT_KINDS.map((k) => [k, { n: 0, inr: 0 }])) as DaySummary['byExit'];
  let profit = 0, loss = 0, charges = 0, wins = 0;
  for (const t of trades) {
    if (t.netInr > 0) { profit += t.netInr; wins++; } else loss += t.netInr;
    charges += t.chargesInr;
    byExit[t.by].n++; byExit[t.by].inr += t.netInr;
  }
  return { net: profit + loss, profit, loss, charges, trades: trades.length, wins, winPct: trades.length ? (100 * wins) / trades.length : 0, byExit };
}

export type Mode = 'now' | 'then';
/** Which settings a replay is read for: one fingerprint per account (`Map`), or each day's own (`'own'`). */
export type Pick = Map<number, string> | 'own';

/** A replayed day: one account, one day, one set of settings. */
export type ReplayDay = {
  account: number; day: string; settingsHash: string; own: boolean; runId: number; book: '10s' | '1m';
  settingsAt: number; replayedAt: number; note: string; engine: string;
  /** Its signals not taken, by reason; null: replayed before they were counted (`replay-004-skips`). */
  skips?: ReplaySkips | null;
};

const pickSql = (pick: Pick, n: number) => pick === 'own'
  ? { sql: 'own', args: [] as Param[] }
  : { sql: `settings_hash = ANY($${n}::text[])`, args: [[...pick.values()]] as Param[] };

/** Which days of the range are replayed with the settings picked, per account. */
export async function replayDays(from: string, to: string, account: number | null, pick: Pick): Promise<ReplayDay[]> {
  await replaySchema();
  const p = pickSql(pick, 4);
  const r = await rows<{ broker_account_id: string; day: string; settings_hash: string; own: boolean; run_id: string; book: '10s' | '1m'; settings_at: string; replayed_at: string; note: string; engine: string; skips: ReplaySkips | null }>(
    `SELECT broker_account_id, day, settings_hash, own, run_id, book, settings_at, replayed_at, note, engine, skips FROM replay_days
      WHERE day >= $1 AND day <= $2 AND ($3::bigint IS NULL OR broker_account_id = $3) AND ${p.sql} ORDER BY day, broker_account_id`,
    [from, to, account, ...p.args]);
  const out = r.map((x) => ({
    account: Number(x.broker_account_id), day: x.day, settingsHash: x.settings_hash, own: x.own, runId: Number(x.run_id), book: x.book,
    settingsAt: Number(x.settings_at), replayedAt: Number(x.replayed_at), note: x.note, engine: x.engine, skips: x.skips ?? null,
  }));
  // A fingerprint is one account's: another account's day under it is not this pick.
  return pick === 'own' ? out : out.filter((d) => pick.get(d.account) === d.settingsHash);
}

/** Every replayed trade of the range with the settings picked, oldest first. */
export async function replayTrades(from: string, to: string, account: number | null, pick: Pick): Promise<ReplayTrade[]> {
  await replaySchema();
  const p = pick === 'own'
    ? { sql: 'EXISTS (SELECT 1 FROM replay_days d WHERE d.broker_account_id = t.broker_account_id AND d.day = t.day AND d.settings_hash = t.settings_hash AND d.own)', args: [] as Param[] }
    : { sql: 't.settings_hash = ANY($4::text[])', args: [[...pick.values()]] as Param[] };
  const r = await rows<{ broker_account_id: string; day: string; settings_hash: string; n: number; side: 'CE' | 'PE'; strike: number; lots: number; entry_at: string; entry: number; exit_at: string; exit: number | null; by_kind: ExitKind; by_raw: string; net_inr: number; charges_inr: number; method: string | null; tf: string | null }>(
    `SELECT t.* FROM replay_trades t WHERE t.day >= $1 AND t.day <= $2 AND ($3::bigint IS NULL OR t.broker_account_id = $3) AND ${p.sql}
      ORDER BY t.entry_at, t.n`, [from, to, account, ...p.args]);
  return r
    .filter((x) => pick === 'own' || pick.get(Number(x.broker_account_id)) === x.settings_hash)
    .map((x) => ({
      id: `${x.broker_account_id}-${x.day}-${x.settings_hash}-${x.n}`, account: Number(x.broker_account_id), day: x.day, side: x.side, strike: x.strike, lots: x.lots,
      entryAt: Number(x.entry_at), entry: x.entry, exitAt: Number(x.exit_at), exit: x.exit, netInr: x.net_inr, chargesInr: x.charges_inr,
      by: (EXIT_KINDS as readonly string[]).includes(x.by_kind) ? x.by_kind : 'other', reason: x.by_raw, method: x.method, tf: x.tf,
    }));
}

/** A day replayed: its row and its trades, replacing whatever was kept for that account, day and settings. */
export async function saveReplayDay(d: ReplayDay, trades: readonly Omit<ReplayTrade, 'id' | 'account' | 'day'>[]): Promise<void> {
  await replaySchema();
  const { tx } = await import('../db/pool.js');
  await tx(async (c) => {
    await c.query('DELETE FROM replay_trades WHERE broker_account_id = $1 AND day = $2 AND settings_hash = $3', [d.account, d.day, d.settingsHash]);
    let n = 0;
    for (const t of trades) {
      await c.query(
        `INSERT INTO replay_trades (broker_account_id, day, settings_hash, n, side, strike, lots, entry_at, entry, exit_at, exit, by_kind, by_raw, net_inr, charges_inr, method, tf)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
        [d.account, d.day, d.settingsHash, n++, t.side, t.strike, t.lots, t.entryAt, t.entry, t.exitAt, t.exit, t.by, t.reason, t.netInr, t.chargesInr, t.method, t.tf]);
    }
    // One day's own settings: whichever replay says so last.
    if (d.own) await c.query('UPDATE replay_days SET own = false WHERE broker_account_id = $1 AND day = $2 AND settings_hash <> $3', [d.account, d.day, d.settingsHash]);
    await c.query(
      `INSERT INTO replay_days (broker_account_id, day, settings_hash, own, run_id, book, settings_at, replayed_at, note, engine, skips)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (broker_account_id, day, settings_hash) DO UPDATE SET own = replay_days.own OR EXCLUDED.own, run_id = EXCLUDED.run_id,
         book = EXCLUDED.book, settings_at = EXCLUDED.settings_at, replayed_at = EXCLUDED.replayed_at, note = EXCLUDED.note, engine = EXCLUDED.engine,
         skips = EXCLUDED.skips`,
      [d.account, d.day, d.settingsHash, d.own, d.runId, d.book, d.settingsAt, d.replayedAt, d.note, d.engine, d.skips ? JSON.stringify(d.skips) : null]);
  });
}

/** One saved set of settings and what was replayed with it: the replay log. */
export type SavedReplay = {
  hash: string; account: number; firstSeen: number; label: string; days: number; ownDays: number;
  from: string | null; to: string | null; lastReplayedAt: number | null; net: number; trades: number;
};
/** Every set of settings replays were saved under, newest first; with their days and totals over a range. */
export async function savedReplays(account: number | null, from: string, to: string): Promise<SavedReplay[]> {
  await replaySchema();
  const r = await rows<{ hash: string; account_id: string; first_seen: string; label: string; days: string; own_days: string; dmin: string | null; dmax: string | null; last: string | null; net: number | null; trades: string | null }>(
    `SELECT s.hash, s.account_id, s.first_seen, s.label,
            count(d.day) AS days, count(d.day) FILTER (WHERE d.own) AS own_days, min(d.day) AS dmin, max(d.day) AS dmax, max(d.replayed_at) AS last,
            (SELECT sum(t.net_inr) FROM replay_trades t WHERE t.settings_hash = s.hash AND t.broker_account_id = s.account_id AND t.day >= $2 AND t.day <= $3) AS net,
            (SELECT count(*) FROM replay_trades t WHERE t.settings_hash = s.hash AND t.broker_account_id = s.account_id AND t.day >= $2 AND t.day <= $3) AS trades
       FROM replay_settings s LEFT JOIN replay_days d ON d.settings_hash = s.hash AND d.broker_account_id = s.account_id AND d.day >= $2 AND d.day <= $3
      WHERE ($1::bigint IS NULL OR s.account_id = $1)
      GROUP BY s.hash, s.account_id, s.first_seen, s.label ORDER BY s.first_seen DESC LIMIT 200`, [account, from, to]);
  return r.map((x) => ({
    hash: x.hash, account: Number(x.account_id), firstSeen: Number(x.first_seen), label: x.label, days: Number(x.days), ownDays: Number(x.own_days),
    from: x.dmin, to: x.dmax, lastReplayedAt: x.last === null ? null : Number(x.last), net: Number(x.net ?? 0), trades: Number(x.trades ?? 0),
  }));
}
/** A name for a saved set of settings ("before targets +2"); empty clears it. */
export async function labelSettings(hash: string, label: string): Promise<boolean> {
  await replaySchema();
  const r = await query('UPDATE replay_settings SET label = $2 WHERE hash = $1', [hash, label.slice(0, 80)]);
  return (r.rowCount ?? 0) > 0;
}

export type RunKind = 'nightly' | 'button' | 'backfill';
export type RunStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
/** One account's day a run has to replay. */
export type WorkItem = { account: number; day: string };
export type ReplayRun = {
  id: number; kind: RunKind; mode: 'now' | 'then'; from: string; to: string; accounts: number[]; status: RunStatus; doneDays: number; totalDays: number;
  currentDay: string | null; error: string | null; requestedAt: number; startedAt: number | null; finishedAt: number | null;
  /** The settings fingerprint per account the run replays with (`now`); empty for `then` (each day's own). */
  hashes: Record<string, string>;
  /** The account-days it has to do; `totalDays` is their number. */
  work: WorkItem[];
  /** Account-days of the range already replayed with these settings, reused, not run again. */
  reused: number;
  /** Replayed again from the start: every account-day of the range, the saved ones too. */
  fresh: boolean;
};

const runOf = (x: Record<string, unknown>): ReplayRun => ({
  id: Number(x.id), kind: x.kind as RunKind, mode: (x.mode as 'now' | 'then') ?? 'now', from: String(x.from_day), to: String(x.to_day),
  accounts: (x.accounts as number[]) ?? [], status: x.status as RunStatus, doneDays: Number(x.done_days), totalDays: Number(x.total_days),
  currentDay: (x.current_day as string | null) ?? null, error: (x.error as string | null) ?? null, requestedAt: Number(x.requested_at),
  startedAt: x.started_at === null ? null : Number(x.started_at), finishedAt: x.finished_at === null ? null : Number(x.finished_at),
  hashes: (x.hashes as Record<string, string>) ?? {}, work: (x.work as WorkItem[]) ?? [], reused: Number(x.reused ?? 0),
  fresh: x.fresh === true,
});

/** The newest runs, for the screen. */
export async function listRuns(limit = 20): Promise<ReplayRun[]> {
  await replaySchema();
  return (await rows('SELECT * FROM replay_jobs ORDER BY requested_at DESC, id DESC LIMIT $1', [limit])).map(runOf);
}

/** How many runs may wait at once: a second tap on the button is the first one, not another. */
export const QUEUE_MAX = 20;
/** The longest range one read or run may ask for. */
// 31 (15 Dec 2026), not 92: every real trade's state of 92 days is most of the trades table (~300 MB) read into the live API at once.
export const RANGE_MAX_DAYS = 31;

export const daysIn = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;

/**
 * A run asked for, with exactly the account-days it has to do (`work`, worked out by the caller from what is already
 * saved) and the settings it replays with. The same work already waiting or running is that run, not a new one; a
 * full queue is refused. Returns the run, and whether it is a new one.
 */
export async function askRun(
  kind: RunKind, mode: 'now' | 'then', from: string, to: string, accounts: readonly number[], hashes: Record<string, string>,
  work: readonly WorkItem[], reused: number, now = Date.now(), fresh = false,
): Promise<{ run: ReplayRun; created: boolean } | { refused: string }> {
  await replaySchema();
  const acc = JSON.stringify([...accounts].sort((a, b) => a - b));
  const same = await one(
    `SELECT * FROM replay_jobs WHERE status IN ('queued', 'running') AND mode = $1 AND from_day = $2 AND to_day = $3 AND accounts = $4::jsonb AND hashes = $5::jsonb
        AND fresh = $6
      ORDER BY id LIMIT 1`, [mode, from, to, acc, JSON.stringify(hashes), fresh]);
  if (same) return { run: runOf(same), created: false };
  const waiting = await one<{ n: string }>(`SELECT count(*) AS n FROM replay_jobs WHERE status IN ('queued', 'running')`);
  if (Number(waiting?.n ?? 0) >= QUEUE_MAX) return { refused: `${QUEUE_MAX} replays are already waiting` };
  const r = await one(
    `INSERT INTO replay_jobs (kind, mode, from_day, to_day, accounts, hashes, work, reused, status, total_days, requested_at, fresh)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8, 'queued', $9, $10, $11) RETURNING *`,
    [kind, mode, from, to, acc, JSON.stringify(hashes), JSON.stringify(work), reused, work.length, now, fresh]);
  return { run: runOf(r!), created: true };
}

/** The worker takes the oldest waiting run, if none is running: the run, now running, or null. */
export async function takeRun(now = Date.now()): Promise<ReplayRun | null> {
  await replaySchema();
  const r = await one(
    `UPDATE replay_jobs SET status = 'running', started_at = $1
      WHERE id = (SELECT id FROM replay_jobs WHERE status = 'queued' ORDER BY requested_at, id LIMIT 1)
        AND NOT EXISTS (SELECT 1 FROM replay_jobs WHERE status = 'running')
      RETURNING *`, [now]);
  return r ? runOf(r) : null;
}
/** A run's progress; false when it was called off meanwhile (the worker stops). */
export async function runProgress(id: number, done: number, currentDay: string | null): Promise<boolean> {
  const r = await query(`UPDATE replay_jobs SET done_days = $2, current_day = $3 WHERE id = $1 AND status = 'running'`, [id, done, currentDay]);
  return (r.rowCount ?? 0) > 0;
}
export async function finishRun(id: number, error: string | null, now = Date.now()): Promise<void> {
  await query(`UPDATE replay_jobs SET status = $2, error = $3, finished_at = $4, current_day = NULL WHERE id = $1 AND status = 'running'`,
    [id, error ? 'failed' : 'done', error, now]);
}

/** A waiting run called off; a running one is told to stop (the worker checks between days). */
export async function cancelRun(id: number, now = Date.now()): Promise<boolean> {
  await replaySchema();
  const r = await query(`UPDATE replay_jobs SET status = 'cancelled', finished_at = $2 WHERE id = $1 AND status IN ('queued', 'running')`, [id, now]);
  return (r.rowCount ?? 0) > 0;
}

/** A run asked for before runs carried their work (or emptied): its settings and account-days, filled in when it starts. */
export async function setRunWork(id: number, hashes: Record<string, string>, work: readonly WorkItem[], reused: number): Promise<void> {
  await query(`UPDATE replay_jobs SET hashes = $2::jsonb, work = $3::jsonb, total_days = $4, reused = $5 WHERE id = $1`,
    [id, JSON.stringify(hashes), JSON.stringify(work), work.length, reused]);
}

/** A run left `running` by a worker that stopped (a restart, a crash): queued again, from its start (days saved stay). */
export async function requeueStale(now = Date.now()): Promise<number> {
  await replaySchema();
  const r = await query(`UPDATE replay_jobs SET status = 'queued', started_at = NULL, current_day = NULL, done_days = 0 WHERE status = 'running'`);
  void now;
  return r.rowCount ?? 0;
}

/** Whether a nightly run of this day was already asked for (any outcome): one a day. */
export async function nightlyAsked(day: string): Promise<boolean> {
  await replaySchema();
  return !!(await one(`SELECT 1 FROM replay_jobs WHERE kind = 'nightly' AND from_day = $1 AND to_day = $1 LIMIT 1`, [day]));
}
