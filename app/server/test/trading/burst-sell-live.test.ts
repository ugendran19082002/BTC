import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { rig, ceProduct, planFor, quote, SPOT } from './harness.js';
import { orderPlan } from '../../src/trading/order-plan.js';
import { failureCodes } from '../../src/trading/precheck.js';
import { isDone } from '../../src/trading/machine.js';
import type { TradePlan } from '../../src/trading/engine.js';
import type { BurstSellDesk } from '../../src/trading/burst-sell.js';

/**
 * The burst sell LIVE (owner, 17 Dec 2026: "sell burst live now podu"): a real sale at 20x on each account, its stop at
 * Delta from the fill and only ever down; and one contract never at two leverages.
 */
const B = await import('../../src/strategy/burst-buy.js');
const S = await import('../../src/strategy/burst-sell.js');
const W = await import('../../src/trading/burst-sell.js');
const { closePool, query, rows } = await import('../../src/db/pool.js');
after(async () => { W.stopBurstSellWatch(); await closePool(); });

// ---- the engine: a burst sale as the desk's adapter asks for it
const CE = 'C-BTC-80000-080926';
const sellPlan = (tradeId = 't-bs', over: Partial<Parameters<typeof orderPlan>[0]> = {}): TradePlan => {
  const p = ceProduct();
  return orderPlan({
    symbol: CE, optionSide: 'CE', strike: p.strike, expiryTs: p.expiryTs, lots: 10, action: 'sell', origin: 'burst-sell', strategyName: 'Burst sell CE', leverage: 20, limitPrice: 1_960,
    timeoutMs: 30_000, marketFallback: false, stopLossPct: 0.4, stopMaxPoints: 1_800, ...over,
  }, tradeId);
};
const market = (bid: number, ask: number, at?: number) => quote(CE, bid, ask, { mark: (bid + ask) / 2, ...(at ? { ts: at } : {}) });
const stopsOf = async (r: ReturnType<typeof rig>) => (await r.ex.getOpenOrders(CE)).filter((o) => o.reduceOnly).map((o) => [o.type, o.side, o.stopPrice, o.size]);

test('[critical] sold at 20x, its stop at Delta 40% over the FILL at once, no target; moved to the price sold and under it as it falls; bought back by the close', async () => {
  const r = rig({ stopAt: 'exchange', quotes: [market(2_000, 2_020)] });
  const res = await r.engine.open(sellPlan());
  assert.ok(res.ok, JSON.stringify(res));
  assert.equal(r.ex.leverage.get(ceProduct().productId), 20, 'the product set to 20x before the order');
  await r.engine.poll('t-bs');
  const held = (await r.store.get('t-bs'))!;
  assert.equal(held.state.position, -10);
  const fill = held.state.entryAvgPrice!;
  assert.deepEqual(await stopsOf(r), [['stop_limit', 'buy', Math.round(fill * 14) / 10, 10]], 'one order behind it: the stop, at its own level');
  // The option down: the stop to the price sold, then under it. One stop on the book each time.
  for (const [bid, ask, to] of [[1_350, 1_370, fill], [900, 915, 1_372.5]] as const) {
    r.advance(10_000); r.ex.tick(market(bid, ask, r.now()));
    const s = await r.engine.updateProtection('t-bs', { stopPrice: to });
    assert.equal(s!.phase, 'protected');
    assert.deepEqual(await stopsOf(r), [['stop_limit', 'buy', to, 10]]);
    // A later poll leaves it there: nothing puts the first stop back.
    r.advance(1_250); await r.engine.poll('t-bs');
    assert.deepEqual(await stopsOf(r), [['stop_limit', 'buy', to, 10]]);
  }
  assert.equal(r.alarms.length, 0, JSON.stringify(r.alarms));
  const out = await r.engine.closeNow('t-bs', 'Burst sell: session end');
  assert.equal(out!.position, 0);
  assert.deepEqual(await stopsOf(r), [], 'nothing left on the book');
});

test('[critical] one contract, one leverage: no sale and no warming over an open burst sale, also after a restart; free again once it is out', async () => {
  const r = rig({ stopAt: 'exchange', quotes: [market(2_000, 2_020)] });
  assert.ok((await r.engine.open(sellPlan())).ok);
  await r.engine.poll('t-bs');
  const other = planFor(ceProduct(), { tradeId: 't-strategy', origin: 'strategy', strategyId: 's1', signal: { method: 'x' } as never, lots: 1, leverage: 200, entry: { type: 'limit', limitPrice: 2_000, timeoutMs: 5_000, marketFallback: false }, takeProfitPrice: 200, stopPrice: 2_100 });
  const no = await r.engine.open(other);
  assert.equal(no.ok, false);
  assert.match(no.precheck && !no.precheck.ok ? no.precheck.failures.map((f) => f.message).join(' ') : '', /burst sale is open on this contract/);
  assert.equal(await r.engine.warm(CE, 200), false);
  assert.equal(r.ex.leverage.get(ceProduct().productId), 20, 'still 20x');
  // A new process: the open burst sale is found in the journal.
  (r.engine as unknown as { ownLeverage: unknown }).ownLeverage = null;
  assert.equal(await r.engine.warm(CE, 200), false);
  await r.engine.closeNow('t-bs', 'Burst sell: session end');
  assert.ok(isDone((await r.store.get('t-bs'))!.state));
  assert.equal(await r.engine.warm(CE, 200), true, 'out: the contract is the desk\'s again');
  assert.equal(r.ex.leverage.get(ceProduct().productId), 200);
});

test('[critical] not sold where the account already has a trade on the contract, with the margin short, or with the session limit reached', async () => {
  const on = rig({ stopAt: 'exchange', quotes: [quote(CE, 100.5, 101)] });
  assert.ok((await on.engine.open(planFor(ceProduct(), { lots: 1, leverage: 200, origin: 'strategy', strategyId: 's1', signal: { method: 'x' } as never }))).ok);
  on.ex.tick(market(2_000, 2_020, on.now()));
  assert.ok(failureCodes(await on.engine.previewOpen(sellPlan('t-bs2'))).includes('DUPLICATE_POSITION'));
  // 10 lots at 20x: SPOT / 20 x 0.001 x 10.
  const need = SPOT / 20 * 0.001 * 10;
  const poor = rig({ quotes: [market(2_000, 2_020)], balanceUsd: need - 1 });
  assert.ok(failureCodes(await poor.engine.previewOpen(sellPlan())).includes('INSUFFICIENT_MARGIN'));
  const stopped = rig({ quotes: [market(2_000, 2_020)] });
  (stopped.engine as unknown as { d: { entryBlock?: () => string | null } }).d.entryBlock = () => 'the limit';
  assert.ok(failureCodes(await stopped.engine.previewOpen(sellPlan())).includes('SESSION_LOSS_LIMIT'), 'a sale: the limit stops it, as any other');
});

// ---- the watcher
const IST = (hm: string) => Date.parse(`2026-12-15T${hm}:00+05:30`);
const t0 = IST('10:00'), sellAt = IST('10:03'), SYM = 'C-BTC-44000-151226';
const live = { ...S.BURST_SELL_DEFAULT, on: true, mode: 'live' as const };
type T = NonNullable<Awaited<ReturnType<BurstSellDesk['trade']>>>;
type Placed = Parameters<BurstSellDesk['place']>[0] & { account: number };
function desks(o: { refuse?: Record<number, string>; none?: number[] } = {}) {
  const placed: Placed[] = [], closed: [string, string][] = [], moved: [string, number][] = [], trades = new Map<string, T>();
  const desk = (account: number): BurstSellDesk | null => (o.none?.includes(account) ? null : {
    place: async (x) => {
      placed.push({ ...x, account });
      if (o.refuse?.[account]) return { ok: false, why: o.refuse[account]! };
      const tradeId = `T${placed.length}`;
      trades.set(tradeId, { position: 0, entrySize: 0, entryAvgPrice: null, exitSize: 0, exitAvgPrice: null, done: false, note: null, stopPrice: x.limitPrice * (1 + x.stopPct / 100), closing: false, winner: null });
      return { ok: true, tradeId };
    },
    close: async (id, why) => { closed.push([id, why]); },
    moveStop: async (id, price) => { moved.push([id, price]); trades.get(id)!.stopPrice = price; },
    trade: async (id) => trades.get(id) ?? null,
  });
  return { desk, placed, closed, moved, trades };
}
const world = (d: ReturnType<typeof desks>, accounts = [1], setting: object = {}) => {
  const w = { now: sellAt + 21_000, bid: 1_300, spot: 45_300, offers: [] as { at: number; ask: number | null; spot: number | null }[] };
  const watch = W.startBurstSellWatch({
    now: () => w.now, setting: () => ({ ...live, ...setting }), accounts: () => accounts, inCharge: () => true, desk: d.desk,
    flow: async (from, to) => { const out = []; for (let a = from; a < to; a += 60_000) out.push({ at: a, buy: 50, sell: 50 }); return out; },
    book: async (at) => [{ symbol: SYM, bid: at > sellAt + 15_000 ? w.bid : 1_300, ask: 1_310, delta: 0.98, spot: w.spot }],
    offers: async (_s, from, to) => w.offers.filter((q) => q.at > from && q.at <= to),
  });
  return { w, watch, offer: (ask: number) => { w.now += 10_000; w.offers.push({ at: w.now, ask, spot: w.spot }); } };
};
type Kept = { broker_account_id: string | null; mode: string; status: string; skip_why: string | null; lots: number | null; entry: number | null; liq: number | null; low: number | null; trade_id: string | null; exit: number | null; exit_why: string | null; net_inr: number | null; margin_usd: number | null };
const kept = () => rows<Kept>('SELECT * FROM burst_sells ORDER BY broker_account_id NULLS FIRST, id');
const clear = async () => { await W.burstSellSchema(); await query('DELETE FROM burst_sells'); };
const fill = (t: T, price: number, size: number) => Object.assign(t, { position: -size, entrySize: size, entryAvgPrice: price, stopPrice: price * 1.4 });

test('[critical] live: one order an account at the leverage, 2% under the newest bid, its stop with it inside the close-out; a refusal and a desk not running written with why; the burst not tried twice', async () => {
  await clear();
  const d = desks({ refuse: { 2: 'Needs $33.98 at 20x, have $10.00.' }, none: [3] });
  const { w, watch } = world(d, [1, 2, 3]);
  w.bid = 1_250;
  await watch.sell('PE', t0, 100, sellAt);
  assert.deepEqual(d.placed.map((x) => [x.account, x.symbol, x.side, x.strike, x.lots, x.leverage, x.limitPrice, x.stopPct, x.targetPct]), [1, 2].map((a) => [a, SYM, 'CE', 44_000, 15, 20, 1_225, 40, null]));
  assert.equal(d.placed[0]!.stopMaxPoints, Math.floor(45_300 * 0.5 / 20 * 0.9 * 10) / 10, 'nine tenths of the way to the close-out');
  assert.equal(d.placed[0]!.expiryTs, (B.sessionEndOf('151226') + 60_000) / 1_000, '17:30, in seconds as the contract\'s own');
  const k = await kept();
  assert.deepEqual(k.map((x) => [Number(x.broker_account_id), x.mode, x.status, x.trade_id]), [[1, 'live', 'open', 'T1'], [2, 'live', 'skipped', null], [3, 'live', 'skipped', null]]);
  assert.match(k[1]!.skip_why!, /Not sold: Needs \$33\.98/);
  assert.match(k[2]!.skip_why!, /desk is not running here: nothing sent/);
  await watch.sell('PE', t0, 100, sellAt);
  assert.equal(d.placed.length, 2, 'the same burst judged again: not sent again');
  // Every account refused: still one try a burst.
  await clear();
  const none = desks({ refuse: { 1: 'no' } });
  const again = world(none);
  await again.watch.sell('PE', t0, 100, sellAt);
  await again.watch.sell('PE', t0, 100, sellAt);
  assert.equal(none.placed.length, 1);
  await clear();
});

test('[critical] the watcher\'s own order through the engine\'s real gate: taken, sold, its stop at Delta (18 Dec 2026: refused on all four accounts, the expiry sent in milliseconds)', async () => {
  await clear();
  const expiryTs = Date.parse('2026-12-15T12:00:00Z') / 1_000, product = { ...ceProduct(), symbol: SYM, strike: 44_000, expiryTs };
  const r = rig({ stopAt: 'exchange', products: [product], spot: 45_300, quotes: [quote(SYM, 1_300, 1_310)] });
  const seen: unknown[] = [];
  const desk: BurstSellDesk = {
    place: async (x) => {
      // As `TradingService.burstSellDesk` asks it.
      const res = await r.engine.open(orderPlan({
        symbol: x.symbol, optionSide: x.side, strike: x.strike, expiryTs: x.expiryTs, lots: x.lots, action: 'sell', origin: 'burst-sell', strategyName: x.name, leverage: x.leverage, limitPrice: x.limitPrice,
        timeoutMs: 30_000, marketFallback: false, stopLossPct: x.stopPct / 100, ...(x.stopMaxPoints !== null ? { stopMaxPoints: x.stopMaxPoints } : {}), ...(x.targetPct !== null ? { takeProfitPct: x.targetPct / 100 } : {}),
      }, 't-watch'));
      seen.push(res.ok ? 'ok' : res.precheck);
      return res.ok ? { ok: true, tradeId: 't-watch' } : { ok: false, why: JSON.stringify(res.precheck) };
    },
    close: async () => undefined, moveStop: async () => undefined, trade: async () => null,
  };
  const { watch } = world({ ...desks(), desk: () => desk }, [1], { stopPct: 50, targetPct: 30, lots: 5 });
  await watch.sell('PE', t0, 100, sellAt);
  assert.deepEqual(seen, ['ok']);
  assert.deepEqual((await kept()).map((x) => [x.status, x.skip_why, x.trade_id]), [['open', null, 't-watch']]);
  await r.engine.poll('t-watch');
  const held = (await r.store.get('t-watch'))!;
  assert.equal(held.state.position < 0, true, 'sold');
  assert.equal((await r.ex.getOpenOrders(SYM)).some((o) => o.reduceOnly && o.stopPrice !== null), true, 'its stop is at Delta');
  await clear();
});

test('[critical] live, followed: booked at its real fill, the stop brought down at Delta (cost, then the trail), never up; closed by the desk at the exit and booked at the real buy-back', async () => {
  await clear();
  const d = desks();
  const { w, watch, offer } = world(d);
  await watch.sell('PE', t0, 100, sellAt);
  const t = d.trades.get('T1')!;
  assert.equal(await watch.look(), 0, 'resting: nothing yet');
  fill(t, 1_280, 15);
  offer(1_200); await watch.look();
  let [x] = await kept();
  assert.deepEqual([x!.entry, x!.lots, x!.low], [1_280, 15, 1_200]);
  assert.ok(Math.abs(x!.liq! - (1_280 + 45_300 * 0.5 / 20)) < 1e-6, 'the close-out from the fill');
  assert.deepEqual(d.moved, [], 'still at its first stop');
  offer(890); await watch.look();
  assert.deepEqual(d.moved, [['T1', 1_280]], '30% under: at the price sold');
  offer(600); await watch.look();
  assert.deepEqual(d.moved.at(-1), ['T1', 900], '50% over the lowest');
  offer(599.5); await watch.look();
  offer(800); await watch.look();
  assert.equal(d.moved.length, 2, 'a tick lower, or back up: not moved');
  assert.equal(d.closed.length, 0);
  offer(905); await watch.look();
  assert.deepEqual(d.closed, [['T1', 'Burst sell: trailed stop reached']]);
  assert.equal((await kept())[0]!.status, 'closing');
  // The close not finished within a minute: asked again.
  t.closing = true;
  w.now += 30_000; await watch.look(); assert.equal(d.closed.length, 1);
  w.now += 31_000; await watch.look(); assert.equal(d.closed.length, 2);
  Object.assign(t, { position: 0, exitSize: 15, exitAvgPrice: 910, done: true, closing: false });
  assert.equal(await watch.look(), 1);
  [x] = await kept();
  const m = W.burstSellMoney(1_280, 910, 15, 45_300, 45_300);
  assert.deepEqual([x!.status, x!.exit, x!.exit_why], ['closed', 910, 'trail']);
  assert.ok(Math.abs(x!.net_inr! - m.net) < 1e-6);
  assert.equal(await watch.look(), 0, 'booked once');
  await clear();
});

test('[critical] closed by Delta or by the desk: the stop named by where it stood, a target, or "desk"; at the session\'s end closed with no offer to go by', async () => {
  for (const [winner, stop, why] of [['stop_loss', 1_820, 'stop'], ['stop_loss', 1_300, 'cost'], ['stop_loss', 900, 'trail'], ['take_profit', 1_820, 'target'], [null, 1_820, 'desk']] as const) {
    await clear();
    const d = desks(), { watch } = world(d);
    await watch.sell('PE', t0, 100, sellAt);
    Object.assign(fill(d.trades.get('T1')!, 1_300, 15), { position: 0, exitSize: 15, exitAvgPrice: stop, done: true, winner, stopPrice: stop });
    assert.equal(await watch.look(), 1);
    assert.equal((await kept())[0]!.exit_why, why);
  }
  await clear();
  const d = desks(), { w, watch } = world(d);
  await watch.sell('PE', t0, 100, sellAt);
  fill(d.trades.get('T1')!, 1_300, 15);
  w.now = IST('17:29');
  await watch.look();
  assert.deepEqual(d.closed, [['T1', 'Burst sell: session end']]);
  await clear();
});

test('[critical] not filled: sent again at the bid then, twice at most, never more than 10% under the first bid; then skipped, saying so', async () => {
  await clear();
  const d = desks(), { w, watch } = world(d);
  const dead = (id: string) => Object.assign(d.trades.get(id)!, { done: true, note: 'cancelled unfilled' });
  await watch.sell('PE', t0, 100, sellAt);
  dead('T1'); w.bid = 1_200; w.now += 35_000; await watch.look();
  assert.deepEqual([d.placed[1]!.limitPrice, d.placed[1]!.name], [1_176, 'Burst sell CE (again 1)']);
  dead('T2'); w.bid = 1_100; w.now += 10_000; await watch.look();
  assert.equal(d.placed.length, 2, 'under 1,170: waited out');
  w.bid = 1_175; await watch.look();
  assert.equal(d.placed[2]!.limitPrice, 1_170, 'held at the line');
  dead('T3'); await watch.look();
  const [x] = await kept();
  assert.equal(d.placed.length, 3);
  assert.equal(x!.status, 'skipped');
  assert.match(x!.skip_why!, /Not filled on Delta: cancelled unfilled \(sent again 2×\)/);
  await clear();
});

test('[critical] paper sends nothing, with the desks there to send to; a paper sale open when the setting goes live stays on paper', async () => {
  await clear();
  const d = desks();
  const { watch, offer } = world(d, [1], { mode: 'paper' });
  await watch.sell('PE', t0, 100, sellAt);
  offer(700); offer(1_400); await watch.look();
  const [x] = await kept();
  assert.deepEqual([x!.mode, x!.status, x!.trade_id, d.placed.length, d.closed.length, d.moved.length], ['paper', 'closed', null, 0, 0, 0]);
  await clear();
});
