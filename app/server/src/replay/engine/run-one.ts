import { rows, closePool } from '../../db/pool.js';
import { dayCacheStats, dayValueStats, marketRows } from './day-cache.js';
import { seriesRows } from './series.js';
import { USDINR } from '../../domain/score.js';
import { flowSkipWhy, volumeRatio, FLOW_FUNDING_MAX_AGE_MS, FLOW_LONG_MIN, type FlowReading } from '../../strategy/flow-skip.js';
import { wipeSkipWhy } from '../../strategy/wipe-skip.js';
import { ATM_IV_LOOKBACK_MS } from '../../market/atm-iv.js';
import { kindOfReplay } from '../store.js';
import { replayReason, type ReplaySkips } from '../skip-reasons.js';
import { envOf, replayOf, type AccountValue } from './setup.js';

/**
 * One account's one session day, replayed in a process of its own (the worker forks it): the engine reads its switches
 * from the environment when it loads, and a day's book can take a few GB, so each day starts clean and gives it all back.
 *
 * Asked over IPC ({ account, day, value }); answers over IPC ({ ok, trades, book, notes } or { ok: false, error }).
 * Reads the desk's database through DATABASE_URL -- the worker hands it the read-only account -- and writes nothing.
 *
 * The flow skip and the wipe-out skip, which the engine has no rule of its own for, are applied here with the live rule
 * code (`flowSkipWhy`, `wipeSkipWhy`) on the same records the live desk reads: funding (`perp_snapshots`), volume
 * (`trade_flow_1m`), ATM IV (`option_snapshots_1m`). The wipe-out skip needs the account's open trades on the side,
 * which only the replay itself knows: the day is replayed once without it, and again with it, reading the first pass's
 * open trades (as the 12 Dec study did).
 */

export type Job = { account: number; day: string; value: AccountValue; now: number };
export type OneTrade = {
  side: 'CE' | 'PE'; strike: number; lots: number; entryAt: number; entry: number; exitAt: number; exit: number;
  by: ReturnType<typeof kindOfReplay>; reason: string; netInr: number; chargesInr: number; method: string | null; tf: string | null;
};
/** `skips`: the day's signals not taken, by reason in the live screen's words, with how many were sold (`skip-reasons.ts`). */
export type Answer = { ok: true; trades: OneTrade[]; book: '10s' | '1m'; notes: string[]; ms: number; counts: Record<string, number>; skips: ReplaySkips } | { ok: false; error: string };

const DAY_MS = 86_400_000;
/** The session day's span: 17:30 IST the day before (12:00 UTC) to 17:30 IST on the day. */
export function sessionSpan(day: string): { start: number; end: number } {
  const end = Date.parse(`${day}T12:00:00Z`);
  return { start: end - DAY_MS, end };
}
const istMinOf = (t: number) => Math.floor(((((t + 19_800_000) % DAY_MS) + DAY_MS) % DAY_MS) / 60_000);

/** The 10-second book, from 30 Nov 2026 (kept 30 days, 90 from 28 Dec 2026): a day before it, or past it, plays on the 1-minute board. */
async function hasTenSecond(day: string): Promise<boolean> {
  if (day < '2026-11-30') return false;
  const { start, end } = sessionSpan(day);
  const r = await rows<{ x: number }>('SELECT 1 AS x FROM option_quotes_10s WHERE at >= $1 AND at < $2 LIMIT 1', [start + 13 * 3_600_000, end]);
  return r.length > 0;
}

/** The day's records the two skips read, each once: funding, minute volume, ATM IV by minute. */
async function readings(day: string) {
  const { start, end } = sessionSpan(day);
  const from = start - FLOW_LONG_MIN * 60_000 - 60_000;
  const [fund, vol, iv] = await Promise.all([
    marketRows<{ at: string; f: number }>('SELECT at, funding_rate AS f FROM perp_snapshots WHERE at >= $1 AND at <= $2 AND funding_rate IS NOT NULL ORDER BY at', [from - FLOW_FUNDING_MAX_AGE_MS, end], end),
    marketRows<{ at: string; v: number }>('SELECT at, buy_volume + sell_volume AS v FROM trade_flow_1m WHERE at >= $1 AND at < $2 ORDER BY at', [from, end], end),
    // The kept series where every day it needs is done (series.ts), else the statement itself.
    seriesRows('atm_iv_1m', from - ATM_IV_LOOKBACK_MS, end, false).then((kept): Promise<{ at: string | number; iv: number }[]> | { at: string | number; iv: number }[] => kept?.map((x) => ({ at: x.at, iv: x.v })) ?? marketRows<{ at: string | number; iv: number }>(
      `SELECT DISTINCT ON (at) at, mark_iv AS iv FROM option_snapshots_1m
        WHERE at >= $1 AND at <= $2 AND cp = 'C' AND mark_iv > 0 AND delta BETWEEN 0.35 AND 0.65 ORDER BY at, abs(delta - 0.5)`, [from - ATM_IV_LOOKBACK_MS, end], end)),
  ]);
  const funding = fund.map((r) => ({ at: Number(r.at), f: Number(r.f) }));
  const bars = vol.map((r) => ({ at: Number(r.at), volume: Number(r.v) }));
  const ivs = iv.map((r) => ({ at: Number(r.at), iv: Number(r.iv) }));
  const lastAtOrBefore = <T extends { at: number }>(xs: readonly T[], t: number): T | null => {
    let lo = 0, hi = xs.length - 1, k = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (xs[m]!.at <= t) { k = m; lo = m + 1; } else hi = m - 1; }
    return k >= 0 ? xs[k]! : null;
  };
  const flowMemo = new Map<number, FlowReading>();
  /** What the live `flowReading` would have read at that moment. */
  const flowAt = (t: number): FlowReading => {
    const minute = Math.floor(t / 60_000) * 60_000;
    const hit = flowMemo.get(minute); if (hit) return hit;
    const fr = lastAtOrBefore(funding, t);
    const fresh = fr !== null && t - fr.at <= FLOW_FUNDING_MAX_AGE_MS;
    const vr = volumeRatio(bars.filter((b) => b.at >= minute - FLOW_LONG_MIN * 60_000 && b.at < minute), minute);
    const r: FlowReading = { funding: fresh ? fr!.f * 100 : null, fundingAt: fresh ? fr!.at : null, volRatio: vr.ratio, shortBars: vr.shortBars, longBars: vr.longBars };
    flowMemo.set(minute, r); return r;
  };
  /** As `atmIvAt`: the newest minute at or before the moment's minute, no more than ten minutes back. */
  const ivAt = (t: number): number | null => {
    const minute = Math.floor(t / 60_000) * 60_000;
    const x = lastAtOrBefore(ivs, minute + 59_999);
    return x && x.at > minute + 59_999 - ATM_IV_LOOKBACK_MS && x.iv > 0 ? x.iv : null;
  };
  return { flowAt, ivAt };
}

async function run(job: Job): Promise<Answer> {
  const t0 = Date.now();
  const q10 = await hasTenSecond(job.day);
  Object.assign(process.env, envOf(job.value, q10));
  // Loaded only now: the engine reads its switches when it loads.
  const eng = await import('./replay.js');
  const bt = await import('./backtest.js');
  const r = replayOf(job.value, job.account, job.day, job.now, eng.DIST_CATS);
  const { flowAt, ivAt } = await readings(job.day);
  const zx = r.rule.rule;
  eng.setStudyRule(zx as never); eng.setStudyOnlyLower(false); bt.setStudyStopLimit(1.15);
  const counts: Record<string, number> = { flowSkip: 0, wipeSkip: 0 };
  const flowBlock = (at: number, side: 'CE' | 'PE') => { const b = r.flow.on && flowSkipWhy(r.flow, side, flowAt(at), istMinOf(at)) !== null; if (b) { counts.flowSkip!++; bt.noteSkip('flow-skip'); } return b; };
  // Every signal the day's strategies did not take, by reason (the last pass's): the session day's own, not the warm-up's.
  const span = sessionSpan(job.day);
  let byReason: ReplaySkips['byReason'] = {};
  type Kept = { key: string; day: string; t: import('./backtest.js').BtTrade; slow: boolean };
  const pass = async (block: (at: number, side: 'CE' | 'PE') => boolean): Promise<Kept[]> => {
    const kept: Kept[] = [];
    eng.studyMvSkipHits.n = 0; eng.studySlowHits.n = 0; eng.studyLevelHits.n = 0; eng.studyLevelHits.moved = 0; eng.studyNsHits.trend = 0; eng.studyDskipStats.n = 0;
    eng.keepReplayTrades(kept);
    eng.setReplayBlock((_key, at, side) => block(at, side));
    byReason = {};
    bt.setSkipSink((at, why, note) => { if (at >= span.start && at < span.end) { const k = replayReason(why, note); byReason[k] = (byReason[k] ?? 0) + 1; } });
    try {
      await eng.runReplay({ settings: r.settings, snapshot: r.snapshot, now: job.now, skipSchema: true });
    } finally { eng.keepReplayTrades(null); eng.setReplayBlock(null); bt.setSkipSink(null); }
    return kept;
  };
  let kept = await pass(flowBlock);
  if (r.wipe.on) {
    const first = kept.map((k) => ({ side: k.t.cp === 'C' ? 'CE' as const : 'PE' as const, a: k.t.entryAt, b: k.t.exitAt }));
    const openOn = (at: number, side: 'CE' | 'PE') => first.reduce((n, x) => n + (x.side === side && x.a <= at && at < x.b ? 1 : 0), 0);
    const wipeBlock = (at: number, side: 'CE' | 'PE') => {
      const m = istMinOf(at);
      const reading = { openOnSide: openOn(at, side), volRatio: flowAt(at).volRatio, ivNow: ivAt(at), ivBefore: ivAt(at - r.wipe.ivMinutes * 60_000) };
      const b = wipeSkipWhy(r.wipe, side, reading, m) !== null; if (b) { counts.wipeSkip!++; bt.noteSkip('wipe-skip'); } return b;
    };
    counts.flowSkip = 0;
    kept = await pass((at, side) => flowBlock(at, side) || wipeBlock(at, side));
    r.notes.push('wipe-out skip: replayed in two passes (open trades read from the first)');
  }
  const trades: OneTrade[] = kept.filter((k) => k.day === job.day).map(({ t, slow }) => {
    const sg = t.signal as unknown as { method?: string; tf?: string | number; mode?: string } | null;
    const raw = slow ? 'btc-move-slow' : t.by;
    return {
      side: t.cp === 'C' ? 'CE' : 'PE', strike: t.strike, lots: t.lots, entryAt: t.entryAt, entry: t.entry, exitAt: t.exitAt, exit: t.exit,
      by: kindOfReplay(raw), reason: raw, netInr: Math.round(t.netUsd * USDINR * 100) / 100, chargesInr: Math.round(t.chargesUsd * USDINR * 100) / 100,
      method: sg?.method ?? null, tf: sg ? (sg.mode === 'mtf' ? 'all' : String(sg.tf ?? '')) || null : null,
    };
  });
  // The engine's own rules, how often each held a sale back or closed one (the last pass).
  // The day cache's reads (day-cache.ts): served from a file, read and kept, read live.
  Object.assign(counts, { cacheHit: dayCacheStats.hit, cacheMiss: dayCacheStats.miss, cacheLive: dayCacheStats.live, cacheFailed: dayCacheStats.failed, cacheBoardHit: dayValueStats.hit, cacheBoardKept: dayValueStats.kept });
  Object.assign(counts, { moveExitOiSkip: eng.studyMvSkipHits.n, slowExit: eng.studySlowHits.n, trendGuard: eng.studyNsHits.trend, distanceSkip: eng.studyDskipStats.n, btcLevel: eng.studyLevelHits.n, btcLevelMoved: eng.studyLevelHits.moved });
  const skips: ReplaySkips = { taken: trades.length, swaps: trades.filter((t) => t.reason === 'swap-cap' || t.reason === 'swap-every').length, byReason };
  return { ok: true, trades, book: q10 ? '10s' : '1m', notes: r.notes, ms: Date.now() - t0, counts, skips };
}

// Forked by the worker: one job in, one answer out, then gone.
if (process.send) {
  process.once('message', (job: Job) => {
    run(job)
      .catch((e: unknown): Answer => ({ ok: false, error: e instanceof Error ? e.message : String(e) }))
      .then(async (a) => { await closePool().catch(() => {}); process.send!(a, () => process.exit(0)); });
  });
}
