import { migrate, type Migration } from '../db/migrate.js';
import { query, rows } from '../db/pool.js';
import { pruneOlderThan } from '../db/timescale.js';
import { OPEN_PHASES } from '../trading/store.js';
import { expiryTsOf } from './chain.js';
import { cachedBoardQuotes } from './delta.js';
import { OPTION_SNAPSHOT_EXPIRIES } from './option-snapshots.js';
import { lastPerp } from './flow.js';

/**
 * The book of every strike every ten seconds (owner, 29 Nov 2026: "held strikes mattum illa, ellaa full delta strike
 * ellaam 10 sec ... ask bid market price venum").
 *
 * The minute record (`option_snapshots_1m`) reads each contract once, as the minute opens. On 29 Nov at 15:49 the
 * P-58200's mark went from 24 to 73.9 and back to 51 inside one minute; two stops filled at 69 and 72.9 at 15:49:55,
 * and the record held only 15:49:00 (bid 37 / ask 39) and 15:50:00 (42 / 45) -- what the book was at the fill could not
 * be said. So every strike of the nearest `OPTION_SNAPSHOT_EXPIRIES` expiries -- the same contracts the minute record
 * keeps, at every delta -- and every contract a trade still holds besides, are written ten seconds apart: bid, ask,
 * their sizes, the mark, the delta, the board's own time for them, BTC, and whether a trade holds it.
 *
 * Nothing is fetched: the quotes are the board the desk already holds in memory (`cachedBoardQuotes`), and the held
 * contracts one small read of `trades`. ~207 contracts: ~1.8 M rows a day, kept `QUOTES_10S_KEEP_MS`. A TimescaleDB
 * hypertable since 25 Dec 2026, compressed after 2 days: ~70 MB a compressed day, so ~6 GB at 90 days (was ~360-420 MB
 * a day uncompressed). Its own table: the replays read the minute record and are not slowed by it.
 */
export const QUOTES_10S_EVERY_MS = 10_000;
/**
 * Ninety days of it, then the oldest go (owner, 25 Dec 2026: "keep 10-second data 90 days after 28 Dec"; thirty before):
 * "what did the book do around this fill", and the replays' 10-second days. The DB's own retention policy drops them
 * (`pruneOlderThan` skips its DELETE while one exists); this is the same keep for the DELETE fallback and the convert tool.
 */
export const QUOTES_10S_KEEP_MS = 90 * 24 * 3600_000;
/** How often the old rows are taken off: an hour is plenty, and the delete is not run on every write. */
const PRUNE_EVERY_MS = 3600_000;

const MIGRATIONS: Migration[] = [
  {
    id: 'market-quotes-10s-001',
    up: `
      CREATE TABLE IF NOT EXISTS option_quotes_10s (
        at        BIGINT           NOT NULL,
        symbol    TEXT             NOT NULL,
        bid       DOUBLE PRECISION,
        ask       DOUBLE PRECISION,
        mark      DOUBLE PRECISION,
        bid_size  DOUBLE PRECISION,
        ask_size  DOUBLE PRECISION,
        delta     DOUBLE PRECISION,
        quote_at  BIGINT,
        spot      DOUBLE PRECISION,
        held      BOOLEAN          NOT NULL DEFAULT false,
        PRIMARY KEY (symbol, at)
      );
      CREATE INDEX IF NOT EXISTS option_quotes_10s_at ON option_quotes_10s (at);
    `,
  },
];

let ready: Promise<void> | null = null;
export function quotes10sSchema(): Promise<void> {
  if (ready) return ready;
  ready = migrate(MIGRATIONS).then(() => {}, (e) => { ready = null; throw e; });
  return ready;
}

/**
 * The contracts any account holds now: every trade not flat and not given up, all accounts.
 *
 * Named as the open phases, not as "not flat, not aborted" (23 Dec 2026, speed audit): the same trades -- those are the
 * only two closed phases (types.ts) -- but a NOT IN reads all ~143,000 rows of the table every ten seconds, and this
 * reads the ~1,300 open ones by the open-trades index.
 */
export async function heldSymbols(): Promise<string[]> {
  const r = await rows<{ symbol: string }>(`SELECT DISTINCT symbol FROM trades WHERE phase IN ${OPEN_PHASES}`);
  return r.map((x) => x.symbol);
}

export type BoardQuote = { symbol: string; bid: number | null; ask: number | null; bidSize: number | null; askSize: number | null; mark: number | null; ts: number; delta: number | null };
export type Quotes10sDeps = {
  held: () => Promise<readonly string[]>;
  board: () => readonly BoardQuote[];
  spot: () => number | null;
};
const LIVE: Quotes10sDeps = { held: heldSymbols, board: cachedBoardQuotes, spot: () => lastPerp()?.price ?? null };

/** The nearest `n` expiry codes still to come among these symbols (`C-BTC-58200-291126` -> `291126`). */
export function nearestExpiries(symbols: readonly string[], nowSec: number, n = OPTION_SNAPSHOT_EXPIRIES): Set<string> {
  const codes = [...new Set(symbols.map((s) => s.split('-').pop() ?? ''))]
    .filter((c) => /^\d{6}$/.test(c) && expiryTsOf(c) > nowSec)
    .sort((a, b) => expiryTsOf(a) - expiryTsOf(b))
    .slice(0, n);
  return new Set(codes);
}

let prunedAt = 0;
/**
 * One reading on the ten-second bucket: every strike of the nearest expiries, and the held contracts besides. The bucket is part of the key, so a
 * double tick or a restart cannot write it twice. A contract the board has no price for is left out rather than written
 * empty. Returns the rows written.
 */
export async function captureQuotes10s(nowMs: number, deps: Quotes10sDeps = LIVE): Promise<number> {
  await quotes10sSchema();
  const at = Math.floor(nowMs / QUOTES_10S_EVERY_MS) * QUOTES_10S_EVERY_MS;
  const spot = deps.spot();
  const held = new Set(await deps.held());
  const board = deps.board();
  const near = nearestExpiries(board.map((q) => q.symbol), Math.floor(nowMs / 1000));
  const out: (string | number | boolean | null)[][] = [];
  for (const q of board) {
    const isHeld = held.has(q.symbol);
    if (!isHeld && !near.has(q.symbol.split('-').pop() ?? '')) continue;
    if (q.bid === null && q.ask === null && q.mark === null) continue;
    out.push([at, q.symbol, q.bid, q.ask, q.mark, q.bidSize, q.askSize, q.delta, Number.isFinite(q.ts) ? q.ts : null, spot, isHeld]);
  }
  const W = 11;
  // In slices, so one statement never carries more than Postgres's 65,535 parameters, however wide the board gets.
  for (let i = 0; i < out.length; i += 500) {
    const part = out.slice(i, i + 500);
    const values = part.map((_, r) => `(${Array.from({ length: W }, (__, c) => `$${r * W + c + 1}`).join(', ')})`).join(', ');
    await query(
      `INSERT INTO option_quotes_10s (at, symbol, bid, ask, mark, bid_size, ask_size, delta, quote_at, spot, held) VALUES ${values}
       ON CONFLICT (symbol, at) DO NOTHING`,
      part.flat(),
    );
  }
  if (nowMs - prunedAt >= PRUNE_EVERY_MS) {
    prunedAt = nowMs;
    await pruneOlderThan('option_quotes_10s', at - QUOTES_10S_KEEP_MS);
  }
  return out.length;
}

/** A contract's ten-second book between two times, oldest first. */
export async function quotes10sBetween(symbol: string, from: number, to: number) {
  await quotes10sSchema();
  return rows<{ at: string; bid: number | null; ask: number | null; mark: number | null; bid_size: number | null; ask_size: number | null; delta: number | null; quote_at: string | null; spot: number | null; held: boolean }>(
    'SELECT at, bid, ask, mark, bid_size, ask_size, delta, quote_at, spot, held FROM option_quotes_10s WHERE symbol = $1 AND at BETWEEN $2 AND $3 ORDER BY at',
    [symbol, from, to],
  );
}

/** For a test: the prune clock back to the start. */
export function resetQuotes10sForTest(): void { prunedAt = 0; }
