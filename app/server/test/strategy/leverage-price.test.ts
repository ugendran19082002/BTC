import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LEVERAGE_PRICE_DEFAULT, keptLeveragePrice, leverageAtPrice, leveragePriceProblems, parseLeveragePrice, saleLeverage, saleLeverageWords, type LeverageByPrice,
} from '../../src/strategy/leverage-price.js';
import { orderPlan } from '../../src/trading/order-plan.js';
import { rig, ceProduct, quote } from '../trading/harness.js';

/** Leverage by option price (owner, 17 Dec 2026): the owner's rows, off by default, one leverage a contract. */
const { closePool } = await import('../../src/db/pool.js');
after(async () => { await closePool(); });
const ON: LeverageByPrice = { ...LEVERAGE_PRICE_DEFAULT, on: true };

test('[critical] the owner\'s rows: each price its leverage, a row\'s own price included; off by default', () => {
  assert.equal(LEVERAGE_PRICE_DEFAULT.on, false);
  const want: [number, number][] = [[400, 25], [150, 25], [149.9, 50], [130, 50], [129.9, 75], [110, 75], [109.9, 100], [50, 100], [49.9, 150], [40, 150], [39.9, 175], [30, 175], [29.9, 200], [20, 200], [5, 200]];
  for (const [price, lev] of want) assert.equal(leverageAtPrice(ON, price), lev, `$${price}`);
  assert.equal(leverageAtPrice(ON, null), 200, 'a price not known: the desk\'s own');
});

test('[critical] off, every sale is 200x; on, by its price; a contract already sold on keeps its own either way', () => {
  assert.deepEqual(saleLeverage(LEVERAGE_PRICE_DEFAULT, 60, []), { leverage: 200, why: 'desk' });
  assert.deepEqual(saleLeverage(ON, 60, []), { leverage: 100, why: 'price' });
  assert.deepEqual(saleLeverage(ON, 60, [{ origin: 'strategy', leverage: 200 }]), { leverage: 200, why: 'held' }, 'sold on before it was switched on');
  assert.deepEqual(saleLeverage(ON, 12, [{ origin: 'strategy', leverage: 100 }]), { leverage: 100, why: 'held' });
  assert.deepEqual(saleLeverage(LEVERAGE_PRICE_DEFAULT, 60, [{ origin: 'strategy', leverage: 100 }]), { leverage: 100, why: 'held' }, 'switched off with a 100x sale still open on it');
  // A ticket at another leverage: followed while the rule is on, nothing to the desk's 200x while it is off (as before it).
  assert.equal(saleLeverage(LEVERAGE_PRICE_DEFAULT, 60, [{ origin: 'manual', leverage: 50 }]).leverage, 200);
  assert.equal(saleLeverage(ON, 60, [{ origin: 'manual', leverage: 50 }]).leverage, 50);
  // A burst's contract is its own: the engine refuses the sale there.
  assert.equal(saleLeverage(ON, 60, [{ origin: 'burst-sell', leverage: 20 }]).leverage, 100);
  assert.equal(saleLeverageWords({ leverage: 200, why: 'desk' }), '');
  assert.match(saleLeverageWords({ leverage: 100, why: 'price' }), /100x by its price/);
  assert.match(saleLeverageWords({ leverage: 100, why: 'held' }), /100x \(the contract's: already sold on it\)/);
});

test('a setting that will not read is refused in words, and read back as off; kept the dearest row first', () => {
  assert.deepEqual(leveragePriceProblems(ON), []);
  assert.match(leveragePriceProblems({ ...ON, rows: [] }).join(' '), /1 to 10 price rows/);
  assert.match(leveragePriceProblems({ ...ON, rows: [{ from: 50, leverage: 201 }] }).join(' '), /Row 1: the leverage is a whole number, 1 to 200/);
  assert.match(leveragePriceProblems({ ...ON, rows: [{ from: 50, leverage: 12.5 }] }).join(' '), /whole number/);
  assert.match(leveragePriceProblems({ ...ON, rows: [{ from: 0, leverage: 100 }] }).join(' '), /\$1 to \$5,000/);
  assert.match(leveragePriceProblems({ ...ON, rows: [{ from: 50, leverage: 100 }, { from: 50, leverage: 75 }] }).join(' '), /same price/);
  assert.match(leveragePriceProblems({ ...ON, below: 0 }).join(' '), /cheaper options/);
  assert.match(leveragePriceProblems(null).join(' '), /Give the switch/);
  assert.deepEqual(keptLeveragePrice({ on: true, rows: [{ from: 30, leverage: 175 }, { from: 150, leverage: 25 }], below: 200 }).rows.map((r) => r.from), [150, 30]);
  assert.deepEqual(parseLeveragePrice(JSON.stringify(ON)), ON);
  for (const bad of [null, '', '{', '{"on":true}']) assert.deepEqual(parseLeveragePrice(bad), LEVERAGE_PRICE_DEFAULT);
});

const CE = ceProduct().symbol;
const sale = (id: string, leverage: number, origin: 'strategy' | 'manual' = 'strategy') => {
  const p = ceProduct();
  return orderPlan({
    symbol: p.symbol, optionSide: 'CE', strike: p.strike, expiryTs: p.expiryTs, lots: 1, origin, ...(origin === 'strategy' ? { strategyId: 's1', signal: { method: 'x' } as never } : {}),
    leverage, limitPrice: 60, stopLossPct: 0.5, minPremiumUsd: 1,
  }, id);
};
const said = (r: { precheck?: unknown }) => JSON.stringify(r.precheck ?? null);

test('[critical] at the exchange: the contract set to the sale\'s leverage before the order, and never moved while a sale is open on it', async () => {
  const r = rig({ stopAt: 'exchange', quotes: [quote(CE, 60, 61, { mark: 60.5 })] });
  const id = ceProduct().productId;
  const first = await r.engine.open(sale('t-1', 100));
  assert.ok(first.ok, said(first));
  assert.equal(r.ex.leverage.get(id), 100);
  await r.engine.poll('t-1');
  // Another leverage on it: a strategy's is refused, whichever way; a ticket's over it too. Delta keeps the 100x.
  for (const no of [sale('t-2', 150), sale('t-3', 50), sale('t-4', 200, 'manual')]) {
    const x = await r.engine.open(no);
    assert.equal(x.ok, false, no.tradeId);
    assert.match(said(x), /already sold at 100x on this account/);
    assert.equal(r.ex.leverage.get(id), 100);
  }
  // At the contract's own it goes; out of both, the contract is free for another.
  const same = await r.engine.open(sale('t-5', 100));
  assert.ok(same.ok, said(same));
  await r.engine.poll('t-5');
  for (const t of ['t-1', 't-5']) await r.engine.closeNow(t, 'test');
  const next = await r.engine.open(sale('t-6', 50));
  assert.ok(next.ok, said(next));
  assert.equal(r.ex.leverage.get(id), 50);
});

test('[critical] a leverage Delta refuses: sold at the next lower of the app\'s steps, kept on the trade; a rate limit, the desk\'s 200x or a held contract is refused as ever', async () => {
  const { OrderRejected } = await import('../../src/trading/exchange/port.js');
  const id = ceProduct().productId;
  const made = (no: (lev: number) => Error | null) => {
    const r = rig({ stopAt: 'exchange', quotes: [quote(CE, 60, 61, { mark: 60.5 })] });
    const real = r.ex.setLeverage.bind(r.ex); const asked: number[] = [];
    r.ex.setLeverage = async (p: number, lev: number) => { asked.push(lev); const e = no(lev); if (e) throw e; return real(p, lev); };
    return { r, asked };
  };
  const a = made((lev) => (lev === 175 ? new OrderRejected('invalid_leverage') : null));
  const x = await a.r.engine.open(sale('t-a', 175));
  assert.ok(x.ok, said(x));
  assert.equal(a.r.ex.leverage.get(id), 150);
  assert.equal((await a.r.store.get('t-a'))!.plan.leverage, 150, 'kept: the next sale on the contract goes at it');
  assert.deepEqual(a.asked.slice(0, 2), [175, 150]);
  await new Promise((res) => setImmediate(res));
  assert.ok(!a.asked.slice(1).includes(175), 'never put back behind the order');
  // Asked once lower, not all the way down; and not at all where it is not the number that was refused.
  const b = made((lev) => (lev < 200 ? new OrderRejected('invalid_leverage') : null));
  const y = await b.r.engine.open(sale('t-b', 175));
  assert.equal(y.ok, false); assert.deepEqual(b.asked, [175, 150]); assert.match(said(y), /could not set 175x leverage: invalid_leverage/);
  const c = made(() => new OrderRejected('Delta rate limit reached; 5s until it resets.'));
  assert.equal((await c.r.engine.open(sale('t-c', 175))).ok, false); assert.deepEqual(c.asked, [175]);
  const d = made(() => new OrderRejected('invalid_leverage'));
  assert.equal((await d.r.engine.open(sale('t-d', 200))).ok, false); assert.deepEqual(d.asked, [200]);
});

test('[critical] the desk keeps it per account, and a sale takes the contract\'s leverage, its price\'s, or 200x', async () => {
  const { TradingService } = await import('../../src/trading/service.js');
  const { MemoryTradeStore } = await import('../../src/trading/engine.js');
  const { SettingsCache } = await import('../../src/db/settings.js');
  const svc = new TradingService({ settings: await new SettingsCache().load(), store: new MemoryTradeStore() as never, notifier: null });
  assert.deepEqual(svc.leveragePriceSetting, LEVERAGE_PRICE_DEFAULT);
  assert.equal((await svc.saleLeverageFor(CE, 60)).leverage, 200);
  assert.match((await svc.setLeveragePrice({ ...ON, below: 500 }) as { reason: string }).reason, /1 to 200/);
  try {
    assert.deepEqual(await svc.setLeveragePrice(ON), { ok: true, leveragePrice: ON });
    assert.deepEqual(await svc.saleLeverageFor(CE, 60), { leverage: 100, why: 'price' });
    const open = [{ plan: { symbol: CE, origin: 'strategy', leverage: 200 } }] as never;
    assert.deepEqual(await svc.saleLeverageFor(CE, 60, open), { leverage: 200, why: 'held' });
    assert.deepEqual(await svc.saleLeverageFor('C-BTC-1-080926', 60, open), { leverage: 100, why: 'price' }, 'another contract is not it');
  } finally {
    await svc.setLeveragePrice(LEVERAGE_PRICE_DEFAULT);
  }
});
