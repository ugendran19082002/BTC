import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { closePool, query } from '../../src/db/pool.js';
import { SettingsCache } from '../../src/db/settings.js';
import { TradingService } from '../../src/trading/service.js';
import { MemoryTradeStore } from '../../src/trading/engine.js';
import { PgTradeStore } from '../../src/trading/store.js';
import { heardFills, privateShadowSchema } from '../../src/delta/private-shadow.js';

/** 18 Dec 2026, on the database: the close-together setting per account, the socket's fills read back, the start's order. */
let settings: SettingsCache;
before(async () => { settings = await new SettingsCache().load(); await PgTradeStore.open(); await privateShadowSchema(); });
after(async () => { await closePool(); });
const desk = (accountId: number | null = null) => {
  const store = new MemoryTradeStore() as MemoryTradeStore & { pruneMtm: () => Promise<void> };
  store.pruneMtm = async () => {};
  return new TradingService({ settings, store: store as never, notifier: null, accountId });
};

test('[critical] close together: off until set, kept for its own account, refused when it does not read', async () => {
  const a = desk(1), b = desk(2);
  assert.deepEqual(a.closeTogetherSetting, { on: false, min: 3 });
  assert.deepEqual(await a.setCloseTogether({ on: true, min: 4 }), { ok: true, closeTogether: { on: true, min: 4 } });
  assert.deepEqual(a.closeTogetherSetting, { on: true, min: 4 });
  assert.deepEqual(b.closeTogetherSetting, { on: false, min: 3 }, 'the other account is as it was');
  const no = await a.setCloseTogether({ on: true, min: 1 });
  assert.equal(no.ok, false);
  assert.deepEqual(a.closeTogetherSetting, { on: true, min: 4 }, 'and nothing kept');
  // After a restart: read off the database again.
  settings = await new SettingsCache().load();
  assert.deepEqual(desk(1).closeTogetherSetting, { on: true, min: 4 });
});

test('[critical] the fills heard: this account\'s, this contract\'s, the trade\'s own orders and the ones named, summed an order', async () => {
  const put = (acc: number, fill: string, order: string, cid: string, sym: string, size: number, price: number) => query(
    `INSERT INTO private_ws_fills (account_id, fill_id, order_id, client_order_id, symbol, side, size, price, exch_at, seen_at)
     VALUES ($1, $2, $3, $4, $5, 'buy', $6, $7, 1000, 1000)`, [acc, fill, order, cid, sym, size, price]);
  await put(1, 'f1', 'o1', '612261797408010066S0', 'P-X', 1, 130);
  await put(1, 'f2', 'o1', '612261797408010066S0', 'P-X', 3, 138);
  await put(1, 'f3', 'o2', '612261797408019999X1', 'P-X', 8, 200);
  await put(1, 'f4', 'o3', '612261797408018888S0', 'P-X', 1, 1);
  await put(2, 'f5', 'o4', '612261797408010066S0', 'P-X', 1, 1);
  await put(1, 'f6', 'o5', '612261797408010066S0', 'P-Y', 1, 1);
  const got = await heardFills(1, 'P-X', '612261797408010066', ['612261797408019999X1']);
  assert.deepEqual(got.map((x) => [x.orderId, x.side, x.size, x.price]).sort(), [['o1', 'buy', 4, 136], ['o2', 'buy', 8, 200]]);
});

test('[critical] a start runs the loops and the watches before the open trades are read back', async () => {
  const svc = desk();
  const inside = svc as unknown as { engine: { recover: () => Promise<never[]> } } & Record<string, unknown>;
  let running: unknown[] = [];
  inside.engine.recover = async () => {
    running = ['timer', 'entryTimer', 'stopTimer', 'watchTimer', 'sessionTimer', 'moveTimer', 'auditTimer'].map((k) => inside[k] !== null);
    return [];
  };
  try {
    await svc.start();
    assert.deepEqual(running, [true, true, true, true, true, true, true]);
  } finally { svc.stop(); }
});
