import { rows } from '../db/pool.js';
import { ledgerSchema } from '../ledger/ledger.js';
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
 * Real days: the net is the ledger's (the desk's figures as checked against Delta's wallet each night), less the burst
 * trades' part (`mtm_samples`: the day's last net less its sales alone, kept since 16 Dec 2026). The margin is worked out
 * trade by trade, at the price, BTC and leverage each was sold at, as Delta asks for it (`fundsRequiredPerContract`). Set
 * against Delta's own figure on 21 Dec 2026 (wallet less free: about $110, $108, $116, $112) it gave $109, $111, $115, $112.
 *
 * Replay days: the replay saved with the settings as they are now, else the newest saved one of that day (`old`). A
 * replayed trade keeps no leverage or BTC price: the account's leverage by price as it is now, a contract keeping its first
 * sale's while it is open (`saleLeverage`), and the strike in BTC's place -- 1 to 3% of it.
 *
 * Read-only. A finished day never changes, so it is worked out once and kept in memory.
 */
export type LotDay = {
  day: string;
  /** The day is not over: its margin so far counts, its money does not yet. */
  live: boolean;
  trades: number;
  /** The lots a sale had that day, on average: what the day's figures were divided by. */
  lots: number;
  net1Usd: number | null;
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
const expOf = (day: string) => `${day.slice(8, 10)}${day.slice(5, 7)}${day.slice(2, 4)}`;
/** Finished days worked out, by what they were asked for. A day read before it ended is never kept. */
const kept = new Map<string, LotDay | null>();
const KEEP_MAX = 4_000;
const keep = (key: string, v: LotDay | null) => { if (kept.size >= KEEP_MAX) kept.delete(kept.keys().next().value!); kept.set(key, v); };
export const resetLotDaysForTest = () => kept.clear();

type RealRow = { account: string; lots: number; leverage: number | null; spot: number | null; price: number | null; at: string | null; done: string | null };
/** The margin and trades of one session day, every account's: by the trades' expiry (their id), burst trades left out. */
async function realMargins(day: string, now: number): Promise<Map<number, Omit<LotDay, 'net1Usd'>>> {
  const end = endOf(day);
  const r = await rows<RealRow>(
    `SELECT broker_account_id AS account, abs((state->>'entrySize')::float) AS lots, (plan->>'leverage')::float AS leverage,
            coalesce((state->>'perpEntry')::float, (plan->'underlying'->>'entry')::float) AS spot, (state->>'entryAvgPrice')::float AS price,
            state->'fills'->0->>'ts' AS at, CASE WHEN phase = 'flat' AND jsonb_array_length(state->'fills') > 1 THEN state->'fills'->-1->>'ts' END AS done
       FROM trades
      WHERE updated_at >= $1 AND split_part(trade_id, '-', 4) = $2 AND broker_account_id IS NOT NULL
        AND coalesce(plan->>'origin', '') NOT IN ('burst', 'burst-sell') AND coalesce(plan->>'action', 'sell') = 'sell'
        AND (state->>'entrySize')::float <> 0 AND updated_at < $3`,
    // Sold after the last expiry at the earliest; written last at its close, or by a late settle that night.
    [end - 86_400_000, expOf(day), end + 86_400_000]);
  const by = new Map<number, { spans: Span[]; lots: number; trades: number }>();
  for (const x of r) {
    const lots = Number(x.lots), at = Number(x.at);
    if (!(lots > 0) || !(at > 0) || !(Number(x.spot) > 0) || !(Number(x.leverage) > 0)) continue;
    const id = Number(x.account);
    const a = by.get(id) ?? { spans: [], lots: 0, trades: 0 };
    by.set(id, a);
    a.trades++; a.lots += lots;
    // No close on record: held to the expiry, or -- today -- open still.
    a.spans.push({ from: at, until: x.done ? Number(x.done) : end, usd: fundsRequiredPerContract({ spot: Number(x.spot), premium: Number(x.price ?? 0), leverage: Number(x.leverage) }) * lots });
  }
  return new Map([...by].map(([id, a]) => {
    const lots = a.lots / a.trades, b = busiest(a.spans);
    return [id, { day, live: now < end, trades: a.trades, lots, peak1Usd: b.usd / lots, peakAt: b.at, peakOpen: b.open }];
  }));
}

/** Each day's net of the sales alone, in USD, as the ledger has it: account|day -> net. A day not checked yet has none. */
async function ledgerNets(from: string, to: string): Promise<Map<string, number>> {
  await ledgerSchema();
  const r = await rows<{ account: string; day: string; net: number | null; burst: number | null }>(
    `SELECT d.broker_account_id AS account, d.day, (d.desk->>'netUsd')::float AS net, m.net - m.sales_net AS burst
       FROM ledger_days d
       LEFT JOIN LATERAL (SELECT net, sales_net FROM mtm_samples m WHERE m.day = d.day AND m.broker_account_id = d.broker_account_id ORDER BY m.at DESC LIMIT 1) m ON true
      WHERE d.day >= $1 AND d.day <= $2`, [from, to]);
  const out = new Map<string, number>();
  for (const x of r) if (x.net !== null && Number.isFinite(Number(x.net))) out.set(`${x.account}|${x.day}`, Number(x.net) - Number(x.burst ?? 0));
  return out;
}

export async function realLotDays(days: readonly string[], accounts: readonly number[], now = Date.now()): Promise<Map<number, LotDay[]>> {
  const out = new Map<number, LotDay[]>(accounts.map((a) => [a, []]));
  if (!days.length) return out;
  const nets = await ledgerNets(days[0]!, days.at(-1)!);
  // A day at a time: a few dozen short reads by the index, never one long one on the desk's database.
  for (const day of days) {
    const need = accounts.some((a) => !kept.has(`real|${a}|${day}`));
    const got = need ? await realMargins(day, now) : null;
    for (const a of accounts) {
      const key = `real|${a}|${day}`;
      let d = kept.get(key) ?? null;
      if (!kept.has(key)) {
        const m = got!.get(a);
        const net = nets.get(`${a}|${day}`);
        d = m ? { ...m, net1Usd: m.live || net === undefined ? null : net / m.lots } : null;
        // Kept once the day is over and its money checked: the ledger's check runs that night.
        if (now >= endOf(day) + 86_400_000 && (d === null || d.net1Usd !== null)) keep(key, d);
      }
      if (d) out.get(a)!.push(d);
    }
  }
  return out;
}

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
  return { day, live: false, trades: trades.length, lots: each, net1Usd: net / USDINR / each, peak1Usd: b.usd / each, peakAt: b.at, peakOpen: b.open };
}
