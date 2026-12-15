import { rows, tx } from '../db/pool.js';
import { migrate, type Migration } from '../db/migrate.js';
import { deskLockOk } from '../db/desk-lock.js';

/**
 * The settings timeline (owner, 15 Dec 2026: "every day's setting changes, as a time line, on the Replay screen").
 *
 * Every saved setting (`settings`) and every signal strategy (`strategies`) is watched: once a minute the process
 * that holds the desk lock reads both, compares them with what it saw last (`settings_watch`), and writes one row
 * per changed field to `settings_changes` -- the old value, the new one, when it was seen. One mechanism for every
 * way a setting changes: the screen, a database update, a deploy. A change is dated to the minute it was first
 * seen, at most a minute after it was made. The first look (an empty `settings_watch`) only takes the picture.
 *
 * Days before this ran are filled in by `backfillChanges` from the daily snapshots kept at 17:29 and the change
 * files kept beside each update (`source = 'backfill'`, the time as the file has it).
 */

const MIGRATIONS: Migration[] = [{
  id: 'replay-001-settings-changes',
  up: `
    CREATE TABLE IF NOT EXISTS settings_changes (
      id          BIGINT  GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      at          BIGINT  NOT NULL,
      kind        TEXT    NOT NULL CHECK (kind IN ('setting', 'strategy')),
      key         TEXT    NOT NULL,
      account_id  BIGINT,
      field       TEXT    NOT NULL DEFAULT '',
      before      JSONB,
      after       JSONB,
      source      TEXT    NOT NULL CHECK (source IN ('watch', 'backfill')),
      note        TEXT    NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS settings_changes_by_at ON settings_changes (at DESC);
    CREATE TABLE IF NOT EXISTS settings_watch (
      kind     TEXT    NOT NULL,
      key      TEXT    NOT NULL,
      value    JSONB   NOT NULL,
      seen_at  BIGINT  NOT NULL,
      PRIMARY KEY (kind, key)
    );
  `,
}];

let ready: Promise<void> | null = null;
export function changesSchema(): Promise<void> {
  if (ready) return ready;
  ready = migrate(MIGRATIONS).then(() => {}, (e) => { ready = null; throw e; });
  return ready;
}

/**
 * Settings that are bookkeeping, not a trading choice: never on the timeline. By the key without its account
 * (`session_loss_fixed@2`): the session's loss limit in rupees, pinned by the desk itself each morning.
 */
const IGNORED_SETTINGS = new Set(['broker_env_imported', 'session_loss_fixed']);
export const ignoredSetting = (key: string): boolean => IGNORED_SETTINGS.has(key.replace(/@\d+$/, ''));
/** Two processes at once (a deploy's hand-over): one writes. */
const WATCH_LOCK = 0x7265_706c;

export type Change = { field: string; before: unknown; after: unknown };

/**
 * A value as text with every object's keys in order. Postgres keeps a jsonb object's keys in its own order, not the
 * order they were written in, so the watch's copy of a setting came back with its keys moved and read as changed: on
 * 15 Dec 2026 the move-exit sessions and distance-skip rows of all four accounts were "changed" every minute, with
 * nothing changed. Compared this way, the order the keys are kept in does not matter.
 */
export function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/**
 * The fields that differ between two values: objects are walked, anything else (numbers, strings, lists -- a list of
 * methods, a ladder of steps) is compared whole and reported as one field. `field` is the dotted path, '' for the whole.
 */
export function diffValue(before: unknown, after: unknown, path = ''): Change[] {
  const obj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (obj(before) && obj(after)) {
    const out: Change[] = [];
    for (const k of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
      out.push(...diffValue(before[k], after[k], path ? `${path}.${k}` : k));
    }
    return out;
  }
  return canon(before) === canon(after) ? [] : [{ field: path, before: before ?? null, after: after ?? null }];
}

/** For a list of names (a strategy's methods): what came in and what went out, as the timeline says it. */
export function listNote(before: unknown, after: unknown): string {
  if (!Array.isArray(before) || !Array.isArray(after) || ![...before, ...after].every((x) => typeof x === 'string')) return '';
  const b = new Set(before as string[]); const a = new Set(after as string[]);
  const added = [...a].filter((x) => !b.has(x)); const removed = [...b].filter((x) => !a.has(x));
  return [added.length ? `added ${added.join(', ')}` : '', removed.length ? `removed ${removed.join(', ')}` : ''].filter(Boolean).join('; ');
}

const accountOfKey = (key: string): number | null => { const m = /@(\d+)$/.exec(key); return m ? Number(m[1]) : null; };
const parse = (s: string): unknown => { try { return JSON.parse(s); } catch { return s; } };

export type Seen = { kind: 'setting' | 'strategy'; key: string; account: number | null; value: unknown };

/** What the desk is set to now: every setting, and every strategy (its switch, its name and its whole config). */
export async function current(): Promise<Seen[]> {
  const st = await rows<{ key: string; value: string }>('SELECT key, value FROM settings');
  const sg = await rows<{ id: string; broker_account_id: string | null; enabled: boolean; name: string; config: unknown }>(
    'SELECT id, broker_account_id, enabled, name, config FROM strategies');
  return [
    ...st.filter((r) => !ignoredSetting(r.key)).map((r) => ({ kind: 'setting' as const, key: r.key, account: accountOfKey(r.key), value: parse(r.value) })),
    ...sg.map((r) => ({ kind: 'strategy' as const, key: r.id, account: r.broker_account_id === null ? null : Number(r.broker_account_id), value: { enabled: r.enabled, name: r.name, config: r.config } })),
  ];
}

/**
 * One look: what changed since the last, written as rows. Only the process holding the desk lock looks, and only one
 * at a time (an advisory lock for the transaction), so a change is written once. Returns how many rows were written.
 */
export async function watchTick(now = Date.now()): Promise<number> {
  if (!deskLockOk()) return 0;
  await changesSchema();
  const seen = await current();
  return tx(async (c) => {
    const got = await c.query<{ ok: boolean }>('SELECT pg_try_advisory_xact_lock($1) AS ok', [WATCH_LOCK]);
    if (!got.rows[0]?.ok) return 0;
    const prev = new Map((await c.query<{ kind: string; key: string; value: unknown }>('SELECT kind, key, value FROM settings_watch')).rows
      .map((r) => [`${r.kind}|${r.key}`, r.value]));
    const first = prev.size === 0;
    let written = 0;
    const live = new Set<string>();
    for (const s of seen) {
      const id = `${s.kind}|${s.key}`; live.add(id);
      const before = prev.get(id);
      if (before !== undefined && !first) {
        for (const ch of diffValue(before, s.value)) {
          await c.query(
            `INSERT INTO settings_changes (at, kind, key, account_id, field, before, after, source, note) VALUES ($1, $2, $3, $4, $5, $6, $7, 'watch', $8)`,
            [now, s.kind, s.key, s.account, ch.field, JSON.stringify(ch.before), JSON.stringify(ch.after), listNote(ch.before, ch.after)]);
          written++;
        }
      } else if (before === undefined && !first) {
        await c.query(
          `INSERT INTO settings_changes (at, kind, key, account_id, field, before, after, source, note) VALUES ($1, $2, $3, $4, '', NULL, $5, 'watch', 'new')`,
          [now, s.kind, s.key, s.account, JSON.stringify(s.value)]);
        written++;
      }
      if (before === undefined || canon(before) !== canon(s.value)) {
        await c.query(
          `INSERT INTO settings_watch (kind, key, value, seen_at) VALUES ($1, $2, $3, $4)
           ON CONFLICT (kind, key) DO UPDATE SET value = EXCLUDED.value, seen_at = EXCLUDED.seen_at`,
          [s.kind, s.key, JSON.stringify(s.value), now]);
      }
    }
    for (const [id, before] of prev) {
      if (live.has(id)) continue;
      const [kind, key] = id.split('|') as [string, string];
      await c.query(
        `INSERT INTO settings_changes (at, kind, key, account_id, field, before, after, source, note) VALUES ($1, $2, $3, $4, '', $5, NULL, 'watch', 'removed')`,
        [now, kind, key, kind === 'setting' ? accountOfKey(key) : null, JSON.stringify(before)]);
      await c.query('DELETE FROM settings_watch WHERE kind = $1 AND key = $2', [kind, key]);
      written++;
    }
    return written;
  });
}

export type ChangeRow = {
  id: number; at: number; kind: 'setting' | 'strategy'; key: string; accountId: number | null; field: string;
  before: unknown; after: unknown; source: 'watch' | 'backfill'; note: string;
  /** A strategy's name now ("3m time"), for a strategy row; absent otherwise or once the strategy is gone. */
  name?: string | null;
};

/** The timeline between two moments (ms), oldest first; one account's and the desk-wide ones, or every account's. */
export async function changesBetween(fromMs: number, toMs: number, account: number | null, limit = 5_000): Promise<ChangeRow[]> {
  await changesSchema();
  const r = await rows<{ id: string; at: string; kind: 'setting' | 'strategy'; key: string; account_id: string | null; field: string; before: unknown; after: unknown; source: 'watch' | 'backfill'; note: string; name: string | null }>(
    `SELECT c.id, c.at, c.kind, c.key, c.account_id, c.field, c.before, c.after, c.source, c.note, s.name
       FROM settings_changes c LEFT JOIN strategies s ON c.kind = 'strategy' AND s.id = c.key
      WHERE c.at >= $1 AND c.at < $2 AND ($3::bigint IS NULL OR c.account_id IS NULL OR c.account_id = $3)
      ORDER BY c.at, c.id LIMIT $4`, [fromMs, toMs, account, limit]);
  // A row whose two sides are the same value (the 15 Dec jsonb key-order rows, 11:59-12:05) changed nothing: not shown.
  return r.filter((x) => x.before === null || x.after === null || canon(x.before) !== canon(x.after)).map((x) => ({
    id: Number(x.id), at: Number(x.at), kind: x.kind, key: x.key, accountId: x.account_id === null ? null : Number(x.account_id),
    field: x.field, before: x.before, after: x.after, source: x.source, note: x.note, name: x.name,
  }));
}

/** A past change, from a snapshot or a change file: written as `backfill`, never twice (same moment, key and field). */
export async function backfillChanges(xs: readonly (Omit<ChangeRow, 'id' | 'source'>)[]): Promise<number> {
  await changesSchema();
  let n = 0;
  for (const x of xs) {
    const r = await rows<{ id: string }>(
      `INSERT INTO settings_changes (at, kind, key, account_id, field, before, after, source, note)
       SELECT $1, $2, $3, $4, $5, $6, $7, 'backfill', $8
        WHERE NOT EXISTS (SELECT 1 FROM settings_changes WHERE at = $1 AND key = $3 AND field = $5)
       RETURNING id`,
      [x.at, x.kind, x.key, x.accountId, x.field, JSON.stringify(x.before), JSON.stringify(x.after), x.note]);
    n += r.length;
  }
  return n;
}
