import { rows } from '../db/pool.js';
import { fundsRequiredPerContract } from '../trading/margin.js';
import { leverageAtPrice, type LeverageByPrice } from '../strategy/leverage-price.js';
import { replaySchema } from '../replay/store.js';
import { USDINR } from '../domain/score.js';
import { istDate, istMinutes } from '../strategy/schedule.js';
import { clusterMinutes, clusterWindowAt, type ClusterLots, type ClusterMinutes } from '../strategy/cluster-lots.js';
import { lotDayAt } from '../strategy/weekday-lots.js';

/**
 * The Lots menu's days (owner, 21 Dec 2026: "lot calculation menu ... one lot's margin, how much there is now, how many
 * are eligible, the buffer; the 10 loss days' sum, the margin after a lot increase ... easy to understand").
 *
 * Each account's session days, every figure at ONE lot a sale, so the screen can multiply by the lots being thought of:
 *  - `net1`: the day's net after charges, of the strategies' sales alone (a burst's lots are its own, not scaled);
 *  - `peak1`: the most margin the day's open sales held at one moment, and when.
 *
 * Replayed days only (owner, 21 Dec 2026: "days from: remove the real option"): the replay saved with the settings as they
 * are now, else the newest saved one of that day (`old`). A replayed trade keeps no leverage or BTC price: the account's
 * leverage by price as it is now, a contract keeping its first sale's while it is open (`saleLeverage`), and the strike in
 * BTC's place -- 1 to 3% of it.
 *
 * Two more (owner, 22 Dec 2026: "add cluster calculation ... check every calculation, Low and Income say they do not fit"):
 *  - every sale's margin at BTC as it is NOW (`spot`), not at the strike of a day weeks back -- the busiest days were in late
 *    November with BTC at 50-60k, a third more margin a lot than at 45k;
 *  - the sell burst lots (strategy/cluster-lots.ts): the sales the rule would raise found from the day's own sales (the same
 *    side's entries in its minutes, before its time, on its days), and every figure worked out again with them at the
 *    rule's lots. Not linear in the lots -- a burst sale is at `max(lots, rule lots)` -- so each of 1-5 lots is kept.
 *
 * Read-only. A finished day never changes, so it is worked out once and kept in memory.
 */
export type LotDay = {
  day: string;
  trades: number;
  /** The lots a sale had that day, on average: what the day's figures were divided by. */
  lots: number;
  net1Usd: number;
  peak1Usd: number; peakAt: number | null; peakOpen: number;
  /** A replay made with settings older than now's. */
  old?: boolean;
  /** At 1 to 5 lots a sale (index = lots - 1): the busiest moment and the net; `peak1Usd`/`net1Usd` are the first. */
  peaks: Peak[]; nets: number[];
  /** The same with the sell burst lots: the sales it raised (at 1 lot), and the figures. Null: no rule asked. */
  burst: { sales: number; peaks: Peak[]; nets: number[] } | null;
};
export type Peak = { usd: number; at: number | null; open: number };
export const LOTS_UP_TO = 5;
/** The burst rule as the days are worked with: its own fields, its hours as IST minutes (afternoon window too). */
type Rule = { days: ClusterLots['days']; hours: ClusterMinutes };
const ruleOf = (c: ClusterLots | null | undefined): Rule | null => (c ? { days: c.days, hours: clusterMinutes(c) } : null);
export type Span = { from: number; until: number; usd: number };

/** The most held at one moment. A sale closed the moment another opens has given its margin back first. */
export function busiest(spans: readonly Span[]): { usd: number; at: number | null; open: number } {
  const ev: [number, number, number][] = [];
  for (const s of spans) if (s.until > s.from) ev.push([s.from, 1, s.usd], [s.until, -1, -s.usd]);
  ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let usd = 0, open = 0;
  let best: { usd: number; at: number | null; open: number } = { usd: 0, at: null, open: 0 };
  for (const [at, n, m] of ev) {
    usd += m; open += n;
    if (usd > best.usd + 1e-9) best = { usd, at, open };
  }
  return best;
}

const endOf = (day: string) => Date.parse(`${day}T17:30:00+05:30`);
/** Finished days worked out, by what they were asked for. A day read before it ended is never kept. */
const kept = new Map<string, LotDay | null>();
const KEEP_MAX = 4_000;
const keep = (key: string, v: LotDay | null) => { if (kept.size >= KEEP_MAX) kept.delete(kept.keys().next().value!); kept.set(key, v); };
export const resetLotDaysForTest = () => kept.clear();

/** Which saved replay stands for each account-day: the settings' as they are now, else the newest. */
type Pick = { account: number; day: string; hash: string; replayedAt: number; old: boolean };
export async function replayLotDays(
  days: readonly string[], accounts: readonly number[], hashes: ReadonlyMap<number, string>, leverageOf: (account: number) => LeverageByPrice, now = Date.now(),
  opts: { spot?: number | null; burstOf?: (account: number) => { test: ClusterLots; madeWith: ClusterLots | null } | null } = {},
): Promise<Map<number, LotDay[]>> {
  const out = new Map<number, LotDay[]>(accounts.map((a) => [a, []]));
  if (!days.length) return out;
  await replaySchema();
  const today = istDate(now);
  const saved = await rows<{ account: string; day: string; hash: string; replayed_at: string }>(
    `SELECT broker_account_id AS account, day, settings_hash AS hash, replayed_at FROM replay_days WHERE day >= $1 AND day <= $2 AND broker_account_id = ANY($3::bigint[])`,
    [days[0]!, days.at(-1)!, accounts.map(String)]);
  const picks = new Map<string, Pick>();
  for (const s of saved) {
    const account = Number(s.account), replayedAt = Number(s.replayed_at), old = hashes.get(account) !== s.hash;
    // A replay made while its day ran covers a part of it.
    if (replayedAt < endOf(s.day)) continue;
    const k = `${account}|${s.day}`, had = picks.get(k);
    if (!had || (had.old && !old) || (had.old === old && replayedAt > had.replayedAt)) picks.set(k, { account, day: s.day, hash: s.hash, replayedAt, old });
  }
  for (const day of days) for (const a of accounts) {
    const p = picks.get(`${a}|${day}`);
    if (!p || day > today) continue;
    const lev = leverageOf(a), b = opts.burstOf?.(a) ?? null;
    // BTC now to the nearest $50: the figures do not move with every tick, and the kept days stay kept.
    const spot = opts.spot && opts.spot > 0 ? Math.round(opts.spot / 50) * 50 : null;
    const key = `replay|${a}|${day}|${p.hash}|${p.replayedAt}|${JSON.stringify(lev)}|${spot}|${JSON.stringify(b)}`;
    if (!kept.has(key)) keep(key, replayDay(day, lev, await rows<ReplayRow>(
      `SELECT side, strike, lots, entry_at, exit_at, entry, net_inr FROM replay_trades WHERE broker_account_id = $1 AND day = $2 AND settings_hash = $3 ORDER BY entry_at, n`, [a, day, p.hash]),
    { spot, burst: b?.test ?? null, madeWith: b?.madeWith ?? null }));
    const d = kept.get(key);
    if (d) out.get(a)!.push(p.old ? { ...d, old: true } : d);
  }
  return out;
}

export type ReplayRow = { side: string; strike: number; lots: number; entry_at: string | number; exit_at: string | number; entry: number; net_inr: number };
/** The sales a burst rule raises: each one that is the `count`th or later of its side's entries in the rule's minutes, before its time, on its days. */
export function burstSales(trades: readonly ReplayRow[], r: Rule | null): boolean[] {
  return burstLots(trades, r).map((n) => n > 0);
}
/** The lots each sale the rule raises goes at, by the window its moment is in (morning or afternoon); 0: not raised. */
export function burstLots(trades: readonly ReplayRow[], r: Rule | null): number[] {
  if (!r) return trades.map(() => 0);
  const seen: Record<string, number[]> = {};
  return trades.map((t) => {
    const at = Number(t.entry_at), list = (seen[t.side] ??= []);
    const w = clusterWindowAt(r.hours, istMinutes(at));
    const n = w ? list.filter((x) => x >= at - w.minutes * 60_000 && x <= at).length + 1 : 0;
    list.push(at);
    return w && n >= w.count && r.days.includes(lotDayAt(at)) ? w.lots : 0;
  });
}

/** The most common lots of the day's sales: what "one lot" was that day (a raised burst sale is not it). */
function usualLots(trades: readonly ReplayRow[]): number {
  const n = new Map<number, number>();
  for (const t of trades) n.set(t.lots, (n.get(t.lots) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]![0];
}

/**
 * One replayed day at 1 to 5 lots a sale. Null: no trade in it. `spot`: BTC now (else each sale's strike in its place);
 * `burst`: the sell burst rule to work the day with as well; `madeWith`: the one the replay itself was made with, whose
 * raised sales are read back at the day's own lots.
 */
export function replayDay(day: string, lev: LeverageByPrice, trades: readonly ReplayRow[], o: { spot?: number | null; burst?: ClusterLots | null; madeWith?: ClusterLots | null } = {}): LotDay | null {
  if (!trades.length) return null;
  const one = usualLots(trades), raisedThen = burstSales(trades, ruleOf(o.madeWith)), rule = ruleOf(o.burst), raisedLots = burstLots(trades, rule), raised = raisedLots.map((n) => n > 0);
  // What each contract has open: a sale on a contract already sold goes at that one's leverage.
  const onIt = new Map<string, { until: number; leverage: number }[]>();
  const each = trades.map((t, i) => {
    const from = Number(t.entry_at), until = Number(t.exit_at), k = `${t.side}|${t.strike}`;
    const held = (onIt.get(k) ?? []).filter((x) => x.until > from);
    const leverage = lev.on ? (held.length ? Math.min(...held.map((x) => x.leverage)) : leverageAtPrice(lev, t.entry)) : 200;
    onIt.set(k, [...held, { until, leverage }]);
    // In lots of the day's "one lot": a sale the replay's own burst raised is one.
    const base = raisedThen[i] && t.lots > one ? 1 : t.lots / one;
    return {
      from, until, base, burst: raisedLots[i]!,
      marginLot: fundsRequiredPerContract({ spot: o.spot && o.spot > 0 ? o.spot : t.strike, premium: t.entry, leverage }),
      netLot: t.net_inr / USDINR / t.lots,
    };
  });
  const at = (n: number, withBurst: boolean) => {
    const lots = (e: (typeof each)[number]) => (withBurst && e.burst > 0 ? Math.max(e.base * n, e.burst) : e.base * n);
    return {
      peak: busiest(each.map((e) => ({ from: e.from, until: e.until, usd: e.marginLot * lots(e) }))),
      net: each.reduce((t, e) => t + e.netLot * lots(e), 0),
    };
  };
  const ns = Array.from({ length: LOTS_UP_TO }, (_, i) => i + 1);
  const plain = ns.map((n) => at(n, false));
  const burst = rule ? ns.map((n) => at(n, true)) : null;
  return {
    day, trades: trades.length, lots: one,
    net1Usd: plain[0]!.net, peak1Usd: plain[0]!.peak.usd, peakAt: plain[0]!.peak.at, peakOpen: plain[0]!.peak.open,
    peaks: plain.map((x) => x.peak), nets: plain.map((x) => x.net),
    burst: burst ? { sales: raised.filter(Boolean).length, peaks: burst.map((x) => x.peak), nets: burst.map((x) => x.net) } : null,
  };
}
