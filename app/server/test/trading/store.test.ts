import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { PgTradeStore } from '../../src/trading/store.js';
import { SettingsCache } from '../../src/db/settings.js';
import { closePool, query } from '../../src/db/pool.js';
import { initialTrade } from '../../src/trading/machine.js';
import type { TradeRecord } from '../../src/trading/engine.js';

/**
 * The journal.
 *
 * The bug these exist for: the upsert listed phase, position, state and
 * updated_at, and left `plan` out. So a plan was written once on insert and
 * never again -- every later change was lost on the next read. The exits moved
 * on the exchange and reverted on the screen, which read like the update
 * silently failing when in fact only the record of it did.
 */

// One database for the file; each case starts the journal empty. The settings
// module owns the schema the journal lives in, so it is loaded first, as at boot.
const fresh = async () => {
  await new SettingsCache().load();
  const store = await PgTradeStore.open();
  await query('TRUNCATE trades CASCADE');
  return store;
};
after(() => closePool());

const record = (over: Partial<TradeRecord['plan']> = {}): TradeRecord => ({
  state: initialTrade({
    tradeId: 't1', symbol: 'P-BTC-76800-090926', productId: 1,
    optionSide: 'PE', requestedSize: 1, at: 1_000,
  }),
  plan: {
    tradeId: 't1', symbol: 'P-BTC-76800-090926', optionSide: 'PE', lots: 1, leverage: 200,
    entry: { type: 'limit', limitPrice: 31, timeoutMs: 0, marketFallback: false, chase: null },
    takeProfitPrice: 1.9, stopPrice: null,
    expect: { underlying: 'BTC', optionSide: 'PE', strike: 76_800, expiryTs: 1 },
    ...over,
  },
  events: [],
});

test('[critical] a changed plan survives being written again', async () => {
  const store = await fresh();
  const rec = record();
  await store.save(rec);

  rec.plan = { ...rec.plan, takeProfitPrice: 25.1 };
  await store.save(rec);

  assert.equal((await store.get('t1'))!.plan.takeProfitPrice, 25.1, 'the move was lost on the next read');
});

test('every part of the plan is kept, not only the price', async () => {
  const store = await fresh();
  const rec = record();
  await store.save(rec);

  rec.plan = { ...rec.plan, stopPrice: 80, lots: 4, leverage: 50 };
  await store.save(rec);

  const back = (await store.get('t1'))!.plan;
  assert.equal(back.stopPrice, 80);
  assert.equal(back.lots, 4);
  assert.equal(back.leverage, 50);
});

test('turning an exit off is stored as off, not as its old price', async () => {
  const store = await fresh();
  const rec = record({ takeProfitPrice: 25.1 });
  await store.save(rec);

  rec.plan = { ...rec.plan, takeProfitPrice: null };
  await store.save(rec);

  assert.equal((await store.get('t1'))!.plan.takeProfitPrice, null);
});

test('the state is kept too, and the events are appended rather than rewritten', async () => {
  const store = await fresh();
  const rec = record();
  await store.save(rec);

  rec.state = { ...rec.state, position: -1, entrySize: 1, entryAvgPrice: 31 };
  rec.events.push({ t: 'entry_submitted', clientOrderId: 'c', size: 1, at: 2_000 });
  await store.save(rec);
  rec.events.push({ t: 'fill', role: 'entry', side: 'sell', size: 1, price: 31, orderId: 'o', at: 3_000 });
  await store.save(rec);

  const back = (await store.get('t1'))!;
  assert.equal(back.state.position, -1);
  assert.equal(back.events.length, 2, 'appended once each, not duplicated');
  assert.equal(back.events[0]?.t, 'entry_submitted');
});

test('[critical] the journal survives a reopen: what one process wrote, the next reads back', async () => {
  const a = await fresh();
  const rec = record();
  rec.events.push({ t: 'entry_submitted', clientOrderId: 'c', size: 1, at: 2_000 });
  await a.save(rec);
  const b = await PgTradeStore.open();
  const back = (await b.get('t1'))!;
  assert.equal(back.plan.symbol, 'P-BTC-76800-090926');
  assert.equal(back.events.length, 1);
  assert.deepEqual(await b.all().then((r) => r.map((x) => x.state.tradeId)), ['t1']);
});

test('a second writer cannot duplicate an event: (trade_id, seq) is unique', async () => {
  const store = await fresh();
  const rec = record();
  rec.events.push({ t: 'entry_submitted', clientOrderId: 'c', size: 1, at: 2_000 });
  await store.save(rec);
  // the same record saved from a stale copy that believes nothing was written
  const stale = { ...rec, events: [...rec.events] };
  await store.save(stale);
  assert.equal((await store.events('t1')).length, 1);
});

test('[critical] an account\'s journal writes the trades from before accounts: the row\'s account decides, not the plan', async () => {
  const store = await fresh();
  // A trade placed before 5 Oct 2026: no accountId on its plan; its row given account 1 by trading-007.
  const old = record();
  await store.save(old);
  await query("UPDATE trades SET broker_account_id = 1 WHERE trade_id = 't1'");
  const mine = store.scoped(1);
  const next = { ...old, state: { ...old.state, phase: 'protected' as const, updatedAt: 2_000 } };
  await mine.save(next);
  assert.equal((await mine.get('t1'))!.state.phase, 'protected', 'written: a target placed on it is on the record');
  // Another account's journal still refuses it, and a plan naming another account is refused.
  await assert.rejects(store.scoped(2).save(next), /belongs to account 1, not 2/);
  await assert.rejects(mine.save({ ...next, plan: { ...next.plan, accountId: 2 } }), /belongs to account 2, not 1/);
  // A new trade with no account on its plan is written as the account's own.
  const fresh2 = record({ tradeId: 't2' });
  await mine.save({ ...fresh2, state: { ...fresh2.state, tradeId: 't2' } });
  assert.equal((await query("SELECT broker_account_id FROM trades WHERE trade_id = 't2'")).rows[0].broker_account_id, 1);
});

test('[critical] between() without events: the same trades, state and plan, and no journal read (10 Oct 2026, the reports)', async () => {
  const store = await fresh();
  const rec: TradeRecord = { ...record(), events: [{ t: 'entry_submitted', clientOrderId: 'c1', size: 1, limitPrice: 31, at: 1_100 } as unknown as TradeRecord['events'][number]] };
  await store.save(rec);
  const span = [0, Date.now() + 86_400_000] as const;
  const full = await store.between(span[0], span[1], 500, null);
  const light = await store.between(span[0], span[1], 500, null, { events: false });
  assert.equal(full.length, 1);
  assert.equal(full[0]!.events.length, 1, 'the default still reads the journal');
  assert.deepEqual(light.map((r) => r.events), [[]]);
  assert.deepEqual(light.map((r) => [r.state, r.plan]), full.map((r) => [r.state, r.plan]));
});

/*
 * open() keeps its last read and answers it again while no open row has changed (23 Dec 2026, speed audit). What must
 * hold is that no caller can tell: the same trades as a fresh read, objects of its own, and every write -- this store's,
 * another store's, or plain SQL from another process -- seen on the very next read.
 */
test('[critical] open(): a repeat read is the same trades, in objects of the caller\'s own', async () => {
  const store = await fresh();
  const rec = record();
  rec.events.push({ t: 'entry_submitted', at: 1_001, orderId: 'o1', clientOrderId: 'c1', price: 31, size: 1 } as never);
  await store.save(rec);
  const a = await store.open();
  const b = await store.open();
  assert.deepEqual(b, a);
  assert.equal(a.length, 1);
  assert.notEqual(a[0], b[0]);
  assert.notEqual(a[0]!.state, b[0]!.state);
  assert.notEqual(a[0]!.events, b[0]!.events);
  a[0]!.events.push({ t: 'x' } as never);
  a[0]!.plan.lots = 99;
  const c = await store.open();
  assert.equal(c[0]!.events.length, 1, 'one caller\'s change reached another caller');
  assert.equal(c[0]!.plan.lots, 1);
});

test('[critical] open(): a save, a write from outside the store, and a close are each seen on the next read', async () => {
  const store = await fresh();
  const rec = record();
  await store.save(rec);
  assert.equal((await store.open())[0]!.plan.takeProfitPrice, 1.9);

  rec.plan = { ...rec.plan, takeProfitPrice: 12 };
  await store.save(rec);
  assert.equal((await store.open())[0]!.plan.takeProfitPrice, 12, 'this store\'s own save');

  await new PgTradeStore().save({ ...rec, plan: { ...rec.plan, takeProfitPrice: 13 } });
  assert.equal((await store.open())[0]!.plan.takeProfitPrice, 13, 'another store\'s save');

  await query(`UPDATE trades SET plan = jsonb_set(plan, '{takeProfitPrice}', '14') WHERE trade_id = 't1'`);
  assert.equal((await store.open())[0]!.plan.takeProfitPrice, 14, 'plain SQL, as another process writes');

  await store.save({ ...record({ tradeId: 't2' }), state: { ...record().state, tradeId: 't2' } });
  assert.deepEqual((await store.open()).map((r) => r.state.tradeId).sort(), ['t1', 't2'], 'a new trade');

  await query(`UPDATE trades SET phase = 'flat' WHERE trade_id = 't2'`);
  assert.deepEqual((await store.open()).map((r) => r.state.tradeId), ['t1'], 'a closed trade');

  await query('TRUNCATE trades CASCADE');
  assert.deepEqual(await store.open(), [], 'none left');
});

test('[critical] open(): an account\'s store keeps its own read, and sees only its own trades', async () => {
  const root = await fresh();
  const one = root.scoped(1), two = root.scoped(2);
  await one.save(record({ accountId: 1 }));
  assert.equal((await one.open()).length, 1);
  assert.equal((await two.open()).length, 0);
  await two.save({ ...record({ tradeId: 't2', accountId: 2 }), state: { ...record().state, tradeId: 't2' } });
  assert.deepEqual((await one.open()).map((r) => r.state.tradeId), ['t1']);
  assert.deepEqual((await two.open()).map((r) => r.state.tradeId), ['t2']);
  assert.equal((await root.open()).length, 2);
});
