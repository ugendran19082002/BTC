import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  QUOTES_10S_EVERY_MS, QUOTES_10S_KEEP_MS, captureQuotes10s, nearestExpiries, quotes10sBetween, quotes10sSchema, resetQuotes10sForTest,
  type BoardQuote, type Quotes10sDeps,
} from '../../src/market/quotes-10s.js';
import { closePool, query, rows } from '../../src/db/pool.js';

/**
 * Every strike's book every ten seconds (29 Nov 2026). At 15:49:55 two stops on the P-58200 filled at 69 and 72.9;
 * the minute record held 15:49:00 (bid 37 / ask 39) and 15:50:00 (42 / 45) and nothing between.
 */
const T0 = Math.floor(Date.UTC(2026, 10, 29, 10, 19, 0) / QUOTES_10S_EVERY_MS) * QUOTES_10S_EVERY_MS;
const PE = 'P-BTC-58200-291126', CE = 'C-BTC-60000-291126', NEXT = 'P-BTC-57000-301126', FAR = 'C-BTC-70000-261226';
const q = (symbol: string, bid: number | null, ask: number | null, mark: number | null, delta: number | null = -0.1): BoardQuote =>
  ({ symbol, bid, ask, mark, bidSize: 100, askSize: 50, ts: T0 - 300, delta });
const deps = (board: BoardQuote[], held: string[] = []): Quotes10sDeps => ({ held: async () => held, board: () => board, spot: () => 58_260 });

beforeEach(async () => { await quotes10sSchema(); await query('TRUNCATE option_quotes_10s'); resetQuotes10sForTest(); });
after(() => closePool());

test('[critical] every strike of the nearest two expiries on the ten-second bucket, at any delta: bid, ask, mark, sizes, delta, time, BTC', async () => {
  const n = await captureQuotes10s(T0 + 4_000, deps([q(PE, 37, 39, 41.96, -0.12), q(CE, 1, 1.5, 1.2, 0.01), q(NEXT, 5, 6, 5.5, -0.6), q(FAR, 50, 52, 51, 0.3)]));
  assert.equal(n, 3, 'the 29th and 30th, at deltas 0.01 to 0.6; not the far expiry');
  const [r] = await quotes10sBetween(PE, T0 - 1, T0 + 1);
  assert.equal(Number(r!.at), T0, 'on the bucket the time falls in');
  assert.deepEqual([r!.bid, r!.ask, r!.mark, r!.bid_size, r!.ask_size, r!.delta, Number(r!.quote_at), r!.spot, r!.held], [37, 39, 41.96, 100, 50, -0.12, T0 - 300, 58_260, false]);
});

test('[critical] a held contract is written wherever it is, and says it is held', async () => {
  await captureQuotes10s(T0, deps([q(PE, 37, 39, 42), q(FAR, 50, 52, 51)], [FAR]));
  const held = await rows<{ symbol: string; held: boolean }>('SELECT symbol, held FROM option_quotes_10s ORDER BY symbol');
  assert.deepEqual(held.map((x) => [x.symbol, x.held]), [[FAR, true], [PE, false]]);
});

test('[critical] the bucket is part of the key: a double tick or a restart cannot write it twice', async () => {
  await captureQuotes10s(T0 + 1_000, deps([q(PE, 37, 39, 42)]));
  await captureQuotes10s(T0 + 9_000, deps([q(PE, 60, 69, 74)]));
  await captureQuotes10s(T0 + QUOTES_10S_EVERY_MS, deps([q(PE, 42, 45, 43.7)]));
  const r = await quotes10sBetween(PE, T0, T0 + QUOTES_10S_EVERY_MS);
  assert.deepEqual(r.map((x) => x.ask), [39, 45], 'the first reading of a bucket stands; the next bucket is its own');
});

test('a contract with no price on the board is left out -- not written as blanks; no board, nothing written', async () => {
  assert.equal(await captureQuotes10s(T0, deps([q(PE, 37, 39, 42), q(CE, null, null, null)])), 1);
  assert.equal(await captureQuotes10s(T0 + QUOTES_10S_EVERY_MS, deps([])), 0);
});

test('the nearest expiries: those still to come, soonest first', () => {
  const now = Math.floor(Date.UTC(2026, 10, 29, 10, 0) / 1000);
  assert.deepEqual([...nearestExpiries([PE, NEXT, FAR, 'P-BTC-1-281126'], now)].sort(), ['291126', '301126']);
});

test('[critical] kept ninety days (thirty before 28 Dec 2026): older rows go on the next prune', async () => {
  await query('INSERT INTO option_quotes_10s (at, symbol, bid, ask, mark) VALUES ($1, $2, 1, 2, 1.5), ($3, $2, 3, 4, 3.5)',
    [T0 - QUOTES_10S_KEEP_MS - QUOTES_10S_EVERY_MS, PE, T0 - QUOTES_10S_KEEP_MS + QUOTES_10S_EVERY_MS]);
  await captureQuotes10s(T0, deps([q(PE, 37, 39, 42)]));
  const left = await rows<{ at: string }>('SELECT at FROM option_quotes_10s ORDER BY at');
  assert.deepEqual(left.map((x) => Number(x.at)), [T0 - QUOTES_10S_KEEP_MS + QUOTES_10S_EVERY_MS, T0], 'only the one past the keep (ninety days) is gone');
});
