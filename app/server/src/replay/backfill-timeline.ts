import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { diffValue, ignoredSetting, listNote, backfillChanges, type ChangeRow } from './changes.js';

/**
 * The settings timeline before the watcher (owner, 15 Dec 2026: "log from now + backfill"): the evening method watch
 * has kept the desk's strategies and settings each day at 17:29 IST since 6 Dec (docs/watch/days/<D>/live-strats.json,
 * live-settings.json). Two days side by side give what changed between them; each change is dated at the later
 * snapshot, and its note says the window it happened in. Same keys and shapes as the watcher writes.
 *
 * Run: `tsx src/replay/backfill-timeline.ts <days-dir>` prints what it would write; add `--write` to write it.
 */

type StratRow = { id: number | string; broker_account_id: number | string | null; enabled: boolean; name: string; config: unknown };
type Snapshot = { day: string; strategies: StratRow[]; settings: [string, unknown][] };
type Row = Omit<ChangeRow, 'id' | 'source'>;

const accountOfKey = (key: string): number | null => { const m = /@(\d+)$/.exec(key); return m ? Number(m[1]) : null; };
const parse = (v: unknown): unknown => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return v; } };
/** 17:29 IST on that day, in ms. */
export const snapshotAt = (day: string) => Date.parse(`${day}T17:29:00+05:30`);

function keyed(s: Snapshot): Map<string, { kind: 'setting' | 'strategy'; key: string; account: number | null; value: unknown }> {
  const m = new Map<string, { kind: 'setting' | 'strategy'; key: string; account: number | null; value: unknown }>();
  for (const [k, v] of s.settings) if (!ignoredSetting(k)) m.set(`setting|${k}`, { kind: 'setting', key: k, account: accountOfKey(k), value: parse(v) });
  for (const r of s.strategies) {
    m.set(`strategy|${r.id}`, {
      kind: 'strategy', key: String(r.id), account: r.broker_account_id === null ? null : Number(r.broker_account_id),
      value: { enabled: r.enabled, name: r.name, config: r.config },
    });
  }
  return m;
}

/** What changed from one snapshot to the next, as timeline rows dated at the later one. */
export function diffSnapshots(prev: Snapshot, next: Snapshot): Row[] {
  const a = keyed(prev), b = keyed(next), at = snapshotAt(next.day);
  const window = `between ${prev.day} 17:29 and ${next.day} 17:29`;
  const out: Row[] = [];
  for (const [id, x] of b) {
    const was = a.get(id);
    if (!was) { out.push({ at, kind: x.kind, key: x.key, accountId: x.account, field: '', before: null, after: x.value, note: `new, ${window}` }); continue; }
    for (const ch of diffValue(was.value, x.value)) {
      const n = listNote(ch.before, ch.after);
      out.push({ at, kind: x.kind, key: x.key, accountId: x.account, field: ch.field, before: ch.before, after: ch.after, note: n ? `${n}, ${window}` : window });
    }
  }
  for (const [id, x] of a) {
    if (!b.has(id)) out.push({ at, kind: x.kind, key: x.key, accountId: x.account, field: '', before: x.value, after: null, note: `removed, ${window}` });
  }
  return out;
}

/** Every day's snapshot in a folder, oldest first; a day missing either file is left out. */
export function readSnapshots(dir: string): Snapshot[] {
  return readdirSync(dir).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort()
    .filter((d) => existsSync(join(dir, d, 'live-strats.json')) && existsSync(join(dir, d, 'live-settings.json')))
    .map((d) => ({
      day: d,
      strategies: JSON.parse(readFileSync(join(dir, d, 'live-strats.json'), 'utf8')) as StratRow[],
      settings: (JSON.parse(readFileSync(join(dir, d, 'live-settings.json'), 'utf8')) as [string, unknown][]),
    }));
}

export function timelineFrom(snaps: readonly Snapshot[]): Row[] {
  const out: Row[] = [];
  for (let i = 1; i < snaps.length; i++) out.push(...diffSnapshots(snaps[i - 1]!, snaps[i]!));
  return out;
}

if (process.argv[1]?.endsWith('backfill-timeline.ts')) {
  const dir = process.argv[2];
  if (!dir) { console.error('usage: backfill-timeline.ts <days-dir> [--write]'); process.exit(2); }
  const snaps = readSnapshots(dir);
  const rows = timelineFrom(snaps);
  const byDay = new Map<string, number>();
  for (const r of rows) { const d = new Date(r.at + 5.5 * 3_600_000).toISOString().slice(0, 10); byDay.set(d, (byDay.get(d) ?? 0) + 1); }
  console.log(`${snaps.length} snapshots (${snaps[0]?.day ?? '-'} .. ${snaps.at(-1)?.day ?? '-'}), ${rows.length} changes`);
  for (const [d, n] of byDay) console.log(`  ${d}: ${n}`);
  if (process.argv.includes('--write')) {
    backfillChanges(rows).then((n) => { console.log(`written ${n} (the rest were there already)`); process.exit(0); }, (e) => { console.error(e); process.exit(1); });
  }
}
