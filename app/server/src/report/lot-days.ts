import { rows } from '../db/pool.js';
import { fundsRequiredPerContract } from '../trading/margin.js';
import { leverageAtPrice, type LeverageByPrice } from '../strategy/leverage-price.js';
import { replaySchema } from '../replay/store.js';
import { USDINR } from '../domain/score.js';
import { istDate } from '../strategy/schedule.js';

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
};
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
    const lev = leverageOf(a);
    const key = `replay|${a}|${day}|${p.hash}|${p.replayedAt}|${JSON.stringify(lev)}`;
    if (!kept.has(key)) keep(key, replayDay(day, lev, await rows<ReplayRow>(
      `SELECT side, strike, lots, entry_at, exit_at, entry, net_inr FROM replay_trades WHERE broker_account_id = $1 AND day = $2 AND settings_hash = $3 ORDER BY entry_at, n`, [a, day, p.hash])));
    const d = kept.get(key);
    if (d) out.get(a)!.push(p.old ? { ...d, old: true } : d);
  }
  return out;
}

export type ReplayRow = { side: string; strike: number; lots: number; entry_at: string | number; exit_at: string | number; entry: number; net_inr: number };
/** One replayed day at one lot a sale. Null: no trade in it. */
export function replayDay(day: string, lev: LeverageByPrice, trades: readonly ReplayRow[]): LotDay | null {
  if (!trades.length) return null;
  let lots = 0, net = 0;
  const spans: Span[] = [];
  // What each contract has open: a sale on a contract already sold goes at that one's leverage.
  const onIt = new Map<string, { until: number; leverage: number }[]>();
  for (const t of trades) {
    const from = Number(t.entry_at), until = Number(t.exit_at), k = `${t.side}|${t.strike}`;
    const held = (onIt.get(k) ?? []).filter((x) => x.until > from);
    const leverage = lev.on ? (held.length ? Math.min(...held.map((x) => x.leverage)) : leverageAtPrice(lev, t.entry)) : 200;
    onIt.set(k, [...held, { until, leverage }]);
    lots += t.lots; net += t.net_inr;
    spans.push({ from, until, usd: fundsRequiredPerContract({ spot: t.strike, premium: t.entry, leverage }) * t.lots });
  }
  const each = lots / trades.length, b = busiest(spans);
  return { day, trades: trades.length, lots: each, net1Usd: net / USDINR / each, peak1Usd: b.usd / each, peakAt: b.at, peakOpen: b.open };
}
