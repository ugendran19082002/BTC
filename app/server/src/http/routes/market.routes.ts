import type { FastifyInstance } from 'fastify';
import { tradingService } from '../../trading/service.js';
import { SETTLE_MIN_IST, sessionDayOf } from '../../report/market-day.js';
import { REPORT_FIRST_DAY, REPORT_MAX_DAYS, type ReportFilters } from '../../report/market-report.js';
import { strategyCaveats } from '../../report/signal-backtest.js';
import { rows } from '../../db/pool.js';
import { methodsSchema } from '../../entry/catalogue.js';
import { marketBreakdown, marketReport } from '../../report/backtest-run.js';
import { cleanConfig } from './strategy.routes.js';
import { autoMethodsProblems, actionOf, validateConfig, type Strategy } from '../../strategy/types.js';
import { refuse } from '../refuse.js';
import { accountOf } from '../account-query.js';
import { SKIP_DAYS_KEY, WALK_MAX_DAYS, WALK_MAX_HOLDOUT, autoPick, autoWindow, methodRecord, skipDaysOf, walkForwardOf } from '../../strategy/auto-methods.js';
import { METHODS } from '../../entry/methods.js';

/**
 * The market report (13 Oct 2026): every expiry day -- 5:30 PM IST to 5:30 PM IST -- with the kind of day the
 * BTC perp had, and what the signal history and the real orders made on it. Read-only.
 *
 * `?from=&to=` are expiry days (YYYY-MM-DD, the day the contract settles); without them, from 1 Oct 2026 to the
 * day in progress. `?account=` is one broker account's orders (the signal history has no account). `?tf=`,
 * `?method=` and `?strategy=` keep only those timeframes (`chain` for the timeframe chain), entry methods and
 * strategies; a strategy narrows the real orders only.
 */
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function rangeOf(q: { from?: unknown; to?: unknown }, now = Date.now()): { from: string; to: string } | string {
  const today = sessionDayOf(now);
  const from = q.from === undefined || q.from === '' ? REPORT_FIRST_DAY : String(q.from);
  const to = q.to === undefined || q.to === '' ? today : String(q.to);
  if (!DAY.test(from) || !DAY.test(to) || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) return 'Dates must be YYYY-MM-DD.';
  if (from > to) return 'The start date must not be after the end date.';
  if (Date.parse(to) - Date.parse(from) > REPORT_MAX_DAYS * 86_400_000) return `At most ${REPORT_MAX_DAYS} days at a time.`;
  return { from, to };
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
/** "17:31" as a minute of the expiry day: 0 is 5:30 PM IST, 1439 is 5:29 PM. */
const sessionMinute = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  return (h * 60 + m - SETTLE_MIN_IST + 1_440) % 1_440;
};

/**
 * `fromTime` / `toTime` (IST, `HH:MM`): only trades entered from one minute to the other, both included, in the order
 * of an expiry day -- 17:31 to 17:29 is the whole contract but its settlement minute, 07:00 to 11:00 the morning.
 * Neither: the whole day (null). One without the other, or the end before the start, is refused in words.
 */
export function windowOf(q: { fromTime?: unknown; toTime?: unknown }): { from: number; to: number } | null | string {
  const a = q.fromTime === undefined || q.fromTime === '' ? null : String(q.fromTime);
  const b = q.toTime === undefined || q.toTime === '' ? null : String(q.toTime);
  if (a === null && b === null) return null;
  if (a === null || b === null || !HHMM.test(a) || !HHMM.test(b)) return 'Give both times, as HH:MM (IST).';
  const w = { from: sessionMinute(a), to: sessionMinute(b) };
  if (w.from > w.to) return 'The end time comes before the start in the contract\'s day (5:30 PM to 5:30 PM IST).';
  return w;
}

/** The report itself is not filtered any more (13 Oct 2026). */
const NO_FILTERS: ReportFilters = { account: null, tfs: null, methods: null, strategies: null };

export function registerMarketRoutes(app: FastifyInstance) {
  /**
   * Every method's record as options under a strategy's rules as they stand on the form (owner, 13 Oct 2026: "in
   * the strategy form the signal filter's profit and loss must be by the option's TGT and SL, not the perp's --
   * now it is the perp's"). The body is the form's own draft (`{ config }`), saved or not. Each method is tried
   * on every one of its signals in the strategy's way and timeframes -- not only the methods ticked, and with no
   * "at most open", so one method's place is not taken by another's -- sold as the strategy would sell it (its
   * strike rule at each hour, its lots, its hours and no-entry window, its SL / TGT distances) and bought back as
   * it would buy it back: the perp at the signal's stop or its target, or the option at its own target or stop
   * first. The money is the option's, after charges. Read-only; nothing is saved.
   */
  app.post('/api/signal-backtest/methods', async (req, reply) => {
    const body = (req.body ?? {}) as { config?: unknown; from?: unknown; to?: unknown };
    const raw = body.config;
    if (!raw || typeof raw !== 'object') return refuse(reply, 400, { error: 'A strategy\'s settings are needed: { config }.' });
    await methodsSchema();
    const every = (await rows<{ id: string }>('SELECT id FROM entry_methods ORDER BY id')).map((m) => m.id);
    const asked = cleanConfig(raw);
    if (asked.trigger !== 'signal' || !asked.signal) return refuse(reply, 422, { error: 'Only a signal strategy has methods to give a record.', problems: ['Only a signal strategy has methods to give a record.'] });
    if (actionOf(asked.signal) !== 'sell') {
      const why = 'A record as options is worked out for strategies that sell; one that buys is shown on the perp\'s points.';
      return refuse(reply, 422, { error: why, problems: [why] });
    }
    // Every method, whichever are ticked; and (`draft` below) each on all its signals, with no place for one to take from another.
    const config = { ...asked, signal: { ...asked.signal, methods: every } };
    const problems = validateConfig(config);
    if (problems.length) return refuse(reply, 422, { error: problems.join(' '), problems });
    const now = Date.now();
    // `from` and `to` (expiry days) where they are given; else from the report's first day, and no further back
    // than the days the backtest keeps ready.
    let from: string, to: string;
    if (body.from !== undefined || body.to !== undefined) {
      const given = rangeOf({ from: body.from, to: body.to }, now);
      if (typeof given === 'string') return refuse(reply, 400, { error: given });
      ({ from, to } = given);
    } else {
      to = sessionDayOf(now);
      const earliest = new Date(Date.parse(`${to}T00:00:00Z`) - 44 * 86_400_000).toISOString().slice(0, 10);
      from = earliest > REPORT_FIRST_DAY ? earliest : REPORT_FIRST_DAY;
    }
    const draft: Strategy = { id: 'draft', name: 'draft', enabled: false, config, accountId: null, createdAt: now, updatedAt: now };
    const r = await methodRecord(config, { from, to, now, spot: tradingService().spot });
    return { ...r, caveats: strategyCaveats(draft) };
  });

  /**
   * The methods' daily update, now, on the form's draft (owner, 16 Oct 2026): the list it would set by the draft's
   * own win rate, least trades and days, and the run as it would be kept. Nothing is saved -- the form takes the
   * list and saving it is the owner's act; the desk's own run at the day's time saves.
   */
  app.post('/api/strategies/auto-methods/pick', async (req, reply) => {
    const raw = ((req.body ?? {}) as { config?: unknown }).config;
    if (!raw || typeof raw !== 'object') return refuse(reply, 400, { error: 'A strategy\'s settings are needed: { config }.' });
    const asked = cleanConfig(raw);
    if (asked.trigger !== 'signal' || !asked.signal) return refuse(reply, 422, { error: 'Only a signal strategy has methods to pick.', problems: ['Only a signal strategy has methods to pick.'] });
    if (actionOf(asked.signal) !== 'sell') {
      const why = 'The methods are picked by their record as options sold: a strategy that buys has none.';
      return refuse(reply, 422, { error: why, problems: [why] });
    }
    const auto = asked.signal.autoMethods ?? null;
    const autoBad = auto ? autoMethodsProblems(auto) : ['The daily update\'s settings are needed: win rate, least trades and days.'];
    if (autoBad.length) return refuse(reply, 422, { error: autoBad.join(' '), problems: autoBad });
    // An empty list is what this is for: checked with every method, as the record is worked out.
    const problems = validateConfig({ ...asked, signal: { ...asked.signal, methods: METHODS.map((m) => m.id) } });
    if (problems.length) return refuse(reply, 422, { error: problems.join(' '), problems });
    // The desk's skipped days left out, as every pick does (9 Nov 2026).
    return autoPick(asked, auto!, Date.now(), tradingService().spot, methodRecord, skipDaysOf(tradingService().settings.get(SKIP_DAYS_KEY)));
  });

  /**
   * The draft's daily-update rule walked forward, with an untouched holdout (18 Oct 2026, the R&D audit): each test day
   * traded with what the rule picked from the days before it alone; the last `holdout` days reported apart; every
   * method and the list as it stands beside it (`walkForward`). `{ config, from?, to?, holdout? }`: finished expiry
   * days, at most 30, `to` the last finished one and `from` 13 before it (no earlier than the record allows) where not
   * given; `holdout` 0 to 10, 3 where not given, leaving at least one day to walk. Read-only.
   */
  app.post('/api/strategies/auto-methods/walk-forward', async (req, reply) => {
    const body = (req.body ?? {}) as { config?: unknown; from?: unknown; to?: unknown; holdout?: unknown };
    if (!body.config || typeof body.config !== 'object') return refuse(reply, 400, { error: 'A strategy\'s settings are needed: { config }.' });
    const asked = cleanConfig(body.config);
    if (asked.trigger !== 'signal' || !asked.signal) return refuse(reply, 422, { error: 'Only a signal strategy has methods to pick.', problems: ['Only a signal strategy has methods to pick.'] });
    if (actionOf(asked.signal) !== 'sell') {
      const why = 'The methods are picked by their record as options sold: a strategy that buys has none.';
      return refuse(reply, 422, { error: why, problems: [why] });
    }
    const auto = asked.signal.autoMethods ?? null;
    const autoBad = auto ? autoMethodsProblems(auto) : ['The daily update\'s settings are needed: win rate, least trades and days.'];
    if (autoBad.length) return refuse(reply, 422, { error: autoBad.join(' '), problems: autoBad });
    const problems = validateConfig({ ...asked, signal: { ...asked.signal, methods: METHODS.map((m) => m.id) } });
    if (problems.length) return refuse(reply, 422, { error: problems.join(' '), problems });
    const now = Date.now();
    const last = autoWindow(now, 1).to;
    const day = (v: unknown) => (typeof v === 'string' && DAY.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);
    const plusDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
    const to = body.to === undefined || body.to === '' ? last : day(body.to);
    if (!to) return refuse(reply, 400, { error: 'Dates must be YYYY-MM-DD.' });
    if (to > last) return refuse(reply, 400, { error: `The last day is ${last}: the day being traded is not finished.` });
    // The first test day has the rule's whole look-back before it, inside the record.
    const firstTest = plusDays(REPORT_FIRST_DAY, auto!.days);
    const fromAsked = body.from === undefined || body.from === '' ? null : day(body.from);
    if (body.from !== undefined && body.from !== '' && !fromAsked) return refuse(reply, 400, { error: 'Dates must be YYYY-MM-DD.' });
    const from = fromAsked ?? (plusDays(to, -13) > firstTest ? plusDays(to, -13) : firstTest);
    if (from > to) return refuse(reply, 400, { error: `The first test day must not be after the last; with ${auto!.days} days to look back, the first is ${firstTest}.` });
    if (from < firstTest) return refuse(reply, 400, { error: `With ${auto!.days} days to look back, the first test day is ${firstTest}: the record starts ${REPORT_FIRST_DAY}.` });
    const tests = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
    if (tests > WALK_MAX_DAYS) return refuse(reply, 400, { error: `At most ${WALK_MAX_DAYS} test days at a time.` });
    const holdout = body.holdout === undefined || body.holdout === '' ? Math.min(3, tests - 1) : Number(body.holdout);
    if (!Number.isInteger(holdout) || holdout < 0 || holdout > WALK_MAX_HOLDOUT) return refuse(reply, 400, { error: `The holdout is a whole number of days from 0 to ${WALK_MAX_HOLDOUT}.`, testDays: tests });
    // How many days can be tested is the record's length less the rule's look-back: said in numbers, with what fits.
    if (holdout >= tests) {
      const why = `Only ${tests} finished day${tests === 1 ? ' has' : 's have'} the rule's whole ${auto!.days}-day look-back inside the record (it starts ${REPORT_FIRST_DAY}), so at most ${tests - 1} can be held out${tests - 1 === 0 ? ' -- none' : ''}. A shorter look-back leaves more days to test.`;
      return refuse(reply, 400, { error: why, testDays: tests, holdoutMax: tests - 1 });
    }
    return walkForwardOf(asked, auto!, { from, to, holdout, now, spot: tradingService().spot, first: REPORT_FIRST_DAY });
  });

  /**
   * Each expiry day with its figures, its kind and both records' totals. `?account=` is one broker account's orders;
   * `?fromTime=&toTime=` only the trades entered in that window of each day (`windowOf`).
   */
  app.get('/api/market-report', async (req, reply) => {
    const r = rangeOf((req.query ?? {}) as { from?: unknown; to?: unknown });
    if (typeof r === 'string') return refuse(reply, 400, { error: r });
    const window = windowOf((req.query ?? {}) as { fromTime?: unknown; toTime?: unknown });
    if (typeof window === 'string') return refuse(reply, 400, { error: window });
    return marketReport({ ...r, now: Date.now(), spot: tradingService().spot, ...NO_FILTERS, account: accountOf(req.query), window });
  });

  /** One expiry day opened (`?day=`): both records by pair, timeframe, method and strategy, in the same window. */
  app.get('/api/market-report/breakdown', async (req, reply) => {
    const day = (req.query as { day?: unknown } | null)?.day;
    if (typeof day !== 'string' || !DAY.test(day) || Number.isNaN(Date.parse(day))) return refuse(reply, 400, { error: 'Day must be YYYY-MM-DD.' });
    const window = windowOf((req.query ?? {}) as { fromTime?: unknown; toTime?: unknown });
    if (typeof window === 'string') return refuse(reply, 400, { error: window });
    return marketBreakdown({ from: day, to: day, now: Date.now(), spot: tradingService().spot, day, ...NO_FILTERS, account: accountOf(req.query), window });
  });
}
