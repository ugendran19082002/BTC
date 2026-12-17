import { createHash } from 'node:crypto';
import { rows } from '../db/pool.js';
import { USDINR } from '../domain/score.js';
import { BurstCounter, burstCheckFail, sessionEndOf, sizePctAt, sizedLots, type BurstBuy, type BurstRuleNo } from '../strategy/burst-buy.js';
import { keptBurstSell, pickSell, sellDeltaWords, sellExitAt, sellLiquidation, sellSideOf, sellStopAt, type BurstSell } from '../strategy/burst-sell.js';
import { measureBurst } from '../trading/burst-buy.js';
import { burstSellMoney } from '../trading/burst-sell.js';
import { initialMarginPerContract } from '../trading/margin.js';
import { countsForBurst, replayBurstDeps, type BurstHit, type BurstReplayDeps } from './burst.js';

/**
 * Burst sells in the replay (owner, 17 Dec 2026: "replay screen add sell burst enable button"): a session day's burst sales
 * worked out from the replayed closes of every account, as the paper desk makes them (`trading/burst-sell.ts`) -- the burst
 * buy's rules' hits, windows and checks, the first to pass sold, that side again only after the re-arm; the other side's
 * deep option at the bid; walked through its offers with `sellExitAt`, the lowest so far kept for the stop.
 *
 * The setting is the one kept now, whether or not it is switched on: the Replay screen's own switch asks for it. Nothing is
 * written. The offer of each look is the book's (10-second, or the 1-minute board before 30 Nov); depth is not modelled.
 */
export type SellReplayDeps = Pick<BurstReplayDeps, 'flow' | 'book' | 'now'> & {
  /** A contract's offers since `after` (exclusive), oldest first. */
  offers: (symbol: string, after: number, upTo: number) => Promise<{ at: number; ask: number | null; spot: number | null }[]>;
};
/** One account's sale; or, with no account, a burst not sold and why. */
export type BurstSellReplayRow = {
  account: number | null; ruleNo: BurstRuleNo; burst: 'CE' | 'PE'; side: 'CE' | 'PE'; triggerAt: number; sellAt: number; hits: number;
  flow: number; blow: number | null; move4h: number | null; vol: number | null;
  /** `open`: sold, not bought back yet (today, still trading). */
  status: 'sold' | 'open' | 'skipped'; skipWhy: string | null;
  strike: number | null; delta: number | null; lots: number; leverage: number; marginInr: number;
  entry: number | null; exitAt: number | null; exit: number | null; exitWhy: string | null; netInr: number; chargesInr: number;
};

export async function replayBurstSellDay(hits: readonly BurstHit[], setting: BurstSell, rules: Record<BurstRuleNo, BurstBuy>, accounts: readonly number[], d: SellReplayDeps): Promise<BurstSellReplayRow[]> {
  const s = keptBurstSell(setting);
  const following: BurstRuleNo[] = s.bursts === 'both' ? [1, 2] : [s.bursts];
  const counters = { 1: new BurstCounter(), 2: new BurstCounter() } as const;
  const triggers: { ruleNo: BurstRuleNo; burst: 'CE' | 'PE'; at: number; hits: number; sellAt: number }[] = [];
  for (const h of hits.filter((x) => countsForBurst(x.by)).sort((a, b) => a.at - b.at)) {
    for (const no of following) {
      const { hits: need, windowMin, rearmMin } = rules[no];
      const r = counters[no].note(h.at, h.side, { hits: need, windowMin, rearmMin, lastEntry: s.lastEntry, firstEntry: s.firstEntry ?? null });
      if (r.trigger) triggers.push({ ruleNo: no, burst: h.side, at: h.at, hits: r.hits, sellAt: r.buyAt });
    }
  }
  // In the order the desk judges them: by the minute, rule 1 a second before rule 2.
  triggers.sort((a, b) => a.sellAt - b.sellAt || a.ruleNo - b.ruleNo || a.at - b.at);
  const out: BurstSellReplayRow[] = [];
  for (const t of triggers) {
    const { burst, sellAt, ruleNo } = t;
    // This burst sold already: nothing more, and no record of it.
    if (out.some((r) => r.status !== 'skipped' && r.burst === burst && r.triggerAt >= t.at - s.rearmMin * 60_000 && r.triggerAt <= t.at)) continue;
    const m = await measureBurst(d, burst, sellAt);
    const side = sellSideOf(burst);
    const base = {
      ruleNo, burst, side, triggerAt: t.at, sellAt, hits: t.hits, flow: m.flow, blow: m.blow, move4h: m.move4h, vol: m.vol, leverage: s.leverage,
      strike: null, delta: null, lots: 0, marginInr: 0, entry: null, exitAt: null, exit: null, exitWhy: null, netInr: 0, chargesInr: 0,
    };
    const skip = (skipWhy: string) => { out.push({ ...base, account: null, status: 'skipped', skipWhy }); };
    const failed = burstCheckFail(rules[ruleNo], { side: burst, flow: m.flow, blown: m.blown, surged: m.surged, moved: m.moved });
    if (failed) { skip(failed); continue; }
    const k = pickSell(m.book, side, m.contract, s);
    if (!k) { skip(`no ${side} strike near ${sellDeltaWords(s)} with a bid on the book`); continue; }
    if (k.spot === null || !(k.spot > 0)) { skip('no BTC price with the book: the close-out cannot be worked out'); continue; }
    const entry = k.bid!, liq = sellLiquidation(entry, k.spot, s.leverage), endAt = sessionEndOf(m.contract);
    if (k.ask! >= sellStopAt(s, entry, liq, entry)) { skip(`the offer ${k.ask} is already at the stop for a sale at ${entry}`); continue; }
    const pct = sizePctAt(s, sellAt, endAt), lots = sizedLots(s.lots, pct);
    if (lots <= 0) { skip(`lots by time: ${pct}% of ${s.lots} lots at this time is none`); continue; }
    const on = accounts.filter((id) => !s.accounts || s.accounts.includes(id));
    if (!on.length) { skip('no account to sell on is running'); continue; }
    const x = await exitOf(d, k.symbol, s, entry, liq, sellAt, endAt);
    const money = x ? burstSellMoney(entry, x.ask, lots, k.spot, x.spot) : null;
    const marginInr = initialMarginPerContract({ spot: k.spot, premium: entry, leverage: s.leverage }) * lots * USDINR;
    for (const account of on) {
      out.push({
        ...base, account, status: x ? 'sold' : 'open', skipWhy: null, strike: Number(k.symbol.split('-')[2]), delta: k.delta, lots, marginInr, entry,
        exitAt: x?.at ?? null, exit: x?.ask ?? null, exitWhy: x?.why ?? null, netInr: money?.net ?? 0, chargesInr: money?.charges ?? 0,
      });
    }
  }
  return out;
}

/** Where a sale is bought back: the first `sellExitAt` through its offers, or its last offer once the session is over. */
async function exitOf(d: SellReplayDeps, symbol: string, s: BurstSell, entry: number, liq: number | null, sellAt: number, endAt: number) {
  const qs = (await d.offers(symbol, sellAt + 10_000, endAt + 60_000)).filter((q): q is { at: number; ask: number; spot: number | null } => q.ask !== null && q.ask > 0);
  let low = entry;
  for (const q of qs) {
    const why = sellExitAt(s, entry, liq, low, q.ask, q.at, endAt);
    if (why) return { ...q, why: why as string };
    low = Math.min(low, q.ask);
  }
  const last = qs[qs.length - 1];
  return last && d.now() >= endAt + 60_000 ? { ...last, why: 'end' } : null;
}

/** Kept in memory, as the burst buys are: a finished day with the same closes and the same settings is not worked out again. */
const kept = new Map<string, { rows: BurstSellReplayRow[]; book10s: boolean }>();
const KEEP_MAX = 500;
export async function burstSellOfDay(day: string, hits: readonly BurstHit[], setting: BurstSell, rules: Record<BurstRuleNo, BurstBuy>, accounts: readonly number[], now = Date.now()): Promise<{ rows: BurstSellReplayRow[]; book10s: boolean }> {
  const own = { ...keptBurstSell(setting), on: true };
  const key = createHash('sha256').update(JSON.stringify([day, hits.filter((h) => countsForBurst(h.by)).map((h) => [h.at, h.side]).sort(), own, rules, accounts])).digest('hex');
  const hit = kept.get(key);
  if (hit) return hit;
  const deps = await replayBurstDeps(day, () => now);
  const table = deps.book10s ? 'option_quotes_10s' : 'option_snapshots_1m';
  const r = {
    book10s: deps.book10s,
    rows: await replayBurstSellDay(hits, own, rules, accounts, {
      flow: deps.flow, book: deps.book, now: deps.now,
      offers: async (symbol, after, upTo) => (await rows<{ at: string; ask: number | null; spot: number | null }>(
        `SELECT at, ask, spot FROM ${table} WHERE symbol = $1 AND at > $2 AND at <= $3 ORDER BY at`, [symbol, after, upTo])).map((x) => ({ at: Number(x.at), ask: x.ask, spot: x.spot })),
    }),
  };
  if (now >= Date.parse(`${day}T12:00:00Z`) + 60_000) {
    if (kept.size >= KEEP_MAX) kept.delete(kept.keys().next().value!);
    kept.set(key, r);
  }
  return r;
}

/** The money of some rows: net, loss, the bursts sold and the sales (one an account), how many won, still open, bursts skipped. */
export function burstSellSum(xs: readonly BurstSellReplayRow[]) {
  const got = xs.filter((x) => x.status !== 'skipped');
  const key = (x: BurstSellReplayRow) => `${x.burst}|${x.triggerAt}`;
  return {
    net: got.reduce((n, x) => n + x.netInr, 0), loss: got.reduce((n, x) => n + Math.min(0, x.netInr), 0), bursts: new Set(got.map(key)).size, sales: got.length,
    wins: got.filter((x) => x.netInr > 0).length, open: got.filter((x) => x.status === 'open').length, skipped: xs.length - got.length,
  };
}
