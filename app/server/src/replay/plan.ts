import { createHash } from 'node:crypto';
import { one, rows, query } from '../db/pool.js';
import { canon, current, diffValue, type Change, type Seen } from './changes.js';
import { replaySchema, type Mode } from './store.js';
import { LOT_DAYS, WEEKDAY_LOTS_KEY, parseWeekdayLots } from '../strategy/weekday-lots.js';
import { CLUSTER_LOTS_KEY, parseClusterLots } from '../strategy/cluster-lots.js';
import { DEFAULT_CONFIG } from '../strategy/types.js';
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

/**
 * The replay engine's version: a replay made by another is run again. The worker writes the one it is.
 * study-2 (26 Dec 2026, owner: "replay bugs fix best pratice and i want perfect calcultion"): the distance rule's and the
 * BTC-level table's delta picked with, as live (a strike under the floor refused, not the strategy's own kept; a forward
 * past a full strike at that delta); the floor on the offer an "at the offer" sale is checked at; the momentum, 15-minute
 * and trend guards on the perp's last trade (the desk's own samples) by the live rules' own code.
 */
export const ENGINE = 'study-2';

/**
 * Settings the replay engine does not read, left out of a replay's settings: changing one does not make a saved replay
 * old. The burst buys (15 Dec 2026) are worked out from a replay when the screen asks (`burst.ts`), with today's.
 */
const NOT_REPLAYED = new Set(['signal_burst_buy', 'signal_burst_buy_2', 'signal_burst_sell', 'auto_methods_skip_days']);  // signal_burst_sell: removed 24 Dec 2026, an old row is still not replayed
/** A strategy's config as a replay reads it: without the methods' daily update (removed 19 Dec 2026), which set a list and traded nothing. */
function replayed(config: unknown): unknown {
  const signal = (config as { signal?: Record<string, unknown> } | null)?.signal;
  if (!signal || !('autoMethods' in signal)) return config ?? null;
  const { autoMethods: _gone, ...rest } = signal;
  return { ...(config as object), signal: rest };
}

/** One account's settings as one value: its own settings and the desk-wide ones, its strategies (switch and config). */
export function settingsOfAccount(seen: readonly Seen[], account: number): { settings: Record<string, unknown>; strategies: Record<string, unknown> } {
  const settings: Record<string, unknown> = {};
  const strategies: Record<string, unknown> = {};
  const ownKeys = new Set<string>();
  for (const s of seen) {
    if (s.kind === 'setting') {
      // An account's own value (`key@N`) wins over the desk-wide one (`key`), whichever is read first.
      const own = s.key.endsWith(`@${account}`), desk = !/@\d+$/.test(s.key);
      const base = s.key.replace(/@\d+$/, '');
      if (NOT_REPLAYED.has(base)) continue;
      if (own) { settings[base] = s.value; ownKeys.add(base); } else if (desk && !ownKeys.has(base)) settings[base] = s.value;
    } else if (s.account === account) {
      // The name is a label; it does not change a trade.
      const v = s.value as { enabled?: unknown; config?: unknown };
      strategies[s.key] = { enabled: v.enabled ?? null, config: replayed(v.config) };
    }
  }
  if (lotsAsTheStrategies(settings[WEEKDAY_LOTS_KEY], strategies)) delete settings[WEEKDAY_LOTS_KEY];
  // The sell burst lots off change no trade (21 Dec 2026): left out, so saving them off does not make every saved replay old.
  const cl = settings[CLUSTER_LOTS_KEY];
  if (cl !== undefined && !parseClusterLots(typeof cl === 'string' ? cl : JSON.stringify(cl)).on) delete settings[CLUSTER_LOTS_KEY];
  return { settings, strategies };
}

/**
 * Weekday lots that change no trade (21 Dec 2026): off, or every day at the lots all the account's strategies have anyway.
 * Left out of a replay's settings, so switching them on at the lots already traded does not make every saved replay old.
 */
function lotsAsTheStrategies(value: unknown, strategies: Record<string, unknown>): boolean {
  if (value === undefined) return false;
  const s = parseWeekdayLots(typeof value === 'string' ? value : JSON.stringify(value));
  if (!s.on) return true;
  const own = Object.values(strategies).filter((x) => (x as { enabled?: unknown }).enabled === true).map((x) => (x as { config?: { lots?: unknown } | null }).config?.lots ?? DEFAULT_CONFIG.lots);
  return LOT_DAYS.every((d) => s[d] === null || (own.length > 0 && own.every((n) => n === s[d])));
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

export type DayState = 'fresh' | 'partial' | 'old-settings' | 'old-engine' | 'missing';
export type PlanCell = { account: number; day: string; state: DayState; settingsHash: string | null; replayedAt: number | null };

/** When a session day ends: its expiry, 17:30 IST. */
export const dayEndMs = (day: string): number => Date.parse(`${day}T17:30:00+05:30`);
/**
 * A replay saved before its day ended covers only part of the day (15 Dec 2026: the 12:52 replay of a running day
 * showed "Up to date", no button, and the 17:40 nightly would have skipped the day). It is run again once the day has
 * ended, or while it runs once the saved one is this old -- not on every look at the screen.
 */
export const PARTIAL_RERUN_MS = 15 * 60_000;
export function isPartial(day: string, replayedAt: number, now = Date.now()): boolean {
  const end = dayEndMs(day);
  return replayedAt < end && (now >= end || now - replayedAt >= PARTIAL_RERUN_MS);
}

/**
 * For each account and day of a range, against the settings asked for: saved with exactly them by this engine
 * (fresh: reused, not run), saved only with other settings (old-settings: those stay saved; this run adds the new
 * one), saved with them by an older engine or before its signals were counted (old-engine: run again), saved with them before the day ended (partial:
 * run again, see isPartial), or never replayed (missing). `want` is the
 * fingerprint per account for `now`; for `then` it is null and a day is fresh when its own settings' replay is saved.
 */
export async function planOf(days: readonly string[], accounts: readonly number[], want: Map<number, string> | null, now = Date.now()): Promise<PlanCell[]> {
  await replaySchema();
  const have = await rows<{ broker_account_id: string; day: string; settings_hash: string; engine: string; own: boolean; replayed_at: string; counted: boolean }>(
    `SELECT broker_account_id, day, settings_hash, engine, own, replayed_at, skips IS NOT NULL AS counted FROM replay_days
      WHERE day = ANY($1::text[]) AND broker_account_id = ANY($2::bigint[])`, [days, accounts]);
  const out: PlanCell[] = [];
  for (const d of days) {
    for (const a of accounts) {
      const mine = have.filter((x) => Number(x.broker_account_id) === a && x.day === d);
      const hit = want ? mine.find((x) => x.settings_hash === want.get(a)) : mine.find((x) => x.own);
      const state: DayState = hit
        // Saved before its signals were counted (15 Dec 2026, `replay-004-skips`; owner: "button some time vara maatikuthu"
        // -- those days said "Up to date" with no replay side in the reasons table): an older replay, run again on asking.
        ? (hit.engine !== ENGINE || !hit.counted ? 'old-engine' : isPartial(d, Number(hit.replayed_at), now) ? 'partial' : 'fresh')
        : mine.length ? 'old-settings' : 'missing';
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

/** The moment a day's own settings are read at for a `then` replay: 07:00 IST, the start of the day's main session. */
export const thenAt = (day: string): number => Date.parse(`${day}T01:30:00Z`);

/** Set a dotted path in a plain value (objects only: the settings log compares lists whole). */
function setPath(root: Record<string, unknown>, field: string, v: unknown): void {
  const parts = field.split('.');
  let o = root;
  for (const p of parts.slice(0, -1)) {
    const next = o[p];
    if (typeof next !== 'object' || next === null || Array.isArray(next)) o[p] = {};
    o = o[p] as Record<string, unknown>;
  }
  const last = parts[parts.length - 1]!;
  if (v === null || v === undefined) delete o[last]; else o[last] = v;
}

/**
 * The desk's settings as they stood at a moment: today's, with every logged change since undone (newest first). Before
 * the log reaches back (`since`), changes are not known: what was read is today's with the known ones undone, and
 * `complete` is false.
 */
export async function seenAt(at: number): Promise<{ seen: Seen[]; since: number | null; complete: boolean }> {
  await replaySchema();
  const seen = (await current()).map((s) => ({ ...s, value: JSON.parse(JSON.stringify(s.value)) as unknown }));
  const since = await one<{ w: string | null; c: string | null }>(
    `SELECT (SELECT min(seen_at) FROM settings_watch) AS w, (SELECT min(at) FROM settings_changes) AS c`);
  const start = [since?.w, since?.c].filter((x): x is string => x !== null && x !== undefined).map(Number);
  const from = start.length ? Math.min(...start) : null;
  const ch = await rows<{ kind: 'setting' | 'strategy'; key: string; account_id: string | null; field: string; before: unknown; after: unknown; note: string }>(
    `SELECT kind, key, account_id, field, before, after, note FROM settings_changes WHERE at > $1 ORDER BY at DESC, id DESC`, [at]);
  for (const c of ch) {
    const i = seen.findIndex((s) => s.kind === c.kind && s.key === c.key);
    if (c.field === '' && c.before === null) { if (i >= 0) seen.splice(i, 1); continue; }           // added since: not there then
    if (c.field === '' && c.after === null) {                                                         // removed since: there then
      if (i < 0) seen.push({ kind: c.kind, key: c.key, account: c.account_id === null ? null : Number(c.account_id), value: c.before });
      continue;
    }
    if (i < 0) continue;
    if (c.field === '') { seen[i] = { ...seen[i]!, value: c.before }; continue; }
    const v = seen[i]!.value;
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) setPath(v as Record<string, unknown>, c.field, c.before);
  }
  return { seen, since: from, complete: from !== null && from <= at };
}

/** One account's settings on a day (`then`): the value, its fingerprint (kept like any other), and whether the log covers it. */
export async function settingsThen(account: number, day: string, now = Date.now()): Promise<{ hash: string; value: ReturnType<typeof settingsOfAccount>; complete: boolean; since: number | null }> {
  const s = await seenAt(thenAt(day));
  const value = settingsOfAccount(s.seen, account);
  const hash = fingerprint(value);
  await query(`INSERT INTO replay_settings (hash, account_id, value, first_seen) VALUES ($1, $2, $3, $4) ON CONFLICT (hash) DO NOTHING`, [hash, account, JSON.stringify(value), now]);
  return { hash, value, complete: s.complete, since: s.since };
}
