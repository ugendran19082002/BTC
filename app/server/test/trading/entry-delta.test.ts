import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { resetEntryDeltasForTest, withEntryDeltas, type DeltaAsk } from '../../src/trading/entry-delta.js';
import type { TradeRecord } from '../../src/trading/engine.js';

/** The delta tag (owner, 30 Nov 2026): the delta a signal trade was sold at -- kept since, read off the record before. */
const T = 1_796_000_040_000; // on a minute
const rec = (id: string, o: { delta?: number; signal?: boolean; position?: number; filledAt?: number | null; symbol?: string } = {}): TradeRecord => ({
  state: {
    tradeId: id, position: o.position ?? 0,
    fills: o.filledAt === null ? [] : [{ role: 'entry', side: 'sell', size: 2, price: 20, ts: o.filledAt ?? T + 30_000, orderId: 'x' }],
  },
  plan: {
    tradeId: id, symbol: o.symbol ?? 'C-BTC-61400-301126',
    ...(o.signal === false ? {} : { signal: { method: 'm', n: 1, name: 'x', mode: 'single', tf: '5m', dir: 1, triggerTime: 0, ...(o.delta !== undefined ? { delta: o.delta } : {}) } }),
  },
  events: [],
} as unknown as TradeRecord);

beforeEach(() => resetEntryDeltasForTest());

test('[critical] a trade that kept its delta shows it as kept; nothing is read for it', async () => {
  let asked = 0;
  const out = await withEntryDeltas([rec('a', { delta: 0.128 })], async () => { asked++; return new Map(); });
  assert.equal(asked, 0);
  assert.equal(out[0]!.plan.signal!.delta, 0.128);
  assert.equal(out[0]!.plan.signal!.deltaApprox, undefined);
});

test('[critical] one from before: the record\'s delta at the minute it filled, said as approx; read once and kept', async () => {
  const seen: DeltaAsk[][] = [];
  const read = async (asks: readonly DeltaAsk[]) => { seen.push([...asks]); return new Map(asks.map((a) => [`${a.symbol}@${a.minute}`, 0.131])); };
  const out = await withEntryDeltas([rec('b'), rec('c')], read);
  assert.deepEqual(seen, [[{ symbol: 'C-BTC-61400-301126', minute: T }]], 'one ask for the same contract and minute');
  assert.deepEqual(out.map((r) => [r.plan.signal!.delta, r.plan.signal!.deltaApprox]), [[0.131, true], [0.131, true]]);
  const again = await withEntryDeltas([rec('b')], read);
  assert.equal(seen.length, 1, 'kept: not read again');
  assert.equal(again[0]!.plan.signal!.delta, 0.131);
});

test('no signal, no fill, or nothing in the record: no delta; a trade still open is asked again next time', async () => {
  let asks = 0;
  const none = async (a: readonly DeltaAsk[]) => { asks += a.length; return new Map<string, number>(); };
  const out = await withEntryDeltas([rec('d', { signal: false }), rec('e', { filledAt: null }), rec('f'), rec('g', { position: -2, symbol: 'P-BTC-59000-301126' })], none);
  assert.equal(asks, 2, 'only the two filled signal trades are asked');
  assert.ok(out.every((r) => r.plan.signal?.delta === undefined));
  await withEntryDeltas([rec('f'), rec('g', { position: -2, symbol: 'P-BTC-59000-301126' })], none);
  assert.equal(asks, 3, 'the closed one is not asked again; the open one is');
});

test('a failed read shows none and breaks nothing', async () => {
  const out = await withEntryDeltas([rec('h')], async () => { throw new Error('no table'); });
  assert.equal(out[0]!.plan.signal!.delta, undefined);
});
