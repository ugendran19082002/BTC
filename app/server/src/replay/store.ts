import { one, rows, query } from '../db/pool.js';
import { migrate, type Migration } from '../db/migrate.js';
import { EXIT_KINDS, type ExitKind, type RealTrade } from './real.js';

/**
 * What the Replay screen keeps (owner, 15 Dec 2026): each session day replayed with the settings that were live that
 * day, every replayed trade, and the runs that made them.
 *
 * A run is asked for (the nightly one after the close, a range from the screen, the one-time backfill from 13 Oct) and
 * waits in `replay_jobs` until the replay worker takes it -- one at a time, a partial unique index on `running`
 * makes sure, whichever process asks. The worker writes each day it finishes: the day's row in `replay_days` (one per
 * account and day, the newest replay of it) and its trades in `replay_trades`, both replaced as a whole.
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
}];

let ready: Promise<void> | null = null;
export function replaySchema(): Promise<void> {
  if (ready) return ready;
  ready = migrate(MIGRATIONS).then(() => {}, (e) => { ready = null; throw e; });
  return ready;
}

/** The replay's own exit names, as the real side's kinds. */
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

export type ReplayDay = { account: number; day: string; runId: number; book: '10s' | '1m'; settingsAt: number; replayedAt: number; note: string };

/** Which days of the range are replayed, per account. */
export async function replayDays(from: string, to: string, account: number | null): Promise<ReplayDay[]> {
  await replaySchema();
  const r = await rows<{ broker_account_id: string; day: string; run_id: string; book: '10s' | '1m'; settings_at: string; replayed_at: string; note: string }>(
    `SELECT broker_account_id, day, run_id, book, settings_at, replayed_at, note FROM replay_days
      WHERE day >= $1 AND day <= $2 AND ($3::bigint IS NULL OR broker_account_id = $3) ORDER BY day, broker_account_id`, [from, to, account]);
  return r.map((x) => ({ account: Number(x.broker_account_id), day: x.day, runId: Number(x.run_id), book: x.book, settingsAt: Number(x.settings_at), replayedAt: Number(x.replayed_at), note: x.note }));
}

/** Every replayed trade of the range, oldest first. */
export async function replayTrades(from: string, to: string, account: number | null): Promise<ReplayTrade[]> {
  await replaySchema();
  const r = await rows<{ broker_account_id: string; day: string; n: number; side: 'CE' | 'PE'; strike: number; lots: number; entry_at: string; entry: number; exit_at: string; exit: number | null; by_kind: ExitKind; by_raw: string; net_inr: number; charges_inr: number; method: string | null; tf: string | null }>(
    `SELECT * FROM replay_trades WHERE day >= $1 AND day <= $2 AND ($3::bigint IS NULL OR broker_account_id = $3) ORDER BY entry_at, n`, [from, to, account]);
  return r.map((x) => ({
    id: `${x.broker_account_id}-${x.day}-${x.n}`, account: Number(x.broker_account_id), day: x.day, side: x.side, strike: x.strike, lots: x.lots,
    entryAt: Number(x.entry_at), entry: x.entry, exitAt: Number(x.exit_at), exit: x.exit, netInr: x.net_inr, chargesInr: x.charges_inr,
    by: (EXIT_KINDS as readonly string[]).includes(x.by_kind) ? x.by_kind : 'other', reason: x.by_raw, method: x.method, tf: x.tf,
  }));
}

/** A day replayed: its row and its trades, replacing whatever was kept for that account and day. */
export async function saveReplayDay(d: ReplayDay, trades: readonly Omit<ReplayTrade, 'id' | 'account' | 'day'>[]): Promise<void> {
  await replaySchema();
  const { tx } = await import('../db/pool.js');
  await tx(async (c) => {
    await c.query('DELETE FROM replay_trades WHERE broker_account_id = $1 AND day = $2', [d.account, d.day]);
    let n = 0;
    for (const t of trades) {
      await c.query(
        `INSERT INTO replay_trades (broker_account_id, day, n, side, strike, lots, entry_at, entry, exit_at, exit, by_kind, by_raw, net_inr, charges_inr, method, tf)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
        [d.account, d.day, n++, t.side, t.strike, t.lots, t.entryAt, t.entry, t.exitAt, t.exit, t.by, t.reason, t.netInr, t.chargesInr, t.method, t.tf]);
    }
    await c.query(
      `INSERT INTO replay_days (broker_account_id, day, run_id, book, settings_at, replayed_at, note) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (broker_account_id, day) DO UPDATE SET run_id = EXCLUDED.run_id, book = EXCLUDED.book, settings_at = EXCLUDED.settings_at,
         replayed_at = EXCLUDED.replayed_at, note = EXCLUDED.note`,
      [d.account, d.day, d.runId, d.book, d.settingsAt, d.replayedAt, d.note]);
  });
}

export type RunKind = 'nightly' | 'button' | 'backfill';
export type RunStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
export type ReplayRun = {
  id: number; kind: RunKind; from: string; to: string; accounts: number[]; status: RunStatus; doneDays: number; totalDays: number;
  currentDay: string | null; error: string | null; requestedAt: number; startedAt: number | null; finishedAt: number | null;
};

const runOf = (x: Record<string, unknown>): ReplayRun => ({
  id: Number(x.id), kind: x.kind as RunKind, from: String(x.from_day), to: String(x.to_day), accounts: (x.accounts as number[]) ?? [],
  status: x.status as RunStatus, doneDays: Number(x.done_days), totalDays: Number(x.total_days), currentDay: (x.current_day as string | null) ?? null,
  error: (x.error as string | null) ?? null, requestedAt: Number(x.requested_at),
  startedAt: x.started_at === null ? null : Number(x.started_at), finishedAt: x.finished_at === null ? null : Number(x.finished_at),
});

/** The newest runs, for the screen. */
export async function listRuns(limit = 20): Promise<ReplayRun[]> {
  await replaySchema();
  return (await rows('SELECT * FROM replay_jobs ORDER BY requested_at DESC, id DESC LIMIT $1', [limit])).map(runOf);
}

/** How many runs may wait at once: a second tap on the button is the first one, not another. */
export const QUEUE_MAX = 20;
/** The longest range one run may ask for. */
// 31 (15 Dec 2026), not 92: every real trade's state of 92 days is most of the trades table (~300 MB) read into the live API at once.
export const RANGE_MAX_DAYS = 31;

export const daysIn = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;

/**
 * A run asked for. The same range already waiting or running is that run, not a new one; a full queue is refused.
 * Returns the run, and whether it is a new one.
 */
export async function askRun(kind: RunKind, from: string, to: string, accounts: readonly number[], now = Date.now()): Promise<{ run: ReplayRun; created: boolean } | { refused: string }> {
  await replaySchema();
  const same = await one('SELECT * FROM replay_jobs WHERE status IN (\'queued\', \'running\') AND from_day = $1 AND to_day = $2 AND accounts = $3::jsonb ORDER BY id LIMIT 1',
    [from, to, JSON.stringify([...accounts].sort())]);
  if (same) return { run: runOf(same), created: false };
  const waiting = await one<{ n: string }>('SELECT count(*) AS n FROM replay_jobs WHERE status IN (\'queued\', \'running\')');
  if (Number(waiting?.n ?? 0) >= QUEUE_MAX) return { refused: `${QUEUE_MAX} replays are already waiting` };
  const r = await one(
    `INSERT INTO replay_jobs (kind, from_day, to_day, accounts, status, total_days, requested_at) VALUES ($1, $2, $3, $4::jsonb, 'queued', $5, $6) RETURNING *`,
    [kind, from, to, JSON.stringify([...accounts].sort()), daysIn(from, to), now]);
  return { run: runOf(r!), created: true };
}

/** A waiting run called off; a running one is told to stop (the worker checks between days). */
export async function cancelRun(id: number, now = Date.now()): Promise<boolean> {
  await replaySchema();
  const r = await query(`UPDATE replay_jobs SET status = 'cancelled', finished_at = $2 WHERE id = $1 AND status IN ('queued', 'running')`, [id, now]);
  return (r.rowCount ?? 0) > 0;
}
