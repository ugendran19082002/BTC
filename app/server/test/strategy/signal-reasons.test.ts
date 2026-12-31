import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SIGNAL_REASONS, signalCounts, signalEntryOf, signalReasons } from '../../src/strategy/signal-reasons.js';

/**
 * Why a signal was not taken, as keys (20 Oct 2026, owner: "Not taken: sub-tabs by reason"). The sentences are the
 * runner's own, as the journal kept them on the live desk over 13-20 Oct (5,926 not taken, every one of them a kind).
 */
const name = '#55 Pulled wall (spoof / pull) SELL | ';
const cases: [string, string, string[]][] = [
  ['skipped', 'SL too near: the perp entry 81645 to the SL 81705 is 61 pts — this strategy takes 5m signals only at 250 pts or more', ['sl-min']],
  ['skipped', 'SL too near: the perp entry 81645 to the SL 81705 is 61 pts — this strategy takes 5m signals only at 250 pts or more; TGT too near: the perp entry 81645 to the TGT 81578 is 67 pts — this strategy takes 5m signals only at 100 pts or more', ['sl-min', 'tgt-min']],
  ['skipped', 'SL too far: the perp entry 81645 to the SL 82705 is 1061 pts — this strategy takes timeframe-chain signals only at 900 pts or less', ['sl-max']],
  ['skipped', 'TGT too far: the perp entry 81645 to the TGT 80000 is 1645 pts — this strategy takes 1h signals only at 1200 pts or less', ['tgt-max']],
  ['skipped', 'inside the no-entry window 4:00 PM – 5:25 PM — no new entry until 5:25 PM', ['no-entry']],
  ['skipped', 'the PE side is switched off for this strategy — it sells CE only', ['side-off']],
  // The minimum score (10 Nov 2026), with a score and without one; a method named for a score is not one.
  ['skipped', 'score too low: this signal scores 19 — this strategy takes 5m signals only at a score of 20 or more', ['score-min']],
  ['skipped', 'score too low: this signal has no score — this strategy takes timeframe-chain signals only at a score of 30 or more', ['score-min']],
  ['skipped', 'the desk already has 200 open (positions and working orders, all strategies) -- at most 200 at once across all', ['desk-max']],
  ['skipped', 'the desk already has 160 PE open -- at most 160 PE at once (80% of the 200)', ['side-max']],
  ['skipped', 'the desk already has 10 open on PE 83000 -- at most 10 on one strike (10% of the 100)', ['strike-max']],
  ['skipped', 'the desk already has 10 open on CE 85200 -- at most 9 on one strike (10% of the 88) · block 2, from 1:00 PM', ['strike-max']],
  ['skipped', 'already 5 of its trades open (5 live) -- at most 5', ['own-max']],
  ['skipped', 'already 1 of its trade open (1 would-sell) -- at most 1', ['own-max']],
  ['skipped', 'the perp filled at 81645 300s ago -- too late to enter (a 5m signal within 120s)', ['late']],
  ['skipped', 'the perp filled at 81645 and was out (SL) in the same moment', ['over']],
  ['skipped', "the perp is at 81900 now, already at the signal's SL 81791 -- over before it could be entered", ['over']],
  ['skipped', 'no live option board', ['no-board']],
  ['skipped', 'the nearest expiry is not the daily contract', ['no-board']],
  // A refusal: the order's own SL and TGT are not reasons -- only what follows "refused:".
  ['refused', 'sell PE 81400 x1 @ 9 (delta 0.08) · perp filled 81645 · perp SL 81791 · TGT 81578 -- refused: This one pays 9 and the desk will not sell below 10 — the same margin is at risk either way, so a cheaper option is the same risk for less pay.', ['premium']],
  ['refused', 'sell CE 82400 x1 @ 13 (delta 0.1) · perp filled 81645 · perp SL 81791 · TGT 81578 -- refused: Spread is 12.5%, limit is 10% for an order that crosses it.; This one pays 9 and the desk will not sell below 10 — the same margin is at risk either way, so a cheaper option is the same risk for less pay.', ['spread', 'premium']],
  ['refused', 'sell PE 81400 x1 @ 13 · perp filled 81645 · perp SL 81791 · TGT 81578 -- refused: Worst case $40 exceeds the $-2 left in today\'s loss budget.', ['loss-limit']],
  ['refused', 'sell CE 82400 x1 @ 13 (delta 0.1) · perp filled 81645 · perp SL skipped · TGT skipped -- refused: Delta refused the request (max_orders_count_exceeded).', ['delta']],
  ['refused', 'sell PE 81400 x1 @ 13 -- refused: could not set 10x leverage: Delta refused the request (market_disrupted_cancel_only_mode).', ['delta']],
  // Delta itself has the contract stopped (31 Dec 2026): Other until then -- the old sentence and the new one.
  ['refused', 'sell CE 53200 x1 @ 77 (delta 0.10) · 100x by its price · perp filled 51064 · perp SL skipped · TGT skipped -- refused: Contract is halted.', ['halted']],
  ['refused', 'sell CE 53200 x1 @ 77 (delta 0.10) · perp filled 51064 -- refused: Delta Exchange stopped trading on this contract (Delta: disrupted_post_only) -- Contract is halted.', ['halted']],
  ['refused', 'PE: no strike out of the money with a delta at or under 0.1 · high volatility (ATM IV): Δ ≤ 0.08', ['no-strike']],
  ['refused', 'refused: PE 81400 has no offer to buy at', ['no-strike']],
  // Other until 2 Nov 2026: the quote's age, and the momentum guard -- each as the desk wrote it that day.
  ['refused', 'sell PE 77200 x1 @ 23 (delta 0.09) · perp filled 110250 · perp SL skipped · TGT skipped -- refused: Last quote is 3.9s old.', ['stale-quote']],
  ['refused', 'sell CE 82400 x1 @ 13 (delta 0.1) · perp at 110250 · perp SL · TGT none (a re-entry: the option\'s own exits) -- refused: Last quote is 6.2s old.; Spread is 12.0%, limit is 10% for an order that crosses it.', ['stale-quote', 'spread']],
  ['skipped', 'the perp is up 312 pts in the last hour (109800 to 110112) -- the momentum guard sells no call after a rise of 250 or more', ['momentum']],
  // The distance skip (7 Dec 2026): the side's strike too far from BTC for the session's line.
  ['skipped', 'distance skip: the PE 0.14 delta strike is 3.80% from BTC, at or over 3.5% (10:00–13:00) -- too far out to sell now', ['distance-skip']],
  ['failed', 'something nobody wrote a kind for', ['other']],
];

test('[critical] each of the runner\'s sentences read back into its kinds, a refusal by what follows "refused:" alone', () => {
  for (const [status, detail, want] of cases) assert.deepEqual(signalReasons(status, `${name}${detail}`), want, detail.slice(0, 80));
  for (const k of cases.flatMap((c) => c[2])) assert.ok((SIGNAL_REASONS as readonly string[]).includes(k), k);
});

test('a signal taken has no reason', () => {
  for (const s of ['placed', 'would-place', 'claimed']) assert.deepEqual(signalReasons(s, `${name}live orders off: would sell PE 81400`), []);
});

test('[critical] a range counted: taken and its real orders, not taken, and each kind -- a signal with two under both', () => {
  const lines = [
    { status: 'placed', detail: 'sell PE 81400 x1 @ 13' },
    { status: 'would-place', detail: 'live orders off: would sell PE 81400' },
    ...cases.map(([status, detail]) => ({ status, detail: `${name}${detail}` })),
  ];
  const c = signalCounts(lines);
  assert.equal(c.all, cases.length + 2);
  assert.equal(c.taken, 2);
  assert.equal(c.placed, 1, 'only the real order');
  assert.equal(c.notTaken, cases.length);
  assert.equal(c.byReason['sl-min'], 2, 'the SL-and-TGT signal is under SL too');
  assert.equal(c.byReason['tgt-min'], 1);
  assert.equal(c.byReason.premium, 2, 'the spread-and-premium refusal is under premium too');
  assert.equal(c.byReason.other, 1);
  assert.equal(Object.values(c.byReason).reduce((a, n) => a + (n ?? 0), 0), cases.flatMap((x) => x[2]).length);
  assert.deepEqual(signalCounts([]), { all: 0, taken: 0, placed: 0, takenBy: { signal: 0, swap: 0, sl: 0, tgt: 0 }, notTaken: 0, byReason: {} });
});

test('[critical] how a signal entered (2 Nov 2026): on its own signal, or a re-entry after an SL or a target -- read from its sentence, before the bar', () => {
  assert.equal(signalEntryOf('#1 Breakout BUY | live orders off: would sell PE 81400 x1 @ 13'), 'signal');
  assert.equal(signalEntryOf('#1 Breakout BUY · re-entry after SL 1 (of P-1) | live orders off: would sell PE 81400 x1 @ 13'), 'sl');
  assert.equal(signalEntryOf('#1 Breakout SELL · re-entry after SL 2/2 (of P-1) · trade 2 of 2 | sell CE 86000 x1 @ 9'), 'sl', 'the first shape, n/max');
  assert.equal(signalEntryOf('#1 Breakout BUY · re-entry after target 3 (of P-1) | sell PE 81400 x1 @ 13'), 'tgt');
  assert.equal(signalEntryOf('#1 Breakout BUY | the note says re-entry after SL somewhere after the bar'), 'signal', 'only the name part counts');
  assert.equal(signalEntryOf('sell PE 81400 x1 @ 13'), 'signal');
  const c = signalCounts([
    { status: 'placed', detail: '#1 Breakout BUY | sell PE 81400 x1 @ 13' },
    { status: 'would-place', detail: '#1 Breakout BUY · re-entry after SL 1 (of a) | live orders off: would sell PE 81400' },
    { status: 'placed', detail: '#1 Breakout BUY · re-entry after SL 1 (of a) · trade 2 of 2 | sell PE 81400 x1 @ 13' },
    { status: 'placed', detail: '#1 Breakout BUY · re-entry after target 1 (of b) | sell PE 81400 x1 @ 13' },
    { status: 'skipped', detail: '#1 Breakout BUY · re-entry after SL 1 (of c) | the momentum guard sells no call after a rise of 250 or more' },
  ]);
  assert.deepEqual([c.taken, c.takenBy], [4, { signal: 1, swap: 0, sl: 2, tgt: 1 }], 'a re-entry not taken is under Not taken, not here');
  assert.equal(c.notTaken, 1);
});

test('[critical] swap on every signal (21 Nov 2026): a signal sold after buying back an open sale is a swap entry too -- "not swapped" is a signal entry', () => {
  const every = '#3 Retest SELL | sell CE 92000 x2 @ 12 · perp at 91200 · swapped: bought back C-BTC-91500-221126 sold @ 30 (84% kept)';
  assert.equal(signalEntryOf(every), 'swap');
  assert.equal(signalEntryOf('#3 Retest SELL | sell CE 92000 x2 @ 12 · not swapped: Delta\'s quota for this account is at 72%'), 'signal');
  assert.equal(signalEntryOf('#3 Retest SELL | sell CE 92000 x2 @ 12 · not swapped: the buy-back of C-1 did not go (no answer)'), 'signal');
  assert.equal(signalEntryOf('#1 Breakout BUY · re-entry after SL 1 (of P-1) | sell PE 81400 x1 @ 13 · swapped: bought back X sold @ 9 (85% kept)'), 'sl', 'a re-entry stays a re-entry');
  const c = signalCounts([
    { status: 'placed', detail: every },
    { status: 'placed', detail: '#54 X SELL | sell CE 66000 x2 @ 14 · made room: bought back C-1 sold @ 40 (75% kept)' },
    { status: 'placed', detail: '#1 Breakout BUY | sell PE 81400 x1 @ 13' },
  ]);
  assert.deepEqual(c.takenBy, { signal: 1, swap: 2, sl: 0, tgt: 0 }, 'both kinds of swap counted as Swap entry');
});

test('[critical] a swap entry (17 Nov 2026): taken at a full cap by buying back an open sale -- its own kind, counted apart', () => {
  const swap = '#54 Liquidity replenishment SELL | sell CE 66000 x2 @ 14 · perp at 65120 · perp SL skipped · TGT skipped · made room: bought back C-BTC-65800-171126 sold @ 41.5 (78% kept)';
  assert.equal(signalEntryOf(swap), 'swap');
  assert.equal(signalEntryOf('#1 Breakout BUY · re-entry after SL 1 (of P-1) | sell PE 81400 x1 @ 13 · made room: bought back X sold @ 9 (80% kept)'), 'sl', 'a re-entry stays a re-entry');
  const c = signalCounts([
    { status: 'placed', detail: swap },
    { status: 'placed', detail: '#1 Breakout BUY | sell PE 81400 x1 @ 13' },
    { status: 'skipped', detail: '#1 Breakout BUY | the desk already has 300 open (positions and working orders, all strategies) -- at most 300 at once across all -- no open sale has kept 70% of its premium to make room' },
  ]);
  assert.deepEqual(c.takenBy, { signal: 1, swap: 1, sl: 0, tgt: 0 });
  assert.equal(c.notTaken, 1, 'a cap with nothing to swap stays not taken');
});
