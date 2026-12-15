import { createHash } from 'node:crypto';
import { one, rows, query } from '../db/pool.js';
import { canon, current, diffValue, type Change, type Seen } from './changes.js';
import { replaySchema, type Mode } from './store.js';
export type { Mode };

/**
 * Replays reused, not redone (owner, 15 Dec 2026: "best practice -- reuse the replay data; if a setting changes, say
 * the old one, and I press replay again").
 *
 * Every replay is tied to the exact settings it was run with: an account's settings and strategies, as one value, its
 * fingerprint the first 16 hex of the SHA-256 of that value written with its keys in order (`canon`), and the value
 * itself kept once under that fingerprint in `replay_settings`. So:
 *  - a day already replayed with the settings asked for is not run again -- the button runs only what is missing;
 *  - when the settings move on, the old replay stays and says so ("old settings"), with the exact fields that differ
 *    from now, read from the kept value -- and pressing the button runs those days again with the new settings;
 *  - a replay made by an older replay engine (`ENGINE`) is old too.
 *
 * Two kinds of replay of a day: `now`, with the settings as they are when the run is asked for (what the desk would
 * have done today -- "replay with all current settings"), and `then`, with the settings live on that day.
 */

/** The replay engine's version: a replay made by another is run again. The worker writes the one it is. */
export const ENGINE = 'study-1';

/** One account's settings as one value: its own settings and the desk-wide ones, its strategies (switch and config). */
export function settingsOfAccount(seen: readonly Seen[], account: number): { settings: Record<string, unknown>; strategies: Record<string, unknown> } {
  const settings: Record<string, unknown> = {};
  const strategies: Record<string, unknown> = {};
  for (const s of seen) {
    if (s.kind === 'setting') {
      const own = s.key.endsWith(`@${account}`), desk = !/@\d+$/.test(s.key);
      if (own || desk) settings[s.key.replace(/@\d+$/, '')] = s.value;
    } else if (s.account === account) {
      // The name is a label; it does not change a trade.
      const v = s.value as { enabled?: unknown; config?: unknown };
      strategies[s.key] = { enabled: v.enabled ?? null, config: v.config ?? null };
    }
  }
  return { settings, strategies };
}

export const fingerprint = (v: unknown): string => createHash('sha256').update(canon(v)).digest('hex').slice(0, 16);

/** Each account's settings now: its fingerprint, and the value kept under it (written once, the first time seen). */
export async function settingsNow(accounts: readonly number[], now = Date.now()): Promise<Map<number, string>> {
  await replaySchema();
  const seen = await current();
  const out = new Map<number, string>();
  for (const a of accounts) {
    const v = settingsOfAccount(seen, a);
    const h = fingerprint(v);
    out.set(a, h);
    await query(
      `INSERT INTO replay_settings (hash, account_id, value, first_seen) VALUES ($1, $2, $3, $4) ON CONFLICT (hash) DO NOTHING`,
      [h, a, JSON.stringify(v), now]);
  }
  return out;
}

/** What differs between the settings a replay used and another set (now), field by field. */
export async function settingsDiff(fromHash: string, toHash: string): Promise<Change[] | null> {
  await replaySchema();
  const r = await rows<{ hash: string; value: unknown }>('SELECT hash, value FROM replay_settings WHERE hash = ANY($1::text[])', [[fromHash, toHash]]);
  const a = r.find((x) => x.hash === fromHash)?.value, b = r.find((x) => x.hash === toHash)?.value;
  if (a === undefined || b === undefined) return null;
  return diffValue(a, b);
}

export type DayState = 'fresh' | 'old-settings' | 'old-engine' | 'missing';
export type PlanCell = { account: number; day: string; state: DayState; settingsHash: string | null; replayedAt: number | null };

/**
 * For each account and day of a range, against the settings asked for: saved with exactly them by this engine
 * (fresh: reused, not run), saved only with other settings (old-settings: those stay saved; this run adds the new
 * one), saved with them by an older engine (old-engine: run again), or never replayed (missing). `want` is the
 * fingerprint per account for `now`; for `then` it is null and a day is fresh when its own settings' replay is saved.
 */
export async function planOf(days: readonly string[], accounts: readonly number[], want: Map<number, string> | null): Promise<PlanCell[]> {
  await replaySchema();
  const have = await rows<{ broker_account_id: string; day: string; settings_hash: string; engine: string; own: boolean; replayed_at: string }>(
    `SELECT broker_account_id, day, settings_hash, engine, own, replayed_at FROM replay_days
      WHERE day = ANY($1::text[]) AND broker_account_id = ANY($2::bigint[])`, [days, accounts]);
  const out: PlanCell[] = [];
  for (const d of days) {
    for (const a of accounts) {
      const mine = have.filter((x) => Number(x.broker_account_id) === a && x.day === d);
      const hit = want ? mine.find((x) => x.settings_hash === want.get(a)) : mine.find((x) => x.own);
      const state: DayState = hit ? (hit.engine === ENGINE ? 'fresh' : 'old-engine') : mine.length ? 'old-settings' : 'missing';
      const shown = hit ?? mine.sort((x, y) => Number(y.replayed_at) - Number(x.replayed_at))[0];
      out.push({ account: a, day: d, state, settingsHash: shown?.settings_hash ?? null, replayedAt: shown ? Number(shown.replayed_at) : null });
    }
  }
  return out;
}

/** Seconds one account's day takes to replay, before any run has been timed: the study replays took about a minute. */
export const DEFAULT_SECONDS_PER_DAY = 60;
/** How long one account's day takes, from the last finished runs (what they took over the days they did). */
export async function secondsPerDay(): Promise<{ seconds: number; measured: boolean }> {
  await replaySchema();
  const r = await one<{ ms: string | null; n: string | null }>(
    `SELECT sum(finished_at - started_at) AS ms, sum(done_days) AS n FROM (
       SELECT finished_at, started_at, done_days FROM replay_jobs
        WHERE status = 'done' AND started_at IS NOT NULL AND finished_at IS NOT NULL AND done_days > 0 ORDER BY id DESC LIMIT 20) x`);
  const ms = Number(r?.ms ?? 0), n = Number(r?.n ?? 0);
  return n > 0 ? { seconds: Math.max(1, Math.round(ms / n / 1000)), measured: true } : { seconds: DEFAULT_SECONDS_PER_DAY, measured: false };
}

/** The worker says it is alive each time it looks for work; older than this, the screen says it is not running. */
export const WORKER_STALE_MS = 3 * 60_000;
export type WorkerState = { alive: boolean; seenAt: number | null; engine: string | null; note: string };
export async function workerState(now = Date.now()): Promise<WorkerState> {
  await replaySchema();
  const r = await one<{ seen_at: string; engine: string; note: string }>('SELECT seen_at, engine, note FROM replay_worker WHERE id = 1');
  if (!r) return { alive: false, seenAt: null, engine: null, note: '' };
  const seenAt = Number(r.seen_at);
  return { alive: now - seenAt < WORKER_STALE_MS, seenAt, engine: r.engine, note: r.note };
}
export async function workerSeen(note: string, now = Date.now()): Promise<void> {
  await replaySchema();
  await query(`INSERT INTO replay_worker (id, seen_at, engine, note) VALUES (1, $1, $2, $3)
               ON CONFLICT (id) DO UPDATE SET seen_at = EXCLUDED.seen_at, engine = EXCLUDED.engine, note = EXCLUDED.note`, [now, ENGINE, note]);
}
