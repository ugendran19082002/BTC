import { buildApp } from './http/app.js';
import { config } from './config.js';
import { authFromEnv } from './auth/service.js';
import { loadDays } from './backtest/backtest.js';
import { brokerAccounts, envKeyLeft } from './delta/accounts.js';
import { refreshBrokerAccounts } from './http/routes/accounts.routes.js';
import { deskOpen, initTradingService, tradingServiceFor, tradingServices } from './trading/service.js';
import { onOptionExit } from './trading/option-exit.js';
import { initStrategyStore } from './http/routes/strategy.routes.js';
import { StrategyRunner } from './strategy/runner.js';
import { liveTickers, startTickerPoller, startTickerSocket, tickerFeedHealth } from './market/delta.js';
import { liveChain } from './market/chain.js';
import { readMarket } from './market/moves.js';
import { marketSchema } from './market/oi-history.js';
import { errorLog } from './observability/errors.js';
import { uiSettings } from './ui/settings.js';
import { deskLog, hasDeskLog, setDeskLog } from './observability/desk-log.js';
import { deskLockOk, takeDeskLock } from './db/desk-lock.js';
import { dbDeps, startBurstWatch } from './trading/burst-buy.js';
import { sellDbDeps, startBurstSellWatch } from './trading/burst-sell.js';
import { captureOptionSnapshots, optionSnapshotsSchema } from './market/option-snapshots.js';
import { QUOTES_10S_EVERY_MS, captureQuotes10s, quotes10sSchema } from './market/quotes-10s.js';
import { perpSamplesSchema } from './market/perp-samples.js';
import { captureBoard, chainFeaturesSchema } from './market/chain-features.js';
import { wallWithinEm } from './http/routes/desk.routes.js';
import { captureIndex, indexSchema } from './market/index-1m.js';
import { capturePerpSnapshot, flowFeedHealth, flowSchema, flushTradeFlow, onPerpPrint, perpMinuteFromTape, perpTape, startFlowSocket } from './market/flow.js';
import { gradeLive, LIVE_GRADE_MS } from './entry/live-grade.js';
import { deskMetrics, noteSignalRun } from './observability/desk-metrics.js';
import { fetchOptionMarks } from './market/option-marks.js';
import { signalBacktest, useBacktestThread, warmReportCaches } from './report/backtest-run.js';
import { DEFAULT_PARAMS, volNowHeld } from './report/signal-backtest.js';
import { sessionDayOf, sessionDays, sessionOf } from './report/market-day.js';
import { REPORT_FIRST_DAY } from './report/market-report.js';
import { bookHeatSchema, flushBookHeat, startBookHeat } from './market/book-heat.js';
import { noteError } from './observability/errors.js';
import { entryRecord, entrySchema, gradeSetups, onSetupFilled, recordSetups } from './entry/paper.js';
import { gatesSchema } from './entry/gates.js';
import { alertSettings, alertsSchema, sendEntryAlert, wanted } from './entry/alerts.js';
import { istDate } from './strategy/schedule.js';
import { usePnlThread, warmPnl } from './report/pnl-run.js';
import { readsOf, useReadsThread } from './entry/reads-run.js';
import { startMinuteLog } from './observability/minute-log.js';
import { telegramLogSchema } from './notify/telegram-log.js';
import { ledgerSchema, ledgerTick, resumeSync } from './ledger/ledger.js';
import { changesSchema, watchTick } from './replay/changes.js';
import { replaySchema } from './replay/store.js';
import { pruneSignals, recordSignals, signalsSchema } from './entry/signals.js';
import { methodsSchema } from './entry/catalogue.js';
import { readEntryContext } from './entry/read.js';
import { privateShadowMetrics, privateShadowSchema, startPrivateShadow } from './delta/private-shadow.js';
import { startHealthWatch } from './observability/health-watch.js';
import { startPositionCheck } from './trading/position-check.js';

/**
 * Start the desk.
 *
 * Composition only: what the process is made of, and what it says about itself
 * on the way up. The routing lives in http/, the thinking in domain/, the
 * order path in trading/.
 */

/*
 * The database first. Every schema is migrated here, before anything listens:
 * a migration that fails stops the boot, and a desk that cannot reach its
 * journal must not take an order. `initTradingService` also loads the
 * settings cache every sync getter reads from.
 */
/*
 * One desk trading at a time (db/desk-lock.ts): the lock first, before the migrations and before Delta is spoken to.
 * A second process waits here as a standby; once it has the lock it boots as this one did, and the trading services'
 * own recovery reads every open trade back from Delta before acting. Lost, the process exits, sends nothing more on
 * the way out, and Docker starts it again to wait its turn.
 */
const lockLine = (msg: string, fields: Record<string, unknown> = {}) =>
  process.stdout.write(`${JSON.stringify({ level: 30, time: Date.now(), pid: process.pid, ...fields, msg })}\n`);
/*
 * The board before the lock (22 Oct 2026, the deploy's hand-over): the ticker socket and its REST poll are market data,
 * read-only, and a standby that warms them while it waits takes over with a board seconds fresh, rather than spend the
 * first seconds of its turn opening a socket while no stop is watched. Nothing here writes to Delta.
 */
const boardLine = (line: string) => { if (hasDeskLog()) deskLog('info', line); else lockLine(line); };
startTickerPoller(8_000);
startTickerSocket(boardLine);
await takeDeskLock({
  // Before the app is built there is only stdout; after, the server's log, which reaches the day's file too.
  log: (msg, fields) => { if (hasDeskLog()) deskLog('warn', msg, fields); else lockLine(msg, fields); },
  onLost: () => { setTimeout(() => process.exit(1), 250).unref(); },
});
const desk = await initTradingService();
// The rest of the schemas, for the same reason: a table that is only created
// on the first request that needs it is a deploy that reports healthy with
// the table missing. Every ledger entry is on `/api/health` before `listen`.
await marketSchema();
await errorLog().ready;
// The screen's own choices, kept by the desk (ui/settings.ts).
await uiSettings().ready;
await optionSnapshotsSchema();
await quotes10sSchema();
await perpSamplesSchema();
await flowSchema();
// These five were migrated on their first write until 30 Sep 2026, so a fresh
// deploy reported healthy with their tables missing until a recorder ran.
await chainFeaturesSchema();
await indexSchema();
await bookHeatSchema();
await entrySchema();
await gatesSchema();
await alertsSchema();
await telegramLogSchema();
await ledgerSchema();
await changesSchema();
await replaySchema();
await signalsSchema();
await methodsSchema();
await privateShadowSchema();
const strategies = await initStrategyStore();

// One sign-in service for the process: the gate and the routes share the pool.
const auth = await authFromEnv({
  // One key, not one per message: a bot working through passwords raises the
  // same lockout alert again and again, and the notifier's repeat guard only
  // recognises a repeat when the key is the same. The words differ between
  // kinds of security news, so nothing is lost by sharing it.
  onAlert: (text) => desk.notifier?.notify({ key: 'security', text }),
});
const app = await buildApp({ auth });
// The trading services were made before the app: their lines reach its log -- stdout and the day's file -- from here.
setDeskLog((level, fields, msg) => app.log[level](fields, msg));
app.log.info({ deskLock: 'held' }, 'desk lock held: this process is the one desk trading (db/desk-lock.ts)');
// The thread, a minute at a time, in the day's file: its timers' lateness, each hold over a quarter second, the signals' time.
startMinuteLog({ log: (msg, fields) => app.log.info(fields, msg) });
await app.listen({ port: config.port, host: '0.0.0.0' });

app.log.info(`chain snapshots loaded: ${loadDays().length}`);
/*
 * Delta's private socket, in shadow (8 Nov 2026, delta/private-shadow.ts): each trading account's orders and fills
 * heard as they happen and compared with what the REST path wrote. It acts on nothing -- every order, stop and target
 * is still the REST path's. After the desk lock, so a standby in a hand-over does not hear the same fills twice.
 * `DELTA_PRIVATE_WS=off` opens nothing. `DELTA_PRIVATE_WS=wake` (11 Nov 2026): each fill and each cancel it hears is
 * handed to that account's desk, which polls the trade the order is for at once (trading/fill-wake.ts) -- the poll
 * reads Delta over REST and acts as the loop's would. The listener is passed on only in `wake`.
 */
startPrivateShadow(config.privateWs, {
  accounts: () => {
    const all = brokerAccounts();
    return all.list().filter((a) => deskOpen(a.id)).flatMap((a) => {
      const creds = all.credsOf(a.id);
      return creds ? [{ id: a.id, creds }] : [];
    });
  },
  log: (line) => app.log.info({ privateSocket: true }, line),
  onEvent: (accountId, e) => { if (deskOpen(accountId)) tradingServiceFor(accountId)?.hearOrder(e); },
});
if (config.privateWs === 'off') app.log.info('private socket: off (DELTA_PRIVATE_WS=off)');
/*
 * The desk's health on Telegram (19 Nov 2026, observability/health-watch.ts): the thread held two seconds or more, the
 * option tickers or the trade flow silent two minutes, an account's private socket down two minutes -- and each back.
 * From what is measured already: nothing asked of Delta, nothing read from the database.
 */
const accountName = (id: number) => brokerAccounts().get(id)?.name ?? `Account ${id}`;
startHealthWatch({
  probes: {
    ticker: () => tickerFeedHealth(),
    flow: () => flowFeedHealth(),
    privateSockets: () => privateShadowMetrics().accounts.map((a) => ({
      accountId: a.accountId, name: accountName(a.accountId), live: a.live, lastMessageAt: a.socket.lastMessageAt,
    })),
    inCharge: deskLockOk,
  },
  notify: (a) => desk.notifier?.notify(a),
});
/*
 * Each account's open positions against Delta's, contract by contract, every quarter hour (19 Nov 2026,
 * trading/position-check.ts): one GET an account, skipped past half its quota; told only of a difference still there
 * a minute later. The stops and targets are audited apart, every few seconds (trading/leg-audit.ts).
 */
startPositionCheck({
  desks: () => tradingServices().map((d) => ({
    accountId: d.accountId,
    name: d.accountId === null ? 'Desk' : accountName(d.accountId),
    live: d.mode === 'live',
    open: () => d.store.open(),
    positions: () => d.positions(),
    quotaUsedPct: () => d.quotaUsedPct(),
  })),
  inCharge: deskLockOk,
  notify: (a) => desk.notifier?.notify(a),
});
{
  const accounts = brokerAccounts();
  // Every active account trades, each on a desk of its own; the default is only which comes first.
  const trading = accounts.list().filter((a) => deskOpen(a.id));
  app.log.info(
    trading.length > 0
      ? `broker accounts trading: ${trading.map((a) => `"${a.name}" (key ending ${a.keyHint}${a.isDefault ? ', default' : ''})`).join(', ')} -- ${accounts.list().length} saved`
      : !accounts.canStore
        ? 'no broker account -- DESK_SESSION_SECRET is not set, so no API key can be kept; account and order endpoints are off'
        : 'no broker account switched on -- add or activate one under Logs -> Accounts; account and order endpoints are off, market data unaffected',
  );
  if (envKeyLeft()) app.log.warn('DELTA_API_KEY / DELTA_API_SECRET are still set in .env: they are no longer read (the accounts are in the database) -- empty both lines');
}
/*
 * Migrate the strategy tables on the way up, not on the first request.
 *
 * They were lazy at first, behind the route that reads them -- and the route is
 * behind the session gate, so an unauthenticated probe got a 401, the store was
 * never constructed, and a deploy came up reporting healthy with the tables
 * missing. docs/decisions/0008-one-database-one-schema.md says why this is the wrong shape: a
 * half-migrated database should stop the boot, and a migration that only runs
 * when somebody logs in cannot.
 */
app.log.info(`strategy schema: ${strategies.applied.length
  ? strategies.applied.join(', ') + ' applied'
  : 'already up to date'}`);

/*
 * The scheduler loop. Inert until `scheduler_enabled` is set, which is a
 * deliberate act with its own button, so starting it here costs nothing.
 */
const runner = new StrategyRunner(strategies);
runner.start();
/*
 * A signal "in the trade": the paper log's graders (live tape, or the candles as the backstop) report each
 * fill the moment they write it, and signal strategies that enter at the zone -- the default -- sell their leg.
 */
onSetupFilled((f) => { void runner.onSetupFilled(f).catch((e: Error) => noteError({ source: 'server', level: 'warn', where: 'signal-strategy', message: `zone entry not taken: ${e.message}` })); });
/*
 * A signal strategy's trade out on its option's stop or target, on any account's desk: the runner sells again where that
 * account has re-entry on for it (1 Nov 2026, strategy/types.ts `REENTRY_KEY`).
 */
onOptionExit((t) => { void runner.onOptionExit(t).catch((e: Error) => noteError({ source: 'server', level: 'warn', where: 'signal-strategy', message: `re-entry not taken: ${e.message}` })); });

app.log.info(
  desk.mode === 'live'
    ? 'LIVE TRADING IS ON -- orders placed here reach the real exchange'
    : config.paperLocked
      ? 'paper trading, locked by DELTA_LIVE_TRADING=0 -- the switch is disabled'
      : desk.canGoLive
        ? 'paper trading -- the switch on the desk can turn this live'
        : 'paper trading -- no credentials, so live is not available',
);
app.log.info(
  await auth.configured()
    ? `sign-in required: password and authenticator code, user "${await auth.username()}", sessions last a week`
    : 'sign-in NOT set up -- the API refuses everything but /api/health and /api/me until DESK_USER, '
      + 'DESK_PASSWORD_HASH and DESK_SESSION_SECRET are set (or `npm run auth -- create` has run)',
);

app.log.info(
  config.telegram
    ? 'telegram fill alerts on'
    : 'telegram fill alerts off -- set TG_TOKEN and TG_CHAT_ID to enable',
);

// The board: the socket delivers it the moment it changes, the REST poll is
// the cold start and the fallback. Both started before the desk lock (above), so
// the first page load -- and a stop's first look after a hand-over -- is served from memory.
liveTickers()
  .then((t) => {
    app.log.info(`ticker cache warmed: ${t.length} BTC contracts`);
    // Pre-warm the default chain snapshot and market moves concurrently
    void liveChain().catch(() => {});
    void readMarket().catch(() => {});
  })
  .catch((e) => app.log.warn(`ticker warm-up failed (first request will retry): ${(e as Error).message}`));

/*
 * The per-strike recorder: every strike of the two nearest expiries, every
 * five minutes (docs/reference/market-data.md). Checked once a minute; the bucket guard in
 * the table makes it write once per five. Off the request path, and a failure
 * is one warning in the error log, never a stopped desk.
 */
const warn = (where: string) => (e: Error) => noteError({ source: 'server', level: 'warn', where, message: `${where} not written: ${e.message}` });
const recordOptions = () => {
  liveTickers()
    .then((t) => captureOptionSnapshots(t, Date.now()))
    .catch(warn('option-snapshots'));
  capturePerpSnapshot(Date.now()).catch(warn('perp-snapshots'));
  /*
   * BTC itself, once a minute (24 Sep 2026). Every other recorder keeps a
   * reading and carries the price as a column at its own cadence; this is the
   * price on its own, which is the series every "+350 pts" on the screen is
   * measured against. Checked on the same minute timer, and the minute is the
   * primary key, so a restart or a double tick cannot write it twice.
   */
  captureIndex(Date.now()).catch(warn('index-1m'));
};
setInterval(recordOptions, 60_000).unref();
setTimeout(recordOptions, 15_000).unref();
// Every strike's book every ten seconds (29 Nov 2026, `market/quotes-10s.ts`): off the board in memory, no request.
setInterval(() => { captureQuotes10s(Date.now()).catch(warn('quotes-10s')); }, QUOTES_10S_EVERY_MS).unref();
// The board's own record, every five minutes, viewer or no viewer: the hour-ago reads must have no gaps.
const recordBoardNow = () => { captureBoard(Date.now(), wallWithinEm()).catch(warn('board-record')); };
setInterval(recordBoardNow, 5 * 60_000).unref();
setTimeout(recordBoardNow, 25_000).unref();

/*
 * Delta's own one-minute mark of the contracts the desk recorded only every five minutes (13 Oct 2026,
 * market/option-marks.ts): what the signal backtest prices the expiry days before the one-minute record was kept.
 * A bounded run every five minutes -- at most 150 requests, unsigned, one at a time with a pause -- and none at
 * all while the desk has used half its own Delta quota: history is never worth a slow order. It runs dry in an
 * hour or so and then finds nothing to ask.
 */
// The backtest itself is worked in a thread of its own (report/backtest-run.ts): nothing it does can hold up a look at a stop.
useBacktestThread((message) => noteError({ source: 'server', level: 'warn', where: 'signal-backtest', message }));
// And the minute's signals in a thread of their own (entry/reads-run.ts): every method on every timeframe held this one.
useReadsThread((message) => noteError({ source: 'server', level: 'warn', where: 'signal-reads', message }));
// And the P&L days, the statistics and the strategies' money in one more (report/pnl-run.ts): ninety days are 135,000 trades.
usePnlThread((message) => noteError({ source: 'server', level: 'warn', where: 'pnl-reports', message }));
// Their ninety days read half a minute after the start, once the desk has its open trades back, so the first P&L screen does not wait.
setTimeout(() => {
  const now = Date.now();
  warmPnl({ now, dayFrom: sessionOf(sessionDayOf(now)).from, from: istDate(now - 90 * 86_400_000), to: istDate(now) })
    .catch((e: Error) => noteError({ source: 'server', level: 'warn', where: 'pnl-reports', message: `the P&L days were not read ahead: ${e.message}` }));
}, 30_000).unref();
/*
 * And its first answer is got ready before anyone asks: the screen's own opening question -- since the report's
 * first day, the desk's rules -- three minutes after the start, in that thread. Reading a fortnight of days a
 * minute at a time is ten seconds or more; asked for here, the first tap on Backtest after a restart is not the
 * one that waits for it. No more than the 45 days the thread keeps ready.
 */
setTimeout(() => {
  const now = Date.now();
  const to = sessionDayOf(now);
  const earliest = new Date(Date.parse(`${to}T00:00:00Z`) - 44 * 86_400_000).toISOString().slice(0, 10);
  signalBacktest({ from: earliest > REPORT_FIRST_DAY ? earliest : REPORT_FIRST_DAY, to, now, params: DEFAULT_PARAMS, tfs: null, methods: null })
    .catch((e: Error) => noteError({ source: 'server', level: 'warn', where: 'signal-backtest', message: `the backtest's first answer was not got ready: ${e.message}` }));
}, 3 * 60_000).unref();
/*
 * Then the Methods screen's and the Market report's days (19 Nov 2026), in the same thread a minute later: every day's
 * trades and boards since the report's first day, and the market report's day cells -- what each of their asks is
 * worked from, whatever the filters. The first open after a deploy was 12.8 s (Methods) and 5 s (Market report) cold.
 */
setTimeout(() => {
  warmReportCaches(REPORT_FIRST_DAY, sessionDayOf(Date.now()))
    .catch((e: Error) => noteError({ source: 'server', level: 'warn', where: 'signal-backtest', message: `the report caches were not read ahead: ${e.message}` }));
}, 4 * 60_000).unref();
/*
 * The reads a first page after a deploy waited on, made before anyone asks (17 Oct 2026): the entry record (a
 * scan of every graded setup) and how volatile it is now (five expiry days of ATM IV), each seconds cold. Then the
 * level once a minute, so the strategies screen's poll never waits on a reading. Off the request path; a failure is a
 * warning, and the first request reads it itself.
 */
const unread = (where: string) => (e: Error) => noteError({ source: 'server', level: 'warn', where, message: `${where} not read ahead: ${e.message}` });
setTimeout(() => {
  entryRecord().catch(unread('entry-record'));
  volNowHeld().catch(unread('vol-now'));
}, 5_000).unref();
setInterval(() => { volNowHeld().catch(unread('vol-now')); }, 60_000).unref();
const DELTA_BUSY_PCT = 50;
const fetchMarks = () => {
  const now = Date.now();
  const busy = () => deskMetrics().delta.usedPct > DELTA_BUSY_PCT;
  if (busy()) return;
  const days = sessionDays(REPORT_FIRST_DAY, sessionDayOf(now)).map((day) => ({ day, ...sessionOf(day) }));
  fetchOptionMarks({ days, now, maxRequests: 150, busy, onError: warn('option-marks') })
    .then((r) => { if (r.contracts) app.log.info(`option marks: ${r.contracts} contracts, ${r.candles} minutes fetched from Delta; ${r.left} contracts left`); })
    .catch(warn('option-marks'));
};
setInterval(fetchMarks, 5 * 60_000).unref();
setTimeout(fetchMarks, 90_000).unref();

/*
 * The perpetual's tape, off its own socket: every print, summed per minute
 * by which side crossed the spread, written every twenty seconds so a restart
 * loses at most that much of the hour's flow (the desk spec's order-flow section, `git show 2ed9ef2^:docs/test.md` §10).
 */
startFlowSocket((line) => app.log.info(line));
setInterval(() => { flushTradeFlow(Date.now()).catch(warn('trade-flow')); }, 20_000).unref();

/*
 * The perpetual's resting book, every ten seconds, averaged and written a
 * minute at a time: the chart's liquidity heatmap (market/book-heat.ts).
 */
startBookHeat();
setInterval(() => { flushBookHeat(Date.now()).catch(warn('book-heat')); }, 20_000).unref();

/*
 * The entry section, once a minute, on the server: every read on every
 * timeframe (the chain's twelve, and the twelve without it on 1m-4H). Every
 * WAIT and TRADE goes to the signal journal (entry/signals.ts); each new TRADE
 * to the paper log (entry/paper.ts), graded on the closed 1m candles; Telegram
 * for the ways switched on -- the chain, and without it on 5m only, so the
 * phone is not told the same market seven times. Nothing is ordered.
 */
/** The minute whose close has already been read and run: a minute is run once, by whichever look gets it first. */
let entriesRunFor = 0;
/**
 * `look`: 'early' a second or two after the close -- taken only if the venue's candles check out against the
 * desk's own tape (entry/read.ts `closeVerified`) -- or 'settled', three seconds after, as the run always was.
 */
const recordEntries = (look: 'early' | 'settled' = 'settled') => {
  const startedAt = Date.now();
  const boundary = Math.floor(startedAt / 60_000) * 60_000;
  if (entriesRunFor === boundary) return;
  const readFrom = performance.now();
  (look === 'early'
    ? readEntryContext(startedAt, { minAskedAt: startedAt, tape: perpMinuteFromTape(boundary, startedAt) })
    // Asked for late enough that the minute which just ended has settled in it, even if an early look read first.
    : readEntryContext(startedAt, { minAskedAt: boundary + ENTRY_OFFSET_MS - 500, tape: null }))
    .then(async (ctx) => {
      if (look === 'early' && !ctx.closeVerified) return;     // not final yet: the next look has it
      if (entriesRunFor === boundary) return;                 // another look ran this minute while this one read
      entriesRunFor = boundary;
      const readMs = performance.now() - readFrom;
      // Telegram for the ways switched on and their chosen timeframes, once per setup as it is first
      // written, each attempt written down (entry_alert_log) -- sent or failed, and why.
      const settings = await alertSettings().catch(() => []);
      // Every method on every way: in the signals' own thread (22 Oct 2026), so the SL and TGT watch, the ticker
      // socket and the orders are not held up by them; here, the same reads, whenever that thread cannot answer.
      const worked = await readsOf(ctx);
      const reads = worked.reads;
      noteSignalRun(readMs, worked.calcMs, { early: look === 'early', afterCloseMs: Date.now() - boundary, where: worked.where, mainMs: worked.mainMs });
      // With the market as it stood: the tape's last trade (fresh) and the option board's index.
      const fresh = ctx.ltp && ctx.now - ctx.ltp.at <= 15_000 ? ctx.ltp.price : null;
      await recordSignals(reads, ctx.now, { ltp: fresh, index: ctx.options?.spot ?? null });
      await recordSetups(reads, ctx.now, (r) => {
        // Not while Telegram is for the reports only (16 Dec 2026).
        if (wanted(r, settings) && !desk.reportsOnly) void sendEntryAlert(r, desk.notifier, { ltp: ctx.ltp?.price ?? null, at: ctx.now });
        // Signal strategies take it the moment it is written -- the first sighting, once (strategy/runner.ts).
        void runner.onSignal(r).catch(warn('signal-strategy'));
      });
      await gradeSetups(ctx.frames['1m'] ?? []);
    })
    .catch(warn('entry-setups'));
};
// Aligned to the minute: three seconds after each 1m candle closes, so a new signal is written, a fill
// or an exit graded, and Telegram sent within seconds of the candle that made it -- not up to a minute later.
// And before that, at one second and at two, a look that runs at once if the candles are already final
// (4 Oct 2026, the owner's sequence: close, wait a second, read, verify, run -- or try again shortly).
const ENTRY_OFFSET_MS = 3_000;
const ENTRY_EARLY_MS = [1_000, 2_000];
const nextEntryRun = () => {
  const toClose = 60_000 - (Date.now() % 60_000);
  for (const early of ENTRY_EARLY_MS) setTimeout(() => recordEntries('early'), toClose + early).unref();
  setTimeout(() => { recordEntries('settled'); nextEntryRun(); }, toClose + ENTRY_OFFSET_MS).unref();
};
nextEntryRun();
// The journal keeps a year; the paper log keeps its graded trades for good.
setInterval(() => { pruneSignals(Date.now()).catch(warn('entry-signals')); }, 6 * 3_600_000).unref();
// The broker accounts are served from memory and written through it; once a day the table is read again, for a
// row changed by hand in a console. A default changed that way is followed only when no live position is open.
setInterval(() => { refreshBrokerAccounts().catch(warn('broker-accounts')); }, 24 * 3_600_000).unref();
// The ledger (29 Oct 2026): each account's day checked against Delta's wallet at 11:59 PM IST, and a missed day of the last
// week caught up while Delta's quota is quiet (ledger/ledger.ts).
setInterval(() => { ledgerTick(Date.now()).catch(warn('ledger')); }, 60_000).unref();
// A ledger sync the last process left running (a deploy in the middle of it) carries on where it stopped.
resumeSync().catch(warn('ledger-sync'));
// The settings timeline (replay/changes.ts, 15 Dec 2026): every setting and strategy compared once a minute with the last look,
// each changed field written with its old and new value. Only the process holding the desk lock looks.
setInterval(() => { watchTick(Date.now()).catch(warn('settings-watch')); }, 60_000).unref();
// The burst buy (trading/burst-buy.ts, 15 Dec 2026; one desk-wide setting, each row on its accounts): hits counted as every account's sales go flat; its open rows
// walked through the 10-second book every 10 seconds. Only the process holding the desk lock counts and writes.
const burst = startBurstWatch(dbDeps(
  () => tradingServices().filter((d) => d.accountId !== null && deskOpen(d.accountId)).map((d) => ({ id: d.accountId!, rule: d.burstBuySetting })),
  // A live row's desk: its account's, open or not now (a row bought before the account was closed is still followed).
  (account) => tradingServices().find((d) => d.accountId === account)?.burstDesk ?? null,
));
setInterval(() => { burst.look().catch(warn('burst-buy')); }, 10_000).unref();
// The burst sell (trading/burst-sell.ts, 17 Dec 2026): the other side's deep option sold at bursts of its own trigger and checks,
// followed on the same book -- on paper, or live through each account's desk.
const burstSell = startBurstSellWatch(sellDbDeps({
  setting: () => desk.burstSellSetting,
  accounts: () => tradingServices().filter((d) => d.accountId !== null && deskOpen(d.accountId)).map((d) => d.accountId!),
  // A live sale's desk: its account's, open or not now (one sold before the account was closed is still followed).
  desk: (account) => tradingServices().find((d) => d.accountId === account)?.burstSellDesk ?? null,
}));
setInterval(() => { burstSell.look().catch(warn('burst-sell')); }, 10_000).unref();
// The paper log on the live tape: fills, stops and targets as they print (entry/live-grade.ts). Four looks a
// second, and never two at once: a look still writing is not joined by another queued behind it.
let grading = false;
let gradedAt = 0;
const gradeNow = () => {
  if (grading) return;
  grading = true;
  gradedAt = Date.now();
  gradeLive(perpTape()).catch(warn('entry-live-grade')).finally(() => { grading = false; });
};
setInterval(gradeNow, LIVE_GRADE_MS).unref();
// And on the perp's own prints: the zone is seen as it trades. Not more often than every 50 ms -- a burst of
// prints is one look -- and never while a look is still writing.
onPerpPrint(() => { if (Date.now() - gradedAt >= 50) gradeNow(); });
