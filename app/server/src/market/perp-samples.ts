import { migrate, type Migration } from '../db/migrate.js';
import { query, rows } from '../db/pool.js';

/**
 * The perp's price as the BTC-move exit saw it (owner, 22 Dec 2026: "replay calculation correct irukanum, best practice").
 *
 * The move exit (trading/move-exit.ts) looks every 5 seconds and judges each sale on the perp's last trade as the socket
 * heard it, against its own samples from up to 10 minutes before -- kept in memory only. The record has the perp a minute
 * at a time (`trade_flow_1m`: average, high, low) and the 10-second book one point every 10 s, so a replay could not see
 * what the desk saw: on 22 Dec at 10:56:03 the desk read BTC -0.86% in 10 min (line 0.8%) and bought back ~54 sales an
 * account; the 10-second points read -0.78% at 10:56:00 and -0.91% at 10:56:30, the minute's average -0.7%, and the replay
 * bought them back 30 s to 2 min later -- which moved the burst buy's count and changed its answer.
 *
 * So every sample a look takes is written here (one row a sample: when the socket heard it, and the price), and the
 * replay's fast exit reads these where a day has them -- the same prices at the same moments. Each account's watch
 * samples the one socket: the rows are keyed by the time heard, so the four write one row. ~17k rows a day, kept
 * `PERP_SAMPLES_KEEP_MS`. Written without waiting: a slow write never holds a look back, and a failed one is let go.
 */
export const PERP_SAMPLES_KEEP_MS = 60 * 24 * 3600_000;
const PRUNE_EVERY_MS = 3600_000;

const MIGRATIONS: Migration[] = [
  {
    id: 'market-021-perp-samples',
    up: `
      CREATE TABLE IF NOT EXISTS perp_samples (
        at  BIGINT           PRIMARY KEY,
        px  DOUBLE PRECISION NOT NULL
      );
    `,
  },
];

let ready: Promise<void> | null = null;
export function perpSamplesSchema(): Promise<void> {
  if (ready) return ready;
  ready = migrate(MIGRATIONS).then(() => {}, (e) => { ready = null; throw e; });
  return ready;
}

let lastAt = 0;
let prunedAt = 0;
/** One sample, written once (a second watch on the same price is a no-op). Never throws. */
export async function recordPerpSample(at: number, px: number, nowMs = Date.now()): Promise<void> {
  if (!(Number.isFinite(at) && at > 0 && Number.isFinite(px) && px > 0) || at === lastAt) return;
  lastAt = at;
  try {
    await perpSamplesSchema();
    await query('INSERT INTO perp_samples (at, px) VALUES ($1, $2) ON CONFLICT (at) DO NOTHING', [Math.round(at), px]);
    if (nowMs - prunedAt >= PRUNE_EVERY_MS) {
      prunedAt = nowMs;
      await query('DELETE FROM perp_samples WHERE at < $1', [nowMs - PERP_SAMPLES_KEEP_MS]);
    }
  } catch { /* a lost sample only makes a replay read the minute's average there */ }
}

/**
 * The samples between two times, oldest first (the replay). Read only -- the replay's role cannot make tables -- and
 * none where the table is not there yet (a replay before the first deploy that writes it).
 */
export async function perpSamplesBetween(from: number, to: number): Promise<{ at: number; px: number }[]> {
  try {
    const r = await rows<{ at: string; px: number }>('SELECT at, px FROM perp_samples WHERE at > $1 AND at <= $2 ORDER BY at', [from, to]);
    return r.map((x) => ({ at: Number(x.at), px: Number(x.px) }));
  } catch { return []; }
}

/** For a test: the write memory back to the start. */
export function resetPerpSamplesForTest(): void { lastAt = 0; prunedAt = 0; }
