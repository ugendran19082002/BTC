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
export type CompareDay = {
  day: string; real: DaySummary; replay: DaySummary | null;
  replayed: { account: number; book: '10s' | '1m'; replayedAt: number; settingsAt: number; note: string }[];
  missing: number[]; changes: number;
};
export type Compare = {
  from: string; to: string; account: number | null; accounts: number[]; days: CompareDay[];
  totals: { real: DaySummary; replay: DaySummary; realOnReplayed: DaySummary; replayedDays: number };
};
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
  id: number; kind: 'nightly' | 'button' | 'backfill'; from: string; to: string; accounts: number[]; status: RunStatus;
  doneDays: number; totalDays: number; currentDay: string | null; error: string | null;
  requestedAt: number; startedAt: number | null; finishedAt: number | null;
};

export type Range = { from: string; to: string };
const q = (r: Range, account: number | null, extra: Record<string, string> = {}) => {
  const p = new URLSearchParams({ from: r.from, to: r.to, ...extra });
  if (account !== null) p.set('account', String(account));
  return p.toString();
};

export const getCompare = (r: Range, account: number | null) => json<Compare>(`/api/replay/compare?${q(r, account)}`);
export const getTrades = (r: Range, account: number | null, side: Side, by: ExitKind | null) =>
  json<TradeList>(`/api/replay/trades?${q(r, account, by ? { side, by } : { side })}`);
export const getTimeline = (r: Range, account: number | null) => json<{ from: string; to: string; changes: SettingChange[] }>(`/api/replay/timeline?${q(r, account)}`);
export const getRuns = () => json<{ runs: ReplayRun[] }>('/api/replay/runs');
export const askRun = (r: Range, account: number | null) => post<{ run: ReplayRun; created: boolean }>('/api/replay/runs', { ...r, account });
export const cancelRun = (id: number) => post<{ ok: true }>(`/api/replay/runs/${id}/cancel`, {});
