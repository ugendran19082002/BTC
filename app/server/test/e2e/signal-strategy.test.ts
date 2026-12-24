import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A signal strategy, end to end (2 Oct 2026): the desk's entry signals traded
 * as options -- a BUY sells the put, a SELL the call -- with the signal's SL and
 * TGT on the BTC perpetual as the trade's exits. Through the real HTTP API, the
 * real runner and engine on the service's paper exchange, and the real
 * database. The board is a fixed one handed to the runner; nothing leaves the
 * machine.
 */

const dir = mkdtempSync(join(tmpdir(), 'sig-'));
process.env.CHAIN_DB = join(dir, 'chain.db');
process.env.DELTA_LIVE_TRADING = '0';

const { hashPassword, COOKIE } = await import('../../src/http/session.js');
const { buildApp } = await import('../../src/http/app.js');
const { AuthService } = await import('../../src/auth/service.js');
const { AuthStore } = await import('../../src/auth/store.js');
const { Secrets } = await import('../../src/auth/secrets.js');
const { closePool, one, query, rows } = await import('../../src/db/pool.js');
const { initTradingService, tradingService } = await import('../../src/trading/service.js');
const { initStrategyStore, strategyStore } = await import('../../src/http/routes/strategy.routes.js');
const { StrategyRunner, signalKeyOf } = await import('../../src/strategy/runner.js');
const { exitMomentFor, istDate } = await import('../../src/strategy/schedule.js');
const { SELL_ONLY_RULE } = await import('../../src/strategy/types.js');
const { signalReasons } = await import('../../src/strategy/signal-reasons.js');
type MethodRead = import('../../src/entry/types.js').MethodRead;
type SignalBoard = import('../../src/strategy/runner.js').SignalBoard;

await initTradingService();
await initStrategyStore();
/*
 * Each side's own limit (12 Oct 2026) is 80% of the cap where none is chosen, and this desk's signals are nearly all
 * BUYs -- puts. The tests below that pin the cap itself would meet the puts' limit first, so here each side is given
 * the whole cap; the test of the sides' limits sets its own, and puts these back.
 */
for (const key of ['signal_ce_max_pct', 'signal_pe_max_pct']) await tradingService().settings.set(key, '100');
await (await import('../../src/entry/paper.js')).entrySchema();
const auth = await AuthStore.open();
await auth.seedUser('desk', hashPassword('correct horse battery'), Date.now());
await auth.createSession({ token: 'sig-session', stage: 'full', now: Date.now(), ttlMs: 3_600_000, ip: null, userAgent: null });

type App = Awaited<ReturnType<typeof buildApp>>;
let app: App;
before(async () => {
  app = await buildApp({ auth: new AuthService({ store: auth, secrets: new Secrets('sig-secret'), now: Date.now }) });
});
after(async () => { tradingService().stop(); await app.close(); await closePool(); });

const cookie = { cookie: `${COOKIE}=${encodeURIComponent('sig-session')}` };
const api = async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, headers: cookie, ...(payload === undefined ? {} : { payload: payload as object }) });
  return { status: r.statusCode, body: r.json() as Record<string, any> };
};

// ------------------------------------------------------------ the board, the clock, the signals

const EXPIRY = '031026';
const EXPIRY_TS = Math.floor(Date.now() / 1000) + 86_400;
const PUT = 84_000, CALL = 86_000;
const paper = () => tradingService().paper()!;
for (const [cp, strike, pid] of [['P', PUT, 7001], ['C', CALL, 7002]] as const) {
  const symbol = `${cp}-BTC-${strike}-${EXPIRY}`;
  paper().addProduct({ symbol, productId: pid, underlying: 'BTC', optionSide: cp === 'P' ? 'PE' : 'CE', strike, expiryTs: EXPIRY_TS, tickSize: 0.1, lotSize: 1, contractValue: 0.001, state: 'live' });
  paper().setQuote({ symbol, bid: 18, ask: 18.5, bidSize: 5_000, askSize: 5_000, mark: 18.2, ts: Date.now() });
}
const board: SignalBoard = {
  live: true, isDaily: true, expiry: EXPIRY, expiryTs: EXPIRY_TS, spot: 85_000,
  candidates: [
    { cp: 'P', strike: PUT, sellPrice: 18, pOtm: 0.8, moneyness: 'OTM', ask: 18.5 },
    { cp: 'C', strike: CALL, sellPrice: 18, pOtm: 0.8, moneyness: 'OTM', ask: 18.5 },
  ],
};

/** 10:00 IST today: inside the strategy's 09:00-17:00 window, whenever the test runs. */
const [y, mo, d] = istDate(Date.now()).split('-').map(Number) as [number, number, number];
const TEN = Date.UTC(y, mo - 1, d) - 330 * 60_000 + 10 * 3_600_000;
let clock = TEN;
const runner = new StrategyRunner(strategyStore(), () => clock, async () => board);

let trigger = 1_790_000_000;
const signal = (o: Partial<MethodRead> = {}): MethodRead => ({
  id: 'breakout', n: 1, code: '1', name: 'Breakout', group: 'breakout', summary: '', mode: 'single', tf: '5m',
  dir: 'long', state: 'TRADE', steps: [], gates: [], score: 70, scoreParts: [], alignment: null, reason: '',
  triggerTime: trigger += 300,
  plan: { entryLo: 84_950, entryHi: 85_000, stop: 84_600, tp1: 85_500, tp2: 85_900, tp3: null, tpWhy: [], rr: 1.25 },
  ...o,
});

const config = {
  trigger: 'signal', signal: { mode: 'single', tf: '5m', methods: ['breakout'], target: 'tp1', maxOpen: 1, enterOn: 'signal' },
  liveOrders: false,
  entryTime: '09:00', exitTime: '17:00', lots: 1, legs: 'both',
  strikeRule: 'premium', premium: { mode: 'atMost', usd: 20, fallbackUsd: null },
  entryPrice: 'offer', crossAfterSec: 5, maxCrossSpreadPct: 0.5,
  takeProfitPct: 0.99, stopLossPct: 3, minPremiumUsd: 1,
  weekdays: [0, 1, 2, 3, 4, 5, 6], graceMin: 60,
};
const runsOf = (id: string) => rows<{ status: string; detail: string; trade_id: string | null; signal_key: string }>(
  'SELECT status, detail, trade_id, signal_key FROM strategy_signal_runs WHERE strategy_id = $1 ORDER BY id', [id]);

// ------------------------------------------------------------ saving

/**
 * A clean account for a test that sells a strike of its own (14 Oct 2026). One trade per contract on an account: a
 * contract an earlier test left open is taken off the board, and this file's board has one put and one call -- so a
 * test that is about what it sells starts with nothing open, as the desk would on a fresh day.
 */
async function freshAccount(): Promise<void> {
  // Through the desk itself, as a person would: each position bought back, each working entry taken off -- so the
  // paper exchange's positions and resting orders go with them, and nothing is left for a later case to trip on.
  const svc = tradingService();
  for (const t of await svc.openTrades()) {
    paper().setQuote({ symbol: t.plan.symbol, bid: 1, ask: 1.5, bidSize: 5_000, askSize: 5_000, mark: 1.2, ts: Date.now() });
    if (t.state.position === 0) await svc.cancel(t.state.tradeId).catch(() => null);
    else await svc.close(t.state.tradeId, undefined, 'test: a fresh account').catch(() => null);
  }
  await until(async () => (await svc.openTrades()).length, (n) => n === 0, 'every trade closed');
  quoteBoard();
}

/**
 * A fresh desk for a test of the limits on open trades: nothing open, and every strategy an earlier case left
 * switched on switched off -- one trade per contract lets those find a strike of their own, and take a place the
 * test is counting.
 */
async function freshDesk(): Promise<void> {
  await freshAccount();
  for (const st of await strategyStore().all()) {
    if (st.enabled) await api('POST', `/api/strategies/${st.id}/enabled`, { enabled: false });
  }
}

/**
 * More strikes on the board, further out on both sides, for a test that sells several at once: one trade per
 * contract (14 Oct 2026), so a run of signals needs as many strikes as it places. Returns what takes them off again.
 */
function extraStrikes(n: number): () => void {
  const added: { cp: 'P' | 'C'; strike: number }[] = [];
  for (let i = 0; i < n; i++) added.push({ cp: 'P', strike: PUT - 200 * (i + 1) }, { cp: 'C', strike: CALL + 200 * (i + 1) });
  for (const [k, a] of added.entries()) {
    const step = Math.floor(k / 2), symbol = `${a.cp}-BTC-${a.strike}-${EXPIRY}`;
    paper().addProduct({ symbol, productId: 7100 + k, underlying: 'BTC', optionSide: a.cp === 'P' ? 'PE' : 'CE', strike: a.strike, expiryTs: EXPIRY_TS, tickSize: 0.1, lotSize: 1, contractValue: 0.001, state: 'live' });
    paper().setQuote({ symbol, bid: 17 - step, ask: 17.5 - step, bidSize: 5_000, askSize: 5_000, mark: 17.2 - step, ts: Date.now() });
    board.candidates.push({ cp: a.cp, strike: a.strike, sellPrice: 17 - step, pOtm: 0.82 + step / 100, moneyness: 'OTM', ask: 17.5 - step });
  }
  return () => { board.candidates = board.candidates.filter((c) => !added.some((a) => a.cp === c.cp && a.strike === c.strike)); };
}

/** Keeps every strike on the board quoted -- the extra ones a little cheaper each step out. */
function quoteBoard(): void {
  for (const c of board.candidates) {
    const main = (c.cp === 'P' && c.strike === PUT) || (c.cp === 'C' && c.strike === CALL);
    const bid = main ? 18 : c.sellPrice ?? 15;
    paper().setQuote({ symbol: `${c.cp}-BTC-${c.strike}-${EXPIRY}`, bid, ask: bid + 0.5, bidSize: 5_000, askSize: 5_000, mark: bid + 0.2, ts: Date.now() });
  }
}

test('[critical] a signal strategy saves with its signals, live orders off -- and a bad one is refused in words', async () => {
  const bad = await api('POST', '/api/strategies', { name: 'Sig bad', config: { ...config, signal: { ...config.signal, methods: [] } } });
  assert.equal(bad.status, 422);
  assert.ok(bad.body.problems.some((p: string) => /at least one method/.test(p)));
  const unknown = await api('POST', '/api/strategies', { name: 'Sig bad', config: { ...config, signal: { ...config.signal, methods: ['nope'] } } });
  assert.ok(unknown.body.problems.some((p: string) => /No such method: nope/.test(p)));
  const noTf = await api('POST', '/api/strategies', { name: 'Sig bad', config: { ...config, signal: { ...config.signal, tf: '2m' } } });
  assert.ok(noTf.body.problems.some((p: string) => /Pick a timeframe/.test(p)));

  const r = await api('POST', '/api/strategies', { name: 'Sig BO', config });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-bo'");
  assert.equal(row!.config.trigger, 'signal');
  // ...and written down as sold: what a strategy is unless it says bought.
  assert.deepEqual(row!.config.signal, { ...config.signal, action: 'sell' }, 'every signal setting kept, not dropped by the cleaner');
  assert.equal(row!.config.liveOrders, false);
  await api('POST', '/api/strategies/sig-bo/enabled', { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
});

test('the list says a signal strategy has no entry time, and whether it is taking signals', async () => {
  const r = await api('GET', '/api/strategies');
  const s = r.body.strategies.find((x: any) => x.id === 'sig-bo');
  assert.equal(s.nextEntryAt, null);
  assert.match(s.status, /taking signals|outside its window/);
  assert.ok(Array.isArray(r.body.signalRuns));
});

// ------------------------------------------------------------ live orders off

test('[critical] live orders off: it writes down what it would sell -- the put for a BUY -- and sends nothing', async () => {
  const before = (await tradingService().openTrades()).length;
  await runner.onSignal(signal());
  const [run] = await runsOf('sig-bo');
  assert.equal(run!.status, 'would-place', run!.detail);
  assert.match(run!.detail, /#1 Breakout BUY \| live orders off: would sell PE 84000 x1 @ 18 · perp SL 84600 · TGT 85500/);
  assert.equal((await tradingService().openTrades()).length, before, 'no order');
});

// ------------------------------------------------------------ live orders on

test('[critical] live orders on: a BUY sells the put, with the signal\'s perp SL and TGT as its exits', async () => {
  await api('POST', '/api/strategies', { id: 'sig-bo', name: 'Sig BO', config: { ...config, liveOrders: true } });
  const s = signal();
  await runner.onSignal(s);
  const run = (await runsOf('sig-bo')).find((x) => x.signal_key === signalKeyOf(s))!;
  assert.equal(run.status, 'placed', run.detail);
  const t = await one<{ plan: any }>('SELECT plan FROM trades WHERE trade_id = $1', [run.trade_id]);
  assert.equal(t!.plan.optionSide, 'PE');
  assert.equal(t!.plan.strategyId, 'sig-bo');
  assert.deepEqual(t!.plan.underlying, { dir: 1, stop: 84_600, target: 85_500, source: 'BTC perp', entry: null });
  assert.ok(t!.plan.stopPrice > 18, 'the premium stop, the backstop at Delta, is on the plan as well');
});

test('[critical] the same signal again is not traded twice; a new one while one is open waits its turn (at most 1)', async () => {
  const runsBefore = (await runsOf('sig-bo')).length;
  const last = (await runsOf('sig-bo')).at(-1)!;
  const [, , , , trig] = last.signal_key.split('|');
  await runner.onSignal(signal({ triggerTime: Number(trig) }));
  assert.equal((await runsOf('sig-bo')).length, runsBefore, 'claimed once: the second sighting writes nothing');
  await runner.onSignal(signal());
  const skip = (await runsOf('sig-bo')).at(-1)!;
  assert.equal(skip.status, 'skipped');
  assert.match(skip.detail, /already 1 of its trade open \(1 live\) -- at most 1/);
});

test('[critical] a SELL sells the call', async () => {
  await api('POST', '/api/strategies', { name: 'Sig BO sell', config: { ...config, liveOrders: true } });
  await api('POST', '/api/strategies/sig-bo-sell/enabled', { enabled: true });
  await api('POST', '/api/strategies/sig-bo/enabled', { enabled: false });
  await runner.onSignal(signal({ dir: 'short', plan: { entryLo: 85_000, entryHi: 85_050, stop: 85_400, tp1: 84_500, tp2: null, tp3: null, tpWhy: [], rr: 1.25 } }));
  const run = (await runsOf('sig-bo-sell')).at(-1)!;
  assert.equal(run.status, 'placed', run.detail);
  const t = await one<{ plan: any }>('SELECT plan FROM trades WHERE trade_id = $1', [run.trade_id]);
  assert.equal(t!.plan.optionSide, 'CE');
  assert.deepEqual(t!.plan.underlying, { dir: -1, stop: 85_400, target: 84_500, source: 'BTC perp', entry: null });
});

// ------------------------------------------------------------ filled, then closed at the end of its window

const until = async <T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 15_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v).slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 200));
  }
};

test('[critical] the put fills -- at the bid after 5 s -- and at the end of its window it is bought back, said on its signal', async () => {
  const run = (await runsOf('sig-bo')).find((x) => x.status === 'placed')!;
  const filled = await until(
    () => one<{ position: number; state: any }>('SELECT position, state FROM trades WHERE trade_id = $1', [run.trade_id]),
    (t) => t?.position === -1, 'the entry filled',
  );
  const fill = filled!.state.fills.find((f: any) => f.role === 'entry');
  assert.equal(fill.price, 18, 'crossed to the bid after 5 s');
  // The option's own target and stop reach Delta as well: the backstop, working with the desk down.
  const book = await until(
    async () => (await paper().getOpenOrders(`P-BTC-${PUT}-${EXPIRY}`)).filter((o) => o.reduceOnly),
    (o) => o.length === 2, 'the option target and stop on the book');
  assert.ok(book.some((o) => o.type === 'limit' && o.limitPrice! < 18), 'the option target, a buy-back under the entry');
  assert.ok(book.some((o) => o.type !== 'limit' && o.stopPrice! > 18), 'the option stop, the backstop above it');
  // A second past its 17:00 end, measured from the fill -- which carries the real clock, so a test run after
  // 17:00 IST would otherwise read as filled after the end and roll to tomorrow's.
  clock = exitMomentFor('17:00', fill.ts) + 1_000;
  await (runner as unknown as { considerExit(s: unknown): Promise<void> }).considerExit((await strategyStore().get('sig-bo'))!);
  clock = TEN;
  await until(
    () => one<{ position: number }>('SELECT position FROM trades WHERE trade_id = $1', [run.trade_id]),
    (t) => t?.position === 0, 'the put bought back',
  );
  const after = (await runsOf('sig-bo')).find((x) => x.trade_id === run.trade_id)!;
  assert.match(after.detail, /\| closed at 5:00 PM, the end of its window$/);
  assert.equal((await rows('SELECT 1 FROM strategy_runs WHERE strategy_id = $1', ['sig-bo'])).length, 0, 'no daily run row made up for it');
});

test('the list carries each signal run in the shape the screen reads', async () => {
  const r = await api('GET', '/api/strategies?journal=1');
  const run = r.body.signalRuns.find((x: any) => x.strategyId === 'sig-bo' && x.status === 'placed');
  assert.ok(run, JSON.stringify(r.body.signalRuns).slice(0, 300));
  for (const k of ['id', 'signalKey', 'method', 'mode', 'tf', 'dir', 'status', 'detail', 'tradeId', 'at']) assert.ok(k in run, k);
  assert.equal(run.dir, 1);
  assert.equal(run.method, 'breakout');
  const m = await api('GET', '/api/entry/methods');
  assert.equal(m.body.methods.length, 81);
  assert.deepEqual(Object.keys(m.body.methods[0]).sort(), ['group', 'id', 'n', 'name', 'orderSide', 'sl', 'summary']);
  assert.deepEqual([m.body.methods[0].orderSide, m.body.methods[9].orderSide], ['BUY', 'SELL'], '#1 Breakout BUY, #10 VWAP reversion SELL');
});

// ------------------------------------------------------------ several timeframes

test('[critical] without the chain on 5m and 1h: both timeframes taken, 15m not -- saved in the desk\'s order', async () => {
  const multi = { ...config, signal: { ...config.signal, tfs: ['1h', '5m', '1h'], maxOpen: 100 }, liveOrders: false };
  const r = await api('POST', '/api/strategies', { name: 'Sig multi', config: multi });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual((await strategyStore().get('sig-multi'))!.config.signal!.tfs, ['5m', '1h']);
  const bad = await api('POST', '/api/strategies', { name: 'Sig multi bad', config: { ...multi, signal: { ...multi.signal, tfs: ['5m', '6h'] } } });
  assert.ok(bad.body.problems.some((p: string) => /Pick a timeframe/.test(p)), 'a timeframe the desk does not read is refused');
  // 2h is one of the desk's timeframes since 6 Oct 2026: a strategy may be made for it -- and trades it only then.
  const two = await api('POST', '/api/strategies', { name: 'Sig two hour', config: { ...multi, signal: { ...multi.signal, tfs: ['2h'] } } });
  assert.equal(two.status, 200, JSON.stringify(two.body));
  assert.deepEqual((await strategyStore().get('sig-two-hour'))!.config.signal!.tfs, ['2h']);
  await api('POST', '/api/strategies/sig-multi/enabled', { enabled: true });
  for (const sym of [`P-BTC-${PUT}-${EXPIRY}`, `C-BTC-${CALL}-${EXPIRY}`]) {
    paper().setQuote({ symbol: sym, bid: 18, ask: 18.5, bidSize: 5_000, askSize: 5_000, mark: 18.2, ts: Date.now() });
  }
  await runner.onSignal(signal({ tf: '5m' }));
  await runner.onSignal(signal({ tf: '1h' }));
  await runner.onSignal(signal({ tf: '15m' }));
  // A 2h signal is not this strategy's: it was saved for 5m and 1h, and a new timeframe joins no strategy by itself.
  await runner.onSignal(signal({ tf: '2h' }));
  assert.deepEqual((await runsOf('sig-multi')).map((x) => x.signal_key.split('|')[2]), ['5m', '1h']);
  assert.deepEqual(await runsOf('sig-two-hour'), [], 'and the 2h strategy, switched off, took nothing');
  await api('POST', '/api/strategies/sig-multi/enabled', { enabled: false });
  // Switched on, the 2h strategy takes the 2h signal and no other timeframe's.
  await api('POST', '/api/strategies/sig-two-hour/enabled', { enabled: true });
  await runner.onSignal(signal({ tf: '1h', triggerTime: signal().triggerTime + 7_200 }));
  await runner.onSignal(signal({ tf: '2h', triggerTime: signal().triggerTime + 7_200 }));
  assert.deepEqual((await runsOf('sig-two-hour')).map((x) => x.signal_key.split('|')[2]), ['2h']);
  await api('POST', '/api/strategies/sig-two-hour/enabled', { enabled: false });
});

// ------------------------------------------------------------ what it does not take

test('another method, another timeframe, another way: not its signal -- nothing written', async () => {
  const n = (await runsOf('sig-bo-sell')).length;
  await runner.onSignal(signal({ id: 'momentum' }));
  await runner.onSignal(signal({ tf: '15m' }));
  await runner.onSignal(signal({ mode: 'mtf' }));
  await runner.onSignal(signal({ state: 'WAIT' }));
  assert.equal((await runsOf('sig-bo-sell')).length, n);
});

test('[critical] auto-trading off, or outside its window: nothing taken', async () => {
  const n = (await runsOf('sig-bo-sell')).length;
  await tradingService().settings.set('scheduler_enabled', '0');
  await runner.onSignal(signal({ dir: 'short' }));
  await tradingService().settings.set('scheduler_enabled', '1');
  clock = TEN + 8 * 3_600_000;                       // 18:00 IST, past its 17:00 end
  await runner.onSignal(signal({ dir: 'short' }));
  clock = TEN;
  assert.equal((await runsOf('sig-bo-sell')).length, n);
});

// ------------------------------------------------------------ renamed

test('[critical] renamed: its open position, its order history and the order detail all say the new name', async () => {
  const open = (await runsOf('sig-bo-sell')).find((x) => x.status === 'placed')!;
  const closed = (await runsOf('sig-bo')).find((x) => x.status === 'placed')!;
  const before = await api('GET', '/api/trade/status');
  assert.equal(before.body.open.find((t: any) => t.tradeId === open.trade_id).plan.strategyName, 'Sig BO sell', 'the name it was placed under');

  const sell = (await strategyStore().get('sig-bo-sell'))!;
  assert.equal((await api('POST', '/api/strategies', { id: 'sig-bo-sell', name: 'Breakout CE', config: sell.config })).status, 200);
  const bo = (await strategyStore().get('sig-bo'))!;
  assert.equal((await api('POST', '/api/strategies', { id: 'sig-bo', name: 'Breakout PE', config: bo.config })).status, 200);

  await new Promise((r) => setTimeout(r, 1_000));     // past the status cache (STATUS_TTL_MS)
  const status = await api('GET', '/api/trade/status');
  const pos = status.body.open.find((t: any) => t.tradeId === open.trade_id);
  assert.equal(pos.plan.strategyName, 'Breakout CE', 'Positions');
  assert.equal(pos.plan.strategyId, 'sig-bo-sell', 'the id does not change');

  const history = await api('GET', '/api/trade/history');
  const names = new Map(history.body.trades.map((t: any) => [t.tradeId, t.plan.strategyName]));
  assert.equal(names.get(open.trade_id), 'Breakout CE', 'Orders, open');
  assert.equal(names.get(closed.trade_id), 'Breakout PE', 'Orders, closed');

  const detail = await api('GET', `/api/trade/${encodeURIComponent(closed.trade_id!)}`);
  assert.equal(detail.body.trade.plan.strategyName, 'Breakout PE', 'the order detail');
  // the journal keeps what was true when it was placed
  const stored = await one<{ plan: any }>('SELECT plan FROM trades WHERE trade_id = $1', [closed.trade_id]);
  assert.equal(stored!.plan.strategyName, 'Sig BO');
  // and the signal it traded, for the labels
  assert.deepEqual(detail.body.trade.plan.signal, { method: 'breakout', n: 1, name: 'Breakout', mode: 'single', tf: '5m', dir: 1, triggerTime: stored!.plan.signal.triggerTime });
  assert.deepEqual(detail.body.trade.plan.underlying, { dir: 1, stop: 84_600, target: 85_500, source: 'BTC perp', entry: null });
});

// ------------------------------------------------------------ at most N open, with live orders off

test('[critical] live orders off: "at most 2 open" counts the would-sells still in play -- the third waits', async () => {
  const cfg2 = { ...config, signal: { ...config.signal, maxOpen: 2 }, liveOrders: false };
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig cap', config: cfg2 })).status, 200);
  await api('POST', '/api/strategies/sig-cap/enabled', { enabled: true });
  await api('POST', '/api/strategies/sig-bo-sell/enabled', { enabled: false });
  const take = async () => {
    const s = signal();
    // the paper log writes every TRADE before the runner sees it (index.ts recordSetups)
    await rows(`INSERT INTO entry_setups (method, mode, tf, dir, trigger_at, first_seen, entry_lo, entry_hi, stop, tp1, rr, graded_to)
                VALUES ($1, $2, $3, 1, $4, $5, 84950, 85000, 84600, 85500, 1.25, 0)`, [s.id, s.mode, s.tf, s.triggerTime, Date.now()]);
    return s;
  };
  for (const sym of [`P-BTC-${PUT}-${EXPIRY}`, `C-BTC-${CALL}-${EXPIRY}`]) {
    paper().setQuote({ symbol: sym, bid: 18, ask: 18.5, bidSize: 5_000, askSize: 5_000, mark: 18.2, ts: Date.now() });
  }
  // seven signals in the same minute, side by side, as the recorder hands them over
  const seven = await Promise.all(Array.from({ length: 7 }, take));
  await Promise.all(seven.map((s) => runner.onSignal(s)));
  const runs = await runsOf('sig-cap');
  assert.equal(runs[0]!.status, 'would-place', runs[0]!.detail);
  assert.deepEqual(runs.map((r) => r.status), ['would-place', 'would-place', 'skipped', 'skipped', 'skipped', 'skipped', 'skipped']);
  assert.match(runs[2]!.detail, /already 2 of its trades open \(2 would-sell\) -- at most 2/);

  // one of the two ends (its paper trade stopped out): the next signal is taken
  await rows(`UPDATE entry_setups SET status = 'stop' WHERE trigger_at = $1`, [seven[0]!.triggerTime]);
  await runner.onSignal(await take());
  assert.equal((await runsOf('sig-cap')).at(-1)!.status, 'would-place');
});

test('a deleted strategy\'s trades keep the name they were placed under', async () => {
  const closed = (await runsOf('sig-bo')).find((x) => x.status === 'placed')!;
  await app.inject({ method: 'DELETE', url: '/api/strategies/sig-bo', headers: cookie });
  const history = await api('GET', '/api/trade/history');
  assert.equal(history.body.trades.find((t: any) => t.tradeId === closed.trade_id).plan.strategyName, 'Sig BO');
});

// ------------------------------------------------------------ the trade history

test('[critical] the trade history: the signal\'s perp levels, the paper log\'s verdict, and a real order\'s option, exit and money', async () => {
  const r = await api('GET', '/api/strategies?journal=1');
  const trades: any[] = r.body.signalTrades;
  const sold = trades.find((t) => t.strategyId === 'sig-bo-sell' && t.status === 'placed');
  assert.ok(sold, JSON.stringify(trades).slice(0, 400));
  assert.equal(sold.dir, -1);
  assert.equal(sold.option.side, 'CE');
  assert.equal(sold.option.strike, CALL);
  assert.equal(sold.option.perpStop, 85_400);
  assert.equal(sold.option.perpTarget, 84_500);

  const closed = trades.find((t) => t.status === 'placed' && t.option?.exitReason);
  assert.ok(closed, 'the one bought back at the end of its window');
  assert.equal(closed.option.open, false);
  assert.ok(closed.option.exit > 0);
  assert.equal(typeof closed.option.pnlUsd, 'number');
  assert.ok(closed.option.entryAt > 0 && closed.option.exitAt >= closed.option.entryAt, 'when it went in, and when it came out');

  const would = trades.find((t) => t.strategyId === 'sig-cap' && t.status === 'would-place' && t.perp?.status === 'stop');
  assert.ok(would, 'a would-sell, with what the paper log saw on the perp');
  assert.deepEqual(would.levels, { entryLo: 84_950, entryHi: 85_000, stop: 84_600, tp1: 85_500, tp2: null, tp3: null });
  assert.equal(would.option, null, 'nothing was sold');
  const skipped = trades.find((t) => t.strategyId === 'sig-cap' && t.status === 'skipped');
  assert.match(skipped.detail, /already 2 of its trades open/, 'and what was not taken, with why');
  assert.ok(!trades.some((t) => t.status === 'claimed'));
});

// ------------------------------------------------------------ entering "in the trade"

test('[critical] enter at the zone (the default): nothing at the signal; the option sold the moment the paper log grades the fill', async () => {
  const zone = { ...config, signal: { mode: 'single', tf: '15m', methods: ['breakout'], target: 'tp2', maxOpen: 5 }, liveOrders: true };
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig zone', config: zone })).status, 200);
  assert.equal((await strategyStore().get('sig-zone'))!.config.signal!.enterOn, 'zone', 'saved as the default');
  await api('POST', '/api/strategies/sig-zone/enabled', { enabled: true });
  for (const sym of [`P-BTC-${PUT}-${EXPIRY}`, `C-BTC-${CALL}-${EXPIRY}`]) {
    paper().setQuote({ symbol: sym, bid: 18, ask: 18.5, bidSize: 5_000, askSize: 5_000, mark: 18.2, ts: Date.now() });
  }
  const s = signal({ tf: '15m' });
  await runner.onSignal(s);
  assert.equal((await runsOf('sig-zone')).length, 0, 'the signal alone sells nothing');

  // the paper log writes the signal, then the real grader sees the perp trade into the zone
  const { recordSetups, saveGraded, onSetupFilled, workingRows } = await import('../../src/entry/paper.js');
  const seen: import('../../src/entry/paper.js').SetupFill[] = [];
  const off = onSetupFilled((f) => { seen.push(f); void runner.onSetupFilled(f); });
  await recordSetups([s], Date.now());
  const row = (await workingRows()).find((x) => x.tf === '15m' && x.triggerAt === s.triggerTime)!;
  // Filled now by the runner's clock (10:00 IST), not the machine's: before 10:00 the machine's own time read as a fill hours old.
  const filledAt = Math.floor(clock / 1000);
  await saveGraded(row.id, { ...row, status: 'filled', filledAt, fillPrice: 84_990 }, 'open');
  const run = await until(async () => (await runsOf('sig-zone')).at(-1), (x) => x?.status === 'placed', 'the zone entry');
  const t = await one<{ plan: any }>('SELECT plan FROM trades WHERE trade_id = $1', [run!.trade_id]);
  assert.equal(t!.plan.optionSide, 'PE');
  assert.deepEqual(t!.plan.underlying, { dir: 1, stop: 84_600, target: 85_900, source: 'BTC perp', entry: 84_990 }, 'TGT2, and the perp entry the fill');
  assert.match(run!.detail, /perp filled 84990 · perp SL 84600 · TGT 85900/);
  // The fill brings the score the signal was written with (10 Nov 2026), for a strategy's minimum score.
  assert.equal(seen.at(-1)?.score, 70, 'the grader\'s fill carries the signal\'s score');
  off();
});

test('[critical] at the zone: a fill reported late, or already out, is written down and not entered', async () => {
  const fill = (o: Partial<import('../../src/entry/paper.js').SetupFill>) => ({
    method: 'breakout', mode: 'single' as const, tf: '15m' as const, dir: 1 as const, triggerAt: trigger += 300,
    entryLo: 84_950, entryHi: 85_000, stop: 84_600, tp1: 85_500, tp2: 85_900, tp3: null,
    status: 'filled' as const, filledAt: Math.floor(clock / 1000), fillPrice: 84_990, ...o,
  });
  await runner.onSetupFilled(fill({ filledAt: Math.floor(clock / 1000) - 300 }));
  assert.match((await runsOf('sig-zone')).at(-1)!.detail, /filled at 84990 300s ago -- too late to enter/);
  await runner.onSetupFilled(fill({ status: 'stop' }));
  assert.match((await runsOf('sig-zone')).at(-1)!.detail, /was out \(SL\) in the same moment/);
  // a strategy that enters at the signal does not enter again at the fill
  const n = (await runsOf('sig-multi')).length;
  await runner.onSetupFilled(fill({ tf: '5m' }));
  assert.equal((await runsOf('sig-multi')).length, n);
  await api('POST', '/api/strategies/sig-zone/enabled', { enabled: false });
});

test('[critical] the trade history by IST day: today has them, a day before has none, a bad range is refused', async () => {
  const today = istDate(Date.now());
  const r = await api('GET', `/api/strategies/signal-trades?from=${today}&to=${today}`);
  assert.equal(r.status, 200);
  assert.ok(r.body.trades.length > 0 && r.body.trades.every((t: any) => istDate(t.at) === today), 'only today\'s');
  // Each not taken with the kinds of reason in its sentence (20 Oct 2026): the runner's own sentences, read back.
  const kinds = (re: RegExp) => r.body.trades.find((t: any) => re.test(t.detail))?.reasons;
  assert.deepEqual(kinds(/too late to enter/), ['late']);
  assert.deepEqual(kinds(/in the same moment/), ['over']);
  assert.ok(r.body.trades.filter((t: any) => t.status === 'placed' || t.status === 'would-place').every((t: any) => t.reasons.length === 0), 'taken: no reason');
  const unread = r.body.trades.filter((t: any) => t.reasons.includes('other')).map((t: any) => t.detail);
  assert.deepEqual(unread, [], 'every sentence the runner wrote here is a kind');
  const before = await api('GET', '/api/strategies/signal-trades?from=2020-01-01&to=2020-01-02');
  assert.deepEqual(before.body.trades, []);
  const bad = await api('GET', `/api/strategies/signal-trades?from=${today}&to=2020-01-01`);
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /on or before/);
});

test('[critical] two different signals, the same strike: both sold, each its own trade with its own perp levels (one trade per contract lifted, 14 Oct 2026)', async () => {
  await freshDesk();
  const two = { ...config, signal: { ...config.signal, maxOpen: 5 }, liveOrders: true };
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig same strike', config: two })).status, 200);
  await api('POST', '/api/strategies/sig-same-strike/enabled', { enabled: true });
  try {
    await runner.onSignal(signal());
    await runner.onSignal(signal({ plan: { entryLo: 84_900, entryHi: 84_950, stop: 84_500, tp1: 85_400, tp2: null, tp3: null, tpWhy: [], rr: 1.4 } }));
    const runs = await runsOf('sig-same-strike');
    assert.deepEqual(runs.map((r) => r.status), ['placed', 'placed'], runs.map((r) => r.detail).join(' / '));
    const plans = await Promise.all(runs.map((r) => one<{ plan: any }>('SELECT plan FROM trades WHERE trade_id = $1', [r.trade_id])));
    assert.deepEqual(plans.map((p) => p!.plan.symbol), [`P-BTC-${PUT}-${EXPIRY}`, `P-BTC-${PUT}-${EXPIRY}`], 'one strike, two trades');
    assert.deepEqual(plans.map((p) => p!.plan.underlying.stop), [84_600, 84_500], 'each signal its own SL');
  } finally {
    await api('POST', '/api/strategies/sig-same-strike/enabled', { enabled: false });
  }
});

test('[critical] two strategies of one account on the same signal: both sell it, each its own trade (owner, 14 Oct 2026: "allow")', async () => {
  await freshDesk();
  const cfg = { ...config, signal: { ...config.signal, maxOpen: 5 }, liveOrders: true };
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig first', config: cfg })).status, 200);
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig second', config: cfg })).status, 200);
  await api('POST', '/api/strategies/sig-first/enabled', { enabled: true });
  await api('POST', '/api/strategies/sig-second/enabled', { enabled: true });
  try {
    await runner.onSignal(signal({ triggerTime: 1_791_900_000 }));
    const first = (await runsOf('sig-first')).at(-1)!, second = (await runsOf('sig-second')).at(-1)!;
    assert.equal(first.signal_key, second.signal_key, 'the same signal');
    assert.deepEqual([first.status, second.status], ['placed', 'placed'], `${first.detail} / ${second.detail}`);
    assert.notEqual(first.trade_id, second.trade_id, 'two trades');
  } finally {
    await api('POST', '/api/strategies/sig-first/enabled', { enabled: false });
    await api('POST', '/api/strategies/sig-second/enabled', { enabled: false });
  }
});

test('[critical] option TP and SL at 0: nothing is placed on the option, no alarm -- the perp levels are its only exits', async () => {
  await freshAccount();
  const bare = { ...config, signal: { ...config.signal, maxOpen: 5 }, liveOrders: true, takeProfitPct: 0, stopLossPct: 0 };
  // As live: the desk has BTC's price, so a trade with no option stop is priced by where Delta would close it out.
  tradingService().noteSpot(85_000);
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig bare', config: bare })).status, 200);
  await api('POST', '/api/strategies/sig-bare/enabled', { enabled: true });
  const sym = `C-BTC-${CALL}-${EXPIRY}`;
  paper().setQuote({ symbol: sym, bid: 18, ask: 18.5, bidSize: 5_000, askSize: 5_000, mark: 18.2, ts: Date.now() });
  const before = (await paper().getOpenOrders(sym)).filter((o) => o.reduceOnly).length;
  await runner.onSignal(signal({ dir: 'short', plan: { entryLo: 85_000, entryHi: 85_050, stop: 85_400, tp1: 84_500, tp2: null, tp3: null, tpWhy: [], rr: 1.25 } }));
  const run = (await runsOf('sig-bare')).at(-1)!;
  assert.equal(run.status, 'placed', run.detail);
  const t = await until(
    () => one<{ plan: any; state: any; position: number }>('SELECT plan, state, position FROM trades WHERE trade_id = $1', [run.trade_id]),
    (x) => x?.position !== 0, 'the call filled');
  assert.equal(t!.plan.takeProfitPrice, null, 'no option target asked, none planned');
  assert.equal(t!.plan.stopPrice, null, 'no option stop asked, none planned');
  assert.deepEqual(t!.plan.underlying.stop, 85_400, 'the perp SL is its exit');
  await new Promise((r) => setTimeout(r, 1_500));
  assert.equal((await paper().getOpenOrders(sym)).filter((o) => o.reduceOnly).length, before, 'nothing new resting on the option');
  const st = await one<{ state: any }>('SELECT state FROM trades WHERE trade_id = $1', [run.trade_id]);
  assert.equal(st!.state.alarm ?? null, null, 'no "unprotected" alarm: it asked for no option stop');
  await api('POST', '/api/strategies/sig-bare/enabled', { enabled: false });
});

test('[critical] live orders switched ON: the would-sells written down while it was off no longer count toward "at most N"', async () => {
  await freshAccount();
  // sig-cap: at most 2, with 2 would-sells still in play in the paper log from the test above
  const cap = (await strategyStore().get('sig-cap'))!;
  await api('POST', '/api/strategies/sig-cap/enabled', { enabled: true });
  for (const sym of [`P-BTC-${PUT}-${EXPIRY}`, `C-BTC-${CALL}-${EXPIRY}`]) {
    paper().setQuote({ symbol: sym, bid: 18, ask: 18.5, bidSize: 5_000, askSize: 5_000, mark: 18.2, ts: Date.now() });
  }
  await runner.onSignal(signal());
  assert.match((await runsOf('sig-cap')).at(-1)!.detail, /already 2 of its trades open \(2 would-sell\)/, 'off: they count');
  assert.equal((await api('POST', '/api/strategies', { id: 'sig-cap', name: cap.name, config: { ...cap.config, liveOrders: true } })).status, 200);
  await runner.onSignal(signal());
  const last = (await runsOf('sig-cap')).at(-1)!;
  assert.equal(last.status, 'placed', `on: a real order, not blocked by would-sells -- ${last.detail}`);
  await api('POST', '/api/strategies/sig-cap/enabled', { enabled: false });
});

// ------------------------------------------------------------ the strike rule over the window

/*
 * The window cut into blocks, each with its own strike rule (4 Oct 2026): 9:00 AM
 * to 5:00 PM under "at most $20", from 1:00 PM "at most $10", from 3:00 PM the
 * third strike out. A board of its own, with strikes for each rule to find.
 */
const BLOCKS = [
  { at: '13:00', strikeRule: 'premium', strikeStep: 0, premium: { mode: 'atMost', usd: 10, fallbackUsd: null } },
  { at: '15:00', strikeRule: 'strict', strikeStep: 3, premium: { mode: 'atMost', usd: 10, fallbackUsd: null } },
];
const blocked = { ...config, signal: { ...config.signal, maxOpen: 10 }, strikeBlocks: BLOCKS };

test('[critical] strike blocks are saved with the strategy, in the database, as sent -- and a bad one is refused in words', async () => {
  const late = await api('POST', '/api/strategies', { name: 'Sig blocks', config: { ...blocked, strikeBlocks: [{ ...BLOCKS[0], at: '17:30' }] } });
  assert.equal(late.status, 422);
  assert.ok(late.body.problems.some((p: string) => /Block 2 \(5:30 PM\) must start after entry \(9:00 AM\) and before exit \(5:00 PM\)/.test(p)), late.body.problems.join(' '));
  const order = await api('POST', '/api/strategies', { name: 'Sig blocks', config: { ...blocked, strikeBlocks: [BLOCKS[1], BLOCKS[0]] } });
  assert.ok(order.body.problems.some((p: string) => /Block 3 \(1:00 PM\) must start after block 2/.test(p)), 'out of order is said, not sorted');
  const zero = await api('POST', '/api/strategies', { name: 'Sig blocks', config: { ...blocked, strikeBlocks: [{ ...BLOCKS[0], premium: { mode: 'atMost', usd: 0 } }] } });
  assert.ok(zero.body.problems.some((p: string) => /Block 2: the premium must be a positive number/.test(p)));

  const r = await api('POST', '/api/strategies', { name: 'Sig blocks', config: { ...blocked, strikeBlocks: [{ ...BLOCKS[0], stray: 'x' }, BLOCKS[1]] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-blocks'");
  assert.deepEqual(row!.config.strikeBlocks, BLOCKS, 'every block kept, and only its own keys');
  assert.deepEqual((await strategyStore().get('sig-blocks'))!.config.strikeBlocks, BLOCKS, 'and read back');
  const listed = (await api('GET', '/api/strategies')).body.strategies.find((x: any) => x.id === 'sig-blocks');
  assert.deepEqual(listed.config.strikeBlocks, BLOCKS, 'the screen gets them');
});

test('a strategy saved without blocks has none; a clock strategy never carries them', async () => {
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig one rule', config })).status, 200);
  const none = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-one-rule'");
  assert.deepEqual(none!.config.strikeBlocks, [], 'one rule for the whole window');
  const { trigger: _t, signal: _s, liveOrders: _l, ...clockOnly } = blocked;
  const r = await api('POST', '/api/strategies', { name: 'Clock blocks', config: clockOnly });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'clock-blocks'");
  assert.equal('strikeBlocks' in row!.config, false, 'dropped by the cleaner: the clock enters once, under one rule');
});

test('[critical] each signal is sold under the block the clock has reached, and its row says which', async () => {
  await freshAccount();
  const FAR = 83_600, FURTHER = 83_200;
  for (const [strike, pid, bid] of [[FAR, 7003, 9], [FURTHER, 7004, 4]] as const) {
    const symbol = `P-BTC-${strike}-${EXPIRY}`;
    paper().addProduct({ symbol, productId: pid, underlying: 'BTC', optionSide: 'PE', strike, expiryTs: EXPIRY_TS, tickSize: 0.1, lotSize: 1, contractValue: 0.001, state: 'live' });
    paper().setQuote({ symbol, bid, ask: bid + 0.5, bidSize: 5_000, askSize: 5_000, mark: bid + 0.2, ts: Date.now() });
  }
  paper().setQuote({ symbol: `P-BTC-${PUT}-${EXPIRY}`, bid: 18, ask: 18.5, bidSize: 5_000, askSize: 5_000, mark: 18.2, ts: Date.now() });
  const wide: SignalBoard = {
    ...board,
    candidates: [
      ...board.candidates,
      { cp: 'P', strike: FAR, sellPrice: 9, pOtm: 0.9, moneyness: 'OTM', ask: 9.5 },
      { cp: 'P', strike: FURTHER, sellPrice: 4, pOtm: 0.95, moneyness: 'OTM', ask: 4.5 },
    ],
  };
  const byBlock = new StrategyRunner(strategyStore(), () => clock, async () => wide);
  await api('POST', '/api/strategies/sig-blocks/enabled', { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
  const last = async () => (await runsOf('sig-blocks')).at(-1)!;

  clock = TEN;                                         // 10:00 -- before the first block: the strategy's own rule
  await byBlock.onSignal(signal());
  assert.match((await last()).detail, /would sell PE 84000 x1 @ 18 · perp SL 84600 · TGT 85500$/, 'at most $20, and no block named');

  clock = TEN + 3 * 3_600_000;                         // 13:00 -- the minute the second block starts
  await byBlock.onSignal(signal());
  assert.match((await last()).detail, /would sell PE 83600 x1 @ 9 .* · block 2, from 1:00 PM$/, 'at most $10');

  clock = TEN + 5.5 * 3_600_000;                       // 15:30 -- the third: the third strike out, whatever it pays
  await byBlock.onSignal(signal());
  assert.match((await last()).detail, /would sell PE 83200 x1 @ 4 .* · block 3, from 3:00 PM$/);

  // A block whose rule finds nothing refuses the signal, and says which block asked.
  const s = (await strategyStore().get('sig-blocks'))!;
  const none = [{ ...BLOCKS[0], premium: { mode: 'atMost', usd: 2, fallbackUsd: null } }];
  assert.equal((await api('POST', '/api/strategies', { id: s.id, name: s.name, config: { ...s.config, strikeBlocks: none } })).status, 200);
  clock = TEN + 4 * 3_600_000;
  await byBlock.onSignal(signal());
  const refused = await last();
  assert.equal(refused.status, 'refused', refused.detail);
  assert.match(refused.detail, /PE: nothing out of the money at or below \$2 · block 2, from 1:00 PM$/);

  // And a strike the block did find, turned down by a gate: the row still says which block chose it.
  assert.equal((await api('POST', '/api/strategies', { id: s.id, name: s.name, config: { ...s.config, strikeBlocks: BLOCKS, minPremiumUsd: 5 } })).status, 200);
  clock = TEN + 5.5 * 3_600_000;                       // 15:30 -- the third strike out pays 4, under its $5 floor
  await byBlock.onSignal(signal());
  const gated = await last();
  assert.equal(gated.status, 'refused', gated.detail);
  assert.match(gated.detail, /\| refused: PE 83200 @ 4 — .+ · block 3, from 3:00 PM$/, 'the strike the gate turned down, and the block');

  clock = TEN;
  await api('POST', '/api/strategies/sig-blocks/enabled', { enabled: false });
});

test('[critical] "at least OTM n" on a premium rule and on a block: saved only when set, and it decides the strike in real runs', async () => {
  await freshAccount();
  // Puts on the wide board: OTM 1 84,000 @ 18 · OTM 2 83,600 @ 9 · OTM 3 83,200 @ 4.
  const floored = {
    ...config, signal: { ...config.signal, maxOpen: 10 },
    premium: { mode: 'atMost', usd: 20, fallbackUsd: null, minOtm: 2 },               // picks OTM 1 @ 18: nearer than OTM 2
    strikeBlocks: [
      { at: '13:00', strikeRule: 'premium', strikeStep: 0, premium: { mode: 'atMost', usd: 10, fallbackUsd: null, minOtm: 1 } },   // picks OTM 2 @ 9: stands
      { at: '15:00', strikeRule: 'premium', strikeStep: 0, premium: { mode: 'atMost', usd: 20, fallbackUsd: null, minOtm: 3 } },   // picks OTM 1: sold at OTM 3
      { at: '16:00', strikeRule: 'premium', strikeStep: 0, premium: { mode: 'atMost', usd: 20, fallbackUsd: null, minOtm: 3, elseOtm: 2 } },   // picks OTM 1: its else names OTM 2
    ],
  };
  const badElse = await api('POST', '/api/strategies', { name: 'Sig floor', config: { ...floored, premium: { ...floored.premium, elseOtm: 0 } } });
  assert.equal(badElse.status, 422);
  assert.ok(badElse.body.problems.includes('The else strike must be OTM 1 to OTM 20.'), badElse.body.problems.join(' '));
  const bad = await api('POST', '/api/strategies', { name: 'Sig floor', config: { ...floored, premium: { ...floored.premium, minOtm: 0 } } });
  assert.equal(bad.status, 422);
  assert.ok(bad.body.problems.includes('The nearest strike a premium rule may sell must be OTM 1 to OTM 20, or switched off.'), bad.body.problems.join(' '));
  const badBlock = await api('POST', '/api/strategies', { name: 'Sig floor', config: { ...floored, strikeBlocks: [{ ...floored.strikeBlocks[0], premium: { mode: 'atMost', usd: 10, minOtm: 21 } }] } });
  assert.ok(badBlock.body.problems.some((p: string) => /^Block 2: The nearest strike a premium rule may sell/.test(p)));

  assert.equal((await api('POST', '/api/strategies', { name: 'Sig floor', config: floored })).status, 200);
  const row = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-floor'");
  assert.equal(row!.config.premium.minOtm, 2);
  assert.equal(row!.config.premium.elseOtm, 2, 'the else strike is written beside its rule: the rule\'s own when none was sent');
  assert.deepEqual(row!.config.strikeBlocks.map((b: any) => [b.premium.minOtm, b.premium.elseOtm]), [[1, 1], [3, 3], [3, 2]]);
  const plain = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-blocks'");
  assert.equal('minOtm' in plain!.config.premium, false, 'off is no key at all: a strategy that never used it is stored as before');
  assert.equal('elseOtm' in plain!.config.premium, false);

  const FAR = 83_600, FURTHER = 83_200;
  for (const [strike, pid, bid] of [[PUT, 7001, 18], [FAR, 7003, 9], [FURTHER, 7004, 4]] as const) {
    const symbol = `P-BTC-${strike}-${EXPIRY}`;
    paper().addProduct({ symbol, productId: pid, underlying: 'BTC', optionSide: 'PE', strike, expiryTs: EXPIRY_TS, tickSize: 0.1, lotSize: 1, contractValue: 0.001, state: 'live' });
    paper().setQuote({ symbol, bid, ask: bid + 0.5, bidSize: 5_000, askSize: 5_000, mark: bid + 0.2, ts: Date.now() });
  }
  const wide: SignalBoard = {
    ...board,
    candidates: [
      ...board.candidates,
      { cp: 'P', strike: FAR, sellPrice: 9, pOtm: 0.9, moneyness: 'OTM', ask: 9.5 },
      { cp: 'P', strike: FURTHER, sellPrice: 4, pOtm: 0.95, moneyness: 'OTM', ask: 4.5 },
    ],
  };
  const r = new StrategyRunner(strategyStore(), () => clock, async () => wide);
  await api('POST', '/api/strategies/sig-floor/enabled', { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
  const last = async () => (await runsOf('sig-floor')).at(-1)!;

  clock = TEN;                                         // the rule itself: at most $20 is OTM 1, the floor is OTM 2
  await r.onSignal(signal());
  assert.match((await last()).detail, /would sell PE 83600 x1 @ 9 \(rule failed: the premium's strike 84000 @ 18 is nearer than OTM 2 — went to the else strike OTM 2\) · perp SL 84600 · TGT 85500$/);

  clock = TEN + 3.5 * 3_600_000;                       // 13:30 -- at most $10 is OTM 2, past its OTM 1 floor: the premium's own strike
  await r.onSignal(signal());
  assert.match((await last()).detail, /would sell PE 83600 x1 @ 9 · perp SL 84600 · TGT 85500 · block 2, from 1:00 PM$/);

  clock = TEN + 5.5 * 3_600_000;                       // 15:30 -- at most $20 is OTM 1, the floor is OTM 3
  await r.onSignal(signal());
  assert.match((await last()).detail, /would sell PE 83200 x1 @ 4 \(rule failed: the premium's strike 84000 @ 18 is nearer than OTM 3 — went to the else strike OTM 3\) · perp SL 84600 · TGT 85500 · block 3, from 3:00 PM$/);

  clock = TEN + 6.5 * 3_600_000;                       // 16:30 -- the same rule, OTM 3, with an else strike of its own: OTM 2
  await r.onSignal(signal());
  assert.match((await last()).detail, /would sell PE 83600 x1 @ 9 \(rule failed: the premium's strike 84000 @ 18 is nearer than OTM 3 — went to the else strike OTM 2\) · perp SL 84600 · TGT 85500 · block 4, from 4:00 PM$/);

  // The rule failed and its else strike is not on the board: the signal is not taken, and its row -- the one the
  // trade history's Skipped tab shows -- says both halves and the block.
  const s = (await strategyStore().get('sig-floor'))!;
  const gone = [{ at: '13:00', strikeRule: 'premium', strikeStep: 0, premium: { mode: 'atMost', usd: 20, fallbackUsd: null, minOtm: 3, elseOtm: 9 } }];
  assert.equal((await api('POST', '/api/strategies', { id: s.id, name: s.name, config: { ...s.config, strikeBlocks: gone } })).status, 200);
  clock = TEN + 4 * 3_600_000;
  await r.onSignal(signal());
  const refused = await last();
  assert.equal(refused.status, 'refused', refused.detail);
  assert.equal(refused.detail.split(' | ')[1], "PE: rule failed — the premium's strike 84000 @ 18 is nearer than OTM 3 — and the else strike OTM 9 is not listed with a price · block 2, from 1:00 PM");
  // The rule failed, its else strike was chosen, and a gate turned that strike down: the row says all three.
  const low = [{ at: '13:00', strikeRule: 'premium', strikeStep: 0, premium: { mode: 'atMost', usd: 20, fallbackUsd: null, minOtm: 2, elseOtm: 3 } }];
  assert.equal((await api('POST', '/api/strategies', { id: s.id, name: s.name, config: { ...s.config, strikeBlocks: low, minPremiumUsd: 5 } })).status, 200);
  await r.onSignal(signal());
  const gatedElse = await last();
  assert.equal(gatedElse.status, 'refused', gatedElse.detail);
  assert.match(gatedElse.detail, /\| refused: PE 83200 @ 4 \(rule failed: the premium's strike 84000 @ 18 is nearer than OTM 2 — went to the else strike OTM 3\) — .+ · block 2, from 1:00 PM$/);
  const listed = (await api('GET', '/api/strategies?journal=1')).body.signalTrades.find((t: any) => t.strategyId === 'sig-floor' && t.status === 'refused' && /not listed/.test(t.detail));
  assert.match(listed.detail, /rule failed — .* · block 2, from 1:00 PM$/, 'and the history gets the same words');

  clock = TEN;
  await api('POST', '/api/strategies/sig-floor/enabled', { enabled: false });
});

// ------------------------------------------------------------ by delta, by distance

test('[critical] by delta and by distance: saved as sent, refused in words when unusable, and each signal is sold at the strike the rule names', async () => {
  await freshAccount();
  const greeks = {
    ...config, signal: { ...config.signal, maxOpen: 10 }, strikeRule: 'delta', delta: { max: 0.1 },
    strikeBlocks: [{ at: '13:00', strikeRule: 'distance', strikeStep: 0, premium: { mode: 'atMost', usd: 20, fallbackUsd: null }, distance: { pct: 2, scale: 'fixed' } }],
  };
  const bad = await api('POST', '/api/strategies', { name: 'Sig greeks', config: { ...greeks, delta: { max: 0.9 } } });
  assert.equal(bad.status, 422);
  assert.ok(bad.body.problems.includes('Delta must be between 0.01 and 0.50.'), bad.body.problems.join(' '));
  const far = await api('POST', '/api/strategies', { name: 'Sig greeks', config: { ...greeks, strikeBlocks: [{ ...greeks.strikeBlocks[0], distance: { pct: 0, scale: 'fixed' } }] } });
  assert.ok(far.body.problems.includes('Block 2: The distance from BTC must be above 0% and at most 20%.'), far.body.problems.join(' '));

  assert.equal((await api('POST', '/api/strategies', { name: 'Sig greeks', config: { ...greeks, delta: { max: 0.1, stray: 1 } } })).status, 200);
  const row = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-greeks'");
  assert.equal(row!.config.strikeRule, 'delta');
  assert.deepEqual(row!.config.delta, { max: 0.1 }, 'the number, and only its own key');
  assert.equal('distance' in row!.config, false, 'a rule never set is no key at all');
  assert.deepEqual(row!.config.strikeBlocks, greeks.strikeBlocks, 'the block keeps its distance, and carries no delta');
  // A strategy that uses neither is stored as it always was.
  const plain = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-one-rule'");
  assert.equal('delta' in plain!.config || 'distance' in plain!.config, false);

  const FAR = 83_600, FURTHER = 83_200;
  for (const [strike, pid, bid] of [[PUT, 7001, 18], [FAR, 7003, 9], [FURTHER, 7004, 4]] as const) {
    const symbol = `P-BTC-${strike}-${EXPIRY}`;
    paper().addProduct({ symbol, productId: pid, underlying: 'BTC', optionSide: 'PE', strike, expiryTs: EXPIRY_TS, tickSize: 0.1, lotSize: 1, contractValue: 0.001, state: 'live' });
    paper().setQuote({ symbol, bid, ask: bid + 0.5, bidSize: 5_000, askSize: 5_000, mark: bid + 0.2, ts: Date.now() });
  }
  const withDeltas: SignalBoard = {
    ...board,
    candidates: [
      { cp: 'P', strike: PUT, sellPrice: 18, pOtm: 0.8, moneyness: 'OTM', ask: 18.5, delta: -0.2 },
      { cp: 'C', strike: CALL, sellPrice: 18, pOtm: 0.8, moneyness: 'OTM', ask: 18.5, delta: 0.2 },
      { cp: 'P', strike: FAR, sellPrice: 9, pOtm: 0.9, moneyness: 'OTM', ask: 9.5, delta: -0.09 },
      { cp: 'P', strike: FURTHER, sellPrice: 4, pOtm: 0.95, moneyness: 'OTM', ask: 4.5, delta: -0.04 },
    ],
  };
  const r = new StrategyRunner(strategyStore(), () => clock, async () => withDeltas);
  await api('POST', '/api/strategies/sig-greeks/enabled', { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
  const last = async () => (await runsOf('sig-greeks')).at(-1)!;

  clock = TEN;                                         // delta at or under 0.10: 84,000 is 0.20, 83,600 is 0.09
  await r.onSignal(signal());
  assert.match((await last()).detail, /would sell PE 83600 x1 @ 9 \(delta 0\.09\) · perp SL 84600 · TGT 85500$/);

  clock = TEN + 3.5 * 3_600_000;                       // 13:30 -- at least 2% from BTC at 85,000: 83,200 is 2.12% away
  await r.onSignal(signal());
  assert.match((await last()).detail, /would sell PE 83200 x1 @ 4 \(2\.12% from BTC, rule 2\.00%\) · perp SL 84600 · TGT 85500 · block 2, from 1:00 PM$/);

  // A rule that finds no strike refuses the signal in its own words.
  const s = (await strategyStore().get('sig-greeks'))!;
  assert.equal((await api('POST', '/api/strategies', { id: s.id, name: s.name, config: { ...s.config, delta: { max: 0.02 }, strikeBlocks: [] } })).status, 200);
  clock = TEN + 1 * 3_600_000;
  await r.onSignal(signal());
  const refused = await last();
  assert.equal(refused.status, 'refused', refused.detail);
  assert.match(refused.detail, /PE: no strike out of the money with a delta at or under 0\.02$/);

  clock = TEN;
  await api('POST', '/api/strategies/sig-greeks/enabled', { enabled: false });
});

// ------------------------------------------------------------ the delta tag

test('[critical] the 4-hour trend guard and the wipe-out skip (12 Dec 2026, off by default): each holds back the side it names, said why; off, it sells', async () => {
  await freshDesk();
  const { TREND_GUARD_DEFAULT } = await import('../../src/strategy/trend-guard.js');
  const { WIPE_SKIP_DEFAULT } = await import('../../src/strategy/wipe-skip.js');
  const id = 'sig-twg';
  assert.equal((await api('POST', '/api/strategies', { id, name: 'Sig twg', config: { ...config, signal: { ...config.signal, maxOpen: 5 } } })).status, 200);
  await api('POST', `/api/strategies/${id}/enabled`, { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
  clock = TEN;
  // The perp 85,000 now and 82,000 four hours before (+3.66%); ATM IV 40% now and 36% half an hour before (+4 pts).
  const r = new StrategyRunner(strategyStore(), () => clock, async () => board, () => 85_000, undefined,
    async (_at: number, minutes?: number) => (minutes === 240 ? 82_000 : null), async (at: number) => (at < TEN - 20 * 60_000 ? 0.36 : 0.40));
  const short = () => signal({ dir: 'short', plan: { entryLo: 85_000, entryHi: 85_050, stop: 85_400, tp1: 84_500, tp2: 84_100, tp3: null, tpWhy: [], rr: 1.25 } });
  const last = async () => (await runsOf(id)).at(-1)!;
  try {
    // Both off (the defaults): the call sells.
    assert.deepEqual((await api('GET', '/api/desk/trend-guard')).body.setting, TREND_GUARD_DEFAULT);
    assert.deepEqual((await api('GET', '/api/desk/wipe-skip')).body.setting, WIPE_SKIP_DEFAULT);
    quoteBoard();
    await r.onSignal(short());
    assert.doesNotMatch((await last()).detail, /trend guard|wipe-out/);
    // Trend guard on: the call is held back, said why; the put (a fall would hold it) still sells.
    assert.equal((await api('POST', '/api/desk/trend-guard', { ...TREND_GUARD_DEFAULT, pct: 99 })).status, 400);
    assert.equal((await api('POST', '/api/desk/trend-guard', { ...TREND_GUARD_DEFAULT, on: true })).status, 200);
    await r.onSignal(short());
    const held = await last();
    assert.equal(held.status, 'skipped', held.detail);
    assert.match(held.detail, /the perp is up 3.66% over 4 h \(82,000 to 85,000\) -- the trend guard sells no call/);
    assert.deepEqual(signalReasons('skipped', held.detail), ['trend-guard']);
    await r.onSignal(signal());
    assert.doesNotMatch((await last()).detail, /trend guard/);
    // From 11:00 (23 Dec 2026): at 10:00 the call sells (the reading's hours are by the real clock, so only its kind is checked).
    assert.equal((await api('POST', '/api/desk/trend-guard', { ...TREND_GUARD_DEFAULT, on: true, from: '11:00' })).status, 200);
    assert.equal((await api('GET', '/api/desk/trend-guard')).body.setting.from, '11:00');
    assert.equal(typeof (await api('GET', '/api/desk/trend-guard')).body.reading.inHours, 'boolean');
    await r.onSignal(short());
    assert.doesNotMatch((await last()).detail, /trend guard/);
    assert.equal((await api('POST', '/api/desk/trend-guard', { ...TREND_GUARD_DEFAULT, on: true, from: '10:00' })).status, 200);
    await r.onSignal(short());
    assert.match((await last()).detail, /the trend guard sells no call/);
    // Trend guard off, wipe-out skip on: no puts open (0 of 19) and IV up 4 pts in 30 min -- the put is skipped.
    await api('POST', '/api/desk/trend-guard', TREND_GUARD_DEFAULT);
    assert.equal((await api('POST', '/api/desk/wipe-skip', { ...WIPE_SKIP_DEFAULT, on: true })).status, 200);
    await r.onSignal(signal());
    const wiped = await last();
    assert.equal(wiped.status, 'skipped', wiped.detail);
    assert.match(wiped.detail, /wipe-out skip: only \d+ PE open \(19 or fewer\) and ATM IV is up 4.0 pts over 30 min/);
    assert.deepEqual(signalReasons('skipped', wiped.detail), ['wipe-skip']);
    // Off again: the put sells.
    await api('POST', '/api/desk/wipe-skip', WIPE_SKIP_DEFAULT);
    await r.onSignal(signal());
    assert.doesNotMatch((await last()).detail, /wipe-out/);
  } finally {
    await api('POST', '/api/desk/trend-guard', TREND_GUARD_DEFAULT);
    await api('POST', '/api/desk/wipe-skip', WIPE_SKIP_DEFAULT);
    await api('POST', `/api/strategies/${id}/enabled`, { enabled: false });
    await query('DELETE FROM strategy_signal_runs WHERE strategy_id = $1', [id]);
  }
});
test('[critical] the afternoon flow skip (11 Dec 2026, on by default): funding over the line skips the call, the put still sells; switched off, the call sells', async () => {
  await freshDesk();
  const { flowSchema } = await import('../../src/market/flow.js');
  const { FLOW_SKIP_DEFAULT, resetFlowSkipCacheForTest } = await import('../../src/strategy/flow-skip.js');
  await flowSchema();
  const snapAt = Math.floor(TEN / 300_000) * 300_000;
  await query('INSERT INTO perp_snapshots (at, funding_rate) VALUES ($1, 0.008) ON CONFLICT (at) DO UPDATE SET funding_rate = 0.008', [snapAt]);
  const id = 'sig-fskip';
  assert.equal((await api('POST', '/api/strategies', { id, name: 'Sig fskip', config: { ...config, signal: { ...config.signal, maxOpen: 5 } } })).status, 200);
  await api('POST', `/api/strategies/${id}/enabled`, { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
  clock = TEN;
  // The test's clock is 10:00: the hours are moved to cover it; everything else is the default.
  const morning = { ...FLOW_SKIP_DEFAULT, from: '09:00' };
  try {
    resetFlowSkipCacheForTest();
    const seen = await api('GET', '/api/desk/flow-skip');
    assert.deepEqual(seen.body.setting, FLOW_SKIP_DEFAULT, 'never set: on, 13:00–17:30');
    assert.deepEqual(Object.keys(seen.body.reading).sort(), ['at', 'funding', 'inHours', 'skipCe', 'skipPe', 'volRatio']);
    const bad = await api('POST', '/api/desk/flow-skip', { ...morning, volume: { on: true, ratio: 50 } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /1.1 to 10/);
    // Default hours (13:00): at 10:00 the call sells.
    quoteBoard();
    const short = () => signal({ dir: 'short', plan: { entryLo: 85_000, entryHi: 85_050, stop: 85_400, tp1: 84_500, tp2: 84_100, tp3: null, tpWhy: [], rr: 1.25 } });
    await runner.onSignal(short());
    assert.doesNotMatch((await runsOf(id)).at(-1)!.detail, /flow skip/);
    // From 09:00: funding 0.80 -- the call is skipped and said why, under its own tab.
    assert.equal((await api('POST', '/api/desk/flow-skip', morning)).status, 200);
    resetFlowSkipCacheForTest();
    await runner.onSignal(short());
    const call = (await runsOf(id)).at(-1)!;
    assert.equal(call.status, 'skipped', call.detail);
    assert.match(call.detail, /flow skip: funding 0.80 at or over 0.6 favours a rise -- no call sold \(09:00–17:30\)/);
    assert.deepEqual(signalReasons('skipped', call.detail), ['flow-skip']);
    // A BUY sells the put: funding favours a rise, so it sells.
    await runner.onSignal(signal());
    assert.doesNotMatch((await runsOf(id)).at(-1)!.detail, /flow skip/);
    // Switched off: the call sells again.
    assert.equal((await api('POST', '/api/desk/flow-skip', { ...morning, on: false })).status, 200);
    await runner.onSignal(short());
    assert.doesNotMatch((await runsOf(id)).at(-1)!.detail, /flow skip/);
  } finally {
    await api('POST', '/api/desk/flow-skip', FLOW_SKIP_DEFAULT);
    await query('DELETE FROM perp_snapshots WHERE at = $1', [snapAt]);
    resetFlowSkipCacheForTest();
    await api('POST', `/api/strategies/${id}/enabled`, { enabled: false });
    await query('DELETE FROM strategy_signal_runs WHERE strategy_id = $1', [id]);
  }
});
test('[critical] the BTC-level delta (11 Dec 2026; by the fall from the 30-day high, 13 Dec): the account\'s table names the delta by the fall and time; no high keeps the strategy\'s own; lower only; off, the strategy\'s own', async () => {
  await freshAccount();
  const { BTC_LEVEL_DELTA_DEFAULT, resetBtcHighCacheForTest } = await import('../../src/strategy/btc-level-delta.js');
  const { flowSchema } = await import('../../src/market/flow.js');
  await flowSchema();
  for (const [strike, pid, bid] of [[83_600, 7111, 9], [83_000, 7112, 5]] as const) {
    const symbol = `P-BTC-${strike}-${EXPIRY}`;
    paper().addProduct({ symbol, productId: pid, underlying: 'BTC', optionSide: 'PE', strike, expiryTs: EXPIRY_TS, tickSize: 0.1, lotSize: 1, contractValue: 0.001, state: 'live' });
    paper().setQuote({ symbol, bid, ask: bid + 0.5, bidSize: 5_000, askSize: 5_000, mark: bid + 0.2, ts: Date.now() });
  }
  const cfg = { ...config, signal: { ...config.signal, maxOpen: 10 }, strikeRule: 'delta', delta: { max: 0.1 }, minPremiumUsd: 1 };
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig level', config: cfg })).status, 200);
  const deltas: SignalBoard = {
    ...board,
    candidates: [
      { cp: 'P', strike: PUT, sellPrice: 18, pOtm: 0.8, moneyness: 'OTM', ask: 18.5, delta: -0.2 },
      { cp: 'P', strike: 83_600, sellPrice: 9, pOtm: 0.9, moneyness: 'OTM', ask: 9.5, delta: -0.09 },
      { cp: 'P', strike: 83_000, sellPrice: 5, pOtm: 0.95, moneyness: 'OTM', ask: 5.5, delta: -0.04 },
    ],
  };
  const r = new StrategyRunner(strategyStore(), () => clock, async () => deltas);
  const last = async () => (await runsOf('sig-level')).at(-1)!;
  // BTC 85,000 at 10:00; the 30-day high 100,000 (one row a day): 15% below, the 10% row's morning cell 0.08.
  const day = 86_400_000;
  const perpWindow = [TEN - 31 * day, TEN] as const;
  const table = { on: true, lowerOnly: false, windowDays: 30, sessions: [{ from: '07:00', to: '13:00' }, { from: '13:00', to: '17:30' }], levels: [{ from: 0, deltas: [0.13, null] }, { from: 10, deltas: [0.08, 0.11] }] };
  try {
    await query('DELETE FROM perp_snapshots WHERE at > $1 AND at <= $2', perpWindow);
    resetBtcHighCacheForTest();
    await api('POST', '/api/strategies/sig-level/enabled', { enabled: true });
    await tradingService().settings.set('scheduler_enabled', '1');
    clock = TEN;
    // Off (the default): the strategy's own 0.1 sells 83,600.
    assert.deepEqual((await api('GET', '/api/desk/btc-level-delta')).body.setting, BTC_LEVEL_DELTA_DEFAULT);
    await r.onSignal(signal());
    assert.match((await last()).detail, /would sell PE 83600 /);
    // Refused in words (the morning's limits).
    const bad = await api('POST', '/api/desk/btc-level-delta', { ...table, levels: [{ from: 0, deltas: [0.05, null] }] });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /0.08 to 0.13, or blank/);
    assert.equal((await api('POST', '/api/desk/btc-level-delta', table)).status, 200);
    // On, but no perp record: the 30-day high is unavailable, the strategy's own 0.1, and the line says why.
    await r.onSignal(signal());
    assert.match((await last()).detail, /would sell PE 83600 /);
    assert.match((await last()).detail, /BTC level: 30-day high unavailable: the strategy's own/);
    // The record kept: 0.08 sells 83,000, and the line says why.
    for (let k = 0; k < 30; k++) await query('INSERT INTO perp_snapshots (at, spot) VALUES ($1, $2)', [TEN - k * day - 3_600_000, 100_000]);
    resetBtcHighCacheForTest();
    await r.onSignal(signal());
    const on = await last();
    assert.match(on.detail, /would sell PE 83000 /);
    assert.match(on.detail, /BTC level: 15% below 30-day high \(1,00,000\), row 10%, 07:00–13:00 → delta 0.08/);
    // Lower only, a cell over the strategy's own: its own 0.1 again.
    assert.equal((await api('POST', '/api/desk/btc-level-delta', { ...table, lowerOnly: true, levels: [{ from: 0, deltas: [0.13, null] }] })).status, 200);
    await r.onSignal(signal());
    assert.match((await last()).detail, /would sell PE 83600 /);
    assert.doesNotMatch((await last()).detail, /BTC level/);
  } finally {
    await query('DELETE FROM perp_snapshots WHERE at > $1 AND at <= $2', perpWindow);
    resetBtcHighCacheForTest();
    await api('POST', '/api/desk/btc-level-delta', BTC_LEVEL_DELTA_DEFAULT);
    await api('POST', '/api/strategies/sig-level/enabled', { enabled: false });
  }
});
test('[critical] the weekday lots (21 Dec 2026): each day (IST) sells its own lots at the same strike and price; a blank day, and off, the strategy\'s own', async () => {
  await freshAccount();
  const { WEEKDAY_LOTS_DEFAULT } = await import('../../src/strategy/weekday-lots.js');
  const own = config.lots;
  const cfg = { ...config, signal: { ...config.signal, maxOpen: 10 } };
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig weekday', config: cfg })).status, 200);
  const r = new StrategyRunner(strategyStore(), () => clock, async () => board);
  const sell = async (at: number) => { clock = at; await r.onSignal(signal()); return (await runsOf('sig-weekday')).at(-1)!.detail; };
  // The last Monday, Tuesday and Wednesday at 10:00 IST, whatever day the test runs on.
  const lastDay = (wd: number) => { let at = TEN; while (new Date(at + 330 * 60_000).getUTCDay() !== wd) at -= 86_400_000; return at; };
  const MON = lastDay(1), TUE = lastDay(2), WED = lastDay(3);
  const sale = (detail: string) => { const m = /would sell PE (\d+) x(\d+) @ ([\d.]+)/.exec(detail); assert.ok(m, detail); return { strike: m[1], lots: Number(m[2]), price: m[3] }; };
  try {
    await api('POST', '/api/strategies/sig-weekday/enabled', { enabled: true });
    await tradingService().settings.set('scheduler_enabled', '1');
    const get = async () => (await api('GET', '/api/desk/weekday-lots')).body;
    assert.deepEqual((await get()).setting, WEEKDAY_LOTS_DEFAULT);
    assert.deepEqual(Object.keys((await get()).reading).sort(), ['at', 'day', 'lots', 'own']);
    const off = sale(await sell(MON));
    assert.equal(off.lots, own, 'off: the strategy\'s own');
    const bad = await api('POST', '/api/desk/weekday-lots', { ...WEEKDAY_LOTS_DEFAULT, on: true, mon: 0 });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /Monday's lots are a whole number, 1 to 10/);
    const want = { ...WEEKDAY_LOTS_DEFAULT, on: true, mon: own + 1, tue: own + 2, wed: null };
    assert.equal((await api('POST', '/api/desk/weekday-lots', want)).status, 200);
    assert.deepEqual((await get()).setting, want);
    const monday = await sell(MON);
    assert.deepEqual(sale(monday), { ...off, lots: own + 1 }, 'the size alone');
    assert.match(monday, new RegExp(`Monday → ${own + 1} lots`));
    assert.equal(sale(await sell(TUE)).lots, own + 2);
    const wed = await sell(WED);
    assert.equal(sale(wed).lots, own, 'a day left blank');
    assert.doesNotMatch(wed, /Wednesday/);
  } finally {
    clock = TEN;
    await api('POST', '/api/desk/weekday-lots', WEEKDAY_LOTS_DEFAULT);
    await api('POST', '/api/strategies/sig-weekday/enabled', { enabled: false });
  }
});
test('[critical] the sell burst lots (21 Dec 2026): the count-th same-side sale in the window, before the time, sells the burst lots; before it, after the time, and off, its own', async () => {
  await freshAccount();
  const { CLUSTER_LOTS_DEFAULT } = await import('../../src/strategy/cluster-lots.js');
  const own = config.lots;
  const cfg = { ...config, signal: { ...config.signal, maxOpen: 20 } };
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig burst', config: cfg })).status, 200);
  const r = new StrategyRunner(strategyStore(), () => clock, async () => board);
  const sale = (detail: string) => { const m = /would sell PE (\d+) x(\d+) @ ([\d.]+)/.exec(detail); assert.ok(m, detail); return { strike: m[1], lots: Number(m[2]), price: m[3] }; };
  const sell = async (at: number) => { clock = at; await r.onSignal(signal()); const d = (await runsOf('sig-burst')).at(-1)!.detail; return { ...sale(d), detail: d }; };
  try {
    await api('POST', '/api/strategies/sig-burst/enabled', { enabled: true });
    await tradingService().settings.set('scheduler_enabled', '1');
    const get = async () => (await api('GET', '/api/desk/cluster-lots')).body;
    assert.deepEqual((await get()).setting, CLUSTER_LOTS_DEFAULT);
    assert.deepEqual(Object.keys((await get()).reading).sort(), ['at', 'day', 'dayOn', 'inHours']);
    const bad = await api('POST', '/api/desk/cluster-lots', { ...CLUSTER_LOTS_DEFAULT, on: true, lots: 1 });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /lots in a burst are a whole number, 2 to 10/);
    assert.equal((await api('POST', '/api/desk/cluster-lots', { ...CLUSTER_LOTS_DEFAULT, days: [] })).status, 400);
    // Off: three sales in a minute, all at the strategy's own.
    for (let i = 0; i < 3; i++) assert.equal((await sell(TEN + i * 10_000)).lots, own);
    const want = { ...CLUSTER_LOTS_DEFAULT, on: true, count: 3, minutes: 2, lots: own + 1 };
    assert.equal((await api('POST', '/api/desk/cluster-lots', want)).status, 200);
    assert.deepEqual((await get()).setting, want);
    // An hour on: nothing in the window. The 1st and 2nd at their own, the 3rd at the burst lots, the same strike and price.
    const H = TEN + 3_600_000;
    const first = await sell(H), second = await sell(H + 20_000), third = await sell(H + 40_000);
    assert.deepEqual([first.lots, second.lots], [own, own]);
    assert.deepEqual({ ...third, detail: '' }, { ...second, lots: own + 1, detail: '' }, 'the size alone');
    assert.match(third.detail, new RegExp(`sell burst: 3 sales on this side in 2 min \\(3\\+\\) → ${own + 1} lots`));
    // Not one of its days: its own, however many came before.
    const { lotDayAt } = await import('../../src/strategy/weekday-lots.js');
    const today = lotDayAt(H + 45_000);
    assert.equal((await api('POST', '/api/desk/cluster-lots', { ...want, days: want.days.filter((d) => d !== today) })).status, 200);
    assert.equal((await get()).reading.dayOn, false);
    const off = await sell(H + 45_000);
    assert.equal(off.lots, own);
    assert.doesNotMatch(off.detail, /sell burst/);
    // After the rule's time: its own, however many came before.
    assert.equal((await api('POST', '/api/desk/cluster-lots', { ...want, until: '09:00' })).status, 200);
    const late = await sell(H + 50_000);
    assert.equal(late.lots, own);
    assert.doesNotMatch(late.detail, /sell burst/);
  } finally {
    clock = TEN;
    await api('POST', '/api/desk/cluster-lots', CLUSTER_LOTS_DEFAULT);
    await api('POST', '/api/strategies/sig-burst/enabled', { enabled: false });
  }
});
test('[critical] the weekend delta (14 Dec 2026): Saturday and Sunday (IST) sell the account\'s morning and afternoon delta; a weekday, and off, the strategy\'s own; the distance rule still wins', async () => {
  await freshAccount();
  const { optionSnapshotsSchema } = await import('../../src/market/option-snapshots.js');
  const { DISTANCE_DELTA_DEFAULT, resetDistanceCacheForTest } = await import('../../src/strategy/distance-delta.js');
  const { WEEKEND_DELTA_DEFAULT } = await import('../../src/strategy/weekend-delta.js');
  await optionSnapshotsSchema();
  for (const [strike, pid, bid] of [[83_600, 7111, 9], [83_000, 7112, 5]] as const) {
    const symbol = `P-BTC-${strike}-${EXPIRY}`;
    paper().addProduct({ symbol, productId: pid, underlying: 'BTC', optionSide: 'PE', strike, expiryTs: EXPIRY_TS, tickSize: 0.1, lotSize: 1, contractValue: 0.001, state: 'live' });
    paper().setQuote({ symbol, bid, ask: bid + 0.5, bidSize: 5_000, askSize: 5_000, mark: bid + 0.2, ts: Date.now() });
  }
  const cfg = { ...config, signal: { ...config.signal, maxOpen: 10 }, strikeRule: 'delta', delta: { max: 0.1 }, minPremiumUsd: 1 };
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig weekend', config: cfg })).status, 200);
  const deltas: SignalBoard = {
    ...board,
    candidates: [
      { cp: 'P', strike: PUT, sellPrice: 18, pOtm: 0.8, moneyness: 'OTM', ask: 18.5, delta: -0.12 },
      { cp: 'P', strike: 83_600, sellPrice: 9, pOtm: 0.9, moneyness: 'OTM', ask: 9.5, delta: -0.09 },
      { cp: 'P', strike: 83_000, sellPrice: 5, pOtm: 0.95, moneyness: 'OTM', ask: 5.5, delta: -0.04 },
    ],
  };
  const r = new StrategyRunner(strategyStore(), () => clock, async () => deltas);
  const sell = async (at: number) => { clock = at; await r.onSignal(signal()); return (await runsOf('sig-weekend')).at(-1)!.detail; };
  // The last Saturday, Sunday and Friday at 10:00 IST, whatever day the test runs on.
  const day = 86_400_000;
  const lastDay = (wd: number) => { let at = TEN; while (new Date(at + 330 * 60_000).getUTCDay() !== wd) at -= day; return at; };
  const SAT = lastDay(6), SUN = lastDay(0), FRI = lastDay(5);
  const minute = Math.floor(SAT / 60_000) * 60_000;
  try {
    await api('POST', '/api/strategies/sig-weekend/enabled', { enabled: true });
    await tradingService().settings.set('scheduler_enabled', '1');
    // Off (the default): the strategy's own 0.1 sells 83,600 on a Saturday too.
    assert.deepEqual((await api('GET', '/api/desk/weekend-delta')).body.setting, WEEKEND_DELTA_DEFAULT);
    assert.deepEqual(Object.keys((await api('GET', '/api/desk/weekend-delta')).body.reading).sort(), ['at', 'delta', 'part', 'weekend']);
    const off = await sell(SAT);
    assert.match(off, /would sell PE 83600 /);
    assert.doesNotMatch(off, /weekend/);
    const bad = await api('POST', '/api/desk/weekend-delta', { on: true, am: 0.5, pm: 0.09 });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /morning delta is 0.03 to 0.15/);
    assert.equal((await api('POST', '/api/desk/weekend-delta', { on: true, am: 0.06, pm: 0.13 })).status, 200);
    assert.deepEqual((await api('GET', '/api/desk/weekend-delta')).body.setting, { on: true, am: 0.06, pm: 0.13 });
    // The morning's 0.06 sells 83,000; the afternoon's 0.13 sells 84,000; Friday keeps the strategy's own.
    const am = await sell(SAT);
    assert.match(am, /would sell PE 83000 /);
    assert.match(am, /weekend morning → delta 0.06/);
    const pm = await sell(SUN + 3.5 * 3_600_000);
    assert.match(pm, /would sell PE 84000 /);
    assert.match(pm, /weekend afternoon → delta 0.13/);
    const fri = await sell(FRI);
    assert.match(fri, /would sell PE 83600 /);
    assert.doesNotMatch(fri, /weekend/);
    // The distance rule in its zone (the 0.14 strike 0.65% out) still wins: its 0.1 sells 83,600.
    const e = new Date(SAT + day + 330 * 60_000);
    const exp = `${String(e.getUTCDate()).padStart(2, '0')}${String(e.getUTCMonth() + 1).padStart(2, '0')}${String(e.getUTCFullYear()).slice(2)}`;
    for (const [cp, strike, delta] of [['P', 84_500, -0.16], ['P', 84_400, -0.12], ['C', 85_500, 0.16], ['C', 85_600, 0.12]] as const) {
      await query(`INSERT INTO option_snapshots_1m (at, symbol, expiry, cp, strike, spot, mark, bid, ask, delta) VALUES ($1, $2, $3, $4, $5, 85000, 10, 9, 11, $6)`,
        [minute, `${cp}-BTC-${strike}-${exp}`, exp, cp, strike, delta]);
    }
    resetDistanceCacheForTest();
    assert.equal((await api('POST', '/api/desk/distance-delta', { ...DISTANCE_DELTA_DEFAULT, on: true, zoneDelta: 0.1 })).status, 200);
    const zone = await sell(SAT);
    assert.match(zone, /would sell PE 83600 /);
    assert.match(zone, /weekend morning → delta 0.06 · distance rule \(zone\)/);
  } finally {
    clock = TEN;
    await api('POST', '/api/desk/distance-delta', DISTANCE_DELTA_DEFAULT);
    await api('POST', '/api/desk/weekend-delta', WEEKEND_DELTA_DEFAULT);
    await query('DELETE FROM option_snapshots_1m WHERE at = $1', [minute]);
    resetDistanceCacheForTest();
    await api('POST', '/api/strategies/sig-weekend/enabled', { enabled: false });
  }
});
test('[critical] a real sale keeps the delta its strike was picked at, and the screens read it (30 Nov 2026, the delta tag)', async () => {
  await freshAccount();
  const FAR = 83_600;
  for (const [strike, pid, bid] of [[PUT, 7101, 18], [FAR, 7103, 9]] as const) {
    const symbol = `P-BTC-${strike}-${EXPIRY}`;
    paper().addProduct({ symbol, productId: pid, underlying: 'BTC', optionSide: 'PE', strike, expiryTs: EXPIRY_TS, tickSize: 0.1, lotSize: 1, contractValue: 0.001, state: 'live' });
    paper().setQuote({ symbol, bid, ask: bid + 0.5, bidSize: 5_000, askSize: 5_000, mark: bid + 0.2, ts: Date.now() });
  }
  const tagged = { ...config, signal: { ...config.signal, maxOpen: 10 }, strikeRule: 'delta', delta: { max: 0.1 }, liveOrders: true };
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig tag', config: tagged })).status, 200);
  const withDeltas: SignalBoard = {
    ...board,
    candidates: [
      { cp: 'P', strike: PUT, sellPrice: 18, pOtm: 0.8, moneyness: 'OTM', ask: 18.5, delta: -0.2 },
      { cp: 'P', strike: FAR, sellPrice: 9, pOtm: 0.9, moneyness: 'OTM', ask: 9.5, delta: -0.0912 },
    ],
  };
  const r = new StrategyRunner(strategyStore(), () => clock, async () => withDeltas);
  try {
    await api('POST', '/api/strategies/sig-tag/enabled', { enabled: true });
    await tradingService().settings.set('scheduler_enabled', '1');
    clock = TEN;
    await r.onSignal(signal());
    const run = (await runsOf('sig-tag')).at(-1)!;
    assert.equal(run.status, 'placed', run.detail);
    const kept = await one<{ delta: string | null }>("SELECT plan->'signal'->>'delta' AS delta FROM trades WHERE trade_id = $1", [run.trade_id]);
    assert.equal(Number(kept!.delta), 0.091, 'the picked strike\'s delta, as a size, three places');
    const shown = (await api('GET', `/api/trade/${run.trade_id}`)).body.trade;
    assert.equal(shown.plan.signal.delta, 0.091);
    assert.equal(shown.plan.signal.deltaApprox, undefined, 'kept, not read off the record');
  } finally {
    await api('POST', '/api/strategies/sig-tag/enabled', { enabled: false });
  }
});

// ------------------------------------------------------------ a stop held inside the close-out

test('[critical] a 300% stop on a rich strike is held inside the close-out instead of refusing the signal, and its line says so', async () => {
  await freshAccount();
  // 8 Oct 2026, live: "sell CE 83200 x5 @ 70 (delta 0.10) -- refused: Stop at 304.00 is past the 278.53 close-out
  // at 200x". Here BTC is 85,000: the close-out is 212.5 over the entry, the hold 191.2.
  const RICH = 83_800;
  const symbol = `P-BTC-${RICH}-${EXPIRY}`;
  paper().addProduct({ symbol, productId: 7020, underlying: 'BTC', optionSide: 'PE', strike: RICH, expiryTs: EXPIRY_TS, tickSize: 0.1, lotSize: 1, contractValue: 0.001, state: 'live' });
  paper().setQuote({ symbol, bid: 70, ask: 76, bidSize: 5_000, askSize: 5_000, mark: 73, ts: Date.now() });
  const rich: SignalBoard = { ...board, candidates: [{ cp: 'P', strike: RICH, sellPrice: 70, pOtm: 0.9, moneyness: 'OTM', ask: 76, delta: -0.1 }] };
  const cfg = {
    ...config, signal: { ...config.signal, maxOpen: 10 }, strikeRule: 'delta', delta: { max: 0.1 },
    stopMode: 'pct', stopLossPct: 3, takeProfitPct: 0.9, minPremiumUsd: 10, maxCrossSpreadPct: 0.3,
  };
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig held', config: cfg })).status, 200);
  const r = new StrategyRunner(strategyStore(), () => clock, async () => rich);
  await api('POST', '/api/strategies/sig-held/enabled', { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
  const last = async () => (await runsOf('sig-held')).at(-1)!;

  clock = TEN;
  await r.onSignal(signal());
  const dry = await last();
  assert.equal(dry.status, 'would-place', dry.detail);
  assert.match(dry.detail, /would sell PE 83800 x1 @ 70 \(delta 0\.10\) · option SL 267\.2 \(asked 304, held inside the close-out\) · perp SL 84600 · TGT 85500$/);

  // The same order with live orders on, its plan and its stop after the fill, is pinned on the engine itself
  // (test/trading/exits-follow-fill.test.ts): placing one here would take a place the tests below count.
  const s = (await strategyStore().get('sig-held'))!;
  // A cheap strike's 300% fits under the close-out, and is left exactly as asked: nothing is said, nothing moved.
  const cheap: SignalBoard = { ...board, candidates: [{ cp: 'P', strike: PUT, sellPrice: 18, pOtm: 0.8, moneyness: 'OTM', ask: 18.5, delta: -0.05 }] };
  const r2 = new StrategyRunner(strategyStore(), () => clock, async () => cheap);
  assert.equal(s.config.liveOrders, false);
  await r2.onSignal(signal());
  assert.match((await last()).detail, /would sell PE 84000 x1 @ 18 \(delta 0\.05\) · perp SL 84600 · TGT 85500$/);

  await api('POST', '/api/strategies/sig-held/enabled', { enabled: false });
});

test('[critical] the order is checked against the strategy\'s own Max spread, not the desk\'s 15% (3 Nov 2026)', async () => {
  await freshAccount();
  const WIDE = 83_400;
  const symbol = `P-BTC-${WIDE}-${EXPIRY}`;
  paper().addProduct({ symbol, productId: 7030, underlying: 'BTC', optionSide: 'PE', strike: WIDE, expiryTs: EXPIRY_TS, tickSize: 0.1, lotSize: 1, contractValue: 0.001, state: 'live' });
  // 18.2% wide: over the desk's 15%, under the strategy's 30%.
  paper().setQuote({ symbol, bid: 10, ask: 12, bidSize: 5_000, askSize: 5_000, mark: 11, ts: Date.now() });
  const wide: SignalBoard = { ...board, candidates: [{ cp: 'P', strike: WIDE, sellPrice: 10, pOtm: 0.9, moneyness: 'OTM', ask: 12, delta: -0.05 }] };
  // Sold now, at the bid: an order that crosses the spread, so its spread is checked.
  const cfg = { ...config, signal: { ...config.signal, maxOpen: 10 }, entryPrice: 'now', maxCrossSpreadPct: 0.3 };
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig spread', config: cfg })).status, 200);
  await api('POST', '/api/strategies/sig-spread/enabled', { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
  const r = new StrategyRunner(strategyStore(), () => clock, async () => wide);
  const last = async () => (await runsOf('sig-spread')).at(-1)!;
  clock = TEN;
  await r.onSignal(signal());
  assert.equal((await last()).status, 'would-place', (await last()).detail);

  const s = (await strategyStore().get('sig-spread'))!;
  assert.equal((await api('POST', '/api/strategies', { id: s.id, name: s.name, config: { ...s.config, maxCrossSpreadPct: 0.1 } })).status, 200);
  await r.onSignal(signal());
  assert.equal((await last()).status, 'refused');
  assert.match((await last()).detail, /Spread is 18\.2%, limit is 10% for an order that crosses it\./);
  await api('POST', '/api/strategies/sig-spread/enabled', { enabled: false });
});

// ------------------------------------------------------------ the SL-distance filter

test('[critical] SL distance per timeframe: a signal whose SL is nearer than its timeframe\'s points is skipped, and the history says why', async () => {
  await freshAccount();
  // The signal: entry zone 84,950-85,000 (its middle 84,975 is the entry when the perp has no fresh print), SL 84,600 -- 375 pts.
  const filtered = {
    ...config, signal: { ...config.signal, tfs: ['5m', '15m'], maxOpen: 10, minSlPts: { '5m': 500, '15m': 375, '1h': 0, '4h': '' } },
  };
  const bad = await api('POST', '/api/strategies', { name: 'Sig sl', config: { ...filtered, signal: { ...filtered.signal, minSlPts: { '5m': -5 } } } });
  assert.equal(bad.status, 422);
  assert.ok(bad.body.problems.includes('The SL distance for 5m must be from 0 to 100,000 points.'), bad.body.problems.join(' '));

  assert.equal((await api('POST', '/api/strategies', { name: 'Sig sl', config: filtered })).status, 200);
  const row = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-sl'");
  assert.deepEqual(row!.config.signal.minSlPts, { '5m': 500, '15m': 375 }, 'each timeframe\'s number kept; a blank or zero is no entry');
  const plain = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-blocks'");
  assert.equal('minSlPts' in plain!.config.signal, false, 'a strategy that never used it is stored as before');

  for (const sym of [`P-BTC-${PUT}-${EXPIRY}`, `C-BTC-${CALL}-${EXPIRY}`]) {
    paper().setQuote({ symbol: sym, bid: 18, ask: 18.5, bidSize: 5_000, askSize: 5_000, mark: 18.2, ts: Date.now() });
  }
  await api('POST', '/api/strategies/sig-sl/enabled', { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
  clock = TEN;
  const last = async () => (await runsOf('sig-sl')).at(-1)!;

  await runner.onSignal(signal());                       // 5m: 375 pts against 500 -- not taken
  const skipped = await last();
  assert.equal(skipped.status, 'skipped', skipped.detail);
  assert.equal(skipped.detail, '#1 Breakout BUY | SL too near: the perp entry 84975 to the SL 84600 is 375 pts — this strategy takes 5m signals only at 500 pts or more');
  assert.equal(skipped.trade_id, null);

  await runner.onSignal(signal({ tf: '15m' }));          // 15m: 375 against 375 -- equal is enough
  assert.equal((await last()).status, 'would-place', (await last()).detail);

  // a wider stop on 5m passes its 500
  await runner.onSignal(signal({ plan: { entryLo: 84_950, entryHi: 85_000, stop: 84_400, tp1: 85_500, tp2: null, tp3: null, tpWhy: [], rr: 1 } }));
  assert.match((await last()).detail, /would sell PE 84000 x1 @ 18 · perp SL 84400/);

  // a SELL is measured the same way: the stop above the entry
  await runner.onSignal(signal({ dir: 'short', plan: { entryLo: 85_000, entryHi: 85_050, stop: 85_200, tp1: 84_500, tp2: null, tp3: null, tpWhy: [], rr: 1 } }));
  assert.match((await last()).detail, /SELL \| SL too near: the perp entry 85025 to the SL 85200 is 175 pts — this strategy takes 5m signals only at 500 pts or more$/);

  // the trade history's Skipped tab gets the row, reason and all
  const listed = (await api('GET', '/api/strategies?journal=1')).body.signalTrades.filter((t: any) => t.strategyId === 'sig-sl' && t.status === 'skipped');
  assert.equal(listed.length, 2);
  assert.match(listed[0].detail, /SL too near: .* is 175 pts/);
  await api('POST', '/api/strategies/sig-sl/enabled', { enabled: false });
});

test('[critical] a maximum too: a signal whose SL or TGT is further than its timeframe\'s most is skipped, 0 is off, and a most under its least is refused', async () => {
  await freshAccount();
  // The signal: entry 84,975, SL 84,600 -- 375 pts; TGT1 85,500 -- 525 pts.
  const ranged = { ...config, signal: { ...config.signal, tfs: ['5m', '15m'], maxOpen: 10, maxSlPts: { '5m': 300, '15m': 0 }, maxTgtPts: { '5m': 400, '1h': '' } } };
  const crossed = await api('POST', '/api/strategies', { name: 'Sig max', config: { ...ranged, signal: { ...ranged.signal, minSlPts: { '5m': 500 } } } });
  assert.equal(crossed.status, 422);
  assert.ok(crossed.body.problems.includes('The SL maximum for 5m (300) is under its minimum (500): no signal could pass both.'), crossed.body.problems.join(' '));
  const over = await api('POST', '/api/strategies', { name: 'Sig max', config: { ...ranged, signal: { ...ranged.signal, maxTgtPts: { '5m': 100_001 } } } });
  assert.ok(over.body.problems.includes('The TGT maximum distance for 5m must be from 0 to 100,000 points.'), over.body.problems.join(' '));

  assert.equal((await api('POST', '/api/strategies', { name: 'Sig max', config: ranged })).status, 200);
  const row = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-max'");
  assert.deepEqual([row!.config.signal.maxSlPts, row!.config.signal.maxTgtPts], [{ '5m': 300 }, { '5m': 400 }], 'a blank or zero is no entry: off');
  const plain = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-sl'");
  assert.equal('maxSlPts' in plain!.config.signal || 'maxTgtPts' in plain!.config.signal, false, 'a strategy that never used it is stored as before');

  for (const sym of [`P-BTC-${PUT}-${EXPIRY}`, `C-BTC-${CALL}-${EXPIRY}`]) {
    paper().setQuote({ symbol: sym, bid: 18, ask: 18.5, bidSize: 5_000, askSize: 5_000, mark: 18.2, ts: Date.now() });
  }
  await api('POST', '/api/strategies/sig-max/enabled', { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
  clock = TEN;
  const last = async () => (await runsOf('sig-max')).at(-1)!;

  await runner.onSignal(signal());                       // 5m: SL 375 against at most 300, TGT 525 against at most 400 -- both said
  const skipped = await last();
  assert.equal(skipped.status, 'skipped', skipped.detail);
  assert.equal(skipped.detail, '#1 Breakout BUY | SL too far: the perp entry 84975 to the SL 84600 is 375 pts — this strategy takes 5m signals only at 300 pts or less; '
    + 'TGT too far: the perp entry 84975 to the TGT 85500 is 525 pts — this strategy takes 5m signals only at 400 pts or less');
  assert.equal(skipped.trade_id, null);

  await runner.onSignal(signal({ tf: '15m' }));          // 15m: no maximum set -- taken as before
  assert.equal((await last()).status, 'would-place', (await last()).detail);

  // exactly at the maximum is inside it: SL 300 pts, TGT 400 pts
  await runner.onSignal(signal({ plan: { entryLo: 84_950, entryHi: 85_000, stop: 84_675, tp1: 85_375, tp2: null, tp3: null, tpWhy: [], rr: 1 } }));
  assert.equal((await last()).status, 'would-place', (await last()).detail);

  // a SELL is measured the same way: the stop above the entry, 475 pts against at most 300
  await runner.onSignal(signal({ dir: 'short', plan: { entryLo: 85_000, entryHi: 85_050, stop: 85_500, tp1: 84_700, tp2: null, tp3: null, tpWhy: [], rr: 1 } }));
  assert.match((await last()).detail, /SELL \| SL too far: the perp entry 85025 to the SL 85500 is 475 pts — this strategy takes 5m signals only at 300 pts or less$/);
  await api('POST', '/api/strategies/sig-max/enabled', { enabled: false });
});

// ------------------------------------------------------------ sold only

test('[critical] selling only (21 Oct 2026: "SELL choice only, no BUY"): a strategy that buys, or names anything but sell, is refused on save, and nothing is written', async () => {
  const before = (await rows('SELECT id FROM strategies')).length;
  for (const action of ['buy', 'hold']) {
    const r = await api('POST', '/api/strategies', { name: 'Sig buy', config: { ...config, takeProfitPct: 0, stopLossPct: 0, signal: { ...config.signal, tfs: ['5m'], action } } });
    assert.equal(r.status, 422, JSON.stringify(r.body));
    assert.ok(r.body.problems.includes(SELL_ONLY_RULE), r.body.problems.join(' | '));
  }
  assert.equal((await rows('SELECT id FROM strategies')).length, before, 'no row saved');
  // A seller saves as before.
  const sold = await api('POST', '/api/strategies', { name: 'Sig sold', config: { ...config, signal: { ...config.signal, tfs: ['5m'], action: 'sell' } } });
  assert.equal(sold.status, 200, JSON.stringify(sold.body));
});

test('[critical] at the zone, the distance is measured from the fill -- and with the chain a timeframe\'s number is not read, the chain\'s own is', async () => {
  await freshAccount();
  const zone = { ...config, signal: { mode: 'single', tf: '15m', tfs: ['15m'], methods: ['breakout'], target: 'tp1', maxOpen: 10, enterOn: 'zone', minSlPts: { '15m': 400 } } };
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig sl zone', config: zone })).status, 200);
  const chain = { ...config, signal: { mode: 'mtf', tf: '5m', methods: ['breakout'], target: 'tp1', maxOpen: 10, enterOn: 'signal', minSlPts: { '5m': 5_000 } } };
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig sl chain', config: chain })).status, 200);
  for (const id of ['sig-sl-zone', 'sig-sl-chain']) await api('POST', `/api/strategies/${id}/enabled`, { enabled: true });
  for (const sym of [`P-BTC-${PUT}-${EXPIRY}`, `C-BTC-${CALL}-${EXPIRY}`]) {
    paper().setQuote({ symbol: sym, bid: 18, ask: 18.5, bidSize: 5_000, askSize: 5_000, mark: 18.2, ts: Date.now() });
  }
  clock = TEN;
  const fill = (fillPrice: number, triggerAt: number) => ({
    method: 'breakout', mode: 'single' as const, tf: '15m' as const, dir: 1 as const, triggerAt,
    entryLo: 84_950, entryHi: 85_000, stop: 84_600, tp1: 85_500, tp2: null, tp3: null,
    status: 'filled' as const, filledAt: Math.floor(clock / 1000), fillPrice,
  });
  await runner.onSetupFilled(fill(84_990, 1_790_900_000));     // 390 pts from the fill: under 400
  const near = (await runsOf('sig-sl-zone')).at(-1)!;
  assert.equal(near.status, 'skipped', near.detail);
  assert.match(near.detail, /SL too near: the perp entry 84990 to the SL 84600 is 390 pts — this strategy takes 15m signals only at 400 pts or more$/);
  await runner.onSetupFilled(fill(85_000, 1_790_900_900));     // 400 pts: taken
  assert.equal((await runsOf('sig-sl-zone')).at(-1)!.status, 'would-place');

  /*
   * With the chain the filter is the chain's own (6 Oct 2026). The signal: entry 84,975, SL 84,600 (375 pts),
   * TGT1 85,500 (525 pts). Three strategies with the chain: one asks an SL of 400 or more, one a TGT of 500 or
   * less, one a range the signal is inside -- beside the one above, whose 5,000 is a timeframe's number.
   */
  const withChain = (over: object) => ({ ...config, signal: { mode: 'mtf', tf: '5m', methods: ['breakout'], target: 'tp1', maxOpen: 10, enterOn: 'signal', ...over } });
  const made = await api('POST', '/api/strategies', { name: 'Chain sl near', config: withChain({ minSlPts: { '5m': 0, chain: 400 } }) });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.deepEqual((await strategyStore().get('chain-sl-near'))!.config.signal!.minSlPts, { chain: 400 }, 'kept as the chain\'s own; a zero is no entry');
  assert.equal((await api('POST', '/api/strategies', { name: 'Chain tgt far', config: withChain({ maxTgtPts: { chain: 500 } }) })).status, 200);
  assert.equal((await api('POST', '/api/strategies', { name: 'Chain in range', config: withChain({ minSlPts: { chain: 300 }, maxSlPts: { chain: 400 }, minTgtPts: { chain: 500 }, maxTgtPts: { chain: 600 } }) })).status, 200);
  const crossed = await api('POST', '/api/strategies', { name: 'Chain crossed', config: withChain({ minSlPts: { chain: 500 }, maxSlPts: { chain: 300 } }) });
  assert.ok(crossed.body.problems.includes('The SL maximum with the chain (300) is under its minimum (500): no signal could pass both.'), JSON.stringify(crossed.body));
  for (const id of ['chain-sl-near', 'chain-tgt-far', 'chain-in-range']) await api('POST', `/api/strategies/${id}/enabled`, { enabled: true });

  await runner.onSignal(signal({ mode: 'mtf', tf: '5m' }));    // with the chain: 375 pts against a 5,000 it does not read
  const taken = (await runsOf('sig-sl-chain')).at(-1)!;
  assert.equal(taken.status, 'would-place', taken.detail);
  const nearChain = (await runsOf('chain-sl-near')).at(-1)!;
  assert.equal(nearChain.status, 'skipped', nearChain.detail);
  assert.match(nearChain.detail, /SL too near: the perp entry 84975 to the SL 84600 is 375 pts — this strategy takes timeframe-chain signals only at 400 pts or more$/);
  const farChain = (await runsOf('chain-tgt-far')).at(-1)!;
  assert.equal(farChain.status, 'skipped', farChain.detail);
  assert.match(farChain.detail, /TGT too far: the perp entry 84975 to the TGT 85500 is 525 pts — this strategy takes timeframe-chain signals only at 500 pts or less$/);
  assert.equal((await runsOf('chain-in-range')).at(-1)!.status, 'would-place', 'inside every one of its four numbers: taken');
  for (const id of ['sig-sl-zone', 'sig-sl-chain', 'chain-sl-near', 'chain-tgt-far', 'chain-in-range']) await api('POST', `/api/strategies/${id}/enabled`, { enabled: false });
});

// ------------------------------------------------------------ the minimum score

test('[critical] minimum score per timeframe (10 Nov 2026): off at 0 and for every strategy saved before it; a signal scoring under its timeframe\'s number is skipped and said; the zone fill and the chain read it too', async () => {
  await freshAccount();
  const scored = { ...config, signal: { ...config.signal, tfs: ['5m', '15m'], maxOpen: 10, minScore: { '5m': 50, '15m': 0, '1h': '' } } };
  // Not a whole number from 0 to 100: refused, in the form's words.
  for (const [v, words] of [[101, 'The minimum score for 5m must be a whole number from 0 to 100.'], [-1, 'The minimum score for 5m must be a whole number from 0 to 100.'], [42.5, 'The minimum score for 5m must be a whole number from 0 to 100.']] as const) {
    const bad = await api('POST', '/api/strategies', { name: 'Sig score', config: { ...scored, signal: { ...scored.signal, minScore: { '5m': v } } } });
    assert.equal(bad.status, 422, JSON.stringify(bad.body));
    assert.ok(bad.body.problems.includes(words), bad.body.problems.join(' '));
  }
  const noTf = await api('POST', '/api/strategies', { name: 'Sig score', config: { ...scored, signal: { ...scored.signal, minScore: { '7m': 40 } } } });
  assert.ok(noTf.body.problems.includes('No such timeframe for a minimum score: 7m.'), JSON.stringify(noTf.body));

  assert.equal((await api('POST', '/api/strategies', { name: 'Sig score', config: scored })).status, 200);
  const row = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-score'");
  assert.deepEqual(row!.config.signal.minScore, { '5m': 50 }, 'each timeframe\'s number kept; a blank or zero is no entry: off');
  const plain = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-blocks'");
  assert.equal('minScore' in plain!.config.signal, false, 'a strategy that never used it is stored as before');

  for (const sym of [`P-BTC-${PUT}-${EXPIRY}`, `C-BTC-${CALL}-${EXPIRY}`]) {
    paper().setQuote({ symbol: sym, bid: 18, ask: 18.5, bidSize: 5_000, askSize: 5_000, mark: 18.2, ts: Date.now() });
  }
  await api('POST', '/api/strategies/sig-score/enabled', { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
  clock = TEN;
  const last = async () => (await runsOf('sig-score')).at(-1)!;

  await runner.onSignal(signal({ score: 49 }));                 // 5m: 49 against 50 -- not taken
  const skipped = await last();
  assert.equal(skipped.status, 'skipped', skipped.detail);
  assert.equal(skipped.detail, '#1 Breakout BUY | score too low: this signal scores 49 — this strategy takes 5m signals only at a score of 50 or more');
  assert.equal(skipped.trade_id, null);
  assert.deepEqual(signalReasons(skipped.status, skipped.detail), ['score-min'], 'counted under its own kind on the Not taken tab');

  await runner.onSignal(signal({ score: 50 }));                 // equal is enough
  assert.equal((await last()).status, 'would-place', (await last()).detail);
  await runner.onSignal(signal({ tf: '15m', score: 5 }));       // 15m at 0: off, whatever the score
  assert.equal((await last()).status, 'would-place', (await last()).detail);
  await runner.onSignal(signal({ score: null }));               // the filter on and no score to read: not taken
  assert.match((await last()).detail, /score too low: this signal has no score — this strategy takes 5m signals only at a score of 50 or more$/);

  // At the zone the fill brings the score it was written with; one without (a grader from before) is not taken while the filter is on.
  const zone = { ...config, signal: { mode: 'single', tf: '15m', tfs: ['15m'], methods: ['breakout'], target: 'tp1', maxOpen: 10, enterOn: 'zone', minScore: { '15m': 60 } } };
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig score zone', config: zone })).status, 200);
  await api('POST', '/api/strategies/sig-score-zone/enabled', { enabled: true });
  const fill = (score: number | undefined, triggerAt: number) => ({
    method: 'breakout', mode: 'single' as const, tf: '15m' as const, dir: 1 as const, triggerAt,
    entryLo: 84_950, entryHi: 85_000, stop: 84_600, tp1: 85_500, tp2: null, tp3: null,
    status: 'filled' as const, filledAt: Math.floor(clock / 1000), fillPrice: 84_990, ...(score === undefined ? {} : { score }),
  });
  const zoneLast = async () => (await runsOf('sig-score-zone')).at(-1)!;
  await runner.onSetupFilled(fill(59, 1_790_901_000));
  assert.match((await zoneLast()).detail, /score too low: this signal scores 59 — this strategy takes 15m signals only at a score of 60 or more$/);
  await runner.onSetupFilled(fill(60, 1_790_901_900));
  assert.equal((await zoneLast()).status, 'would-place', (await zoneLast()).detail);
  await runner.onSetupFilled(fill(undefined, 1_790_902_800));
  assert.match((await zoneLast()).detail, /this signal has no score/);

  // With the chain the number is the chain's own; a timeframe's is not read.
  const withChain = (over: object) => ({ ...config, signal: { mode: 'mtf', tf: '5m', methods: ['breakout'], target: 'tp1', maxOpen: 10, enterOn: 'signal', ...over } });
  assert.equal((await api('POST', '/api/strategies', { name: 'Chain score', config: withChain({ minScore: { '5m': 99, chain: 80 } }) })).status, 200);
  assert.deepEqual((await strategyStore().get('chain-score'))!.config.signal!.minScore, { '5m': 99, chain: 80 });
  await api('POST', '/api/strategies/chain-score/enabled', { enabled: true });
  await runner.onSignal(signal({ mode: 'mtf', tf: '5m', score: 79 }));
  assert.match((await runsOf('chain-score')).at(-1)!.detail, /score too low: this signal scores 79 — this strategy takes timeframe-chain signals only at a score of 80 or more$/);
  await runner.onSignal(signal({ mode: 'mtf', tf: '5m', score: 85 }));
  assert.equal((await runsOf('chain-score')).at(-1)!.status, 'would-place', 'the chain\'s 80 read, not the 5m\'s 99');

  for (const id of ['sig-score', 'sig-score-zone', 'chain-score']) await api('POST', `/api/strategies/${id}/enabled`, { enabled: false });
});

test('[critical] TGT distance per timeframe: a signal whose target is nearer than its points is skipped, said in the history -- measured to the target the trade exits at', async () => {
  await freshAccount();
  // The signal: entry 84,975 (the middle of its zone), SL 84,600 (375 pts), TGT1 85,500 (525 pts), TGT2 85,900 (925 pts).
  const withTgt = (over: Record<string, unknown>) => ({ ...config, signal: { ...config.signal, maxOpen: 10, ...over } });
  const bad = await api('POST', '/api/strategies', { name: 'Sig tgt', config: withTgt({ minTgtPts: { '5m': -5 } }) });
  assert.equal(bad.status, 422);
  assert.ok(bad.body.problems.includes('The TGT distance for 5m must be from 0 to 100,000 points.'), bad.body.problems.join(' '));

  assert.equal((await api('POST', '/api/strategies', { name: 'Sig tgt', config: withTgt({ minTgtPts: { '5m': 600, '15m': 0, '1h': '' } }) })).status, 200);
  const row = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-tgt'");
  assert.deepEqual(row!.config.signal.minTgtPts, { '5m': 600 }, 'kept; a blank or zero is no entry');
  assert.equal('minSlPts' in row!.config.signal, false, 'the SL filter is its own key, absent when unused');
  const plain = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-blocks'");
  assert.equal('minTgtPts' in plain!.config.signal, false, 'a strategy that never used it is stored as before');

  for (const sym of [`P-BTC-${PUT}-${EXPIRY}`, `C-BTC-${CALL}-${EXPIRY}`]) {
    paper().setQuote({ symbol: sym, bid: 18, ask: 18.5, bidSize: 5_000, askSize: 5_000, mark: 18.2, ts: Date.now() });
  }
  await api('POST', '/api/strategies/sig-tgt/enabled', { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
  clock = TEN;
  const last = async () => (await runsOf('sig-tgt')).at(-1)!;
  const save = async (over: Record<string, unknown>) => {
    const s = (await strategyStore().get('sig-tgt'))!;
    assert.equal((await api('POST', '/api/strategies', { id: s.id, name: s.name, config: withTgt(over) })).status, 200);
  };

  await runner.onSignal(signal());                       // TGT1 525 pts against 600: not taken
  const skipped = await last();
  assert.equal(skipped.status, 'skipped', skipped.detail);
  assert.equal(skipped.detail, '#1 Breakout BUY | TGT too near: the perp entry 84975 to the TGT 85500 is 525 pts — this strategy takes 5m signals only at 600 pts or more');

  await save({ minTgtPts: { '5m': 525 } });              // equal is enough
  await runner.onSignal(signal());
  assert.equal((await last()).status, 'would-place', (await last()).detail);

  await save({ minTgtPts: { '5m': 600 }, target: 'tp2' });   // exits at TGT2: 925 pts, measured to that one
  await runner.onSignal(signal());
  assert.match((await last()).detail, /would sell PE 84000 x1 @ 18 · perp SL 84600 · TGT 85900$/);

  // TGT2 asked for and the signal has none: TGT1 is the exit, and the distance is to TGT1
  await runner.onSignal(signal({ plan: { entryLo: 84_950, entryHi: 85_000, stop: 84_600, tp1: 85_500, tp2: null, tp3: null, tpWhy: [], rr: 1.25 } }));
  assert.match((await last()).detail, /TGT too near: the perp entry 84975 to the TGT 85500 is 525 pts/);

  // both filters on, both failing: both said in the one row
  await save({ minSlPts: { '5m': 500 }, minTgtPts: { '5m': 600 }, target: 'tp1' });
  await runner.onSignal(signal());
  assert.equal((await last()).detail,
    '#1 Breakout BUY | SL too near: the perp entry 84975 to the SL 84600 is 375 pts — this strategy takes 5m signals only at 500 pts or more; '
    + 'TGT too near: the perp entry 84975 to the TGT 85500 is 525 pts — this strategy takes 5m signals only at 600 pts or more');

  // a SELL is measured the same way: the target under the entry
  await save({ minTgtPts: { '5m': 600 } });
  await runner.onSignal(signal({ dir: 'short', plan: { entryLo: 85_000, entryHi: 85_050, stop: 85_400, tp1: 84_500, tp2: null, tp3: null, tpWhy: [], rr: 1.25 } }));
  assert.match((await last()).detail, /SELL \| TGT too near: the perp entry 85025 to the TGT 84500 is 525 pts — this strategy takes 5m signals only at 600 pts or more$/);

  await api('POST', '/api/strategies/sig-tgt/enabled', { enabled: false });
});

// ------------------------------------------------------------ the desk-wide cap on open trades

test('[critical] at most open at once, across all strategies: one number over every strategy, saved as a setting, and a signal past it is skipped in words', async () => {
  await freshDesk();
  const restoreStrikes = extraStrikes(10);
  try {
  const MSG = 'At most open at once, across all strategies, must be a whole number from 0 (no limit) to 500.';
  for (const bad of [-1, 501, 1.5, 'six', null]) {
    const r = await api('POST', '/api/strategies/max-open', { max: bad });
    assert.equal(r.status, 422, String(bad));
    assert.deepEqual(r.body.problems, [MSG]);
  }
  // Nothing set: no cap, and the list says so beside how many are open now.
  let status = (await api('GET', '/api/strategies')).body;
  assert.equal(status.signalMaxOpen, 0);
  const openBefore = (await tradingService().openTrades()).length;
  assert.equal(status.openNow, openBefore);

  // Two strategies, each allowed ten of its own: twenty between them, were it not for the desk's one number.
  const each = { ...config, signal: { ...config.signal, maxOpen: 10 }, liveOrders: true };
  for (const name of ['Sig cap a', 'Sig cap b']) {
    assert.equal((await api('POST', '/api/strategies', { name, config: each })).status, 200);
    await api('POST', `/api/strategies/${name.toLowerCase().replace(/ /g, '-')}/enabled`, { enabled: true });
  }
  await tradingService().settings.set('scheduler_enabled', '1');
  clock = TEN;
  const quote = () => {
    quoteBoard();
  };
  const lastOf = async (id: string) => (await runsOf(id)).at(-1)!;

  // What the strategies switched on allow between them: the sum of their own limits. A cap above it can never bind,
  // so it is refused with that sum -- not stored as a limit that protects nothing.
  const { signalEntriesAllowed } = await import('../../src/strategy/types.js');
  const allowed = signalEntriesAllowed(await strategyStore().all());
  assert.ok(allowed >= 20, `the two just switched on allow ten each: ${allowed}`);
  const over = await api('POST', '/api/strategies/max-open', { max: allowed + 1 });
  assert.equal(over.status, 422);
  assert.deepEqual(over.body.problems, [`The strategies switched on allow ${allowed} entries between them, so a limit above ${allowed} changes nothing. Enter ${allowed} or less.`]);
  assert.equal((await one<{ n: number }>("SELECT count(*)::int AS n FROM settings WHERE key = 'signal_max_open'"))!.n, 0, 'nothing stored');
  assert.equal((await api('POST', '/api/strategies/max-open', { max: allowed })).status, 200, 'the sum itself is accepted');

  // The cap: one more than the desk holds now. Saved in the settings table, as a number the list reads back.
  const cap = openBefore + 1;
  assert.ok(cap <= allowed, `the cap under test (${cap}) is inside what the strategies allow (${allowed})`);
  const saved = await api('POST', '/api/strategies/max-open', { max: cap });
  assert.deepEqual([saved.status, saved.body.signalMaxOpen], [200, cap]);
  const row = await one<{ value: string }>("SELECT value FROM settings WHERE key = 'signal_max_open'");
  assert.equal(row!.value, String(cap));
  assert.equal((await api('GET', '/api/strategies')).body.signalMaxOpen, cap);

  // One signal, taken by both strategies in turn: the first fills the last place, the second is over the desk's cap --
  // though it holds none of its own, and its own limit is ten.
  quote();
  await runner.onSignal(signal());
  const a = await lastOf('sig-cap-a');
  const b = await lastOf('sig-cap-b');
  assert.equal(a.status, 'placed', a.detail);
  assert.equal(b.status, 'skipped', b.detail);
  assert.equal(b.detail.split(' | ')[1], `the desk already has ${cap} open (positions and working orders, all strategies) -- at most ${cap} at once across all`);
  assert.equal(b.trade_id, null, 'nothing sent');
  status = (await api('GET', '/api/strategies?journal=1')).body;
  assert.equal(status.openNow, cap);
  // Each strategy's card is told what it holds now: one trade of one lot for the first, nothing for the second.
  const openOf = (id: string) => status.strategies.find((x: any) => x.id === id).open;
  assert.deepEqual(openOf('sig-cap-a'), { trades: 1, lots: 1 }, 'a working entry counts at the size it asked for');
  assert.deepEqual(openOf('sig-cap-b'), { trades: 0, lots: 0 });
  // The summary's other figures: the desk's limit on lots short and the lots short now, Delta's wallet (none on
  // paper), and which build this is -- no tag when run by hand, as here.
  assert.equal(status.shortCap, tradingService().maxShortContracts);
  assert.ok(Number.isInteger(status.shortNow) && status.shortNow >= status.openNow, `lots short (${status.shortNow}) cover every open trade (${status.openNow})`);
  assert.equal(status.shortNow, status.strategies.reduce((n: number, x: any) => n + (x.open?.lots ?? 0), 0)
    + (await tradingService().openTrades()).filter((t) => !t.plan.strategyId || !status.strategies.some((x: any) => x.id === t.plan.strategyId && x.open))
      .reduce((n, t) => n + (Math.abs(t.state.position) || t.state.requestedSize || 0), 0), 'each strategy\'s lots, and the rest');
  assert.deepEqual([status.walletUsd, status.marginUsedUsd], [null, null]);
  assert.equal(status.build.tag, null);
  assert.ok(status.build.startedAt <= Date.now() && status.build.startedAt > Date.now() - 3_600_000);
  const skippedRow = status.signalTrades.find((t: any) => t.strategyId === 'sig-cap-b' && t.status === 'skipped');
  assert.match(skippedRow.detail, /at most \d+ at once across all$/, 'and the trade history\'s Skipped tab gets the reason');

  // The strategy's own limit is still its own: with the desk's cap far away, "at most 1" of its own still holds it.
  assert.equal((await api('POST', '/api/strategies/max-open', { max: allowed })).status, 200);
  const one1 = (await strategyStore().get('sig-cap-a'))!;
  await api('POST', '/api/strategies', { id: one1.id, name: one1.name, config: { ...one1.config, signal: { ...one1.config.signal, maxOpen: 1 } } });
  await api('POST', '/api/strategies/sig-cap-b/enabled', { enabled: false });
  quote();
  await runner.onSignal(signal());
  assert.match((await lastOf('sig-cap-a')).detail, /already 1 of its trade open .*-- at most 1$/);

  // 0 takes the cap off: the second strategy takes the next signal.
  await api('POST', '/api/strategies/max-open', { max: 0 });
  assert.equal((await api('GET', '/api/strategies')).body.signalMaxOpen, 0);
  await api('POST', '/api/strategies/sig-cap-b/enabled', { enabled: true });
  quote();
  await runner.onSignal(signal());
  const free = await lastOf('sig-cap-b');
  assert.equal(free.status, 'placed', free.detail);
  for (const id of ['sig-cap-a', 'sig-cap-b']) await api('POST', `/api/strategies/${id}/enabled`, { enabled: false });
  } finally { restoreStrikes(); }
});

test('[critical] each side its own limit under the cap: calls and puts held separately, the cap still holding the two together, off until set', async () => {
  await freshDesk();
  const restoreStrikes = extraStrikes(10);
  try {
  // Owner, 12 Oct 2026: "CE max 80% and PE max 80%, each on its own -- not a split that adds up to 100".
  const { sideCaps } = await import('../../src/strategy/types.js');
  const MSG = 'A side\'s limit must be a whole number of per cent of "at most open", from 0 to 100.';
  for (const bad of [-1, 101, 49.5, 'half']) {
    const r = await api('POST', '/api/strategies/side-max', { side: 'CE', pct: bad });
    assert.equal(r.status, 422, String(bad));
    assert.deepEqual(r.body.problems, [MSG]);
  }
  assert.equal((await api('POST', '/api/strategies/side-max', { side: 'both', pct: 80 })).status, 422);
  // The sum itself: each side its per cent of the cap, on its own -- 80 and 80 of 60 is 48 and 48, not a share of 60.
  assert.deepEqual(sideCaps(60, { CE: 80, PE: 80 }), { CE: 48, PE: 48 });
  assert.deepEqual(sideCaps(60, { CE: 50, PE: 100 }), { CE: 30, PE: 60 }, '100 is the cap itself: no limit of its own');
  assert.deepEqual(sideCaps(3, { CE: 10, PE: 0 }), { CE: 1, PE: 0 }, 'a share above nothing is at least one trade; nothing is none');
  assert.equal(sideCaps(0, { CE: 80, PE: 80 }), null, 'no cap: nothing to take a per cent of');

  const sides = async () => {
    const open = await tradingService().openTrades();
    return { CE: open.filter((t) => t.plan.optionSide === 'CE').length, PE: open.filter((t) => t.plan.optionSide === 'PE').length, all: open.length };
  };
  const at0 = await sides();
  // This file gives each side the whole cap (see the top); back to nothing chosen, which is four fifths each.
  for (const side of ['CE', 'PE']) assert.equal((await api('POST', '/api/strategies/side-max', { side, pct: null })).status, 200);
  let status = (await api('GET', '/api/strategies')).body;
  assert.deepEqual(status.signalSideMaxPct, { CE: 80, PE: 80 }, 'nothing chosen: four fifths of the cap, each side');
  assert.deepEqual(status.openBySide, { CE: at0.CE, PE: at0.PE });

  const each = { ...config, signal: { ...config.signal, maxOpen: 30 }, liveOrders: true };
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig side', config: each })).status, 200);
  await api('POST', '/api/strategies/sig-side/enabled', { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
  clock = TEN;
  // Every strike on the board, the extra ones included.
  const quote = () => quoteBoard();
  const last = async () => (await runsOf('sig-side')).at(-1)!;
  const up = async () => { quote(); await runner.onSignal(signal()); return last(); };                    // a BUY: sells the put
  const down = async () => {                                                                               // a SELL: sells the call
    quote();
    await runner.onSignal(signal({ dir: 'short', plan: { entryLo: 85_000, entryHi: 85_050, stop: 85_400, tp1: 84_500, tp2: null, tp3: null, tpWhy: [], rr: 1.25 } }));
    return last();
  };
  const setCap = (n: number) => tradingService().settings.set('signal_max_open', String(n));
  /** The whole per cent that gives a side exactly `trades` of `cap`. */
  const pctFor = (cap: number, trades: number) => Array.from({ length: 101 }, (_, i) => i).find((i) => sideCaps(cap, { CE: i, PE: 100 })!.CE === trades)!;

  // A cap with room for ten more. The puts may hold two more, the calls three more: five between them, of ten.
  const cap = at0.all + 10;
  await setCap(cap);
  const most = { CE: at0.CE + 3, PE: at0.PE + 2 };
  const pct = { CE: pctFor(cap, most.CE), PE: pctFor(cap, most.PE) };
  const savedPe = await api('POST', '/api/strategies/side-max', { side: 'PE', pct: pct.PE });
  assert.deepEqual([savedPe.status, savedPe.body.signalSideMaxPct], [200, { CE: 80, PE: pct.PE }], 'one side set, the other as it was');
  const savedCe = await api('POST', '/api/strategies/side-max', { side: 'CE', pct: pct.CE });
  assert.deepEqual(savedCe.body.signalSideMaxPct, pct);
  assert.deepEqual((await api('GET', '/api/strategies')).body.signalSideMaxPct, pct);

  // Puts to their limit: the third BUY is skipped in words, though the desk has eight places left.
  assert.equal((await up()).status, 'placed');
  assert.equal((await up()).status, 'placed');
  const peFull = await up();
  assert.equal(peFull.status, 'skipped', peFull.detail);
  assert.equal(peFull.detail.split(' | ')[1], `the desk already has ${most.PE} PE open -- at most ${most.PE} PE at once (${pct.PE}% of the ${cap})`);
  assert.equal(peFull.trade_id, null, 'nothing sent');
  // The calls are their own count: three taken, the fourth skipped -- and the puts' being full changed nothing for them.
  for (let i = 0; i < 3; i++) assert.equal((await down()).status, 'placed', `call ${i + 1}`);
  const ceFull = await down();
  assert.equal(ceFull.detail.split(' | ')[1], `the desk already has ${most.CE} CE open -- at most ${most.CE} CE at once (${pct.CE}% of the ${cap})`);
  status = (await api('GET', '/api/strategies')).body;
  assert.deepEqual(status.openBySide, most, 'both sides at their limits, five places of the cap unused');
  assert.equal(status.openNow, at0.all + 5);

  // One side freed, the other not: the calls at 100 -- the cap itself -- and calls are taken again while the puts stay held.
  assert.deepEqual((await api('POST', '/api/strategies/side-max', { side: 'CE', pct: 100 })).body.signalSideMaxPct, { CE: 100, PE: pct.PE });
  assert.equal((await down()).status, 'placed');
  assert.equal((await up()).status, 'skipped', 'the puts are still at theirs');

  // The cap holds the two together: generous limits each (independent, adding past 100) do not lift it.
  const now1 = await sides();
  await setCap(now1.all + 1);
  await api('POST', '/api/strategies/side-max', { side: 'CE', pct: 100 });
  await api('POST', '/api/strategies/side-max', { side: 'PE', pct: 100 });
  assert.equal((await down()).status, 'placed', 'the last place');
  const over = await up();
  assert.match(over.detail, /at most \d+ at once across all$/, 'the cap, not a side: 100 and 100 is still one desk');

  // The limits are of the cap as it stands: a larger cap, the same per cent, and the side has room again.
  const now2 = await sides();
  const small = now2.all + 4;
  await setCap(small);
  const tight = pctFor(small, now2.PE);          // the puts exactly at their limit
  await api('POST', '/api/strategies/side-max', { side: 'PE', pct: tight });
  assert.equal((await up()).status, 'skipped');
  await setCap(small + 40);
  assert.ok(sideCaps(small + 40, { CE: 100, PE: tight })!.PE > now2.PE, 'the same per cent of more is more');
  assert.equal((await up()).status, 'placed', 'followed the cap, nothing re-saved');
  // 0 takes none of that side at all; none is back to the default; and with no cap there is nothing to hold a side to.
  await api('POST', '/api/strategies/side-max', { side: 'CE', pct: 0 });
  assert.match((await down()).detail, /at most 0 CE at once \(0% of the \d+\)/);
  await setCap(0);
  assert.equal((await down()).status, 'placed', 'no cap: no per cent of it');
  for (const side of ['CE', 'PE']) await api('POST', '/api/strategies/side-max', { side, pct: null });
  assert.deepEqual((await api('GET', '/api/strategies')).body.signalSideMaxPct, { CE: 80, PE: 80 });
  // As the file found it: each side the whole cap, for the tests after this one.
  for (const side of ['CE', 'PE']) await api('POST', '/api/strategies/side-max', { side, pct: 100 });

  await api('POST', '/api/strategies/sig-side/enabled', { enabled: false });
  } finally { restoreStrikes(); }
});

// ------------------------------------------------------------ the limits, as real money needs them

test('[critical] the limits under load: a ticket trade takes a place, a burst of signals stops exactly at the cap, a fill at the zone is held to it, and a cancelled entry frees its place', async () => {
  await freshDesk();
  const restorePuts = extraStrikes(10);
  // Every strike on the board, the extra ones included.
  const quote = () => quoteBoard();
  const open = async () => (await tradingService().openTrades()).length;
  // The cap is set straight into the settings here: the route holds it to what the strategies allow, and these
  // cases need it just above whatever earlier tests left open.
  const setCap = (n: number) => tradingService().settings.set('signal_max_open', String(n));
  const live = { ...config, signal: { ...config.signal, maxOpen: 10 }, liveOrders: true };
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig burst', config: live })).status, 200);
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig burst zone', config: { ...live, signal: { ...live.signal, tf: '15m', enterOn: 'zone' } } })).status, 200);
  await api('POST', '/api/strategies/sig-burst/enabled', { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
  clock = TEN;
  const runs = async (id: string) => (await runsOf(id)).map((r) => r.status);
  const lastOf = async (id: string) => (await runsOf(id)).at(-1)!;

  // A trade placed from the ticket is a trade on the desk: it takes a place under the cap like any other.
  quote();
  const before = await open();
  // On a contract of its own: the ticket will not open a second trade on a contract the desk already holds.
  const TICKET = 82_800;
  paper().addProduct({ symbol: `P-BTC-${TICKET}-${EXPIRY}`, productId: 7010, underlying: 'BTC', optionSide: 'PE', strike: TICKET, expiryTs: EXPIRY_TS, tickSize: 0.1, lotSize: 1, contractValue: 0.001, state: 'live' });
  paper().setQuote({ symbol: `P-BTC-${TICKET}-${EXPIRY}`, bid: 8, ask: 8.5, bidSize: 5_000, askSize: 5_000, mark: 8.2, ts: Date.now() });
  const ticket = await api('POST', '/api/trade/place', { symbol: `P-BTC-${TICKET}-${EXPIRY}`, side: 'PE', strike: TICKET, expiryTs: EXPIRY_TS, lots: 1, limitPrice: 8.5, leverage: 200 });
  assert.equal(ticket.status, 200, JSON.stringify(ticket.body).slice(0, 300));
  assert.equal(await open(), before + 1);
  await setCap(before + 1);
  await runner.onSignal(signal());
  const held = await lastOf('sig-burst');
  assert.equal(held.status, 'skipped', held.detail);
  assert.match(held.detail, new RegExp(`the desk already has ${before + 1} open .* at most ${before + 1} at once across all$`), 'the strategy holds none of its own: the ticket\'s trade filled the last place');
  assert.equal(await open(), before + 1, 'nothing sent');

  // A burst: five signals in the same moment, two places left. Exactly two orders go out -- never three.
  await setCap(before + 3);
  quote();
  const n0 = (await runs('sig-burst')).length;
  await Promise.all([1, 2, 3, 4, 5].map(() => runner.onSignal(signal())));
  const burst = (await runs('sig-burst')).slice(n0);
  assert.deepEqual([burst.filter((s) => s === 'placed').length, burst.filter((s) => s === 'skipped').length], [2, 3], burst.join(','));
  assert.equal(await open(), before + 3, 'the desk holds exactly the cap');
  assert.equal((await api('GET', '/api/strategies')).body.openNow, before + 3);

  // A signal that fills at its zone is held to the same cap.
  await api('POST', '/api/strategies/sig-burst/enabled', { enabled: false });
  await api('POST', '/api/strategies/sig-burst-zone/enabled', { enabled: true });
  quote();
  await runner.onSetupFilled({
    method: 'breakout', mode: 'single', tf: '15m', dir: 1, triggerAt: 1_790_950_000,
    entryLo: 84_950, entryHi: 85_000, stop: 84_600, tp1: 85_500, tp2: null, tp3: null,
    status: 'filled', filledAt: Math.floor(clock / 1000), fillPrice: 84_990,
  });
  const zone = await lastOf('sig-burst-zone');
  assert.equal(zone.status, 'skipped', zone.detail);
  assert.match(zone.detail, /at once across all$/);
  assert.equal(await open(), before + 3);

  // A working entry taken off the book frees its place: the next signal is taken.
  const mine = (await runsOf('sig-burst')).filter((r) => r.status === 'placed').at(-1)!;
  assert.equal((await api('POST', '/api/trade/cancel', { tradeId: mine.trade_id })).status, 200);
  await until(open, (n) => n === before + 2, 'the cancelled entry to leave the open list');
  quote();
  await runner.onSetupFilled({
    method: 'breakout', mode: 'single', tf: '15m', dir: 1, triggerAt: 1_790_950_900,
    entryLo: 84_950, entryHi: 85_000, stop: 84_600, tp1: 85_500, tp2: null, tp3: null,
    status: 'filled', filledAt: Math.floor(clock / 1000), fillPrice: 84_990,
  });
  const freed = await lastOf('sig-burst-zone');
  assert.equal(freed.status, 'placed', freed.detail);
  assert.equal(await open(), before + 3, 'back at the cap, not past it');

  // The strategy's own limit holds inside the desk's: at most 2 of its own, with the desk's cap far away.
  await setCap(0);
  const z = (await strategyStore().get('sig-burst-zone'))!;
  await api('POST', '/api/strategies', { id: z.id, name: z.name, config: { ...z.config, signal: { ...z.config.signal, maxOpen: 2 } } });
  quote();
  const z0 = (await runs('sig-burst-zone')).length;
  for (const at of [1_790_951_800, 1_790_952_700, 1_790_953_600]) {
    await runner.onSetupFilled({
      method: 'breakout', mode: 'single', tf: '15m', dir: 1, triggerAt: at,
      entryLo: 84_950, entryHi: 85_000, stop: 84_600, tp1: 85_500, tp2: null, tp3: null,
      status: 'filled', filledAt: Math.floor(clock / 1000), fillPrice: 84_990,
    });
  }
  // it already held one: one more is taken, then it is at its own limit of two
  assert.deepEqual((await runs('sig-burst-zone')).slice(z0), ['placed', 'skipped', 'skipped']);
  assert.match((await lastOf('sig-burst-zone')).detail, /already 2 of its trades open .*-- at most 2$/);
  const own = (await api('GET', '/api/strategies')).body.strategies.find((x: any) => x.id === 'sig-burst-zone').open;
  assert.deepEqual(own, { trades: 2, lots: 2 }, 'and its card says 2 of 2');

  for (const id of ['sig-burst', 'sig-burst-zone']) await api('POST', `/api/strategies/${id}/enabled`, { enabled: false });
  restorePuts();
});

test('[critical] leverage by option price (17 Dec 2026, off by default): off, 200x; on, the sale goes at its price\'s leverage with its stop held to that close-out; the next on the contract keeps it', async () => {
  await freshDesk();
  const { LEVERAGE_PRICE_DEFAULT } = await import('../../src/strategy/leverage-price.js');
  const id = 'sig-lev';
  assert.equal((await api('POST', '/api/strategies', { id, name: 'Sig lev', config: { ...config, liveOrders: true, stopLossPct: 9, signal: { ...config.signal, maxOpen: 9 } } })).status, 200);
  await api('POST', `/api/strategies/${id}/enabled`, { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
  clock = TEN;
  const svc = tradingService();
  const planOf = async () => { const run = (await runsOf(id)).at(-1)!; assert.equal(run.status, 'placed', run.detail); return { run, plan: (await svc.trade(run.trade_id))!.plan }; };
  const rowsAt = (leverage: number) => ({ ...LEVERAGE_PRICE_DEFAULT, on: true, rows: [{ from: 1, leverage }] });
  const path = '/api/desk/leverage-by-price';
  try {
    const got = (await api('GET', path)).body;
    assert.deepEqual(got.setting, LEVERAGE_PRICE_DEFAULT);
    assert.ok(Array.isArray(got.accounts) && Array.isArray(got.reading.held));
    assert.equal((await api('POST', path, { ...LEVERAGE_PRICE_DEFAULT, below: 900 })).status, 400);
    // On: the put at its price's 50x, four times the room for its stop.
    assert.deepEqual((await api('POST', path, rowsAt(50))).body.setting, rowsAt(50));
    quoteBoard(); await runner.onSignal(signal());
    const at50 = await planOf();
    assert.equal(at50.plan.leverage, 50); assert.match(at50.run.detail, / · 50x by its price/);
    // The rows changed, then off: the contract is still held at 50x, so the next sale on it is too.
    await api('POST', path, rowsAt(25));
    quoteBoard(); await runner.onSignal(signal());
    const same = await planOf();
    assert.equal(same.plan.symbol, at50.plan.symbol); assert.equal(same.plan.leverage, 50); assert.match(same.run.detail, /50x \(the contract's: already sold on it\)/);
    await api('POST', path, LEVERAGE_PRICE_DEFAULT);
    const short = signal({ dir: 'short', plan: { entryLo: 85_000, entryHi: 85_050, stop: 85_400, tp1: 84_500, tp2: 84_100, tp3: null, tpWhy: [], rr: 1.25 } });
    quoteBoard(); await runner.onSignal(short);
    const call = await planOf();
    assert.equal(call.plan.leverage, 200); assert.doesNotMatch(call.run.detail, /by its price|the contract's/);
    const room = (p: typeof call.plan) => p.exitAsk?.stopMaxPoints ?? 0;
    assert.ok(Math.abs(room(at50.plan) / room(call.plan) - 4) < 0.02, `${room(at50.plan)} against ${room(call.plan)}`);
  } finally {
    await api('POST', path, LEVERAGE_PRICE_DEFAULT);
    await api('POST', `/api/strategies/${id}/enabled`, { enabled: false });
    await query('DELETE FROM strategy_signal_runs WHERE strategy_id = $1', [id]);
  }
});

test('[critical] a zone-entry signal makes its contract ready and nothing else: no claim, no order, no trade -- and only with live orders on', async () => {
  for (const sym of [`P-BTC-${PUT}-${EXPIRY}`, `C-BTC-${CALL}-${EXPIRY}`]) {
    paper().setQuote({ symbol: sym, bid: 18, ask: 18.5, bidSize: 5_000, askSize: 5_000, mark: 18.2, ts: Date.now() });
  }
  const zone = { ...config, signal: { mode: 'single', tf: '30m', methods: ['breakout'], target: 'tp1', maxOpen: 5 } };
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig warm', config: { ...zone, liveOrders: true } })).status, 200);
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig warm paper', config: { ...zone, liveOrders: false } })).status, 200);
  for (const id of ['sig-warm', 'sig-warm-paper']) await api('POST', `/api/strategies/${id}/enabled`, { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
  clock = TEN;

  const svc = tradingService();
  const warmed: string[] = [];
  const real = svc.warmEntry.bind(svc);
  svc.warmEntry = (symbol: string) => { warmed.push(symbol); return real(symbol); };
  try {
    const tradesBefore = (await svc.openTrades()).length;
    await runner.onSignal(signal({ tf: '30m' }));          // a BUY: this strategy would sell the put when the perp reaches the zone
    await new Promise((r) => setTimeout(r, 50));            // the warm-up is not waited for by the signal
    assert.deepEqual(warmed, [`P-BTC-${PUT}-${EXPIRY}`], 'the contract it would sell now is made ready -- once, for the strategy with live orders on');
    assert.equal((await runsOf('sig-warm')).length, 0, 'the signal is not claimed: the zone has not been reached');
    assert.equal((await runsOf('sig-warm-paper')).length, 0);
    assert.equal((await svc.openTrades()).length, tradesBefore, 'and nothing was placed');
  } finally {
    svc.warmEntry = real;
    for (const id of ['sig-warm', 'sig-warm-paper']) await api('POST', `/api/strategies/${id}/enabled`, { enabled: false });
  }
});

// ------------------------------------------------------------ the no-entry window (9 Oct 2026)

test('[critical] a no-entry window: saved with the strategy, a signal inside it written down as skipped with the window, taken again from its to-time', async () => {
  await freshDesk();
  const quiet = { ...config, signal: { ...config.signal, maxOpen: 10 }, noEntry: { on: true, windows: [{ from: '09:55', to: '10:30' }] } };
  // Refused in words first: on with nothing in it, and a window outside the strategy's 9:00 AM - 5:00 PM.
  const none = await api('POST', '/api/strategies', { name: 'Sig quiet', config: { ...quiet, noEntry: { on: true, windows: [] } } });
  assert.equal(none.status, 422);
  assert.ok(none.body.problems.includes('Add a no-entry window, or switch it off.'), none.body.problems.join(' '));
  const outside = await api('POST', '/api/strategies', { name: 'Sig quiet', config: { ...quiet, noEntry: { on: true, windows: [{ from: '18:00', to: '19:00' }] } } });
  assert.ok(outside.body.problems.includes('The no-entry window (6:00 PM – 7:00 PM) must lie inside this strategy\'s 9:00 AM – 5:00 PM: from 9:00 AM or later, until 5:00 PM or earlier.'), outside.body.problems.join(' '));

  assert.equal((await api('POST', '/api/strategies', { name: 'Sig quiet', config: quiet })).status, 200);
  const row = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-quiet'");
  assert.deepEqual(row!.config.noEntry, quiet.noEntry, 'kept in the database as sent');
  const plain = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-sl'");
  assert.equal('noEntry' in plain!.config, false, 'a strategy that never used it is stored as before');

  for (const sym of [`P-BTC-${PUT}-${EXPIRY}`, `C-BTC-${CALL}-${EXPIRY}`]) {
    paper().setQuote({ symbol: sym, bid: 18, ask: 18.5, bidSize: 5_000, askSize: 5_000, mark: 18.2, ts: Date.now() });
  }
  await api('POST', '/api/strategies/sig-quiet/enabled', { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
  const last = async () => (await runsOf('sig-quiet')).at(-1)!;
  try {
    clock = TEN;                                          // 10:00 IST: inside 9:55 - 10:30

    await runner.onSignal(signal());
    const skipped = await last();
    assert.equal(skipped.status, 'skipped', skipped.detail);
    assert.equal(skipped.detail, '#1 Breakout BUY | inside the no-entry window 9:55 AM – 10:30 AM — no new entry until 10:30 AM');
    assert.equal(skipped.trade_id, null);

    clock = TEN + 30 * 60_000;                            // 10:30: the to-time is not in the window
    await runner.onSignal(signal());
    assert.equal((await last()).status, 'would-place', (await last()).detail);

    // Switched off: the times are kept, and a signal inside them is taken.
    assert.equal((await api('POST', '/api/strategies', { id: 'sig-quiet', name: 'Sig quiet', config: { ...quiet, noEntry: { ...quiet.noEntry, on: false } } })).status, 200);
    const off = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-quiet'");
    assert.deepEqual(off!.config.noEntry, { on: false, windows: [{ from: '09:55', to: '10:30' }] });
    clock = TEN;
    await runner.onSignal(signal());
    assert.equal((await last()).status, 'would-place', (await last()).detail);
  } finally {
    clock = TEN;
    await api('POST', '/api/strategies/sig-quiet/enabled', { enabled: false });
  }
});

// ------------------------------------------------------------ the sides a strategy sells (2 Dec 2026)

test('[critical] sides: PE off -- a BUY (a PE sale) is written down as skipped with its reason; both on is stored as before; both off is refused', async () => {
  await freshDesk();
  const peOff = { ...config, signal: { ...config.signal, maxOpen: 10, sides: { ce: true, pe: false } } };
  const both = await api('POST', '/api/strategies', { name: 'Sig sides', config: { ...peOff, signal: { ...peOff.signal, sides: { ce: false, pe: false } } } });
  assert.equal(both.status, 422);
  assert.ok(both.body.problems.includes('Switch on at least one side to sell: CE or PE.'), both.body.problems.join(' '));
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig sides', config: peOff })).status, 200);
  const row = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-sides'");
  assert.deepEqual(row!.config.signal.sides, { ce: true, pe: false }, 'kept in the database as sent');

  for (const sym of [`P-BTC-${PUT}-${EXPIRY}`, `C-BTC-${CALL}-${EXPIRY}`]) {
    paper().setQuote({ symbol: sym, bid: 18, ask: 18.5, bidSize: 5_000, askSize: 5_000, mark: 18.2, ts: Date.now() });
  }
  await api('POST', '/api/strategies/sig-sides/enabled', { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
  const last = async () => (await runsOf('sig-sides')).at(-1)!;
  try {
    clock = TEN;
    await runner.onSignal(signal());                                  // BUY: sells the PE -- switched off
    const skipped = await last();
    assert.equal(skipped.status, 'skipped', skipped.detail);
    assert.equal(skipped.detail, '#1 Breakout BUY | the PE side is switched off for this strategy — it sells CE only');
    assert.equal(skipped.trade_id, null);

    await runner.onSignal(signal({ dir: 'short', plan: { entryLo: 85_000, entryHi: 85_050, stop: 85_400, tp1: 84_500, tp2: 84_100, tp3: null, tpWhy: [], rr: 1.25 } }));
    assert.equal((await last()).status, 'would-place', (await last()).detail);  // SELL: sells the CE -- on

    // Both on again: the PE is taken.
    assert.equal((await api('POST', '/api/strategies', { id: 'sig-sides', name: 'Sig sides', config: { ...peOff, signal: { ...peOff.signal, sides: undefined } } })).status, 200);
    const plain = await one<{ config: Record<string, any> }>("SELECT config FROM strategies WHERE id = 'sig-sides'");
    assert.equal('sides' in plain!.config.signal, false, 'both on is stored as nothing, as a strategy that never used it');
    await runner.onSignal(signal());
    assert.equal((await last()).status, 'would-place', (await last()).detail);
  } finally {
    clock = TEN;
    await api('POST', '/api/strategies/sig-sides/enabled', { enabled: false });
  }
});

// ------------------------------------------------------------ the phone's light read (10 Oct 2026)

test('[critical] ?lite=1: the strategies, runs and figures as always, without the signal journal and the trade history', async () => {
  const full = (await api('GET', '/api/strategies?journal=1')).body;
  const lite = (await api('GET', '/api/strategies?lite=1')).body;
  assert.ok(full.signalRuns.length > 0 && full.signalTrades.length > 0, 'the full read carries both');
  assert.deepEqual(lite.signalRuns, []);
  assert.deepEqual(lite.signalTrades, []);
  // Everything else the same, key for key.
  const rest = (b: Record<string, unknown>) => Object.fromEntries(Object.entries(b).filter(([k]) => !['signalRuns', 'signalTrades', 'balanceUsd', 'spot', 'walletUsd', 'marginUsedUsd'].includes(k)));
  assert.deepEqual(Object.keys(lite).sort(), Object.keys(full).sort());
  assert.deepEqual(rest(lite), rest(full));
});

test('[critical] ?journal=1 (17 Oct 2026): the journal and the trade history are asked for; the screen\'s poll gets the keys, empty', async () => {
  const plain = (await api('GET', '/api/strategies')).body;
  const asked = (await api('GET', '/api/strategies?journal=1')).body;
  assert.ok(asked.signalRuns.length > 0 && asked.signalTrades.length > 0);
  assert.deepEqual(plain.signalRuns, []);
  assert.deepEqual(plain.signalTrades, []);
  // lite wins: the phone's read never carries them.
  const both = (await api('GET', '/api/strategies?lite=1&journal=1')).body;
  assert.deepEqual([both.signalRuns, both.signalTrades], [[], []]);
});

test('[critical] delta by volatility (17 Oct 2026): checked on save; each signal sold at its level\'s delta, read by the source chosen; unknown keeps its own -- and the row says which', async () => {
  await freshDesk();
  // Three puts by delta: 84,000 at 0.16, 83,700 at 0.09, 83,300 at 0.05.
  for (const [strike, pid, bid] of [[83_700, 7101, 9], [83_300, 7102, 4]] as const) {
    const symbol = `P-BTC-${strike}-${EXPIRY}`;
    paper().addProduct({ symbol, productId: pid, underlying: 'BTC', optionSide: 'PE', strike, expiryTs: EXPIRY_TS, tickSize: 0.1, lotSize: 1, contractValue: 0.001, state: 'live' });
    paper().setQuote({ symbol, bid, ask: bid + 0.5, bidSize: 5_000, askSize: 5_000, mark: bid + 0.2, ts: Date.now() });
  }
  paper().setQuote({ symbol: `P-BTC-${PUT}-${EXPIRY}`, bid: 18, ask: 18.5, bidSize: 5_000, askSize: 5_000, mark: 18.2, ts: Date.now() });
  const byDelta: SignalBoard = {
    ...board,
    candidates: [
      { cp: 'P', strike: PUT, sellPrice: 18, pOtm: 0.84, moneyness: 'OTM', ask: 18.5, delta: -0.16 },
      { cp: 'P', strike: 83_700, sellPrice: 9, pOtm: 0.91, moneyness: 'OTM', ask: 9.5, delta: -0.09 },
      { cp: 'P', strike: 83_300, sellPrice: 4, pOtm: 0.95, moneyness: 'OTM', ask: 4.5, delta: -0.05 },
      { cp: 'C', strike: CALL, sellPrice: 18, pOtm: 0.84, moneyness: 'OTM', ask: 18.5, delta: 0.16 },
    ],
  };
  const dv = { on: true, by: 'iv', low: 0.18, medium: 0.1, high: 0.08 };
  const byDeltaConfig = { ...config, signal: { ...config.signal, maxOpen: 20, deltaByVol: dv }, strikeRule: 'delta', delta: { max: 0.12 } };

  // Checked as it is saved: by delta, one rule all window, sold; each level 0.02 to 0.50; ATR 2h or ATM IV.
  const refusals: [Record<string, unknown>, RegExp][] = [
    [{ ...byDeltaConfig, strikeRule: 'premium' }, /Delta by volatility needs the strike picked by delta\./],
    [{ ...byDeltaConfig, strikeBlocks: [{ at: '13:00', strikeRule: 'delta', strikeStep: 0, delta: { max: 0.1 } }] }, /remove the strike blocks, or switch it off/],
    [{ ...byDeltaConfig, signal: { ...byDeltaConfig.signal, action: 'buy' }, takeProfitPct: 0, stopLossPct: 0 }, /This desk only sells options: a strategy that buys is not taken\./],
    [{ ...byDeltaConfig, signal: { ...byDeltaConfig.signal, deltaByVol: { ...dv, high: 0.6 } } }, /The high volatility delta must be from 0\.02 to 0\.50\./],
    [{ ...byDeltaConfig, signal: { ...byDeltaConfig.signal, deltaByVol: { ...dv, by: 'vix' } } }, /read by ATR 2h or by ATM IV/],
  ];
  for (const [c, why] of refusals) {
    const r = await api('POST', '/api/strategies', { name: 'Sig by vol', config: c });
    assert.equal(r.status, 422, JSON.stringify(r.body));
    assert.ok(r.body.problems.some((p: string) => why.test(p)), r.body.problems.join(' | '));
  }
  // Off, any of that is as before: nothing is checked that is not in use.
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig by vol off', config: { ...byDeltaConfig, strikeRule: 'premium', signal: { ...byDeltaConfig.signal, deltaByVol: { ...dv, on: false } } } })).status, 200);
  // Kept as sent, numbers as numbers.
  const saved = await api('POST', '/api/strategies', { name: 'Sig by vol', config: { ...byDeltaConfig, signal: { ...byDeltaConfig.signal, deltaByVol: { on: true, by: 'iv', low: '0.18', medium: 0.1, high: 0.08 } } } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const id = saved.body.strategy.id as string;
  assert.deepEqual((await strategyStore().get(id))!.config.signal!.deltaByVol, dv);
  await api('POST', `/api/strategies/${id}/enabled`, { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');

  let level: 'low' | 'medium' | 'high' | null = 'low';
  const asked: string[] = [];
  const byVol = new StrategyRunner(strategyStore(), () => clock, async () => byDelta, undefined, async (by) => { asked.push(by); return level; });
  const last = async () => (await runsOf(id)).at(-1)!;
  clock = TEN;
  for (const [lvl, strike, words] of [
    ['low', PUT, 'low volatility \\(ATM IV\\): Δ ≤ 0\\.18'],
    ['medium', 83_700, 'normal volatility \\(ATM IV\\): Δ ≤ 0\\.10'],
    ['high', 83_300, 'high volatility \\(ATM IV\\): Δ ≤ 0\\.08'],
    [null, 83_700, 'volatility \\(ATM IV\\) unknown: its own Δ ≤ 0\\.12'],
  ] as const) {
    level = lvl;
    await byVol.onSignal(signal());
    const row = await last();
    assert.equal(row.status, 'would-place', row.detail);
    assert.match(row.detail, new RegExp(`would sell PE ${strike} x1 @ .* · TGT 85500 · ${words}$`), `${lvl}: ${row.detail}`);
  }
  assert.ok(asked.length >= 4 && asked.every((x) => x === 'iv'), asked.join());

  // Read by ATR 2h instead: the source asked is the one chosen, one at a time.
  const s = (await strategyStore().get(id))!;
  assert.equal((await api('POST', '/api/strategies', { id, name: s.name, config: { ...s.config, signal: { ...s.config.signal!, deltaByVol: { ...dv, by: 'atr' } } } })).status, 200);
  asked.length = 0; level = 'high';
  await byVol.onSignal(signal());
  assert.match((await last()).detail, /would sell PE 83300 .* · high volatility \(ATR 2h\): Δ ≤ 0\.08$/);
  assert.deepEqual([...new Set(asked)], ['atr']);
  // A reading that fails is an unknown level, never a stopped signal.
  const failing = new StrategyRunner(strategyStore(), () => clock, async () => byDelta, undefined, async () => { throw new Error('board down'); });
  await failing.onSignal(signal());
  assert.match((await last()).detail, /would sell PE 83700 .* · volatility \(ATR 2h\) unknown: its own Δ ≤ 0\.12$/);
  // Switched off: its own delta, nothing read, nothing said.
  assert.equal((await api('POST', '/api/strategies', { id, name: s.name, config: { ...s.config, signal: { ...s.config.signal!, deltaByVol: { ...dv, on: false } } } })).status, 200);
  asked.length = 0;
  await byVol.onSignal(signal());
  assert.match((await last()).detail, /would sell PE 83700 x1 @ .* · TGT 85500$/);
  assert.deepEqual(asked, []);
  await api('POST', `/api/strategies/${id}/enabled`, { enabled: false });
});

test('[critical] SL by volatility (17 Oct 2026): checked on save; each trade placed with its level\'s option SL, read once with the delta from one source; unknown keeps its own', async () => {
  await freshDesk();
  const sv = { on: true, by: 'iv', low: 2.5, medium: 2, high: 1.5 };
  const slConfig = { ...config, liveOrders: true, signal: { ...config.signal, maxOpen: 20, slByVol: sv }, stopMode: 'pct', stopLossPct: 3 };
  const refusals: [Record<string, unknown>, RegExp][] = [
    [{ ...slConfig, stopMode: 'points', stopLossPoints: 40 }, /set the SL by %/],
    [{ ...slConfig, stopSteps: [{ at: '13:00', value: 2 }] }, /remove the SL time steps, or switch it off/],
    [{ ...slConfig, signal: { ...slConfig.signal, action: 'buy' }, takeProfitPct: 0, stopLossPct: 0 }, /This desk only sells options: a strategy that buys is not taken\./],
    [{ ...slConfig, signal: { ...slConfig.signal, slByVol: { ...sv, low: 12 } } }, /The low volatility SL must be from \+10% to \+1,000% of the premium\./],
    [{ ...slConfig, strikeRule: 'delta', delta: { max: 0.12 }, signal: { ...slConfig.signal, deltaByVol: { on: true, by: 'atr', low: 0.18, medium: 0.1, high: 0.08 } } }, /read one source: pick the same for both/],
  ];
  for (const [c, why] of refusals) {
    const r = await api('POST', '/api/strategies', { name: 'Sig SL vol', config: c });
    assert.equal(r.status, 422, JSON.stringify(r.body));
    assert.ok(r.body.problems.some((p: string) => why.test(p)), r.body.problems.join(' | '));
  }
  const saved = await api('POST', '/api/strategies', { name: 'Sig SL vol', config: { ...slConfig, signal: { ...slConfig.signal, slByVol: { ...sv, low: '2.5' } } } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const id = saved.body.strategy.id as string;
  assert.deepEqual((await strategyStore().get(id))!.config.signal!.slByVol, sv);
  await api('POST', `/api/strategies/${id}/enabled`, { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');

  let level: 'low' | 'medium' | 'high' | null = 'low';
  const asked: string[] = [];
  const byVol = new StrategyRunner(strategyStore(), () => clock, async () => board, undefined, async (by) => { asked.push(by); return level; });
  clock = TEN;
  for (const [lvl, share, words] of [
    ['low', 2.5, 'low volatility \\(ATM IV\\): SL \\+250%'],
    ['medium', 2, 'normal volatility \\(ATM IV\\): SL \\+200%'],
    ['high', 1.5, 'high volatility \\(ATM IV\\): SL \\+150%'],
    [null, 3, 'volatility \\(ATM IV\\) unknown: its own SL \\+300%'],
  ] as const) {
    level = lvl;
    await byVol.onSignal(signal());
    const row = (await runsOf(id)).at(-1)!;
    assert.equal(row.status, 'placed', row.detail);
    assert.match(row.detail, new RegExp(`${words}$`), row.detail);
    // The trade itself carries the level's SL: what its stop watch and its backstop at Delta are set from.
    const t = await one<{ plan: any }>('SELECT plan FROM trades WHERE trade_id = $1', [row.trade_id]);
    assert.equal(t!.plan.exitAsk?.stopLossPct ?? t!.plan.stopLossPct, share, `${lvl}: ${JSON.stringify(t!.plan.exitAsk)}`);
  }
  assert.deepEqual([...new Set(asked)], ['iv']);

  // With the delta by volatility too: one reading a signal, both from it, both said.
  await freshAccount();
  const s = (await strategyStore().get(id))!;
  const both = { ...s.config, liveOrders: false, strikeRule: 'delta', delta: { max: 0.12 }, signal: { ...s.config.signal!, deltaByVol: { on: true, by: 'iv', low: 0.18, medium: 0.1, high: 0.08 } } };
  assert.equal((await api('POST', '/api/strategies', { id, name: s.name, config: both })).status, 200);
  const deltaBoard: SignalBoard = { ...board, candidates: board.candidates.map((c) => ({ ...c, delta: c.cp === 'P' ? -0.07 : 0.07 })) };
  const both$ = new StrategyRunner(strategyStore(), () => clock, async () => deltaBoard, undefined, async (by) => { asked.push(by); return level; });
  asked.length = 0; level = 'high';
  await both$.onSignal(signal());
  assert.match((await runsOf(id)).at(-1)!.detail, /would sell PE 84000 .* · high volatility \(ATM IV\): Δ ≤ 0\.08, SL \+150%$/);
  assert.equal(asked.length, 1, 'read once for the two');
  level = null;
  await both$.onSignal(signal());
  assert.match((await runsOf(id)).at(-1)!.detail, / · volatility \(ATM IV\) unknown: its own Δ ≤ 0\.12, SL \+300%$/);
  await api('POST', `/api/strategies/${id}/enabled`, { enabled: false });
  await freshAccount();
});

test('[critical] the card\'s day (17 Oct 2026): each signal strategy\'s placed, written down, skipped, refused and its last -- from 5:30 PM IST; and the volatility now when one reads it', async () => {
  const id = 'sig-day';
  await api('POST', '/api/strategies', { id, name: 'Sig day', config });
  const now = Date.now();
  const write = (n: number, status: string, at: number) => query(
    `INSERT INTO strategy_signal_runs (strategy_id, signal_key, method, mode, tf, dir, status, detail, trade_id, at)
     VALUES ($1, $2, 'breakout', 'single', '5m', 1, $3, 'test', NULL, $4)`, [id, `day-${n}`, status, at]);
  await write(1, 'placed', now - 60_000); await write(2, 'placed', now - 50_000); await write(3, 'skipped', now - 40_000);
  await write(4, 'refused', now - 30_000); await write(5, 'would-place', now - 20_000); await write(6, 'claimed', now - 10_000);
  await write(7, 'placed', now - 3 * 86_400_000);                       // days ago: not today's
  // Why the last not taken was not, in the runs' own words past the signal (19 Oct 2026)
  await query(`UPDATE strategy_signal_runs SET detail = '#1 Breakout BUY | SL too near: 120 pts' WHERE strategy_id = $1 AND status = 'skipped'`, [id]);
  await query(`UPDATE strategy_signal_runs SET detail = '#1 Breakout BUY | refused: Delta refused the request' WHERE strategy_id = $1 AND status = 'refused'`, [id]);
  // Its money after charges, from its closed trades: one sold at 50 and bought back at 10 an hour ago, one at a loss 3 days ago
  const trade = (tid: string, sold: number, back: number, at: number) => query(
    `INSERT INTO trades (trade_id, symbol, phase, position, plan, state, updated_at) VALUES ($1, 'P-BTC-84000-091026', 'flat', 0, $2, $3, $4)`,
    [tid, JSON.stringify({ tradeId: tid, symbol: 'P-BTC-84000-091026', strategyId: id, lots: 1 }),
      JSON.stringify({ tradeId: tid, phase: 'flat', position: 0, optionSide: 'PE', contractValue: 0.001, entryAvgPrice: sold,
        fills: [{ role: 'entry', side: 'sell', size: 1, price: sold, ts: at - 600_000, orderId: 'e' }, { role: 'take_profit', side: 'buy', size: 1, price: back, ts: at, orderId: 'x' }] }), at]);
  await trade('sig-day-1', 50, 10, now - 3_600_000);
  await trade('sig-day-2', 20, 60, now - 3 * 86_400_000);
  // the card's trades are read at most every 30 s: an earlier test's read is not this one's
  (await import('../../src/http/routes/strategy.routes.js')).forgetRecentTrades();
  const r = await api('GET', '/api/strategies');
  const day = r.body.strategies.find((x: any) => x.id === id).today;
  assert.deepEqual(day, { placed: 2, wouldPlace: 1, skipped: 1, refused: 1, failed: 0, lastAt: now - 20_000, lastStatus: 'would-place' }, 'a claim is not yet a decision');
  const card = r.body.strategies.find((x: any) => x.id === id);
  assert.deepEqual(card.whyNot, { skipped: { at: now - 40_000, why: 'SL too near: 120 pts' }, refused: { at: now - 30_000, why: 'refused: Delta refused the request' } });
  // today: the one closed an hour ago, +$0.04 less charges; the week: that and the loser 3 days ago
  const today = new Date(now + 5.5 * 3_600_000).getUTCHours() * 60 + new Date(now + 5.5 * 3_600_000).getUTCMinutes() >= 17 * 60 + 30 + 60;
  assert.deepEqual([card.money.week.n, card.money.week.wins, card.money.week.losses], [2, 1, 1]);
  assert.ok(card.money.week.net < 0 && card.money.week.won > 0 && card.money.week.lost > 0, JSON.stringify(card.money.week));
  if (today) assert.deepEqual([card.money.today.n, card.money.today.wins], [1, 1], 'closed after 5:30 PM: today\'s');
  await query("DELETE FROM trades WHERE trade_id LIKE 'sig-day-%'");
  // One that reads volatility: the answer carries the level now by each source (null on a desk with no readings).
  await api('POST', '/api/strategies', { id, name: 'Sig day', config: { ...config, strikeRule: 'delta', delta: { max: 0.1 }, signal: { ...config.signal, deltaByVol: { on: true, by: 'iv', low: 0.18, medium: 0.1, high: 0.08 } } } });
  const v = await api('GET', '/api/strategies');
  assert.deepEqual(v.body.volNow, { iv: null, atr: null });
  await query('DELETE FROM strategy_signal_runs WHERE strategy_id = $1', [id]);
  await api('POST', '/api/strategies', { id, name: 'Sig day', config });
});

test('[critical] the most on one strike (22 Oct 2026, owner\'s list #1): a per cent of "at most open", 10 where none is chosen; at it, the strategy\'s rule picks again further out (owner: "86000CE full -- forward it to 86200CE, if every condition is okay"), never nearer the money; skip on asking; 100% is none', async () => {
  await freshDesk();
  const { strikeCapOf } = await import('../../src/strategy/types.js');
  // The two live accounts' caps: ten of the 100, nine of the 88; at least one; none without a cap, or at 100%.
  assert.deepEqual([strikeCapOf(100, 10), strikeCapOf(88, 10), strikeCapOf(5, 1), strikeCapOf(0, 10), strikeCapOf(100, 100)], [10, 9, 1, null, null]);
  const MSG = 'The most on one strike must be a whole number of per cent of "at most open", from 1 to 100.';
  for (const bad of [0, 101, 2.5, 'ten']) {
    const r = await api('POST', '/api/strategies/strike-max', { pct: bad });
    assert.equal(r.status, 422, String(bad));
    assert.deepEqual(r.body.problems, [MSG]);
  }
  const first = (await api('GET', '/api/strategies')).body;
  assert.deepEqual([first.signalStrikeMaxPct, first.signalStrikeFull], [10, 'next'], 'ten per cent where none is chosen, and forward');
  assert.equal((await api('POST', '/api/strategies/strike-full', { mode: 'sideways' })).status, 422);

  // One strategy, its own limit far off; the account's "at most open" 20: two a strike.
  assert.equal((await api('POST', '/api/strategies', { name: 'Sig strike', config: { ...config, signal: { ...config.signal, maxOpen: 20 }, liveOrders: true } })).status, 200);
  await api('POST', '/api/strategies/sig-strike/enabled', { enabled: true });
  assert.equal((await api('POST', '/api/strategies/max-open', { max: 20 })).status, 200);
  const saved = await api('POST', '/api/strategies/strike-max', { pct: 10 });
  assert.deepEqual([saved.status, saved.body.signalStrikeMaxPct], [200, 10]);
  assert.equal((await one<{ value: string }>("SELECT value FROM settings WHERE key = 'signal_strike_max_pct'"))!.value, '10');
  await tradingService().settings.set('scheduler_enabled', '1');
  clock = TEN;
  const next = async () => { quoteBoard(); await runner.onSignal(signal()); return (await runsOf('sig-strike')).at(-1)!; };
  const runs = [await next(), await next(), await next()];
  // Only the one put on the board: full, and nothing further out -- skipped, and said why.
  assert.deepEqual(runs.map((r) => r.status), ['placed', 'placed', 'skipped'], runs.map((r) => r.detail).join(' / '));
  assert.match(runs[2]!.detail, new RegExp(`\\| the desk already has 2 open on PE ${PUT} -- at most 2 on one strike \\(10% of the 20\\), and no strike further out passes the strategy's rule`));
  assert.equal(runs[2]!.trade_id, null, 'nothing sent');
  assert.deepEqual((await api('GET', '/api/strategies')).body.busiestStrike, { symbol: `P-BTC-${PUT}-${EXPIRY}`, open: 2 });
  const { signalReasons } = await import('../../src/strategy/signal-reasons.js');
  assert.deepEqual(signalReasons('skipped', runs[2]!.detail), ['strike-max'], 'Not taken, why: under its own tab');

  const restoreStrikes = extraStrikes(3);
  try {
    // Strikes further out (and the call side's, which are not this put's): the next signal is sold one strike out, by
    // the strategy's own premium rule, and the row says it was forwarded. Then that one fills to two, and the next out.
    const fwd = await next();
    assert.equal(fwd.status, 'placed', fwd.detail);
    assert.match(fwd.detail, new RegExp(`\\| sell PE ${PUT - 200} x1 @ [\\d.]+.* · PE ${PUT} full \\(2 of 2\\): the next strike out`));
    await next();
    const two = await next();
    assert.match(two.detail, new RegExp(`\\| sell PE ${PUT - 400} x1 .* · PE ${PUT} full \\(2 of 2\\): the next strike out`), 'the one out full too: further still');
    const opened = (await tradingService().openTrades()).map((t) => t.plan.symbol);
    assert.ok(!opened.some((sym) => sym.startsWith('C-')), 'never the other side');
    assert.ok(opened.every((sym) => Number(sym.split('-')[2]) <= PUT), 'never nearer the money than the full strike');

    // Skip, on asking: at the full strike the signal is skipped, though strikes further out have room.
    assert.equal((await api('POST', '/api/strategies/strike-full', { mode: 'skip' })).body.signalStrikeFull, 'skip');
    const skipped = await next();
    assert.equal(skipped.status, 'skipped');
    assert.match(skipped.detail, new RegExp(`\\| the desk already has 2 open on PE ${PUT} -- at most 2 on one strike \\(10% of the 20\\)$`));
    assert.equal((await api('POST', '/api/strategies/strike-full', { mode: null })).body.signalStrikeFull, 'next', 'null: the default again');

    // 100% is no limit of its own: the next is placed on the first strike again.
    assert.equal((await api('POST', '/api/strategies/strike-max', { pct: 100 })).body.signalStrikeMaxPct, 100);
    const free = await next();
    assert.equal(free.status, 'placed', free.detail);
    assert.match(free.detail, new RegExp(`\\| sell PE ${PUT} x1 `));
    assert.equal((await api('POST', '/api/strategies/strike-max', { pct: null })).body.signalStrikeMaxPct, 10);
  } finally { restoreStrikes(); }
  await api('POST', '/api/strategies/max-open', { max: 0 });
  await api('POST', '/api/strategies/sig-strike/enabled', { enabled: false });
});

test('[critical] the most on one strike as a fixed number (26 Nov 2026, owner: "% and fixed"): held whatever the per cent says; back to the per cent clears it; refused whole when wrong', async () => {
  await freshDesk();
  const before = tradingService().settings.get('signal_strike_max_fixed');
  for (const bad of [0, 49, 2.5, 'ten']) {
    const r = await api('POST', '/api/strategies/strike-max', { fixed: bad });
    assert.equal(r.status, 422, String(bad));
    assert.match(r.body.problems[0], /from 1 to 48/);
  }
  assert.equal((await api('POST', '/api/strategies/strike-max', { fixed: 3, pct: 10 })).status, 422, 'both at once: refused');
  assert.equal(tradingService().settings.get('signal_strike_max_fixed'), before, 'nothing written by a refused ask');
  assert.equal((await api('GET', '/api/strategies')).body.signalStrikeFixed, null, 'none set: null, the per cent rules');

  assert.equal((await api('POST', '/api/strategies', { name: 'Sig fixed', config: { ...config, signal: { ...config.signal, maxOpen: 20 }, liveOrders: true } })).status, 200);
  await api('POST', '/api/strategies/sig-fixed/enabled', { enabled: true });
  assert.equal((await api('POST', '/api/strategies/max-open', { max: 20 })).status, 200);
  // 50% of 20 would allow ten a strike; the fixed one holds it at one.
  assert.equal((await api('POST', '/api/strategies/strike-max', { pct: 50 })).status, 200);
  const saved = await api('POST', '/api/strategies/strike-max', { fixed: 1 });
  assert.deepEqual([saved.status, saved.body.signalStrikeFixed, saved.body.signalStrikeMaxPct], [200, 1, 50], 'the per cent kept, unused');
  assert.equal((await api('GET', '/api/strategies')).body.signalStrikeFixed, 1);
  await tradingService().settings.set('scheduler_enabled', '1');
  clock = TEN;
  const next = async () => { quoteBoard(); await runner.onSignal(signal()); return (await runsOf('sig-fixed')).at(-1)!; };
  const runs = [await next(), await next()];
  assert.deepEqual(runs.map((r) => r.status), ['placed', 'skipped'], runs.map((r) => r.detail).join(' / '));
  assert.match(runs[1]!.detail, new RegExp(`\\| the desk already has 1 open on PE ${PUT} -- at most 1 on one strike \\(a fixed 1 a strike\\)`));

  // Back to the per cent: the fixed number cleared, 50% of 20 is ten, and the next is placed on the same strike.
  const back = await api('POST', '/api/strategies/strike-max', { pct: 50 });
  assert.deepEqual([back.body.signalStrikeFixed, back.body.signalStrikeMaxPct], [null, 50]);
  assert.equal(tradingService().settings.get('signal_strike_max_fixed'), '', 'cleared, not left behind');
  const again = await next();
  assert.equal(again.status, 'placed', again.detail);
  // {fixed: null}: back to the per cent as saved, the per cent untouched.
  await api('POST', '/api/strategies/strike-max', { fixed: 5 });
  const unfixed = await api('POST', '/api/strategies/strike-max', { fixed: null });
  assert.deepEqual([unfixed.body.signalStrikeFixed, unfixed.body.signalStrikeMaxPct], [null, 50]);
  assert.equal((await api('POST', '/api/strategies/strike-max', { pct: null })).body.signalStrikeMaxPct, 10);
  await api('POST', '/api/strategies/max-open', { max: 0 });
  await api('POST', '/api/strategies/sig-fixed/enabled', { enabled: false });
});

test('[critical] a group\'s own at most open: its strategies held to it over their own trades; a strategy outside it trades on (8 Nov 2026)', async () => {
  await freshDesk();
  const restoreStrikes = extraStrikes(10);
  try {
    await api('POST', '/api/strategies/max-open', { max: 0 });
    const acct = tradingService().accountId;
    const made = await api('POST', '/api/strategy-groups', { name: 'Grp lim', ...(acct === null ? {} : { accountId: acct }) });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const g = made.body.group.id as string;
    const each = { ...config, signal: { ...config.signal, maxOpen: 10 }, liveOrders: true };
    for (const [name, groupId] of [['Sig grp a', g], ['Sig grp b', g], ['Sig grp c', null]] as const) {
      const r = await api('POST', '/api/strategies', { name, config: each, ...(groupId ? { groupId } : {}) });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      await api('POST', `/api/strategies/${name.toLowerCase().replace(/ /g, '-')}/enabled`, { enabled: true });
    }
    await tradingService().settings.set('scheduler_enabled', '1');
    clock = TEN;
    const own = await api('POST', '/api/strategies/max-open', { max: 1, groupId: g });
    assert.deepEqual([own.status, own.body.group.own.maxOpen], [200, 1]);

    quoteBoard();
    await runner.onSignal(signal());
    const last = async (id: string) => (await runsOf(id)).at(-1)!;
    const [a, b, c] = [await last('sig-grp-a'), await last('sig-grp-b'), await last('sig-grp-c')];
    assert.equal(a.status, 'placed', a.detail);
    assert.equal(b.status, 'skipped', b.detail);
    assert.equal(b.detail.split(' | ')[1], 'the group Grp lim already has 1 open -- at most 1 at once in the group');
    assert.equal(c.status, 'placed', `outside the group: not held by it -- ${c.detail}`);
    const listed = (await api('GET', '/api/strategies')).body.groups.find((x: { id: string }) => x.id === g);
    assert.deepEqual(listed.openNow, { all: 1, CE: 0, PE: 1 }, 'the group counts its own: the long signal sold a put');

    // Back to the account's: the group's second strategy takes the next signal.
    await api('POST', '/api/strategies/max-open', { max: null, groupId: g });
    quoteBoard();
    await runner.onSignal(signal());
    assert.equal((await last('sig-grp-b')).status, 'placed', (await last('sig-grp-b')).detail);
  } finally {
    restoreStrikes();
    for (const id of ['sig-grp-a', 'sig-grp-b', 'sig-grp-c']) await api('POST', `/api/strategies/${id}/enabled`, { enabled: false });
  }
});

// ------------------------------------------------------------ swap on every signal (20 Nov 2026)

test('[critical] swap on every signal: under the cap, a sale that has kept 90% is bought back and the signal sold -- under 90%, the signal is sold as ever and nothing bought back', async () => {
  await freshDesk();
  const restoreStrikes = extraStrikes(4);
  try {
    const each = { ...config, signal: { ...config.signal, maxOpen: 10 }, liveOrders: true };
    assert.equal((await api('POST', '/api/strategies', { name: 'Sig every', config: each })).status, 200);
    await api('POST', '/api/strategies/sig-every/enabled', { enabled: true });
    await tradingService().settings.set('scheduler_enabled', '1');
    clock = TEN;
    assert.equal((await api('POST', '/api/strategies/max-open', { max: 10 })).status, 200);
    // Off unless set.
    assert.deepEqual((await api('GET', '/api/strategies')).body.signalSwap, { on: false, pct: 90, perMin: 20, sessions: [{ from: '07:00', to: '17:29', pct: 90 }] });
    assert.equal((await api('POST', '/api/strategies/signal-swap', { swap: { on: true, pct: 100 } })).status, 422);
    const saved = await api('POST', '/api/strategies/signal-swap', { swap: { on: true, pct: 90, perMin: 20 } });
    assert.deepEqual([saved.status, saved.body.signalSwap], [200, { on: true, pct: 90, perMin: 20, sessions: [{ from: '07:00', to: '17:29', pct: 90 }] }]);
    assert.deepEqual((await api('GET', '/api/strategies')).body.signalSwap, { on: true, pct: 90, perMin: 20, sessions: [{ from: '07:00', to: '17:29', pct: 90 }] });

    // The first sale: nothing open to swap, sold as ever.
    quoteBoard();
    await runner.onSignal(signal());
    const first = (await runsOf('sig-every')).at(-1)!;
    assert.equal(first.status, 'placed', first.detail);
    assert.doesNotMatch(first.detail, /swapped/);
    const sold = await until(
      () => one<{ position: number; symbol: string; state: any }>('SELECT position, symbol, state FROM trades WHERE trade_id = $1', [first.trade_id]),
      (t) => t?.position === -1, 'the first sale filled');
    const soldAt = sold!.state.entryAvgPrice as number;

    // It has kept 85% (under 90): the next signal is sold as ever -- two open now -- and the first is left alone.
    quoteBoard();
    paper().setQuote({ symbol: sold!.symbol, bid: soldAt * 0.14, ask: soldAt * 0.15, bidSize: 5_000, askSize: 5_000, mark: soldAt * 0.145, ts: Date.now() });
    await runner.onSignal(signal());
    const second = (await runsOf('sig-every')).at(-1)!;
    assert.equal(second.status, 'placed', second.detail);
    assert.doesNotMatch(second.detail, /swapped/, 'nothing at 90%: sold directly');
    assert.equal((await one<{ position: number }>('SELECT position FROM trades WHERE trade_id = $1', [first.trade_id]))!.position, -1, 'not bought back');
    await until(() => one<{ position: number }>('SELECT position FROM trades WHERE trade_id = $1', [second.trade_id]), (t) => t?.position === -1, 'the second sale filled');

    // Now the first has kept 92%: the next signal buys it back first, then is sold -- one out, one in.
    quoteBoard();
    paper().setQuote({ symbol: sold!.symbol, bid: soldAt * 0.07, ask: soldAt * 0.08, bidSize: 5_000, askSize: 5_000, mark: soldAt * 0.075, ts: Date.now() });
    await runner.onSignal(signal());
    const third = (await runsOf('sig-every')).at(-1)!;
    assert.equal(third.status, 'placed', third.detail);
    assert.match(third.detail, new RegExp(`swapped: bought back ${sold!.symbol} sold @ ${soldAt} \\(92% kept\\)`));
    const out = await until(
      () => one<{ position: number; state: any }>('SELECT position, state FROM trades WHERE trade_id = $1', [first.trade_id]),
      (t) => t?.position === 0, 'the 92% sale bought back');
    assert.match(JSON.stringify(out!.state), /swap on every signal/, 'the close says why');
    assert.equal((await one<{ position: number }>('SELECT position FROM trades WHERE trade_id = $1', [second.trade_id]))!.position, -1, 'the 85% one stays');

    // Switched off: a sale far past 90% stays, and the signal is sold as ever.
    assert.deepEqual((await api('POST', '/api/strategies/signal-swap', { swap: null })).body.signalSwap, { on: false, pct: 90, perMin: 20, sessions: [{ from: '07:00', to: '17:29', pct: 90 }] });
    quoteBoard();
    paper().setQuote({ symbol: sold!.symbol, bid: 0.1, ask: 0.2, bidSize: 5_000, askSize: 5_000, mark: 0.15, ts: Date.now() });
    await runner.onSignal(signal());
    const fourth = (await runsOf('sig-every')).at(-1)!;
    assert.equal(fourth.status, 'placed', fourth.detail);
    assert.doesNotMatch(fourth.detail, /swapped/);
    assert.equal((await one<{ position: number }>('SELECT position FROM trades WHERE trade_id = $1', [second.trade_id]))!.position, -1, 'off: nothing bought back');
  } finally {
    restoreStrikes();
    await api('POST', '/api/strategies/signal-swap', { swap: null });
    await api('POST', '/api/strategies/max-open', { max: null });
    await api('POST', '/api/strategies/sig-every/enabled', { enabled: false });
  }
});

test('[critical] swap on every signal by time rows: the row this minute is in sets the share; no row, no swap (30 Nov 2026)', async () => {
  await freshDesk();
  const restoreStrikes = extraStrikes(4);
  try {
    const each = { ...config, signal: { ...config.signal, maxOpen: 10 }, liveOrders: true };
    assert.equal((await api('POST', '/api/strategies', { name: 'Sig rows', config: each })).status, 200);
    await api('POST', '/api/strategies/sig-rows/enabled', { enabled: true });
    await tradingService().settings.set('scheduler_enabled', '1');
    clock = TEN; // 10:00 IST
    assert.equal((await api('POST', '/api/strategies/max-open', { max: 10 })).status, 200);
    // Overlapping rows are refused; rows that leave 10:00 uncovered are saved, kept in time order, `pct` the first row's.
    const bad = await api('POST', '/api/strategies/signal-swap', { swap: { on: true, sessions: [{ from: '07:00', to: '10:00', pct: 80 }, { from: '09:30', to: '11:00', pct: 79 }] } });
    assert.equal(bad.status, 422);
    assert.match(bad.body.error, /overlap/);
    const gap = await api('POST', '/api/strategies/signal-swap', { swap: { on: true, perMin: 20, sessions: [{ from: '12:00', to: '17:29', pct: 80 }, { from: '07:00', to: '09:30', pct: 80 }] } });
    assert.deepEqual([gap.status, gap.body.signalSwap], [200, { on: true, pct: 80, perMin: 20, sessions: [{ from: '07:00', to: '09:30', pct: 80 }, { from: '12:00', to: '17:29', pct: 80 }] }]);

    quoteBoard();
    await runner.onSignal(signal());
    const first = (await runsOf('sig-rows')).at(-1)!;
    assert.equal(first.status, 'placed', first.detail);
    const sold = await until(
      () => one<{ position: number; symbol: string; state: any }>('SELECT position, symbol, state FROM trades WHERE trade_id = $1', [first.trade_id]),
      (t) => t?.position === -1, 'the first sale filled');
    const soldAt = sold!.state.entryAvgPrice as number;

    // Kept 85%, past 80 -- but no row covers 10:00: sold as ever, the first left alone.
    quoteBoard();
    paper().setQuote({ symbol: sold!.symbol, bid: soldAt * 0.14, ask: soldAt * 0.15, bidSize: 5_000, askSize: 5_000, mark: soldAt * 0.145, ts: Date.now() });
    await runner.onSignal(signal());
    const second = (await runsOf('sig-rows')).at(-1)!;
    assert.equal(second.status, 'placed', second.detail);
    assert.doesNotMatch(second.detail, /swapped/, 'no row at 10:00: no swap');
    assert.equal((await one<{ position: number }>('SELECT position FROM trades WHERE trade_id = $1', [first.trade_id]))!.position, -1, 'not bought back');
    await until(() => one<{ position: number }>('SELECT position FROM trades WHERE trade_id = $1', [second.trade_id]), (t) => t?.position === -1, 'the second sale filled');

    // A row over 10:00 at 80%: the 85% sale is bought back first, then the signal sold.
    assert.equal((await api('POST', '/api/strategies/signal-swap', { swap: { on: true, perMin: 20, sessions: [{ from: '07:00', to: '09:30', pct: 95 }, { from: '09:30', to: '17:29', pct: 80 }] } })).status, 200);
    quoteBoard();
    paper().setQuote({ symbol: sold!.symbol, bid: soldAt * 0.14, ask: soldAt * 0.15, bidSize: 5_000, askSize: 5_000, mark: soldAt * 0.145, ts: Date.now() });
    await runner.onSignal(signal());
    const third = (await runsOf('sig-rows')).at(-1)!;
    assert.equal(third.status, 'placed', third.detail);
    assert.match(third.detail, /swapped: bought back .* \(85% kept\)/, 'the 09:30-17:29 row (80%) is the one in force at 10:00');
  } finally {
    restoreStrikes();
    await api('POST', '/api/strategies/signal-swap', { swap: null });
    await api('POST', '/api/strategies/max-open', { max: null });
    await api('POST', '/api/strategies/sig-rows/enabled', { enabled: false });
  }
});

test('swap on every signal is set per account: a group\'s own is refused, and it never touches another account', async () => {
  const g = await api('POST', '/api/strategy-groups', { name: 'Every swap group' });
  const gid = g.body.group?.id ?? g.body.id;
  const r = await api('POST', '/api/strategies/signal-swap', { swap: { on: true }, groupId: gid });
  assert.equal(r.status, 422);
  assert.match(r.body.error, /per account, not per group/);
});

test('[critical] with the account\'s Delta quota at 70% or more, no swap is made: at the cap the signal is skipped, under it sold as ever -- nothing bought back (20 Nov 2026)', async () => {
  const { SWAP_QUOTA_PCT } = await import('../../src/strategy/runner.js');
  await freshDesk();
  const restoreStrikes = extraStrikes(4);
  const svc = tradingService() as unknown as { quotaUsedPct: () => number };
  const realQuota = svc.quotaUsedPct;
  try {
    const each = { ...config, signal: { ...config.signal, maxOpen: 10 }, liveOrders: true };
    assert.equal((await api('POST', '/api/strategies', { name: 'Sig quota', config: each })).status, 200);
    await api('POST', '/api/strategies/sig-quota/enabled', { enabled: true });
    await tradingService().settings.set('scheduler_enabled', '1');
    clock = TEN;
    assert.equal((await api('POST', '/api/strategies/max-open', { max: 10 })).status, 200);
    await api('POST', '/api/strategies/signal-swap', { swap: { on: true, pct: 90, perMin: 20 } });

    quoteBoard();
    await runner.onSignal(signal());
    const first = (await runsOf('sig-quota')).at(-1)!;
    assert.equal(first.status, 'placed', first.detail);
    const sold = await until(
      () => one<{ position: number; symbol: string; state: any }>('SELECT position, symbol, state FROM trades WHERE trade_id = $1', [first.trade_id]),
      (t) => t?.position === -1, 'the first sale filled');
    const soldAt = sold!.state.entryAvgPrice as number;

    // Kept 95%, far past 90 -- but the login is busy: sold as ever, and the sale is left alone.
    svc.quotaUsedPct = () => SWAP_QUOTA_PCT + 5;
    quoteBoard();
    paper().setQuote({ symbol: sold!.symbol, bid: soldAt * 0.04, ask: soldAt * 0.05, bidSize: 5_000, askSize: 5_000, mark: soldAt * 0.045, ts: Date.now() });
    await runner.onSignal(signal());
    const second = (await runsOf('sig-quota')).at(-1)!;
    assert.equal(second.status, 'placed', second.detail);
    assert.match(second.detail, /not swapped: Delta's quota for this account is at 75%/);
    assert.equal((await one<{ position: number }>('SELECT position FROM trades WHERE trade_id = $1', [first.trade_id]))!.position, -1, 'not bought back');

    // At the cap, the same: the signal skipped with the reason, nothing bought back.
    await api('POST', '/api/strategies/signal-swap', { swap: null });
    assert.equal((await api('POST', '/api/strategies/max-open', { max: 2 })).status, 200);
    await api('POST', '/api/strategies/cap-swap', { swap: { on: true, pct: 70, perMin: 20 } });
    await until(() => one<{ position: number }>('SELECT position FROM trades WHERE trade_id = $1', [second.trade_id]), (t) => t?.position === -1, 'the second sale filled');
    quoteBoard();
    paper().setQuote({ symbol: sold!.symbol, bid: soldAt * 0.04, ask: soldAt * 0.05, bidSize: 5_000, askSize: 5_000, mark: soldAt * 0.045, ts: Date.now() });
    await runner.onSignal(signal());
    const third = (await runsOf('sig-quota')).at(-1)!;
    assert.equal(third.status, 'skipped', third.detail);
    assert.match(third.detail, /quota for this account is at 75% \(no swap at 70% or more\): nothing bought back to make room/);
    assert.equal((await one<{ position: number }>('SELECT position FROM trades WHERE trade_id = $1', [first.trade_id]))!.position, -1, 'not bought back at the cap either');

    // The login quiet again: the swap is made as ever.
    svc.quotaUsedPct = () => 10;
    quoteBoard();
    paper().setQuote({ symbol: sold!.symbol, bid: soldAt * 0.04, ask: soldAt * 0.05, bidSize: 5_000, askSize: 5_000, mark: soldAt * 0.045, ts: Date.now() });
    await runner.onSignal(signal());
    const fourth = (await runsOf('sig-quota')).at(-1)!;
    assert.equal(fourth.status, 'placed', fourth.detail);
    assert.match(fourth.detail, /made room: bought back/);
  } finally {
    svc.quotaUsedPct = realQuota;
    restoreStrikes();
    await api('POST', '/api/strategies/signal-swap', { swap: null });
    await api('POST', '/api/strategies/cap-swap', { swap: null });
    await api('POST', '/api/strategies/max-open', { max: null });
    await api('POST', '/api/strategies/sig-quota/enabled', { enabled: false });
  }
});

// ------------------------------------------------------------ making room at the cap (16 Nov 2026)

test('[critical] at the cap with "make room" on: the sale that has kept 70% is bought back and the signal sold in its place -- below 70%, skipped as ever', async () => {
  await freshDesk();
  const restoreStrikes = extraStrikes(3);
  try {
    const each = { ...config, signal: { ...config.signal, maxOpen: 10 }, liveOrders: true };
    assert.equal((await api('POST', '/api/strategies', { name: 'Sig swap', config: each })).status, 200);
    await api('POST', '/api/strategies/sig-swap/enabled', { enabled: true });
    await tradingService().settings.set('scheduler_enabled', '1');
    clock = TEN;
    assert.equal((await api('POST', '/api/strategies/max-open', { max: 1 })).status, 200);
    const bad = await api('POST', '/api/strategies/cap-swap', { swap: { on: true, pct: 99 } });
    assert.equal(bad.status, 422);
    const saved = await api('POST', '/api/strategies/cap-swap', { swap: { on: true, pct: 70, perMin: 20 } });
    assert.deepEqual([saved.status, saved.body.signalCapSwap], [200, { on: true, pct: 70, perMin: 20 }]);
    assert.deepEqual((await api('GET', '/api/strategies')).body.signalCapSwap, { on: true, pct: 70, perMin: 20 });

    // One sale fills the only place, and is sold at 18.
    quoteBoard();
    await runner.onSignal(signal());
    const first = (await runsOf('sig-swap')).at(-1)!;
    assert.equal(first.status, 'placed', first.detail);
    const sold = await until(
      () => one<{ position: number; symbol: string; state: any }>('SELECT position, symbol, state FROM trades WHERE trade_id = $1', [first.trade_id]),
      (t) => t?.position === -1, 'the first sale filled');
    const soldAt = sold!.state.entryAvgPrice as number;

    // It has kept only 42%: the next signal is skipped as ever, and the sale is left alone.
    quoteBoard();
    paper().setQuote({ symbol: sold!.symbol, bid: 10, ask: 10.5, bidSize: 5_000, askSize: 5_000, mark: 10.2, ts: Date.now() });
    await runner.onSignal(signal());
    const held = (await runsOf('sig-swap')).at(-1)!;
    assert.equal(held.status, 'skipped', held.detail);
    // With a cap of one, the put side's own limit is full too: only a put may make room.
    assert.match(held.detail, /at most 1 at once across all; the desk already has 1 PE open -- at most 1 PE at once \(100% of the 1\) -- no open PE sale has kept 70% of its premium to make room/);
    assert.equal((await one<{ position: number }>('SELECT position FROM trades WHERE trade_id = $1', [first.trade_id]))!.position, -1, 'not bought back');

    // Now it has kept 75% (an ask of 4.5 against 18): it is bought back, and the signal is sold in its place.
    quoteBoard();
    paper().setQuote({ symbol: sold!.symbol, bid: 4, ask: soldAt * 0.25, bidSize: 5_000, askSize: 5_000, mark: 4.2, ts: Date.now() });
    await runner.onSignal(signal());
    const swapped = (await runsOf('sig-swap')).at(-1)!;
    assert.equal(swapped.status, 'placed', swapped.detail);
    assert.match(swapped.detail, new RegExp(`made room: bought back ${sold!.symbol} sold @ ${soldAt} \\(75% kept\\)`));
    assert.notEqual(swapped.trade_id, first.trade_id);
    const out = await until(
      () => one<{ position: number; phase: string; state: any }>('SELECT position, phase, state FROM trades WHERE trade_id = $1', [first.trade_id]),
      (t) => t?.position === 0, 'the sale bought back');
    assert.match(JSON.stringify(out!.state), /make room at the cap/, 'the close says why');
  } finally {
    restoreStrikes();
    await api('POST', '/api/strategies/cap-swap', { swap: null });
    await api('POST', '/api/strategies/max-open', { max: null });
    await api('POST', '/api/strategies/sig-swap/enabled', { enabled: false });
  }
});

/**
 * The swap, held to everything else (owner, 16 Nov 2026: "2 lot exit ku 2 lot entry edukuma, strategy form condition follow
 * pannuma"). One strategy per case, on a fresh desk, with "at most open" and "make room" set for the case.
 */
async function swapCase(name: string, own: Record<string, unknown>, cap: number, swap: { on: boolean; pct: number; perMin: number }) {
  await freshDesk();
  const id = name.toLowerCase().replace(/ /g, '-');
  const r = await api('POST', '/api/strategies', { name, config: { ...config, signal: { ...config.signal, maxOpen: 10 }, liveOrders: true, ...own } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await api('POST', `/api/strategies/${id}/enabled`, { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
  clock = TEN;
  assert.equal((await api('POST', '/api/strategies/max-open', { max: cap })).status, 200);
  assert.equal((await api('POST', '/api/strategies/cap-swap', { swap })).status, 200);
  const last = async () => (await runsOf(id)).at(-1)!;
  const trade = (tid: string | null) => one<{ position: number; symbol: string; plan: any; state: any }>('SELECT position, symbol, plan, state FROM trades WHERE trade_id = $1', [tid]);
  const filled = async (tid: string | null, size: number) => until(() => trade(tid), (t) => t?.position === -size, `${tid} filled ${size}`);
  const keep = (symbol: string, soldAt: number, kept: number) =>
    paper().setQuote({ symbol, bid: soldAt * (1 - kept) - 0.2, ask: soldAt * (1 - kept), bidSize: 5_000, askSize: 5_000, mark: soldAt * (1 - kept), ts: Date.now() });
  const done = async () => {
    await api('POST', '/api/strategies/cap-swap', { swap: null });
    await api('POST', '/api/strategies/max-open', { max: null });
    await api('POST', '/api/strategies/side-max', { side: 'CE', pct: null });
    await api('POST', '/api/strategies/side-max', { side: 'PE', pct: null });
    await api('POST', `/api/strategies/${id}/enabled`, { enabled: false });
  };
  return { id, last, trade, filled, keep, done };
}
const SHORT = { dir: 'short' as const, plan: { entryLo: 85_000, entryHi: 85_050, stop: 85_400, tp1: 84_500, tp2: null, tp3: null, tpWhy: [], rr: 1.25 } };

test('[critical] a burst sale is never bought back to make way: 75% kept, neither "make room at the cap" nor "swap on every signal" takes it -- the same trade as an ordinary sale is taken (17 Dec 2026)', async () => {
  const c = await swapCase('Sig burst kept', {}, 1, { on: true, pct: 70, perMin: 20 });
  const restoreStrikes = extraStrikes(3);
  // As the burst sell writes it: its own exits, so its own origin (trading/burst-sell.ts).
  const origin = (tid: string, o: string) => query(`UPDATE trades SET plan = jsonb_set(plan, '{origin}', to_jsonb($2::text)) WHERE trade_id = $1`, [tid, o]);
  try {
    quoteBoard();
    await runner.onSignal(signal());
    const first = await c.last();
    assert.equal(first.status, 'placed', first.detail);
    const sold = (await c.filled(first.trade_id, 1))!;
    const was = sold.plan.origin as string;
    const soldAt = sold.state.entryAvgPrice as number;

    // At the cap, "make room" on: skipped, and the burst sale stays.
    await origin(first.trade_id!, 'burst-sell');
    quoteBoard(); c.keep(sold.symbol, soldAt, 0.75);
    await runner.onSignal(signal());
    const held = await c.last();
    assert.equal(held.status, 'skipped', held.detail);
    assert.match(held.detail, /no open PE sale has kept 70% of its premium to make room/);
    assert.equal((await c.trade(first.trade_id))!.position, -1, 'the burst sale stays');

    // Under the cap, "swap on every signal" on: the signal is sold, and the burst sale stays.
    assert.equal((await api('POST', '/api/strategies/max-open', { max: 10 })).status, 200);
    assert.equal((await api('POST', '/api/strategies/signal-swap', { swap: { on: true, pct: 70, perMin: 20 } })).status, 200);
    await origin(first.trade_id!, 'burst-sell');
    quoteBoard(); c.keep(sold.symbol, soldAt, 0.75);
    await runner.onSignal(signal());
    const second = await c.last();
    assert.equal(second.status, 'placed', second.detail);
    assert.doesNotMatch(second.detail, /swapped/);
    assert.equal((await c.trade(first.trade_id))!.position, -1, 'the burst sale stays');
    await c.filled(second.trade_id, 1);

    // The same trade as an ordinary sale is bought back: it was its origin that kept it.
    await origin(first.trade_id!, was);
    quoteBoard(); c.keep(sold.symbol, soldAt, 0.75);
    await runner.onSignal(signal());
    const third = await c.last();
    assert.equal(third.status, 'placed', third.detail);
    assert.match(third.detail, /swapped: bought back/);
    await until(() => c.trade(first.trade_id), (t) => t?.position === 0, 'the ordinary sale bought back');
  } finally {
    restoreStrikes();
    await api('POST', '/api/strategies/signal-swap', { swap: null });
    await c.done();
  }
});

test('[critical] swap, 2 lots: both lots of the old sale are bought back, and the new signal is sold at the strategy\'s 2 lots', async () => {
  const restoreStrikes = extraStrikes(3);
  const c = await swapCase('Sig swap two', { lots: 2 }, 1, { on: true, pct: 70, perMin: 20 });
  try {
    quoteBoard();
    await runner.onSignal(signal());
    const first = await c.last();
    assert.equal(first.status, 'placed', first.detail);
    const sold = await c.filled(first.trade_id, 2);
    quoteBoard();
    c.keep(sold!.symbol, sold!.state.entryAvgPrice, 0.75);
    await runner.onSignal(signal());
    const next = await c.last();
    assert.equal(next.status, 'placed', next.detail);
    assert.match(next.detail, /x2 @ .* made room: bought back .* \(75% kept\)/, 'sold at 2 lots, room made');
    await until(() => c.trade(first.trade_id), (t) => t?.position === 0, 'both lots of the old sale bought back');
    const fresh = await c.trade(next.trade_id);
    assert.equal(fresh!.plan.lots, 2, 'the new sale is the strategy\'s 2 lots');
  } finally { restoreStrikes(); await c.done(); }
});

test('[critical] swap follows the strategy\'s own rules: inside its no-entry window, or below its premium floor, nothing is bought back', async () => {
  const restoreStrikes = extraStrikes(3);
  // A no-entry window from 10:05: the first sale goes at 10:00, the next signal comes at 10:10.
  const c = await swapCase('Sig swap rules', { noEntry: { on: true, windows: [{ from: '10:05', to: '10:30' }] } }, 1, { on: true, pct: 70, perMin: 20 });
  try {
    quoteBoard();
    await runner.onSignal(signal());
    const first = await c.last();
    assert.equal(first.status, 'placed', first.detail);
    const sold = await c.filled(first.trade_id, 1);
    quoteBoard();
    c.keep(sold!.symbol, sold!.state.entryAvgPrice, 0.9);
    clock = TEN + 10 * 60_000;
    await runner.onSignal(signal());
    const held = await c.last();
    assert.equal(held.status, 'skipped', held.detail);
    assert.match(held.detail, /inside the no-entry window/);
    assert.equal((await c.trade(first.trade_id))!.position, -1, 'no-entry window: the open sale is left alone');

    // Out of the window, but the premium floor of the strategy (25) is over every bid on the board: refused, nothing bought back.
    clock = TEN + 40 * 60_000;
    const row = await one<{ config: any }>('SELECT config FROM strategies WHERE id = $1', [c.id]);
    assert.equal((await api('POST', '/api/strategies', { id: c.id, name: 'Sig swap rules', config: { ...row!.config, minPremiumUsd: 25 } })).status, 200);
    quoteBoard();
    c.keep(sold!.symbol, sold!.state.entryAvgPrice, 0.9);
    await runner.onSignal(signal());
    const floor = await c.last();
    assert.notEqual(floor.status, 'placed', floor.detail);
    assert.doesNotMatch(floor.detail, /made room/);
    assert.equal((await c.trade(first.trade_id))!.position, -1, 'a signal its own rules refuse never costs a trade');
  } finally { restoreStrikes(); clock = TEN; await c.done(); }
});

test('[critical] swap at most N a minute: the next signal past the limit is skipped, the sale left alone', async () => {
  const restoreStrikes = extraStrikes(4);
  const c = await swapCase('Sig swap rate', {}, 2, { on: true, pct: 70, perMin: 1 });
  // A minute of its own: the runner keeps the swaps it made, and the cases before made theirs at 10:00.
  clock = TEN + 3 * 3_600_000;
  try {
    const sold: { tid: string; symbol: string; at: number }[] = [];
    for (let i = 0; i < 2; i++) {
      quoteBoard();
      await runner.onSignal(signal());
      const r = await c.last();
      assert.equal(r.status, 'placed', r.detail);
      const t = await c.filled(r.trade_id, 1);
      sold.push({ tid: r.trade_id!, symbol: t!.symbol, at: t!.state.entryAvgPrice });
    }
    quoteBoard();
    for (const s of sold) c.keep(s.symbol, s.at, 0.8);
    await runner.onSignal(signal());
    assert.match((await c.last()).detail, /made room: bought back/, 'the first swap of the minute');
    quoteBoard();
    for (const s of sold) c.keep(s.symbol, s.at, 0.8);
    await runner.onSignal(signal());
    const second = await c.last();
    assert.equal(second.status, 'skipped', second.detail);
    assert.match(second.detail, /1 sales already bought back this minute to make room/);
    // A minute on, it may again.
    clock += 61_000;
    quoteBoard();
    for (const s of sold) c.keep(s.symbol, s.at, 0.8);
    await runner.onSignal(signal());
    assert.match((await c.last()).detail, /made room: bought back/, 'the next minute');
  } finally { restoreStrikes(); clock = TEN; await c.done(); }
});

test('[critical] swap at a side\'s own limit: only a sale on that side is bought back, though the other side has kept more', async () => {
  const restoreStrikes = extraStrikes(3);
  const c = await swapCase('Sig swap side', {}, 2, { on: true, pct: 70, perMin: 20 });
  try {
    assert.equal((await api('POST', '/api/strategies/side-max', { side: 'CE', pct: 50 })).status, 200);
    assert.equal((await api('POST', '/api/strategies/side-max', { side: 'PE', pct: 50 })).status, 200);
    quoteBoard();
    await runner.onSignal(signal());                 // BUY: sells a put
    const put = await c.last();
    assert.equal(put.status, 'placed', put.detail);
    const p = await c.filled(put.trade_id, 1);
    quoteBoard();
    await runner.onSignal(signal(SHORT));            // SELL: sells a call
    const call = await c.last();
    assert.equal(call.status, 'placed', call.detail);
    const k = await c.filled(call.trade_id, 1);
    quoteBoard();
    c.keep(p!.symbol, p!.state.entryAvgPrice, 0.9);  // the put has kept the most
    c.keep(k!.symbol, k!.state.entryAvgPrice, 0.75);
    await runner.onSignal(signal(SHORT));            // another call: the CE side is full
    const swapped = await c.last();
    assert.equal(swapped.status, 'placed', swapped.detail);
    assert.match(swapped.detail, new RegExp(`made room: bought back ${k!.symbol} .*\\(75% kept\\)`));
    await until(() => c.trade(call.trade_id), (t) => t?.position === 0, 'the call bought back');
    assert.equal((await c.trade(put.trade_id))!.position, -1, 'the put, on the other side, left alone');
  } finally { restoreStrikes(); await c.done(); }
});

test('swap with live orders off: skipped as ever, nothing bought back', async () => {
  const restoreStrikes = extraStrikes(3);
  const c = await swapCase('Sig swap paper', {}, 1, { on: true, pct: 70, perMin: 20 });
  try {
    quoteBoard();
    await runner.onSignal(signal());
    const first = await c.last();
    const sold = await c.filled(first.trade_id, 1);
    const row = await one<{ config: any }>('SELECT config FROM strategies WHERE id = $1', [c.id]);
    assert.equal((await api('POST', '/api/strategies', { id: c.id, name: 'Sig swap paper', config: { ...row!.config, liveOrders: false } })).status, 200);
    quoteBoard();
    c.keep(sold!.symbol, sold!.state.entryAvgPrice, 0.9);
    await runner.onSignal(signal());
    const held = await c.last();
    assert.equal(held.status, 'skipped', held.detail);
    assert.equal((await c.trade(first.trade_id))!.position, -1);
  } finally { restoreStrikes(); await c.done(); }
});

test('[critical] the distance skip (7 Dec 2026, "csc"): a sale is not made while its own side sits at or over the session\'s line from BTC -- the other side still sells; off, it sells as ever', async () => {
  await freshDesk();
  const { optionSnapshotsSchema } = await import('../../src/market/option-snapshots.js');
  const { resetDistanceCacheForTest } = await import('../../src/strategy/distance-delta.js');
  const { DISTANCE_SKIP_DEFAULT } = await import('../../src/strategy/distance-skip.js');
  await optionSnapshotsSchema();
  // The minute record at 10:00 (line 3.5%), BTC 85,000, tomorrow's expiry: the put's 0.14 strike at 81,200 (4.47% out),
  // the call's at 87,100 (2.47%).
  const t = new Date(TEN + 86_400_000 + 330 * 60_000);
  const exp = `${String(t.getUTCDate()).padStart(2, '0')}${String(t.getUTCMonth() + 1).padStart(2, '0')}${String(t.getUTCFullYear()).slice(2)}`;
  const at = Math.floor(TEN / 60_000) * 60_000;
  for (const [cp, strike, delta] of [['P', 81_300, -0.16], ['P', 81_100, -0.12], ['C', 87_000, 0.16], ['C', 87_200, 0.12]] as const) {
    await query(`INSERT INTO option_snapshots_1m (at, symbol, expiry, cp, strike, spot, mark, bid, ask, delta) VALUES ($1, $2, $3, $4, $5, 85000, 10, 9, 11, $6)`,
      [at, `${cp}-BTC-${strike}-${exp}`, exp, cp, strike, delta]);
  }
  const id = 'sig-dskip';
  assert.equal((await api('POST', '/api/strategies', { id, name: 'Sig dskip', config: { ...config, signal: { ...config.signal, maxOpen: 5 } } })).status, 200);
  await api('POST', `/api/strategies/${id}/enabled`, { enabled: true });
  await tradingService().settings.set('scheduler_enabled', '1');
  clock = TEN;
  try {
    // The screen's reading (the real clock's minute), the rule still off: each side, the session and what it would do.
    resetDistanceCacheForTest();
    const before = await api('GET', '/api/desk/distance-skip');
    assert.deepEqual(before.body.setting, DISTANCE_SKIP_DEFAULT);
    assert.deepEqual(Object.keys(before.body.reading).sort(), ['at', 'ce', 'pe', 'row', 'skipCe', 'skipPe']);
    // Refused in words; then on with the replay's lines.
    const bad = await api('POST', '/api/desk/distance-skip', { ...DISTANCE_SKIP_DEFAULT, on: true, rows: [{ from: '07:00', to: null, atLeast: 99 }] });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /0.5% to 10%/);
    assert.equal((await api('POST', '/api/desk/distance-skip', { ...DISTANCE_SKIP_DEFAULT, on: true })).status, 200);
    // A BUY sells the put: 4.47% at or over 3.5% -- skipped, said why, under its own tab.
    quoteBoard();
    await runner.onSignal(signal());
    const put = (await runsOf(id)).at(-1)!;
    assert.equal(put.status, 'skipped', put.detail);
    assert.match(put.detail, /distance skip: the PE 0.14 delta strike is 4.4\d% from BTC, at or over 3.5% \(10:00–13:00\)/);
    assert.deepEqual(signalReasons('skipped', put.detail), ['distance-skip']);
    // A SELL sells the call: 2.47%, under the line -- sold as ever.
    await runner.onSignal(signal({ dir: 'short', plan: { entryLo: 85_000, entryHi: 85_050, stop: 85_400, tp1: 84_500, tp2: 84_100, tp3: null, tpWhy: [], rr: 1.25 } }));
    const call = (await runsOf(id)).at(-1)!;
    assert.notEqual(call.status, 'skipped', call.detail);
    assert.doesNotMatch(call.detail, /distance skip/);
    assert.equal((await api('GET', '/api/desk/distance-skip')).body.setting.on, true);
    // The too-close line (13 Dec 2026): 10:00–13:00 under 3% -- the call at 2.47% is now too near BTC: skipped, said why.
    const near = { ...DISTANCE_SKIP_DEFAULT, on: true, rows: DISTANCE_SKIP_DEFAULT.rows.map((r) => (r.from === '10:00' ? { ...r, under: 3 } : r)) };
    assert.equal((await api('POST', '/api/desk/distance-skip', { ...near, rows: [{ from: '07:00', to: null, atLeast: 2, under: 2.5 }] })).status, 400, 'under the too-far line');
    assert.equal((await api('POST', '/api/desk/distance-skip', near)).status, 200);
    assert.deepEqual((await api('GET', '/api/desk/distance-skip')).body.setting, near);
    await runner.onSignal(signal({ dir: 'short', plan: { entryLo: 85_000, entryHi: 85_050, stop: 85_400, tp1: 84_500, tp2: 84_100, tp3: null, tpWhy: [], rr: 1.25 } }));
    const close = (await runsOf(id)).at(-1)!;
    assert.equal(close.status, 'skipped', close.detail);
    assert.match(close.detail, /distance skip: the CE 0.14 delta strike is 2.4\d% from BTC, under 3% \(10:00–13:00\) -- too close to sell now/);
    assert.deepEqual(signalReasons('skipped', close.detail), ['distance-skip']);
    // Off: the put sells again.
    assert.equal((await api('POST', '/api/desk/distance-skip', DISTANCE_SKIP_DEFAULT)).status, 200);
    await runner.onSignal(signal());
    const again = (await runsOf(id)).at(-1)!;
    assert.notEqual(again.status, 'skipped', again.detail);
  } finally {
    await api('POST', '/api/desk/distance-skip', DISTANCE_SKIP_DEFAULT);
    await query('DELETE FROM option_snapshots_1m WHERE at = $1', [at]);
    resetDistanceCacheForTest();
    await api('POST', `/api/strategies/${id}/enabled`, { enabled: false });
    await query('DELETE FROM strategy_signal_runs WHERE strategy_id = $1', [id]);
  }
});
test('[critical] the burst buy (15 Dec 2026): off until set, paper or live, its exit rows checked, kept once for the whole desk; the screen reads the setting, the hits now, and every account\'s buys with their totals', async () => {
  await freshAccount();
  await query('DELETE FROM burst_buys').catch(() => undefined);
  const { BURST_BUY_DEFAULT } = await import('../../src/strategy/burst-buy.js');
  const first = await api('GET', '/api/desk/burst-buy');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.setting, BURST_BUY_DEFAULT);
  assert.equal(first.body.setting.on, false);
  try {
    // A row that will not read: refused in words, nothing kept.
    const leg = BURST_BUY_DEFAULT.legs[0]!;
    const bad = await api('POST', '/api/desk/burst-buy', { ...BURST_BUY_DEFAULT, on: true, legs: [leg, { ...leg, stopPct: 100 }] });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /Row 2: the stop is 5% to 95%/);
    assert.equal((await api('GET', '/api/desk/burst-buy')).body.setting.on, false);
    // Live, split in three rows (the owner's 12 lots: 4 and 4 at +100%, 4 held to the end with a trail).
    const legs = [{ ...leg, lots: 4, holdMin: null }, { ...leg, lots: 4, holdMin: null }, { lots: 4, targetPct: null, stopPct: 50, holdMin: null, trail: { move: 50, by: 25, unit: 'pct' } }];
    const on = await api('POST', '/api/desk/burst-buy', { ...BURST_BUY_DEFAULT, on: true, mode: 'live', flowMax: 0.6, legs });
    assert.equal(on.status, 200);
    assert.deepEqual(on.body.setting, { ...BURST_BUY_DEFAULT, on: true, mode: 'live', flowMax: 0.6, legs });
    // Kept desk-wide (no account in its key): what every account reads.
    assert.deepEqual(JSON.parse(tradingService().settings.get('signal_burst_buy')!), on.body.setting);
    assert.deepEqual(tradingService().burstBuySetting, on.body.setting);
    // No buy yet on any account.
    const read = (await api('GET', '/api/desk/burst-buy')).body;
    assert.deepEqual(read.buys, []);
    assert.deepEqual(read.totals, { bought: 0, rows: 0, open: 0, skipped: 0, closed: 0, wins: 0, net: 0, openNet: 0 });
    assert.deepEqual(Object.keys(read.reading.hits), ['CE', 'PE']);
    assert.equal('rule' in read, false, 'one rule (17 Dec 2026)');
    // The 15-minute move and IV lines (17 Dec 2026): kept and read back.
    const best = await api('POST', '/api/desk/burst-buy', { ...on.body.setting, move15Max: 1, ivMax: 80 });
    assert.equal(best.status, 200);
    assert.deepEqual([best.body.setting.move15Max, best.body.setting.ivMax], [1, 80]);
    assert.equal((await api('POST', '/api/desk/burst-buy', { ...on.body.setting, ivMax: 0 })).status, 400);
    // The second rule is gone: a page from before saving it is refused, the one rule untouched.
    const mid = { ...BURST_BUY_DEFAULT, on: true, mode: 'live', hits: 100, windowMin: 5, flowMax: 4, delta: 0.7, legs: [{ lots: 6, targetPct: 50, stopPct: 50, holdMin: null, trail: null }] };
    const two = await api('POST', '/api/desk/burst-buy?rule=2', mid);
    assert.equal(two.status, 400);
    assert.match(two.body.error, /one burst buy rule now/);
    assert.deepEqual(tradingService().burstBuySetting, best.body.setting, 'the one rule as it was');
  } finally {
    await api('POST', '/api/desk/burst-buy', BURST_BUY_DEFAULT);
  }
});
test('[critical] the burst sell (17 Dec 2026): off until set, paper only, checked, kept once for the whole desk; the screen reads the setting, the hits, the accounts\' free balance and the sales', async () => {
  await freshAccount();
  await query('DELETE FROM burst_sells').catch(() => undefined);
  const { BURST_SELL_DEFAULT } = await import('../../src/strategy/burst-sell.js');
  const first = await api('GET', '/api/desk/burst-sell');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.setting, BURST_SELL_DEFAULT);
  assert.deepEqual([first.body.sales, first.body.totals.sales, first.body.days], [[], 0, 1]);
  assert.ok(Array.isArray(first.body.accounts) && first.body.accounts.every((a: { id: number; freeUsd: number | null }) => typeof a.id === 'number' && 'freeUsd' in a));
  assert.equal(first.body.usdInr, 85);
  try {
    const bad = await api('POST', '/api/desk/burst-sell', { ...BURST_SELL_DEFAULT, on: true, mode: 'real' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /paper or live/);
    assert.equal((await api('GET', '/api/desk/burst-sell')).body.setting.on, false);
    // Live is chosen, and kept, as the burst buy's is (17 Dec 2026: "sell burst live now podu"). Off here: nothing is sent.
    const live = await api('POST', '/api/desk/burst-sell', { ...BURST_SELL_DEFAULT, mode: 'live' });
    assert.deepEqual([live.status, live.body.setting.mode, live.body.setting.on], [200, 'live', false]);
    const on = await api('POST', '/api/desk/burst-sell', { ...BURST_SELL_DEFAULT, on: true, leverage: 25 });
    assert.equal(on.status, 200);
    assert.deepEqual(on.body.setting, { ...BURST_SELL_DEFAULT, on: true, leverage: 25 });
    assert.deepEqual(JSON.parse(tradingService().settings.get('signal_burst_sell')!), on.body.setting);
  } finally {
    await api('POST', '/api/desk/burst-sell', BURST_SELL_DEFAULT);
  }
});
test('[critical] the distance reading of another delta, to look at only (24 Dec 2026, phone Home): 0.05 to 0.15; the rule\'s zone is said only on its own delta', async () => {
  await freshAccount();
  const { optionSnapshotsSchema } = await import('../../src/market/option-snapshots.js');
  const { resetDistanceCacheForTest } = await import('../../src/strategy/distance-delta.js');
  await optionSnapshotsSchema();
  const at = Date.now() - 1_000;
  const e = new Date(at + 2 * 86_400_000 + 330 * 60_000);
  const exp = `${String(e.getUTCDate()).padStart(2, '0')}${String(e.getUTCMonth() + 1).padStart(2, '0')}${String(e.getUTCFullYear()).slice(2)}`;
  // BTC 85,000: the 0.14 strikes 84,450 / 85,550 (0.65% out, in the 0.5-0.8 zone); the 0.10 strikes 84,200 / 85,800 (0.94%).
  for (const [cp, strike, delta] of [['P', 84_500, -0.16], ['P', 84_400, -0.12], ['P', 84_000, -0.08], ['C', 85_500, 0.16], ['C', 85_600, 0.12], ['C', 86_000, 0.08]] as const) {
    await query(`INSERT INTO option_snapshots_1m (at, symbol, expiry, cp, strike, spot, mark, bid, ask, delta) VALUES ($1, $2, $3, $4, $5, 85000, 10, 9, 11, $6)`,
      [at, `${cp}-BTC-${strike}-${exp}`, exp, cp, strike, delta]);
  }
  resetDistanceCacheForTest();
  try {
    const own = (await api('GET', '/api/desk/distance-delta')).body.reading;
    assert.equal(own.ref, 0.14);
    assert.equal(own.now.toFixed(2), '0.65');
    assert.equal(own.by, 'zone');
    const look = (await api('GET', '/api/desk/distance-delta?ref=0.10')).body.reading;
    assert.equal(look.ref, 0.1);
    assert.equal(look.now.toFixed(2), '0.94');
    assert.equal(look.ce.toFixed(2), '0.94');
    assert.equal(look.by, null);
    assert.equal(look.delta, null);
    // Outside 0.05-0.15, or not a delta: the rule's own.
    for (const q of ['0.30', '0.01', 'abc', '0.123']) assert.equal((await api('GET', `/api/desk/distance-delta?ref=${q}`)).body.reading.ref, 0.14, q);
  } finally {
    await query('DELETE FROM option_snapshots_1m WHERE at = $1', [at]);
    resetDistanceCacheForTest();
  }
});
