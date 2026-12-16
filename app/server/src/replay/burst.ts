import { createHash } from 'node:crypto';
import { rows } from '../db/pool.js';
import { burstMoney } from '../trading/burst-buy.js';
import {
  BURST_MOVE_MIN, BURST_VOL_BASE_MIN, BurstCounter, blowFromOf, blowUpPct, burstExitAt, flowRising, keptBurstBuy, lateAt, legOnAccount, sizePctAt, sizedLots,
  moveTowardPct, pickBurstStrike, sessionContract, sessionEndOf, spotOf, volumeSurge,
  type BookRow, type BurstBuy, type BurstLeg, type BurstRuleNo, type FlowMinute,
} from '../strategy/burst-buy.js';
import type { ExitKind } from './real.js';

/**
 * Burst buys in the replay (owner, 15 Dec 2026: "add enable/disable replay for burst buy, full screen pakthala").
 *
 * The replay engine replays each account's sales; a burst buy is desk-wide -- it counts every account's stops and BTC
 * move exits -- so it is worked out here, after the replay, for a whole session day: the day's replayed closes of every
 * account, in time order, through the live counter (`BurstCounter`), and each trigger judged and bought with the live
 * rule code, in the live order: rule 1 before rule 2, rule 2 not where rule 1 bought the side; the flow, blown-up,
 * volume and 4-hour checks; the strike by delta; each exit row walked through the contract's bids with `burstExitAt`.
 *
 * As the live paper mode does it: bought at the offer when the trigger's minute is on the book (its first 10-second look,
 * or that minute on the 1-minute board before 30 Nov), sold at the bid. A live order's fill (a limit at the offer + 2%,
 * 30 s) is not modelled: every buy fills. Nothing is written: the screen asks for it and it is kept in memory.
 */

export type BurstHit = { at: number; side: 'CE' | 'PE'; by: ExitKind };
export type BurstAccount = { id: number; rule: BurstBuy | null; rule2?: BurstBuy | null };
export type BurstReplayDeps = {
  flow: (from: number, to: number) => Promise<FlowMinute[]>;
  book: (at: number) => Promise<BookRow[]>;
  quotes: (symbol: string, after: number, upTo: number) => Promise<{ at: number; bid: number | null; spot: number | null }[]>;
  now: () => number;
};
export type BurstReplayRow = {
  account: number; ruleNo: BurstRuleNo; side: 'CE' | 'PE'; triggerAt: number; buyAt: number; hits: number;
  flow: number; blow: number | null; move4h: number | null; vol: number | null;
  /** `open`: bought, its exit not reached yet (today, still trading). */
  status: 'bought' | 'open' | 'skipped'; skipWhy: string | null;
  symbol: string | null; strike: number | null; delta: number | null; leg: number | null; legs: number; lots: number;
  entry: number | null; exitAt: number | null; exit: number | null; exitWhy: string | null; netInr: number; chargesInr: number;
};

/** The closes a burst counts (as `BurstWatch.noteClose`): a stop, or a BTC move exit (fast or slow). */
export const countsForBurst = (by: ExitKind): boolean => by === 'sl' || by === 'btc-move' || by === 'slow-move';

type Exit = { at: number; bid: number; spot: number | null; why: string } | null;

/** One row's exit through the contract's bids from its buy: the first `burstExitAt`, or the last bid after the session's end. */
async function exitOf(d: BurstReplayDeps, symbol: string, leg: BurstLeg, entry: number, entryAt: number, endAt: number,
  memo: Map<string, Promise<{ at: number; bid: number | null; spot: number | null }[]>>, lateTrail: BurstBuy['lateTrail'] = null): Promise<Exit> {
  let qs = memo.get(symbol);
  if (!qs) { qs = d.quotes(symbol, entryAt, endAt + 60_000); memo.set(symbol, qs); }
  const xs = await qs;
  let peak = entry, latePeak: number | null = null;
  for (const q of xs) {
    if (q.bid === null) continue;
    peak = Math.max(peak, q.bid);
    // The late trail (`BurstBuy.lateTrail`), as the live watcher walks it.
    const late = lateAt(lateTrail, endAt, entryAt, q.at, q.bid, latePeak);
    if (late) latePeak = late.peak;
    const why = burstExitAt(leg, entry, entryAt, endAt, q.at, q.bid, peak, late);
    if (why) return { at: q.at, bid: q.bid, spot: q.spot, why };
  }
  if (d.now() >= endAt + 60_000) {
    const last = [...xs].reverse().find((q) => q.bid !== null);
    if (last) return { at: last.at, bid: last.bid!, spot: last.spot, why: 'end' };
  }
  return null;
}

/** A session day's burst buys from its replayed closes (every account's), per account and exit row, bought or skipped with why. */
export async function replayBurstDay(hits: readonly BurstHit[], accounts: readonly BurstAccount[], d: BurstReplayDeps): Promise<BurstReplayRow[]> {
  const counters = { 1: new BurstCounter(), 2: new BurstCounter() } as const;
  const triggers: { ruleNo: BurstRuleNo; side: 'CE' | 'PE'; at: number; hits: number; buyAt: number; n: number }[] = [];
  const closes = hits.filter((h) => countsForBurst(h.by)).sort((a, b) => a.at - b.at);
  for (const h of closes) {
    for (const no of [1, 2] as const) {
      const on = accounts.map((a) => (no === 1 ? a.rule : a.rule2)).filter((x): x is BurstBuy => !!x?.on);
      if (!on.length) continue;
      const r = counters[no].note(h.at, h.side, on[0]!);
      if (r.trigger) triggers.push({ ruleNo: no, side: h.side, at: h.at, hits: r.hits, buyAt: r.buyAt, n: triggers.length });
    }
  }
  // At the same buy minute rule 1 is bought first (live: rule 2 waits for rule 1's buy of the side).
  triggers.sort((a, b) => a.buyAt - b.buyAt || a.ruleNo - b.ruleNo || a.n - b.n);
  const out: BurstReplayRow[] = [];
  const memo = new Map<string, Promise<{ at: number; bid: number | null; spot: number | null }[]>>();
  for (const t of triggers) {
    const { side, buyAt, ruleNo } = t;
    const minutes = await d.flow(buyAt - BURST_VOL_BASE_MIN * 60_000, buyAt);
    const flow = flowRising(minutes, buyAt, side);
    const surged = volumeSurge(minutes, buyAt);
    const vol = surged === null ? null : Math.round(surged * 100) / 100;
    const book = await d.book(buyAt + 10_000);
    const contract = sessionContract(buyAt);
    const from = blowFromOf(contract);
    const blown = buyAt > from ? blowUpPct(await d.book(from + 10_000), book, side, contract) : null;
    const blow = blown === null ? null : Math.round(blown.pct * 10) / 10;
    const moved = moveTowardPct(spotOf(await d.book(buyAt - BURST_MOVE_MIN * 60_000 + 10_000)), spotOf(book), side);
    const move4h = moved === null ? null : Math.round(moved * 100) / 100;
    for (const a of accounts) {
      const own = ruleNo === 1 ? a.rule : a.rule2;
      if (!own?.on) continue;
      const s = keptBurstBuy(own);
      const legs = s.legs.map((l, i) => ({ l, i })).filter((x) => legOnAccount(x.l, a.id));
      if (!legs.length) continue;
      const base = {
        account: a.id, ruleNo, side, triggerAt: t.at, buyAt, hits: t.hits, flow, blow, move4h, vol,
        symbol: null, strike: null, delta: null, leg: null, legs: s.legs.length, lots: legs.reduce((n, x) => n + x.l.lots, 0),
        entry: null, exitAt: null, exit: null, exitWhy: null, netInr: 0, chargesInr: 0,
      };
      const skip = (why: string) => out.push({ ...base, status: 'skipped', skipWhy: why });
      if (ruleNo === 2 && a.rule && !s.alsoRule1) {
        const since = buyAt - keptBurstBuy(a.rule).rearmMin * 60_000;
        const first = out.filter((r) => r.account === a.id && r.ruleNo === 1 && r.side === side && r.status !== 'skipped' && r.triggerAt >= since).pop();
        if (first) { skip(`rule 1 bought ${side} on this account (trigger ${istClock(first.triggerAt)}): not bought twice`); continue; }
      }
      if (s.firstOnly) {
        const earlier = out.find((r) => r.account === a.id && r.ruleNo === ruleNo && r.side === side && r.triggerAt < t.at);
        if (earlier) { skip(`first burst a side only: rule ${ruleNo} already had a ${side} burst this session (trigger ${istClock(earlier.triggerAt)})`); continue; }
      }
      if (s.flowMax !== null && !(flow < s.flowMax)) { skip(`flow rising ${flow.toFixed(2)}, not under ${s.flowMax}`); continue; }
      const blowMax = s.blowMax ?? null;
      if (blowMax !== null && blown !== null && blown.pct > blowMax) { skip(`blown up: ${blown.symbol} (delta 0.14 at 07:00) up ${blown.pct.toFixed(0)}% since 07:00, over ${blowMax}%`); continue; }
      const volMax = s.volMax ?? null;
      if (volMax !== null && surged !== null && surged > volMax) { skip(`volume: ${surged.toFixed(2)}× its 4-hour normal in the last 15 minutes, over ${volMax}× (a blow-off)`); continue; }
      const moveMax = s.moveMax ?? null;
      if (moveMax !== null && moved !== null && moved > moveMax) { skip(`late: BTC already ${side === 'CE' ? 'up' : 'down'} ${moved.toFixed(2)}% in the last 4 hours, over ${moveMax}%`); continue; }
      const k = pickBurstStrike(book, side, contract, s.delta);
      if (!k) { skip(`no ${side} strike near delta ${s.delta} with an offer on the book`); continue; }
      const strike = Number(k.symbol.split('-')[2]);
      const entry = k.ask!, endAt = sessionEndOf(contract);
      const pct = sizePctAt(s, buyAt, endAt);   // lots by time of day, as on the desk
      for (const { l, i } of legs) {
        const lots = sizedLots(l.lots, pct);
        if (lots <= 0) { out.push({ ...base, status: 'skipped', skipWhy: `lots by time: ${pct}% of ${l.lots} lots at this time is none`, leg: i + 1, lots: 0 }); continue; }
        const x = await exitOf(d, k.symbol, l, entry, buyAt, endAt, memo, s.lateTrail ?? null);
        const m = x ? burstMoney(entry, x.bid, lots, k.spot, x.spot) : null;
        out.push({
          ...base, status: x ? 'bought' : 'open', skipWhy: null, symbol: k.symbol, strike, delta: k.delta, leg: i + 1, lots,
          entry, exitAt: x?.at ?? null, exit: x?.bid ?? null, exitWhy: x?.why ?? null, netInr: m?.net ?? 0, chargesInr: m?.charges ?? 0,
        });
      }
    }
  }
  return out;
}

const istClock = (ms: number) => new Date(ms + 19_800_000).toISOString().slice(11, 16);

const DAY_MS = 86_400_000;
/** The session day's span: 17:30 IST the day before (12:00 UTC) to 17:30 IST on the day. */
const spanOf = (day: string) => { const end = Date.parse(`${day}T12:00:00Z`); return { start: end - DAY_MS, end }; };

/**
 * The records a day's burst buys read, as the live desk reads them: the perp's minutes, and the option book -- the
 * 10-second one where the day has it (kept 30 days, from 30 Nov 2026), else the 1-minute board (`option_snapshots_1m`).
 */
export async function replayBurstDeps(day: string, now = () => Date.now()): Promise<BurstReplayDeps & { book10s: boolean }> {
  const { start, end } = spanOf(day);
  const ten = day >= '2026-11-30' && (await rows<{ x: number }>('SELECT 1 AS x FROM option_quotes_10s WHERE at >= $1 AND at < $2 LIMIT 1', [start + 13 * 3_600_000, end])).length > 0;
  const table = ten ? 'option_quotes_10s' : 'option_snapshots_1m';
  const books = new Map<number, Promise<BookRow[]>>();
  return {
    book10s: ten,
    now,
    flow: async (from, to) => (await rows<{ at: string; b: number | null; s: number | null }>(
      'SELECT at, buy_volume AS b, sell_volume AS s FROM trade_flow_1m WHERE at >= $1 AND at < $2 ORDER BY at', [from, to]))
      .map((r) => ({ at: Number(r.at), buy: Number(r.b ?? 0), sell: Number(r.s ?? 0) })),
    book: (at) => {
      let b = books.get(at);
      if (!b) {
        b = rows<BookRow>(
          `SELECT symbol, bid, ask, delta, spot, mark FROM ${table}
            WHERE at = (SELECT max(at) FROM ${table} WHERE at <= $1 AND at > $1 - 60000)`, [at])
          .then((r) => r.map((x) => ({ symbol: x.symbol, bid: x.bid, ask: x.ask, delta: x.delta, spot: x.spot, mark: x.mark ?? null })));
        books.set(at, b);
      }
      return b;
    },
    quotes: async (symbol, after, upTo) => (await rows<{ at: string; bid: number | null; spot: number | null }>(
      `SELECT at, bid, spot FROM ${table} WHERE symbol = $1 AND at > $2 AND at <= $3 ORDER BY at`, [symbol, after, upTo]))
      .map((x) => ({ at: Number(x.at), bid: x.bid, spot: x.spot })),
  };
}

/** Kept in memory: a day's answer for the same closes and the same settings is not worked out again. */
const kept = new Map<string, { rows: BurstReplayRow[]; book10s: boolean }>();
const KEEP_MAX = 500;
export function forgetBurstReplays(): void { kept.clear(); }

/** A day's burst buys, kept: by the day, its closes and the rules. A day not yet over is not kept. */
export async function burstOfDay(day: string, hits: readonly BurstHit[], accounts: readonly BurstAccount[], now = Date.now()): Promise<{ rows: BurstReplayRow[]; book10s: boolean }> {
  const key = createHash('sha256').update(JSON.stringify([day, hits.filter((h) => countsForBurst(h.by)).map((h) => [h.at, h.side]).sort(), accounts])).digest('hex');
  const hit = kept.get(key);
  if (hit) return hit;
  const deps = await replayBurstDeps(day, () => now);
  const r = { rows: await replayBurstDay(hits, accounts, deps), book10s: deps.book10s };
  if (now >= spanOf(day).end + 60_000) {
    if (kept.size >= KEEP_MAX) kept.delete(kept.keys().next().value!);
    kept.set(key, r);
  }
  return r;
}
