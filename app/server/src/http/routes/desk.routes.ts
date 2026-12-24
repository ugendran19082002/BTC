import type { FastifyInstance, FastifyRequest } from 'fastify';
import { liveChain, historicalChain, liveExpiries, hoursSinceDeskOpen, simulationBacklog, WHOLE_BOARD, type Snapshot } from '../../market/chain.js';
import { readMarket } from '../../market/moves.js';
import { liveSpot, candles, tickerFeedHealth } from '../../market/delta.js';
import { ttlCache, ttlCacheStale } from '../ttl-cache.js';
import { distanceChangeNow } from '../../market/distance-change.js';
import { deskMetrics } from '../../observability/desk-metrics.js';
import { privateShadowMetrics } from '../../delta/private-shadow.js';
import { priceChangeNow } from '../../market/price-change.js';
import { scoreLegs, pickSells, bias, verdict, USDINR } from '../../domain/score.js';
import { recommend, type PickMode } from '../../domain/recommend.js';
import { DEFAULT_WALL_WITHIN_EM, optionStructure } from '../../domain/structure.js';
import { forecast, reloadHorizons } from '../../domain/forecast.js';
import { reloadCalibration } from '../../domain/calibration.js';
import { loadDays, reloadDays } from '../../backtest/backtest.js';
import { deskOpen, tradingService, tradingServices, LOSS_LIMIT_KEY, LOSS_LIMIT_ON_KEY, SHORT_CAP_KEY } from '../../trading/service.js';
import { appliedMigrations } from '../../db/migrate.js';
import { lastOptionSnapshot } from '../../market/option-snapshots.js';
import { flowFeedHealth, flowSummary, lastPerp, liveBook, livePerp, oiPulse, optionFlowSummary, perpOiChange } from '../../market/flow.js';
import { distanceReadings, distanceRuleOn, sideReadings } from '../../strategy/distance-delta.js';
import { distanceSkipWhy, skipRowAt } from '../../strategy/distance-skip.js';
import { btcHighAt, btcLevelPick } from '../../strategy/btc-level-delta.js';
import { isWeekendIst, weekendDeltaAt } from '../../strategy/weekend-delta.js';
import { lotDayAt, weekdayLotsAt } from '../../strategy/weekday-lots.js';
import { keptBurstBuy } from '../../strategy/burst-buy.js';
import { clusterDayOn, clusterHours } from '../../strategy/cluster-lots.js';
import { burstRows, burstTotals, burstWatch } from '../../trading/burst-buy.js';
import { burstSellRows, burstSellTotals, burstSellWatch, spotNow } from '../../trading/burst-sell.js';
import { flowReading, flowSkipHours, flowSkipWhy } from '../../strategy/flow-skip.js';
import { trendGuardHours, trendGuardWhy } from '../../strategy/trend-guard.js';
import { wipeSkipHours, wipeSkipWhy } from '../../strategy/wipe-skip.js';
import { perpAtMinutes } from '../../market/perp-minute.js';
import { atmIvAt } from '../../market/atm-iv.js';
import { istMinutes } from '../../strategy/schedule.js';
import { errorLog } from '../../observability/errors.js';
import { config, STARTED_AT } from '../../config.js';
import { judge, type GlanceReadings } from '../../observability/glance.js';
import { changes } from '../../market/changes.js';
import { one } from '../../db/pool.js';
import { strategyStore } from './strategy.routes.js';
import { refuse } from '../refuse.js';
import type { AuthLevel } from './session.routes.js';
import { emBuffer, verdict as sideVerdict } from '../../domain/direction.js';
import { DEFAULT_LIMITS } from '../../trading/precheck.js';
import { bestTradeNow } from '../../domain/best-trade-now.js';
import { outlook } from '../../domain/outlook.js';
import { pBetween } from '../../domain/probability.js';
import { attachEv } from '../../domain/ev.js';
import { noteOpenInterest, openInterestChange, ivChange, type OiChange } from '../../market/oi-history.js';
import { recordBoard } from '../../market/chain-features.js';
import { SHOCK_WINDOWS } from '../../domain/shock.js';
import { shockFrom } from '../../market/shock-now.js';

/**
 * The desk's read routes: health, the option chain, spot and candles, what
 * changed, the perpetual's tape, book and big prints for the chart, the trend
 * plan's paper log, chain.db reloads and the desk settings.
 */

/** Resolve the `at` query param: "now" (or absent) means live. */
function resolveAt(at: string | undefined): number | null {
  if (!at || at === 'now' || at === 'live') return null;
  const n = Number(at);
  if (Number.isFinite(n) && n > 1e9) return Math.floor(n);
  const t = Date.parse(at);
  if (Number.isNaN(t)) throw new Error(`cannot parse time "${at}"`);
  return Math.floor(t / 1000);
}

function snapshotFor(at: string | undefined, width: number, expiry?: string): Promise<Snapshot> {
  const ts = resolveAt(at);
  return ts === null ? liveChain(width, expiry) : historicalChain(ts, width, expiry);
}

type ChainQuery = {
  at?: string; width?: string; minPremium?: string; hedgeGap?: string;
  lots?: string; expiry?: string; requireHedge?: string; mode?: string; safetyBar?: string;
};

/** Where the level band is remembered. A desk setting, like the short cap. */
export const WALL_WITHIN_EM_KEY = 'wall_within_em';

/** The band in force: how far a wall may sit and still be a level, in expected moves. */
export function wallWithinEm(): number {
  const raw = Number(tradingService().settings.get(WALL_WITHIN_EM_KEY));
  return Number.isFinite(raw) && raw >= 0.25 && raw <= 20 ? raw : DEFAULT_WALL_WITHIN_EM;
}

/**
 * A request made from inside the API's own container: the Docker healthcheck,
 * or `docker compose exec api node -e "fetch(...)"`. Loopback, and not passed
 * on by a proxy -- anything from outside arrives through nginx, from another
 * container's address, with `X-Forwarded-For` set.
 */
function fromInside(req: FastifyRequest): boolean {
  const a = req.socket.remoteAddress;
  return (a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1') && req.headers['x-forwarded-for'] === undefined;
}

export function registerDeskRoutes(app: FastifyInstance) {
  /*
   * The health probe. Open, because the deploy scripts and Docker ask it without
   * a session -- but only "up, and the database answers" to anyone else. The
   * detail (every migration id, row counts, feed state, the clock) is a map of
   * the system, so it goes to a signed-in session or from inside the container
   * (security audit #13, docs/history/2026-09-11-security-audit.md; closed 30 Sep 2026).
   */
  app.get('/api/health', async (req) => {
    // One round trip, timed: a database that answers slowly is the first sign
    // of one about to stop answering.
    const t0 = Date.now();
    const db = await one('SELECT 1 AS ok')
      .then(() => ({ ok: true, latencyMs: Date.now() - t0 }))
      .catch((e: Error) => ({ ok: false, latencyMs: Date.now() - t0, error: e.message }));
    if (!req.signedIn && !fromInside(req)) return { ok: true, db: { ok: db.ok }, now: new Date().toISOString() };
    const days = loadDays();
    const optionSnapshots = db.ok ? await lastOptionSnapshot().catch(() => null) : null;
    return {
      ok: true,
      db,
      optionSnapshots,
      days: days.length,
      first: days[0]?.date ?? null,
      last: days[days.length - 1]?.date ?? null,
      // Which schema the database is on. A container that started against an
      // older database should be visible from outside rather than by symptom.
      schema: db.ok ? (await appliedMigrations()).map((m) => m.id) : [],
      // Both stores share one ledger, but only asking the trade store hid a
      // deploy whose strategy tables had never been created.
      strategies: db.ok ? (await strategyStore().all()).length : 0,
      // Where the board is coming from, and whether the simulation is keeping
      // up. A feed that has fallen back to polling should be visible from
      // outside rather than by a board that is eight seconds old.
      feed: tickerFeedHealth(),
      flowFeed: flowFeedHealth(),
      simulationBacklog: simulationBacklog(),
      now: new Date().toISOString(),
    };
  });

  /**
   * Just the price.
   *
   * Deliberately tiny and deliberately separate from /api/chain: the board is
   * expensive and refreshes every five seconds, while the number at the top of
   * the screen should tick. Polling the chain faster to move one figure would
   * be a hundred times the payload for the same answer.
   */
  app.get('/api/spot', async (_req, reply) => {
    const spot = await liveSpot().catch(() => null);
    if (spot === null) { reply.code(503); return { error: 'no price' }; }
    // Remembered here too, so the margin model has a fresh figure even when
    // nobody has loaded the chain recently.
    tradingService().noteSpot(spot);
    return { spot, at: Date.now() };
  });

  /**
   * What changed over 1m … 12h for BTC, one strike and its board, from the
   * desk's own records. The caller may pass the live figures for "now" so the
   * newest change is against the board on screen, not the last 5-minute row.
   */
  app.get('/api/changes', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const symbol = String(q.symbol ?? '');
    if (!/^[CP]-BTC-\d+-\d{6}$/.test(symbol)) return refuse(reply, 400, { error: 'symbol like C-BTC-78000-190926' });
    const expiry = symbol.split('-').pop()!;
    const n = (k: string) => { const v = Number(q[k]); return Number.isFinite(v) ? v : undefined; };
    // `entry`: the strategy's entry moment, epoch ms, for the since-entry row.
    const entry = n('entry');
    return changes(symbol, expiry, Date.now(), {
      spot: n('spot'), mark: n('mark'), oi: n('oi'), iv: n('iv'), volume: n('volume'),
      ceOi: n('ceOi'), peOi: n('peOi'), callVolume: n('callVolume'), putVolume: n('putVolume'), pcr: n('pcr'), atmIv: n('atmIv'),
    }, entry ?? null);
  });

  /**
   * The perpetual: its ticker (funding, open interest, turnover), the top of
   * its book, and the last hour's order flow by aggressor side; the flow is
   * summed from every print on the socket, and says how many of the minutes
   * it actually has.
   */
  /**
   * The desk's own gauges for the last five minutes: calls to Delta and how much of its quota they used,
   * how long a pass over the open trades takes, how long the signal run holds the thread. Read-only.
   * `privateSocket`: Delta's private socket in shadow, per account -- what it heard and how it compares with the
   * REST path (delta/private-shadow.ts).
   */
  app.get('/api/desk/metrics', async () => ({
    ...deskMetrics(),
    privateSocket: privateShadowMetrics(),
    // Each desk's wakes off the private socket (trading/fill-wake.ts): all zero unless DELTA_PRIVATE_WS=wake.
    fillWake: tradingServices().map((d) => ({ accountId: d.accountId, ...d.fillWake.metrics() })),
    legAudit: tradingServices().map((d) => ({ accountId: d.accountId, ...d.legAudit.metrics() })),
  }));

  /*
   * The desk's health for the phone, in one word -- ok, warn or down -- with the reasons and the readings behind them.
   * The readings: the board's and the tape's age, Delta's quota, late passes, open errors, the scheduler switch,
   * paper or live, and BTC's price for the signal trades' perp levels (6 Oct 2026). The rule is `judge` in
   * observability/glance.ts. Read-only, and cheap: one SELECT 1 and one count of the error log.
   */
  app.get('/api/desk/glance', async () => {
    const now = Date.now();
    const db = await one('SELECT 1 AS ok')
      .then(() => ({ ok: true, latencyMs: Date.now() - now }))
      .catch(() => ({ ok: false, latencyMs: Date.now() - now }));
    const [errors, perp] = await Promise.all([
      // A count, not the rows: this is asked every 15 s by every phone, and it only says how many (6 Oct 2026 review).
      db.ok ? errorLog().summary().then((s) => Number(s.unresolved)).catch(() => 0) : Promise.resolve(0),
      livePerp(now).catch(() => null),
    ]);
    const board = tickerFeedHealth();
    const tape = flowFeedHealth();
    const metrics = deskMetrics(now);
    const svc = tradingService();
    const newest = (...at: (number | null)[]) => at.reduce<number | null>((m, x) => (x !== null && (m === null || x > m) ? x : m), null);
    const readings: GlanceReadings = {
      now,
      db,
      board: { source: board.source, connected: board.connected, lastAt: newest(board.lastMessageAt, board.batchAt) },
      tape: { source: tape.source, connected: tape.connected, lastAt: tape.lastMessageAt },
      delta: { usedPct: metrics.delta.usedPct, rateLimited: metrics.delta.rateLimited.inWindow, failed: metrics.delta.failed },
      passes: {
        count: metrics.passes.count, late: metrics.passes.late, maxMs: metrics.passes.maxMs, tradesNow: metrics.passes.tradesNow,
        slowestTrades: metrics.passes.slowest?.trades ?? null, slowestAt: metrics.passes.slowest?.at ?? null,
      },
      threadMaxMs: metrics.thread?.maxMs ?? null,
      errors: { open: errors, lastAt: null },
      schedulerOn: svc.settings.get('scheduler_enabled') === '1',
      mode: svc.mode,
    };
    return {
      at: now, ...judge(readings), readings,
      // The perp's ticker for the phone's Market screen: already read above, so no extra call.
      btc: { spot: svc.spot, perpMark: perp?.mark ?? null, perp },
      build: { tag: config.buildTag, startedAt: STARTED_AT },
    };
  });

  /*
   * BTC now against then, for the Live screen's "Price change" card: each window back, and the desk's marks --
   * the first entry of the open positions (epoch ms) and the contract's day start, the previous 17:30 IST
   * settlement, a day before the expiry's own (epoch seconds).
   */
  app.get('/api/price-change', async (req, reply) => {
    try {
      const q = req.query as { entry?: string; expiry?: string };
      const entryMs = /^\d{12,13}$/.test(q.entry ?? '') ? Number(q.entry) : null;
      const expiryTs = /^\d{9,10}$/.test(q.expiry ?? '') ? Number(q.expiry) : null;
      const dayStartMs = expiryTs === null ? null : expiryTs * 1000 - 24 * 3_600_000;
      return await priceChangeNow(Date.now(), { entryMs, dayStartMs });
    } catch (e) { reply.code(502); return { error: (e as Error).message }; }
  });

  /*
   * Distance changes (23 Dec 2026, market/distance-change.ts; the phone's screen beside Price changes): the 0.14-delta strike's
   * distance from BTC on each side now, at the start of each window back (1 min to 12 h) and at the desk's marks (`entry`,
   * `expiry` as /api/price-change takes them). `?ref=` another delta (0.05-0.5).
   * Read from the minute record; every screen asking within half a minute shares one read.
   */
  const distanceChangeHeld = ttlCache<Awaited<ReturnType<typeof distanceChangeNow>>>(30_000);
  app.get('/api/distance-change', async (req, reply) => {
    const q = req.query as { ref?: string; entry?: string; expiry?: string };
    const ref = q.ref === undefined ? 0.14 : Number(q.ref);
    if (!(ref >= 0.05 && ref <= 0.5)) return refuse(reply, 400, { error: 'The delta is 0.05 to 0.5.' });
    // The marks as /api/price-change takes them: the first entry (epoch ms) and the expiry (epoch s), whose day starts a day before.
    const entryMs = /^\d{12,13}$/.test(q.entry ?? '') ? Number(q.entry) : null;
    const expiryTs = /^\d{9,10}$/.test(q.expiry ?? '') ? Number(q.expiry) : null;
    const dayStartMs = expiryTs === null ? null : expiryTs * 1000 - 24 * 3_600_000;
    try { return await distanceChangeHeld(`${ref}|${entryMs}|${dayStartMs}`, () => distanceChangeNow(Date.now(), ref, { entryMs, dayStartMs })); } catch (e) { reply.code(502); return { error: (e as Error).message }; }
  });

  const optionFlowHeld = ttlCache<Awaited<ReturnType<typeof optionFlowSummary>>>(10_000);
  app.get('/api/perp', async (req, reply) => {
    try {
      const now = Date.now();
      const q = req.query as { window?: string; expiry?: string };
      // Up to a day: the contract's whole life, or since the desk opened.
      const windowMin = Math.min(1440, Math.max(5, Number(q.window ?? 60) || 60));
      const expiry = /^\d{6}$/.test(q.expiry ?? '') ? q.expiry! : null;
      const [ticker, book, flow, oi, optionFlow] = await Promise.all([
        livePerp(now).catch(() => null),
        liveBook(now).catch(() => null),
        flowSummary(windowMin, now),
        expiry ? oiPulse(expiry, now).catch(() => null) : Promise.resolve(null),
        // The options' tape over the window -- up to a day of it -- is the heavy read here and a research figure,
        // not a trading one: every screen asking within ten seconds shares one read of it.
        expiry ? optionFlowHeld(`${expiry}|${windowMin}`, () => optionFlowSummary(expiry, windowMin, now)).catch(() => null) : Promise.resolve(null),
      ]);
      const perpOi = await perpOiChange(now, ticker ? { oiContracts: ticker.oiContracts, mark: ticker.mark } : null).catch(() => null);
      return { at: now, ticker, book, flow, oi, optionFlow, perpOi };
    } catch (e) {
      reply.code(502);
      return { error: (e as Error).message };
    }
  });

  // The expiries Delta has listed, nearest first.
  app.get('/api/expiries', async (_req, reply) => {
    try {
      return { expiries: await liveExpiries() };
    } catch (e) {
      reply.code(502);
      return { error: (e as Error).message };
    }
  });

  // The option board for an expiry, live or at a past moment, scored for a seller: EV per strike, picks, bias, OI change, structure.
  app.get('/api/chain', async (req, reply) => {
    const q = req.query as ChainQuery;
    try {
      /*
       * The whole board is read; `width` only decides how much of it is sent.
       *
       * The two are different questions. How many rows the chain table should
       * show is a preference; where the open interest sits is a fact about the
       * expiry, and answering it from a window meant the desk's own
       * open-interest wall moved when somebody changed the table size -- and
       * disagreed with the strategy, which read a window of its own. Everything
       * computed below sees every listed strike; only `legs` is trimmed.
       */
      const width = Number(q.width ?? 12);
      const shown = Number.isFinite(width) ? Math.max(1, width) : 12;
      const snap = await snapshotFor(q.at, WHOLE_BOARD, q.expiry || undefined);
      const scored = scoreLegs(snap);
      const minPremium = Number(q.minPremium ?? 15);
      const hedgeGap = Number(q.hedgeGap ?? 3);
      const lots = Number(q.lots ?? 10);
      const requireHedge = q.requireHedge === '1' || q.requireHedge === 'true';
      const mode: PickMode = q.mode === 'safety' ? 'safety' : 'premium';
      const safetyBar = Math.min(0.999, Math.max(0.5, Number(q.safetyBar ?? 0.98)));
      const picks = pickSells(scored, minPremium, hedgeGap);

      // Market context is best-effort: a throttled candle feed must not take the
      // chain down with it, it only costs the split its tested skew.
      // The day's move is measured from 05:30 IST, like every other "today".
      const market = snap.live
        ? await readMarket(hoursSinceDeskOpen(snap.ts)).catch(() => null)
        : null;

      // The margin model needs a spot, and the chain is where one arrives.
      if (snap.live) tradingService().noteSpot(snap.spot);

      /*
       * Open interest, remembered so a change can be read at all -- Delta's
       * ticker carries the current figure and no previous one.
       *
       * Live boards only. A historical snapshot reading today's buckets would
       * report a change that happened after the moment being looked at, and
       * writing into them would file a past board's open interest under now.
       */
      let oiChanges = new Map<string, OiChange>();
      let iv: Awaited<ReturnType<typeof ivChange>> = null;
      if (snap.live) {
        await noteOpenInterest({ ...snap, atmIv: snap.atmIv }, scored);
        oiChanges = await openInterestChange(snap, scored, 1);
        iv = await ivChange({ expiry: snap.expiry, ts: snap.ts, atmIv: snap.atmIv }, 15);
      }

      const recommendation = recommend(snap, scored, market, minPremium, lots, hedgeGap, mode, safetyBar);
      const structure = optionStructure(snap, market?.realisedVol ?? null, wallWithinEm());

      const shocks = SHOCK_WINDOWS.map((window) => shockFrom({
        snap,
        market,
        structure,
        oiChanges,
        iv: iv && { changePct: iv.changePct, overMinutes: iv.overMinutes, from: iv.from, to: iv.to },
        window,
      }));

      /*
       * Is there a side today, and would the desk's own gates take it?
       *
       * Description, not instruction: what the lots actually do is still
       * `recommendation.split`, which carries the 733-day record. This is the
       * reading a person does before trusting it -- and the answer on most days
       * is "no side", which is the point. See `domain/direction.ts`.
       */
      const shorts = {
        ce: recommendation.sides.find((x) => x.side === 'CE')?.leg.strike ?? null,
        pe: recommendation.sides.find((x) => x.side === 'PE')?.leg.strike ?? null,
      };
      const spreads = recommendation.sides
        .map((x) => {
          const leg = x.leg;
          const mid = leg.bid != null && leg.ask != null ? (leg.bid + leg.ask) / 2 : null;
          return mid && mid > 0 && leg.ask != null && leg.bid != null ? (leg.ask - leg.bid) / mid : null;
        })
        .filter((v): v is number => v !== null);
      const direction = sideVerdict({
        market,
        snap,
        shorts,
        execution: {
          worstSpreadPct: spreads.length ? Math.max(...spreads) : null,
          quoteAgeMs: null,
          hedged: recommendation.hedgeMissing ? false : null,
        },
        maxSpreadPct: DEFAULT_LIMITS.maxSpreadPct,
      });

      /*
       * The corridor: the chance BTC finishes between the two strikes the desk
       * would sell. `recommendation.bothZeroChance` is the same fact reached
       * from the two one-sided probabilities; this is it stated as the corridor
       * itself, with the expected move beside it for scale.
       */
      /*
       * One trade, named, with the six numbers it was chosen on.
       *
       * Ranked on arithmetic that has never been through the cross-period
       * screen -- the card says so -- and hedged the same way the engine
       * hedges, by counting listed strikes.
       */
      // The same function the watcher uses, so the phone and the screen can
      // never name different strikes for the same board. The premium floor is
      // the card's own setting, not the chain's.
      const best = bestTradeNow({
        snap, market, lots, hedgeGap, minPremiumUsd: tradingService().bestTradeMinPremiumUsd,
      });

      const containment = shorts.ce !== null && shorts.pe !== null && snap.atmIv !== null
        ? {
            low: shorts.pe,
            high: shorts.ce,
            probability: pBetween(snap.spot, shorts.pe, shorts.ce, snap.tte, snap.atmIv),
            lowBuffer: emBuffer(snap.spot, shorts.pe, snap.expectedMove),
            highBuffer: emBuffer(snap.spot, shorts.ce, snap.expectedMove),
          }
        : null;

      /*
       * The implied and measured move at each horizon, from Node's own record.
       * Until 29 Sep 2026 the analytics service's Down / Side / Up rows were
       * attached here -- a network call on every chain request, up to 1.2 s
       * when the service was slow or away -- for panels that have since gone;
       * nothing on screen read them any more, so the call went with them.
       */
      const ownOutlook = outlook({ snap, market });

      /*
       * The option board, recorded on a live board (never a past one, which
       * would file an old chain under now), because the readings nobody can
       * measure yet -- open interest, its change, the walls, max pain -- have
       * no history at all until this has been running for a year.
       */
      if (snap.live) await recordBoard(snap, scored, structure, oiChanges);

      return {
        snapshot: { ...snap, legs: undefined },
        legs: attachEv(scored, {
          spot: snap.spot, lots, minPremium,
          atmIv: snap.atmIv, expectedMove: snap.expectedMove,
        })
          .filter((l) => Math.abs(l.off) <= shown)
          .map((l) => ({ ...l, oiChange: oiChanges.get(`${l.cp}${l.strike}`) ?? null })),
        bias: bias(scored),
        picks,
        market,
        structure,
        /*
         * Every window, not one.
         *
         * Five minutes says whether something is happening *now*; four hours
         * says whether the session has been unusual, and they are different
         * questions. The readings are arithmetic over series already fetched,
         * so computing all four costs nothing measurable and lets the screen
         * switch between them without going back to the server.
         */
        shocks: shocks,
        forecast: forecast(snap),
        direction,
        containment,
        best,
        /*
         * Where BTC could be at each horizon: the implied band, the measured
         * one, and how often the measured distribution finished inside the
         * implied. Prediction only -- the options risk and the trade's
         * eligibility are separate answers from separate files, and mixing
         * them into one number is how "the market looks bullish" becomes
         * "sell this put".
         */
        outlook: ownOutlook,
        recommendation,
        requireHedge,
        verdict: verdict(snap, picks, minPremium, lots, market, {
          requireHedge,
          hedgeMissing: recommendation.hedgeMissing,
        }),
        usdinr: USDINR,
      };
    } catch (e) {
      const msg = (e as Error).message;
      // A stale expiry from the browser is not a bug — it happens whenever the
      // page was left open past settlement. Mark it deliberate so it stays out
      // of the error log, and answer 404 so the browser knows to refresh.
      if (msg.includes('no live contracts for expiry')) {
        return refuse(reply, 404, { error: msg });
      }
      // The upstream exchange being unreachable is not a client mistake.
      if (msg.includes('ticker feed empty') || msg.includes('delta request failed')) {
        reply.code(502);
        return { error: msg };
      }
      reply.code(400);
      return { error: msg };
    }
  });

  /**
   * BTC bars for the chart under the board, at the three resolutions the screen
   * offers. Public data, same feed the chain and the multi-timeframe read use.
   *
   * The span is fixed per resolution rather than taken from the query: the
   * chart is there to put the open-interest walls against recent price, and a
   * caller free to ask for a year of 1m bars is a caller who can hang the page.
   */
  // Past its seconds a timeframe's bars keep answering while Delta is asked again (17 Oct 2026, `ttlCacheStale`): the
  // chart that polled into an expired key waited the whole round trip, 0.7-2 s. Never older than a few minutes.
  const candlesFast = ttlCacheStale<Awaited<ReturnType<typeof candles>>>(5_000, 3 * 60_000);
  const candlesMid = ttlCacheStale<Awaited<ReturnType<typeof candles>>>(10_000, 10 * 60_000);
  const candlesSlow = ttlCacheStale<Awaited<ReturnType<typeof candles>>>(30_000, 30 * 60_000);
  app.get('/api/candles', async (req, reply) => {
    const q = req.query as { tf?: string };
    // Roughly 100-160 bars each, which is what fits the width legibly. A
    // caller free to ask for a year of 1m bars is a caller who can hang the
    // page, so the span belongs to the resolution rather than to the query.
    const spans: Record<string, { resolution: string; hours: number }> = {
      // Enough bars to zoom *out* into, not just enough to fill the width:
      // a chart you cannot pull back from is a chart that hides the context.
      '1m': { resolution: '1m', hours: 8 },
      '5m': { resolution: '5m', hours: 36 },
      '15m': { resolution: '15m', hours: 96 },
      '30m': { resolution: '30m', hours: 24 * 7 },
      '1h': { resolution: '1h', hours: 24 * 14 },
      '2h': { resolution: '2h', hours: 24 * 30 },
      '4h': { resolution: '4h', hours: 24 * 60 },
      '1d': { resolution: '1d', hours: 24 * 150 },
    };
    const tf = spans[q.tf ?? '5m'] ? (q.tf ?? '5m') : '5m';
    const span = spans[tf]!;
    const now = Math.floor(Date.now() / 1000);
    try {
      /*
       * One fetch from Delta per timeframe, shared by every screen for a few seconds (4 Oct 2026: each request
       * was a round trip to Delta, 680 ms). A closed candle never changes, and the chart draws the forming one
       * from the live tape, so a held answer costs nothing the screen shows. The screens' route only: the
       * signal engine reads its candles itself and must have them fresh the moment one closes.
       */
      const held = tf === '1m' ? candlesFast : tf === '5m' || tf === '15m' ? candlesMid : candlesSlow;
      const bars = await held(tf, () => candles('BTCUSD', now - span.hours * 3600, now, span.resolution));
      return { tf, resolution: span.resolution, bars };
    } catch (e) {
      // The chart is decoration around a board that still works without it.
      reply.code(502);
      return { error: (e as Error).message, tf, resolution: span.resolution, bars: [] };
    }
  });

  /*
   * Re-read chain.db after deploy/refresh.sh has shipped a new copy.
   *
   * Open to a signed-in session, and to the container itself, which is how
   * refresh.sh asks (`docker exec ... fetch`): the script has no session, and
   * behind the plain gate it got 401 every day from 11 to 30 Sep 2026.
   */
  app.post('/api/reload', { config: { auth: 'public' as AuthLevel } }, async (req, reply) => {
    if (!req.signedIn && !fromInside(req)) return refuse(reply, 401, { error: 'not signed in' });
    // A step at a time, the desk's thread let go between them: it looks at every open trade's stop (19 Dec 2026).
    const breathe = () => new Promise<void>((done) => { setImmediate(done); });
    const days = reloadDays();
    await breathe();
    const calibrationBuckets = reloadCalibration();
    await breathe();
    return { days, calibrationBuckets, horizons: reloadHorizons() };
  });

  /** Allowed setting keys and their valid values. */
  const ALLOWED_SETTINGS: Record<string, string[]> = {
    expiry_default: ['first', 'next_entry'],
  };

  /**
   * Settings holding a number rather than one of a fixed set.
   *
   * Listed separately because an allow-list cannot express "any whole number up
   * to whatever the margin covers today", and that ceiling is the whole point:
   * the browser may ask the desk to risk less, never more.
   */
  const NUMERIC_SETTINGS = [SHORT_CAP_KEY, WALL_WITHIN_EM_KEY];

  /**
   * Desk settings that survive a restart.
   *
   * GET returns every key the desk knows about. POST accepts one key/value
   * pair and validates it against the allow-list so the database never holds
   * a value nobody wrote the code to read.
   */
  app.get('/api/settings', async () => {
    const svc = tradingService();
    /*
     * Read the account before quoting a ceiling from it.
     *
     * The ceiling is "what margin can carry", which is what is free plus what
     * is already committed to open shorts. Both figures are remembered from the
     * last time something asked the exchange, and this route asked for neither
     * -- so a card that loaded just after a restart was told the desk was flat
     * and quoted a cap of 332 while 425 contracts were short. A cap below the
     * position it is capping is not a number anybody can act on.
     *
     * Both calls are cached for well under a second, so this costs nothing on
     * a screen that polls.
     */
    await Promise.all([
      svc.positionsForDisplay().catch(() => []),
      svc.balance().catch(() => 0),
    ]);
    const out: Record<string, string | null> = {};
    for (const key of [...Object.keys(ALLOWED_SETTINGS), ...NUMERIC_SETTINGS]) {
      out[key] = svc.settings.get(key);
    }
    // The short cap is kept per broker account: the one in force is the trading account's.
    out[SHORT_CAP_KEY] = svc.shortCapSetting === null ? null : String(svc.shortCapSetting);
    return {
      settings: out,
      /**
       * What the short cap is allowed to be, so the screen can show the room
       * rather than letting someone type a number the server will refuse.
       */
      shortCap: {
        inForce: svc.maxShortContracts,
        ceiling: svc.shortCeilingContracts,
        chosen: svc.shortCapSetting,
      },
      /** The day's loss budget on this account: on or off, the amount in force, half the account, and the one chosen. */
      lossLimit: svc.lossLimit,
    };
  });

  /*
   * The session loss limit of the account asked for (4 Nov 2026, trading/session-loss.ts): its sessions -- off with none
   * until set -- the session now with its loss against its limit, whether new entries are stopped for the day, and its
   * last square-offs. `?account=` as every desk route; with none, the default account's.
   */
  app.get('/api/desk/session-loss', async () => tradingService().sessionLossView());

  // Change them: `{ on, sessions: [{ from: "07:00", to: "08:00", limitInr: 1000 }] }`, checked, then kept.
  app.post('/api/desk/session-loss', async (req, reply) => {
    const res = await tradingService().setSessionLoss(req.body ?? null);
    if (!res.ok) return refuse(reply, 400, { error: res.reason });
    return { ok: true, ...(await tradingService().sessionLossView()) };
  });

  /*
   * The BTC-move exit of the account asked for (22 Nov 2026, trading/move-exit.ts): off until set. `POST` with
   * `{ on, pct, minutes, nearPct, from?, to?, sessions? }` -- `sessions` (30 Nov 2026) its rows by time, each
   * `{ from, to, pct, minutes, nearPct }` -- checked, then kept; refused (400) with the reason.
   */
  app.get('/api/desk/move-exit', async () => ({ setting: tradingService().moveExitSetting }));
  app.post('/api/desk/move-exit', async (req, reply) => {
    const res = await tradingService().setMoveExit(req.body ?? null);
    if (!res.ok) return refuse(reply, 400, { error: res.reason });
    return { ok: true, setting: res.moveExit };
  });

  /*
   * The distance rule of the account asked for (30 Nov 2026, strategy/distance-delta.ts): off until set. `POST` with
   * `{ on, ref, zoneLo, zoneHi, near, fall, zoneDelta, fallDelta }`, checked, then kept; refused (400) with the reason.
   */
  // With the reading now (30 Nov 2026, the strategy screen's chip): the reference strike's distance, an hour before, in points
  // of BTC, and which of the rule's two would hold -- said whether the rule is on or not, so the screen can show it either way.
  // `?ref=` (24 Dec 2026, owner: phone Home's distance card, "0.15 to 0.05 change pandra ... only show purpose"): the reading of
  // another delta, 0.05 to 0.15, to look at only -- the rule keeps its own delta, and by / delta are said only on that one.
  app.get('/api/desk/distance-delta', async (req) => {
    const setting = tradingService().distanceDeltaSetting;
    const at = Date.now();
    const asked = Number((req.query as { ref?: string }).ref);
    const ref = /^0\.\d{1,2}$/.test(String((req.query as { ref?: string }).ref ?? '')) && asked >= 0.05 && asked <= 0.15 ? asked : setting.ref;
    const own = ref === setting.ref;
    const [rd, sides] = await Promise.all([
      distanceReadings(at, ref).catch(() => ({ now: null, hourAgo: null })),
      sideReadings(at, ref),
    ]);
    const r = own ? distanceRuleOn({ ...setting, on: true }, rd.now, rd.hourAgo) : { by: null, delta: null };
    const spot = lastPerp()?.price ?? null;
    const pts = (d: number | null) => (d !== null && spot ? Math.round((d / 100) * spot) : null);
    // 7 Dec 2026 (owner: "CE distance, PE distance separately"): each side's own too, for the screens; the rule reads `now`.
    return { setting, reading: { at, ref, now: rd.now, hourAgo: rd.hourAgo, pts: pts(rd.now), by: r.by, delta: r.delta,
      ce: sides.ce, pe: sides.pe, cePts: pts(sides.ce), pePts: pts(sides.pe) } };
  });
  app.post('/api/desk/distance-delta', async (req, reply) => {
    const res = await tradingService().setDistanceDelta(req.body ?? null);
    if (!res.ok) return refuse(reply, 400, { error: res.reason });
    return { ok: true, setting: res.distanceDelta };
  });

  /*
   * The distance skip of the account asked for (7 Dec 2026, strategy/distance-skip.ts): off until set. `POST` with
   * `{ on, ref, rows: [{ from, to, atLeast, under }] }` (`under`: the too-close line, 13 Dec 2026; null for none), checked, then kept; refused (400) with the reason. `GET` says the reading
   * now too -- each side's distance, the session in force and whether a sale on each side would be skipped -- whether the
   * rule is on or not, so the screen can show what it would do.
   */
  app.get('/api/desk/distance-skip', async () => {
    const setting = tradingService().distanceSkipSetting;
    const at = Date.now();
    const sides = await sideReadings(at, setting.ref);
    const m = istMinutes(at);
    const row = skipRowAt(setting, m);
    const would = (side: 'CE' | 'PE', d: number | null) => distanceSkipWhy({ ...setting, on: true }, side, d, m) !== null;
    return { setting, reading: { at, ce: sides.ce, pe: sides.pe, row, skipCe: would('CE', sides.ce), skipPe: would('PE', sides.pe) } };
  });
  app.post('/api/desk/distance-skip', async (req, reply) => {
    const res = await tradingService().setDistanceSkip(req.body ?? null);
    if (!res.ok) return refuse(reply, 400, { error: res.reason });
    return { ok: true, setting: res.distanceSkip };
  });

  /*
   * The BTC-level delta of the account asked for (11 Dec 2026, strategy/btc-level-delta.ts): off until set. `POST` with
   * `{ on, lowerOnly, sessions: [{ from, to }], levels: [{ from, deltas }] }`, checked, then kept; refused (400) with the
   * reason. `GET` says the reading now too -- BTC, the session and level it is in and the delta the table gives -- whether
   * the rule is on or not, so the screen can show what it would do.
   */
  /*
   * The afternoon flow skip of the account asked for (11 Dec 2026, strategy/flow-skip.ts): on until switched off. `POST`
   * with `{ on, from, to, funding: { on, line }, volume: { on, ratio } }`, checked, then kept; refused (400) with the
   * reason. `GET` says the reading now too -- funding (× 100), the volume ratio, whether the hours hold now and whether a
   * call or a put would be skipped -- whether the rule is on or not, so the screen can show what it would do.
   */
  app.get('/api/desk/flow-skip', async () => {
    const setting = tradingService().flowSkipSetting;
    const at = Date.now();
    const r = await flowReading(at);
    const m = istMinutes(at);
    const on = { ...setting, on: true };
    return { setting, reading: { at, funding: r.funding, volRatio: r.volRatio, inHours: flowSkipHours(setting, m),
      skipCe: flowSkipWhy(on, 'CE', r, m) !== null, skipPe: flowSkipWhy(on, 'PE', r, m) !== null } };
  });
  app.post('/api/desk/flow-skip', async (req, reply) => {
    const res = await tradingService().setFlowSkip(req.body ?? null);
    if (!res.ok) return refuse(reply, 400, { error: res.reason });
    return { ok: true, setting: res.flowSkip };
  });

  /*
   * The 4-hour trend guard of the account asked for (12 Dec 2026, strategy/trend-guard.ts): off until set. `POST`
   * `{ on, pct, minutes }`, checked, then kept; refused (400) with the reason. `GET` says the perp now, then, the move and
   * whether a call or a put would be held back -- whether the rule is on or not.
   */
  app.get('/api/desk/trend-guard', async () => {
    const setting = tradingService().trendGuardSetting;
    const at = Date.now();
    const perp = lastPerp()?.price ?? null;
    const minute = Math.floor((at - setting.minutes * 60_000) / 60_000) * 60_000;
    const before = (await perpAtMinutes([minute]).catch(() => new Map<number, number>())).get(minute) ?? null;
    const on = { ...setting, on: true };
    return { setting, reading: { at, perp, before, movePct: perp !== null && before ? ((perp - before) / before) * 100 : null, inHours: trendGuardHours(setting, istMinutes(at)),
      skipCe: trendGuardWhy(on, 'CE', perp, before) !== null, skipPe: trendGuardWhy(on, 'PE', perp, before) !== null } };
  });
  app.post('/api/desk/trend-guard', async (req, reply) => {
    const res = await tradingService().setTrendGuard(req.body ?? null);
    if (!res.ok) return refuse(reply, 400, { error: res.reason });
    return { ok: true, setting: res.trendGuard };
  });

  /*
   * The wipe-out re-entry skip of the account asked for (12 Dec 2026, strategy/wipe-skip.ts): off until set. `POST` with
   * `{ on, maxOpen, volRatio, ivPts, ivMinutes, from, to }`, checked, then kept; refused (400) with the reason. `GET` says
   * each side's open count, the volume ratio, the IV rise and whether a call or a put would be skipped now.
   */
  app.get('/api/desk/wipe-skip', async () => {
    const svc = tradingService();
    const setting = svc.wipeSkipSetting;
    const at = Date.now();
    const [open, fr, ivNow, ivBefore] = await Promise.all([
      svc.openTrades().catch(() => []), flowReading(at), atmIvAt(at).catch(() => null), atmIvAt(at - setting.ivMinutes * 60_000).catch(() => null),
    ]);
    const ce = open.filter((t) => t.plan.optionSide === 'CE').length, pe = open.filter((t) => t.plan.optionSide === 'PE').length;
    const m = istMinutes(at); const on = { ...setting, on: true };
    const why = (side: 'CE' | 'PE', n: number) => wipeSkipWhy(on, side, { openOnSide: n, volRatio: fr.volRatio, ivNow, ivBefore }, m) !== null;
    return { setting, reading: { at, ce, pe, volRatio: fr.volRatio, ivUp: ivNow !== null && ivBefore !== null ? (ivNow - ivBefore) * 100 : null,
      inHours: wipeSkipHours(setting, m), skipCe: why('CE', ce), skipPe: why('PE', pe) } };
  });
  app.post('/api/desk/wipe-skip', async (req, reply) => {
    const res = await tradingService().setWipeSkip(req.body ?? null);
    if (!res.ok) return refuse(reply, 400, { error: res.reason });
    return { ok: true, setting: res.wipeSkip };
  });

  /*
   * The desk's own stop closes of one contract as one order, for the account asked for (18 Dec 2026,
   * trading/close-together.ts): off until set. `POST` `{ on, min }`, checked, then kept; refused (400) with the reason.
   */
  app.get('/api/desk/close-together', async () => ({ setting: tradingService().closeTogetherSetting }));
  app.post('/api/desk/close-together', async (req, reply) => {
    const res = await tradingService().setCloseTogether(req.body ?? null);
    if (!res.ok) return refuse(reply, 400, { error: res.reason });
    return { ok: true, setting: res.closeTogether };
  });

  /*
   * The leverage by option price of the account asked for (17 Dec 2026, strategy/leverage-price.ts): off until set. `POST`
   * `{ on, rows: [{ from, leverage }], below }`, checked, then kept; refused (400) with the reason. `GET` with it: BTC's spot
   * (for the margin a lot takes at each leverage and the room its stop has), the account's free balance as last read (no
   * call to Delta here), its open sales by the leverage they are held at, and whether each account has it on.
   */
  app.get('/api/desk/leverage-by-price', async () => {
    const svc = tradingService();
    const at = Date.now();
    const open = (await svc.openTrades().catch(() => [])).filter((t) => t.plan.action !== 'buy' && t.plan.origin !== 'burst-sell' && t.state.position !== 0);
    const held = new Map<number, number>();
    for (const t of open) held.set(t.plan.leverage, (held.get(t.plan.leverage) ?? 0) + 1);
    return {
      setting: svc.leveragePriceSetting, usdInr: USDINR,
      reading: { at, spot: await spotNow(at).catch(() => null), freeUsd: svc.lastBalanceUsd, held: [...held].map(([leverage, trades]) => ({ leverage, trades })).sort((a, b) => b.leverage - a.leverage) },
      accounts: tradingServices().filter((d) => d.accountId !== null && deskOpen(d.accountId)).map((d) => ({ id: d.accountId!, on: d.leveragePriceSetting.on })),
    };
  });
  app.post('/api/desk/leverage-by-price', async (req, reply) => {
    const res = await tradingService().setLeveragePrice(req.body ?? null);
    if (!res.ok) return refuse(reply, 400, { error: res.reason });
    return { ok: true, setting: res.leveragePrice };
  });

  /*
   * The weekend delta of the account asked for (14 Dec 2026, strategy/weekend-delta.ts): off until set. `POST` `{ on, am, pm }`,
   * checked, then kept; refused (400) with the reason. `GET` says whether it is a weekend now (IST) and the delta a sale
   * takes by this rule at this minute (null: the strategy's own).
   */
  app.get('/api/desk/weekend-delta', async () => {
    const setting = tradingService().weekendDeltaSetting;
    const at = Date.now();
    const r = weekendDeltaAt(setting, at);
    return { setting, reading: { at, weekend: isWeekendIst(at), delta: r?.delta ?? null, part: r?.part ?? null } };
  });
  app.post('/api/desk/weekend-delta', async (req, reply) => {
    const res = await tradingService().setWeekendDelta(req.body ?? null);
    if (!res.ok) return refuse(reply, 400, { error: res.reason });
    return { ok: true, setting: res.weekendDelta };
  });

  /*
   * The lots by the day of the week of the account asked for (21 Dec 2026, strategy/weekday-lots.ts): off until set. `POST`
   * `{ on, mon, tue, wed, thu, fri, sat, sun }`, each day whole lots or null (the strategy's own), checked, then kept;
   * refused (400) with the reason. `GET` says the day it is now (IST), the lots a sale takes by this rule (null: the
   * strategy's own) and what the strategies' own are (`own`, their average; null with none).
   */
  app.get('/api/desk/weekday-lots', async () => {
    const svc = tradingService();
    const setting = svc.weekdayLotsSetting;
    const at = Date.now();
    return { setting, reading: { at, day: lotDayAt(at), lots: weekdayLotsAt(setting, at)?.lots ?? null, own: await svc.strategyLots() } };
  });
  app.post('/api/desk/weekday-lots', async (req, reply) => {
    const res = await tradingService().setWeekdayLots(req.body ?? null);
    if (!res.ok) return refuse(reply, 400, { error: res.reason });
    return { ok: true, setting: res.weekdayLots };
  });
  // The sell burst lots (21 Dec 2026, strategy/cluster-lots.ts): the setting, and whether now is within its hours.
  app.get('/api/desk/cluster-lots', async () => {
    const setting = tradingService().clusterLotsSetting;
    const at = Date.now();
    const day = lotDayAt(at);
    return { setting, reading: { at, inHours: clusterHours(setting, istMinutes(at)), day, dayOn: clusterDayOn(setting, day) } };
  });
  app.post('/api/desk/cluster-lots', async (req, reply) => {
    const res = await tradingService().setClusterLots(req.body ?? null);
    if (!res.ok) return refuse(reply, 400, { error: res.reason });
    return { ok: true, setting: res.clusterLots };
  });

  /*
   * The burst buy (15 Dec 2026, strategy/burst-buy.ts, trading/burst-buy.ts): one setting for the whole desk, every account
   * following it (its own menu since 15 Dec); off until set, paper or live. `POST` the setting, checked, then kept;
   * refused (400) with the reason. `GET` the setting, the desk-wide hits now on each side within its window and each
   * side's last trigger, and every account's buys of the last `days` session days (1 to 31, default 1: today's), newest
   * first, with their totals. One rule since 17 Dec 2026 (the second rule, 15–17 Dec, removed; its records are still listed).
   */
  app.get('/api/desk/burst-buy', async (req) => {
    const svc = tradingService();
    const setting = svc.burstBuySetting;
    const at = Date.now();
    const days = Math.min(31, Math.max(1, Number((req.query as { days?: string } | null)?.days ?? 1) || 1));
    const sessionStart = Date.parse(`${new Date(at + 12 * 3_600_000).toISOString().slice(0, 10)}T12:00:00Z`) - 86_400_000;
    const buys = await burstRows(null, sessionStart - (days - 1) * 86_400_000, at + 1, keptBurstBuy(setting).lateTrail ?? null, at);
    const w = burstWatch();
    const c = w?.counter;
    return {
      setting,
      reading: {
        at, watching: w !== null,
        hits: { CE: c?.count('CE', at, setting.windowMin) ?? 0, PE: c?.count('PE', at, setting.windowMin) ?? 0 },
        lastTrigger: { CE: c?.lastTrigger('CE') ?? null, PE: c?.lastTrigger('PE') ?? null },
      },
      days, buys,
      totals: burstTotals(buys),
    };
  });
  app.post('/api/desk/burst-buy', async (req, reply) => {
    // A page from before 17 Dec 2026 saving its second rule: refused, so it can never overwrite the one rule.
    if ((req.query as { rule?: string } | null)?.rule !== undefined) return refuse(reply, 400, { error: 'There is one burst buy rule now (rule 2 was removed on 17 Dec 2026): reload the page.' });
    const res = await tradingService().setBurstBuy(req.body ?? null);
    if (!res.ok) return refuse(reply, 400, { error: res.reason });
    return { ok: true, setting: res.burstBuy, applied: res.applied };
  });

  /*
   * The burst sell (17 Dec 2026, strategy/burst-sell.ts, trading/burst-sell.ts): one setting for the whole desk, on
   * paper or live (a real sale on each account's desk); off until set. `GET` the setting, the hits now on each side on its own
   * trigger (17 Dec 2026; null when not watching), BTC's spot (for the margin and the close-out at the leverage), each running account with the
   * free balance its desk last read (no call to Delta here), and the sales of the last `days` session days (1 to 31, default
   * 1: today's), newest first; the totals are those of the setting's mode alone, so paper money is never added to real.
   */
  app.get('/api/desk/burst-sell', async (req) => {
    const svc = tradingService();
    const setting = svc.burstSellSetting;
    const at = Date.now();
    const days = Math.min(31, Math.max(1, Number((req.query as { days?: string } | null)?.days ?? 1) || 1));
    const sessionStart = Date.parse(`${new Date(at + 12 * 3_600_000).toISOString().slice(0, 10)}T12:00:00Z`) - 86_400_000;
    const [sales, spot] = await Promise.all([burstSellRows(sessionStart - (days - 1) * 86_400_000, at + 1), spotNow(at)]);
    const w = burstSellWatch();
    return {
      setting, reading: { at, spot, watching: w !== null, trigger: w?.reading(at) ?? null },
      accounts: tradingServices().filter((d) => d.accountId !== null && deskOpen(d.accountId)).map((d) => ({ id: d.accountId!, freeUsd: d.lastBalanceUsd })),
      usdInr: USDINR, days, sales, totals: burstSellTotals(sales.filter((x) => x.mode === setting.mode)),
    };
  });
  app.post('/api/desk/burst-sell', async (req, reply) => {
    const res = await tradingService().setBurstSell(req.body ?? null);
    if (!res.ok) return refuse(reply, 400, { error: res.reason });
    return { ok: true, setting: res.burstSell };
  });

  app.get('/api/desk/btc-level-delta', async () => {
    const setting = tradingService().btcLevelDeltaSetting;
    const at = Date.now();
    const btc = lastPerp()?.price ?? null;
    const hi = await btcHighAt(at, setting.windowDays);
    const r = btcLevelPick({ ...setting, on: true, lowerOnly: false }, btc, hi.high, istMinutes(at), null);
    // The row's cell for every session too, for the card's line ("row 25% → S1 0.11 / S2 0.09").
    const row = r.level !== null ? setting.levels[r.level]!.deltas : null;
    return { setting, reading: { at, btc, high: hi.high, days: hi.days, below: r.below, session: r.session, level: r.level, row, delta: r.delta, why: r.why } };
  });
  app.post('/api/desk/btc-level-delta', async (req, reply) => {
    const res = await tradingService().setBtcLevelDelta(req.body ?? null);
    if (!res.ok) return refuse(reply, 400, { error: res.reason });
    return { ok: true, setting: res.btcLevelDelta };
  });

  /*
   * The session's limit worked out again by hand (20 Nov 2026, `SessionLossGuard.recompute`): `GET` says what it would
   * become, or why not, changing nothing -- the screen's confirm box; `POST` makes it so. Refused (409) with the reason:
   * no session now, stopped for today, a limit in rupees, nothing to work it out from, or a loss already at the new limit.
   */
  app.get('/api/desk/session-loss/recompute', async () => tradingService().sessionLossRecompute(false));
  app.post('/api/desk/session-loss/recompute', async (_req, reply) => {
    // Never lower in the session (owner, 21 Nov 2026): a recompute that would is refused with both figures.
    const r = await tradingService().sessionLossRecompute(true);
    if (!r.ok) return refuse(reply, 409, { error: r.reason });
    return { ...r, ...(await tradingService().sessionLossView()) };
  });

  // Save one desk setting; the short cap may be lowered freely but never raised past what margin covers.
  app.post('/api/settings', async (req, reply) => {
    const { key, value } = (req.body ?? {}) as { key?: string; value?: string };
    if (!key || typeof value !== 'string') {
      reply.code(400);
      return { error: 'key and value are required' };
    }

    // The short cap is a number with a ceiling rather than one of a fixed set,
    // and the ceiling moves with the balance, so the service owns the decision.
    /*
     * How far a wall may sit and still be drawn as support or resistance, in
     * expected moves. A fraction, not a whole number: half an expected move is
     * a reasonable band on a quiet afternoon.
     */
    if (key === WALL_WITHIN_EM_KEY) {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0.25 || n > 20) {
        reply.code(400);
        return { error: 'The level band must be between 0.25 and 20 expected moves.' };
      }
      await tradingService().settings.set(WALL_WITHIN_EM_KEY, String(n));
      return { ok: true, key, value: String(n) };
    }

    if (key === SHORT_CAP_KEY) {
      const svc = tradingService();
      const n = Number(value);
      if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
        reply.code(400);
        return { error: 'the short cap must be a whole number of contracts, at least 1' };
      }
      const res = await svc.setShortCap(n);
      // Holding the line against too large a cap is the desk working, not a
      // fault, so it is marked and stays out of the error log.
      if (!res.ok) return refuse(reply, 422, { error: res.reason });
      return { ok: true, key, value: String(res.cap), shortCap: {
        inForce: res.cap, ceiling: svc.shortCeilingContracts, chosen: svc.shortCapSetting,
      } };
    }

    /*
     * The day's loss budget, per account (13 Oct 2026): its amount in USD -- empty or "default" goes back to half
     * the account -- and whether it stops orders at all.
     */
    if (key === LOSS_LIMIT_KEY || key === LOSS_LIMIT_ON_KEY) {
      const svc = tradingService();
      if (key === LOSS_LIMIT_ON_KEY && value !== '0' && value !== '1') {
        reply.code(400);
        return { error: 'the loss budget switch is "1" (on) or "0" (off)' };
      }
      const back = value.trim() === '' || value.trim() === 'default';
      const res = await svc.setDailyLoss(key === LOSS_LIMIT_ON_KEY ? { on: value === '1' } : { usd: back ? null : Number(value) });
      if (!res.ok) return refuse(reply, 422, { error: res.reason });
      return { ok: true, key, value: key === LOSS_LIMIT_ON_KEY ? value : String(res.lossLimit.chosenUsd ?? ''), lossLimit: res.lossLimit };
    }

    const allowed = ALLOWED_SETTINGS[key];
    if (!allowed) {
      reply.code(400);
      return { error: `unknown setting "${key}"` };
    }
    if (!allowed.includes(value)) {
      reply.code(400);
      return { error: `invalid value "${value}" for setting "${key}"; allowed: ${allowed.join(', ')}` };
    }
    await tradingService().settings.set(key, value);
    return { ok: true, key, value };
  });
}
