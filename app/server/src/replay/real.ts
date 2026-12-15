import { rows } from '../db/pool.js';
import { closedNet } from '../trading/pnl-history.js';
import { USDINR } from '../domain/score.js';
import { istDate } from '../strategy/schedule.js';
import { signalCounts, type SignalCounts } from '../strategy/signal-reasons.js';
import type { TradeRecord } from '../trading/engine.js';
import type { TradeState } from '../trading/types.js';

/**
 * The real side of the Replay screen: every trade the strategies closed on a session day, with how it was closed.
 *
 * A session day is the trade's own expiry (the date in its id), the same day the replay counts a trade on. The money
 * is the desk's net after charges (`closedNet`, as the P&L screen books it), in rupees. How a trade closed is read
 * from the exchange's winning leg (the target, or the stop) or, for a close the desk sent itself, from the reason it
 * gave (the first one: "the rest of a close that filled in part" follows it), and named as the replay names it.
 */

export const EXIT_KINDS = ['tgt', 'sl', 'btc-move', 'slow-move', 'swap-every', 'swap-cap', 'square-off', 'other'] as const;
export type ExitKind = (typeof EXIT_KINDS)[number];

/** A desk close's reason, as the exit kind it is. Exported for the tests: every reason the journal holds is named. */
export function kindOfReason(reason: string): ExitKind {
  const r = reason.toLowerCase();
  if (r.startsWith('btc move exit (slow)')) return 'slow-move';
  if (r.startsWith('btc move exit')) return 'btc-move';
  if (r.includes('make room at the ca')) return 'swap-cap';
  if (r.startsWith('bought back') && r.includes('kept for a new signal')) return 'swap-every';
  if (r.startsWith('stop reached') || r.startsWith('stop fallback') || /reached the signal's stop/.test(r)) return 'sl';
  if (/reached the signal's target/.test(r)) return 'tgt';
  if (r.includes('square off') || r.startsWith("the strategy's exit time") || r === 'manual exit') return 'square-off';
  return 'other';
}

/** The kind of a whole trade: the exchange's leg that won, else the desk's own reason. */
export function kindOfTrade(exitWinner: string | null, reason: string | null): ExitKind {
  if (exitWinner === 'take_profit') return 'tgt';
  if (exitWinner === 'stop_loss') return 'sl';
  return reason ? kindOfReason(reason) : 'other';
}

export type RealTrade = {
  id: string; account: number; day: string; side: 'CE' | 'PE'; strike: number; lots: number;
  entryAt: number; entry: number; exitAt: number; exit: number | null;
  netInr: number; chargesInr: number; by: ExitKind; reason: string; method: string | null; tf: string | null;
};

/** `C-BTC-45400-151226-1797315019648` -> 2026-12-15. */
export function dayOfTradeId(id: string): string | null {
  const m = /^[CP]-BTC-\d+-(\d{2})(\d{2})(\d{2})-/.exec(id);
  return m ? `20${m[3]}-${m[2]}-${m[1]}` : null;
}

const ddmmyy = (day: string) => `${day.slice(8, 10)}${day.slice(5, 7)}${day.slice(2, 4)}`;

/** Days that are over never change: kept here once read (a range is mostly past days). */
const kept = new Map<string, RealTrade[]>();
const KEEP_MAX = 2_000;

async function readDays(days: readonly string[]): Promise<Map<string, RealTrade[]>> {
  const out = new Map<string, RealTrade[]>(days.map((d) => [d, []]));
  if (days.length === 0) return out;
  /*
   * Three reads joined here, not one joined in the database (15 Dec 2026): strategy_signal_runs has no index on
   * trade_id, and a lateral join on it scanned its 370k rows once a trade -- a week of 12,600 trades ran past the
   * 15-second statement timeout on the live desk. The runs are read once by their time (indexed) around the days
   * asked for; the exit reasons once, by the (trade_id, seq) index.
   */
  const t = await rows<{ trade_id: string; account: string | null; state: TradeState }>(
    `SELECT trade_id, broker_account_id AS account, state FROM trades
      WHERE phase = 'flat' AND split_part(trade_id, '-', 4) = ANY($1::text[])`,
    [days.map(ddmmyy)]);
  const ids = t.map((x) => x.trade_id);
  const sorted = [...days].sort();
  const fromMs = Date.parse(`${sorted[0]}T00:00:00+05:30`) - 86_400_000;
  const toMs = Date.parse(`${sorted.at(-1)}T00:00:00+05:30`) + 86_400_000;
  const [why, runs] = ids.length === 0 ? [[], []] : await Promise.all([
    rows<{ trade_id: string; reason: string | null }>(
      `SELECT DISTINCT ON (trade_id) trade_id, event->>'reason' AS reason FROM trade_events
        WHERE trade_id = ANY($1::text[]) AND kind = 'exit_submitted' AND coalesce(event->>'reason', '') NOT LIKE 'the rest of a close%'
        ORDER BY trade_id, seq`, [ids]),
    rows<{ trade_id: string; tf: string | null; mode: string | null; method: string | null }>(
      `SELECT trade_id, tf, mode, method FROM strategy_signal_runs
        WHERE at >= $1 AND at < $2 AND trade_id IS NOT NULL ORDER BY at`, [fromMs, toMs]),
  ]);
  const reasonOf = new Map(why.map((x) => [x.trade_id, x.reason]));
  const runOf = new Map<string, { tf: string | null; mode: string | null; method: string | null }>();
  for (const x of runs) if (!runOf.has(x.trade_id)) runOf.set(x.trade_id, x);
  const r = t.map((x) => ({ ...x, reason: reasonOf.get(x.trade_id) ?? null, tf: runOf.get(x.trade_id)?.tf ?? null, mode: runOf.get(x.trade_id)?.mode ?? null, method: runOf.get(x.trade_id)?.method ?? null }));
  for (const x of r) {
    const day = dayOfTradeId(x.trade_id);
    if (!day || !out.has(day) || x.account === null) continue;
    const st = x.state;
    const net = closedNet({ state: st, plan: {} as TradeRecord['plan'], events: [] }, typeof st.perpEntry === 'number' ? st.perpEntry : null);
    if (!net) continue;
    const entries = st.fills.filter((f) => f.role === 'entry');
    const exits = st.fills.filter((f) => f.role !== 'entry');
    if (entries.length === 0 || exits.length === 0) continue;
    const strike = Number(x.trade_id.split('-')[2]);
    out.get(day)!.push({
      id: x.trade_id, account: Number(x.account), day, side: x.trade_id.startsWith('C-') ? 'CE' : 'PE', strike,
      lots: entries.reduce((n, f) => n + f.size, 0),
      entryAt: Math.min(...entries.map((f) => f.ts)), entry: st.entryAvgPrice ?? entries[0]!.price,
      exitAt: Math.max(...exits.map((f) => f.ts)), exit: st.exitAvgPrice ?? null,
      netInr: net.netUsd * USDINR, chargesInr: net.chargesUsd * USDINR,
      by: kindOfTrade(st.exitWinner ?? null, x.reason), reason: x.reason ?? (st.exitWinner ?? ''),
      method: x.method, tf: x.mode === 'mtf' ? 'all' : x.tf,
    });
  }
  for (const list of out.values()) list.sort((a, b) => a.entryAt - b.entryAt);
  return out;
}

/** Every real closed trade of the session days [from, to], one account's or every account's, oldest first. */
export async function realTrades(from: string, to: string, account: number | null, now = Date.now()): Promise<RealTrade[]> {
  const today = istDate(now);
  const days: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) days.push(new Date(t).toISOString().slice(0, 10));
  const need = days.filter((d) => d >= today || !kept.has(d));
  const got = await readDays(need);
  for (const [d, list] of got) {
    if (d < today) { if (kept.size >= KEEP_MAX) kept.clear(); kept.set(d, list); }
  }
  const all = days.flatMap((d) => got.get(d) ?? kept.get(d) ?? []);
  return account === null ? all : all.filter((t) => t.account === account);
}

/** For the tests. */
export function clearRealKept(): void { kept.clear(); }

/*
 * The desk's own signals, counted per account and session day (owner, 15 Dec 2026: "not taken filter skip count type
 * wise ... real, replay"): every strategy's row in `strategy_signal_runs` (as the Strategies screen counts them,
 * `signalCounts`), the account from its strategy. Read by time (indexed), a week at a time; a finished session day
 * never changes, so it is kept (the last `SIGNALS_KEEP` days) and read once.
 */
const SIGNALS_KEEP = 120;
const signalsKept = new Map<string, Map<number, SignalCounts>>();
const SESSION_MS = 86_400_000;
const sessionEndOf = (day: string) => Date.parse(`${day}T12:00:00Z`);

/** Each account-day's signals, keyed `account|day`; an account-day with none is absent. */
export async function realSignals(days: readonly string[], now = Date.now()): Promise<Map<string, SignalCounts>> {
  const out = new Map<string, SignalCounts>();
  const todo = days.filter((d) => !signalsKept.has(d)).sort();
  for (let i = 0; i < todo.length; i += 7) {
    const part = todo.slice(i, i + 7);
    const from = sessionEndOf(part[0]!) - SESSION_MS, to = sessionEndOf(part.at(-1)!);
    const r = await rows<{ account: string | null; status: string; detail: string; at: string }>(
      `SELECT s.broker_account_id AS account, r.status, r.detail, r.at FROM strategy_signal_runs r
         LEFT JOIN strategies s ON s.id = r.strategy_id
        WHERE r.status <> 'claimed' AND r.at >= $1 AND r.at < $2`, [from, to]);
    const lines = new Map<string, Map<number, { status: string; detail: string }[]>>(part.map((d) => [d, new Map()]));
    for (const x of r) {
      if (x.account === null) continue;
      const day = new Date(Number(x.at) + SESSION_MS / 2).toISOString().slice(0, 10);   // 17:30 IST (12:00 UTC) onward is the next session day
      const byAcc = lines.get(day); if (!byAcc) continue;
      const acc = Number(x.account);
      (byAcc.get(acc) ?? byAcc.set(acc, []).get(acc)!).push({ status: x.status, detail: x.detail });
    }
    for (const [day, byAcc] of lines) {
      const counted = new Map([...byAcc].map(([a, ls]) => [a, signalCounts(ls)]));
      if (sessionEndOf(day) <= now - 60_000) {
        signalsKept.set(day, counted);
        if (signalsKept.size > SIGNALS_KEEP) signalsKept.delete(signalsKept.keys().next().value!);
      }
      for (const [a, c] of counted) out.set(`${a}|${day}`, c);
    }
  }
  for (const d of days) for (const [a, c] of signalsKept.get(d) ?? []) out.set(`${a}|${d}`, c);
  return out;
}
/** For the tests: the next read is fresh. */
export function forgetRealSignals(): void { signalsKept.clear(); }
