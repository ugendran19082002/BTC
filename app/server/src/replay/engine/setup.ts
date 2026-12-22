import { DISTANCE_SKIP_KEY, parseDistanceSkip } from '../../strategy/distance-skip.js';
import { DEFAULT_CONFIG, GLOBAL_MAX_OPEN_KEY, SIDE_MAX_KEYS, STRIKE_MAX_KEY, STRIKE_FIXED_KEY, STRIKE_FULL_KEY, CAP_SWAP_KEY, SIGNAL_SWAP_KEY, MOMENTUM_GUARD_KEY,
  capSwapOf, signalSwapOf, globalMaxOpenOf, REENTRY_KEY, reentryOf, sideMaxOf, strikeMaxOf, strikeFixedOf, strikeFullOf, strikeCapOf, momentumGuardOf, type Strategy } from '../../strategy/types.js';
import { SESSION_LOSS_KEY, parseSessionLoss } from '../../trading/session-loss.js';
import { MOVE_EXIT_KEY, parseMoveExit } from '../../trading/move-exit.js';
import { TREND_GUARD_KEY, parseTrendGuard } from '../../strategy/trend-guard.js';
import { WEEKEND_DELTA_KEY, parseWeekendDelta } from '../../strategy/weekend-delta.js';
import { LOT_DAYS, WEEKDAY_LOTS_KEY, parseWeekdayLots, weekdayLotsOn } from '../../strategy/weekday-lots.js';
import { FLOW_SKIP_KEY, parseFlowSkip, type FlowSkip } from '../../strategy/flow-skip.js';
import { LEVERAGE_PRICE_KEY, parseLeveragePrice } from '../../strategy/leverage-price.js';
import { WIPE_SKIP_KEY, parseWipeSkip, type WipeSkip } from '../../strategy/wipe-skip.js';
import { BTC_LEVEL_DELTA_KEY, parseBtcLevelDelta } from '../../strategy/btc-level-delta.js';
import { CLUSTER_LOTS_KEY, parseClusterLots } from '../../strategy/cluster-lots.js';
// Types only: the engine reads its switches when it loads, so it is loaded after they are set (run-one.ts), never by this file.
import type { DistanceCat, ReplayAccount, ReplaySettings, ReplaySnapshot } from './replay.js';

/**
 * One account's saved settings (`replay_settings.value`, plan.ts `settingsOfAccount`) made into what the replay engine
 * runs (owner, 15 Dec 2026: "full complete best practice"): nothing typed in by hand per run, as the study scripts did.
 *
 * Read the same way the live desk reads them -- the same parsers (`parseMoveExit`, `parseDistanceSkip`, ...) -- so a
 * setting the desk would refuse falls back to the same default here. The engine's own rules cover most of the desk;
 * the few it has as switches (the trend guard, the move exit's OI skip and slow test) are set from the settings
 * (`envOf`), and the two it has no rule for -- the flow skip and the wipe-out skip -- the worker applies from the live
 * rule code itself (run-one.ts). What it cannot replay is said in `notes`, and the day's replay carries them.
 */

/** A saved account value: its settings (base key -> value as the settings table holds it, parsed) and strategies. */
export type AccountValue = {
  settings: Record<string, unknown>;
  strategies: Record<string, { enabled: boolean | null; config: Record<string, unknown> | null }>;
};

/** A setting as the desk's parsers want it: the text the settings table holds. */
export function rawOf(v: AccountValue, key: string): string | null {
  const x = v.settings[key];
  if (x === undefined || x === null) return null;
  return typeof x === 'string' ? x : JSON.stringify(x);
}

/** Saturday or Sunday in IST for a session day (`YYYY-MM-DD`, the day the session ends on). */
export const isWeekendDay = (day: string): boolean => { const d = new Date(`${day}T12:00:00Z`).getUTCDay(); return d === 0 || d === 6; };

/** The account's strategies the replay trades: switched on, signal-triggered, selling. */
export function strategiesOf(v: AccountValue, account: number): Strategy[] {
  return Object.entries(v.strategies)
    .map(([id, s]) => ({ id, name: String((s as { name?: unknown }).name ?? id), enabled: s.enabled === true, config: { ...DEFAULT_CONFIG, ...(s.config ?? {}) }, accountId: account } as unknown as Strategy))
    .filter((s) => s.enabled && s.config.trigger === 'signal' && !!s.config.signal && (s.config.signal as { action?: string }).action !== 'buy')
    .sort((a, b) => String(a.id).localeCompare(String(b.id), 'en', { numeric: true }));
}

/** The distance rule's two categories (zone, near and falling), as the live rule decides them over minute distances. */
export type RuleX = { now: number; hourAgo: number | null; at07: number | null; t: number };
export type DistanceRule = { ref: number; zoneDelta: number | null; fallDelta: number | null; rule: ((x: RuleX) => 'c1' | 'c2' | 'c5') | null };
export function distanceRuleOf(v: AccountValue): DistanceRule {
  let dd: { on?: boolean; ref?: number; zoneLo?: number; zoneHi?: number; near?: number; fall?: number; zoneDelta?: number; fallDelta?: number } = {};
  try { dd = JSON.parse(rawOf(v, 'signal_distance_delta') ?? '{}') ?? {}; } catch { dd = {}; }
  if (!dd.on || typeof dd.ref !== 'number') return { ref: 0.14, zoneDelta: null, fallDelta: null, rule: null };
  const zLo = dd.zoneLo ?? 0.5, zHi = dd.zoneHi ?? 0.8, near = dd.near ?? 1.1, fall = dd.fall ?? 0.1;
  return {
    ref: dd.ref, zoneDelta: dd.zoneDelta ?? null, fallDelta: dd.fallDelta ?? null,
    rule: (x) => (x.now >= zLo && x.now < zHi ? 'c1' : x.now < near && x.hourAgo !== null && x.hourAgo - x.now >= fall - 1e-9 ? 'c2' : 'c5'),
  };
}

/** One account as the engine takes it, for one session day (the weekend delta is a day's own). */
export function accountOf(v: AccountValue, account: number, day: string, strategies: readonly Strategy[], notes: string[]): ReplayAccount {
  const setting = (k: string) => rawOf(v, k);
  const max = globalMaxOpenOf(setting(GLOBAL_MAX_OPEN_KEY)); const fixed = strikeFixedOf(setting(STRIKE_FIXED_KEY));
  const st = strategies[0]?.config;
  const sess = parseSessionLoss(setting(SESSION_LOSS_KEY)); const s0 = sess.on ? sess.sessions[0] ?? null : null;
  if (sess.on && sess.sessions.length > 1) notes.push('session loss: only the first session is replayed');
  const mvRaw = setting(MOVE_EXIT_KEY); const mv = parseMoveExit(mvRaw);
  let sessions: unknown;
  try { sessions = (JSON.parse(mvRaw ?? '{}') as { sessions?: unknown }).sessions ?? undefined; } catch { sessions = undefined; }
  const ev = signalSwapOf(setting(SIGNAL_SWAP_KEY)), cp = capSwapOf(setting(CAP_SWAP_KEY));
  let delta = { start: st?.delta?.max ?? 0.13, steps: (st?.strikeBlocks ?? []).filter((b) => b.delta).map((b) => ({ at: b.at, value: b.delta!.max })) };
  const wk = parseWeekendDelta(setting(WEEKEND_DELTA_KEY));
  if (wk.on && isWeekendDay(day)) delta = { start: wk.am, steps: [{ at: '13:00', value: wk.pm }] };
  // The BTC-level delta (replayed since 15 Dec 2026): on, the engine reads the live rule's pick; on a weekend day where the
  // weekend delta is on, that one wins, as live (runner.ts), so the table is not read. Off: never read.
  const lvl = parseBtcLevelDelta(setting(BTC_LEVEL_DELTA_KEY));
  const level = lvl.on && !(wk.on && isWeekendDay(day)) ? lvl : null;
  if (lvl.on && !level) notes.push('BTC-level delta is on but the weekend delta wins on this day, as live');
  // Two live rules the engine has no model of (15 Dec 2026 cross-check): said on the day while on, never silently left out.
  const re = reentryOf(setting(REENTRY_KEY));
  if (re.sl.on || re.tgt.on) notes.push(`re-entry after ${[re.sl.on ? 'SL' : '', re.tgt.on ? 'target' : ''].filter(Boolean).join(' and ')} is on: not replayed`);
  if (setting('daily_loss_limit_on') !== null && setting('daily_loss_limit_on') !== '0') notes.push('the daily loss limit is on: not replayed');
  // The replay takes the target, stop, minimum premium and delta of the account's first strategy for all of them.
  const differ = (f: (c: Record<string, unknown>) => unknown) => new Set(strategies.map((s) => JSON.stringify(f(s.config as unknown as Record<string, unknown>) ?? null))).size > 1;
  if (strategies.length > 1 && (differ((c) => c.takeProfitPct) || differ((c) => c.stopLossPct) || differ((c) => c.targetSteps) || differ((c) => c.stopSteps)
    || differ((c) => c.minPremiumUsd) || differ((c) => (c.delta as { max?: unknown } | undefined)?.max) || differ((c) => c.strikeBlocks))) {
    notes.push('the strategies differ in target, stop, minimum premium or delta: the first strategy\'s are replayed for all');
  }
  return {
    id: account, name: String(account), on: true, maxOpen: max,
    cePct: sideMaxOf(setting(SIDE_MAX_KEYS.CE)), pePct: sideMaxOf(setting(SIDE_MAX_KEYS.PE)),
    strikeMax: Math.min(48, fixed ?? strikeCapOf(max, strikeMaxOf(setting(STRIKE_MAX_KEY))) ?? 48), strikeFull: strikeFullOf(setting(STRIKE_FULL_KEY)),
    delta, level,
    everySwap: { on: ev.on, pct: ev.pct, perMin: ev.perMin }, capSwap: { on: cp.on, pct: cp.pct, perMin: cp.perMin },
    session: s0 ? { from: s0.from, to: s0.to, limit: s0.limit, unit: s0.unit } : null, soft: sess.on ? sess.soft ?? null : null,
    dskip: parseDistanceSkip(setting(DISTANCE_SKIP_KEY)), guard: momentumGuardOf(setting(MOMENTUM_GUARD_KEY)),
    moveExit: { ...mv, sessions, on: mv.on, pct: mv.pct, minutes: mv.minutes, nearPct: mv.nearPct, from: mv.from ?? null, to: mv.to ?? null, src: 'vwap' },
    leverage: parseLeveragePrice(setting(LEVERAGE_PRICE_KEY)),
    clusterLots: parseClusterLots(setting(CLUSTER_LOTS_KEY)),
  } as unknown as ReplayAccount;
}

/** The run the engine takes for one account and one session day. */
export function replayOf(v: AccountValue, account: number, day: string, now: number, distCats: readonly { key: string }[]): {
  settings: ReplaySettings; snapshot: ReplaySnapshot; rule: DistanceRule; flow: FlowSkip; wipe: WipeSkip; notes: string[];
} {
  const notes: string[] = [];
  // The day's own lots where the weekday lots are on (21 Dec 2026), as the runner sells them; the session limit is worked
  // out from the strategies' lots (`sessionFor`), so it follows, as live.
  const dayLots = weekdayLotsOn(parseWeekdayLots(rawOf(v, WEEKDAY_LOTS_KEY)), LOT_DAYS[new Date(`${day}T12:00:00Z`).getUTCDay()]!);
  const strategies = strategiesOf(v, account).map((s) => (dayLots ? { ...s, config: { ...s.config, lots: dayLots.lots } } : s));
  const acc = accountOf(v, account, day, strategies, notes);
  const f0 = strategies[0]?.config ?? DEFAULT_CONFIG;
  const rule = distanceRuleOf(v);
  const none: DistanceCat = { delta: null, swap: null, tgtShift: null, strikeMax: null };
  const cats = Object.fromEntries(distCats.map((c) => [c.key, c.key === 'c1' && rule.zoneDelta ? { ...none, delta: rule.zoneDelta } : c.key === 'c2' && rule.fallDelta ? { ...none, delta: rule.fallDelta } : none])) as ReplaySettings['distance']['cats'];
  void now;
  return {
    settings: {
      from: day, to: day, accounts: [acc],
      stop: { pct: f0.stopLossPct, steps: (f0.stopSteps ?? []) as ReplaySettings['stop']['steps'] }, stopMode: 'exchange', stopConfirmN: 1,
      tgt: { pct: f0.takeProfitPct, steps: (f0.targetSteps ?? []) as ReplaySettings['tgt']['steps'] },
      minPremium: f0.minPremiumUsd ?? 10,
      distance: { on: rule.rule !== null, refDelta: rule.ref, cats },
    },
    snapshot: { accounts: [{ id: account, name: String(account), strategies }] },
    rule, flow: parseFlowSkip(rawOf(v, FLOW_SKIP_KEY)), wipe: parseWipeSkip(rawOf(v, WIPE_SKIP_KEY)), notes,
  };
}

/**
 * The engine's switches for these settings: read once when the engine loads, so each account-day runs in a process of
 * its own (run-one.ts). The corrections every replay since 9 Dec has run with are always on: a finished minute only
 * (NOLA), the distance by minute, the perp's own flow; the 10-second book where the day has it.
 */
export function envOf(v: AccountValue, q10: boolean): Record<string, string> {
  const env: Record<string, string> = { NOLA: '1', DIST_MINUTE: '1', STUDY_FLOW: '1' };
  // MOVE10 (22 Dec 2026): the fast move exit on the 10-second book's BTC, as the desk, where the day has the book.
  if (q10) { env.Q10 = '1'; env.MOVE10 = '1'; }
  const tg = parseTrendGuard(rawOf(v, TREND_GUARD_KEY));
  if (tg.on) env.NSKIP = JSON.stringify({ trend: tg.pct, trendMin: tg.minutes });
  const mv = parseMoveExit(rawOf(v, MOVE_EXIT_KEY));
  if (mv.oiSkip?.on) env.MVSKIP = JSON.stringify({ oiOver: mv.oiSkip.pct, oiMin: mv.oiSkip.minutes });
  if (mv.slow?.on) env.SLOWX = JSON.stringify({ pct: mv.slow.pct, minutes: mv.slow.minutes, nearPct: mv.slow.nearPct, from: mv.slow.from ?? '00:00', to: mv.slow.to ?? null, vwap: mv.slow.minute === true });
  return env;
}
