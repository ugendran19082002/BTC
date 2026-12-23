import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { zstdCompressSync, zstdDecompressSync, constants as zc } from 'node:zlib';
import { rows, type Param } from '../../db/pool.js';

/**
 * The replay's day cache (owner, 23 Dec 2026: "replay speed A + B + C"): the market records a replayed day reads -- its
 * board, its minutes, its signals, the BTC and IV series -- kept in a file once read, so the next account of the same day,
 * and every later run over it, reads the file and not the desk's database. The 23 Dec profile: half to three quarters of
 * an account-day was waiting on these reads, and a study read the same day once per account and per settings variant.
 *
 *  - Only where `REPLAY_CACHE_DIR` is set: the replay worker's day process (worker.ts) and the study runs. The live API
 *    never sets it, so the desk's own reads (`volLevelNow` shares this engine) are never served from a file.
 *  - The key is the statement and its values, exactly: the same read gives the same rows, and any other read misses.
 *  - Only a settled span is kept: the read's last moment (`until`) at least `SETTLED_MS` ago. A day still running, or just
 *    over, is read from the database as before.
 *  - A file older than `REPLAY_CACHE_MAX_DAYS` is read again (a backfill or a restore of past records is picked up), and
 *    the folder is kept under `REPLAY_CACHE_MAX_GB` by the worker (`pruneDayCache`), the oldest first.
 *  - Any trouble with a file (missing, cut short, the disk full) is the database read as before, never an error.
 */

/** Raised when the rows a read returns change shape (a column added to a cached statement does that by itself). */
export const DAY_CACHE_VERSION = 1;
/** How long after a read's last moment its records are taken as settled: the minute and 10-second writers are long done. */
export const SETTLED_MS = 3 * 3_600_000;
const DAY_MS = 86_400_000;

const dirOf = (): string | null => process.env.REPLAY_CACHE_DIR || null;
const maxAgeMs = (): number => Number(process.env.REPLAY_CACHE_MAX_DAYS ?? 14) * DAY_MS;
const maxBytes = (): number => Number(process.env.REPLAY_CACHE_MAX_GB ?? 12) * 2 ** 30;

/** What this process's reads did: served from a file, read and kept, read and not kept (not settled), file trouble. */
export const dayCacheStats = { hit: 0, miss: 0, live: 0, failed: 0, ms: 0 };

export function cacheKey(sql: string, params: readonly Param[]): string {
  return createHash('sha256').update(JSON.stringify([DAY_CACHE_VERSION, sql, params])).digest('hex');
}

const fileOf = (dir: string, key: string) => join(dir, key.slice(0, 2), `${key}.v8z`);

/**
 * The rows of one market read: from the cache folder when kept and fresh, else from the database (and kept, when the span
 * is settled). `until`: the latest moment (epoch ms) the read covers.
 */
export async function marketRows<R extends Record<string, unknown>>(sql: string, params: readonly Param[], until: number, now = Date.now(), trail?: ReadTrail): Promise<R[]> {
  const dir = dirOf();
  if (!dir) { if (trail) trail.kept = false; return rows<R>(sql, params); }
  if (!(Number.isFinite(until) && until + SETTLED_MS <= now)) { dayCacheStats.live++; if (trail) trail.kept = false; return rows<R>(sql, params); }
  const t0 = Date.now();
  const key = cacheKey(sql, params), file = fileOf(dir, key);
  try {
    const st = statSync(file);
    if (now - st.mtimeMs <= maxAgeMs()) {
      const got = deserialize(zstdDecompressSync(readFileSync(file))) as { sql: string; rows: R[] };
      if (got && got.sql === sql && Array.isArray(got.rows)) {
        dayCacheStats.hit++; dayCacheStats.ms += Date.now() - t0;
        if (trail) trail.oldest = Math.min(trail.oldest, st.mtimeMs);
        return got.rows;
      }
    }
  } catch { /* not kept yet, or unreadable: read it */ }
  const out = await rows<R>(sql, params);
  dayCacheStats.miss++;
  try {
    mkdirSync(join(dir, key.slice(0, 2)), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, zstdCompressSync(serialize({ sql, rows: out }), { params: { [zc.ZSTD_c_compressionLevel]: 3 } }));
    renameSync(tmp, file);
    if (trail) trail.oldest = Math.min(trail.oldest, statSync(file).mtimeMs);
  } catch { dayCacheStats.failed++; if (trail) trail.kept = false; }
  return out;
}

/**
 * Replay speed D (owner, 23 Dec 2026): a value made only from kept reads -- a replayed day's finished board -- kept too, so
 * the next account and every later run of that day skip the unpacking as well as the reads. The rules make it the same
 * value the reads would make again:
 *  - `ReadTrail`: what the reads behind it were served from. Kept only when every one of them was a kept, settled read
 *    (`kept`), and only as long as the oldest of them would itself be (`oldest`, its file's time): when a read's file
 *    expires and is read again, the value made from it is made again too.
 *  - The key is the value's name and everything it was made with (the caller's `parts`: the day, the switches, and the
 *    code that makes it), so another day, another switch or changed code is another key.
 *  - Off unless `REPLAY_BOARD_CACHE=1` (and `REPLAY_CACHE_DIR` set). Any trouble with a file is the value made as before.
 */
export type ReadTrail = { oldest: number; kept: boolean };
export const newReadTrail = (): ReadTrail => ({ oldest: Number.POSITIVE_INFINITY, kept: true });
export const dayValueOn = (): boolean => !!dirOf() && process.env.REPLAY_BOARD_CACHE === '1';
export const dayValueStats = { hit: 0, kept: 0, failed: 0 };

const valueKeyOf = (name: string, parts: unknown): string =>
  createHash('sha256').update(JSON.stringify(['value', DAY_CACHE_VERSION, name, parts])).digest('hex');

/** A kept value, or null: not kept, too old (its oldest read would be read again), or unreadable. */
export function keptDayValue<T>(name: string, parts: unknown, now = Date.now()): T | null {
  const dir = dirOf();
  if (!dir || !dayValueOn()) return null;
  const key = valueKeyOf(name, parts), file = fileOf(dir, key), want = JSON.stringify(parts);
  try {
    const got = deserialize(zstdDecompressSync(readFileSync(file))) as { name: string; parts: string; born: number; value: T };
    if (got && got.name === name && got.parts === want && Number.isFinite(got.born) && now - got.born <= maxAgeMs()) { dayValueStats.hit++; return got.value; }
  } catch { /* not kept yet, or unreadable */ }
  return null;
}

/** Keeps a value made from `trail`'s reads -- only when every one of them was a kept read. */
export function keepDayValue(name: string, parts: unknown, value: unknown, trail: ReadTrail): void {
  const dir = dirOf();
  if (!dir || !dayValueOn() || !trail.kept || !Number.isFinite(trail.oldest)) return;
  const key = valueKeyOf(name, parts), file = fileOf(dir, key);
  try {
    mkdirSync(join(dir, key.slice(0, 2)), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, zstdCompressSync(serialize({ name, parts: JSON.stringify(parts), born: trail.oldest, value }), { params: { [zc.ZSTD_c_compressionLevel]: 3 } }));
    renameSync(tmp, file);
    dayValueStats.kept++;
  } catch { dayValueStats.failed++; }
}

/** The cache folder kept to its size and age: expired files and, past the size, the oldest; also any half-written file. */
export function pruneDayCache(dir = dirOf(), now = Date.now()): { files: number; bytes: number; removed: number } {
  if (!dir) return { files: 0, bytes: 0, removed: 0 };
  const all: { f: string; size: number; mtime: number }[] = [];
  let removed = 0;
  let subs: string[] = [];
  try { subs = readdirSync(dir); } catch { return { files: 0, bytes: 0, removed: 0 }; }
  for (const s of subs) {
    let names: string[] = [];
    try { names = readdirSync(join(dir, s)); } catch { continue; }
    for (const n of names) {
      const f = join(dir, s, n);
      try {
        const st = statSync(f);
        // A temp file left by a process that was killed mid-write: an hour old is surely dead.
        if (n.endsWith('.tmp')) { if (now - st.mtimeMs > 3_600_000) { unlinkSync(f); removed++; } continue; }
        if (now - st.mtimeMs > maxAgeMs()) { unlinkSync(f); removed++; continue; }
        all.push({ f, size: st.size, mtime: st.mtimeMs });
      } catch { /* gone meanwhile */ }
    }
  }
  all.sort((a, b) => a.mtime - b.mtime);
  let bytes = all.reduce((n, x) => n + x.size, 0);
  const cap = maxBytes();
  while (bytes > cap && all.length) {
    const x = all.shift()!;
    try { unlinkSync(x.f); removed++; } catch { /* gone */ }
    bytes -= x.size;
  }
  return { files: all.length, bytes, removed };
}
