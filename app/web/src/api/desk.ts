import type { CandlesResponse, ChainResponse, ExpiryOption } from '@/types/desk';
import { json, post } from '@/api/client';
import { accountScope, withAccount } from '@/lib/account-scope';

/**
 * The desk's read calls: the option chain, spot and candles, what changed, the
 * perpetual's tape, book and big prints, the trend plan's paper log, health and
 * settings. One function per route, typed to what the route returns.
 */

export function getChain(
  at: string,
  width: number,
  minPremium: number,
  hedgeGap: number,
  lots: number,
  expiry?: string,
  requireHedge = false,
  mode: 'premium' | 'safety' = 'premium',
  safetyBar = 0.99,
) {
  const q = new URLSearchParams({
    at,
    width: String(width),
    minPremium: String(minPremium),
    hedgeGap: String(hedgeGap),
    lots: String(lots),
  });
  if (expiry) q.set('expiry', expiry);
  if (requireHedge) q.set('requireHedge', '1');
  if (mode === 'safety') {
    q.set('mode', 'safety');
    q.set('safetyBar', String(safetyBar));
  }
  return json<ChainResponse>(`/api/chain?${q}`);
}

export function getExpiries() {
  return json<{ expiries: ExpiryOption[] }>('/api/expiries');
}

export function getHealth() {
  return json<{ ok: boolean; days: number; now: string }>('/api/health');
}

/** Just the price. Tiny, so it can be polled every second. */
export const getSpot = () => json<{ spot: number; at: number }>('/api/spot');

/**
 * The total-short cap: what is in force, what the margin would allow, and what
 * the desk was asked to hold itself to.
 *
 * `ceiling` is null until the server has seen both a spot and a balance.
 */
export type ShortCap = { inForce: number; ceiling: number | null; chosen: number | null };

/** The long limit, per account: no margin ceiling -- a bought option is paid for in full. */

/**
 * The day's loss budget on one account: whether it stops orders, the amount in force, half the account (what it
 * is until one is chosen), and the amount chosen, if any. All in USD.
 */
export type LossLimit = { on: boolean; inForceUsd: number; defaultUsd: number; chosenUsd: number | null };

/** The desk settings, as the account being shown has them (its own limits). */
export const getSettings = () =>
  json<{ settings: Record<string, string | null>; shortCap: ShortCap; lossLimit?: LossLimit }>(withAccount('/api/settings'));

/**
 * Change the day's loss budget on the account being shown: switch it on or off, or set its amount in USD
 * (`usd: null` goes back to half the account). One thing at a time -- the server keeps each under its own key.
 */
export const setLossLimit = (ask: { on?: boolean; usd?: number | null }) =>
  post<{ ok: true; key: string; value: string; lossLimit: LossLimit }>('/api/settings', {
    ...(ask.on !== undefined
      ? { key: 'daily_loss_limit_on', value: ask.on ? '1' : '0' }
      : { key: 'daily_loss_limit_usd', value: ask.usd == null ? 'default' : String(ask.usd) }),
    ...(accountScope() === null ? {} : { accountId: accountScope() }),
  });

/**
 * Ask the desk to hold itself to a smaller total short.
 *
 * The server decides -- it refuses anything above what the margin covers -- so
 * the answer, not the request, is what the screen shows afterwards.
 */
export const setShortCap = (contracts: number) =>
  post<{ ok: true; key: string; value: string; shortCap: ShortCap }>('/api/settings', {
    key: 'max_short_contracts',
    value: String(contracts),
    ...(accountScope() === null ? {} : { accountId: accountScope() }),
  });

/**
 * BTC bars for the chart under the board.
 *
 * The span is the server's to choose per resolution — a chart meant to put the
 * open-interest walls against recent price does not need a year of 1m bars, and
 * a caller free to ask for one is a caller who can hang the page.
 */
export const getCandles = (tf: '1m' | '5m' | '15m' | '30m' | '1h' | '2h' | '4h' | '1d') =>
  json<CandlesResponse>(`/api/candles?tf=${tf}`);

/** The perpetual: ticker, top of book, and the last hour's flow by aggressor side. */
export type PerpTicker = {
  at: number; mark: number | null; spot: number | null; last: number | null;
  /** Percent per funding period, as Delta publishes it: 0.01 is 0.01%. */
  fundingRate: number | null; oiContracts: number | null; oiUsd: number | null;
  turnoverUsd24h: number | null; volume24h: number | null; change24hPct: number | null;
  high24h: number | null; low24h: number | null;
};
export type BookSnapshot = {
  at: number; bidDepth: number; askDepth: number; imbalance: number | null;
  bestBid: number | null; bestAsk: number | null; spreadUsd: number | null; spreadPct: number | null;
  top5Bid: number; top5Ask: number;
};
export type FlowSummary = {
  windowMin: number; minutesCovered: number;
  buyVolume: number; sellVolume: number; deltaVolume: number; totalVolume: number;
  trades: number; avgTradeSize: number | null; largeBuyVolume: number; largeSellVolume: number; largeTrades: number;
  aggressorBuyPct: number | null;
  cvd: { at: number; cvd: number; delta: number }[];
  source: 'socket' | 'none';
};
export type OiPulse = {
  ceChange1h: number | null; peChange1h: number | null;
  ceAcceleration: number | null; peAcceleration: number | null;
  /** The hour's OI change as a share of the side's OI, and the ATM call's / put's mark against an hour ago, percent. */
  ceOiChange1hPct?: number | null; peOiChange1hPct?: number | null;
  ceAtmMarkChange1hPct?: number | null; peAtmMarkChange1hPct?: number | null;
  at: number | null;
};
/** The options' own tape on one side over the window: who crossed the spread on the calls, and on the puts. */
export type SideFlow = {
  buyVolume: number; sellVolume: number; deltaVolume: number; trades: number;
  aggressorBuyPct: number | null;
  pressure: 'BUY PRESSURE' | 'SELL PRESSURE' | 'BALANCED' | null;
  strikes: { strike: number; buyVolume: number; sellVolume: number }[];
  cvd: { at: number; cvd: number; delta: number }[];
};
export type OptionFlowSummary = {
  expiry: string; windowMin: number; minutesCovered: number;
  ce: SideFlow; pe: SideFlow;
  combined: { buyVolume: number; sellVolume: number; deltaVolume: number; bias: 'CALL BUYING' | 'CALL SELLING' | 'PUT BUYING' | 'PUT SELLING' | 'MIXED' | null };
  source: 'socket' | 'none';
};
/** The perpetual's open interest against about an hour ago, with the price over the same window, and what the pair reads as. */
export type PerpOiChange = {
  oiContracts: number; change: number; changePct: number; priceChangePct: number | null; overMinutes: number;
  read: 'new longs' | 'new shorts' | 'short covering' | 'long unwinding' | 'flat';
};
export type PerpResponse = { at: number; ticker: PerpTicker | null; book: BookSnapshot | null; flow: FlowSummary; oi?: OiPulse | null; optionFlow?: OptionFlowSummary | null; perpOi?: PerpOiChange | null };
export const getPerp = (windowMin = 60, expiry: string | null = null) =>
  json<PerpResponse>(`/api/perp?window=${windowMin}${expiry ? `&expiry=${expiry}` : ''}`);

/** What changed over 1m … 12h for BTC, one strike and its board, from the desk's records. */
export type ChangeRow = {
  minutes: number;
  spotThen: number | null; spotChange: number | null; spotChangePct: number | null;
  markThen: number | null; markChange: number | null; markChangePct: number | null;
  oiThen: number | null; oiChange: number | null;
  ivThen: number | null; ivChangePts: number | null;
  volumeThen: number | null; volumeChange: number | null;
  ceOiChange: number | null; peOiChange: number | null;
  callVolumeChange: number | null; putVolumeChange: number | null;
  pcrThen: number | null; pcrChange: number | null;
  atmIvThen: number | null; atmIvChangePts: number | null;
  /** The strike's odds and distance then, by the option model from that moment's spot, IV and time left. */
  pOtmThen: number | null; pTouchThen: number | null; emDistanceThen: number | null;
  /** The same now, on the row's basis (strike IV where the record had it, ATM IV otherwise). */
  pOtmNow: number | null; pTouchNow: number | null; emDistanceNow: number | null;
  /** True on the row that runs from the strategy's entry moment. */
  sinceEntry?: boolean;
};
/** The same odds and distance now, by the same model. */
export type ModelNow = { pOtm: number | null; pTouch: number | null; emDistance: number | null };
/** How the premium is moving: change over the newest five-minute bucket, and the change of that change. */
export type PremiumMomentum = { velocity: number | null; acceleration: number | null };
export type ChangesResponse = { now: Record<string, number | null>; model: ModelNow; rows: ChangeRow[]; momentum: PremiumMomentum };
export const getChanges = (symbol: string, now: Record<string, number | null | undefined>, entryMs: number | null = null) => {
  const q = new URLSearchParams({ symbol });
  for (const [k, v] of Object.entries(now)) if (v !== null && v !== undefined && Number.isFinite(v)) q.set(k, String(v));
  if (entryMs !== null) q.set('entry', String(entryMs));
  return json<ChangesResponse>(`/api/changes?${q.toString()}`);
};

/** A spread of times in milliseconds: the median, the 95th percentile and the worst; null with nothing measured. */
export type MsSpread = { p50Ms: number | null; p95Ms: number | null; maxMs: number | null };
/**
 * The desk's own gauges for the last five minutes (server: observability/desk-metrics.ts): what it asks of
 * Delta and what that costs of the quota, how long a pass over the open trades takes, how long the signal run
 * holds the thread the SL and TGT watch runs on. Counted since the server started; lost on a restart.
 */
export type DeskMetrics = {
  at: number;
  countingForMs: number;
  delta: {
    windowMs: number; quotaUnits: number; calls: number; units: number; usedPct: number;
    byKind: { kind: string; calls: number; units: number }[];
    response: MsSpread; failed: number; refused: number;
    rateLimited: { inWindow: number; sinceStart: number; lastAt: number | null };
  };
  passes: MsSpread & { count: number; everyMs: number; late: number; tradesNow: number };
  signalRun: { count: number; read: MsSpread; calc: MsSpread; afterClose?: MsSpread; early?: number };
  thread: { p50Ms: number; p99Ms: number; maxMs: number } | null;
};
export const getDeskMetrics = () => json<DeskMetrics>('/api/desk/metrics');

/** BTC now against then: a window back, or the desk's marks (the first entry of the open positions, the contract's day start). */
export type PriceChange = { minutes: number | null; mark: 'entry' | 'dayStart' | null; at: number; then: number | null; pts: number | null; pct: number | null };
export type PriceChangeResponse = { at: number; spot: number | null; rows: PriceChange[] };
export const getPriceChange = (entryMs: number | null = null, expiryTs: number | null = null) => {
  const q = new URLSearchParams();
  if (entryMs !== null) q.set('entry', String(entryMs));
  if (expiryTs !== null) q.set('expiry', String(expiryTs));
  const qs = q.toString();
  return json<PriceChangeResponse>(`/api/price-change${qs ? `?${qs}` : ''}`);
};

/**
 * Distance changes (23 Dec 2026, server market/distance-change.ts): the 0.14-delta strike's distance from BTC on each side,
 * now and at the start of each window back or a desk mark -- per cent and points of that minute's BTC; `expiry` the
 * contract read then (a window before the last 17:30 reads the day before's).
 */
export type DistanceSide = { ce: number | null; pe: number | null; cePts: number | null; pePts: number | null; spot: number | null };
export type DistanceChangeRow = DistanceSide & { minutes: number | null; mark: 'entry' | 'dayStart' | null; asked: number; at: number | null; expiry: string | null };
export type DistanceChangeResponse = { at: number; ref: number; expiry: string | null; now: DistanceSide & { at: number | null }; rows: DistanceChangeRow[] };
export const getDistanceChange = (entryMs: number | null = null, expiryTs: number | null = null, ref: number | null = null) => {
  const q = new URLSearchParams();
  if (ref !== null) q.set('ref', ref.toFixed(2));
  if (entryMs !== null) q.set('entry', String(entryMs));
  if (expiryTs !== null) q.set('expiry', String(expiryTs));
  const qs = q.toString();
  return json<DistanceChangeResponse>(`/api/distance-change${qs ? `?${qs}` : ''}`);
};

/**
 * The session loss limit of the account shown (4 Nov 2026, server trading/session-loss.ts): sessions of the IST day,
 * each with a limit in rupees or a per cent of the account; at it the account is squared off and stopped for the day.
 * Off with no sessions until set.
 */
export type SessionRule = { from: string; to: string; limit: number; unit: 'inr' | 'pct' };
/** `pauseAt`: new entries held once the session's loss reaches this % of its limit; absent or null: off (22 Nov 2026). */
/** `soft`: once a session at `at`% of its limit, the worst `share`% of the positions bought back; absent or null: off. */
export type SessionLossSetting = { on: boolean; sessions: SessionRule[]; pauseAt?: number | null; soft?: { at: number; share: number } | null };
export type SessionHit = { day: string; from: string; to: string; limitInr: number; lossInr: number; at: number; closed: number; cancelled: number; failed: number; detail: string };
export type SessionLossView = {
  setting: SessionLossSetting;
  /** The session now: lost since it began against its limit in rupees; null outside every session or while off. */
  now: { from: string; to: string; limit: number; unit: 'inr' | 'pct'; limitInr: number | null; lossInr: number | null; hit: boolean; breachSince: number | null; entriesPaused?: boolean } | null;
  /** Why new entries are stopped today, or null. */
  blocked: string | null;
  hits: SessionHit[];
  /** What a limit in % is of: max open × the margin one position takes (Delta's own when measured, else the desk's model). */
  pctBase: { maxOpen: number; perPositionUsd: number | null; source: 'delta' | 'model' | null; totalUsd: number | null };
  /**
   * Today's buys (the burst buys) apart: how many, and their net in rupees (booked, open as if sold now, less charges);
   * null with none today. The limit counts the sales only -- not these, nor does it close or stop them (16 Dec 2026).
   */
  buys?: { n: number; netInr: number } | null;
};
export const getSessionLoss = () => json<SessionLossView>(withAccount('/api/desk/session-loss'));
/** One account's, by its id: the phone's Positions shows each account's on "All accounts" (6 Nov 2026). */
export const getSessionLossOf = (account: number) => json<SessionLossView>(`/api/desk/session-loss?account=${account}`);
export const saveSessionLoss = (setting: SessionLossSetting) => post<SessionLossView & { ok: true }>(withAccount('/api/desk/session-loss'), setting);

/** The BTC-move exit (22 Nov 2026, server trading/move-exit.ts): a sale near the market bought back when BTC runs against it. */
/** `from` / `to`: the hours watched, "HH:MM" IST in the desk's 17:30-17:30 day; null: all day / to the expiry. */
export type MoveExitSetting = {
  on: boolean; pct: number; minutes: number; nearPct: number; from?: string | null; to?: string | null;
  /**
   * Its numbers by time (30 Nov 2026): each row from `from` to `to` (null: the 17:30 expiry), its own move, window and
   * nearness; with rows they decide and a moment no row covers is not watched. Absent: the numbers above, as before.
   */
  sessions?: MoveSession[];
  /**
   * The OI check (14 Dec 2026): the fast exit's hits let go while the perp's open interest has risen more than `pct`% over
   * the last `minutes` (new positions piling into the move). Absent: not read.
   */
  oiSkip?: MoveOiSkip | null;
  /** The slow exit (14 Dec 2026): a second test beside the fast one, `pct`% in `minutes`, strikes within `nearPct`%, its own hours. */
  slow?: MoveSlow | null;
};
export type MoveSession = { from: string; to: string | null; pct: number; minutes: number; nearPct: number };
export type MoveOiSkip = { on: boolean; pct: number; minutes: number };
/** `minute` (14 Dec 2026): judged on finished minutes' average prices, not the last print. */
export type MoveSlow = { on: boolean; pct: number; minutes: number; nearPct: number; from?: string | null; to?: string | null; minute?: boolean };
export const getMoveExit = () => json<{ setting: MoveExitSetting }>(withAccount('/api/desk/move-exit'));
export const saveMoveExit = (setting: MoveExitSetting) => post<{ ok: true; setting: MoveExitSetting }>(withAccount('/api/desk/move-exit'), setting);
/** The distance rule (30 Nov 2026, server strategy/distance-delta.ts): a smaller delta while the reference strike is near BTC or closing in. */
export type DistanceDeltaSetting = { on: boolean; ref: number; zoneLo: number; zoneHi: number; near: number; fall: number; zoneDelta: number; fallDelta: number };
/** The reference strike's distance now (per cent), an hour before, in points of BTC, and which of the rule's two holds (null: neither). */
/**
 * `ce` / `pe`: the call's and the put's own distance (per cent) and `cePts` / `pePts` in points (7 Dec 2026, for the screens;
 * the rule reads `now`, the two averaged). Missing from a server older than that.
 */
export type DistanceReading = {
  /** The delta read (24 Dec 2026 on): the rule's own, or the one the phone's card asked for to look at. */
  ref?: number;
  at: number; now: number | null; hourAgo: number | null; pts: number | null; by: 'zone' | 'fall' | null; delta: number | null;
  ce?: number | null; pe?: number | null; cePts?: number | null; pePts?: number | null;
};
export const getDistanceDelta = (ref?: number) =>
  json<{ setting: DistanceDeltaSetting; reading?: DistanceReading }>(withAccount(`/api/desk/distance-delta${ref !== undefined ? `?ref=${ref.toFixed(2)}` : ''}`));
export const saveDistanceDelta = (setting: DistanceDeltaSetting) => post<{ ok: true; setting: DistanceDeltaSetting }>(withAccount('/api/desk/distance-delta'), setting);
/** The distance skip (7 Dec 2026, server strategy/distance-skip.ts): no new sale while its own side sits at or over the session's line from BTC. */
/** `under` (13 Dec 2026): the too-close line, null for none -- no sale while the side is nearer BTC than it. */
export type DistanceSkipRow = { from: string; to: string | null; atLeast: number; under: number | null };
export type DistanceSkipSetting = { on: boolean; ref: number; rows: DistanceSkipRow[] };
/** Each side's distance now (per cent), the session in force (null: none), and whether a sale on each side would be skipped now. */
export type DistanceSkipReading = { at: number; ce: number | null; pe: number | null; row: DistanceSkipRow | null; skipCe: boolean; skipPe: boolean };
export const getDistanceSkip = () => json<{ setting: DistanceSkipSetting; reading?: DistanceSkipReading }>(withAccount('/api/desk/distance-skip'));
export const saveDistanceSkip = (setting: DistanceSkipSetting) => post<{ ok: true; setting: DistanceSkipSetting }>(withAccount('/api/desk/distance-skip'), setting);
/**
 * The weekend delta (14 Dec 2026, server strategy/weekend-delta.ts): on Saturday and Sunday (IST) a new sale takes `am`, and
 * `pm` from 13:00, in place of the strategy's own delta. Off until set.
 */
export type WeekendDeltaSetting = { on: boolean; am: number; pm: number };
/** Whether it is a weekend now, and the delta the rule gives this minute (null: the strategy's own). */
export type WeekendDeltaReading = { at: number; weekend: boolean; delta: number | null; part: 'am' | 'pm' | null };
export const getWeekendDelta = () => json<{ setting: WeekendDeltaSetting; reading?: WeekendDeltaReading }>(withAccount('/api/desk/weekend-delta'));
export const saveWeekendDelta = (setting: WeekendDeltaSetting) => post<{ ok: true; setting: WeekendDeltaSetting }>(withAccount('/api/desk/weekend-delta'), setting);
/**
 * The weekday lots (21 Dec 2026, server strategy/weekday-lots.ts): the lots of a new signal sale by the day of the week (IST),
 * null for the strategy's own. Off until set.
 */
export type LotDay = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
export type WeekdayLotsSetting = { on: boolean } & Record<LotDay, number | null>;
/** The day now, the lots the rule gives it (null: the strategy's own), and the strategies' own (their average; null with none). */
export type WeekdayLotsReading = { at: number; day: LotDay; lots: number | null; own: number | null };
export const getWeekdayLots = () => json<{ setting: WeekdayLotsSetting; reading?: WeekdayLotsReading }>(withAccount('/api/desk/weekday-lots'));
export const saveWeekdayLots = (setting: WeekdayLotsSetting) => post<{ ok: true; setting: WeekdayLotsSetting }>(withAccount('/api/desk/weekday-lots'), setting);
/**
 * The sell burst lots (21 Dec 2026, server strategy/cluster-lots.ts): a sale with `count` or more of the account's same-side
 * sales in the last `minutes` (this one included), before `until` (IST), at `lots` lots where the free margin holds them.
 */
/** `days`: the weekdays (IST) the rule works on, in week order (sun first); all seven by default. */
/** `pm` (22 Dec 2026): a second window later in the day, `from` to before `until` (IST), with its own count, minutes and lots. */
export type ClusterPmSetting = { from: string; until: string; count: number; minutes: number; lots: number };
export type ClusterLotsSetting = { on: boolean; count: number; minutes: number; lots: number; until: string; days: LotDay[]; pm?: ClusterPmSetting | null };
export type ClusterLotsReading = { at: number; inHours: boolean; day: LotDay; dayOn: boolean };
export const getClusterLots = () => json<{ setting: ClusterLotsSetting; reading?: ClusterLotsReading }>(withAccount('/api/desk/cluster-lots'));
export const saveClusterLots = (setting: ClusterLotsSetting) => post<{ ok: true; setting: ClusterLotsSetting }>(withAccount('/api/desk/cluster-lots'), setting);
/**
 * The BTC-level delta (11 Dec 2026, server strategy/btc-level-delta.ts): the delta of a new sale read from the account's table
 * of rows (`from`: % below the high at or over, until the next) by time sessions (a session ending at or before its start runs over
 * midnight); a blank (null) cell keeps the strategy's own. `lowerOnly`: a cell above the strategy's own is not taken.
 */
export type BtcLevelSession = { from: string; to: string };
export type BtcLevelRow = { from: number; deltas: (number | null)[] };
/** Rows are "% below BTC's high of the last `windowDays`" (13 Dec 2026), not BTC prices. */
export type BtcLevelDeltaSetting = { on: boolean; lowerOnly: boolean; windowDays: number; sessions: BtcLevelSession[]; levels: BtcLevelRow[] };
/** BTC now, the session and level it is in (indexes; null: none), and the delta the table gives (null: the strategy's own). */
export type BtcLevelReading = {
  at: number; btc: number | null; high: number | null; days: number; below: number | null;
  session: number | null; level: number | null; row: (number | null)[] | null; delta: number | null; why: string;
};
export const getBtcLevelDelta = (account?: number | null) => json<{ setting: BtcLevelDeltaSetting; reading?: BtcLevelReading }>(
  account == null ? withAccount('/api/desk/btc-level-delta') : `/api/desk/btc-level-delta?account=${account}`);
export const saveBtcLevelDelta = (setting: BtcLevelDeltaSetting) => post<{ ok: true; setting: BtcLevelDeltaSetting }>(withAccount('/api/desk/btc-level-delta'), setting);
/**
 * The afternoon flow skip (11 Dec 2026, server strategy/flow-skip.ts; on by default): within the hours, no call while funding
 * (× 100) is at or over the line, no put while at or under minus it, nothing while the last 15 minutes' volume is the ratio
 * or more of the last 2 hours'.
 */
export type FlowSkipSetting = { on: boolean; from: string; to: string; funding: { on: boolean; line: number }; volume: { on: boolean; ratio: number } };
/** Funding (× 100) and the volume ratio now (null: no reading), whether the hours hold now, and what each side would do. */
export type FlowSkipReading = { at: number; funding: number | null; volRatio: number | null; inHours: boolean; skipCe: boolean; skipPe: boolean };
export const getFlowSkip = () => json<{ setting: FlowSkipSetting; reading?: FlowSkipReading }>(withAccount('/api/desk/flow-skip'));
export const saveFlowSkip = (setting: FlowSkipSetting) => post<{ ok: true; setting: FlowSkipSetting }>(withAccount('/api/desk/flow-skip'), setting);
/** The 4-hour trend guard (12 Dec 2026, server strategy/trend-guard.ts; off by default): no call after the perp rose `pct`% over `minutes`, no put after it fell as much. */
/** `from` (23 Dec 2026): the guard holds back sales only from this IST time on; absent, all day. */
export type TrendGuardSetting = { on: boolean; pct: number; minutes: number; from?: string };
export type TrendGuardReading = { at: number; perp: number | null; before: number | null; movePct: number | null; skipCe: boolean; skipPe: boolean; inHours?: boolean };
export const getTrendGuard = () => json<{ setting: TrendGuardSetting; reading?: TrendGuardReading }>(withAccount('/api/desk/trend-guard'));
export const saveTrendGuard = (setting: TrendGuardSetting) => post<{ ok: true; setting: TrendGuardSetting }>(withAccount('/api/desk/trend-guard'), setting);
/** The leverage by option price (17 Dec 2026, server strategy/leverage-price.ts; off by default): a price at or over a row's `from` sells at its leverage; cheaper, at `below`. */
export type LeveragePriceSetting = { on: boolean; rows: { from: number; leverage: number }[]; below: number };
export type LeveragePriceView = {
  setting: LeveragePriceSetting; usdInr: number;
  reading: { at: number; spot: number | null; freeUsd: number | null; held: { leverage: number; trades: number }[] };
  accounts: { id: number; on: boolean }[];
};
export const getLeveragePrice = () => json<LeveragePriceView>(withAccount('/api/desk/leverage-by-price'));
export const saveLeveragePrice = (setting: LeveragePriceSetting) => post<{ ok: true; setting: LeveragePriceSetting }>(withAccount('/api/desk/leverage-by-price'), setting);
/** The wipe-out re-entry skip (12 Dec 2026, server strategy/wipe-skip.ts; off by default): side nearly empty AND quiet volume or IV still jumping → no sale. */
export type WipeSkipSetting = { on: boolean; maxOpen: number; volRatio: number; ivPts: number; ivMinutes: number; from: string; to: string };
export type WipeSkipReading = { at: number; ce: number; pe: number; volRatio: number | null; ivUp: number | null; inHours: boolean; skipCe: boolean; skipPe: boolean };
export const getWipeSkip = () => json<{ setting: WipeSkipSetting; reading?: WipeSkipReading }>(withAccount('/api/desk/wipe-skip'));
/** The desk's own stop closes of one contract as one order (18 Dec 2026, server trading/close-together.ts; off by default). */
export type CloseTogetherSetting = { on: boolean; min: number };
export const getCloseTogether = () => json<{ setting: CloseTogetherSetting }>(withAccount('/api/desk/close-together'));
export const saveCloseTogether = (setting: CloseTogetherSetting) => post<{ ok: true; setting: CloseTogetherSetting }>(withAccount('/api/desk/close-together'), setting);
export const saveWipeSkip = (setting: WipeSkipSetting) => post<{ ok: true; setting: WipeSkipSetting }>(withAccount('/api/desk/wipe-skip'), setting);
/**
 * The session's limit worked out again, by hand (20 Nov 2026): with lots changed after the session began, the limit is
 * still the one worked out at its start. `GET` what it would become -- or why it will not -- for the confirm box; `POST`
 * makes it so. `account`: one account's (the strategy screen's offer after a lot change), else the account shown.
 */
export type SessionRecompute =
  | { ok: true; from: string; to: string; limit: number; beforeInr: number | null; afterInr: number; lossInr: number; lowers?: boolean }
  | { ok: false; reason: string };
const recomputeUrl = (account?: number | null) => (account == null ? withAccount('/api/desk/session-loss/recompute') : `/api/desk/session-loss/recompute?account=${account}`);
export const previewSessionRecompute = (account?: number | null) => json<SessionRecompute>(recomputeUrl(account));
/** Never lower in a session (21 Nov 2026): one that would is refused by the server, in words. */
export const recomputeSessionLimit = (account?: number | null) =>
  post<Extract<SessionRecompute, { ok: true }> & SessionLossView>(recomputeUrl(account), {});

/**
 * The burst buy (15 Dec 2026, server strategy/burst-buy.ts and trading/burst-buy.ts): when `hits` of the desk's sales on one
 * side are stopped out (or BTC-move exited) within `windowMin` minutes, that side is bought at the strike nearest `delta`,
 * split into exit rows -- each its own lots, target, stop (with a trail) and time held; a blank one is none. Paper: priced
 * and written down; live: each row its own order on Delta. Off until switched on; one setting for the whole desk, every
 * account following it (its own menu since 15 Dec), and every account's buys listed.
 */
/** `peak` (% from peak, 16 Dec 2026): from `move`% over the price bought, the stop `by`% under the best bid. */
/** `more` (24 Dec 2026): stop to entry's further steps, each `move`% over the price bought -> the stop to that price + `by`%; the highest reached holds. */
export type BurstTrail = { move: number; by: number; unit: 'pt' | 'pct' | 'peak' | 'entry'; more?: { move: number; by: number }[] };
/** `accounts`: the accounts the row buys on (15 Dec 2026, "row la account choose"); missing or null: every account. */
export type BurstLeg = { lots: number; targetPct: number | null; stopPct: number | null; holdMin: number | null; trail: BurstTrail | null; accounts?: number[] | null };
export type BurstBuySetting = {
  on: boolean; mode: 'paper' | 'live'; hits: number; windowMin: number; rearmMin: number; flowMax: number | null;
  /** The blown-up line, % (no buy when the side's 07:00 delta-0.14 strike is up more); null or missing: off. */
  blowMax?: number | null;
  /** The "not late" line, % (no buy when BTC has already moved more than this toward the side over the last 4 hours); null or missing: off. */
  moveMax?: number | null;
  /** The volume line, × (no buy when the last 15 minutes' volume per minute is over this many times the 4 hours before); null or missing: off. */
  volMax?: number | null;
  /** The 15-minute move line, % (17 Dec 2026: no buy when BTC has already moved more than this toward the side over the last 15 minutes); null or missing: off. */
  move15Max?: number | null;
  /** The IV line, % (17 Dec 2026: no buy when the at-the-money IV is over this); null or missing: off. */
  ivMax?: number | null;
  /**
   * The late trail (16 Dec 2026): from `at` (IST), every row still held is sold once its bid falls `pct`% under its best
   * bid since then -- a winner held into expiry is not given back on a late turn. Missing or null: off.
   */
  lateTrail?: { at: string; pct: number } | null;
  /** The first burst a side only (16 Dec 2026): a side's second trigger of this rule in a session is not bought. Missing or false: off. */
  firstOnly?: boolean;
  /**
   * Buy at once (22 Dec 2026): sent the moment the burst is counted, at the offer + 5%, chased to the first offer + 15%.
   * Missing or false: off (the next minute, + 2%, chased to + 10%).
   */
  fast?: boolean;
  /**
   * Lots by time of day (16 Dec 2026): the rows' lots at the band's % for a buy before its `until` (IST); the last band
   * (`until` null) to the session's end. Missing or null: the rows' lots always.
   */
  sizeByTime?: { until: string | null; pct: number }[] | null;
  delta: number; legs: BurstLeg[]; lastEntry: string;
  /** No buy before this time (IST, HH:MM; 16 Dec 2026); missing or null: from the session's start. */
  firstEntry?: string | null;
};
export type BurstBuyRow = {
  id: number; account: number; mode: string; side: 'CE' | 'PE'; triggerAt: number; hits: number; flow: number | null;
  /** How far the side's 07:00 delta-0.14 strike was up at the buy, %; null: not measured. */
  blow?: number | null;
  /** BTC's move toward the side over the 4 hours before the buy, %; null: not measured. */
  move4h?: number | null;
  /** Which rule bought (1; 2 on a record of the second rule, 15–17 Dec 2026; missing: 1), and the volume figure (× the 4-hour normal); null: not measured. */
  ruleNo?: 1 | 2; vol?: number | null;
  /** BTC's move toward the side over the 15 minutes before the buy, %, and the at-the-money IV then, %; null or missing: not measured. */
  move15?: number | null; iv?: number | null;
  leg: number | null; legs: number | null; rule: BurstLeg | null;
  status: 'open' | 'closing' | 'closed' | 'skipped'; skipWhy: string | null; symbol: string | null; strike: number | null; delta: number | null; lots: number | null;
  entryAt: number | null; entry: number | null; exitAt: number | null; exit: number | null; exitWhy: string | null;
  grossInr: number | null; chargesInr: number | null; netInr: number | null;
  tradeId: string | null; peak: number | null; stopNow: number | null; bidNow?: number | null; openNetInr?: number | null;
  /** An open row's money if sold at its stop now, ₹ after charges (24 Dec 2026); missing from an older server. */
  stopNetInr?: number | null;
  /** An open row's late trail: when it starts, its %, the best bid since then and the stop it makes (null: not started). */
  late?: { from: number; pct: number; peak: number | null; stop: number | null } | null;
  /** When it is sold at the latest (the session's end). */
  endAt?: number | null;
};
export type BurstBuyView = {
  setting: BurstBuySetting;
  reading: { at: number; watching: boolean; hits: { CE: number; PE: number }; lastTrigger: { CE: number | null; PE: number | null } };
  days: number; buys: BurstBuyRow[];
  totals: { bought: number; rows: number; open: number; skipped: number; closed: number; wins: number; net: number; openNet: number };
};
export const getBurstBuy = (days = 1) => json<BurstBuyView>(`/api/desk/burst-buy?days=${days}`);
/** `applied`: the open buys that took the new exits (24 Dec 2026); missing from an older server. */
export const saveBurstBuy = (setting: BurstBuySetting) => post<{ ok: true; setting: BurstBuySetting; applied?: number }>('/api/desk/burst-buy', setting);

/**
 * The burst sell (17 Dec 2026, server strategy/burst-sell.ts and trading/burst-sell.ts): at a burst of its own trigger
 * (`hits` on one side within `windowMin` minutes) and checks, the OTHER side's deep option is sold, on every account, at
 * the leverage given -- paper or live. `accounts` in the answer: each running account's free balance as its desk last read it.
 */
export type BurstSellSetting = {
  on: boolean; mode: 'paper' | 'live'; hits: number; windowMin: number; rearmMin: number;
  /** Its own checks, as the burst buy's; each null: off. */
  flowMax: number | null; blowMax: number | null; volMax: number | null; moveMax: number | null; move15Max: number | null; ivMax: number | null; delta: number; deltaElse?: number | null; deltaElse2?: number | null; leverage: number; lots: number; accounts?: number[] | null;
  /** The most sales an account holds at once, and makes a day; missing or null: no limit. */
  maxOpen?: number | null; maxPerDay?: number | null;
  stopPct: number; costAfterPct: number | null; trail: { afterPct: number; overLowPct: number } | null; targetPct: number | null;
  sizeByTime?: { until: string | null; pct: number }[] | null; firstEntry?: string | null; lastEntry: string;
};
export type BurstSellRow = {
  /** 0: its own trigger (17 Dec 2026 on); 1 or 2: the burst buy's rule it followed before. */
  id: number; mode: 'paper' | 'live'; tradeId: string | null; account: number | null; ruleNo: number; burst: 'CE' | 'PE'; side: 'CE' | 'PE'; triggerAt: number; hits: number;
  flow: number | null; blow: number | null; move4h: number | null; vol: number | null; move15?: number | null; iv?: number | null;
  status: 'open' | 'closing' | 'closed' | 'skipped'; skipWhy: string | null; symbol: string | null; strike: number | null; delta: number | null; lots: number | null;
  leverage: number | null; marginInr: number | null; entryAt: number | null; entry: number | null; liq: number | null; low: number | null; stopNow: number | null;
  exitAt: number | null; exit: number | null; exitWhy: string | null; grossInr: number | null; chargesInr: number | null; netInr: number | null;
  askNow: number | null; openNetInr: number | null;
};
export type BurstSellView = {
  setting: BurstSellSetting;
  /** `trigger`: the hits now on its own trigger; null when not watching. */
  reading: { at: number; spot: number | null; watching: boolean; trigger: { need: number; windowMin: number; hits: { CE: number; PE: number }; lastTrigger: { CE: number | null; PE: number | null } } | null };
  accounts: { id: number; freeUsd: number | null }[]; usdInr: number;
  days: number; sales: BurstSellRow[];
  totals: { bursts: number; sales: number; open: number; skipped: number; closed: number; wins: number; net: number; openNet: number; marginInr: number };
};
export const getBurstSell = (days = 1) => json<BurstSellView>(`/api/desk/burst-sell?days=${days}`);
export const saveBurstSell = (setting: BurstSellSetting) => post<{ ok: true; setting: BurstSellSetting }>('/api/desk/burst-sell', setting);
