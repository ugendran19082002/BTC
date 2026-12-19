import { closedNet, daysReport, ofMethods, ofStrategies, ofTimeframes, tradeStats, type DaysReport, type PnlTrade, type TradeStats, type TradeStatsGroup } from '../trading/pnl-history.js';
import { dayOf, tradesSavedBetween } from './trades-range.js';

/**
 * The P&L days, the trade statistics and the strategies' money, worked from the journal (19 Dec 2026). Here so that the
 * reports' thread (`pnl-worker.ts`) and, with no thread, the desk's own work them with the same code. Names that live in
 * the desk's process -- the strategies' as they are now, the accounts' -- are the route's to add.
 */
const DAY_MS = 86_400_000;

/** What a report is asked of: the days, the account (null: every one), and what the filters name (null: all of it). */
export type PnlAsk = {
  from: string; to: string; account: number | null; spot: number | null;
  strategies: string[] | null; methods: string[] | null; tfs: string[] | null;
};

const chosen = (records: readonly PnlTrade[], a: PnlAsk, but?: 'strategy' | 'method' | 'tf'): readonly PnlTrade[] =>
  ofTimeframes(ofMethods(ofStrategies(records, but === 'strategy' ? null : a.strategies), but === 'method' ? null : a.methods), but === 'tf' ? null : a.tfs);

/**
 * The range's trades: saved from two days before it to two after -- a trade opened the evening before and closed inside
 * it is inside it, and it is fills that decide, not rows. Whole days, so every one before yesterday is kept once read.
 */
const around = (a: PnlAsk) => tradesSavedBetween(dayOf(Date.parse(a.from) - 2 * DAY_MS), dayOf(Date.parse(a.to)) + 3 * DAY_MS, a.account);

export async function pnlDays(a: PnlAsk): Promise<DaysReport & { truncated: boolean }> {
  const range = await around(a);
  return { ...daysReport(chosen(range.records, a), a), truncated: range.truncated };
}

/** The statistics, each filter's own list from the trades the other two leave, and the names the trades carry. */
export type PnlStats = {
  stats: TradeStats; truncated: boolean;
  strategies: TradeStatsGroup[]; methods: TradeStatsGroup[]; timeframes: TradeStatsGroup[];
  /** The strategy's name its trades were placed under, by id: a deleted strategy has no other. */
  strategyNames: Map<string, string>;
  methodNames: Map<string, string>;
};
export async function pnlStats(a: PnlAsk): Promise<PnlStats> {
  const range = await around(a);
  const every = range.records;
  const stats = tradeStats(chosen(every, a), a);
  // With nothing chosen every list is of every trade, which `stats` already is.
  const any = a.strategies !== null || a.methods !== null || a.tfs !== null;
  const leaving = (but: 'strategy' | 'method' | 'tf') => (any ? tradeStats(chosen(every, a, but), a) : stats);
  const strategyNames = new Map<string, string>(), methodNames = new Map<string, string>();
  for (const { plan } of every) {
    if (plan.strategyId && plan.strategyName) strategyNames.set(plan.strategyId, plan.strategyName);
    if (plan.signal) methodNames.set(plan.signal.method, `#${plan.signal.n} ${plan.signal.name}`);
  }
  return {
    stats, truncated: range.truncated, strategyNames, methodNames,
    strategies: leaving('strategy').byStrategy, methods: leaving('method').byMethod, timeframes: leaving('tf').byTimeframe,
  };
}

/** The strategies' cards' week (19 Oct 2026): the last seven days, by the trade's closing time. */
export const MONEY_DAYS = 7;
/** A strategy's closed trades in money after charges: how many, won and lost, and the net. */
export type MoneyLine = { n: number; wins: number; losses: number; net: number; won: number; lost: number };
export type StrategyMoney = Map<string, { today: MoneyLine; week: MoneyLine }>;
export const zeroMoney = (): MoneyLine => ({ n: 0, wins: 0, losses: 0, net: 0, won: 0, lost: 0 });
/** Each strategy's money today (from `dayFrom`) and over the last week, by the trade's closing time. */
export function strategyMoney(records: readonly PnlTrade[], o: { now: number; dayFrom: number; spot: number | null }): StrategyMoney {
  const out: StrategyMoney = new Map();
  const add = (m: MoneyLine, net: number) => { m.n++; m.net += net; if (net > 0) { m.wins++; m.won += net; } else if (net < 0) { m.losses++; m.lost -= net; } };
  for (const r of records) {
    const id = r.plan.strategyId;
    if (!id) continue;
    const c = closedNet(r, o.spot);
    if (!c || c.at < o.now - MONEY_DAYS * DAY_MS) continue;
    const line = out.get(id) ?? { today: zeroMoney(), week: zeroMoney() };
    add(line.week, c.netUsd);
    if (c.at >= o.dayFrom) add(line.today, c.netUsd);
    out.set(id, line);
  }
  return out;
}
/**
 * That money, every trade of the week in it. Until 19 Dec 2026 it was read from the newest 5,000 trades, which by then
 * went back two days of the seven: 18,005 were saved in eight. A trade is saved as it closes or later, never before.
 */
export async function recentMoney(o: { now: number; dayFrom: number; spot: number | null }): Promise<StrategyMoney> {
  return strategyMoney((await tradesSavedBetween(dayOf(o.now - MONEY_DAYS * DAY_MS), o.now + 1, null, o.now)).records, o);
}
