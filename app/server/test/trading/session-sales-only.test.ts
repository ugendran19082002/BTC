import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { closePool, query } from '../../src/db/pool.js';
import { PgTradeStore } from '../../src/trading/store.js';
import { SettingsCache } from '../../src/db/settings.js';
import { realisedBreakdownSinceOf } from '../../src/trading/machine.js';
import { tradeCharges } from '../../src/trading/charges.js';
import { isBuyRecord } from '../../src/trading/service.js';
import type { TradeRecord } from '../../src/trading/engine.js';
import { rig, peProduct, planFor, quote } from './harness.js';

/**
 * The session loss limit counts the sales only (16 Dec 2026, owner: "session loss limit la not include buy trades"):
 * the day's buys -- the burst buys, bought to open -- are summed apart (`buysSince`) and taken off, and the day's line
 * keeps the sales' own net beside the net (`sales_net`), which a restart in a session reads its start from.
 */
after(() => closePool());
beforeEach(async () => { await new SettingsCache().load(); await PgTradeStore.open(); await query('TRUNCATE trades CASCADE'); await query('TRUNCATE trade_events'); await query('TRUNCATE mtm_samples'); });

const PE = peProduct().symbol;
const SPOT = 44_000;

/** A sale closed at a loss, saved; and a buy made from it (its fills turned over): bought at 100.5, sold at 120. */
async function day(store: PgTradeStore) {
  const r = rig({ products: [peProduct()], quotes: [quote(PE, 100.5, 101)] });
  const from = r.now() - 1;
  const plan = planFor(peProduct(), { lots: 10, stopPrice: 300, takeProfitPrice: 1 });
  await r.engine.open(plan);
  await r.engine.poll(plan.tradeId);
  r.ex.tick(quote(PE, 120, 120.5, { ts: r.now() }));
  await r.engine.closeNow(plan.tradeId, 'test close');
  await r.engine.poll(plan.tradeId);
  const sale = r.store.peek(plan.tradeId)!;
  await store.save(sale);
  const flip = (side: 'buy' | 'sell') => (side === 'buy' ? 'sell' : 'buy');
  const buyState = { ...sale.state, tradeId: 'BURST-1', fills: sale.state.fills.map((f) => ({ ...f, side: flip(f.side) })) };
  const buy = { ...sale, plan: { ...sale.plan, tradeId: 'BURST-1', action: 'buy' as const, origin: 'burst' as const }, state: buyState } as TradeRecord;
  await store.save(buy);
  return { from, sale, buy };
}

test('[critical] the day\'s buys summed apart: only the bought-to-open trades, booked and charged as the day sums them', async () => {
  const store = await PgTradeStore.open();
  const { from, sale, buy } = await day(store);
  assert.equal(isBuyRecord(sale), false);
  assert.equal(isBuyRecord(buy), true);
  const b = await store.buysSince(from, null, SPOT);
  assert.equal(b.n, 1, 'one buy, not the sale');
  assert.equal(b.realisedUsd, realisedBreakdownSinceOf(buy.state, from).realisedUsd);
  assert.ok(b.realisedUsd > 0, 'the buy made what the sale lost');
  assert.equal(b.chargesUsd, tradeCharges(buy.state, { spot: SPOT, since: from }).totalUsd);
  // What is left is the sale's own: the day less the buy.
  const all = await store.realisedBreakdownSince(from);
  assert.ok(Math.abs(all.realisedUsd - b.realisedUsd - realisedBreakdownSinceOf(sale.state, from).realisedUsd) < 1e-9);
  const charges = await store.chargesSince(from, null, SPOT);
  assert.ok(Math.abs(charges - b.chargesUsd - tradeCharges(sale.state, { spot: SPOT, since: from }).totalUsd) < 1e-9);
});

test('[critical] none bought: the sum is nothing, and the sales\' day is the day', async () => {
  const store = await PgTradeStore.open();
  assert.deepEqual(await store.buysSince(0, null, SPOT), { realisedUsd: 0, chargesUsd: 0, n: 0 });
});

test('[critical] the day\'s line keeps the sales\' net: read for the session, the net where a sample has none', async () => {
  const store = await PgTradeStore.open();
  const day = '2026-12-16';
  await store.sampleMtm({ at: 1_000, day, realisedUsd: 0, unrealisedUsd: 0, chargesUsd: 0, netUsd: -5 });
  assert.equal(await store.mtmNetAt(day, 1_500, null, true), -5, 'a sample from before: its net');
  await store.sampleMtm({ at: 2_000, day, realisedUsd: 0, unrealisedUsd: 0, chargesUsd: 0, netUsd: 3, salesNetUsd: -12 });
  assert.equal(await store.mtmNetAt(day, 2_500, null, true), -12, 'the sales\' own');
  assert.equal(await store.mtmNetAt(day, 2_500), 3, 'the line itself is the whole day, as before');
});
