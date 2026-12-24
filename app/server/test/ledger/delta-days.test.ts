import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deltaDayRows } from '../../src/ledger/delta-days.js';
import type { WalletDay } from '../../src/ledger/wallet.js';

/** The Daily P&L chart's "Delta P&L" rows, from the ledger's kept wallet days (23 Dec 2026). */

const day = (p: Partial<WalletDay>): WalletDay => ({
  netUsd: 0, tradingUsd: 0, chargesUsd: 0, fundingUsd: 0, othersUsd: 0, transfersUsd: 0, openingUsd: null, closingUsd: null,
  entries: 0, byType: {}, unknownTypes: [], otherAssets: 0, complete: true, ...p,
});

test('[critical] a day is Delta\'s own net: profit − loss − charges, every account added, the running total kept', () => {
  const { days, partial } = deltaDayRows([
    { day: '2026-12-23', delta: day({ tradingUsd: 12, profitUsd: 20, lossUsd: 8, chargesUsd: -1.5, netUsd: 10.5, byType: { cashflow: { n: 30, usd: 12 }, commission: { n: 30, usd: -1.5 } } }) },
    { day: '2026-12-23', delta: day({ tradingUsd: 5, profitUsd: 6, lossUsd: 1, chargesUsd: -0.5, netUsd: 4.5, byType: { cashflow: { n: 10, usd: 5 } } }) },
    { day: '2026-12-22', delta: day({ tradingUsd: -4, profitUsd: 2, lossUsd: 6, chargesUsd: -1, netUsd: -5 }) },
  ]);
  assert.deepEqual(partial, []);
  assert.deepEqual(days.map((d) => d.day), ['2026-12-22', '2026-12-23']);
  const [a, b] = days;
  assert.equal(a.netUsd, -5);
  assert.equal(b.profitUsd, 26); assert.equal(b.lossUsd, 9); assert.equal(b.chargesUsd, 2);
  assert.equal(b.netUsd, 15);                    // 10.5 + 4.5, Delta's own net for the two accounts
  assert.equal(b.trades, 40);                    // the trading entries (one a fill), not the commission ones
  assert.equal(b.cumulativeUsd, 10);
});

test('a day kept before profit and loss were split is all one or the other by its sign; funding is added by its sign', () => {
  const { days } = deltaDayRows([
    { day: '2026-11-01', delta: day({ tradingUsd: -3, chargesUsd: -1, fundingUsd: 0.25 }) },
  ]);
  assert.equal(days[0].profitUsd, 0.25);
  assert.equal(days[0].lossUsd, 3);
  assert.equal(days[0].netUsd, -3.75);
});

test('an account not yet read leaves the day partial, counted from the accounts that were; a day with none read is left out', () => {
  const { days, partial } = deltaDayRows([
    { day: '2026-12-20', delta: day({ tradingUsd: 4, profitUsd: 4, lossUsd: 0, chargesUsd: -1 }) },
    { day: '2026-12-20', delta: null },
    { day: '2026-12-21', delta: null },
  ]);
  assert.deepEqual(partial, ['2026-12-20', '2026-12-21']);
  assert.deepEqual(days.map((d) => [d.day, d.netUsd]), [['2026-12-20', 3]]);
});
