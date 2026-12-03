import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { resampleTf, HIERARCHY_TIMEFRAMES } from '../../src/market/moves.js';
import type { Candle } from '../../src/market/delta.js';

/**
 * The frames the owner's hierarchy spec (`git show b9b5499^:docs/New.md`)
 * needs that Delta India does not serve.
 *
 * Measured 26 Sep 2026 against the live endpoint: 30m, 2h and 6h all return
 * bars; **12h returns none**. So the 12-hour frame is folded from 6-hour ones,
 * and the fold has to land on the boundary every other chart would draw, or
 * the slowest and highest-weighted row in the ladder is describing a bar
 * nobody else can see.
 */

/** Six-hour bars starting at a given epoch second. */
function sixes(from: number, n: number, closes?: readonly number[]): Candle[] {
  return Array.from({ length: n }, (_, i) => ({
    time: from + i * 21_600,
    open: 100 + i,
    high: 110 + i,
    low: 90 + i,
    close: closes?.[i] ?? 100 + i,
    volume: 10,
  }));
}

const NOON = 1_700_000_000 - (1_700_000_000 % 43_200); // a 12-hour boundary

describe('folding 6h bars into 12h', () => {
  test('[critical] two 6h bars become one 12h bar: first open, last close, extreme high and low', () => {
    const bars = sixes(NOON, 2, [100, 200]);
    const out = resampleTf(bars, 2);
    assert.equal(out.length, 1);
    assert.equal(out[0]!.time, NOON);
    assert.equal(out[0]!.open, bars[0]!.open);
    assert.equal(out[0]!.close, 200);
    assert.equal(out[0]!.high, Math.max(bars[0]!.high, bars[1]!.high));
    assert.equal(out[0]!.low, Math.min(bars[0]!.low, bars[1]!.low));
    assert.equal(out[0]!.volume, 20);
  });

  test('[critical] the fold lands on 00:00 and 12:00 UTC, not on whatever arrived first', () => {
    // Start one bar BEFORE a boundary: that bar must be dropped, not paired.
    const bars = sixes(NOON - 21_600, 5);
    const out = resampleTf(bars, 2);
    for (const b of out) assert.equal(b.time % 43_200, 0, `${b.time} is not a 12-hour boundary`);
    assert.equal(out[0]!.time, NOON);
  });

  test('a trailing half-pair is dropped rather than shown as a whole bar', () => {
    const out = resampleTf(sixes(NOON, 5), 2);
    assert.equal(out.length, 2, 'the odd fifth bar was emitted as a complete 12h bar');
  });

  test('folding by one is a copy, not a shared reference', () => {
    const bars = sixes(NOON, 3);
    const out = resampleTf(bars, 1);
    assert.deepEqual(out, bars);
    assert.notEqual(out[0], bars[0]);
  });

  test('too few bars to know the step is no bars, not a guess', () => {
    assert.deepEqual(resampleTf([], 2), []);
    assert.deepEqual(resampleTf(sixes(NOON, 1), 2), []);
  });

  test('a fold never invents a price outside what it folded', () => {
    const bars = sixes(NOON, 20);
    const out = resampleTf(bars, 2);
    const hi = Math.max(...bars.map((b) => b.high));
    const lo = Math.min(...bars.map((b) => b.low));
    for (const b of out) {
      assert.ok(b.high <= hi && b.low >= lo);
      assert.ok(b.high >= b.low);
    }
  });
});

describe('the hierarchy list', () => {
  test('[critical] it is exactly the frames the hierarchy spec names, coarsest first', () => {
    assert.deepEqual([...HIERARCHY_TIMEFRAMES], ['12h', '6h', '4h', '2h', '1h', '30m', '15m', '5m', '1m']);
  });
});

describe('folding 5m bars into 10m (3 Dec 2026, the signal timeframe 10m: entry/read.ts)', () => {
  const fives = (from: number, n: number): Candle[] => Array.from({ length: n }, (_, i) => ({
    time: from + i * 300, open: 100 + i, high: 110 + i, low: 90 - i, close: 101 + i, volume: 5,
  }));
  // 10:00 IST is 04:30 UTC: a ten-minute boundary, as every IST ten minutes is (the offset, 19,800 s, is a multiple of 600).
  const TEN = 1_796_000_000 - (1_796_000_000 % 600);
  test('[critical] two closed 5m bars make one 10m bar on the IST ten-minute grid; the lone 5m bar of a forming 10m is left out', () => {
    // From a :05 bar: it is dropped (the 10m it belongs to began before the data), then :10+:15 and :20+:25, then :30 alone.
    const out = resampleTf(fives(TEN + 300, 6), 2);
    assert.deepEqual(out.map((b) => b.time), [TEN + 600, TEN + 1_200]);
    assert.ok(out.every((b) => ((b.time + 19_800) % 600) === 0), 'on the IST grid');
    assert.deepEqual(out[0], { time: TEN + 600, open: 101, high: 112, low: 88, close: 103, volume: 10 });
  });
});
