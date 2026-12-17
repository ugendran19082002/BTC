import { json, post } from '@/api/client';

/**
 * The Replay screen (server: replay/*.ts, http/routes/replay.routes.ts; owner, 15 Dec 2026): each session day's real
 * trades beside the same day replayed with the settings live that day -- every kind of exit counted and in rupees on
 * both sides, the trades behind each count, the settings timeline, and the replay runs (nightly, by button, backfill).
 * Rupees after charges, one lot.
 */

export const EXIT_KINDS = ['tgt', 'sl', 'btc-move', 'slow-move', 'swap-every', 'swap-cap', 'square-off', 'other'] as const;
export type ExitKind = (typeof EXIT_KINDS)[number];
export const EXIT_LABEL: Record<ExitKind, string> = {
  tgt: 'TGT hits', sl: 'SL hits', 'btc-move': 'BTC move exits', 'slow-move': 'Slow move exits',
  'swap-every': 'Swaps (new signal)', 'swap-cap': 'Swaps (cap)', 'square-off': 'Square-offs', other: 'Other',
};

export type DaySummary = {
  net: number; profit: number; loss: number; charges: number; trades: number; wins: number; winPct: number;
  byExit: Record<ExitKind, { n: number; inr: number }>;
};
/** Against the settings as they are now: saved with them, saved before the day ended (part of it), saved only with older ones, by an older engine, or never. */
export type DayState = 'fresh' | 'partial' | 'old-settings' | 'old-engine' | 'missing';
export type CompareDay = {
  day: string; real: DaySummary; replay: DaySummary | null;
  replayed: { account: number; book: '10s' | '1m'; replayedAt: number; settingsAt: number; settingsHash: string; own: boolean; note: string }[];
  missing: number[]; states: { account: number; state: DayState }[]; changes: number;
  /** The day's signals: taken and not taken by reason, real beside replay. */
  signals?: SignalCompare;
  /** The real side over the accounts this day is replayed for only (null: not replayed). */
  realOnReplayed: DaySummary | null;
};
/** What a run of the range would do: account-days reused, to run again (old settings), new; and how long. */
export type Plan = { fresh: number; old: number; missing: number; partial?: number; toRun: number; secondsPerDay: number; measured: boolean; estimateSeconds: number };
/** Which saved replay the replay side shows: the settings now, each day's own, or one saved set (its fingerprint). */
export type With = 'now' | 'own' | string;
/** One side's signals: all, taken (and how each entered), not taken by reason (the Strategies screen's keys). */
export type SignalSide = {
  all: number; taken: number; takenBy: { signal: number; swap: number; sl: number; tgt: number }; notTaken: number; byReason: Partial<Record<string, number>>;
};
/**
 * Both sides over the same account-days (`accountDays`: those whose replay counted its signals; `uncounted`: replayed
 * before the count was kept). `replay` null: none counted, the real side alone. `outside`: the replay's signals outside
 * the strategies' hours, which the desk never writes down.
 */
export type SignalCompare = { accountDays: number; uncounted: number; real: SignalSide; replay: SignalSide | null; outside: number };
export type Compare = {
  from: string; to: string; account: number | null; accounts: number[]; with: With; days: CompareDay[];
  settingsNow: Record<string, string>; plan: Plan;
  totals: { real: DaySummary; replay: DaySummary; realOnReplayed: DaySummary; replayedDays: number; replayedAccountDays: number; accountDays: number };
  signals?: SignalCompare;
};
/** One field that differs between a saved replay's settings and now's. */
export type SettingDiff = { field: string; before: unknown; after: unknown };
/** One set of settings replays were saved under: the replay log. */
export type SavedReplay = {
  hash: string; account: number; firstSeen: number; label: string; days: number; ownDays: number; from: string | null; to: string | null;
  lastReplayedAt: number | null; net: number; trades: number; current: boolean; changesToNow: SettingDiff[]; changesToNowCount: number;
};
export type WorkerState = { alive: boolean; seenAt: number | null; engine: string | null; note: string };
export type Side = 'real' | 'replay';
export type ReplayTrade = {
  id: string; account: number; day: string; side: 'CE' | 'PE'; strike: number; lots: number;
  entryAt: number; entry: number; exitAt: number; exit: number | null;
  netInr: number; chargesInr: number; by: ExitKind; reason: string; method: string | null; tf: string | null;
};
export type TradeList = { side: Side; by: ExitKind | null; from: string; to: string; total: number; trades: ReplayTrade[] };
export type SettingChange = {
  id: number; at: number; kind: 'setting' | 'strategy'; key: string; accountId: number | null; field: string;
  before: unknown; after: unknown; source: 'watch' | 'backfill'; note: string;
  /** A strategy's name now ("3m time"). */
  name?: string | null;
};
export type RunStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
export type ReplayRun = {
  id: number; kind: 'nightly' | 'button' | 'backfill'; mode: 'now' | 'then'; from: string; to: string; accounts: number[]; status: RunStatus;
  /** Account-days done of `totalDays` (each account's day is one). */
  doneDays: number; totalDays: number; currentDay: string | null; error: string | null;
  requestedAt: number; startedAt: number | null; finishedAt: number | null;
  /** Account-days of the range already saved with these settings, reused. */
  reused: number;
  /** Replayed again from the start: the saved account-days too. */
  fresh?: boolean;
};
export type Runs = { runs: ReplayRun[]; worker: WorkerState; secondsPerDay: number; measured: boolean };
export type Asked = { upToDate: boolean; reused: number; created: boolean; run: ReplayRun | null; estimateSeconds: number };

export type Range = { from: string; to: string };
const q = (r: Range, account: number | null, extra: Record<string, string> = {}) => {
  const p = new URLSearchParams({ from: r.from, to: r.to, ...extra });
  if (account !== null) p.set('account', String(account));
  return p.toString();
};

export const getCompare = (r: Range, account: number | null, w: With = 'now') => json<Compare>(`/api/replay/compare?${q(r, account, { with: w })}`);
export const getTrades = (r: Range, account: number | null, side: Side, by: ExitKind | null, w: With = 'now') =>
  json<TradeList>(`/api/replay/trades?${q(r, account, { side, with: w, ...(by ? { by } : {}) })}`);
export const getSaved = (r: Range, account: number | null) => json<{ saved: SavedReplay[]; settingsNow: Record<string, string> }>(`/api/replay/saved?${q(r, account)}`);
export const labelSaved = (hash: string, label: string) => post<{ ok: true }>(`/api/replay/saved/${hash}/label`, { label });
export const getTimeline = (r: Range, account: number | null) => json<{ from: string; to: string; changes: SettingChange[] }>(`/api/replay/timeline?${q(r, account)}`);
/** Which of the last 120 days have a replay with the settings picked: `full` every account, `part` some or older ones only. */
export type CalendarMarks = Record<string, 'full' | 'part'>;
export const getCalendar = (account: number | null, w: With = 'now') => {
  const p = new URLSearchParams({ with: w });
  if (account !== null) p.set('account', String(account));
  return json<{ from: string; to: string; marks: CalendarMarks }>(`/api/replay/calendar?${p}`);
};
export const getRuns = () => json<Runs>('/api/replay/runs');
/** `fresh`: every account-day of the range replayed again from the start, the saved ones too (default: only what is missing or old). */
export const askRun = (r: Range, account: number | null, mode: 'now' | 'then' = 'now', fresh = false) =>
  post<Asked>('/api/replay/runs', { ...r, account, mode, ...(fresh ? { fresh: true } : {}) });
export const cancelRun = (id: number) => post<{ ok: true }>(`/api/replay/runs/${id}/cancel`, {});

/**
 * Burst buys in the replay (15 Dec 2026): worked out from every account's replayed stops, with today's burst-buy
 * settings. One record per account and exit row, bought (`open`: not out yet) or skipped with why.
 */
export type BurstReplayRow = {
  account: number; ruleNo: 1 | 2; side: 'CE' | 'PE'; triggerAt: number; buyAt: number; hits: number;
  flow: number; blow: number | null; move4h: number | null; vol: number | null;
  status: 'bought' | 'open' | 'skipped'; skipWhy: string | null;
  symbol: string | null; strike: number | null; delta: number | null; leg: number | null; legs: number; lots: number;
  entry: number | null; exitAt: number | null; exit: number | null; exitWhy: string | null; netInr: number; chargesInr: number;
};
export type BurstSum = { net: number; loss: number; buys: number; legRows: number; wins: number; open: number; skipped: number };
export type BurstDay = BurstSum & { day: string; counted: number[]; book: '10s' | '1m' | null; rows: BurstReplayRow[]; byRule: { 1: BurstSum; 2: BurstSum } };
export type BurstReplay = {
  from: string; to: string; account: number | null; with: With; accounts: number[];
  rules: { 1: { on: boolean } | null; 2: { on: boolean } | null };
  days: BurstDay[]; totals: BurstSum & { byRule: { 1: BurstSum; 2: BurstSum } };
};
export const getReplayBurst = (r: Range, account: number | null, w: With = 'now') => json<BurstReplay>(`/api/replay/burst?${q(r, account, { with: w })}`);

/**
 * Burst sells in the replay (17 Dec 2026): from the same replayed stops, with today's burst-sell setting (switched on for
 * the desk or not). One record per account sold (`open`: not bought back yet), or one with no account for a burst not sold.
 */
export type BurstSellReplayRow = {
  account: number | null; ruleNo: 1 | 2; burst: 'CE' | 'PE'; side: 'CE' | 'PE'; triggerAt: number; sellAt: number; hits: number;
  flow: number; blow: number | null; move4h: number | null; vol: number | null;
  status: 'sold' | 'open' | 'skipped'; skipWhy: string | null;
  strike: number | null; delta: number | null; lots: number; leverage: number; marginInr: number;
  entry: number | null; exitAt: number | null; exit: number | null; exitWhy: string | null; netInr: number; chargesInr: number;
};
export type BurstSellSum = { net: number; loss: number; bursts: number; sales: number; wins: number; open: number; skipped: number };
export type BurstSellReplay = {
  from: string; to: string; account: number | null; with: With; accounts: number[]; setting: { on: boolean; delta: number; leverage: number; lots: number };
  days: (BurstSellSum & { day: string; counted: number[]; book: '10s' | '1m' | null; rows: BurstSellReplayRow[] })[]; totals: BurstSellSum;
};
export const getReplayBurstSell = (r: Range, account: number | null, w: With = 'now') => json<BurstSellReplay>(`/api/replay/burst-sell?${q(r, account, { with: w })}`);
