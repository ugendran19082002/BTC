import { istDate } from '../strategy/schedule.js';
import { fillChargesUsd } from './charges.js';
import { isExit, isLong, recompute } from './machine.js';
import type { TradePlan } from './engine.js';
import type { Fill, TradeState } from './types.js';

/**
 * What these figures are worked from, and nothing else of a trade (19 Dec 2026): the reports read and keep tens of
 * thousands of trades, and a trade's whole plan and state are several times this. A `TradeRecord` is one too.
 */
export type PnlTrade = {
  plan: Pick<TradePlan, 'strategyId' | 'strategyName' | 'accountId'> & { signal?: Pick<NonNullable<TradePlan['signal']>, 'method' | 'mode' | 'tf' | 'n' | 'name'> };
  state: Pick<TradeState, 'tradeId' | 'optionSide' | 'contractValue' | 'position'> & { fills: Omit<Fill, 'orderId'>[] };
};
/** The trade's averages from its fills: `recompute` reads the fills and the contract value alone. */
const averaged = (s: PnlTrade['state']): TradeState => recompute(s as TradeState);

/**
 * The record as a calendar, and a day as a line.
 *
 * Pure: trades and samples go in, rows come out, and nothing here reads a
 * clock or a database -- so every figure on the P&L screen can be checked by
 * hand against a handful of fills.
 *
 * ## Which day a dollar belongs to
 *
 * Realised P&L is booked on the IST day of the **exit fill** that booked it:
 * `(entry average − exit price) × size × contract value`, one term per
 * buy-back. That is the same arithmetic `recompute` uses for a trade's total,
 * split by when each piece was bought back, so the days add up to the trades.
 * A short sold on Friday night and bought back on Monday morning is Monday's
 * money -- it was not anybody's until it closed.
 *
 * Charges land on the day of the fill they were charged on, entry and exit
 * alike, from the same formula as the statement.
 */

export type DayRow = {
  /** IST calendar day, `YYYY-MM-DD`. */
  day: string;
  realisedUsd: number;
  /**
   * The day's booked gains and its booked losses, each a positive number: `realised = profit − loss`. Counted
   * a fill at a time, as the status's own "today" is (machine.ts `realisedBreakdownSinceOf`), so a day with one
   * winner and one loser shows both rather than only their difference.
   */
  profitUsd: number;
  lossUsd: number;
  chargesUsd: number;
  /** `realised − charges`. The number a day is judged on. */
  netUsd: number;
  /** Trades that booked something or were charged something that day. */
  trades: number;
  /** Running `netUsd` from the first day in the range. */
  cumulativeUsd: number;
};

export type DaysReport = {
  from: string;
  to: string;
  days: DayRow[];
  totals: {
    realisedUsd: number;
    chargesUsd: number;
    netUsd: number;
    /** Days with any activity. */
    tradingDays: number;
    winDays: number;
    lossDays: number;
    best: { day: string; netUsd: number } | null;
    worst: { day: string; netUsd: number } | null;
  };
};

export function daysReport(
  records: readonly PnlTrade[],
  o: { from: string; to: string; spot: number | null },
): DaysReport {
  const byDay = new Map<string, { realised: number; profit: number; loss: number; charges: number; trades: Set<string> }>();
  const bucket = (day: string) => {
    let b = byDay.get(day);
    if (!b) byDay.set(day, (b = { realised: 0, profit: 0, loss: 0, charges: 0, trades: new Set() }));
    return b;
  };

  for (const rec of records) {
    const s = averaged(rec.state);
    const cv = s.contractValue ?? 0.001;
    const entryAvg = s.entryAvgPrice;
    /*
     * Sold to open, a fill books what was taken in less what it cost to buy back; bought to open, what it sold
     * for less what was paid. Until 6 Oct 2026 every exit was booked the short's way, so a bought trade's loss
     * came out here as a profit of the same size -- the BUY account's days read +₹39 where its journal said −₹39.
     */
    const long = isLong(s);
    for (const f of s.fills) {
      const day = istDate(f.ts);
      if (day < o.from || day > o.to) continue;
      const b = bucket(day);
      b.trades.add(s.tradeId);
      b.charges += fillChargesUsd({ price: f.price, contracts: f.size, contractValue: cv, spot: o.spot }).totalUsd;
      if (isExit(f.role) && entryAvg !== null) {
        const pnl = (long ? f.price - entryAvg : entryAvg - f.price) * f.size * cv;
        b.realised += pnl;
        if (pnl > 0) b.profit += pnl; else b.loss -= pnl;
      }
    }
  }

  let running = 0;
  const days: DayRow[] = [...byDay.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([day, b]) => {
      const netUsd = b.realised - b.charges;
      running += netUsd;
      return {
        day, realisedUsd: b.realised, profitUsd: b.profit, lossUsd: b.loss, chargesUsd: b.charges, netUsd,
        trades: b.trades.size, cumulativeUsd: running,
      };
    });

  const wins = days.filter((d) => d.netUsd > 0);
  const losses = days.filter((d) => d.netUsd < 0);
  const best = days.reduce<DayRow | null>((a, d) => (a === null || d.netUsd > a.netUsd ? d : a), null);
  const worst = days.reduce<DayRow | null>((a, d) => (a === null || d.netUsd < a.netUsd ? d : a), null);
  return {
    from: o.from,
    to: o.to,
    days,
    totals: {
      realisedUsd: days.reduce((n, d) => n + d.realisedUsd, 0),
      chargesUsd: days.reduce((n, d) => n + d.chargesUsd, 0),
      netUsd: running,
      tradingDays: days.length,
      winDays: wins.length,
      lossDays: losses.length,
      best: best && { day: best.day, netUsd: best.netUsd },
      worst: worst && { day: worst.day, netUsd: worst.netUsd },
    },
  };
}

/** One reading of the day so far. Written once a minute while the desk is up. */
/**
 * How the closed trades did (6 Oct 2026, the phone's statistics): win rate, profit factor, average win and loss,
 * the best and the worst -- for the whole range, by strategy, by broker account, and by entry method and timeframe.
 *
 * A trade is counted on the IST day it closed (its last exit fill), with what it made in the end: booked P&L,
 * fill by fill the same way `daysReport` books it, less every charge on every one of its fills. Judged after
 * charges, because that is what a strategy is kept or dropped on. A trade that made exactly nothing is neither a
 * win nor a loss; one still open is not counted at all.
 */
export type TradeStatsGroup = {
  /** The strategy id (`manual` for a trade nobody scheduled), the account id as text, or `all`. */
  key: string;
  trades: number;
  wins: number;
  losses: number;
  /** wins / trades; null with no trades. */
  winRate: number | null;
  /** Every winner's net added up, and every loser's (a positive number). */
  grossProfitUsd: number;
  grossLossUsd: number;
  /** grossProfit / grossLoss; null with no losing trade, where it has no finite value. */
  profitFactor: number | null;
  avgWinUsd: number | null;
  /** A positive number: the average size of a loss. */
  avgLossUsd: number | null;
  netUsd: number;
  bestUsd: number | null;
  worstUsd: number | null;
};

export type TradeStats = {
  from: string;
  to: string;
  overall: TradeStatsGroup;
  byStrategy: TradeStatsGroup[];
  byAccount: TradeStatsGroup[];
  /** `CE` / `PE`. */
  byOption: TradeStatsGroup[];
  /** `sell` / `buy`: sold or bought to open. */
  byAction: TradeStatsGroup[];
  /** A signal trade's entry method id; trades with no signal are left out of this one. */
  byMethod: TradeStatsGroup[];
  /**
   * The method and the timeframe it was read on, as one (`pairKey`): which method works on which timeframe is
   * what the owner reads to keep or drop a pairing (6 Oct 2026). Trades with no signal are left out, as above.
   */
  byPair: TradeStatsGroup[];
  /** The timeframe a signal trade was read on (`timeframeKeyOf`): `15m`, or `chain` with the timeframe chain. Signal trades only. */
  byTimeframe: TradeStatsGroup[];
  /**
   * Each timeframe, its calls and its puts apart (owner, 17 Nov 2026: "time frame wise CE & PE profit loss charges net"):
   * what the winning exits booked, what the losing ones lost, the charges, the net -- the ledger's four, per pairing.
   * Signal trades only, in the timeframes' own order.
   */
  byTimeframeSide: TimeframeSideGroup[];
};

export type TimeframeSideGroup = {
  /** `15m|CE`. */
  key: string; tf: string; side: 'CE' | 'PE';
  trades: number; wins: number;
  /** Booked by the trades that made money, and lost by those that did not (a positive number), before charges. */
  profitUsd: number; lossUsd: number; chargesUsd: number;
  /** profit − loss − charges. */
  netUsd: number;
};
/** The timeframes in the order the desk lists them; one not here after them, by name. */
export const TF_ORDER = ['3m', '5m', '10m', '15m', '30m', '1h', '2h', '4h', 'chain'];

/** `breakout|single|15m`; `breakout|mtf|5m` for the read with the timeframe chain, which is its own pairing. */
export const pairKey = (s: { method: string; mode: 'mtf' | 'single'; tf: string }) => `${s.method}|${s.mode}|${s.tf}`;

/** One closed trade's day and money, or null for a trade still open (or never filled). */
export function closedNet(rec: PnlTrade, spot: number | null): { day: string; netUsd: number; at: number; bookedUsd: number; chargesUsd: number } | null {
  const s = averaged(rec.state);
  const exits = s.fills.filter((f) => isExit(f.role));
  if (s.position !== 0 || exits.length === 0 || s.entryAvgPrice === null) return null;
  const cv = s.contractValue ?? 0.001;
  const long = isLong(s);
  const entryAvg = s.entryAvgPrice;
  let booked = 0, charges = 0;
  for (const f of s.fills) {
    charges += fillChargesUsd({ price: f.price, contracts: f.size, contractValue: cv, spot }).totalUsd;
    if (isExit(f.role)) booked += (long ? f.price - entryAvg : entryAvg - f.price) * f.size * cv;
  }
  const closedAt = Math.max(...exits.map((f) => f.ts));
  // What the exits booked and what the fills cost, apart (17 Nov 2026, the phone's time frame × CE / PE breakdown).
  return { day: istDate(closedAt), netUsd: booked - charges, at: closedAt, bookedUsd: booked, chargesUsd: charges };
}

function groupOf(key: string, nets: readonly number[]): TradeStatsGroup {
  const wins = nets.filter((n) => n > 0);
  const losses = nets.filter((n) => n < 0);
  const grossProfitUsd = wins.reduce((a, n) => a + n, 0);
  const grossLossUsd = -losses.reduce((a, n) => a + n, 0);
  return {
    key,
    trades: nets.length,
    wins: wins.length,
    losses: losses.length,
    winRate: nets.length ? wins.length / nets.length : null,
    grossProfitUsd,
    grossLossUsd,
    profitFactor: grossLossUsd > 0 ? grossProfitUsd / grossLossUsd : null,
    avgWinUsd: wins.length ? grossProfitUsd / wins.length : null,
    avgLossUsd: losses.length ? grossLossUsd / losses.length : null,
    netUsd: grossProfitUsd - grossLossUsd,
    bestUsd: nets.length ? Math.max(...nets) : null,
    worstUsd: nets.length ? Math.min(...nets) : null,
  };
}

/** The strategy a trade is counted under: its strategy's id, or `manual` for one nobody scheduled. */
const strategyKeyOf = (rec: PnlTrade): string => rec.plan.strategyId ?? 'manual';

/** Only the trades of the strategies named (8 Oct 2026, the phone's strategy filter); null or none named is every trade. */
export function ofStrategies<T extends PnlTrade>(records: readonly T[], keys: readonly string[] | null): readonly T[] {
  if (!keys || keys.length === 0) return records;
  const wanted = new Set(keys);
  return records.filter((rec) => wanted.has(strategyKeyOf(rec)));
}

/** Only the signal trades of the entry methods named (8 Oct 2026, the phone's method filter); null or none named is every trade, signal or not. */
export function ofMethods<T extends PnlTrade>(records: readonly T[], methods: readonly string[] | null): readonly T[] {
  if (!methods || methods.length === 0) return records;
  const wanted = new Set(methods);
  return records.filter((rec) => rec.plan.signal?.method !== undefined && wanted.has(rec.plan.signal.method));
}

/** What the timeframe filter calls a trade read with the timeframe chain: it has no one timeframe of its own. */
export const CHAIN_KEY = 'chain';

/** The timeframe a signal trade was read on, as the filter names it: its timeframe, or `chain` with the timeframe chain. Null with no signal. */
const timeframeKeyOf = (rec: PnlTrade): string | null =>
  (rec.plan.signal ? (rec.plan.signal.mode === 'mtf' ? CHAIN_KEY : rec.plan.signal.tf) : null);

/** Only the signal trades read on the timeframes named, `chain` being the timeframe chain (8 Oct 2026, the phone's timeframe filter); null or none named is every trade. */
export function ofTimeframes<T extends PnlTrade>(records: readonly T[], keys: readonly string[] | null): readonly T[] {
  if (!keys || keys.length === 0) return records;
  const wanted = new Set(keys);
  return records.filter((rec) => { const k = timeframeKeyOf(rec); return k !== null && wanted.has(k); });
}

export function tradeStats(
  records: readonly PnlTrade[],
  o: { from: string; to: string; spot: number | null },
): TradeStats {
  const all: number[] = [];
  const byStrategy = new Map<string, number[]>();
  const byAccount = new Map<string, number[]>();
  const byOption = new Map<string, number[]>();
  const byAction = new Map<string, number[]>();
  const byMethod = new Map<string, number[]>();
  const byPair = new Map<string, number[]>();
  const byTimeframe = new Map<string, number[]>();
  const tfSide = new Map<string, TimeframeSideGroup>();
  const push = (m: Map<string, number[]>, k: string, n: number) => { const a = m.get(k); if (a) a.push(n); else m.set(k, [n]); };
  for (const rec of records) {
    const c = closedNet(rec, o.spot);
    if (!c || c.day < o.from || c.day > o.to) continue;
    all.push(c.netUsd);
    push(byStrategy, strategyKeyOf(rec), c.netUsd);
    push(byAccount, rec.plan.accountId == null ? 'none' : String(rec.plan.accountId), c.netUsd);
    push(byOption, rec.state.optionSide, c.netUsd);
    push(byAction, isLong(rec.state as TradeState) ? 'buy' : 'sell', c.netUsd);
    if (rec.plan.signal?.method) {
      push(byMethod, rec.plan.signal.method, c.netUsd);
      push(byPair, pairKey(rec.plan.signal), c.netUsd);
      push(byTimeframe, timeframeKeyOf(rec)!, c.netUsd);
      const tf = timeframeKeyOf(rec)!, side = rec.state.optionSide === 'CE' ? 'CE' as const : 'PE' as const, key = `${tf}|${side}`;
      const g = tfSide.get(key) ?? { key, tf, side, trades: 0, wins: 0, profitUsd: 0, lossUsd: 0, chargesUsd: 0, netUsd: 0 };
      g.trades += 1; g.wins += c.netUsd > 0 ? 1 : 0;
      if (c.bookedUsd >= 0) g.profitUsd += c.bookedUsd; else g.lossUsd -= c.bookedUsd;
      g.chargesUsd += c.chargesUsd; g.netUsd += c.netUsd;
      tfSide.set(key, g);
    }
  }
  const tfRank = (tf: string) => { const i = TF_ORDER.indexOf(tf); return i < 0 ? TF_ORDER.length : i; };
  const groups = (m: Map<string, number[]>) => [...m.entries()].map(([k, v]) => groupOf(k, v)).sort((a, b) => b.netUsd - a.netUsd);
  return {
    from: o.from, to: o.to, overall: groupOf('all', all),
    byStrategy: groups(byStrategy), byAccount: groups(byAccount),
    byOption: groups(byOption), byAction: groups(byAction), byMethod: groups(byMethod),
    byPair: groups(byPair), byTimeframe: groups(byTimeframe),
    byTimeframeSide: [...tfSide.values()].sort((a, b) => tfRank(a.tf) - tfRank(b.tf) || a.tf.localeCompare(b.tf) || (a.side === 'CE' ? -1 : 1)),
  };
}

export type MtmSample = {
  at: number;
  day: string;
  realisedUsd: number;
  unrealisedUsd: number;
  chargesUsd: number;
  /**
   * `realised + unrealised − charges`: what the day would be if everything closed now. Open trades at the ask (a long at
   * the bid), and `charges` holds the charges to close them -- from 5 Nov 2026; at the mark, without them, before.
   */
  netUsd: number;
  /**
   * `netUsd` without the day's buys (the burst buys, bought to open): the sales' own day, what the session loss limit
   * counts (16 Dec 2026, owner: "session loss limit la not include buy trades"). Absent on samples written before it.
   */
  salesNetUsd?: number;
};

export type MtmStats = {
  /** The last reading. */
  nowUsd: number | null;
  min: { at: number; netUsd: number } | null;
  max: { at: number; netUsd: number } | null;
  /**
   * The deepest fall from any high to a later low, and where it bottomed.
   * Not "the minimum": a day that opened at −800 and climbed to +400 drew down
   * nothing on the way up, and one that touched +600 and closed +400 drew down
   * 200 at the end.
   */
  maxDrawdown: { usd: number; at: number } | null;
};

/** The whole day's line, distilled. Same numbers whether one sample or a thousand. */
export function mtmStats(samples: readonly MtmSample[]): MtmStats {
  if (!samples.length) return { nowUsd: null, min: null, max: null, maxDrawdown: null };
  let min = samples[0]!;
  let max = samples[0]!;
  let peak = samples[0]!.netUsd;
  let dd = { usd: 0, at: samples[0]!.at };
  for (const s of samples) {
    if (s.netUsd < min.netUsd) min = s;
    if (s.netUsd > max.netUsd) max = s;
    if (s.netUsd > peak) peak = s.netUsd;
    const fall = peak - s.netUsd;
    if (fall > dd.usd) dd = { usd: fall, at: s.at };
  }
  return {
    nowUsd: samples[samples.length - 1]!.netUsd,
    min: { at: min.at, netUsd: min.netUsd },
    max: { at: max.at, netUsd: max.netUsd },
    maxDrawdown: dd.usd > 0 ? dd : { usd: 0, at: samples[0]!.at },
  };
}

/**
 * Several accounts' lines as one (owner, 19 Oct 2026: "All accounts -- it doesn't combine; check it"). Each account
 * writes its own reading once a minute, a few milliseconds apart; added up minute by minute, each account at its
 * latest reading so far -- nothing before its first, the day not begun there. A minute's point is at its last reading.
 */
export function combineMtm(lines: readonly (readonly MtmSample[])[]): MtmSample[] {
  const kept = lines.filter((l) => l.length > 0);
  if (kept.length <= 1) return [...(kept[0] ?? [])];
  const minute = (at: number) => Math.floor(at / 60_000);
  const minutes = [...new Set(kept.flatMap((l) => l.map((s) => minute(s.at))))].sort((a, b) => a - b);
  const next = kept.map(() => 0);
  const latest: (MtmSample | null)[] = kept.map(() => null);
  return minutes.map((m) => {
    let at = 0;
    kept.forEach((l, i) => {
      while (next[i]! < l.length && minute(l[next[i]!]!.at) <= m) { latest[i] = l[next[i]!]!; next[i] = next[i]! + 1; }
      if (latest[i] && minute(latest[i]!.at) === m) at = Math.max(at, latest[i]!.at);
    });
    const now = latest.filter((s): s is MtmSample => s !== null);
    const sum = (k: 'realisedUsd' | 'unrealisedUsd' | 'chargesUsd' | 'netUsd') => now.reduce((t, s) => t + s[k], 0);
    return { at, day: now[0]!.day, realisedUsd: sum('realisedUsd'), unrealisedUsd: sum('unrealisedUsd'), chargesUsd: sum('chargesUsd'), netUsd: sum('netUsd') };
  });
}

/** The days as a spreadsheet, USD to the cent, one row per trading day. */
export function daysCsv(r: DaysReport): string {
  const money = (x: number) => x.toFixed(2);
  return [
    'day,trades,realised_usd,charges_usd,net_usd,cumulative_usd',
    ...r.days.map((d) =>
      [d.day, String(d.trades), money(d.realisedUsd), money(d.chargesUsd), money(d.netUsd), money(d.cumulativeUsd)].join(',')),
  ].join('\n') + '\n';
}
