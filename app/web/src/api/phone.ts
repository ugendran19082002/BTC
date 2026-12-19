/**
 * The phone's reads beyond the glance (Level 2, 6 Oct 2026): one trade's journal, the strategies' activity, and
 * the closed trades' statistics. Every one a GET -- the phone's session can send nothing else -- and each asks for
 * one broker account by `account`, or every account with none.
 */
import { json } from '@/api/client';
import type { OrderHistory, OrderRecord, OrderStatus, Trade, TradeOrigin } from '@/types/trade';
import type { SignalCounts, SignalTrade, StrategyStatus } from '@/types/strategy';
import type { DaysReport } from '@/types/report';
import type { EntryMethodInfo } from '@/api/entry';

const withAcct = (url: string, account: number | null) =>
  account === null ? url : `${url}${url.includes('?') ? '&' : '?'}account=${account}`;

/**
 * What the phone's filters keep: strategies by id (`manual` for trades by hand), entry methods by id, and the
 * timeframes a signal trade was read on (`15m`; `chain` for the timeframe chain). None of any is every trade.
 */
export type TradeFilter = { strategies?: readonly string[]; methods?: readonly string[]; timeframes?: readonly string[] };
const listed = (name: string, keys: readonly string[] | undefined) => (keys && keys.length ? `&${name}=${keys.map(encodeURIComponent).join(',')}` : '');
/** `&strategy=a,b&method=c&tf=15m,chain` for what is chosen; nothing for nothing chosen. */
const filtered = (f: TradeFilter | undefined) => listed('strategy', f?.strategies) + listed('method', f?.methods) + listed('tf', f?.timeframes);

/** One event of a trade's journal as the server keeps it (trading/types.ts `TradeEvent`): `t` says which. */
export type JournalEvent = { t: string; at: number } & Record<string, unknown>;

export type TradeDetail = { trade: Trade; events: JournalEvent[] };

export const getTradeDetail = (tradeId: string) =>
  json<TradeDetail>(`/api/trade/${encodeURIComponent(tradeId)}`);

/**
 * Today's strategy runs and the strategies with their state. `lite`: without the signal journal and the desk's
 * trade history -- the phone reads the day's signals on their own (`getDaySignals`), and the history it never shows
 * was most of the weight (266 KB a read on two accounts, every 20 s).
 */
export const getActivity = (account: number | null) => json<StrategyStatus>(withAcct('/api/strategies?lite=1', account));

/**
 * The signals the signal strategies saw on one IST day (`YYYY-MM-DD`), newest first, and what became of each: the
 * newest 2,000 as rows, and `counts` over the whole day -- what the tabs say (29 Oct 2026: a busy day is more than
 * 2,000). A server from before counts sends none.
 */
export const getDaySignals = (day: string, account: number | null) =>
  json<{ trades: SignalTrade[]; counts?: SignalCounts | null }>(withAcct(`/api/strategies/signal-trades?from=${day}&to=${day}`, account));

/** One group of closed trades (server: trading/pnl-history.ts `TradeStatsGroup`), named for the screen. */
export type StatsGroup = {
  key: string; name?: string; trades: number; wins: number; losses: number; winRate: number | null;
  grossProfitUsd: number; grossLossUsd: number; profitFactor: number | null;
  avgWinUsd: number | null; avgLossUsd: number | null; netUsd: number; bestUsd: number | null; worstUsd: number | null;
};
/** One timeframe's calls, or its puts, over the range (server `TimeframeSideGroup`). `tf` is `15m`, or `chain` for the timeframe chain. */
export type TimeframeSide = { key: string; tf: string; side: 'CE' | 'PE'; trades: number; wins: number; profitUsd: number; lossUsd: number; chargesUsd: number; netUsd: number };
export type Stats = {
  mode: 'live' | 'paper'; from: string; to: string; overall: StatsGroup;
  /** More trades in the range than the server reads at once (100,000): the figures are of the newest (4 Nov 2026). */
  truncated?: boolean;
  byStrategy: StatsGroup[]; byAccount: StatsGroup[];
  /** CE / PE, sold / bought, and a signal trade's entry method. Absent from an older server. */
  byOption?: StatsGroup[]; byAction?: StatsGroup[]; byMethod?: StatsGroup[];
  /** A signal trade's entry method on the timeframe it was read on (`15m`, `5m + TF chain`), best first. Absent from an older server. */
  byPair?: (StatsGroup & { tf: string })[];
  /** Each timeframe's calls and puts apart: profit, loss (positive), charges, net (17 Nov 2026). Absent from an older server. */
  byTimeframeSide?: TimeframeSide[];
  /**
   * The strategies there are to choose from (8 Oct 2026): every one with a trade closed in the range, whatever was
   * asked for, and any asked for that has none. `manual` is the trades nobody scheduled. Absent from an older
   * server, which does not filter either -- so the phone offers no filter there.
   */
  strategies?: { key: string; name: string; trades: number; netUsd: number }[];
  /** The entry methods to choose from, the same way: those of the strategies chosen, not narrowed by the methods chosen. */
  methods?: { key: string; name: string; trades: number; netUsd: number }[];
  /** The timeframes to choose from, the same way, in the desk's order: `15m`, `1h` ... and `chain`, "With timeframe chain", last. */
  timeframes?: { key: string; name: string; trades: number; netUsd: number }[];
};

/** `filter`: only the trades of the strategies and the entry methods it names. Absent or empty: every trade. */
export const getStats = (from: string, to: string, account: number | null, filter?: TradeFilter) =>
  json<Stats>(withAcct(`/api/report/stats?from=${from}&to=${to}${filtered(filter)}`, account));

export const getDaysFor = (from: string, to: string, account: number | null, filter?: TradeFilter) =>
  json<DaysReport>(withAcct(`/api/report/days?from=${from}&to=${to}${filtered(filter)}`, account));

/** The entry methods' names by id, read once: a signal is shown by name, not by its id. */
let methods: Promise<Map<string, EntryMethodInfo>> | null = null;
export function methodNames(): Promise<Map<string, EntryMethodInfo>> {
  methods ??= json<{ methods: EntryMethodInfo[] }>('/api/entry/methods')
    .then((r) => new Map(r.methods.map((m) => [m.id, m])))
    .catch((e) => { methods = null; throw e; });
  return methods;
}

/**
 * A closed trade as the phone's Trade history reads it (server: `/api/trade/closed`): what it was, how it went in and
 * out, how it closed and what it made after charges -- a tenth of a full order row, so ninety days fit a phone.
 */
export type ClosedTrade = Pick<OrderRecord, 'tradeId' | 'symbol' | 'optionSide' | 'position' | 'exitSize' | 'entryAvgPrice' | 'exitAvgPrice' | 'realisedPnl' | 'netRealisedUsd' | 'exitBy' | 'updatedAt'> & {
  fills: { role: string; side: 'buy' | 'sell'; ts: number }[];
  plan: { origin: TradeOrigin; action?: 'buy' | 'sell'; /** What it was sold at (18 Dec 2026); absent from an older server. */ leverage?: number; strategyId: string | null; strategyName: string | null; signal: { n: number; name: string; mode: 'single' | 'mtf'; tf: string; delta?: number | null; deltaApprox?: boolean } | null };
  account: { id: number; name: string } | null;
};
/**
 * Every closed trade of IST days (29 Oct 2026): `getOrders` reads the days' newest 500 trades of any kind, which on a
 * busy day held fewer than half of its closed ones -- the history's totals were of what was left.
 */
export const getClosed = (from: string, to: string, account: number | null) =>
  json<{ from: string; to: string; truncated: boolean; trades: ClosedTrade[] }>(withAcct(`/api/trade/closed?from=${from}&to=${to}`, account));

/** The bottom tabs' counts for today (22 Nov 2026): orders the day touched, and of them the closed ones. */
export const getTabCounts = (account: number | null) =>
  json<{ day: string; orders: number; closed: number }>(withAcct('/api/trade/tab-counts', account));

/** The order book, looking backwards, for IST days: every trade opened in them, with its status and outcome. */
export const getOrders = (from: string, to: string, account: number | null, status: OrderStatus | null = null, limit: number | null = null) =>
  json<OrderHistory>(withAcct(`/api/trade/history?from=${from}&to=${to}${status ? `&status=${status}` : ''}${limit ? `&limit=${limit}` : ''}`, account));

/** How many of the day's orders are asked for, in turn, to be sure of the last one placed. */
export const LATEST_STEPS = [20, 100, 500] as const;
/**
 * The last order placed on the day, for Home's one line (19 Dec 2026): it read the day's five hundred, 60 KB every thirty
 * seconds, to show one. The server lists the last saved first, and an order is saved when it is placed -- so one that is
 * not in the answer was placed before the oldest save in it. Newer than that, what is shown is the last; not, more are read.
 */
export async function getLatestOrder(day: string, account: number | null): Promise<{ order: OrderRecord | null }> {
  let order: OrderRecord | null = null;
  for (const limit of LATEST_STEPS) {
    const { trades } = await getOrders(day, day, account, null, limit);
    order = trades.reduce<OrderRecord | null>((n, t) => (n === null || t.openedAt > n.openedAt ? t : n), null);
    if (trades.length < limit || order!.openedAt >= Math.min(...trades.map((t) => t.updatedAt))) break;
  }
  return { order };
}

/** What the desk tried to send to Telegram: sent, failed, or held back as a repeat. */
export type TelegramEntry = { id: number; at: number; key: string; status: 'sent' | 'failed' | 'repeat'; text: string; error: string | null };
export const getTelegramLog = (limit = 30) =>
  json<{ configured: boolean; on: boolean; entries: TelegramEntry[] }>(`/api/telegram/log?limit=${limit}`);
