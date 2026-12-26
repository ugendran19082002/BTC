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
const P = await import('../../src/replay/plan.js');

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

test('runs: one per piece of work while waiting, cancelled by id; bad ranges refused', async () => {
  const work = [{ account: 1, day: '2026-12-01' }, { account: 2, day: '2026-12-01' }];
  const a = await S.askRun('button', 'now', '2026-12-01', '2026-12-03', [1, 2], { 1: 'aaaaaaaaaaaaaaaa' }, work, 4);
  assert.ok('run' in a && a.created);
  const b = await S.askRun('button', 'now', '2026-12-01', '2026-12-03', [2, 1], { 1: 'aaaaaaaaaaaaaaaa' }, work, 4);
  assert.ok('run' in b && !b.created && b.run.id === (a as any).run.id, 'the same range and settings is the same run');
  assert.equal((a as any).run.totalDays, 2);
  assert.equal((a as any).run.reused, 4);
  assert.equal(await S.cancelRun((a as any).run.id), true);
  assert.equal(await S.cancelRun((a as any).run.id), false);
  const r = await call('POST', '/api/replay/runs', { from: '2026-12-05', to: '2026-12-04' });
  assert.equal(r.status, 400);
  const tooFar = await call('POST', '/api/replay/runs', { from: '2099-01-01', to: '2099-01-02' });
  assert.equal(tooFar.status, 400);
});

/** A replay day saved with its signals counted (`replay-004-skips`): else it is an older replay, run again. */
const COUNTED = { taken: 1, swaps: 0, byReason: {} };
const tradeOf = (o: Partial<Parameters<typeof S.saveReplayDay>[1][number]> = {}) => ({
  side: 'CE' as const, strike: 95000, lots: 1, entryAt: 0, entry: 40, exitAt: 1, exit: 4, by: 'tgt' as const, reason: 'option-tgt', netInr: 3, chargesInr: 0.1, method: 'mss', tf: '5m', ...o,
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
  // The replay of the same day with the settings as they are now: a target and a BTC move exit.
  const now = await P.settingsNow([1]);
  await S.saveReplayDay({ account: 1, day, settingsHash: now.get(1)!, own: false, runId: 1, book: '10s', settingsAt: at, replayedAt: at + 86_400_000, note: '', engine: P.ENGINE, skips: COUNTED }, [
    tradeOf({ entryAt: at, exitAt: at + 3_000_000 }),
    tradeOf({ side: 'PE', strike: 88000, entryAt: at + 60_000, entry: 30, exitAt: at + 600_000, exit: 45, by: 'btc-move', reason: 'btc-move', netInr: -1.3, method: 'orb', tf: '3m' }),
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
  assert.deepEqual(d.states, [{ account: 1, state: 'fresh' }]);
  assert.equal(r.body.totals.replayedDays, 1);
  const list = await call('GET', `/api/replay/trades?from=${day}&to=${day}&account=1&side=replay&by=btc-move`);
  assert.equal(list.body.total, 1);
  assert.equal(list.body.trades[0].strike, 88000);
  const real = await call('GET', `/api/replay/trades?from=${day}&to=${day}&account=1&side=real&by=tgt`);
  assert.equal(real.body.trades[0].id, id);
  const bad = await call('GET', '/api/replay/compare?from=2026-01-01&to=2026-12-31');
  assert.equal(bad.status, 400);
});

test('[critical] saved per settings: a new settings replay is added beside the old, never over it; the same settings are reused, not run again', async () => {
  const day = '2026-11-20';
  await query(`INSERT INTO settings (key, value) VALUES ('signal_max_open@1', '150') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  const before = (await P.settingsNow([1])).get(1)!;
  await S.saveReplayDay({ account: 1, day, settingsHash: before, own: true, runId: 1, book: '1m', settingsAt: 1, replayedAt: P.dayEndMs(day) + 60_000, note: '', engine: P.ENGINE, skips: COUNTED }, [tradeOf({ netInr: 5 })]);
  // Same settings: nothing to run.
  const same = await call('POST', '/api/replay/runs', { from: day, to: day, account: 2 });
  assert.equal(same.status, 200, JSON.stringify(same.body));
  assert.equal(same.body.upToDate, true);
  assert.equal(same.body.reused, 1);
  // The settings change: the old replay stays, says "old settings", and a run is queued for the new ones.
  await query(`UPDATE settings SET value = '120' WHERE key = 'signal_max_open@1'`);
  const after = (await P.settingsNow([1])).get(1)!;
  assert.notEqual(after, before);
  const cmp = await call('GET', `/api/replay/compare?from=${day}&to=${day}&account=1`);
  assert.deepEqual(cmp.body.days[0].states, [{ account: 1, state: 'old-settings' }]);
  assert.equal(cmp.body.days[0].replay, null, 'nothing saved with the settings as they are now');
  assert.equal(cmp.body.plan.toRun, 1);
  const own = await call('GET', `/api/replay/compare?from=${day}&to=${day}&account=1&with=own`);
  assert.equal(own.body.days[0].replay.net, 5, "the day's own settings' replay is still there");
  const old = await call('GET', `/api/replay/compare?from=${day}&to=${day}&account=1&with=${before}`);
  assert.equal(old.body.days[0].replay.net, 5, 'and readable by its fingerprint');
  const ask = await call('POST', '/api/replay/runs', { from: day, to: day, account: 2 });
  assert.equal(ask.body.upToDate, false);
  assert.deepEqual(ask.body.run.work, [{ account: 1, day }]);
  assert.ok(ask.body.estimateSeconds > 0);
  await S.saveReplayDay({ account: 1, day, settingsHash: after, own: false, runId: ask.body.run.id, book: '1m', settingsAt: 3, replayedAt: P.dayEndMs(day) + 120_000, note: '', engine: P.ENGINE, skips: COUNTED }, [tradeOf({ netInr: 9 })]);
  const both = await call('GET', `/api/replay/saved?from=${day}&to=${day}&account=1`);
  const nets = Object.fromEntries(both.body.saved.map((x: any) => [x.hash, x.net]));
  assert.equal(nets[before], 5);
  assert.equal(nets[after], 9);
  const oldRow = both.body.saved.find((x: any) => x.hash === before);
  assert.equal(oldRow.current, false);
  assert.deepEqual(oldRow.changesToNow.map((c: any) => [c.field, c.before, c.after]), [['settings.signal_max_open', 150, 120]]);
  const lab = await call('POST', `/api/replay/saved/${before}/label`, { label: 'max open 150' });
  assert.equal(lab.status, 200);
  await S.cancelRun(ask.body.run.id);
});

test('the worker queue: one run at a time, progress, stop between days; how long a day takes, from finished runs', async () => {
  for (const r of await S.listRuns(100)) if (r.status === 'queued' || r.status === 'running') await S.cancelRun(r.id);
  const a = await S.askRun('button', 'now', '2026-11-01', '2026-11-02', [3], { 3: 'bbbbbbbbbbbbbbbb' }, [{ account: 3, day: '2026-11-01' }, { account: 3, day: '2026-11-02' }], 0, 1_000);
  const b = await S.askRun('button', 'now', '2026-11-03', '2026-11-03', [3], { 3: 'bbbbbbbbbbbbbbbb' }, [{ account: 3, day: '2026-11-03' }], 0, 2_000);
  const took = await S.takeRun(10_000);
  assert.equal(took?.id, (a as any).run.id);
  assert.equal(await S.takeRun(10_001), null, 'one at a time');
  assert.equal(await S.runProgress(took!.id, 1, '2026-11-02'), true);
  await S.finishRun(took!.id, null, 10_000 + 2 * 30_000);
  const perDay = await P.secondsPerDay();
  assert.ok(perDay.measured);
  assert.equal(await S.takeRun(70_001).then((r) => r?.id), (b as any).run.id);
  await S.cancelRun((b as any).run.id);
  assert.equal(await S.runProgress((b as any).run.id, 1, null), false, 'a stopped run tells the worker to stop');
  await P.workerSeen('idle', 100);
  assert.equal((await P.workerState(100 + 60_000)).alive, true);
  assert.equal((await P.workerState(100 + P.WORKER_STALE_MS + 1)).alive, false);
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

test('[critical] the replay engine\'s settings come from the saved value alone: trend guard, move-exit OI skip and slow test, weekend delta; an account\'s own setting wins', async () => {
  const E = await import('../../src/replay/engine/setup.js');
  const seen = [
    { kind: 'setting' as const, key: 'signal_trend_guard@7', account: 7, value: { on: true, pct: 3, minutes: 240 } },
    { kind: 'setting' as const, key: 'signal_trend_guard', account: null, value: { on: false, pct: 5, minutes: 240 } },
    { kind: 'setting' as const, key: 'signal_move_exit@7', account: 7, value: { on: true, pct: 0.8, minutes: 10, nearPct: 2, from: '07:00', to: null, oiSkip: { on: true, pct: 0, minutes: 30 }, slow: { on: true, pct: 1.5, minutes: 90, nearPct: 1.7, from: '09:00', to: null, minute: true } } },
    { kind: 'setting' as const, key: 'signal_weekend_delta@7', account: 7, value: { on: true, am: 0.09, pm: 0.08 } },
    { kind: 'strategy' as const, key: '70', account: 7, value: { enabled: true, name: '3m time', config: { trigger: 'signal', signal: { tf: '3m', methods: ['a'] }, delta: { max: 0.12 }, strikeBlocks: [{ at: '13:00', delta: { max: 0.1 } }] } } },
  ];
  const v = P.settingsOfAccount(seen, 7) as any;
  assert.deepEqual(v.settings.signal_trend_guard, { on: true, pct: 3, minutes: 240 }, 'the account\'s own value, not the desk-wide one read after it');
  const env = E.envOf(v, true);
  assert.deepEqual(JSON.parse(env.NSKIP!), { trend: 3, trendMin: 240 });
  assert.deepEqual(JSON.parse(env.MVSKIP!), { oiOver: 0, oiMin: 30 });
  assert.deepEqual(JSON.parse(env.SLOWX!), { pct: 1.5, minutes: 90, nearPct: 1.7, from: '09:00', to: null, vwap: true });
  assert.equal(env.Q10, '1');
  const cats = [{ key: 'c1' }, { key: 'c2' }, { key: 'c5' }];
  const fri = E.replayOf(v, 7, '2026-12-11', 0, cats).settings.accounts[0]!.delta;
  const sat = E.replayOf(v, 7, '2026-12-12', 0, cats).settings.accounts[0]!.delta;
  assert.deepEqual(fri, { start: 0.12, steps: [{ at: '13:00', value: 0.1 }] }, 'a weekday: the strategies\' own');
  assert.deepEqual(sat, { start: 0.09, steps: [{ at: '13:00', value: 0.08 }] }, 'a Saturday: the weekend delta');
  // The weekday lots (21 Dec 2026): the day's own; a blank day, and off, the strategy's.
  const lots = (setting: unknown, day: string) => {
    const w = P.settingsOfAccount([...seen, { kind: 'setting' as const, key: 'signal_weekday_lots@7', account: 7, value: setting }], 7) as any;
    return E.replayOf(w, 7, day, 0, cats).snapshot.accounts[0]!.strategies[0]!.config.lots;
  };
  const own = (E.replayOf(v, 7, '2026-12-11', 0, cats).snapshot.accounts[0]!.strategies[0]!.config.lots);
  const wl = { on: true, mon: 2, tue: null, wed: null, thu: null, fri: 3, sat: null, sun: null };
  assert.deepEqual([lots(wl, '2026-12-14'), lots(wl, '2026-12-11'), lots(wl, '2026-12-12'), lots({ ...wl, on: false }, '2026-12-14')], [2, 3, own, own]);
  // Lots that change no trade do not make a saved replay old: the same fingerprint as without them; lots that do, another.
  const strat = (n: number) => ({ kind: 'strategy' as const, key: '71', account: 7, value: { enabled: true, name: 'x', config: { trigger: 'signal', lots: n } } });
  const print = (setting: unknown, n = 1) => P.fingerprint(P.settingsOfAccount([strat(n), ...(setting ? [{ kind: 'setting' as const, key: 'signal_weekday_lots@7', account: 7, value: setting }] : [])], 7));
  const ones = { on: true, mon: 1, tue: 1, wed: 1, thu: 1, fri: 1, sat: null, sun: 1 };
  assert.equal(print(ones), print(null));
  assert.equal(print({ ...ones, mon: 2, on: false }), print(null));
  assert.notEqual(print({ ...ones, mon: 2 }), print(null));
  assert.notEqual(print(ones, 2), print(null, 2));
  // The sell burst lots (21 Dec 2026): read into the account as kept; off makes no saved replay old, on does.
  const burst = { on: true, count: 11, minutes: 2, lots: 2, until: '13:00', days: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] };
  const withBurst = (setting: unknown) => P.settingsOfAccount([...seen, { kind: 'setting' as const, key: 'signal_cluster_lots@7', account: 7, value: setting }], 7) as any;
  assert.deepEqual(E.replayOf(withBurst(burst), 7, '2026-12-14', 0, cats).settings.accounts[0]!.clusterLots, burst);
  assert.equal(E.replayOf(v, 7, '2026-12-14', 0, cats).settings.accounts[0]!.clusterLots!.on, false);
  const printB = (setting: unknown) => P.fingerprint(P.settingsOfAccount([strat(1), { kind: 'setting' as const, key: 'signal_cluster_lots@7', account: 7, value: setting }], 7));
  assert.equal(printB({ ...burst, on: false }), print(null));
  assert.notEqual(printB(burst), print(null));
  assert.notEqual(printB({ ...burst, days: ['mon'] }), printB(burst), 'other days, another replay');
  assert.deepEqual(E.replayOf(withBurst({ ...burst, days: undefined }), 7, '2026-12-14', 0, cats).settings.accounts[0]!.clusterLots, burst, 'kept without days: every day');
});

test('[critical] the worker: each account-day saved under its settings and reused after a stop; a failed day is said, the rest still saved; a day\'s own settings read back from the log', async () => {
  const W = await import('../../src/replay/worker.js');
  for (const r of await S.listRuns(100)) if (r.status === 'queued' || r.status === 'running') await S.cancelRun(r.id);
  const now = await P.settingsNow([1]);
  const h = now.get(1)!;
  const asked: string[] = [];
  const fake = async (job: { account: number; day: string; value: unknown }) => {
    asked.push(job.day);
    if (job.day === '2026-10-03') return { ok: false as const, error: 'no book' };
    return { ok: true as const, book: '1m' as const, notes: ['n'], ms: 1, counts: {}, skips: COUNTED,
      trades: [{ side: 'CE' as const, strike: 90000, lots: 1, entryAt: 1, entry: 10, exitAt: 2, exit: 1, by: 'tgt' as const, reason: 'option-tgt', netInr: 7.5, chargesInr: 0.5, method: 'm', tf: '3m' }] };
  };
  const work = ['2026-10-01', '2026-10-02', '2026-10-03'].map((day) => ({ account: 1, day }));
  const a = await S.askRun('button', 'now', '2026-10-01', '2026-10-03', [1], { 1: h }, work, 0, 5_000);
  const run = await S.takeRun(6_000);
  assert.equal(run?.id, (a as any).run.id);
  await W.doRun(run!, fake as any, () => 7_000);
  assert.deepEqual(asked, ['2026-10-01', '2026-10-02', '2026-10-03']);
  const done = (await S.listRuns(100)).find((r) => r.id === run!.id)!;
  assert.equal(done.status, 'failed');
  assert.match(done.error ?? '', /1 of 3 .*2026-10-03: no book/);
  const days = await S.replayDays('2026-10-01', '2026-10-03', 1, new Map([[1, h]]));
  assert.deepEqual(days.map((d) => d.day), ['2026-10-01', '2026-10-02']);
  assert.equal(days[0]!.engine, P.ENGINE);
  // Asked again (or picked up after a stop): the saved days are not run again.
  asked.length = 0;
  const b = await S.askRun('button', 'now', '2026-10-01', '2026-10-03', [1], { 1: h }, work, 0, 8_000);
  await W.doRun((await S.takeRun(9_000))!, fake as any, () => 10_000);
  assert.deepEqual(asked, ['2026-10-03']);
  void b;
  // A passing cause (26 Dec 2026: the 25 Dec nightly lost account 1 to a timed-out read) is tried once more; 'no book' above was not.
  assert.equal(W.passingFailure('account 1 2026-12-25: canceling statement due to statement timeout'), true);
  assert.equal(W.passingFailure('Connection terminated unexpectedly'), true);
  assert.equal(W.passingFailure('too many connections for role "desk_ro"'), true);
  assert.equal(W.passingFailure('no book'), false);
  asked.length = 0;
  let cut = 0;
  const flaky = async (job: { account: number; day: string; value: unknown }) => {
    if (job.day === '2026-10-04' && cut++ === 0) { asked.push(job.day); return { ok: false as const, error: 'canceling statement due to statement timeout' }; }
    return fake(job);
  };
  await S.askRun('button', 'now', '2026-10-04', '2026-10-04', [1], { 1: h }, [{ account: 1, day: '2026-10-04' }], 0, 11_000);
  const r4 = (await S.takeRun(12_000))!;
  await W.doRun(r4, flaky as any, () => 13_000, 0);
  assert.deepEqual(asked, ['2026-10-04', '2026-10-04'], 'tried twice');
  const done4 = (await S.listRuns(100)).find((r) => r.id === r4.id)!;
  assert.equal(done4.status, 'done', 'the second try saved it');
  assert.equal((await S.replayDays('2026-10-04', '2026-10-04', 1, new Map([[1, h]]))).length, 1);
  // `then`: a setting changed after the day is read as it was before the change.
  const T = 4_000_000_000_000;
  await query(`INSERT INTO settings (key, value) VALUES ('signal_replay_knob@1', '120') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  await query(`INSERT INTO settings_changes (at, kind, key, account_id, field, before, after, source, note) VALUES ($1, 'setting', 'signal_replay_knob@1', 1, '', '150', '120', 'watch', '')`, [T]);
  const pick = (xs: { key: string; value: unknown }[]) => xs.find((x) => x.key === 'signal_replay_knob@1')?.value;
  assert.equal(pick((await P.seenAt(T + 1)).seen), 120, 'after the change: as now');
  assert.equal(pick((await P.seenAt(T - 1)).seen), 150, 'before it: the value it had');
  await query(`DELETE FROM settings WHERE key = 'signal_replay_knob@1'`);
  await query(`DELETE FROM settings_changes WHERE key = 'signal_replay_knob@1'`);
});

test('[critical] a replay saved before its day ended is part of the day: run again after the day ends, or once 15 min old', async () => {
  const { isPartial, dayEndMs, PARTIAL_RERUN_MS } = await import('../../src/replay/plan.js');
  const end = dayEndMs('2026-12-15');
  assert.equal(end, Date.parse('2026-12-15T12:00:00Z'));
  const at = end - 5 * 3_600_000;                                   // saved 12:30 IST
  assert.equal(isPartial('2026-12-15', at, at + 60_000), false);      // just saved: keep it
  assert.equal(isPartial('2026-12-15', at, at + PARTIAL_RERUN_MS), true);
  assert.equal(isPartial('2026-12-15', end - 60_000, end + 1), true); // day over: always run again
  assert.equal(isPartial('2026-12-15', end + 600_000, end + 3_600_000), false); // saved after the day ended
});

test('[critical] taken and not taken by reason: the replay\'s skips said in the desk\'s words; outside the hours kept apart', async () => {
  const K = await import('../../src/replay/skip-reasons.js');
  assert.equal(K.replayReason('distance', 'sl-min'), 'sl-min');
  assert.equal(K.replayReason('guard', 'flow-skip'), 'flow-skip');
  assert.equal(K.replayReason('guard', null), 'other', 'a guard that left no word');
  assert.equal(K.replayReason('guard', 'made-up'), 'other');
  assert.equal(K.replayReason('desk-limit', null), 'desk-max');
  assert.equal(K.replayReason('session-limit', null), 'loss-limit');
  assert.equal(K.replayReason('outside-window', null), 'outside');
  const r = K.sumReplay([{ taken: 5, swaps: 2, byReason: { 'sl-min': 3, outside: 40, momentum: 1 } }, { taken: 1, swaps: 0, byReason: { 'sl-min': 1 } }]);
  assert.deepEqual(r.side, { all: 11, taken: 6, takenBy: { signal: 4, swap: 2, sl: 0, tgt: 0 }, notTaken: 5, byReason: { 'sl-min': 4, momentum: 1 } });
  assert.equal(r.outside, 40, 'outside the strategies\' hours: not in "all" (the desk never writes them down)');
});

test('compare: the day\'s signals, real (from the signal journal) beside the replay\'s saved counts; a day replayed before the count says so', async () => {
  const day = '2026-12-11';
  const at = Date.parse(`${day}T03:00:00Z`);
  await query(`INSERT INTO strategies (id, name, enabled, config, created_at, updated_at, broker_account_id) VALUES ('rp-sig', 'rp-sig', true, '{}', 0, 0, 1) ON CONFLICT DO NOTHING`);
  const runs: [string, string][] = [
    ['placed', '#1 Breakout SELL | sell CE'],
    ['skipped', '#2 Breakout SELL | SL too near: 80 pts, needs 100'],
    ['skipped', '#3 Breakout SELL | flow skip: funding 0.6'],
    ['refused', '#4 Breakout SELL | sell PE 81400 x1 @ 13 · perp SL 81791 -- refused: the momentum guard sells no put'],
  ];
  for (const [i, [status, detail]] of runs.entries()) {
    await query(`INSERT INTO strategy_signal_runs (strategy_id, signal_key, method, mode, tf, dir, status, detail, at) VALUES ('rp-sig', $1, 'm', 'single', '3m', 1, $2, $3, $4)`,
      [`k${i}`, status, detail, at + i * 60_000]);
  }
  // Before 17:30 IST the evening before: the session day before, not this one.
  await query(`INSERT INTO strategy_signal_runs (strategy_id, signal_key, method, mode, tf, dir, status, detail, at) VALUES ('rp-sig', 'early', 'm', 'single', '3m', 1, 'skipped', 'x | SL too near', $1)`,
    [Date.parse(`${day}T00:00:00Z`) - 12.5 * 3_600_000]);
  R.forgetRealSignals();
  const now = await P.settingsNow([1]);
  const save = (skips: unknown) => S.saveReplayDay({ account: 1, day, settingsHash: now.get(1)!, own: false, runId: 1, book: '1m', settingsAt: at, replayedAt: at + 86_400_000, note: '', engine: P.ENGINE, skips: skips as never }, [tradeOf({ entryAt: at, exitAt: at + 60_000 })]);
  await save(null);
  let r = await call('GET', `/api/replay/compare?from=${day}&to=${day}&account=1`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.signals.replay, null, 'replayed before the count: the real side alone');
  assert.equal(r.body.signals.uncounted, 1);
  assert.deepEqual([r.body.signals.real.all, r.body.signals.real.taken, r.body.signals.real.notTaken], [4, 1, 3]);
  assert.deepEqual(r.body.signals.real.byReason, { 'sl-min': 1, 'flow-skip': 1, momentum: 1 });
  await save({ taken: 1, swaps: 0, byReason: { 'sl-min': 4, outside: 9 } });
  r = await call('GET', `/api/replay/compare?from=${day}&to=${day}&account=1`);
  const s = r.body.days[0].signals;
  assert.equal(s.accountDays, 1);
  assert.deepEqual([s.replay.all, s.replay.taken, s.replay.notTaken, s.replay.byReason['sl-min'], s.outside], [5, 1, 4, 4, 9]);
  assert.equal(s.real.byReason['sl-min'], 1);
  await query(`DELETE FROM strategy_signal_runs WHERE strategy_id = 'rp-sig'`);
  await query(`DELETE FROM strategies WHERE id = 'rp-sig'`);
});

test('[critical] a day saved before its signals were counted is an older replay: the button offers to run it again (15 Dec 2026: "button some time vara maatikuthu")', async () => {
  const day = '2026-12-12';
  const now = await P.settingsNow([1]);
  const save = (skips: unknown) => S.saveReplayDay({ account: 1, day, settingsHash: now.get(1)!, own: false, runId: 1, book: '1m', settingsAt: 1, replayedAt: P.dayEndMs(day) + 60_000, note: '', engine: P.ENGINE, skips: skips as never }, [tradeOf()]);
  await save(null);
  assert.equal((await P.planOf([day], [1], now))[0]!.state, 'old-engine');
  await save(COUNTED);
  assert.equal((await P.planOf([day], [1], now))[0]!.state, 'fresh');
});

test('the calendar: the days with a replay, all accounts up to date or partly', async () => {
  const today = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
  const back = (n: number) => new Date(Date.parse(today) - n * 86_400_000).toISOString().slice(0, 10);
  const now = await P.settingsNow([1]);
  const save = (day: string, skips: unknown) => S.saveReplayDay({ account: 1, day, settingsHash: now.get(1)!, own: false, runId: 1, book: '1m', settingsAt: 1, replayedAt: P.dayEndMs(day) + 60_000, note: '', engine: P.ENGINE, skips: skips as never }, [tradeOf()]);
  await save(back(3), COUNTED);
  await save(back(4), null);
  const r = await call('GET', '/api/replay/calendar?account=1');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.marks[back(3)], 'full');
  assert.equal(r.body.marks[back(4)], 'part', 'saved before its signals were counted');
  assert.equal(r.body.marks[back(110)], undefined, 'never replayed');
});

test('[critical] every switch the replay reads: on is applied, off is not (15 Dec 2026: "on replay apply aakanum, off na apply aaka kudathu")', async () => {
  const E = await import('../../src/replay/engine/setup.js');
  const L = await import('../../src/strategy/btc-level-delta.js');
  const cats = [{ key: 'c1' }, { key: 'c2' }, { key: 'c5' }];
  const strat = { kind: 'strategy' as const, key: '80', account: 8, value: { enabled: true, name: 's', config: { trigger: 'signal', signal: { tf: '3m', methods: ['a'] }, delta: { max: 0.12 } } } };
  const set = (key: string, value: unknown) => ({ kind: 'setting' as const, key: `${key}@8`, account: 8, value });
  const level = { ...L.BTC_LEVEL_DELTA_DEFAULT, on: true };
  const on = [strat,
    set('signal_btc_level_delta', level), set('signal_trend_guard', { on: true, pct: 3, minutes: 240 }),
    set('signal_flow_skip', { on: true, from: '13:00', to: '17:30', funding: { on: true, line: 0.5 }, volume: { on: true, ratio: 2.09 } }),
    set('signal_wipe_skip', { on: true, maxOpen: 19, volRatio: 0.67, ivPts: 2.9, ivMinutes: 30, from: '07:00', to: '17:30' }),
    set('signal_distance_delta', { on: true, ref: 0.14, zoneLo: 0, zoneHi: 0.8, near: 1.1, fall: 0.1, zoneDelta: 0.08, fallDelta: 0.1 }),
    set('signal_weekend_delta', { on: true, am: 0.09, pm: 0.09 }),
    set('signal_leverage_by_price', { on: true, rows: [{ from: 50, leverage: 100 }], below: 200 }),
    set('signal_reentry', { sl: { on: true, from: '07:00', to: '16:29', entries: 2 }, tgt: { on: false, from: '07:00', to: '16:29', entries: 2 } }),
    set('daily_loss_limit_on', '1'),
  ];
  const off = [strat,
    set('signal_btc_level_delta', { ...level, on: false }), set('signal_trend_guard', { on: false, pct: 3, minutes: 240 }),
    set('signal_flow_skip', { on: false, from: '13:00', to: '17:30', funding: { on: true, line: 0.5 }, volume: { on: true, ratio: 2.09 } }),
    set('signal_wipe_skip', { on: false, maxOpen: 19, volRatio: 0.67, ivPts: 2.9, ivMinutes: 30, from: '07:00', to: '17:30' }),
    set('signal_distance_delta', { on: false, ref: 0.14 }), set('signal_weekend_delta', { on: false, am: 0.09, pm: 0.09 }),
    set('signal_reentry', { sl: { on: false, from: '07:00', to: '16:29', entries: 2 }, tgt: { on: false, from: '07:00', to: '16:29', entries: 2 } }),
    set('daily_loss_limit_on', '0'),
  ];
  const vOn = P.settingsOfAccount(on, 8) as any, vOff = P.settingsOfAccount(off, 8) as any;
  const fri = E.replayOf(vOn, 8, '2026-12-11', 0, cats), sat = E.replayOf(vOn, 8, '2026-12-12', 0, cats), none = E.replayOf(vOff, 8, '2026-12-11', 0, cats);
  // BTC-level delta: on, the engine gets the live table; off, never; on a weekend day the weekend delta wins, as live.
  assert.deepEqual((fri.settings.accounts[0] as any).level.levels, level.levels);
  assert.equal((sat.settings.accounts[0] as any).level, null);
  assert.match(sat.notes.join(' | '), /weekend delta wins/);
  assert.equal((none.settings.accounts[0] as any).level, null);
  assert.doesNotMatch(fri.notes.join(' | '), /BTC-level delta is on: not replayed/);
  // The rest, both ways.
  assert.equal(fri.flow.on, true); assert.equal(none.flow.on, false);
  assert.equal(fri.wipe.on, true); assert.equal(none.wipe.on, false);
  assert.deepEqual((fri.settings.accounts[0] as any).leverage, { on: true, rows: [{ from: 50, leverage: 100 }], below: 200 });
  assert.equal((none.settings.accounts[0] as any).leverage.on, false);
  assert.notEqual(fri.rule.rule, null); assert.equal(none.rule.rule, null);
  assert.ok(E.envOf(vOn, false).NSKIP); assert.equal(E.envOf(vOff, false).NSKIP, undefined);
  // What the engine cannot replay is said while on, and not while off.
  assert.match(fri.notes.join(' | '), /re-entry after SL is on: not replayed/);
  assert.match(fri.notes.join(' | '), /daily loss limit is on: not replayed/);
  assert.equal(none.notes.length, 0, none.notes.join(' | '));
});

test('[critical] burst buys in the replay (15 Dec 2026): the burst settings are not part of a replay\'s settings, so changing one makes no saved replay old', async () => {
  const seen = [
    { kind: 'setting' as const, key: 'signal_trend_guard', account: null, value: { on: true, pct: 3, minutes: 240 } },
    { kind: 'setting' as const, key: 'signal_burst_buy', account: null, value: { on: true, hits: 100 } },
    { kind: 'setting' as const, key: 'signal_burst_buy_2', account: null, value: { on: true, hits: 100 } },
    { kind: 'setting' as const, key: 'signal_burst_buy@7', account: 7, value: { on: false } },
    { kind: 'setting' as const, key: 'signal_burst_sell', account: null, value: { on: true, mode: 'paper' } },
  ];
  const v = P.settingsOfAccount(seen, 7) as any;
  assert.deepEqual(Object.keys(v.settings), ['signal_trend_guard']);
  const other = P.settingsOfAccount([seen[0]!, { ...seen[1]!, value: { on: false, hits: 50 } }], 7);
  assert.equal(P.fingerprint(v), P.fingerprint(other));
});

test('[critical] the Replay screen\'s burst buys: worked out from every account\'s replayed stops, with the burst settings as they are now', async () => {
  const day = '2026-12-08';
  const at = Date.parse(`${day}T04:30:00Z`);   // 10:00 IST
  // The records it reads, empty: no 10-second book that day, so the 1-minute board.
  await (await import('../../src/market/flow.js')).flowSchema();
  await (await import('../../src/market/quotes-10s.js')).quotes10sSchema();
  await (await import('../../src/market/option-snapshots.js')).optionSnapshotsSchema();
  const now = await P.settingsNow([1]);
  // 100 replayed stops on the call side in 100 seconds: a burst.
  await S.saveReplayDay({ account: 1, day, settingsHash: now.get(1)!, own: false, runId: 1, book: '1m', settingsAt: at, replayedAt: P.dayEndMs(day) + 60_000, note: '', engine: P.ENGINE, skips: COUNTED },
    Array.from({ length: 100 }, (_, i) => tradeOf({ entryAt: at - 3_600_000, exitAt: at + i * 1_000, by: 'sl', reason: 'option-sl', netInr: -5 })));
  const off = await call('GET', `/api/replay/burst?from=${day}&to=${day}`);
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.deepEqual(off.body.days[0].counted, [1]);
  assert.deepEqual(off.body.days[0].rows, [], 'the burst buy off: nothing');
  const rule = { on: true, mode: 'paper', hits: 100, windowMin: 3, rearmMin: 30, flowMax: null, delta: 0.6, legs: [{ lots: 2, targetPct: 100, stopPct: 50, holdMin: null, trail: null }], lastEntry: '17:20' };
  await query(`INSERT INTO settings (key, value) VALUES ('signal_burst_buy', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(rule)]);
  try {
    const r = await call('GET', `/api/replay/burst?from=${day}&to=${day}&account=1`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const d = r.body.days[0];
    assert.equal(d.book, '1m');
    assert.equal(d.rows.length, 1);
    assert.equal(d.rows[0].hits, 100);
    assert.equal(d.rows[0].buyAt, at + 60_000 * 2, 'the minute after the 100th stop (10:01:39)');
    // The test database keeps no option book: judged, and skipped for want of a strike -- said in the live words.
    assert.equal(d.rows[0].status, 'skipped');
    assert.match(d.rows[0].skipWhy, /^no CE strike near delta 0\.6 with an offer on the book$/);
    assert.equal(r.body.totals.skipped, 1);
    assert.equal(r.body.rule.hits, 100);
    const still = await P.settingsNow([1]);
    assert.equal(still.get(1), now.get(1), 'turning the burst buy on makes no saved replay old');
    // The burst sell's replay is gone with it (removed 24 Dec 2026).
    assert.equal((await call('GET', `/api/replay/burst-sell?from=${day}&to=${day}&account=1`)).status, 404);
    const bad = await call('GET', '/api/replay/burst?from=2026-01-01&to=2026-12-31');
    assert.equal(bad.status, 400);
  } finally {
    await query(`DELETE FROM settings WHERE key = 'signal_burst_buy'`);
  }
});

test('[critical] replay again from the start (16 Dec 2026: "replay again, not reused"): every account-day, the saved ones too; the default still reuses; picked up after a stop it does not redo its own', async () => {
  const W = await import('../../src/replay/worker.js');
  for (const r of await S.listRuns(100)) if (r.status === 'queued' || r.status === 'running') await S.cancelRun(r.id);
  const day = '2026-09-10';
  const h = (await P.settingsNow([1])).get(1)!;
  await S.saveReplayDay({ account: 1, day, settingsHash: h, own: false, runId: 1, book: '1m', settingsAt: 1, replayedAt: P.dayEndMs(day) + 60_000, note: '', engine: P.ENGINE, skips: COUNTED }, [tradeOf({ netInr: 5 })]);
  const reuse = await call('POST', '/api/replay/runs', { from: day, to: day, account: 1 });
  assert.equal(reuse.body.upToDate, true, 'the default: saved with these settings, reused');
  const again = await call('POST', '/api/replay/runs', { from: day, to: day, account: 1, fresh: true });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.upToDate, false);
  assert.equal(again.body.reused, 0);
  assert.deepEqual(again.body.run.work, [{ account: 1, day }]);
  assert.equal(again.body.run.fresh, true);
  const twice = await call('POST', '/api/replay/runs', { from: day, to: day, account: 1, fresh: true });
  assert.equal(twice.body.created, false, 'the same run already waiting is that run');
  const asked: string[] = [];
  const fake = async (job: { day: string }) => {
    asked.push(job.day);
    return { ok: true as const, book: '1m' as const, notes: [], ms: 1, counts: {}, skips: COUNTED,
      trades: [{ side: 'CE' as const, strike: 90000, lots: 1, entryAt: 1, entry: 10, exitAt: 2, exit: 1, by: 'tgt' as const, reason: 'option-tgt', netInr: 9, chargesInr: 0.5, method: 'm', tf: '3m' }] };
  };
  const run = (await S.takeRun(Date.now()))!;
  assert.equal(run.id, again.body.run.id);
  const t = run.requestedAt + 1_000;
  await W.doRun(run, fake as any, () => t);
  assert.deepEqual(asked, [day], 'replayed although saved');
  const saved = await S.replayDays(day, day, 1, new Map([[1, h]]));
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.replayedAt, t, 'replaced as a whole');
  // The same run picked up again after a stop: what it saved itself is not run again.
  asked.length = 0;
  await W.doRun({ ...run, status: 'running' }, fake as any, () => t + 1_000);
  assert.deepEqual(asked, []);
});

test('[critical] the entry guards read the perp as the live desk does (26 Dec 2026): the last trade heard against the minute an hour before, by the live rule\'s own line', async () => {
  const R = await import('../../src/replay/engine/replay.js');
  const { momentumGuardOf } = await import('../../src/strategy/types.js');
  // 26 Dec: 07:36 averaged 49,976.9; 08:35 averaged 49,580.5; the desk heard 49,577.5 at 08:36:02 and sold no put (down 399,
  // over 0.8% of the price now, 396.6); the finished minute's average reads down 396 -- under it.
  const g = momentumGuardOf(JSON.stringify({ iv: { on: false, pts: 15 }, on: true, bid: { on: true, min: 500 }, pct: 0.8, pts: 250, q15: { on: true, pct: 0.4 }, unit: 'pct', sides: 'both' }));
  const m = (hm: string) => Date.parse(`2026-12-26T${hm}:00+05:30`), t = m('08:36') + 2_000;
  const minutes = { at: [m('07:36'), m('08:35')], px: [49_976.9, 49_580.5] };
  const was = process.env.NOLA; process.env.NOLA = '1';
  try {
    const guard = R.guardOf(g, R.feedsOf([], []));
    R.setPerpReadsForTest({ minutes, samples: { at: [t - 5_000, t], px: [49_588, 49_577.5] } });
    assert.equal(R.perpNowAt(t), 49_577.5);
    assert.equal(R.perpMinutesBefore(t, 60), 49_976.9);
    assert.equal(guard(t, 'PE'), true, 'the desk\'s own sample: held back, as live');
    assert.equal(guard(t, 'CE'), false, 'a call after a fall');
    R.setPerpReadsForTest({ minutes });
    assert.equal(R.perpNowAt(t), 49_580.5, 'no sample: the finished minute');
    assert.equal(guard(t, 'PE'), false, 'down 396, under the line');
    // The 10-second book's BTC where there is no sample, at most 20 s old; the index's mark where the minute has no average.
    R.setPerpReadsForTest({ minutes: { at: [m('08:35')], px: [49_580.5] }, spot10: { at: [t - 2_000], px: [49_570] }, idxMark: { at: [m('07:36')], px: [49_990] } });
    assert.equal(R.perpNowAt(t), 49_570);
    assert.equal(R.perpNowAt(t + 25_000), 49_580.5, 'stale: the minute');
    assert.equal(R.perpMinutesBefore(t, 60), 49_990);
    assert.equal(R.perpMinutesBefore(t, 61), null);
    // The trend guard on the same reads, from its own time.
    R.setPerpReadsForTest({ minutes, samples: { at: [t], px: [49_577.5] } });
    assert.equal(R.trendGuardHolds({ pct: 0.75, minutes: 60 }, t, 'PE'), true, 'down 0.80% over the hour');
    assert.equal(R.trendGuardHolds({ pct: 0.85, minutes: 60 }, t, 'PE'), false);
    assert.equal(R.trendGuardHolds({ pct: 0.75, minutes: 60, from: '09:00' }, t, 'PE'), false, 'before its time');
    assert.equal(R.trendGuardHolds({ pct: 0.75, minutes: 60 }, t, 'CE'), false);
  } finally {
    if (was === undefined) delete process.env.NOLA; else process.env.NOLA = was;
    R.setPerpReadsForTest({});
  }
});

test('[critical] the fast move exit on the desk\'s own perp samples (22 Dec 2026): judged at each look since the last row, as the desk; null where the samples do not reach', async () => {
  const R = await import('../../src/replay/engine/replay.js');
  // 22 Dec: BTC 45,581 at 10:46:03; 45,189 at 10:56:03 (-0.86%), 45,225 at 10:56:10 (-0.78%). Line 0.8% / 10 min / 1.5% near.
  const t0 = Date.parse('2026-12-22T10:46:03+05:30'), m = { pct: 0.8, minutes: 10, nearPct: 1.5 };
  const at: number[] = [], px: number[] = [];
  for (let t = t0 - 60_000; t <= t0 + 600_000 + 10_000; t += 5_000) { at.push(t); px.push(t <= t0 ? 45_581 : t === t0 + 600_000 ? 45_189 : 45_225); }
  const s = { at, px };
  const row = t0 + 600_000 + 7_000;  // the 10-second row after the look at 10:56:03
  assert.equal(R.sampledMoveHit(s, row, 10_000, t0 - 3_600_000, 'PE', 44_600, m), true, 'the 10:56:03 look crossed the line: bought back at this row');
  assert.equal(R.sampledMoveHit(s, row + 10_000, 10_000, t0 - 3_600_000, 'PE', 44_600, m), false, 'the looks since the last row did not');
  assert.equal(R.sampledMoveHit(s, row, 10_000, t0 - 3_600_000, 'CE', 46_000, m), false, 'a call gains from a fall');
  assert.equal(R.sampledMoveHit(s, row, 10_000, t0 - 3_600_000, 'PE', 44_000, m), false, 'a strike 2.6% away is not near');
  assert.equal(R.sampledMoveHit(s, row, 10_000, t0 + 300_000, 'PE', 44_600, m), false, 'sold at 10:51: the move counts from its entry only');
  assert.equal(R.sampledMoveHit(s, t0 + 3_600_000, 10_000, t0, 'PE', 44_600, m), null, 'no sample within 15 s: judged as before');
  assert.equal(R.sampledMoveHit({ at: [], px: [] }, row, 10_000, t0, 'PE', 44_600, m), null);
  assert.equal(R.sampleAt(s, t0 + 2_000, 15_000), 45_581);
});
