import type { FastifyInstance } from 'fastify';
import { journal, tradingService } from '../../trading/service.js';
import { pnlDays, pnlStats } from '../../report/pnl-run.js';
import type { PnlAsk } from '../../report/pnl-work.js';
import { CHAIN_KEY, daysCsv, combineMtm, mtmStats, type TradeStatsGroup } from '../../trading/pnl-history.js';
import { strategyStore } from './strategy.routes.js';
import { brokerAccounts } from '../../delta/accounts.js';
import { istDate } from '../../strategy/schedule.js';
import { refuse } from '../refuse.js';
import { ttlCache } from '../ttl-cache.js';
import { accountOf } from '../account-query.js';
import { windowOf } from './market.routes.js';
import { optionReplay } from '../../report/backtest-run.js';
import { LIVE_RULES, REPLAY_CSV_MAX, REPLAY_DEFAULT_LOTS, REPLAY_DEFAULT_MAX_OPEN, REPLAY_LOTS_MOST, REPLAY_MAX_DAYS, REPLAY_MAX_OPEN_MOST, REPLAY_PAGE_MAX, REPLAY_SHOWS, optionReplayCsv, rulesProblem, type ReplayList, type ReplayRules, type ReplaySource, type ReplayShow } from '../../report/option-replay.js';
import { sessionDayOf } from '../../report/market-day.js';
import { ledgerRows } from '../../ledger/ledger.js';
import { deltaDayRows } from '../../ledger/delta-days.js';

/**
 * The record as a calendar, and a day as a line.
 *
 * Read-only, and every figure is computed from the journal on the way out --
 * the day rows from the fills, the line from the minute-by-minute samples --
 * so the screen never carries a number the journal cannot reproduce.
 *
 * `?account=<id>` on each: one broker account's trades and readings (the
 * journal's `broker_account_id`); without it, every account's together.
 *
 * `?strategy=<id>,<id>` on the days and the statistics (8 Oct 2026): only the
 * trades those strategies placed -- `manual` for the ones nobody scheduled.
 * Without it, or empty, every trade. `?method=<id>,<id>` beside it: only the
 * signal trades of those entry methods. `?tf=15m,1h,chain`: only the signal
 * trades read on those timeframes, `chain` being the timeframe chain. Any
 * of them together is all of them at once.
 */
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/**
 * The P&L days and the trade statistics, each answer kept ten seconds and worked once for every request asking the same
 * at the same time (4 Nov 2026). Under a heavy mix -- twenty at once, every screen's question -- each phone and tab
 * worked the thirty days' 17,000 trades again for itself, on the thread the desk trades on: the loop held up to 0.44 s,
 * a health check waited 1.6 s. The screens poll every 30 to 120 s; ten seconds is never a stale figure on them. The
 * key is the whole request, the account named in it included -- every reader of the desk reads every account.
 */
export const REPORT_HOLD_MS = 10_000;
// The clock read each time, not taken once: a test's clock reaches it.
const reportHeld = ttlCache<unknown>(REPORT_HOLD_MS, () => Date.now());

/*
 * A range that ended two days ago or more, held ten minutes (23 Dec 2026, speed audit): its trades are all settled -- the
 * last of them expired at 5:30 PM the day after it ended -- so a second read gives the same figures, and a month's
 * report took up to 3.6 s while the desk traded. A range reaching yesterday or today keeps the ten seconds.
 */
export const REPORT_CLOSED_HOLD_MS = 10 * 60_000;
const closedHeld = ttlCache<unknown>(REPORT_CLOSED_HOLD_MS, () => Date.now());
/** The cache a range's answers are held in: ten minutes once it is settled (`REPORT_CLOSED_HOLD_MS`), else ten seconds. */
export const heldFor = (r: { to: string }, now = Date.now()) => (r.to <= istDate(now - 2 * 86_400_000) ? closedHeld : reportHeld);

const ninetyDaysAgo = (now: number) => istDate(now - 90 * 86_400_000);

/** A range, checked. Defaults to the last ninety days ending today. */
function rangeOf(q: { from?: unknown; to?: unknown }, now = Date.now()): { from: string; to: string } | string {
  const from = q.from === undefined || q.from === '' ? ninetyDaysAgo(now) : String(q.from);
  const to = q.to === undefined || q.to === '' ? istDate(now) : String(q.to);
  if (!DAY.test(from) || !DAY.test(to)) return 'Dates must be YYYY-MM-DD.';
  if (from > to) return 'The start date must not be after the end date.';
  // The journal is read by when a trade last changed; a year is plenty and
  // keeps one request from walking the whole file.
  if (Date.parse(to) - Date.parse(from) > 366 * 86_400_000) return 'At most a year at a time.';
  return { from, to };
}

/** The ids asked for under one name of the query, or null for all of them. More than a screen could list is a mistake, not a filter. */
function listOf(q: unknown, name: 'strategy' | 'method' | 'tf'): string[] | null {
  const raw = (q as Record<string, unknown> | null | undefined)?.[name];
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const keys = [...new Set(raw.split(',').map((k) => k.trim()).filter((k) => k !== '' && k.length <= 120))].slice(0, 200);
  return keys.length ? keys : null;
}
const strategiesOf = (q: unknown) => listOf(q, 'strategy');
const methodsOf = (q: unknown) => listOf(q, 'method');
const timeframesOf = (q: unknown) => listOf(q, 'tf');
/** What a request is about: its days, the account it names, and the strategies, entry methods and timeframes. */
const askOf = (r: { from: string; to: string }, q: unknown, spot: number | null): PnlAsk =>
  ({ ...r, account: accountOf(q as Record<string, unknown>), spot, strategies: strategiesOf(q), methods: methodsOf(q), tfs: timeframesOf(q) });
/** The desk's timeframes in their own order, the chain last: how the timeframe list is sorted. */
const TF_ORDER = ['1m', '3m', '5m', '10m', '15m', '30m', '1h', '2h', '4h', CHAIN_KEY];

/** `?skipPerpSl=0|1` and the like: absent is the desk's own setting. */
const flagOf = (v: unknown, dflt: boolean) => (v === '1' || v === 'true' ? true : v === '0' || v === 'false' ? false : dflt);
/** `?sl=250&tgt=90`: per cents, absent the desk's own. */
const pctOf = (v: unknown, dflt: number) => (v === undefined || v === '' ? dflt : Number(v) / 100);

/** The option history's question, checked: expiry days (the last week's by default), hours, timeframes, methods and the rules. */
export function replayAskOf(q: Record<string, unknown>, now = Date.now()): string | {
  from: string; to: string; window: { from: number; to: number } | null; tfs: string[] | null; methods: string[] | null; rules: ReplayRules; oneContract: boolean;
  source: ReplaySource; list: ReplayList; maxOpen: number; lots: number;
} {
  const today = sessionDayOf(now);
  const from = q.from === undefined || q.from === '' ? sessionDayOf(now - 6 * 86_400_000) : String(q.from);
  const to = q.to === undefined || q.to === '' ? today : String(q.to);
  if (!DAY.test(from) || !DAY.test(to)) return 'Dates must be YYYY-MM-DD.';
  if (from > to) return 'The start date must not be after the end date.';
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 + 1 > REPLAY_MAX_DAYS) return `At most ${REPLAY_MAX_DAYS} days -- a year -- at a time.`;
  const window = windowOf(q);
  if (typeof window === 'string') return window;
  const rules: ReplayRules = {
    skipPerpSl: flagOf(q.skipPerpSl, LIVE_RULES.skipPerpSl), skipPerpTgt: flagOf(q.skipPerpTgt, LIVE_RULES.skipPerpTgt),
    stopPct: pctOf(q.sl, LIVE_RULES.stopPct), targetPct: pctOf(q.tgt, LIVE_RULES.targetPct),
  };
  const bad = rulesProblem(rules);
  if (bad) return bad;
  if (q.size !== undefined && q.size !== '' && q.size !== 'traded' && q.size !== 'one') return 'The size must be traded or one.';
  if (q.source !== undefined && q.source !== '' && q.source !== 'orders' && q.source !== 'signals') return 'The source must be orders or signals.';
  // `?maxOpen=` the most open at once, `?lots=` the lots a trade (4 Nov 2026): absent, 250 and 1.
  const whole = (v: unknown, dflt: number) => (v === undefined || v === '' ? dflt : Number(v));
  const maxOpen = whole(q.maxOpen, REPLAY_DEFAULT_MAX_OPEN);
  const lots = whole(q.lots, REPLAY_DEFAULT_LOTS);
  if (!Number.isInteger(maxOpen) || maxOpen < 1 || maxOpen > REPLAY_MAX_OPEN_MOST) return `At most open must be a whole number from 1 to ${REPLAY_MAX_OPEN_MOST.toLocaleString('en-US')}.`;
  if (!Number.isInteger(lots) || lots < 1 || lots > REPLAY_LOTS_MOST) return `Lots must be a whole number from 1 to ${REPLAY_LOTS_MOST.toLocaleString('en-US')}.`;
  // The list: `?day=` one expiry day of the range, `?show=` profit / loss / better / worse, `?offset=&limit=` the page.
  const day = q.day === undefined || q.day === '' ? null : String(q.day);
  if (day !== null && (!DAY.test(day) || day < from || day > to)) return 'The day listed must be a day of the range.';
  const show = q.show === undefined || q.show === '' ? 'all' : String(q.show);
  if (!REPLAY_SHOWS.includes(show as ReplayShow)) return `Show must be one of ${REPLAY_SHOWS.join(', ')}.`;
  const offset = q.offset === undefined || q.offset === '' ? 0 : Number(q.offset);
  const limit = q.limit === undefined || q.limit === '' ? 200 : Number(q.limit);
  if (!Number.isInteger(offset) || offset < 0) return 'The offset must be a whole number, 0 or more.';
  if (!Number.isInteger(limit) || limit < 1 || limit > REPLAY_PAGE_MAX) return `The page holds 1 to ${REPLAY_PAGE_MAX} trades.`;
  return {
    from, to, window, tfs: timeframesOf(q), methods: methodsOf(q), rules, oneContract: q.size === 'one',
    source: q.source === 'signals' ? 'signals' : 'orders', list: { day, show: show as ReplayShow, offset, limit }, maxOpen, lots,
  };
}

export function registerReportRoutes(app: FastifyInstance) {
  const svc = tradingService();

  /**
   * The option history (3 Nov 2026): the signal options the desk really sold, each one's exit worked again on its
   * own contract's recorded quotes under the rules asked for, beside what it really did (`optionReplay`).
   * `?from&to` expiry days (the last week's by default, at most a year), `?fromTime&toTime` the hours entered,
   * `?tf=` `?method=` `?account=` as the statistics', and the rules: `?skipPerpSl=1&skipPerpTgt=1&sl=250&tgt=90`
   * -- each absent is as the desk runs today. `?size=one` counts every trade as one contract; `?source=signals` replays
   * every signal of the signal history, not only the desk's orders (`ReplaySource`), taken as they filled with at most
   * `?maxOpen=` (250) open at once, each `?lots=` (1) lots (4 Nov 2026). Worked in the backtest's
   * thread, never the desk's.
   */
  app.get('/api/report/option-replay', async (req, reply) => {
    const a = replayAskOf((req.query ?? {}) as Record<string, unknown>);
    if (typeof a === 'string') return refuse(reply, 400, { error: a });
    return optionReplay({ ...a, account: accountOf(req.query), now: Date.now() });
  });

  // The same, every trade the list's filter holds, as a spreadsheet -- the replay already worked is sliced, not worked again.
  app.get('/api/report/option-replay.csv', async (req, reply) => {
    const a = replayAskOf((req.query ?? {}) as Record<string, unknown>);
    if (typeof a === 'string') return refuse(reply, 400, { error: a });
    const r = await optionReplay({ ...a, list: { ...a.list, offset: 0, limit: REPLAY_CSV_MAX }, account: accountOf(req.query), now: Date.now() });
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="option-history-${a.source}-${a.from}-to-${a.to}.csv"`);
    return optionReplayCsv(r.rows);
  });

  /** Every trading day in the range, with the running total. */
  app.get('/api/report/days', async (req, reply) => {
    const r = rangeOf((req.query ?? {}) as { from?: unknown; to?: unknown });
    if (typeof r === 'string') return refuse(reply, 400, { error: r });
    // From a day before the range: a trade opened the evening before and
    // closed inside it is inside it, and it is fills that decide, not rows.
    // From the whole journal, by the account named (none: every account's): an account with no desk still has its record.
    return heldFor(r)(req.url, async () => ({ mode: svc.mode, ...await pnlDays(askOf(r, req.query, svc.spot)) }));
  });

  /**
   * The same days as Delta booked them (23 Dec 2026, the Daily P&L chart's "Delta P&L" tab): from the ledger's nightly
   * read of Delta's wallet, every account's added (one with `?account=`). `syncedAt`: the newest read among them;
   * `partial`: days an account had not been read for. Nothing is asked of Delta.
   */
  app.get('/api/report/delta-days', async (req, reply) => {
    const r = rangeOf((req.query ?? {}) as { from?: unknown; to?: unknown });
    if (typeof r === 'string') return refuse(reply, 400, { error: r });
    const kept = await ledgerRows(accountOf(req.query), r.from, r.to);
    const { days, partial } = deltaDayRows(kept);
    const syncedAt = kept.reduce<number | null>((m, x) => (x.delta && (m === null || x.checkedAt > m) ? x.checkedAt : m), null);
    const sum = (k: 'realisedUsd' | 'chargesUsd' | 'netUsd' | 'trades') => days.reduce((n, d) => n + d[k], 0);
    return {
      mode: svc.mode, from: r.from, to: r.to, source: 'delta', syncedAt, partial, days,
      totals: { realisedUsd: sum('realisedUsd'), chargesUsd: sum('chargesUsd'), netUsd: sum('netUsd'), trades: sum('trades') },
    };
  });

  // The P&L calendar as a spreadsheet that opens cleanly in Excel.
  app.get('/api/report/days.csv', async (req, reply) => {
    const r = rangeOf((req.query ?? {}) as { from?: unknown; to?: unknown });
    if (typeof r === 'string') return refuse(reply, 400, { error: r });
    const days = await pnlDays(askOf(r, req.query, svc.spot));
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="pnl-${r.from}-to-${r.to}.csv"`);
    return daysCsv(days);
  });

  /**
   * How the closed trades did in the range: win rate, profit factor, average win and loss -- overall, by strategy,
   * by broker account and by method-and-timeframe pair, after charges (`tradeStats`). Each group carries a name to show: the strategy's
   * current name, "By hand" for a trade nobody scheduled, the account's name.
   *
   * With `?strategy=` every figure is of those strategies' trades alone. `strategies` is the list to choose from,
   * and is not narrowed by the choice: every strategy with a trade closed in the range, each with its count and
   * net, and any strategy asked for that has none -- so a choice remembered from another range can still be seen
   * and taken off.
   *
   * `?method=` and `?tf=` the same way, with `methods` and `timeframes` their lists. Each list is of the trades
   * the *other* choices leave: the methods to choose from are those of the strategies and timeframes chosen, and
   * so on round -- so no list offers something the other choices have already emptied, and none is narrowed by
   * its own. `timeframes` is in the desk's order, the timeframe chain (`chain`) last.
   */
  app.get('/api/report/stats', async (req, reply) => {
    const r = rangeOf((req.query ?? {}) as { from?: unknown; to?: unknown });
    if (typeof r === 'string') return refuse(reply, 400, { error: r });
    // One answer for ten seconds -- ten minutes for a settled range (`heldFor`) -- and one working at a time for the same question.
    return heldFor(r)(req.url, async () => {
      const asked = askOf(r, req.query, svc.spot);
      const worked = await pnlStats(asked);
      // A deleted strategy keeps the name its trades were placed under.
      const { stats, strategyNames, methodNames } = worked;
      for (const x of await strategyStore().all().catch(() => [])) strategyNames.set(x.id, x.name);
      const accountNames = new Map<string, string>();
      try { for (const a of brokerAccounts().list()) accountNames.set(String(a.id), a.name); } catch { /* none set up */ }
      const named = (g: TradeStatsGroup, name: string) => ({ ...g, name });
      const strategyName = (key: string) => (key === 'manual' ? 'By hand' : strategyNames.get(key) ?? key);
      // Each list from the trades the other choice leaves, and not narrowed by its own.
      const choices = (groups: readonly TradeStatsGroup[], chosen: readonly string[] | null, name: (key: string) => string) => [
        ...groups.map((g) => ({ key: g.key, name: name(g.key), trades: g.trades, netUsd: g.netUsd })),
        ...(chosen ?? []).filter((k) => !groups.some((g) => g.key === k)).map((k) => ({ key: k, name: name(k), trades: 0, netUsd: 0 })),
      ];
      const strategies = choices(worked.strategies, asked.strategies, strategyName);
      const methods = choices(worked.methods, asked.methods, (key) => methodNames.get(key) ?? key);
      const place = (key: string) => { const i = TF_ORDER.indexOf(key); return i === -1 ? TF_ORDER.length : i; };
      const timeframes = choices(worked.timeframes, asked.tfs, (key) => (key === CHAIN_KEY ? 'With timeframe chain' : key))
        .sort((a, b) => place(a.key) - place(b.key) || a.key.localeCompare(b.key));
      return {
        mode: svc.mode,
        from: stats.from,
        to: stats.to,
        // More than `RANGE_MAX` trades saved in the range: the figures are of the newest that many (4 Nov 2026).
        truncated: worked.truncated,
        overall: stats.overall,
        strategies,
        methods,
        timeframes,
        byStrategy: stats.byStrategy.map((g) => named(g, strategyName(g.key))),
        byAccount: stats.byAccount.map((g) => named(g, g.key === 'none' ? 'No account' : accountNames.get(g.key) ?? `Account ${g.key}`)),
        byOption: stats.byOption.map((g) => named(g, g.key)),
        byAction: stats.byAction.map((g) => named(g, g.key === 'buy' ? 'Bought' : 'Sold')),
        byMethod: stats.byMethod.map((g) => named(g, methodNames.get(g.key) ?? g.key)),
        // A method on a timeframe: the method's name, and the timeframe said the way the trade lists say it.
        byPair: stats.byPair.map((g) => {
          const [method = g.key, mode, tf = ''] = g.key.split('|');
          return { ...named(g, methodNames.get(method) ?? method), tf: mode === 'mtf' ? `${tf} + TF chain` : tf };
        }),
        // Each timeframe's calls and puts apart: profit, loss, charges, net (17 Nov 2026).
        byTimeframeSide: stats.byTimeframeSide,
      };
    });
  });

  /** One day, minute by minute. Today unless asked otherwise. */
  app.get('/api/report/mtm', async (req, reply) => {
    const q = (req.query ?? {}) as { day?: unknown };
    const day = q.day === undefined || q.day === '' ? istDate(Date.now()) : String(q.day);
    if (!DAY.test(day)) return refuse(reply, 400, { error: 'Day must be YYYY-MM-DD.' });
    // The account named; with none ("All accounts"), every account's line added up minute by minute (19 Oct 2026).
    const account = accountOf(req.query);
    const samples = account !== null ? await journal().mtmSamples(day, account) : combineMtm(await journal().mtmSamplesEach(day));
    return {
      mode: svc.mode,
      day,
      samples,
      stats: mtmStats(samples),
      /** Days that have a line, newest first, so the picker offers only those. */
      days: await journal().mtmDays(120, account),
    };
  });
}
