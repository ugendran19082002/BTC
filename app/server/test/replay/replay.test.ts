import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The Replay screen (owner, 15 Dec 2026): real trades beside the replay of the same day, every exit kind counted and
 * valued on both sides, each trade behind a count, the settings timeline, the runs.
 */

const dir = mkdtempSync(join(tmpdir(), 'replay-'));
process.env.CHAIN_DB = join(dir, 'chain.db');
process.env.DESK_SESSION_SECRET = 'replay-master';
process.env.DELTA_API_KEY = 'rplKEYrplKEYrplKEY1111';
process.env.DELTA_API_SECRET = 'rplSECRETrplSECRETrplSECRETrplSECRETrplSECRET';
process.env.DELTA_LIVE_TRADING = '0';
const { hashPassword, COOKIE } = await import('../../src/http/session.js');
const { buildApp } = await import('../../src/http/app.js');
const { AuthService } = await import('../../src/auth/service.js');
const { AuthStore } = await import('../../src/auth/store.js');
const { Secrets } = await import('../../src/auth/secrets.js');
const { closePool, query } = await import('../../src/db/pool.js');
const { initTradingService, tradingService } = await import('../../src/trading/service.js');
const { initStrategyStore } = await import('../../src/http/routes/strategy.routes.js');
const C = await import('../../src/replay/changes.js');
const R = await import('../../src/replay/real.js');
const S = await import('../../src/replay/store.js');

await initTradingService();
await initStrategyStore();
await C.changesSchema();
await S.replaySchema();
const auth = await AuthStore.open();
await auth.seedUser('desk', hashPassword('correct horse battery'), Date.now());
await auth.createSession({ token: 'replay-session', stage: 'full', now: Date.now(), ttlMs: 3_600_000, ip: null, userAgent: null });

type App = Awaited<ReturnType<typeof buildApp>>;
let app: App;
before(async () => {
  app = await buildApp({ auth: new AuthService({ store: auth, secrets: new Secrets('replay-master'), now: Date.now }) });
});
after(async () => { tradingService().stop(); await app.close(); await closePool(); });

const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
  const r = await app.inject({ method, url, headers: { cookie: `${COOKIE}=${encodeURIComponent('replay-session')}` }, ...(payload ? { payload } : {}) });
  return { status: r.statusCode, body: r.json() as Record<string, any> };
};

test('a changed field is named with its old and new value; lists compared whole, objects walked', () => {
  assert.deepEqual(C.diffValue({ a: 1, b: { c: 2, d: [1, 2] } }, { a: 1, b: { c: 3, d: [1, 2] } }), [{ field: 'b.c', before: 2, after: 3 }]);
  assert.deepEqual(C.diffValue({ m: ['x', 'y'] }, { m: ['x', 'z'] }), [{ field: 'm', before: ['x', 'y'], after: ['x', 'z'] }]);
  assert.deepEqual(C.diffValue({ a: 1 }, { a: 1, n: true }), [{ field: 'n', before: null, after: true }]);
  assert.deepEqual(C.diffValue(0.92, 0.94), [{ field: '', before: 0.92, after: 0.94 }]);
  assert.equal(C.listNote(['a', 'b'], ['b', 'c']), 'added c; removed a');
  assert.equal(C.listNote(1, 2), '');
});

test('every close reason the journal holds is one exit kind', () => {
  const cases: [string, string][] = [
    ['bought back at 87% kept for a new signal (swap on every signal)', 'swap-every'],
    ['bought back at 90% kept for a new signal on account 2 (swap on every signal)', 'swap-every'],
    ['bought back at 80% kept to make room at the cap', 'swap-cap'],
    ['btc move exit: BTC +0.8% in 10 min against the 45400 CE, 2.1% away', 'btc-move'],
    ['btc move exit (slow): BTC -1.5% in 90 min against the 43600 PE, 1.6% away', 'slow-move'],
    ['stop reached: the offer at 120 and the mark at 118', 'sl'],
    ['stop fallback: the mark at 169.58 is at 167.5 (the backstop)', 'sl'],
    ["BTC perp at 91000 reached the signal's stop 90950", 'sl'],
    ["BTC perp at 91000 reached the signal's target 91500", 'tgt'],
    ['square off', 'square-off'],
    ['session limit square off (early: the worst 3%)', 'square-off'],
    ["the strategy's exit time, 5:29 PM", 'square-off'],
    ['manual exit', 'square-off'],
    ['something new', 'other'],
  ];
  for (const [r, k] of cases) assert.equal(R.kindOfReason(r), k, r);
  assert.equal(R.kindOfTrade('take_profit', null), 'tgt');
  assert.equal(R.kindOfTrade('stop_loss', 'whatever'), 'sl');
  assert.equal(R.kindOfTrade('manual', 'btc move exit (slow): x'), 'slow-move');
  assert.equal(R.dayOfTradeId('C-BTC-45400-151226-1797315019648'), '2026-12-15');
  assert.equal(R.dayOfTradeId('nonsense'), null);
  assert.equal(S.kindOfReplay('option-tgt'), 'tgt');
  assert.equal(S.kindOfReplay('window-end'), 'square-off');
  assert.equal(S.kindOfReplay('btc-move-slow'), 'slow-move');
});

test('the watcher: the first look only takes the picture; then each changed field is a row, once', async () => {
  await query(`INSERT INTO settings (key, value) VALUES ('signal_weekend_delta@1', '{"on":false,"am":0.09,"pm":0.09}')
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  const t0 = Date.parse('2026-12-15T04:00:00Z');
  assert.equal(await C.watchTick(t0), 0);
  assert.equal(await C.watchTick(t0 + 60_000), 0, 'nothing changed');
  await query(`UPDATE settings SET value = '{"on":true,"am":0.09,"pm":0.09}' WHERE key = 'signal_weekend_delta@1'`);
  await query(`INSERT INTO settings (key, value) VALUES ('signal_new_rule@2', '5') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  assert.equal(await C.watchTick(t0 + 120_000), 2);
  assert.equal(await C.watchTick(t0 + 180_000), 0, 'written once');
  const rows = await C.changesBetween(t0, t0 + 86_400_000, 1);
  assert.deepEqual(rows.map((r) => [r.key, r.field, r.before, r.after, r.accountId]), [['signal_weekend_delta@1', 'on', false, true, 1]]);
  const all = await C.changesBetween(t0, t0 + 86_400_000, null);
  assert.equal(all.length, 2);
  assert.equal(all[1]!.note, 'new');
  // A past change from a file: once, however often it is loaded.
  const past = { at: t0 - 86_400_000, kind: 'strategy' as const, key: '3m-time-high', accountId: 1, field: 'config.takeProfitPct', before: 0.92, after: 0.94, note: 'targets +2' };
  assert.equal(await C.backfillChanges([past, past]), 1);
});

test('runs: one per range while waiting, cancelled by id; the queue has a ceiling', async () => {
  const a = await S.askRun('button', '2026-12-01', '2026-12-03', [1, 2]);
  assert.ok('run' in a && a.created);
  const b = await S.askRun('button', '2026-12-01', '2026-12-03', [2, 1]);
  assert.ok('run' in b && !b.created && b.run.id === (a as any).run.id, 'the same range is the same run');
  assert.equal((a as any).run.totalDays, 3);
  assert.equal(await S.cancelRun((a as any).run.id), true);
  assert.equal(await S.cancelRun((a as any).run.id), false);
  const r = await call('POST', '/api/replay/runs', { from: '2026-12-05', to: '2026-12-04' });
  assert.equal(r.status, 400);
  const tooFar = await call('POST', '/api/replay/runs', { from: '2099-01-01', to: '2099-01-02' });
  assert.equal(tooFar.status, 400);
});

test('compare: real and replay side by side, every exit kind counted and valued; trades behind a count', async () => {
  const day = '2026-12-10';
  const at = Date.parse(`${day}T03:00:00Z`);
  // A real trade the target closed: sold at 40, bought back at 4.
  const id = `C-BTC-95000-101226-${at}`;
  const state = {
    tradeId: id, symbol: 'C-BTC-95000-101226', phase: 'flat', position: 0, entrySize: 1, exitSize: 1, addedSize: 0, requestedSize: 1,
    contractValue: 0.001, entryAvgPrice: 40, exitAvgPrice: 4, realisedPnl: 0.036, perpEntry: 92000, optionSide: 'CE', exitWinner: 'take_profit',
    fills: [
      { ts: at, role: 'entry', side: 'sell', size: 1, price: 40, orderId: 'e1' },
      { ts: at + 3_600_000, role: 'take_profit', side: 'buy', size: 1, price: 4, orderId: 'x1' },
    ],
    note: null, alarm: null, adding: null, protection: null, wantsProtection: true, entryOrderId: null, productId: 1, updatedAt: at + 3_600_000,
  };
  await query(`INSERT INTO trades (trade_id, symbol, phase, position, plan, state, updated_at, broker_account_id) VALUES ($1, $2, 'flat', 0, '{}', $3, $4, 1)`,
    [id, 'C-BTC-95000-101226', JSON.stringify(state), at + 3_600_000]);
  // The replay of the same day: a target and a BTC move exit.
  await S.saveReplayDay({ account: 1, day, runId: 1, book: '10s', settingsAt: at, replayedAt: at + 86_400_000, note: '' }, [
    { side: 'CE', strike: 95000, lots: 1, entryAt: at, entry: 40, exitAt: at + 3_000_000, exit: 4, by: 'tgt', reason: 'option-tgt', netInr: 3, chargesInr: 0.1, method: 'mss', tf: '5m' },
    { side: 'PE', strike: 88000, lots: 1, entryAt: at + 60_000, entry: 30, exitAt: at + 600_000, exit: 45, by: 'btc-move', reason: 'btc-move', netInr: -1.3, chargesInr: 0.1, method: 'orb', tf: '3m' },
  ]);
  R.clearRealKept();
  const r = await call('GET', `/api/replay/compare?from=${day}&to=${day}&account=1`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body.days[0];
  assert.equal(d.real.trades, 1);
  assert.equal(d.real.byExit.tgt.n, 1);
  assert.ok(d.real.net > 2.5 && d.real.net < 3.1, `net after charges, rupees: ${d.real.net}`);
  assert.equal(d.replay.trades, 2);
  assert.equal(d.replay.byExit['btc-move'].n, 1);
  assert.equal(Math.round(d.replay.byExit['btc-move'].inr * 10) / 10, -1.3);
  assert.equal(d.replayed[0].book, '10s');
  assert.equal(r.body.totals.replayedDays, 1);
  const list = await call('GET', `/api/replay/trades?from=${day}&to=${day}&account=1&side=replay&by=btc-move`);
  assert.equal(list.body.total, 1);
  assert.equal(list.body.trades[0].strike, 88000);
  const real = await call('GET', `/api/replay/trades?from=${day}&to=${day}&account=1&side=real&by=tgt`);
  assert.equal(real.body.trades[0].id, id);
  const bad = await call('GET', '/api/replay/compare?from=2026-01-01&to=2026-12-31');
  assert.equal(bad.status, 400);
});

test('the timeline backfill: two evening snapshots give what changed between them; the desk\'s own loss-limit pin is not a change', async () => {
  const { diffSnapshots, snapshotAt } = await import('../../src/replay/backfill-timeline.js');
  const { ignoredSetting } = await import('../../src/replay/changes.js');
  const strat = (id: number, tp: number, methods: string[]) => ({ id, broker_account_id: 1, enabled: true, name: 'S', config: { takeProfitPct: tp, signal: { methods } } });
  const a = { day: '2026-12-13', strategies: [strat(7, 0.92, ['a', 'b']), strat(8, 0.9, [])], settings: [['session_loss_fixed@1', '{"limitInr":2000}'], ['signal_max_open@1', '150']] as [string, unknown][] };
  const b = { day: '2026-12-14', strategies: [strat(7, 0.94, ['a', 'c'])], settings: [['session_loss_fixed@1', '{"limitInr":2100}'], ['signal_max_open@1', '120'], ['signal_wipe_skip@1', '{"on":true}']] as [string, unknown][] };
  const rows = diffSnapshots(a, b);
  const of = (k: string, f: string) => rows.find((r) => r.key === k && r.field === f);
  assert.equal(of('7', 'config.takeProfitPct')?.after, 0.94);
  assert.match(of('7', 'config.signal.methods')?.note ?? '', /added c.*removed b|\+c.*-b|c.*b/);
  assert.equal(of('signal_max_open@1', '')?.after, 120);
  assert.equal(of('signal_wipe_skip@1', '')?.note.startsWith('new'), true);
  assert.equal(of('8', '')?.note.startsWith('removed'), true);
  assert.equal(rows.some((r) => r.key.startsWith('session_loss_fixed')), false);
  assert.ok(rows.every((r) => r.at === snapshotAt('2026-12-14')));
  assert.equal(ignoredSetting('session_loss_fixed@3'), true);
  assert.equal(ignoredSetting('signal_strike_max_fixed@3'), false);
});

test('[critical] the watcher: a list of objects whose keys Postgres keeps in another order is not a change (15 Dec 2026: 8 false rows a minute)', async () => {
  // jsonb keeps keys shortest first: {"zzzz":1,"a":2} comes back as {"a":2,"zzzz":1}.
  await query(`INSERT INTO settings (key, value) VALUES ('signal_move_exit@3', '{"on":true,"sessions":[{"zzzz":"13:00","pct":0.8,"a":10}]}')
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  const t0 = Date.parse('2026-12-16T04:00:00Z');
  await C.watchTick(t0);
  assert.equal(await C.watchTick(t0 + 60_000), 0);
  assert.equal(await C.watchTick(t0 + 120_000), 0);
  assert.equal(C.canon({ b: [{ y: 1, x: 2 }], a: null }), C.canon({ a: null, b: [{ x: 2, y: 1 }] }));
  assert.deepEqual(C.diffValue([{ y: 1, x: 2 }], [{ x: 2, y: 1 }]), []);
  await query(`UPDATE settings SET value = '{"on":true,"sessions":[{"zzzz":"13:00","pct":0.9,"a":10}]}' WHERE key = 'signal_move_exit@3'`);
  assert.equal(await C.watchTick(t0 + 180_000), 1, 'a real change is still seen');
});
