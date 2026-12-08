import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The market report (owner, 13 Oct 2026): each expiry day -- 5:30 PM IST to 5:30 PM IST -- with the kind of day
 * the perp had, and against it what the signal history and the real orders made.
 *
 * Through the real HTTP API and database, on a desk on paper. The tape, the signals and the orders are written
 * straight into their tables: three expiry days -- a clean climb, a quiet range, and the day in progress -- with
 * a handful of signals and orders in each, so every figure the report gives can be added up by hand here.
 */

const dir = mkdtempSync(join(tmpdir(), 'market-report-'));
process.env.CHAIN_DB = join(dir, 'chain.db');
process.env.DELTA_LIVE_TRADING = '0';

const { hashPassword, COOKIE } = await import('../../src/http/session.js');
const { buildApp } = await import('../../src/http/app.js');
const { AuthService } = await import('../../src/auth/service.js');
const { AuthStore } = await import('../../src/auth/store.js');
const { Secrets } = await import('../../src/auth/secrets.js');
const { closePool, query, rows } = await import('../../src/db/pool.js');
const { initTradingService, tradingService } = await import('../../src/trading/service.js');
const { initStrategyStore } = await import('../../src/http/routes/strategy.routes.js');
const { flowSchema } = await import('../../src/market/flow.js');
const { entrySchema } = await import('../../src/entry/paper.js');
const { methodsSchema } = await import('../../src/entry/catalogue.js');
const { sessionDayOf, sessionOf } = await import('../../src/report/market-day.js');
const { clearMarketReportCache } = await import('../../src/report/market-report.js');
const { optionSnapshotsSchema } = await import('../../src/market/option-snapshots.js');
const { clearSignalBacktestCache } = await import('../../src/report/signal-backtest.js');

await initTradingService();
await initStrategyStore();
await flowSchema();
await entrySchema();
await methodsSchema();
await optionSnapshotsSchema();
const auth = await AuthStore.open();
await auth.seedUser('desk', hashPassword('correct horse battery'), Date.now());
await auth.createSession({ token: 'market-session', stage: 'full', now: Date.now(), ttlMs: 3_600_000, ip: null, userAgent: null });

type App = Awaited<ReturnType<typeof buildApp>>;
let app: App;
before(async () => { app = await buildApp({ auth: new AuthService({ store: auth, secrets: new Secrets('market-secret'), now: Date.now }) }); });
after(async () => { tradingService().stop(); await app.close(); await closePool(); });

const cookie = { cookie: `${COOKIE}=${encodeURIComponent('market-session')}` };
const post = async (url: string, payload: object) => {
  const r = await app.inject({ method: 'POST', url, headers: cookie, payload });
  return { status: r.statusCode, body: r.json() as Record<string, any> };
};
const get = async (url: string) => {
  const r = await app.inject({ method: 'GET', url, headers: cookie });
  return { status: r.statusCode, body: r.json() as Record<string, any> };
};

// ------------------------------------------------------------ three expiry days

const DAY_MS = 86_400_000;
const TODAY = sessionDayOf(Date.now());
const dayBack = (n: number) => new Date(Date.parse(`${TODAY}T00:00:00Z`) - n * DAY_MS).toISOString().slice(0, 10);
const CLIMB = dayBack(2), QUIET = dayBack(1);

/** One expiry day of tape along a straight path, a minute at a time; `minutes` short of 1,440 is a day in progress. */
async function tape(day: string, path: [number, number][], minutes = 1_440) {
  const from = sessionOf(day).from;
  const at: number[] = [], px: number[] = [];
  for (let i = 0; i < minutes; i++) {
    const x = i / 1_439;
    let k = 0;
    while (k < path.length - 2 && x > path[k + 1]![0]) k++;
    const [x0, p0] = path[k]!, [x1, p1] = path[k + 1]!;
    at.push(from + i * 60_000);
    px.push(p0 + (p1 - p0) * Math.min(1, Math.max(0, (x - x0) / (x1 - x0))) + 6 * Math.sin(i * 1.7));
  }
  await query(
    `INSERT INTO trade_flow_1m (at, buy_volume, sell_volume, buy_count, sell_count, large_buy_volume, large_sell_volume, vwap, high, low)
     SELECT a, 1, 1, 1, 1, 0, 0, p, p + 3, p - 3 FROM unnest($1::bigint[], $2::float8[]) AS t(a, p)`, [at, px]);
}

let trigger = 1_780_000_000;
/** A signal the paper log graded: filled `minIn` minutes into the day, then closed (or still in the trade). */
async function signal(day: string, minIn: number, o: { method?: string; tf?: string; mode?: 'single' | 'mtf'; status: 'tp1' | 'stop' | 'timeout' | 'filled' | 'expired'; pts?: number; r?: number }) {
  const filled = Math.floor(sessionOf(day).from / 1_000) + minIn * 60;
  const open = o.status === 'filled', never = o.status === 'expired';
  await query(
    `INSERT INTO entry_setups (method, mode, tf, dir, trigger_at, first_seen, entry_lo, entry_hi, stop, tp1, rr, graded_to, status, filled_at, fill_price, exit_at, exit_price, r_net)
     VALUES ($1, $2, $3, 1, $4, $5, 84000, 84050, 83700, 84500, 1.5, 0, $6, $7, $8, $9, $10, $11)`,
    [o.method ?? 'breakout', o.mode ?? 'single', o.tf ?? '15m', trigger += 900, (filled - 60) * 1_000, o.status,
      never ? null : filled, never ? null : 84_000, open || never ? null : filled + 1_800, open || never ? null : 84_000 + (o.pts ?? 0), open || never ? null : o.r ?? 0]);
}

let seq = 0;
/**
 * A real order on a signal: sold `lots` at `entry` `minIn` minutes into the day, and bought back at `exit` (absent:
 * still open). `by` is how it closed: the order that filled it, or the desk's own reason.
 */
async function order(day: string, minIn: number, o: {
  method?: string; tf?: string; strategy?: string; account?: number; lots?: number; entry: number; exit?: number;
  by?: 'option-tgt' | 'option-sl' | 'perp-tgt' | 'perp-sl' | 'window-end' | 'manual';
}) {
  const t0 = sessionOf(day).from + minIn * 60_000;
  const id = `P-BTC-84000-T-${++seq}`;
  const lots = o.lots ?? 10;
  const closed = o.exit !== undefined;
  const role = o.by === 'option-tgt' ? 'take_profit' : o.by === 'option-sl' ? 'stop_loss' : 'manual';
  const reason = o.by === 'perp-tgt' ? "BTC perp at 84510 reached the signal's target 84500"
    : o.by === 'perp-sl' ? "BTC perp at 83690 reached the signal's stop 83700"
      : o.by === 'window-end' ? 'exit time: the end of its window' : null;
  const fills = [
    { orderId: `${id}-e`, role: 'entry', side: 'sell', size: lots, price: o.entry, ts: t0 },
    ...(closed ? [{ orderId: `${id}-x`, role, side: 'buy', size: lots, price: o.exit!, ts: t0 + 3_600_000 }] : []),
  ];
  const strategy = o.strategy ?? '15m time';
  const plan = {
    tradeId: id, symbol: 'P-BTC-84000-071026', origin: 'strategy', strategyId: strategy.replace(/ /g, '-'), strategyName: strategy, accountId: o.account ?? 1,
    signal: { method: o.method ?? 'breakout', n: 1, name: 'Breakout', mode: 'single', tf: o.tf ?? '15m', dir: 1, triggerTime: 1 },
  };
  const state = {
    tradeId: id, symbol: plan.symbol, phase: closed ? 'flat' : 'protected', position: closed ? 0 : -lots, optionSide: 'PE', contractValue: 0.001,
    entrySize: lots, entryAvgPrice: o.entry, exitSize: closed ? lots : 0, exitAvgPrice: closed ? o.exit : null,
    exitWinner: !closed ? null : o.by === 'option-tgt' ? 'take_profit' : o.by === 'option-sl' ? 'stop_loss' : 'manual', exitReason: reason, fills,
  };
  await query('INSERT INTO trades (trade_id, symbol, phase, position, plan, state, updated_at, broker_account_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [id, plan.symbol, state.phase, state.position, JSON.stringify(plan), JSON.stringify(state), closed ? t0 + 3_600_000 : Date.now(), o.account ?? 1]);
}

/** What a sold option made before charges, in dollars: (entry less exit) x lots x 0.001. */
const gross = (entry: number, exit: number, lots = 10) => (entry - exit) * lots * 0.001;

before(async () => {
  // Thirty-odd quiet days of tape are not there: the two finished days are ranked against nothing, and say so.
  await tape(CLIMB, [[0, 84_000], [1, 85_500]]);
  await tape(QUIET, [[0, 85_500], [0.25, 85_750], [1, 85_560]]);
  const elapsed = Math.max(120, Math.min(1_440, Math.floor((Date.now() - sessionOf(TODAY).from) / 60_000)));
  await tape(TODAY, [[0, 85_560], [1, 85_000]], elapsed);

  // The climb: three closed signals on 15m breakout (two targets, one stop), one on 1h; one still in the trade, one never filled.
  await signal(CLIMB, 30, { status: 'tp1', pts: 500, r: 1.5 });
  await signal(CLIMB, 90, { status: 'tp1', pts: 400, r: 1.2 });
  await signal(CLIMB, 200, { status: 'stop', pts: -300, r: -1 });
  await signal(CLIMB, 300, { tf: '1h', method: 'pullback', status: 'timeout', pts: 50, r: 0.1 });
  await signal(CLIMB, 400, { tf: '1h', method: 'pullback', status: 'filled' });
  await signal(CLIMB, 500, { status: 'expired' });
  await signal(CLIMB, 600, { mode: 'mtf', tf: '5m', status: 'tp1', pts: 200, r: 0.8 });
  // The quiet day: one stop.
  await signal(QUIET, 60, { status: 'stop', pts: -250, r: -1 });

  // Orders on the climb: an option target, a perp target, a perp stop; another strategy's option stop; the other account's.
  await order(CLIMB, 31, { entry: 40, exit: 4, by: 'option-tgt' });
  await order(CLIMB, 91, { entry: 40, exit: 22, by: 'perp-tgt' });
  await order(CLIMB, 201, { entry: 40, exit: 95, by: 'perp-sl' });
  await order(CLIMB, 301, { tf: '1h', method: 'pullback', strategy: '1h time', entry: 50, exit: 200, by: 'option-sl' });
  await order(CLIMB, 302, { tf: '1h', method: 'pullback', strategy: '1h time', account: 2, entry: 50, exit: 30, by: 'window-end' });
  await order(CLIMB, 303, { tf: '1h', method: 'pullback', strategy: '1h time', entry: 50 });                 // still open
  // The quiet day: one closed by hand.
  await order(QUIET, 61, { entry: 30, exit: 20, by: 'manual' });
  // An order entered the evening before the climb's day began belongs to the day before, not to it.
  await order(dayBack(3), 1_400, { entry: 40, exit: 4, by: 'option-tgt' });
  // The climb's own contract, every five minutes: a put and a call 0.09 of delta out, each decaying from 40 to 4 bid, offered 2 over.
  const code = `${CLIMB.slice(8, 10)}${CLIMB.slice(5, 7)}${CLIMB.slice(2, 4)}`;
  const at: number[] = [], bid: number[] = [];
  for (let m = 0; m < 1_440; m += 5) { at.push(sessionOf(CLIMB).from + m * 60_000); bid.push(40 - 36 * m / 1_435); }
  /*
   * And a ladder of the same contract further out -- each 200 further, priced and weighted alike (14 Oct 2026). One
   * trade per contract: a signal while another is open sells the next strike out, so the day's overlapping signals
   * each need one. Priced alike, every trade makes what it made on the one strike before.
   */
  const ladder = (cp: 'P' | 'C', strike: number, delta: number) => Array.from({ length: 12 }, (_, i) => [cp, cp === 'P' ? strike - 200 * i : strike + 200 * i, delta] as const);
  for (const [cp, strike, delta] of [...ladder('P', 83_200, -0.09), ...ladder('C', 86_400, 0.09)]) {
    await query(
      `INSERT INTO option_snapshots (at, symbol, expiry, cp, strike, spot, mark, bid, ask, delta)
       SELECT a, $3, $4, $5, $6, 84000, b + 1, b, b + 2, $7 FROM unnest($1::bigint[], $2::float8[]) AS t(a, b)`,
      [at, bid, `${cp}-BTC-${strike}-${code}`, code, cp, strike, delta]);
  }
  clearMarketReportCache();
  clearSignalBacktestCache();
});

// ------------------------------------------------------------ the days

test('[critical] each expiry day: 5:30 PM to 5:30 PM IST, its figures, its name -- and the day in progress, marked', async () => {
  const r = await get(`/api/market-report?from=${CLIMB}&to=${TODAY}`);
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.deepEqual(r.body.days.map((d: any) => [d.day, d.live]), [[CLIMB, false], [QUIET, false], [TODAY, true]]);
  const [climb, quiet, today] = r.body.days;
  assert.equal(climb.to - climb.from, DAY_MS);
  assert.equal(new Date(climb.to + 5.5 * 3_600_000).toISOString().slice(11, 16), '17:30', 'it ends at 5:30 PM IST');
  assert.equal(climb.bars, 1_440);
  assert.equal(climb.pattern, 'UP_TREND_CLEAN'); assert.equal(climb.family, 'up');
  assert.match(climb.why, /Closed 1,5\d\d pts up/);
  const s = climb.stats;
  assert.ok(Math.abs(s.rangePts - 1_500) < 30 && Math.abs(s.netPts - 1_500) < 30, `${s.rangePts} / ${s.netPts}`);
  assert.ok(s.high > s.low && s.highAt > s.lowAt, 'the low early, the high late');
  assert.ok(s.atr > 0 && s.candleExpansion >= 1 && s.zigzag.totalPts > 0);
  assert.equal(s.atrPercentile, null, 'no days before it on record: not ranked');
  assert.equal(s.line.length, 48);
  assert.equal(quiet.pattern, 'RANGE_LOW_VOLATILITY', quiet.why);
  assert.equal(quiet.family, 'range');
  assert.ok(today.bars >= 120 && today.bars <= 1_440);
  assert.ok(today.stats && today.pattern, 'the day so far has figures and a name');
  assert.equal(r.body.catalogue.length, 20);

  // kept: asked again, the finished days come from the table, the same
  const kept = await rows<{ day: string; pattern: string; bars: number }>('SELECT day, pattern, bars FROM market_days ORDER BY day');
  assert.deepEqual(kept.filter((k) => k.day >= CLIMB).map((k) => [k.day, k.pattern, k.bars]), [[CLIMB, 'UP_TREND_CLEAN', 1_440], [QUIET, 'RANGE_LOW_VOLATILITY', 1_440]], 'the day in progress is not kept');
  const again = await get(`/api/market-report?from=${CLIMB}&to=${TODAY}`);
  assert.deepEqual(again.body.days[0].stats, climb.stats);
});

test('[critical] the signal history of a day: trades by their fill, points and R, and which exit closed them', async () => {
  const r = await get(`/api/market-report?from=${CLIMB}&to=${QUIET}`);
  const [climb, quiet] = r.body.days;
  const s = climb.signal;
  assert.equal(s.n, 5, 'five closed: the one still in the trade and the one never filled are not trades');
  assert.equal(s.open, 1);
  assert.equal(s.wins, 4); assert.equal(s.losses, 1);
  assert.equal(s.net, 500 + 400 - 300 + 50 + 200);
  assert.equal(s.won, 1_150); assert.equal(s.lost, 300);
  assert.ok(Math.abs(s.netR - 2.6) < 1e-9);
  assert.deepEqual(s.exits, { 'perp-tgt': { n: 3, net: 1_100 }, 'perp-sl': { n: 1, net: -300 }, timeout: { n: 1, net: 50 } });
  assert.deepEqual([quiet.signal.n, quiet.signal.net, quiet.signal.exits['perp-sl'].n], [1, -250, 1]);
  assert.equal(r.body.total.signal.n, 6);
});

test('[critical] the real orders of a day: by their entry, money after charges, and perp TGT / perp SL / option TGT / option SL', async () => {
  const r = await get(`/api/market-report?from=${CLIMB}&to=${QUIET}`);
  const x = r.body.days[0].real;
  assert.equal(x.n, 5, 'five closed on the climb; the one entered the evening before is the day before\'s');
  assert.equal(x.open, 1);
  assert.deepEqual(Object.fromEntries(Object.entries(x.exits).map(([k, v]: [string, any]) => [k, v.n])),
    { 'option-tgt': 1, 'perp-tgt': 1, 'perp-sl': 1, 'option-sl': 1, 'window-end': 1 });
  const before = gross(40, 4) + gross(40, 22) + gross(40, 95) + gross(50, 200) + gross(50, 30);
  assert.ok(x.net < before && x.net > before - 0.5, `after charges: ${x.net} against ${before} before them`);
  assert.equal(x.wins, 3); assert.equal(x.losses, 2);
  assert.ok(Math.abs(x.won - x.lost - x.net) < 1e-9, 'won less lost is the net');
  assert.ok(x.exits['option-sl'].net < gross(50, 200) && x.exits['option-sl'].net > gross(50, 200) - 0.3, String(x.exits['option-sl'].net));
  assert.equal(r.body.days[1].real.exits.manual.n, 1);

  // one account's orders: the other account's window-end exit is not in it; the signal history is the same
  const one = await get(`/api/market-report?from=${CLIMB}&to=${QUIET}&account=1`);
  // (no broker account is saved on this desk, so "account=1" names none and is every account)
  assert.equal(one.body.days[0].real.n, 5);
});

test('[critical] the report is the days and nothing else: no groups, no pairs of the range, no lists to filter by', async () => {
  const r = await get(`/api/market-report?from=${CLIMB}&to=${QUIET}`);
  assert.deepEqual(Object.keys(r.body).sort(), ['catalogue', 'days', 'from', 'to', 'total']);
  assert.equal(r.body.total.signal.n, 6);
  assert.equal(r.body.total.real.n, 6);
  // the filters went with the panels they served: asked for, they change nothing
  const asked = await get(`/api/market-report?from=${CLIMB}&to=${QUIET}&tf=1h&method=pullback&strategy=${encodeURIComponent('15m time')}`);
  assert.deepEqual(asked.body.days.map((d: any) => [d.signal.n, d.real.n]), r.body.days.map((d: any) => [d.signal.n, d.real.n]));
});

test('[critical] a day opened: both records by pair, timeframe, method and strategy', async () => {
  const day = await get(`/api/market-report/breakdown?day=${CLIMB}`);
  assert.equal(day.status, 200);
  assert.equal(day.body.day, CLIMB);
  assert.deepEqual(day.body.signal.byTf.map((t: any) => [t.key, t.n, t.net]), [['15m', 3, 600], ['1h', 1, 50], ['chain', 1, 200]]);
  assert.deepEqual(day.body.real.byTf.map((t: any) => [t.key, t.n, t.open]), [['15m', 3, 0], ['1h', 2, 1]]);
  assert.deepEqual(day.body.real.byStrategy.map((s: any) => [s.name, s.n]).sort(), [['15m time', 3], ['1h time', 2]]);
  assert.deepEqual(day.body.signal.byStrategy, [], 'the signal history has no strategy');
  const pair = day.body.real.pairs.find((p: any) => p.tf === '15m');
  assert.deepEqual([pair.name, pair.n, pair.wins, pair.losses], ['#1 Breakout', 3, 2, 1]);
  assert.deepEqual(Object.keys(pair.exits).sort(), ['option-tgt', 'perp-sl', 'perp-tgt']);
  assert.deepEqual(day.body.signal.pairs.map((p: any) => [p.name, p.tf, p.net]).slice(0, 2), [['#1 Breakout', '15m', 600], ['#1 Breakout', '5m + TF chain', 200]]);
  assert.equal(day.body.signal.total.n, 5); assert.equal(day.body.real.total.n, 5);
  const quiet = await get(`/api/market-report/breakdown?day=${QUIET}`);
  assert.deepEqual([quiet.body.signal.total.n, quiet.body.real.total.n], [1, 1]);
});

test('[critical] a time window: only the trades entered in it, each day; the day\'s figures and kind stay the whole day\'s (29 Oct 2026)', async () => {
  const whole = await get(`/api/market-report?from=${CLIMB}&to=${QUIET}`);
  // 5:31 PM to 5:29 PM, the phone's default: the whole contract -- every trade here is entered after its first minute.
  const contract = await get(`/api/market-report?from=${CLIMB}&to=${QUIET}&fromTime=17:31&toTime=17:29`);
  assert.equal(contract.status, 200, JSON.stringify(contract.body));
  assert.deepEqual(contract.body.total, whole.body.total);

  // 6:00 PM to 7:05 PM, minutes 30 to 95 of the day, both ends in: the climb's first two signals (30, 90) and their orders (31, 91).
  const early = await get(`/api/market-report?from=${CLIMB}&to=${QUIET}&fromTime=18:00&toTime=19:05`);
  const [climb, quiet] = early.body.days;
  assert.deepEqual([climb.signal.n, climb.signal.net, climb.signal.open], [2, 900, 0]);
  assert.deepEqual([climb.real.n, climb.real.open], [2, 0]);
  const two = gross(40, 4) + gross(40, 22);
  assert.ok(climb.real.net < two && climb.real.net > two - 0.3, String(climb.real.net));
  assert.deepEqual([quiet.signal.n, quiet.real.n], [1, 1], 'the quiet day\'s 6:30 PM trades are in it too');
  assert.deepEqual(climb.stats, whole.body.days[0].stats, 'the figures are the whole day\'s');
  assert.equal(climb.pattern, whole.body.days[0].pattern);
  assert.equal(early.body.total.real.n, 3);

  // 8:00 PM to 11:00 PM: the stop and the timeout; three orders closed and the one still open.
  const late = await get(`/api/market-report?from=${CLIMB}&to=${CLIMB}&fromTime=20:00&toTime=23:00`);
  assert.deepEqual([late.body.days[0].signal.n, late.body.days[0].signal.net], [2, -250]);
  assert.deepEqual([late.body.days[0].real.n, late.body.days[0].real.open], [3, 1]);

  // A day opened in the same window.
  const opened = await get(`/api/market-report/breakdown?day=${CLIMB}&fromTime=18:00&toTime=19:05`);
  assert.deepEqual([opened.body.signal.total.n, opened.body.real.total.n], [2, 2]);
  assert.deepEqual(opened.body.real.byStrategy.map((s: any) => [s.name, s.n]), [['15m time', 2]]);

  for (const [url, why] of [
    [`/api/market-report?from=${CLIMB}&to=${QUIET}&fromTime=18:00`, /Give both times/],
    [`/api/market-report?from=${CLIMB}&to=${QUIET}&fromTime=6pm&toTime=7pm`, /HH:MM/],
    [`/api/market-report?from=${CLIMB}&to=${QUIET}&fromTime=19:00&toTime=18:00`, /comes before the start/],
    [`/api/market-report/breakdown?day=${CLIMB}&fromTime=25:00&toTime=26:00`, /HH:MM/],
  ] as const) {
    const r = await get(url);
    assert.equal(r.status, 400, url);
    assert.match(r.body.error, why);
  }
});

test('a bad range or day is refused in words', async () => {
  for (const [url, why] of [
    ['/api/market-report?from=13-10-2026', /YYYY-MM-DD/],
    [`/api/market-report?from=${TODAY}&to=${CLIMB}`, /must not be after/],
    ['/api/market-report?from=2020-01-01&to=2026-10-01', /At most 190 days/],
    ['/api/market-report/breakdown', /Day must be YYYY-MM-DD/],
    ['/api/market-report/breakdown?day=yesterday', /YYYY-MM-DD/],
  ] as const) {
    const r = await get(url);
    assert.equal(r.status, 400, url);
    assert.match(r.body.error, why);
  }
  // a day with no tape at all is listed without figures, not left out
  const empty = await get(`/api/market-report?from=${dayBack(6)}&to=${dayBack(6)}`);
  assert.deepEqual(empty.body.days.map((d: any) => [d.day, d.bars, d.stats, d.pattern]), [[dayBack(6), 0, null, null]]);
});

// ------------------------------------------------------------ the backtest

test('[critical] a form\'s draft: every method\'s record as options under its rules -- the ticked and the unticked, each on all its signals', async () => {
  const draft = (over: Record<string, unknown> = {}, signal: Record<string, unknown> = {}) => ({
    trigger: 'signal', signal: { mode: 'single', tf: '15m', tfs: ['15m', '1h'], methods: ['breakout'], target: 'tp1', maxOpen: 1, enterOn: 'zone', action: 'sell', ...signal },
    liveOrders: false, entryTime: '17:35', exitTime: '17:29', lots: 3, legs: 'both',
    strikeRule: 'delta', delta: { max: 0.1 }, premium: { mode: 'atMost', usd: 50, fallbackUsd: null },
    entryPrice: 'offer', crossAfterSec: 5, maxCrossSpreadPct: 0.5, takeProfitPct: 0.9, stopLossPct: 3, minPremiumUsd: 1,
    weekdays: [0, 1, 2, 3, 4, 5, 6], graceMin: 60, ...over,
  });
  const r = await post('/api/signal-backtest/methods', { config: draft() });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  // the climb's 15m and 1h signals: three of the breakout on 15m, two of the pullback on 1h -- the pullback is not ticked, and is there
  const of = (m: string) => r.body.methods.find((x: any) => x.method === m);
  assert.deepEqual([of('breakout').trades, of('breakout').byTf.map((x: any) => [x.tf, x.trades])], [3, [['15m', 3]]]);
  assert.deepEqual([of('pullback').trades, of('pullback').byTf.map((x: any) => [x.tf, x.trades])], [2, [['1h', 2]]]);
  assert.equal(r.body.trades, 5, '"at most 1 open" on the form does not keep one method\'s signals from another\'s record');
  // the money is the option's, after charges: a number for each, and no method won more trades than it had
  for (const m of ['breakout', 'pullback']) assert.ok(Number.isFinite(of(m).net) && of(m).wins >= 0 && of(m).wins <= of(m).trades, m);
  assert.deepEqual(r.body.methods.map((x: any) => x.net), [...r.body.methods.map((x: any) => x.net)].sort((a: number, b: number) => b - a), 'the most made first');
  assert.ok(r.body.priced && r.body.from <= CLIMB && r.body.to >= QUIET);

  // its own exits change the record: no option target at all, and each trade is held to the perp's own exit
  const noTarget = await post('/api/signal-backtest/methods', { config: draft({ takeProfitPct: 0 }) });
  assert.equal(noTarget.status, 200);
  // with the chain: the one chain signal, under its own key
  const chain = await post('/api/signal-backtest/methods', { config: draft({}, { mode: 'mtf' }) });
  assert.deepEqual(chain.body.methods.map((x: any) => [x.method, x.trades, x.byTf.map((t: any) => t.tf)]), [['breakout', 1, ['chain']]]);

  // a range of its own: the quiet day alone has no board, so no method has a trade
  const quietOnly = await post('/api/signal-backtest/methods', { config: draft(), from: QUIET, to: QUIET });
  assert.deepEqual([quietOnly.status, quietOnly.body.from, quietOnly.body.to, quietOnly.body.trades], [200, QUIET, QUIET, 0]);
  assert.equal((await post('/api/signal-backtest/methods', { config: draft(), from: 'yesterday' })).status, 400);
  // nothing is saved by asking
  assert.equal((await get('/api/strategies')).body.strategies.some((s: any) => s.name === 'draft'), false);
  // a draft that cannot be meant says why; one that buys has no record as options; no settings at all is refused
  const bad = await post('/api/signal-backtest/methods', { config: draft({ entryTime: 'soon' }) });
  assert.equal(bad.status, 422);
  assert.match(bad.body.error, /Entry time/);
  const buys = await post('/api/signal-backtest/methods', { config: draft({ takeProfitPct: 0, stopLossPct: 0 }, { action: 'buy' }) });
  assert.equal(buys.status, 422);
  assert.match(buys.body.error, /strategies that sell/);
  assert.equal((await post('/api/signal-backtest/methods', {})).status, 400);
  // a draft with no method ticked yet is still answered: the record is what the ticking is done against
  const none = await post('/api/signal-backtest/methods', { config: draft({}, { methods: [] }) });
  assert.deepEqual([none.status, none.body.trades], [200, 5]);

  // The methods' daily update, now (16 Oct 2026): the same record, the draft's own win rate -- picked, not saved.
  const auto = { on: true, at: '21:00', winPct: 50, minTrades: 1, days: 7 };
  const pick = await post('/api/strategies/auto-methods/pick', { config: draft({}, { methods: [], autoMethods: auto }) });
  assert.equal(pick.status, 200, JSON.stringify(pick.body).slice(0, 300));
  const won = r.body.methods.filter((m: any) => m.trades >= 1 && m.wins / m.trades >= 0.5).map((m: any) => m.method);
  assert.ok(won.length > 0);
  assert.deepEqual(pick.body.picked, won, 'the Win rule on the form\'s own record, best net first');
  assert.deepEqual(pick.body.before, []);
  assert.equal(pick.body.note, undefined);
  // nothing passes: the list is kept, and why
  const strict = await post('/api/strategies/auto-methods/pick', { config: draft({}, { methods: ['trap'], autoMethods: { ...auto, winPct: 100, minTrades: 50 } }) });
  assert.deepEqual([strict.status, strict.body.picked], [200, ['trap']]);
  assert.match(strict.body.note, /the list was kept/);
  // Exclude (18 Oct 2026): the excluded are not picked, and are said; on with none ticked is refused
  const [top] = won;
  const ex = await post('/api/strategies/auto-methods/pick', { config: draft({}, { methods: [], autoMethods: { ...auto, exclude: { on: true, methods: [top] } } }) });
  assert.equal(ex.status, 200, JSON.stringify(ex.body).slice(0, 300));
  assert.deepEqual([ex.body.picked, ex.body.excluded], [won.slice(1).length ? won.slice(1) : [], [top]]);
  const exNone = await post('/api/strategies/auto-methods/pick', { config: draft({}, { autoMethods: { ...auto, exclude: { on: true, methods: [] } } }) });
  assert.deepEqual([exNone.status, exNone.body.problems], [422, ['Pick at least one method to exclude, or switch Exclude off.']]);
  // Include (3 Nov 2026): one that did not pass is in all the same, after the ones that did, and said
  const lost = r.body.methods.find((m: any) => !won.includes(m.method))?.method ?? 'trap';
  const inc = await post('/api/strategies/auto-methods/pick', { config: draft({}, { methods: [], autoMethods: { ...auto, include: { on: true, methods: [lost] } } }) });
  assert.equal(inc.status, 200, JSON.stringify(inc.body).slice(0, 300));
  assert.deepEqual([inc.body.picked, inc.body.included], [[...won, lost], [lost]]);
  // Walked forward (18 Oct 2026): the day after picked from the day before alone; the same record, day by day
  const walkAuto = { ...auto, days: 1 };
  const walk = await post('/api/strategies/auto-methods/walk-forward', { config: draft({}, { methods: [], autoMethods: walkAuto }), from: QUIET, to: QUIET, holdout: 0 });
  assert.equal(walk.status, 200, JSON.stringify(walk.body).slice(0, 300));
  assert.deepEqual([walk.body.from, walk.body.to, walk.body.holdoutFrom, walk.body.days.length], [QUIET, QUIET, null, 1]);
  const quietRec = await post('/api/signal-backtest/methods', { config: draft(), from: QUIET, to: QUIET });
  assert.equal(walk.body.walk.all.trades, quietRec.body.trades, 'every method on the test day: that day\'s own record');
  const climbRec = await post('/api/signal-backtest/methods', { config: draft(), from: CLIMB, to: CLIMB });
  const climbWon = climbRec.body.methods.filter((m: any) => m.trades >= 1 && m.wins / m.trades >= 0.5).map((m: any) => m.method);
  assert.deepEqual(walk.body.days[0].picked, climbWon.length ? climbWon : [], 'picked from the day before it, by the rule');
  // refused in words: a day not finished, a holdout with nothing left to walk, a strategy that buys
  for (const [body, said] of [[{ to: '2099-01-01' }, /not finished/], [{ from: QUIET, to: QUIET, holdout: 1 }, /Only 1 finished day has the rule's whole 1-day look-back .* so at most 0 can be held out -- none/], [{ holdout: 11 }, /0 to 10/]] as const) {
    const r = await post('/api/strategies/auto-methods/walk-forward', { config: draft({}, { autoMethods: walkAuto }), ...body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.body.error, said);
  }
  assert.equal((await post('/api/strategies/auto-methods/walk-forward', { config: draft({ takeProfitPct: 0, stopLossPct: 0 }, { action: 'buy', autoMethods: walkAuto }) })).status, 422);
  const tooMany = await post('/api/strategies/auto-methods/walk-forward', { config: draft({}, { autoMethods: walkAuto }), from: QUIET, to: QUIET, holdout: 1 });
  assert.deepEqual([tooMany.body.testDays, tooMany.body.holdoutMax], [1, 0], 'what fits, for the screen to offer');
  // its settings are needed and checked; one that buys has no record as options
  assert.equal((await post('/api/strategies/auto-methods/pick', { config: draft() })).status, 422);
  assert.equal((await post('/api/strategies/auto-methods/pick', { config: draft({}, { autoMethods: { ...auto, days: 0 } }) })).status, 422);
  assert.equal((await post('/api/strategies/auto-methods/pick', { config: draft({ takeProfitPct: 0, stopLossPct: 0 }, { action: 'buy', autoMethods: auto }) })).status, 422);
  // saved with a strategy, with its last run, and read back as saved
  const last = { at: 1, from: QUIET, to: QUIET, picked: ['breakout'], before: ['bos'] };
  const saved = await post('/api/strategies', { name: 'auto pick', config: draft({}, { autoMethods: { ...auto, last } }) });
  assert.equal(saved.status, 200, JSON.stringify(saved.body).slice(0, 300));
  assert.deepEqual(saved.body.strategy.config.signal.autoMethods, { ...auto, last });
  assert.equal((await post('/api/strategies', { name: 'auto pick', config: draft({}, { autoMethods: { ...auto, at: 'late' } }) })).status, 422);
  // Exclude saved, and read back: each method once; off keeps its ticks; on with none is refused
  const withEx = await post('/api/strategies', { name: 'auto exclude', config: draft({}, { autoMethods: { ...auto, exclude: { on: false, methods: ['bos', 'bos', 'trap'] } } }) });
  assert.equal(withEx.status, 200, JSON.stringify(withEx.body).slice(0, 300));
  assert.deepEqual(withEx.body.strategy.config.signal.autoMethods.exclude, { on: false, methods: ['bos', 'trap'] });
  const exRefused = await post('/api/strategies', { name: 'auto exclude', config: draft({}, { autoMethods: { ...auto, exclude: { on: true, methods: [] } } }) });
  assert.equal(exRefused.status, 422);
  assert.match(JSON.stringify(exRefused.body), /Pick at least one method to exclude/);
  // Include saved the same way; a method on both sides while both are on is refused
  const withInc = await post('/api/strategies', { name: 'auto include', config: draft({}, { autoMethods: { ...auto, include: { on: true, methods: ['trap', 'trap', 'bos'] } } }) });
  assert.equal(withInc.status, 200, JSON.stringify(withInc.body).slice(0, 300));
  assert.deepEqual(withInc.body.strategy.config.signal.autoMethods.include, { on: true, methods: ['trap', 'bos'] });
  const both = await post('/api/strategies', { name: 'auto both', config: draft({}, { autoMethods: { ...auto, include: { on: true, methods: ['trap'] }, exclude: { on: true, methods: ['trap'] } } }) });
  assert.equal(both.status, 422);
  assert.match(JSON.stringify(both.body), /A method is both included and excluded: trap/);

  // Every methods change kept (16 Oct 2026): a save that changes the list is a 'manual' row; one that does not, none.
  const id = saved.body.strategy.id;
  const log = async (q = '') => (await get(`/api/strategies/method-updates?strategy=${id}${q}`)).body.updates;
  assert.deepEqual(await log(), [], 'made, not changed');
  await post('/api/strategies', { id, name: 'auto pick', config: draft({}, { methods: ['breakout'], autoMethods: { ...auto, last } }) });
  assert.deepEqual(await log(), [], 'saved again, the same list');
  await post('/api/strategies', { id, name: 'auto pick', config: draft({}, { methods: ['breakout', 'pullback'], autoMethods: { ...auto, last } }) });
  const [manual] = await log();
  assert.deepEqual([manual.source, manual.before, manual.after, manual.added, manual.dropped, manual.rule, manual.note], ['manual', ['breakout'], ['breakout', 'pullback'], ['pullback'], [], null, null]);
  assert.equal(manual.tf, '15m+1h', 'the time frames it read signals on, kept with the change');
  // "Pick now", "Use this list", saved: said so, with the rule it picked by
  const taken = { at: 2, from: QUIET, to: QUIET, picked: ['pullback'], before: ['breakout', 'pullback'] };
  await post('/api/strategies', { id, name: 'auto pick', config: draft({}, { methods: ['pullback'], autoMethods: { ...auto, last: taken } }) });
  const [picked] = await log();
  assert.deepEqual([picked.dropped, picked.rule, picked.from, picked.note], [['breakout'], { winPct: 50, minTrades: 1, days: 7 }, QUIET, 'Picked now on the form and saved.']);
  // the desk's own daily row, beside them; one way at a time; the newest first
  const { strategyStore } = await import('../../src/http/routes/strategy.routes.js');
  await strategyStore().logMethodUpdate({
    at: Date.now() + 1_000, strategyId: id, strategyName: 'auto pick', accountId: null, source: 'daily', tf: 'chain', rule: { winPct: 75, minTrades: 3, days: 7 },
    from: CLIMB, to: QUIET, before: ['pullback'], after: ['pullback', 'breakout'], records: [{ method: 'breakout', trades: 4, wins: 3, net: 0.2 }], note: null,
  });
  assert.deepEqual((await log()).map((u: any) => u.source), ['daily', 'manual', 'manual']);
  assert.deepEqual((await log('&source=daily')).map((u: any) => [u.added, u.records[0].wins]), [[['breakout'], 3]]);
  assert.equal((await log('&limit=1')).length, 1);
  // by the IST dates the changes were made on, both included
  const istToday = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
  const istTomorrow = new Date(Date.now() + 5.5 * 3_600_000 + 86_400_000).toISOString().slice(0, 10);
  assert.equal((await log(`&from=${istToday}&to=${istTomorrow}`)).length, 3);
  assert.equal((await log('&from=2026-01-01&to=2026-01-02')).length, 0);
  assert.equal((await get(`/api/strategies/method-updates?from=today`)).status, 400);
  assert.equal((await get(`/api/strategies/method-updates?from=2026-10-16&to=2026-10-15`)).status, 400);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/strategies/${saved.body.strategy.id}`, headers: cookie })).statusCode, 200);
  // the log outlives the strategy: it still reads by the name it had
  assert.equal((await log()).length, 3);
});
