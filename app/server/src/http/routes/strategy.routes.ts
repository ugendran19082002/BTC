import type { FastifyInstance, FastifyReply } from 'fastify';
import { signalCounts, signalEntryOf, signalReasons } from '../../strategy/signal-reasons.js';
import { istDayRange } from '../../entry/catalogue.js';
import { noteError } from '../../observability/errors.js';
import { refuse } from '../refuse.js';
import { StrategyStore } from '../../strategy/store.js';
import { entryDue, istDate, istMinutes, nextEntryAt } from '../../strategy/schedule.js';
import { inSignalWindow, perpRiseNow } from '../../strategy/runner.js';
import { atmIvNow } from '../../market/atm-iv.js';
import { SKIP_DAYS_KEY, autoAsked, autoPick, methodRecord, runAutoMethodsAlone, skipDaysOf, skipDaysProblem, type AutoAsk, type AutoDeps } from '../../strategy/auto-methods.js';
import { DEFAULT_CONFIG, tfLabel, GLOBAL_MAX_OPEN_KEY, SIDE_MAX_KEYS, STRIKE_MAX_KEY, strikeMaxOf, strikeMaxProblem, STRIKE_FIXED_KEY, strikeFixedOf, strikeFixedProblem, STRIKE_FULL_KEY, strikeFullOf, strikeFullProblem, ZONE_FRESH_KEY, zoneFreshOf, zoneFreshProblem, MOMENTUM_GUARD_KEY, momentumGuardOf, momentumGuardMerged, momentumGuardProblem, CAP_SWAP_KEY, capSwapOf, capSwapProblem, SIGNAL_SWAP_KEY, signalSwapOf, signalSwapProblem, type SwapSession, REENTRY_KEY, reentryKeepingEntries, reentryOf, reentryProblem, SIGNAL_TFS, globalMaxOpenOf, globalMaxOpenProblem, noEntryWindowAt, noEntryWords, groupNameProblem, sideMaxOf, sideMaxProblem, signalEntriesAllowed, time12, validateConfig, volSourceOf, type AutoExclude, type AutoMethods, type DeltaByVol, type DeltaRule, type SlByVol, type DistanceRule, type SigmaRule, type ExitStep, type NoEntry, type NoEntryWindow, type SignalRule, type SignalTf, type Strategy, type StrategyConfig, type StrategyGroup, type StrikeBlock } from '../../strategy/types.js';
import { journal as tradeJournal, tradingService, tradingServiceFor } from '../../trading/service.js';
import { accountOf } from '../account-query.js';
import { accountKey, accountSetting, groupKey } from '../../db/settings.js';
import { GROUP_SETTING_KEYS, groupOwnOf } from '../../strategy/group-limits.js';
import { brokerAccounts } from '../../delta/accounts.js';
import { config, STARTED_AT } from '../../config.js';
import { sessionDayOf, sessionOf } from '../../report/market-day.js';
import { volNowHeld } from '../../report/signal-backtest.js';
import { closedNet } from '../../trading/pnl-history.js';
import type { TradeRecord } from '../../trading/engine.js';

/**
 * The strategy desk: what is saved, what is armed, and when it next runs.
 *
 * Server-authoritative in the same way the mode switch is. The browser sends a
 * config and asks; this validates it, decides, and answers with what was
 * actually stored. A page that could arm a strategy by setting a flag in its
 * own state is a page that can do it by accident, and this one places real
 * orders on a schedule.
 */

let store: StrategyStore | null = null;

/** Migrate and open the strategy tables. Called once at boot, before the routes register. */
export async function initStrategyStore(): Promise<StrategyStore> {
  return (store ??= await StrategyStore.open());
}

/** The store, once `initStrategyStore()` has run. Asking earlier is a boot-order bug. */
export const strategyStore = (): StrategyStore => {
  if (!store) throw new Error('strategyStore() before initStrategyStore(): the store is opened at boot, in index.ts');
  return store;
};

/** What the methods' update runs on: the desk's own each minute (index.ts), and Pick now. */
export const autoMethodsDeps = (): AutoDeps => {
  const s = strategyStore();
  return {
    all: () => s.all(), get: (id) => s.get(id), save: (x) => s.save(x),
    // Every pick leaves out the desk's skipped days (9 Nov 2026), read as it starts.
    pick: (c, a, now) => autoPick(c, a, now, tradingService().spot, methodRecord, skipDaysOf(tradingService().settings.get(SKIP_DAYS_KEY))),
    log: (u) => s.logMethodUpdate(u),
    warn: (message) => noteError({ source: 'server', level: 'warn', where: 'auto-methods', message }),
  };
};

/** The last pick asked for now, since the API started. */
type PickNow = { running: boolean; at: number; strategies: number; updated: number; doneAt: number | null; error: string | null };
let pickNow: PickNow | null = null;

/**
 * Only `at` and `value` of each step, in the order sent. Not sorted: a step
 * out of order is a mistake the person should be told about, not one to be
 * quietly repaired into a schedule they did not write. A non-list is passed
 * through as-is so validation can say so.
 */
function cleanSteps(raw: unknown): ExitStep[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return raw as ExitStep[];
  return raw.map((st) => {
    const o = (st ?? {}) as Partial<ExitStep>;
    return { at: String(o.at ?? ''), value: Number(o.value) };
  });
}

/**
 * Only the keys we know how to read, so a stray field cannot reach the row --
 * which is also what retires a setting: a key the desk no longer has is
 * dropped on the next save of any strategy that still carried it.
 */
export function cleanConfig(raw: unknown): StrategyConfig {
  const c = (raw ?? {}) as Partial<StrategyConfig>;
  return {
    entryTime: String(c.entryTime ?? DEFAULT_CONFIG.entryTime),
    exitTime: String(c.exitTime ?? DEFAULT_CONFIG.exitTime),
    // A client that predates the strike rule sends neither field, and means
    // premium -- which is what it has been doing all along.
    strikeRule: c.strikeRule === 'strict' ? 'strict'
      : c.strikeRule === 'oiWall' ? 'oiWall'
        : c.strikeRule === 'delta' ? 'delta'
          : c.strikeRule === 'distance' ? 'distance'
            : c.strikeRule === 'sigma' ? 'sigma'
              : 'premium',
    strikeStep: Math.trunc(Number(c.strikeStep ?? DEFAULT_CONFIG.strikeStep)) || 0,
    premium: {
      mode: c.premium?.mode === 'atMost' ? 'atMost' : 'atLeast',
      usd: Number(c.premium?.usd ?? DEFAULT_CONFIG.premium.usd),
      // Absent from a client or a strategy that predates it: no fallback.
      fallbackUsd: c.premium?.fallbackUsd === null || c.premium?.fallbackUsd === undefined
        ? null
        : Number(c.premium.fallbackUsd),
      ...cleanMinOtm(c.premium),
    },
    ...cleanDeltaDistance(c),
    // Absent or empty: the desk's floor, which is what every strategy used before it.
    minPremiumUsd: c.minPremiumUsd === null || c.minPremiumUsd === undefined || (c.minPremiumUsd as unknown) === ''
      ? null
      : Number(c.minPremiumUsd),
    entryPrice: c.entryPrice === 'now' || c.entryPrice === 'set' ? c.entryPrice : 'offer',
    // Only a set entry has a price of its own; a leftover one from before the
    // entry was switched back to the offer or the bid is dropped, not kept.
    entryLimit: c.entryPrice !== 'set' || c.entryLimit === null || c.entryLimit === undefined ? null : Number(c.entryLimit),
    crossAfterSec: Math.floor(Number(c.crossAfterSec ?? DEFAULT_CONFIG.crossAfterSec)),
    maxCrossSpreadPct: Number(c.maxCrossSpreadPct ?? DEFAULT_CONFIG.maxCrossSpreadPct),
    takeProfitPct: Number(c.takeProfitPct ?? DEFAULT_CONFIG.takeProfitPct),
    stopLossPct: Number(c.stopLossPct ?? DEFAULT_CONFIG.stopLossPct),
    // Absent from a client, or a strategy, that predates them: a percentage,
    // one value all day -- which is what those strategies have been doing.
    targetMode: c.targetMode === 'points' || c.targetMode === 'price' ? c.targetMode : 'pct',
    takeProfitPoints: Number(c.takeProfitPoints ?? 0),
    takeProfitAt: Number(c.takeProfitAt ?? 0),
    targetSteps: cleanSteps(c.targetSteps),
    stopMode: c.stopMode === 'points' || c.stopMode === 'price' ? c.stopMode : 'pct',
    stopLossPoints: Number(c.stopLossPoints ?? 0),
    stopLossAt: Number(c.stopLossAt ?? 0),
    stopSteps: cleanSteps(c.stopSteps),
    // A screen that predates the setting sends nothing and means the touch,
    // which is what every strategy has been doing.
    monitorOn: c.monitorOn === 'close' ? 'close' : 'ltp',
    lots: Math.floor(Number(c.lots ?? DEFAULT_CONFIG.lots)),
    legs: c.legs === 'CE' || c.legs === 'PE' ? c.legs : 'both',
    // A client that predates the setting sends nothing and means the old
    // constant, which is what DEFAULT_CONFIG carries.
    graceMin: Math.trunc(Number(c.graceMin ?? DEFAULT_CONFIG.graceMin)) || DEFAULT_CONFIG.graceMin,
    weekdays: Array.isArray(c.weekdays)
      ? [...new Set(c.weekdays.map((d) => Math.floor(Number(d))))].sort()
      : [...DEFAULT_CONFIG.weekdays],
    // A client that predates signal strategies sends none of these, and means the clock.
    // The blocks too: only a signal strategy has a window to split, so a clock strategy never carries them.
    ...(c.trigger === 'signal'
      ? { trigger: 'signal' as const, signal: cleanSignal(c.signal), liveOrders: c.liveOrders === true, strikeBlocks: cleanBlocks(c.strikeBlocks), ...cleanNoEntry(c.noEntry) }
      : {}),
  };
}

/**
 * The no-entry windows (9 Oct 2026): the switch and each window's two times, in the order sent; kept while
 * switched off, so switching back on finds them. Absent is no key at all, so a strategy that never used it is
 * stored as before. A shape it cannot read is left as sent, for validation to name.
 */
function cleanNoEntry(raw: unknown): { noEntry?: NoEntry } {
  if (raw === undefined || raw === null) return {};
  const n = raw as Partial<NoEntry>;
  if (typeof raw !== 'object' || !Array.isArray(n.windows)) return { noEntry: raw as NoEntry };
  return {
    noEntry: {
      on: n.on === true,
      windows: n.windows.map((w) => ({ from: String((w as Partial<NoEntryWindow> | null)?.from ?? ''), to: String((w as Partial<NoEntryWindow> | null)?.to ?? '') })),
    },
  };
}

/**
 * Each block's own keys, in the order sent -- not sorted, for the reason
 * `cleanSteps` gives: a block out of order is said, not quietly repaired. A
 * rule it cannot read is left as sent so validation can name it.
 */
export function cleanBlocks(raw: unknown): StrikeBlock[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return raw as StrikeBlock[];
  return raw.map((b) => {
    const o = (b ?? {}) as Partial<StrikeBlock>;
    const f = o.premium?.fallbackUsd;
    return {
      at: String(o.at ?? ''),
      strikeRule: o.strikeRule as StrikeBlock['strikeRule'],
      strikeStep: Math.trunc(Number(o.strikeStep ?? 0)) || 0,
      premium: {
        mode: o.premium?.mode as StrikeBlock['premium']['mode'],
        usd: Number(o.premium?.usd ?? DEFAULT_CONFIG.premium.usd),
        fallbackUsd: f === null || f === undefined ? null : Number(f),
        ...cleanMinOtm(o.premium),
      },
      ...cleanDeltaDistance(o),
    };
  });
}

/**
 * A delta rule's number and a distance rule's, each kept only when it was sent:
 * a strategy that never used either is stored as it always was. Kept whichever
 * rule is chosen, the way the premium is, so a number typed under one rule is
 * still there on the way back to it. A number that cannot be read is left for
 * validation to name, under the rule that reads it.
 */
function cleanDeltaDistance(o: { delta?: unknown; distance?: unknown; sigma?: unknown }): { delta?: DeltaRule; distance?: DistanceRule; sigma?: SigmaRule } {
  const d = o.delta as Partial<DeltaRule> | null | undefined;
  const far = o.distance as Partial<DistanceRule> | null | undefined;
  const sg = o.sigma as Partial<SigmaRule> | null | undefined;
  return {
    // The sigma rule's number (2 Dec 2026), kept the same way: only when sent.
    // Its else delta (3 Dec 2026): kept when set (a number or text to read), else left off -- off, as every rule saved before it.
    ...(sg && typeof sg === 'object' ? { sigma: {
      k: Number(sg.k),
      ...(sg.elseDelta !== null && sg.elseDelta !== undefined && (sg.elseDelta as unknown) !== '' ? { elseDelta: Number(sg.elseDelta) } : {}),
    } } : {}),
    ...(d && typeof d === 'object' ? { delta: { max: Number(d.max), ...cleanMinOtm(d), ...cleanPremiumMax(d) } } : {}),
    ...(far && typeof far === 'object'
      ? { distance: { pct: Number(far.pct), scale: far.scale as unknown as DistanceRule['scale'] } }
      : {}),
  };
}

/** A delta rule's premium cap (30 Nov 2026), kept only when on: off is no key, so a rule without it is stored as before. */
function cleanPremiumMax(d: { premiumMax?: unknown }): { premiumMax?: number } {
  const v = d.premiumMax;
  return v === null || v === undefined || v === '' ? {} : { premiumMax: Number(v) };
}

/**
 * A premium rule's distance condition and its else strike, kept only when the
 * condition is set: off is no key at all, so a strategy that never used it is
 * stored as it always was -- and an else strike with no condition to be the
 * else of is dropped. The else is always written beside its condition, the
 * condition's own strike when none was sent, so the row says what is sold.
 */
function cleanMinOtm(p: { minOtm?: unknown; elseOtm?: unknown } | undefined): { minOtm?: number; elseOtm?: number } {
  const none = (v: unknown) => v === null || v === undefined || v === '';
  if (!p || none(p.minOtm)) return {};
  return { minOtm: Number(p.minOtm), elseOtm: Number(none(p.elseOtm) ? p.minOtm : p.elseOtm) };
}

/** A signal rule: only its own keys, the methods de-duplicated in the order sent. A mode or timeframe it cannot read is left for validation to name. */
const TF_ORDER: readonly string[] = SIGNAL_TFS;

function cleanSignal(raw: unknown): SignalRule {
  const r = (raw ?? {}) as Partial<SignalRule>;
  return {
    mode: r.mode as SignalRule['mode'],
    tf: (r.tf ?? '5m') as SignalTf,
    // Several timeframes without the chain; kept in the desk's order, each once.
    ...(Array.isArray(r.tfs) && r.tfs.length
      ? { tfs: [...new Set(r.tfs.map(String))].sort((a, b) => TF_ORDER.indexOf(a) - TF_ORDER.indexOf(b)) as SignalTf[] }
      : {}),
    methods: Array.isArray(r.methods) ? [...new Set(r.methods.map(String))] : [],
    target: (r.target ?? 'tp1') as SignalRule['target'],
    maxOpen: r.maxOpen === undefined ? 1 : Math.trunc(Number(r.maxOpen)),
    enterOn: (r.enterOn ?? 'zone') as SignalRule['enterOn'],
    // Sold unless it says bought: what every strategy saved before the choice existed did.
    action: (r.action ?? 'sell') as SignalRule['action'],
    // Only "on" is kept: off is the absence of it, so a strategy that never used them is stored as before.
    ...(r.skipPerpSl === true ? { skipPerpSl: true } : r.skipPerpSl !== undefined && r.skipPerpSl !== false ? { skipPerpSl: r.skipPerpSl as boolean } : {}),
    ...(r.skipPerpTgt === true ? { skipPerpTgt: true } : r.skipPerpTgt !== undefined && r.skipPerpTgt !== false ? { skipPerpTgt: r.skipPerpTgt as boolean } : {}),
    // The sides it sells (2 Dec 2026): both on is kept as nothing -- absent is on -- so a strategy that never used it is
    // stored as before; anything else is kept as sent, for the validation to judge (both off, or not on / off, refused).
    ...(r.sides === undefined || r.sides === null ? {} : (typeof r.sides === 'object' && !Array.isArray(r.sides) && (r.sides as any).ce !== false && (r.sides as any).pe !== false
      && ((r.sides as any).ce === undefined || (r.sides as any).ce === true) && ((r.sides as any).pe === undefined || (r.sides as any).pe === true))
      ? {} : { sides: r.sides as SignalRule['sides'] }),
    ...cleanPts('minSlPts', r.minSlPts),
    ...cleanPts('minTgtPts', r.minTgtPts),
    ...cleanPts('maxSlPts', r.maxSlPts),
    ...cleanPts('maxTgtPts', r.maxTgtPts),
    ...cleanPts('minScore', r.minScore),
    ...cleanAuto(r.autoMethods),
    ...cleanDeltaByVol(r.deltaByVol),
    ...cleanSlByVol(r.slByVol),
  };
}

/** SL by volatility: shares as numbers to the per cent (2.5 is +250%), the source as sent; absent stays absent. */
function cleanSlByVol(raw: unknown): Pick<SignalRule, 'slByVol'> | Record<string, never> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return { slByVol: raw as SlByVol };
  const a = raw as Partial<SlByVol>;
  const num = (v: unknown) => (v === '' || v === null || v === undefined ? NaN : Math.round(Number(v) * 100) / 100);
  return { slByVol: { on: a.on === true, by: a.by as SlByVol['by'], low: num(a.low), medium: num(a.medium), high: num(a.high) } };
}

/** Delta by volatility: numbers as numbers, the source as sent; absent stays absent, so a strategy that never used it is stored as before. */
function cleanDeltaByVol(raw: unknown): Pick<SignalRule, 'deltaByVol'> | Record<string, never> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return { deltaByVol: raw as DeltaByVol };
  const a = raw as Partial<DeltaByVol>;
  const num = (v: unknown) => (v === '' || v === null || v === undefined ? NaN : Math.round(Number(v) * 100) / 100);
  return { deltaByVol: { on: a.on === true, by: a.by as DeltaByVol['by'], low: num(a.low), medium: num(a.medium), high: num(a.high) } };
}

/** The methods' daily update: numbers as numbers, the last run as the desk wrote it; absent stays absent. */
function cleanAuto(raw: unknown): Pick<SignalRule, 'autoMethods'> | Record<string, never> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return { autoMethods: raw as AutoMethods };
  const a = raw as Partial<AutoMethods>;
  const num = (v: unknown) => (v === '' || v === null || v === undefined ? NaN : Number(v));
  const last = a.last && typeof a.last === 'object' ? a.last : null;
  // The excluded methods -- and the included (3 Nov 2026) -- as ids, each once; a malformed setting left for validation to say.
  const listOf = (x: unknown) => (x === undefined || x === null ? null
    : typeof x === 'object' && !Array.isArray(x) && Array.isArray((x as AutoExclude).methods)
      ? { on: (x as AutoExclude).on === true, methods: [...new Set((x as AutoExclude).methods.map(String))] }
      : x);
  const exclude = listOf(a.exclude);
  const include = listOf(a.include);
  return {
    autoMethods: {
      on: a.on === true, at: String(a.at ?? ''), winPct: num(a.winPct), minTrades: num(a.minTrades), days: num(a.days),
      // How often and only-if-better (26 Oct 2026): kept only when sent, so a strategy that never set them is stored as before.
      ...(a.every !== undefined && a.every !== null && (a.every as unknown) !== '' ? { every: num(a.every) } : {}),
      ...(a.onlyIfBetter !== undefined && a.onlyIfBetter !== null ? { onlyIfBetter: a.onlyIfBetter } : {}),
      ...(exclude ? { exclude: exclude as AutoMethods['exclude'] } : {}),
      ...(include ? { include: include as AutoMethods['include'] } : {}),
      ...(last ? { last: {
        at: Number(last.at), from: String(last.from ?? ''), to: String(last.to ?? ''),
        picked: Array.isArray(last.picked) ? last.picked.map(String) : [], before: Array.isArray(last.before) ? last.before.map(String) : [],
        ...(last.note ? { note: String(last.note) } : {}),
        ...(Array.isArray(last.excluded) && last.excluded.length ? { excluded: last.excluded.map(String) } : {}),
        ...(Array.isArray(last.included) && last.included.length ? { included: last.included.map(String) } : {}),
      } } : {}),
    },
  };
}

/**
 * A distance filter (the least or the most, SL or TGT) -- or the minimum score, kept the same way -- per timeframe: each number as sent, a blank or
 * zero left out -- off is no entry -- and the key itself only when one is set,
 * so a strategy that never used it is stored as before. Not a map: left for
 * validation to say.
 */
function cleanPts<K extends 'minSlPts' | 'minTgtPts' | 'maxSlPts' | 'maxTgtPts' | 'minScore'>(key: K, raw: unknown): Partial<Pick<SignalRule, K>> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return { [key]: raw } as Partial<Pick<SignalRule, K>>;
  const kept = Object.entries(raw as Record<string, unknown>)
    .filter(([, v]) => v !== null && v !== undefined && v !== '' && Number(v) !== 0)
    .map(([tf, v]) => [tf, Number(v)] as const);
  return (kept.length ? { [key]: Object.fromEntries(kept) } : {}) as Partial<Pick<SignalRule, K>>;
}

/**
 * The last week of trades, for the strategies' cards (19 Oct 2026: "the card -- many useful details missing"): read
 * at most every 30 seconds, as the strategies screen asks every five.
 */
const RECENT_DAYS = 7;
let recentHeld: { at: number; value: Promise<TradeRecord[]> } | null = null;
function recentTrades(now: number): Promise<TradeRecord[]> {
  if (recentHeld && now - recentHeld.at < 30_000) return recentHeld.value;
  const value = tradeJournal().between(now - (RECENT_DAYS + 1) * 86_400_000, now, 5_000, null, { events: false }).catch(() => [] as TradeRecord[]);
  recentHeld = { at: now, value };
  return value;
}
/** For the tests: the next read is fresh. */
export function forgetRecentTrades(): void { recentHeld = null; }
/** A strategy's closed trades in money after charges: how many, won and lost, and the net. */
export type MoneyLine = { n: number; wins: number; losses: number; net: number; won: number; lost: number };
const zeroMoney = (): MoneyLine => ({ n: 0, wins: 0, losses: 0, net: 0, won: 0, lost: 0 });
/** Each strategy's money today (from `dayFrom`) and over the last week, by the trade's closing time. */
export function strategyMoney(records: readonly TradeRecord[], o: { now: number; dayFrom: number; spot: number | null }): Map<string, { today: MoneyLine; week: MoneyLine }> {
  const out = new Map<string, { today: MoneyLine; week: MoneyLine }>();
  const add = (m: MoneyLine, net: number) => { m.n++; m.net += net; if (net > 0) { m.wins++; m.won += net; } else if (net < 0) { m.losses++; m.lost -= net; } };
  for (const r of records) {
    const id = r.plan.strategyId;
    if (!id) continue;
    const c = closedNet(r, o.spot);
    if (!c || c.at < o.now - RECENT_DAYS * 86_400_000) continue;
    const line = out.get(id) ?? { today: zeroMoney(), week: zeroMoney() };
    add(line.week, c.netUsd);
    if (c.at >= o.dayFrom) add(line.today, c.netUsd);
    out.set(id, line);
  }
  return out;
}

/** An id from a name: stable, readable in the journal, and URL-safe. */
const idFrom = (name: string) =>
  name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)
  || `s${Date.now()}`;

export function registerStrategyRoutes(app: FastifyInstance) {
  const svc = tradingService();

  /*
   * The signal strategies' trade history for a range of IST days (or minutes): the Live screen's Trade
   * history and its date picker. `from` / `to` as the Methods report takes them; neither, the latest.
   */
  app.get('/api/strategies/signal-trades', async (req, reply) => {
    const { from, to } = (req.query ?? {}) as { from?: string; to?: string };
    const range = istDayRange(from, to);
    if (range && 'error' in range) { reply.code(400); return { error: range.error }; }
    const mine = await ofAccount(accountOf(req.query));
    const ids = mine ? [...mine] : undefined;
    // The account's own, asked of the database: filtered after the newest 2,000 of every account were read, an
    // account's day lost its morning once the three accounts together passed 2,000 (29 Oct 2026, from 12:45 IST).
    const trades = await strategyStore().signalTrades(2_000, undefined, range ?? undefined, ids);
    // The range counted whole, not the 2,000 the list carries: on 29 Oct the phone said Taken 28 at High for 286 taken.
    const counts = range ? signalCounts(await strategyStore().signalStatuses(range, ids)) : null;
    // Each one not taken with the kinds of reason in its sentence (20 Oct 2026: the phone's Not taken, by reason); each
    // with how it entered, on its signal or as a re-entry (2 Nov 2026: the phone's Taken, by entry).
    return { from: from ?? null, to: to ?? null, counts, trades: trades.map((t) => ({ ...t, reasons: signalReasons(t.status, t.detail), entry: signalEntryOf(t.detail) })) };
  });

  /**
   * `?account=<id>`: the strategies of one broker account (and those that belong to none), as ids -- what a
   * run or a signal is kept by. Null: every account, nothing left out.
   */
  const OFF_ACCOUNT = 'not entering: its account is switched off';
  /** An account's name, for a group's heading on "All accounts"; null where there is none. */
  const accountNameOf = (id: number | null): string | null => {
    if (id === null) return null;
    try { return brokerAccounts().get(id)?.name ?? null; } catch { return null; }
  };
  /** A group as every answer gives it: with its account's name, and its own settings (none of its own: null each). */
  const named = (g: StrategyGroup) => ({ ...g, accountName: accountNameOf(g.accountId), own: groupOwnOf(svc.settings, g.id) });
  /**
   * Where one of the account settings is saved (8 Nov 2026): a group's own (`groupId`) -- `<key>@g:<id>`, on the group's
   * account -- or the account's, as before. A group that is not there is refused, nothing saved.
   */
  async function settingScope(body: { groupId?: unknown; accountId?: unknown }, reply: FastifyReply):
    Promise<{ account: number | null; group: StrategyGroup | null; key: (k: string) => string } | { refused: { error: string; problems: string[] } }> {
    if (body.groupId !== undefined && body.groupId !== null && body.groupId !== '') {
      const group = await strategyStore().group(String(body.groupId));
      // The answer to send, not sent here: a route returns it (`refuse` marks the reply, it does not send it).
      if (!group) return { refused: refuse(reply, 404, { error: 'No such group.', problems: ['No such group.'] }) };
      return { account: group.accountId ?? svc.accountId, group, key: (k) => groupKey(k, group.id) };
    }
    const account = accountOf({ account: body.accountId === undefined || body.accountId === null ? undefined : String(body.accountId) }) ?? svc.accountId;
    return { account, group: null, key: (k) => accountKey(k, account) };
  }
  /** What a save into a group answers besides its own field: the group's own settings, read back. */
  const groupAnswer = (g: StrategyGroup | null) => (g ? { group: named(g) } : {});
  const belongs = (x: { accountId?: number | null }, account: number | null) =>
    account === null || (x.accountId ?? null) === null || x.accountId === account;
  async function ofAccount(account: number | null): Promise<Set<string> | null> {
    if (account === null) return null;
    return new Set((await strategyStore().all()).filter((x) => belongs(x, account)).map((x) => x.id));
  }

  // Every saved strategy, today's runs, the scheduler switch and each strategy's next entry. `?account=<id>`: one broker account's.
  app.get('/api/strategies', async (req) => {
    const s = strategyStore();
    const account = accountOf(req.query);
    /*
     * `?lite=1` (10 Oct 2026): the phone's read, every 20 s -- the strategies, the runs and the figures, without the
     * signal journal and the trade history it never shows: 203 KB of the 266 a read weighed, and the two queries
     * behind them. The keys stay, empty, so one shape answers both.
     */
    const lite = (req.query as { lite?: string } | undefined)?.lite === '1';
    /*
     * `?journal=1` (17 Oct 2026): the signal journal and the trade history are asked for, not sent on every read. No
     * screen reads them off this answer (the trades have their own routes), and the strategies screen polls every five
     * seconds: two queries and most of the bytes, for nothing. Without it the keys stay, empty, as on `lite`.
     */
    const journal = !lite && (req.query as { journal?: string } | undefined)?.journal === '1';
    const shown = (await s.all()).filter((x) => belongs(x, account));
    // Every signal strategy's expiry day so far, in one read (`signalDay`): from 5:30 PM IST, when the daily contract's day begins.
    const anySignal = shown.some((x) => x.config.trigger === 'signal');
    const dayFrom = sessionOf(sessionDayOf(Date.now())).from;
    const signalDay = anySignal ? await s.signalDay(dayFrom) : new Map();
    // And for each card: why the last signal not taken was not, and its money today and this week (19 Oct 2026).
    const whyNot = anySignal ? await s.signalWhyNot(dayFrom).catch(() => new Map()) : new Map();
    const money = anySignal ? strategyMoney(await recentTrades(Date.now()), { now: Date.now(), dayFrom, spot: svc.spot }) : new Map();
    const mine = account === null ? null : new Set(shown.map((x) => x.id));
    const kept = <T extends { strategyId: string }>(xs: T[]): T[] => (mine ? xs.filter((x) => mine.has(x.strategyId)) : xs);
    // An account other than the one the desk is trading on is being looked at: the desk's wallet and holdings are not its.
    const elsewhere = account !== null && svc.accountId !== null && account !== svc.accountId;
    const now = Date.now();
    const today = istDate(now);
    /*
     * What each strategy holds open now -- positions and working orders -- as
     * trades and as lots, so its card can say how much of its own limit is in
     * use. A working entry holds no position yet and counts at the size it
     * asked for: that margin is already spoken for.
     */
    const openTrades = await svc.openTrades().catch(() => []);
    const lotsOf = (t: typeof openTrades[number]) => Math.abs(t.state.position) || t.state.requestedSize || 0;
    const openOf = (id: string) => {
      const mine = openTrades.filter((t) => t.plan.strategyId === id);
      return { trades: mine.length, lots: mine.reduce((n, t) => n + lotsOf(t), 0) };
    };
    // Delta's own wallet: what the account is worth and what is free. Null where the exchange cannot say (paper).
    const wallet = await svc.walletForDisplay().catch(() => null);
    return {
      today,
      /**
       * The master switch. Every strategy is inert until this is on, so a
       * config saved in the evening cannot surprise anybody at 05:30. It is a
       * setting rather than an env var because turning the desk off in a hurry
       * should not need a deploy.
       */
      schedulerOn: svc.settings.get('scheduler_enabled') === '1',
      // The desk-wide cap on open trades (0: none), and how many the desk holds now -- positions and working orders.
      // Kept per broker account: the shown account's own cap, the trading account's when none is asked for.
      signalMaxOpen: globalMaxOpenOf(accountSetting(svc.settings, GLOBAL_MAX_OPEN_KEY, account ?? svc.accountId)),
      // What the desk holds is the trading account's; another account, looked at, holds nothing of it.
      openNow: elsewhere ? 0 : openTrades.length,
      // Each side's own limit under the cap -- per cent of it, 80 where none is chosen -- and how many of each side
      // are open now, which each is counted against.
      signalSideMaxPct: {
        CE: sideMaxOf(accountSetting(svc.settings, SIDE_MAX_KEYS.CE, account ?? svc.accountId)),
        PE: sideMaxOf(accountSetting(svc.settings, SIDE_MAX_KEYS.PE, account ?? svc.accountId)),
      },
      openBySide: {
        CE: elsewhere ? 0 : openTrades.filter((t) => t.plan.optionSide === 'CE').length,
        PE: elsewhere ? 0 : openTrades.filter((t) => t.plan.optionSide === 'PE').length,
      },
      // The most on one strike (0: none), and the strike holding the most now -- what the next signal there meets.
      // A per cent of that cap, 10 where none is chosen; what it allows a strike is worked from the cap (`strikeCapOf`).
      signalStrikeMaxPct: strikeMaxOf(accountSetting(svc.settings, STRIKE_MAX_KEY, account ?? svc.accountId)),
      // Or a fixed number a strike in its place (26 Nov 2026): null, the per cent is the limit.
      signalStrikeFixed: strikeFixedOf(accountSetting(svc.settings, STRIKE_FIXED_KEY, account ?? svc.accountId)),
      // And what a signal does at it: the next strike out (the default), or skip.
      signalStrikeFull: strikeFullOf(accountSetting(svc.settings, STRIKE_FULL_KEY, account ?? svc.accountId)),
      // How late a zone fill may still be entered, seconds by time frame (28 Oct 2026): the account's, the default where unset.
      signalZoneFreshS: zoneFreshOf(accountSetting(svc.settings, ZONE_FRESH_KEY, account ?? svc.accountId)),
      // The entry guards (30 Oct, 21 Nov 2026): each on or off with its numbers, the perp's move over the hour and the last 15
      // minutes now, and ATM IV now and an hour ago -- what the next signal meets.
      signalMomentumGuard: await (async () => {
        const [rise, iv] = await Promise.all([perpRiseNow(now).catch(() => null), atmIvNow(now).catch(() => null)]);
        return {
          ...momentumGuardOf(accountSetting(svc.settings, MOMENTUM_GUARD_KEY, account ?? svc.accountId)), now: rise,
          ivNow: iv && iv.now !== null && iv.hourAgo !== null ? { iv: iv.now, hourAgo: iv.hourAgo } : null,
        };
      })(),
      // Making room at the cap (16 Nov 2026): on or off, the share of its premium a sale must have kept, buy-backs a minute.
      signalCapSwap: capSwapOf(accountSetting(svc.settings, CAP_SWAP_KEY, account ?? svc.accountId)),
      signalSwap: signalSwapOf(accountSetting(svc.settings, SIGNAL_SWAP_KEY, account ?? svc.accountId)),
      // Re-entry after an option SL or target (1 Nov 2026): the two rules, and how many of each this session so far.
      signalReentry: { ...reentryOf(accountSetting(svc.settings, REENTRY_KEY, account ?? svc.accountId)), today: await s.reentriesSince(shown.map((x) => x.id), dayFrom).catch(() => ({ sl: 0, tgt: 0 })) },
      busiestStrike: elsewhere ? null : busiestOf(openTrades),
      /*
       * The desk's limit on lots short at once (the order gate's MAX_POSITION), and
       * the lots the desk holds short now, working entries at the size they asked
       * for. The summary holds "still to open" to what this leaves: an entry the
       * strategies' limits allow is still refused when it would pass this.
       */
      shortCap: svc.maxShortContracts,
      shortNow: elsewhere ? 0 : openTrades.reduce((n, t) => n + lotsOf(t), 0),
      // Delta's own figures, where it gives them: the account's value, and the margin in use (value less what is free).
      // The trading account's wallet -- not shown as another account's when that one is being looked at.
      walletUsd: elsewhere ? null : wallet?.balance ?? null,
      marginUsedUsd: elsewhere || !wallet ? null : Math.max(0, wallet.balance - wallet.available),
      // Which build this is and since when, so "is the change live" is read off the screen.
      build: { tag: config.buildTag, startedAt: STARTED_AT },
      /**
       * Whether the loop that places the orders is actually installed.
       *
       * It was not, for a day, while the switch above said "on" and the card
       * read "may place orders without being asked". Nothing ran, nothing was
       * logged, and the screen gave no hint why. A switch that claims an effect
       * it cannot have is worse than no switch, so the screen now reads this.
       */
      runnerInstalled: true,
      mode: svc.mode,
      /*
       * The account, so the editor can price a size while it is being typed.
       * Sent with the strategies rather than fetched separately: a form that
       * has to wait on a second request shows "—" where the warning goes, and
       * the warning is the reason the number is there.
       */
      balanceUsd: svc.lastBalanceUsd,
      spot: svc.spot,
      /*
       * How volatile it is now, by both sources (17 Oct 2026): what a strategy that sets its delta or SL by it would use
       * for a signal this minute. The backtest's own reading, read in the background (`volNowHeld`); null where it
       * cannot be said. Only asked for when a strategy shown reads it.
       */
      ...(shown.some((x) => volSourceOf(x.config)) ? { volNow: await volNowHeld() } : {}),
      strategies: await Promise.all(shown.map(async (x) => {
        // Another account's strategy: shown, and said plainly that it is not entering while the desk is elsewhere.
        const here = tradingServiceFor(x.accountId) !== null;
        if (x.config.trigger === 'signal') {
          // A signal strategy has no entry time to count down to: it is taking signals now, or it is not.
          const on = inSignalWindow(x, now);
          // Inside a no-entry window it is in its hours but not entering: said, with when entries open again.
          const blocked = on ? noEntryWindowAt(x.config, istMinutes(now)) : null;
          return {
            ...x, lastRunDate: null, ranToday: false, nextEntryAt: null,
            open: openOf(x.id),
            // Its expiry day so far (5:30 PM IST on): placed, written down, skipped, refused, and its last decision.
            today: signalDay.get(x.id) ?? null,
            // Why the last one not taken was not, and its money after charges: today, and the last 7 days.
            whyNot: whyNot.get(x.id) ?? null,
            money: money.get(x.id) ?? { today: zeroMoney(), week: zeroMoney() },
            status: !here ? OFF_ACCOUNT : blocked
              ? `no new entry until ${time12(blocked.to)} (no-entry window ${noEntryWords(blocked)}) -- what is open keeps its exits`
              : on
                ? `taking signals until ${time12(x.config.exitTime)}${x.config.liveOrders ? '' : ' -- live orders off: writing down what it would place'}`
                : `outside its window (${time12(x.config.entryTime)} to ${time12(x.config.exitTime)} IST, its days)`,
          };
        }
        const last = await s.lastRunDate(x.id);
        const due = entryDue(x, now, last);
        return {
          ...x,
          lastRunDate: last,
          ranToday: last === today,
          nextEntryAt: nextEntryAt(x, now, last),
          /** Why it is not entering this second. The screen shows this verbatim. */
          status: !here ? OFF_ACCOUNT : due.due ? 'due now' : due.because,
        };
      })),
      /*
       * The groups (10 Oct 2026): the account's, or every account's on "All accounts", each with its account's name.
       * A strategy says its own (`groupId`); one in none is listed apart.
       */
      groups: (await s.groups()).filter((g) => belongs(g, account)).map((g) => {
        // And what its own limits count now (8 Nov 2026): its strategies' open trades, positions and working orders.
        const ids = new Set(shown.filter((x) => x.groupId === g.id).map((x) => x.id));
        const theirs = elsewhere ? [] : openTrades.filter((t) => t.plan.strategyId !== undefined && ids.has(t.plan.strategyId));
        return { ...named(g), openNow: { all: theirs.length, CE: theirs.filter((t) => t.plan.optionSide === 'CE').length, PE: theirs.filter((t) => t.plan.optionSide === 'PE').length } };
      }),
      runs: kept(await s.runs(mine ? 200 : 40)).slice(0, 40),
      // Each signal a signal strategy saw, and what became of it.
      signalRuns: !journal ? [] : kept(await s.signalRuns(mine ? 300 : 60)).slice(0, 60),
      // The signal strategies' trades, with the signal's perp levels, the paper log's verdict and the option's money.
      // Never the reason the list fails: an unreadable history is an empty one, and an entry in the error log.
      signalTrades: !journal ? [] : kept(await s.signalTrades(300).catch((e: Error) => {
        noteError({ source: 'server', level: 'warn', where: 'signal-trades', message: `signal trade history not read: ${e.message}` });
        return [];
      })),
    };
  });

  // Create or update a strategy, validated the way the form validates it.
  app.post('/api/strategies', async (req, reply) => {
    const b = (req.body ?? {}) as { id?: string; name?: string; enabled?: boolean; config?: unknown; accountId?: unknown; groupId?: unknown };
    const name = String(b.name ?? '').trim();
    if (!name) { reply.code(400); return { error: 'name is required' }; }
    // The account a new strategy is made for: the one named (the screen's selected tab), else the one the desk is on.
    let accountId = svc.accountId;
    if (b.accountId !== undefined && b.accountId !== null) {
      const named = Number(b.accountId);
      let known = false;
      try { known = Number.isInteger(named) && brokerAccounts().get(named) !== null; } catch { known = false; }
      if (!known) return refuse(reply, 422, { error: 'No such broker account.', problems: ['No such broker account.'] });
      accountId = named;
    }

    const config = cleanConfig(b.config);
    const problems = validateConfig(config);
    // A config the desk will not accept is the desk working, not a fault: the
    // form gets every objection at once and the error log stays readable.
    if (problems.length) return refuse(reply, 422, { error: problems.join(' '), problems });

    const s = strategyStore();
    // A new one by its name -- unless that name was a deleted strategy's, whose record is still kept (`idTaken`):
    // then a number after it, so the new one starts with no past of another's.
    const named = b.id ? String(b.id) : idFrom(name);
    const id = b.id || await s.get(named) ? named : await freshStrategyId(s, named);
    // Arming and saving are separate acts. A new strategy is never born armed.
    const existing = await s.get(id);
    const enabled = existing ? existing.enabled : false;
    // A new one may be made in a group -- one of its own account's. A saved one keeps its group (moved on its own route).
    let groupId: string | null = null;
    if (!existing && b.groupId !== undefined && b.groupId !== null && b.groupId !== '') {
      const g = await s.group(String(b.groupId));
      if (!g) return refuse(reply, 422, { error: 'No such group.', problems: ['No such group.'] });
      if ((g.accountId ?? null) !== (accountId ?? null)) {
        return refuse(reply, 422, { error: 'That group is another account\'s: a strategy is made in a group of its own account.', problems: ['That group is another account\'s.'] });
      }
      groupId = g.id;
    }
    // A saved strategy keeps the account it was made for (the store never rewrites it).
    const strategy = await s.save({ id, name, enabled, config, accountId, groupId });
    /*
     * Lots changed while a session runs (owner, 20 Nov 2026: Low went to 2 lots at 07:05 and kept its 1-lot session
     * limit): what the session's limit would be with them, for the screen to offer -- worked out again only if asked.
     */
    let sessionRecompute: { accountId: number | null; accountName: string | null; beforeInr: number | null; afterInr: number; from: string; to: string } | null = null;
    if (existing && existing.config.lots !== config.lots) {
      const desk = tradingServiceFor(strategy.accountId);
      const r = await desk?.sessionLossRecompute(false).catch(() => null);
      // Offered only to raise it (21 Nov 2026): a lower line is the owner's own act, on the card, never a prompt.
      if (r?.ok && (r.beforeInr === null || r.afterInr - r.beforeInr >= 1)) {
        let accountName: string | null = null;
        try { accountName = strategy.accountId == null ? null : brokerAccounts().get(strategy.accountId)?.name ?? null; } catch { accountName = null; }
        sessionRecompute = { accountId: strategy.accountId ?? null, accountName, beforeInr: r.beforeInr, afterInr: r.afterInr, from: r.from, to: r.to };
      }
    }
    // A change to a signal strategy's methods made on the form, kept beside the daily updates (16 Oct 2026).
    const was = existing?.config.trigger === 'signal' ? existing.config.signal?.methods ?? [] : null;
    const now = config.trigger === 'signal' ? config.signal?.methods ?? [] : null;
    if (was && now && (was.length !== now.length || was.some((m) => !now.includes(m)))) {
      const last = config.signal?.autoMethods?.last ?? null;
      // "Pick now", then "Use this list": said, with the rule it picked by, though it was the owner who saved it.
      const took = last && last.at !== existing?.config.signal?.autoMethods?.last?.at && !last.note && last.picked.join() === now.join() ? last : null;
      const a = config.signal!.autoMethods;
      await s.logMethodUpdate({
        at: Date.now(), strategyId: strategy.id, strategyName: strategy.name, accountId: strategy.accountId ?? null, source: 'manual', tf: tfLabel(config.signal),
        rule: took && a ? { winPct: a.winPct, minTrades: a.minTrades, days: a.days } : null,
        from: took?.from ?? null, to: took?.to ?? null, before: was, after: now, records: [],
        note: took ? 'Picked now on the form and saved.' : null,
      }).catch((e: Error) => noteError({ source: 'server', level: 'warn', where: 'method-updates', message: `a methods change not logged: ${e.message}` }));
    }
    return { ok: true, strategy, ...(sessionRecompute ? { sessionRecompute } : {}) };
  });

  /**
   * Every change to the signal strategies' methods, newest first (16 Oct 2026): the daily updates and the form's
   * saves. `?account=` one account's, `?strategy=` one strategy's, `?source=daily|manual` one way; `?from=` and `?to=`
   * IST dates (YYYY-MM-DD, both included) the changes were made on; `?limit=` up to 1,000.
   */
  app.get('/api/strategies/method-updates', async (req, reply) => {
    const q = (req.query ?? {}) as { strategy?: string; source?: string; limit?: string; from?: string; to?: string };
    const source = q.source === 'daily' || q.source === 'manual' ? q.source : null;
    const limit = Number.isInteger(Number(q.limit)) && Number(q.limit) > 0 ? Number(q.limit) : 200;
    // An IST date's first moment; a date that is not one is refused, not read as "every day".
    const dayStart = (d: string | undefined) => (d === undefined || d === '' ? null : /^\d{4}-\d{2}-\d{2}$/.test(d) ? Date.parse(`${d}T00:00:00+05:30`) : NaN);
    const since = dayStart(q.from), upTo = dayStart(q.to);
    if (Number.isNaN(since) || Number.isNaN(upTo)) return refuse(reply, 400, { error: 'from and to are dates, YYYY-MM-DD.' });
    if (since !== null && upTo !== null && upTo < since) return refuse(reply, 400, { error: 'to is before from.' });
    const until = upTo === null ? null : upTo + 86_400_000;
    return { updates: await strategyStore().methodUpdates({ accountId: accountOf(req.query), strategyId: q.strategy || null, source, limit, since, until }) };
  });

  /**
   * The methods' daily update, now (owner, 25 Oct 2026: "a Pick now button: the strategies pick now and update"):
   * every strategy with the update on -- `?account=` one account's, `{ strategyId }` one -- picked and saved as its
   * own run would, each change in the log. A run is a backtest a strategy, so it is started and answered at once
   * (202); `GET` says when it is done. One at a time, with the desk's own runs too: 409 while one is running.
   */
  app.post('/api/strategies/auto-methods/run', async (req, reply) => {
    const strategyId = ((req.body ?? {}) as { strategyId?: unknown }).strategyId;
    const ask: AutoAsk = { now: true, strategyId: typeof strategyId === 'string' && strategyId ? strategyId : null, accountId: accountOf(req.query) };
    const n = (await strategyStore().all()).filter((s) => autoAsked(s, ask)).length;
    if (!n) return refuse(reply, 422, { error: ask.strategyId ? 'That strategy\'s daily update is off: switch it on in its Signals tab.' : 'No signal strategy has its daily update on.' });
    const at = Date.now();
    const run = runAutoMethodsAlone(at, autoMethodsDeps(), ask);
    if (!run) return refuse(reply, 409, { error: 'A pick is already running: its changes come into the log when it is done.' });
    pickNow = { running: true, at, strategies: n, updated: 0, doneAt: null, error: null };
    run.then((ids) => { pickNow = { ...pickNow!, running: false, updated: ids.length, doneAt: Date.now() }; },
      (e: Error) => {
        pickNow = { ...pickNow!, running: false, doneAt: Date.now(), error: e.message };
        noteError({ source: 'server', level: 'warn', where: 'auto-methods', message: `pick now: ${e.message}` });
      });
    return reply.code(202).send(pickNow);
  });

  /**
   * The days every pick skips (owner, 9 Nov 2026: "beside Pick now, skip Nov 4 and so on, many dates, saved in the DB"):
   * one list for the desk, newest first. `PUT { days }` replaces it -- an empty list skips nothing.
   */
  app.get('/api/strategies/auto-methods/skip-days', async () => ({ days: skipDaysOf(svc.settings.get(SKIP_DAYS_KEY)) }));
  app.put('/api/strategies/auto-methods/skip-days', async (req, reply) => {
    const days = ((req.body ?? {}) as { days?: unknown }).days;
    const problem = skipDaysProblem(days, sessionDayOf(Date.now()));
    if (problem) return refuse(reply, 422, { error: problem, problems: [problem] });
    const clean = skipDaysOf(JSON.stringify(days));
    await svc.settings.set(SKIP_DAYS_KEY, clean.length ? JSON.stringify(clean) : '');
    return { days: clean };
  });

  /** The last pick asked for now, and how many strategies one would take (`?account=`): for the Pick now button. */
  app.get('/api/strategies/auto-methods/run', async (req) => {
    const strategies = (await strategyStore().all()).filter((s) => autoAsked(s, { now: true, accountId: accountOf(req.query) })).length;
    return { last: pickNow, strategies };
  });

  /**
   * Copy a strategy, settings and all, as a new one that is not armed.
   *
   * The desk's strategies differ from each other in one or two fields --
   * another strike distance, an hour later, a different stop -- and building
   * the second one by hand from the first is how a field gets missed. A copy
   * carries everything and changes two things: the name, and the fact that it
   * is off.
   *
   * **Never armed.** Cloning an armed strategy and leaving it armed would
   * double the position the scheduler takes, at the moment the operator is
   * least expecting it -- they asked for a draft, not a second live rule.
   */
  app.post('/api/strategies/:id/clone', async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { name?: string; id?: string };
    const s = strategyStore();
    const from = await s.get(id);
    if (!from) { reply.code(404); return { error: 'no such strategy' }; }

    const name = String(b.name ?? `${from.name} copy`).trim();
    if (!name) { reply.code(400); return { error: 'name is required' }; }

    // A name already taken gets a number rather than silently overwriting the
    // strategy it collides with: a copy that eats its own source is the worst
    // possible reading of "clone".
    const newId = await freshStrategyId(s, b.id ? String(b.id) : idFrom(name));

    return {
      ok: true,
      /*
       * Off, and -- for a signal strategy -- with live orders off too: a copy is a draft to be renamed and
       * changed, and enabling it must not start real orders before it has been looked at (2 Oct 2026).
       */
      strategy: await s.save({
        id: newId, name, enabled: false, accountId: from.accountId ?? null, groupId: from.groupId ?? null,
        config: copiedConfig(from.config),
      }),
    };
  });

  // Switch one strategy on or off.
  app.post('/api/strategies/:id/enabled', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { enabled } = (req.body ?? {}) as { enabled?: boolean };
    const s = strategyStore();
    const found = await s.get(id);
    if (!found) { reply.code(404); return { error: 'no such strategy' }; }

    if (enabled) {
      // Arming something whose config no longer validates would leave a
      // scheduler firing on a rule nobody can read back.
      const problems = validateConfig(found.config);
      if (problems.length) {
        return refuse(reply, 422, { error: `Fix the settings first: ${problems.join(' ')}`, problems });
      }
    }
    return { ok: true, strategy: await s.setEnabled(id, Boolean(enabled)) };
  });

  // Delete a strategy. Its run history stays in strategy_runs.
  app.delete('/api/strategies/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const s = strategyStore();
    if (!(await s.get(id))) { reply.code(404); return { error: 'no such strategy' }; }
    await s.remove(id);
    return { ok: true };
  });

  // ------------------------------------------------------------ groups (owner, 10 Oct 2026)
  /*
   * A group is one account's way of keeping its strategies: made, renamed, cloned -- to the same account or
   * another -- and removed, and its switch turns every strategy in it on or off. Nothing here changes how a
   * strategy runs: each still trades by its own switch, which is all the group's switch writes. Each answer is
   * the group as it now stands, or the refusal in words.
   */

  /** A group's account, checked: the one named, else the one the desk is on. */
  const groupAccountOf = (raw: unknown): { accountId: number | null } | { error: string } => {
    if (raw === undefined || raw === null || raw === '') return { accountId: svc.accountId };
    const n = Number(raw);
    let known = false;
    try { known = Number.isInteger(n) && brokerAccounts().get(n) !== null; } catch { known = false; }
    return known ? { accountId: n } : { error: 'No such broker account.' };
  };
  /** A fresh id from a name: `g-` and the name's words, numbered when taken. */
  const freshGroupId = async (name: string) => {
    const base = `g-${idFrom(name)}`.slice(0, 44);
    let id = base;
    for (let n = 2; await strategyStore().group(id); n++) id = `${base}-${n}`;
    return id;
  };

  // Make a group, empty, for one account.
  app.post('/api/strategy-groups', async (req, reply) => {
    const b = (req.body ?? {}) as { name?: unknown; accountId?: unknown };
    const name = String(b.name ?? '').trim();
    const bad = groupNameProblem(name);
    if (bad) return refuse(reply, 422, { error: bad, problems: [bad] });
    const acct = groupAccountOf(b.accountId);
    if ('error' in acct) return refuse(reply, 422, { error: acct.error, problems: [acct.error] });
    const s = strategyStore();
    if (await s.groupNameTaken(name, acct.accountId)) {
      const taken = `This account already has a group named "${name}".`;
      return refuse(reply, 409, { error: taken, problems: [taken] });
    }
    return { ok: true, group: named(await s.saveGroup({ id: await freshGroupId(name), name, accountId: acct.accountId })) };
  });

  // Rename a group. Its account and its strategies are not touched.
  app.post('/api/strategy-groups/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const s = strategyStore();
    const g = await s.group(id);
    if (!g) { reply.code(404); return { error: 'no such group' }; }
    const name = String(((req.body ?? {}) as { name?: unknown }).name ?? '').trim();
    const bad = groupNameProblem(name);
    if (bad) return refuse(reply, 422, { error: bad, problems: [bad] });
    if (await s.groupNameTaken(name, g.accountId, g.id)) {
      const taken = `This account already has a group named "${name}".`;
      return refuse(reply, 409, { error: taken, problems: [taken] });
    }
    return { ok: true, group: named(await s.saveGroup({ id: g.id, name, accountId: g.accountId })) };
  });

  /*
   * Every strategy of the group on, or off, at once -- each written as its own switch would write it. On is held to
   * the same check as one strategy's switch: a strategy whose settings no longer pass is left off and named, and the
   * rest go on. Off always goes through: what is open keeps its exits, as for one strategy.
   */
  app.post('/api/strategy-groups/:id/enabled', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { enabled } = (req.body ?? {}) as { enabled?: unknown };
    if (typeof enabled !== 'boolean') { reply.code(400); return { error: 'enabled must be true or false' }; }
    const s = strategyStore();
    const g = await s.group(id);
    if (!g) { reply.code(404); return { error: 'no such group' }; }
    const members = (await s.all()).filter((x) => x.groupId === g.id);
    const changed: string[] = [];
    const leftOff: { id: string; name: string; problems: string[] }[] = [];
    for (const x of members) {
      if (x.enabled === enabled) continue;
      if (enabled) {
        const problems = validateConfig(x.config);
        if (problems.length) { leftOff.push({ id: x.id, name: x.name, problems }); continue; }
      }
      await s.setEnabled(x.id, enabled);
      changed.push(x.id);
    }
    return { ok: true, group: named(g), changed, leftOff };
  });

  /*
   * The display order (owner, 10 Oct 2026: "change the strategy list's display order"). Of one group's strategies
   * (`/:id/order`), or of one account's groups (`/order`): the whole list, in the order wanted. A list that is not
   * exactly the group's -- one added or moved since the screen read it -- is refused, so nothing is half-ordered.
   * Display only: the runner reads the strategies in its own order, as before.
   */
  const sameSet = (a: string[], b: string[]) => a.length === b.length && new Set(a).size === a.length && b.every((x) => a.includes(x));
  const CHANGED = 'The list changed while it was being ordered: it has been read again. Order it once more.';
  app.post('/api/strategy-groups/order', async (req, reply) => {
    const b = (req.body ?? {}) as { accountId?: unknown; groupIds?: unknown };
    const ids = Array.isArray(b.groupIds) ? b.groupIds.map(String) : null;
    if (!ids) return refuse(reply, 400, { error: 'groupIds must be a list', problems: ['groupIds must be a list'] });
    const acct = groupAccountOf(b.accountId);
    if ('error' in acct) return refuse(reply, 422, { error: acct.error, problems: [acct.error] });
    const s = strategyStore();
    const theirs = (await s.groups()).filter((g) => (g.accountId ?? null) === acct.accountId).map((g) => g.id);
    if (!sameSet(ids, theirs)) return refuse(reply, 409, { error: CHANGED, problems: [CHANGED] });
    await s.setOrder('strategy_groups', ids);
    return { ok: true };
  });
  app.post('/api/strategy-groups/:id/order', async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { strategyIds?: unknown };
    const ids = Array.isArray(b.strategyIds) ? b.strategyIds.map(String) : null;
    if (!ids) return refuse(reply, 400, { error: 'strategyIds must be a list', problems: ['strategyIds must be a list'] });
    const s = strategyStore();
    if (!(await s.group(id))) { reply.code(404); return { error: 'no such group' }; }
    const members = (await s.all()).filter((x) => x.groupId === id).map((x) => x.id);
    if (!sameSet(ids, members)) return refuse(reply, 409, { error: CHANGED, problems: [CHANGED] });
    await s.setOrder('strategies', ids);
    return { ok: true };
  });

  /*
   * Which group each strategy is in, every account's (owner, 10 Oct 2026: "wherever a strategy's name is, its group's
   * name as a tag -- desk and phone"). Small on purpose: read by every screen that names a strategy -- positions,
   * orders, history, a trade -- whichever account they show, and the strategies' own read is many times this.
   */
  app.get('/api/strategy-groups/index', async () => {
    const s = strategyStore();
    const of: Record<string, string> = {};
    for (const x of await s.all()) if (x.groupId) of[x.id] = x.groupId;
    return { groups: (await s.groups()).map((g) => ({ id: g.id, name: g.name, accountId: g.accountId, accountName: accountNameOf(g.accountId) })), of };
  });

  /*
   * Strategies copied into a group (owner, 10 Oct 2026: "from another account's, another group's, into a new group or
   * an existing one"). Any strategies, of any account and group, into one group: one that exists (`groupId`), or one
   * made for it (`newGroup: { name, accountId }`). Each copy belongs to the group's account, switched off, a signal
   * strategy's with live orders off -- as every copy. It keeps its name unless the account has one by that name
   * already: then "<name> copy" (" copy 2", ...). All or nothing: one transaction, everything checked first.
   */
  app.post('/api/strategy-groups/copy-in', async (req, reply) => {
    const b = (req.body ?? {}) as { strategyIds?: unknown; groupId?: unknown; newGroup?: { name?: unknown; accountId?: unknown } | null };
    const no = (code: number, error: string) => refuse(reply, code, { error, problems: [error] });
    const ids = Array.isArray(b.strategyIds) ? [...new Set(b.strategyIds.map(String))] : [];
    if (ids.length === 0) return no(422, 'Pick at least one strategy to copy.');
    if (ids.length > 100) return no(422, 'At most 100 strategies at once.');
    if ((b.groupId === undefined || b.groupId === null) === !b.newGroup) return no(422, 'Copy into one group: an existing one or a new one.');
    const s = strategyStore();
    const all = await s.all();
    const from = ids.map((id) => all.find((x) => x.id === id));
    const missing = ids.filter((_, i) => !from[i]);
    if (missing.length) return no(422, `No such strateg${missing.length === 1 ? 'y' : 'ies'}: ${missing.join(', ')}.`);

    let target: { groupId: string; accountId: number | null; newGroup: { id: string; name: string; accountId: number | null } | null };
    if (b.newGroup) {
      const name = String(b.newGroup.name ?? '').trim();
      const bad = groupNameProblem(name);
      if (bad) return no(422, bad);
      const acct = groupAccountOf(b.newGroup.accountId);
      if ('error' in acct) return no(422, acct.error);
      if (await s.groupNameTaken(name, acct.accountId)) return no(409, `That account already has a group named "${name}".`);
      const id = await freshGroupId(name);
      target = { groupId: id, accountId: acct.accountId, newGroup: { id, name, accountId: acct.accountId } };
    } else {
      const g = await s.group(String(b.groupId));
      if (!g) { reply.code(404); return { error: 'no such group' }; }
      target = { groupId: g.id, accountId: g.accountId, newGroup: null };
    }

    // Names: the account's own, and each copy's as it is named, so two copies of one name are told apart too.
    const names = new Set(all.filter((x) => (x.accountId ?? null) === target.accountId).map((x) => x.name.trim().toLowerCase()));
    const takenIds = new Set(all.map((x) => x.id));
    const copies = from.map((x) => {
      let name = x!.name;
      for (let n = 1; names.has(name.trim().toLowerCase()); n++) name = `${x!.name} copy${n > 1 ? ` ${n}` : ''}`;
      names.add(name.trim().toLowerCase());
      const wanted = idFrom(name);
      let id = wanted;
      for (let n = 2; takenIds.has(id); n++) id = `${wanted}-${n}`.slice(0, 48);
      takenIds.add(id);
      return { id, name, config: x!.config.trigger === 'signal' ? { ...x!.config, liveOrders: false } : x!.config };
    });
    const made = await s.copyIn({ newGroup: target.newGroup, groupId: target.groupId, accountId: target.accountId, copies });
    const group = (await s.group(target.groupId))!;
    return { ok: true, group: named(group), strategies: await Promise.all(made.map(async (id) => (await s.get(id))!)) };
  });

  /*
   * A copy of the group and every strategy in it -- to the same account, or to another (owner: "account 1 and 2,
   * shuffle"). Every copy is made switched off, and a signal strategy's with live orders off: a copied group is a
   * draft to look over, never a second set of orders. On the same account a copy is named "<name> copy"; on another
   * account it keeps its name, the account telling the two apart.
   */
  app.post('/api/strategy-groups/:id/clone', async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { name?: unknown; accountId?: unknown };
    const s = strategyStore();
    const from = await s.group(id);
    if (!from) { reply.code(404); return { error: 'no such group' }; }
    const acct = b.accountId === undefined || b.accountId === null || b.accountId === '' ? { accountId: from.accountId } : groupAccountOf(b.accountId);
    if ('error' in acct) return refuse(reply, 422, { error: acct.error, problems: [acct.error] });
    const sameAccount = (acct.accountId ?? null) === (from.accountId ?? null);
    const name = String(b.name ?? (sameAccount ? `${from.name} copy` : from.name)).trim();
    const bad = groupNameProblem(name);
    if (bad) return refuse(reply, 422, { error: bad, problems: [bad] });
    if (await s.groupNameTaken(name, acct.accountId)) {
      const taken = `${sameAccount ? 'This' : 'That'} account already has a group named "${name}".`;
      return refuse(reply, 409, { error: taken, problems: [taken] });
    }
    const group = await s.saveGroup({ id: await freshGroupId(name), name, accountId: acct.accountId });
    // Its own settings come along (8 Nov 2026): a clone is the same group, switched off.
    for (const k of Object.values(GROUP_SETTING_KEYS)) {
      const v = svc.settings.get(groupKey(k, from.id));
      if (v !== null && v !== '') await svc.settings.set(groupKey(k, group.id), v);
    }
    const copies: Strategy[] = [];
    for (const x of (await s.all()).filter((y) => y.groupId === from.id)) {
      const copyName = sameAccount ? `${x.name} copy` : x.name;
      const newId = await freshStrategyId(s, idFrom(copyName));
      copies.push(await s.save({
        id: newId, name: copyName, enabled: false, accountId: acct.accountId, groupId: group.id,
        config: copiedConfig(x.config),
      }));
    }
    return { ok: true, group: named(group), strategies: copies };
  });

  /*
   * Several strategies removed in one act (owner, 11 Oct 2026: a group was removed with twelve still in it, which
   * stayed behind in no group, after fourteen had been deleted one tap at a time). One removed alone may be switched
   * on -- its open trades keep their exits. Many at once may not: a strategy still taking signals is turned off
   * first, on purpose, so a whole group of live rules is never dropped by one tap.
   */
  const ON_FIRST = (n: number) => `${n} of them ${n === 1 ? 'is' : 'are'} switched on: turn ${n === 1 ? 'it' : 'them'} off first.`;

  // Remove a group. Its strategies stay -- switch, settings and all -- in no group; or, asked to
  // (`?strategies=delete`), go with it: all of them, in one transaction, and only if every one is switched off.
  app.delete('/api/strategy-groups/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const withStrategies = (req.query as { strategies?: string }).strategies === 'delete';
    const s = strategyStore();
    if (!(await s.group(id))) { reply.code(404); return { error: 'no such group' }; }
    // Its own settings go with it (8 Nov 2026): a group made later under the same id starts with its account's.
    const forget = () => Promise.all(Object.values(GROUP_SETTING_KEYS).map((k) => svc.settings.set(groupKey(k, id), '')));
    if (!withStrategies) { const ungrouped = await s.removeGroup(id); await forget(); return { ok: true, ungrouped, deleted: 0 }; }
    const members = (await s.all()).filter((x) => x.groupId === id);
    const on = members.filter((x) => x.enabled).length;
    if (on > 0) return refuse(reply, 409, { error: ON_FIRST(on), problems: [ON_FIRST(on)] });
    const deleted = await s.removeMany(members.map((x) => x.id), id);
    await forget();
    return { ok: true, ungrouped: 0, deleted };
  });

  // Remove several strategies together -- those in no group, say. All of them or none; each switched off.
  app.post('/api/strategies/delete-many', async (req, reply) => {
    const raw = ((req.body ?? {}) as { strategyIds?: unknown }).strategyIds;
    const ids = Array.isArray(raw) ? [...new Set(raw.map(String))] : [];
    if (ids.length === 0) return refuse(reply, 422, { error: 'Pick at least one strategy.', problems: ['Pick at least one strategy.'] });
    const s = strategyStore();
    const all = await s.all();
    const found = ids.map((x) => all.find((y) => y.id === x));
    const missing = ids.filter((_, i) => !found[i]);
    if (missing.length) {
      const said = 'The list changed: it has been read again.';
      return refuse(reply, 409, { error: said, problems: [said] });
    }
    const on = found.filter((x) => x!.enabled).length;
    if (on > 0) return refuse(reply, 409, { error: ON_FIRST(on), problems: [ON_FIRST(on)] });
    return { ok: true, deleted: await s.removeMany(ids) };
  });

  // Put several strategies in a group together -- those in no group, say. Each must be the group's account's.
  app.post('/api/strategy-groups/:id/take', async (req, reply) => {
    const { id } = req.params as { id: string };
    const raw = ((req.body ?? {}) as { strategyIds?: unknown }).strategyIds;
    const ids = Array.isArray(raw) ? [...new Set(raw.map(String))] : [];
    const s = strategyStore();
    const g = await s.group(id);
    if (!g) { reply.code(404); return { error: 'no such group' }; }
    if (ids.length === 0) return refuse(reply, 422, { error: 'Pick at least one strategy.', problems: ['Pick at least one strategy.'] });
    const all = await s.all();
    const found = ids.map((x) => all.find((y) => y.id === x));
    if (found.some((x) => !x)) {
      const said = 'The list changed: it has been read again.';
      return refuse(reply, 409, { error: said, problems: [said] });
    }
    if (found.some((x) => (x!.accountId ?? null) !== (g.accountId ?? null))) {
      const said = "That group is another account's: a strategy stays on its own account. Copy it there instead.";
      return refuse(reply, 422, { error: said, problems: [said] });
    }
    return { ok: true, group: named(g), moved: await s.setGroupMany(ids, g.id) };
  });

  // Move a strategy into a group of its own account, or out of any (`groupId` null).
  app.post('/api/strategies/:id/group', async (req, reply) => {
    const { id } = req.params as { id: string };
    const raw = ((req.body ?? {}) as { groupId?: unknown }).groupId;
    const s = strategyStore();
    const x = await s.get(id);
    if (!x) { reply.code(404); return { error: 'no such strategy' }; }
    if (raw === null || raw === undefined || raw === '') return { ok: true, strategy: await s.setGroup(id, null) };
    const g: StrategyGroup | null = await s.group(String(raw));
    if (!g) return refuse(reply, 422, { error: 'No such group.', problems: ['No such group.'] });
    if ((g.accountId ?? null) !== (x.accountId ?? null)) {
      const other = 'That group is another account\'s: a strategy goes in a group of its own account (clone the group to the other account instead).';
      return refuse(reply, 422, { error: other, problems: [other] });
    }
    return { ok: true, strategy: await s.setGroup(id, g.id) };
  });

  /**
   * The master switch for the whole scheduler.
   *
   * Off by default and stored, so it survives a restart. Turning it on is the
   * moment this desk starts trading without being asked, which is worth being
   * a deliberate act with its own button.
   */
  app.post('/api/strategies/scheduler', async (req, reply) => {
    const { on } = (req.body ?? {}) as { on?: boolean };
    if (typeof on !== 'boolean') { reply.code(400); return { error: 'on must be true or false' }; }
    if (on && svc.mode === 'live' && !svc.canGoLive) {
      return refuse(reply, 409, { error: 'The desk cannot reach the exchange; the scheduler would only fail.' });
    }
    await svc.settings.set('scheduler_enabled', on ? '1' : '0');
    return { ok: true, schedulerOn: on };
  });

  // The desk-wide "at most open at once": one number over every strategy; 0 takes the cap off.
  app.post('/api/strategies/max-open', async (req, reply) => {
    const body = (req.body ?? {}) as { max?: unknown; accountId?: unknown; groupId?: unknown };
    const { max } = body;
    // The cap is one account's (5 Oct 2026): the account named -- the screen's tab -- else the one the desk is on. Or a
    // group's own (8 Nov 2026): under its account's, over its own strategies; null is back to the account's.
    const scope = await settingScope(body, reply);
    if ('refused' in scope) return scope.refused;
    const { account, group } = scope;
    if (group && max === null) {
      await svc.settings.set(scope.key(GLOBAL_MAX_OPEN_KEY), '');
      return { ok: true, signalMaxOpen: null, ...groupAnswer(group) };
    }
    // Held to what those strategies, switched on, allow between them: a cap above that can never bind.
    const its = (await strategyStore().all()).filter((x) => (group ? x.groupId === group.id : belongs(x, account)));
    let problem = globalMaxOpenProblem(max, signalEntriesAllowed(its));
    if (!problem && group) {
      const ceiling = globalMaxOpenOf(accountSetting(svc.settings, GLOBAL_MAX_OPEN_KEY, account));
      if (max === 0) problem = 'A group\'s own at most open is 1 or more: clear it to take the account\'s.';
      else if (ceiling > 0 && (max as number) > ceiling) problem = `The account allows ${ceiling} at once: a group's own limit above it changes nothing. Enter ${ceiling} or less.`;
    }
    if (problem) return refuse(reply, 422, { error: problem, problems: [problem] });
    await svc.settings.set(scope.key(GLOBAL_MAX_OPEN_KEY), String(max));
    return { ok: true, signalMaxOpen: max as number, ...groupAnswer(group) };
  });

  /*
   * The most open on one strike, this account's (or a group's), by one of two rules (owner, 26 Nov 2026: "% and fixed"):
   *   {pct: 12}    per cent of "at most open", 1 to 100 -- and any fixed number cleared, so the per cent is the rule;
   *   {fixed: 48}  a fixed number of trades a strike, 1 to 48 -- the per cent kept as it was, unused while this is set;
   *   {pct: null}  both back to none of their own: the default per cent (10), or the group takes its account's.
   * Checked whole before anything is written: a refused ask changes nothing. The fixed number is written last when set
   * and cleared first when going back, so a reader between the two writes sees one rule or the other, never neither.
   */
  app.post('/api/strategies/strike-max', async (req, reply) => {
    const body = (req.body ?? {}) as { pct?: unknown; fixed?: unknown; accountId?: unknown; groupId?: unknown };
    const scope = await settingScope(body, reply);
    if ('refused' in scope) return scope.refused;
    const { account, group } = scope;
    if (body.fixed !== undefined && body.pct !== undefined) {
      const problem = 'Send the per cent or the fixed number, not both.';
      return refuse(reply, 422, { error: problem, problems: [problem] });
    }
    if (body.fixed !== undefined && body.fixed !== null) {
      const problem = strikeFixedProblem(body.fixed);
      if (problem) return refuse(reply, 422, { error: problem, problems: [problem] });
      await svc.settings.set(scope.key(STRIKE_FIXED_KEY), String(body.fixed));
    } else {
      const most = body.pct === undefined ? null : body.pct;
      const problem = strikeMaxProblem(most);
      if (problem) return refuse(reply, 422, { error: problem, problems: [problem] });
      await svc.settings.set(scope.key(STRIKE_FIXED_KEY), '');
      // {fixed: null} alone is "back to the per cent as it is": the per cent is left as saved.
      if (body.pct !== undefined || body.fixed === undefined) await svc.settings.set(scope.key(STRIKE_MAX_KEY), most === null ? '' : String(most));
    }
    return {
      ok: true,
      signalStrikeMaxPct: strikeMaxOf(accountSetting(svc.settings, STRIKE_MAX_KEY, account)),
      signalStrikeFixed: strikeFixedOf(accountSetting(svc.settings, STRIKE_FIXED_KEY, account)),
      ...groupAnswer(group),
    };
  });

  // What a signal does at a full strike, this account's: 'next' (the next strike out) or 'skip'; null is back to the default.
  app.post('/api/strategies/strike-full', async (req, reply) => {
    const body = (req.body ?? {}) as { mode?: unknown; accountId?: unknown; groupId?: unknown };
    const { mode } = body;
    const scope = await settingScope(body, reply);
    if ('refused' in scope) return scope.refused;
    const { account, group } = scope;
    const want = mode === undefined ? null : mode;
    const problem = strikeFullProblem(want);
    if (problem) return refuse(reply, 422, { error: problem, problems: [problem] });
    await svc.settings.set(scope.key(STRIKE_FULL_KEY), want === null ? '' : String(want));
    return { ok: true, signalStrikeFull: strikeFullOf(accountSetting(svc.settings, STRIKE_FULL_KEY, account)), ...groupAnswer(group) };
  });

  /**
   * The fill window, this account's (owner, 28 Oct 2026): `{ seconds: { "3m": 90, ... } }`, whole seconds from 10 to 1800 a
   * time frame; one left out keeps the default; `null` is every time frame back to the default. The runner reads it at
   * each signal, so it counts from the next one.
   */
  app.post('/api/strategies/zone-fresh', async (req, reply) => {
    const body = (req.body ?? {}) as { seconds?: unknown; accountId?: unknown; groupId?: unknown };
    const { seconds } = body;
    const scope = await settingScope(body, reply);
    if ('refused' in scope) return scope.refused;
    const { account, group } = scope;
    const want = seconds === undefined ? null : seconds;
    const problem = zoneFreshProblem(want);
    if (problem) return refuse(reply, 422, { error: problem, problems: [problem] });
    await svc.settings.set(scope.key(ZONE_FRESH_KEY), want === null ? '' : JSON.stringify(want));
    return { ok: true, signalZoneFreshS: zoneFreshOf(accountSetting(svc.settings, ZONE_FRESH_KEY, account)), ...groupAnswer(group) };
  });

  /**
   * The momentum guard, this account's (owner, 30 Oct 2026): `{ guard: { on: true, pts: 250 } }`, whole points from 50 to
   * 2000, or `{ guard: { on: true, unit: 'pct', pct: 0.25 } }`, a per cent of the perp's price (14 Nov 2026); `null` is
   * back to the default, off. The runner reads it at each signal, so it counts from the next one. Since 21 Nov 2026 it may
   * also say `sides: 'ce' | 'both'`, `q15: { on, pct }` (the last 15 minutes), `iv: { on, pts }` (the IV spike guard) and
   * `bid: { on, min }` (the thin-bid guard); whatever it leaves out is kept as saved.
   */
  app.post('/api/strategies/momentum-guard', async (req, reply) => {
    const body = (req.body ?? {}) as { guard?: unknown; accountId?: unknown; groupId?: unknown };
    const { guard } = body;
    const scope = await settingScope(body, reply);
    if ('refused' in scope) return scope.refused;
    const { account, group } = scope;
    const want = guard === undefined ? null : guard;
    const problem = momentumGuardProblem(want);
    if (problem) return refuse(reply, 422, { error: problem, problems: [problem] });
    // Both numbers are kept whichever is in force, and each guard the screen did not send (21 Nov 2026) stays as it was:
    // what was saved before stands for what is not sent.
    const was = momentumGuardOf(svc.settings.get(scope.key(MOMENTUM_GUARD_KEY)) || accountSetting(svc.settings, MOMENTUM_GUARD_KEY, account));
    await svc.settings.set(scope.key(MOMENTUM_GUARD_KEY), want === null ? ''
      : JSON.stringify(momentumGuardMerged(want as Record<string, unknown>, was)));
    return { ok: true, signalMomentumGuard: momentumGuardOf(accountSetting(svc.settings, MOMENTUM_GUARD_KEY, account)), ...groupAnswer(group) };
  });

  /**
   * Making room at the cap, this account's (owner, 16 Nov 2026; `CAP_SWAP_KEY`): `{ swap: { on: true, pct: 70, perMin: 20 } }`
   * -- a whole per cent from 50 to 95, and 1 to 120 buy-backs a minute; `null` is back to the default, off. The runner reads
   * it at each signal, so it counts from the next one.
   */
  app.post('/api/strategies/cap-swap', async (req, reply) => {
    const body = (req.body ?? {}) as { swap?: unknown; accountId?: unknown; groupId?: unknown };
    const scope = await settingScope(body, reply);
    if ('refused' in scope) return scope.refused;
    const { account, group } = scope;
    const want = body.swap === undefined ? null : body.swap;
    const problem = capSwapProblem(want);
    if (problem) return refuse(reply, 422, { error: problem, problems: [problem] });
    const was = capSwapOf(svc.settings.get(scope.key(CAP_SWAP_KEY)) || accountSetting(svc.settings, CAP_SWAP_KEY, account));
    const { on, pct, perMin } = (want ?? {}) as { on?: boolean; pct?: number; perMin?: number };
    await svc.settings.set(scope.key(CAP_SWAP_KEY), want === null ? '' : JSON.stringify({ on, pct: pct ?? was.pct, perMin: perMin ?? was.perMin }));
    return { ok: true, signalCapSwap: capSwapOf(accountSetting(svc.settings, CAP_SWAP_KEY, account)), ...groupAnswer(group) };
  });

  /**
   * Swap on every signal, this account's (owner, 20 Nov 2026; `SIGNAL_SWAP_KEY`): `{ swap: { on: true, pct: 90, perMin: 20 } }`
   * -- a whole per cent from 50 to 99, and 1 to 120 buy-backs a minute; `null` is back to the default, off. Per account
   * only (the owner: "account wise"): a group's own is refused. The runner reads it at each signal.
   */
  app.post('/api/strategies/signal-swap', async (req, reply) => {
    const body = (req.body ?? {}) as { swap?: unknown; accountId?: unknown; groupId?: unknown };
    if (body.groupId !== undefined && body.groupId !== null && body.groupId !== '') {
      return refuse(reply, 422, { error: 'Swap on every signal is set per account, not per group.', problems: ['Swap on every signal is set per account, not per group.'] });
    }
    const scope = await settingScope(body, reply);
    if ('refused' in scope) return scope.refused;
    const { account } = scope;
    const want = body.swap === undefined ? null : body.swap;
    const problem = signalSwapProblem(want);
    if (problem) return refuse(reply, 422, { error: problem, problems: [problem] });
    const was = signalSwapOf(accountSetting(svc.settings, SIGNAL_SWAP_KEY, account));
    const { on, pct, perMin, sessions } = (want ?? {}) as { on?: boolean; pct?: number; perMin?: number; sessions?: SwapSession[] };
    // The time rows (30 Nov 2026) are kept only when sent: a screen from before them sends one % and means it all day.
    // With rows, `pct` is the first row's unless sent -- what a reader that knows no rows falls back on.
    const rows = sessions?.map(({ from, to, pct: p }) => ({ from, to, pct: p })).sort((a, b) => a.from.localeCompare(b.from));
    await svc.settings.set(scope.key(SIGNAL_SWAP_KEY), want === null ? '' : JSON.stringify({
      on, pct: pct ?? rows?.[0]?.pct ?? was.pct, perMin: perMin ?? was.perMin, ...(rows ? { sessions: rows } : {}),
    }));
    return { ok: true, signalSwap: signalSwapOf(accountSetting(svc.settings, SIGNAL_SWAP_KEY, account)) };
  });

  /**
   * Re-entry after an option exit, this account's (owner, 1 Nov 2026): `{ reentry: { sl: rule, tgt: rule } }`, each rule
   * `{ on, from, to, entries }` -- its IST time range and how many trades (1-4) one exit opens, each at the strategy's own
   * lots, with no most in a row (2 Nov 2026); `null` is back to the default, both off. The runner reads it at each exit, so
   * it counts from the next one.
   */
  app.post('/api/strategies/reentry', async (req, reply) => {
    const body = (req.body ?? {}) as { reentry?: unknown; accountId?: unknown; groupId?: unknown };
    const { reentry } = body;
    const scope = await settingScope(body, reply);
    if ('refused' in scope) return scope.refused;
    const { account, group } = scope;
    const want = reentry === undefined ? null : reentry;
    const problem = reentryProblem(want);
    if (problem) return refuse(reply, 422, { error: problem, problems: [problem] });
    // Kept as read back: the two rules and their own fields, nothing else that came with them -- and a page that sends
    // no `entries` (one loaded before 2 Nov) leaves the number saved as it was, not back at one.
    const whole = want === null ? null : reentryKeepingEntries(want, reentryOf((group ? svc.settings.get(scope.key(REENTRY_KEY)) || null : null) ?? accountSetting(svc.settings, REENTRY_KEY, account)));
    await svc.settings.set(scope.key(REENTRY_KEY), whole === null ? '' : JSON.stringify(reentryOf(JSON.stringify(whole))));
    return { ok: true, signalReentry: reentryOf(accountSetting(svc.settings, REENTRY_KEY, account)), ...groupAnswer(group) };
  });

  // One side's own limit under the cap: per cent of "at most open" for calls, or for puts; null is back to the default.
  app.post('/api/strategies/side-max', async (req, reply) => {
    const body = (req.body ?? {}) as { side?: unknown; pct?: unknown; accountId?: unknown; groupId?: unknown };
    const { side, pct } = body;
    if (side !== 'CE' && side !== 'PE') return refuse(reply, 422, { error: 'side must be CE or PE', problems: ['side must be CE or PE'] });
    const scope = await settingScope(body, reply);
    if ('refused' in scope) return scope.refused;
    const { account, group } = scope;
    const most = pct === undefined ? null : pct;
    const problem = sideMaxProblem(most);
    if (problem) return refuse(reply, 422, { error: problem, problems: [problem] });
    // Stored empty for "the default": read back as that (`sideMaxOf`), on this account alone.
    await svc.settings.set(scope.key(SIDE_MAX_KEYS[side]), most === null ? '' : String(most));
    return {
      ok: true,
      signalSideMaxPct: {
        CE: sideMaxOf(accountSetting(svc.settings, SIDE_MAX_KEYS.CE, account)),
        PE: sideMaxOf(accountSetting(svc.settings, SIDE_MAX_KEYS.PE, account)),
      },
      ...groupAnswer(group),
    };
  });

  /** The run journal on its own, for the history panel. */
  app.get('/api/strategies/runs', async (req) => {
    const runs = await strategyStore().runs(200);
    const mine = await ofAccount(accountOf(req.query));
    return { runs: mine ? runs.filter((r) => mine.has(r.strategyId)) : runs };
  });
}

/** The contract with the most open trades on it, and how many; null with none open. */
function busiestOf(open: readonly { plan: { symbol: string } }[]): { symbol: string; open: number } | null {
  const by = new Map<string, number>();
  for (const t of open) by.set(t.plan.symbol, (by.get(t.plan.symbol) ?? 0) + 1);
  let top: { symbol: string; open: number } | null = null;
  for (const [symbol, n] of by) if (!top || n > top.open) top = { symbol, open: n };
  return top;
}

/** An id no strategy has had -- live or deleted with its record kept (`idTaken`) -- from the one wanted, a number after it. */
async function freshStrategyId(s: { idTaken: (id: string) => Promise<boolean> }, wanted: string): Promise<string> {
  let id = wanted;
  for (let n = 2; await s.idTaken(id); n++) id = `${wanted}-${n}`.slice(0, 48);
  return id;
}

/**
 * A strategy's settings as a copy takes them: live orders off (2 Oct 2026: a copy is a draft, looked at before it trades),
 * and its methods' daily update without the original's last run (22 Oct 2026) -- carried over, the copy read as updated
 * already that day and was not, and showed the original's update as its own.
 */
function copiedConfig(c: StrategyConfig): StrategyConfig {
  if (c.trigger !== 'signal') return c;
  const sig = c.signal;
  const auto = sig?.autoMethods;
  const { last: _last, ...fresh } = auto ?? {};
  return { ...c, liveOrders: false, ...(sig ? { signal: { ...sig, ...(auto ? { autoMethods: fresh as typeof auto } : {}) } } : {}) };
}
