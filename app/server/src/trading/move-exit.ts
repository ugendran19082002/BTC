import type { TradeRecord } from './engine.js';

/**
 * The BTC-move exit (owner, 22 Nov 2026: "build panu best practice"): a sale bought back when BTC runs against it, before
 * its option stop -- for the strikes near the market only.
 *
 * On 22 Nov BTC rose 59,726 → 60,372 (+1.1%) in seven minutes at 14:00 IST, three and a half hours before expiry, and
 * the calls a strike or two out went from ~50 to ~250. The desk's "… time" strategies skip the perp's stop, so their
 * option stop (340% after 13:00) was all there was: 469 stops at 300% or more that day, the largest 938%. A 30-day
 * replay with every setting (docs/research/2026-11-22-sl-jump-study.md) found this rule the best of 41 tried:
 *
 *   BTC against the sale by `pct`% within `minutes` (measured from the entry at most), and the strike within `nearPct`%
 *   of BTC now → bought back at once. 0.8% / 10m / 1.5%: +₹17.9k over 30 days, loss days 3 → 1, stop losses ₹37k less,
 *   the 600%+ stops of 22 Nov 88 → 13. It fired on five days of thirty and changed nothing on the others.
 *
 * "Against": a call sold loses as BTC rises, a put sold as it falls. "Near": the far strikes are left -- they seldom
 * blow up and mostly expire cheap; buying them back only spends the spread (whole-side exits: 2,954 over five days;
 * near only: 1,783, and ₹6.6k more). The closes go the session square-off's way (`TradingService.closeAll`): worst
 * first, a few hands, never two on one contract, the quota gate.
 *
 * Default off; set per account. Reads only what the desk holds in memory -- the perp's price as the socket last heard it,
 * sampled here every few seconds -- and never asks Delta anything until it closes.
 */

/**
 * The setting, kept per account (`MOVE_EXIT_KEY`): off, or the move, its window and how near a strike must be -- and the
 * hours it watches (owner, 22 Nov 2026: "from 12:00 time setting build panu"). `from` / `to`: "HH:MM" IST within the
 * desk's day, which runs 17:30 to the 17:30 expiry; null or absent: from the day's start / to the expiry. A setting kept
 * before the hours existed has neither, and watches all day as it did.
 */
export type MoveExit = {
  on: boolean; pct: number; minutes: number; nearPct: number; from?: string | null; to?: string | null;
  /**
   * Its numbers by time of day (owner, 30 Nov 2026: "1.3 morning until 12 pm, after 1.5 afternoon -- btc move exit %, ui
   * backend db"): each row from `from` (inclusive) to `to` (exclusive; null, the 17:30 expiry), in the desk's 17:30 day,
   * with its own move, window and nearness; no two rows overlap. With rows, they decide -- the numbers and hours above are
   * not read -- and a moment no row covers is not watched. Absent or empty: the numbers above, as before.
   */
  sessions?: MoveSession[];
  /**
   * The OI check (owner, 14 Dec 2026: "fake move ku exit adika kudathu"): a move-exit hit is let go -- the sale stays, its own
   * stop still guards it -- while the perp's open interest (`perp_snapshots.oi_usd`, every 5 minutes) has risen more than
   * `pct`% over the last `minutes`: new positions piling into the move, which the 13 Oct - 13 Dec replay found mostly
   * runs back (2 and 8 Dec). +₹2,224, ₹895 less loss, loss days 6 → 5; 3 days better, 3 worse. Absent or off: not read.
   * The slow exit below is not held back by it.
   */
  oiSkip?: MoveOiSkip | null;
  /**
   * The slow exit (owner, 14 Dec 2026): a second, slower test beside the fast one -- BTC against the sale by `pct`% within
   * `minutes` (from the entry at most), the strike within `nearPct`% of BTC, in its own hours (`from` / `to`, the 17:30
   * day). Either test buys back. 1.5% / 90 min / 1.7% from 09:00 over 13 Oct - 13 Dec: +₹5,313, ₹8,711 less loss, worst
   * day −6,037 → −5,119. Watched only while the move exit is on; its hours are its own, not the rows'.
   */
  slow?: MoveSlow | null;
};
export type MoveOiSkip = { on: boolean; pct: number; minutes: number };
export type MoveSlow = {
  on: boolean; pct: number; minutes: number; nearPct: number; from?: string | null; to?: string | null;
  /**
   * Judged on the finished minute's average price (owner, 14 Dec 2026: at 14:11:54 one stray print, 46,850 -- under the
   * minute's own low -- fired it on Medium alone, −1.504% against a 1.50% line; the other three looked a second later and
   * saw −1.42%): BTC now = the last finished minute's vwap (`trade_flow_1m`), BTC then = the minute finished before the
   * window's start -- as the replay reads it. Every account sees the same two numbers. Absent or false: the last print, as
   * before.
   */
  minute?: boolean;
};
/** What the 14 Dec study chose, offered when switched on; off until then. */
export const MOVE_OI_SKIP_DEFAULT: MoveOiSkip = { on: false, pct: 0, minutes: 30 };
export const MOVE_SLOW_DEFAULT: MoveSlow = { on: false, pct: 1.5, minutes: 90, nearPct: 1.7, from: '09:00', to: null };
export const MOVE_OI_PCT_MIN = 0, MOVE_OI_PCT_MAX = 10;
export const MOVE_OI_MINUTES_MIN = 5, MOVE_OI_MINUTES_MAX = 120;
export const MOVE_SLOW_MINUTES_MIN = 10, MOVE_SLOW_MINUTES_MAX = 180;
export type MoveSession = { from: string; to: string | null; pct: number; minutes: number; nearPct: number };
export const MOVE_MAX_SESSIONS = 6;
export const MOVE_EXIT_KEY = 'signal_move_exit';
/**
 * What the study chose, offered when it is switched on: 0.8% in 10 minutes, strikes within 1.5%, from 09:00 -- the
 * 45-day grid and hour steps (docs/research/2026-11-22-sl-jump-study.md §12): +₹18.9k with no day worse than now. It keeps
 * a 09:00-10:00 run (4 Nov) and drops two 08:00-09:00 false alarms; three events set that hour, so from 12:00 (+₹14.9k,
 * none worse) is the cautious choice on the card. Off until then.
 */
export const MOVE_EXIT_DEFAULT: MoveExit = { on: false, pct: 0.8, minutes: 10, nearPct: 1.5, from: '09:00', to: null };
/** The desk's day starts at the expiry before: 17:30 IST. A clock time is placed in the day by minutes since then. */
export const DAY_OPEN_MIN = 17 * 60 + 30;
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
/** Minutes since the day opened (17:30 IST) of a clock time, 0-1439. */
const sinceOpen = (m: number) => (m - DAY_OPEN_MIN + 1440) % 1440;
const IST_MS = 19_800_000;
/** Whether a moment falls in the hours the setting watches: from `from` (inclusive) to `to` (exclusive), in the 17:30 day. */
export function inMoveHours(s: Pick<MoveExit, 'from' | 'to'>, ms: number): boolean {
  const at = sinceOpen(Math.floor(((ms + IST_MS) % 86_400_000) / 60_000));
  if (s.from && at < sinceOpen(minutesOf(s.from))) return false;
  if (s.to && at >= sinceOpen(minutesOf(s.to))) return false;
  return true;
}
/**
 * The numbers in force at a moment: the row it falls in where there are rows (none: not watched then, null), else the
 * setting's own while in its hours (out of them, null).
 */
export function moveSettingAt(s: MoveExit, ms: number): MoveExit | null {
  if (s.sessions && s.sessions.length) {
    const r = s.sessions.find((x) => inMoveHours(x, ms));
    return r ? { on: s.on, pct: r.pct, minutes: r.minutes, nearPct: r.nearPct, from: r.from, to: r.to } : null;
  }
  return inMoveHours(s, ms) ? s : null;
}
/** The rows in the day's order (17:30 first). */
const byDay = (rows: readonly MoveSession[]) => [...rows].sort((a, b) => sinceOpen(minutesOf(a.from)) - sinceOpen(minutesOf(b.from)));
/** Where a row ends in the 17:30 day: its `to`, or the expiry (1440). */
const endOf = (r: Pick<MoveSession, 'to'>) => (r.to ? sinceOpen(minutesOf(r.to)) || 1440 : 1440);

/** The ranges a setting may take: typo guards. */
export const MOVE_PCT_MIN = 0.2, MOVE_PCT_MAX = 5;
export const MOVE_MINUTES_MIN = 1, MOVE_MINUTES_MAX = 60;
export const MOVE_NEAR_MIN = 0.2, MOVE_NEAR_MAX = 10;
/** How often the watch looks. A look is memory only: open trades, the perp's samples. */
export const MOVE_EXIT_TICK_MS = 5_000;
/** The perp's price is only "now" if the socket heard it this recently; else nothing is judged. */
export const MOVE_PERP_FRESH_MS = 15_000;
/** How long the perp's samples are kept: the longest window (the slow exit's, 14 Dec 2026) and a margin. */
export const MOVE_HISTORY_MS = (MOVE_SLOW_MINUTES_MAX + 5) * 60_000;

/** What is wrong with a setting, in words; empty when it can be kept. */
export function moveExitProblems(x: unknown): string[] {
  if (!x || typeof x !== 'object') return ['Give the switch, the move, the minutes and how near.'];
  const v = x as Partial<MoveExit>;
  const bad: string[] = [];
  const num = (n: unknown, lo: number, hi: number) => typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi;
  if (typeof v.on !== 'boolean') bad.push('The switch is on or off.');
  if (!num(v.pct, MOVE_PCT_MIN, MOVE_PCT_MAX)) bad.push(`The BTC move is ${MOVE_PCT_MIN}% to ${MOVE_PCT_MAX}%.`);
  if (!num(v.minutes, MOVE_MINUTES_MIN, MOVE_MINUTES_MAX) || !Number.isInteger(v.minutes)) bad.push(`The window is ${MOVE_MINUTES_MIN} to ${MOVE_MINUTES_MAX} whole minutes.`);
  if (!num(v.nearPct, MOVE_NEAR_MIN, MOVE_NEAR_MAX)) bad.push(`How near a strike must be is ${MOVE_NEAR_MIN}% to ${MOVE_NEAR_MAX}% of BTC.`);
  const time = (t: unknown) => t === undefined || t === null || (typeof t === 'string' && HHMM.test(t));
  if (!time(v.from)) bad.push('From is a time, HH:MM (IST), or all day.');
  if (!time(v.to)) bad.push('Until is a time, HH:MM (IST), or the expiry.');
  if (typeof v.from === 'string' && typeof v.to === 'string' && HHMM.test(v.from) && HHMM.test(v.to)
    && sinceOpen(minutesOf(v.from)) >= sinceOpen(minutesOf(v.to))) {
    bad.push(`From must come before until in the desk's day (17:30 to 17:30): ${v.from} – ${v.to}.`);
  }
  if (v.sessions !== undefined && v.sessions !== null) {
    if (!Array.isArray(v.sessions)) bad.push('The rows by time are a list.');
    else if (v.sessions.length > MOVE_MAX_SESSIONS) bad.push(`At most ${MOVE_MAX_SESSIONS} rows by time.`);
    else {
      let rowsOk = true;
      for (const [i, r] of v.sessions.entries()) {
        const x = (r ?? {}) as Partial<MoveSession>;
        const at = `Row ${i + 1}`;
        if (typeof x.from !== 'string' || !HHMM.test(x.from)) { bad.push(`${at}: from is a time, HH:MM (IST).`); rowsOk = false; continue; }
        if (!(x.to === null || x.to === undefined || (typeof x.to === 'string' && HHMM.test(x.to)))) { bad.push(`${at}: until is a time, HH:MM (IST), or the expiry.`); rowsOk = false; continue; }
        if (typeof x.to === 'string' && sinceOpen(minutesOf(x.from)) >= endOf(x as MoveSession)) { bad.push(`${at}: from must come before until (${x.from} – ${x.to}).`); rowsOk = false; }
        if (!num(x.pct, MOVE_PCT_MIN, MOVE_PCT_MAX)) { bad.push(`${at}: the BTC move is ${MOVE_PCT_MIN}% to ${MOVE_PCT_MAX}%.`); rowsOk = false; }
        if (!num(x.minutes, MOVE_MINUTES_MIN, MOVE_MINUTES_MAX) || !Number.isInteger(x.minutes)) { bad.push(`${at}: the window is ${MOVE_MINUTES_MIN} to ${MOVE_MINUTES_MAX} whole minutes.`); rowsOk = false; }
        if (!num(x.nearPct, MOVE_NEAR_MIN, MOVE_NEAR_MAX)) { bad.push(`${at}: how near a strike must be is ${MOVE_NEAR_MIN}% to ${MOVE_NEAR_MAX}% of BTC.`); rowsOk = false; }
      }
      if (rowsOk) {
        const s = byDay(v.sessions as MoveSession[]);
        for (let i = 1; i < s.length; i++) {
          if (sinceOpen(minutesOf(s[i]!.from)) < endOf(s[i - 1]!)) bad.push(`The rows ${s[i - 1]!.from} – ${s[i - 1]!.to ?? '17:30'} and ${s[i]!.from} – ${s[i]!.to ?? '17:30'} overlap.`);
        }
      }
    }
  }
  if (v.oiSkip !== undefined && v.oiSkip !== null) {
    const o = (typeof v.oiSkip === 'object' ? v.oiSkip : {}) as Partial<MoveOiSkip>;
    if (typeof o.on !== 'boolean') bad.push('The OI check is on or off.');
    if (!num(o.pct, MOVE_OI_PCT_MIN, MOVE_OI_PCT_MAX)) bad.push(`The OI rise is ${MOVE_OI_PCT_MIN}% to ${MOVE_OI_PCT_MAX}%.`);
    if (!num(o.minutes, MOVE_OI_MINUTES_MIN, MOVE_OI_MINUTES_MAX) || !Number.isInteger(o.minutes)) bad.push(`The OI window is ${MOVE_OI_MINUTES_MIN} to ${MOVE_OI_MINUTES_MAX} whole minutes.`);
  }
  if (v.slow !== undefined && v.slow !== null) {
    const o = (typeof v.slow === 'object' ? v.slow : {}) as Partial<MoveSlow>;
    if (typeof o.on !== 'boolean') bad.push('The slow exit is on or off.');
    if (!num(o.pct, MOVE_PCT_MIN, MOVE_PCT_MAX)) bad.push(`The slow exit's BTC move is ${MOVE_PCT_MIN}% to ${MOVE_PCT_MAX}%.`);
    if (!num(o.minutes, MOVE_SLOW_MINUTES_MIN, MOVE_SLOW_MINUTES_MAX) || !Number.isInteger(o.minutes)) bad.push(`The slow exit's window is ${MOVE_SLOW_MINUTES_MIN} to ${MOVE_SLOW_MINUTES_MAX} whole minutes.`);
    if (!num(o.nearPct, MOVE_NEAR_MIN, MOVE_NEAR_MAX)) bad.push(`How near a strike must be for the slow exit is ${MOVE_NEAR_MIN}% to ${MOVE_NEAR_MAX}% of BTC.`);
    if (o.minute !== undefined && typeof o.minute !== 'boolean') bad.push('The slow exit\'s minute average is on or off.');
    if (!time(o.from)) bad.push('The slow exit\'s from is a time, HH:MM (IST), or all day.');
    if (!time(o.to)) bad.push('The slow exit\'s until is a time, HH:MM (IST), or the expiry.');
    if (typeof o.from === 'string' && typeof o.to === 'string' && HHMM.test(o.from) && HHMM.test(o.to)
      && sinceOpen(minutesOf(o.from)) >= sinceOpen(minutesOf(o.to))) {
      bad.push(`The slow exit's from must come before until (${o.from} – ${o.to}).`);
    }
  }
  return bad;
}

/** A setting as kept: its hours null for none, its rows in the day's order -- and no `sessions` at all without rows. */
export function keptMoveExit(v: MoveExit): MoveExit {
  const rows = v.sessions && v.sessions.length
    // An until of 17:30 is the expiry itself: kept as null, the way the hours say it.
    ? byDay(v.sessions).map((r) => ({ from: r.from, to: r.to && r.to !== '17:30' ? r.to : null, pct: r.pct, minutes: r.minutes, nearPct: r.nearPct }))
    : null;
  return {
    on: v.on, pct: v.pct, minutes: v.minutes, nearPct: v.nearPct, from: v.from ?? null, to: v.to ?? null, ...(rows ? { sessions: rows } : {}),
    // The OI check and the slow exit (14 Dec 2026): kept only when given, so a setting from before them reads as it was.
    ...(v.oiSkip ? { oiSkip: { on: v.oiSkip.on, pct: v.oiSkip.pct, minutes: v.oiSkip.minutes } } : {}),
    ...(v.slow ? { slow: {
      on: v.slow.on, pct: v.slow.pct, minutes: v.slow.minutes, nearPct: v.slow.nearPct, from: v.slow.from ?? null, to: v.slow.to && v.slow.to !== '17:30' ? v.slow.to : null,
      ...(typeof v.slow.minute === 'boolean' ? { minute: v.slow.minute } : {}),
    } } : {}),
  };
}

/** A kept setting, read: anything that will not read is off, with the study's numbers. */
export function parseMoveExit(raw: string | null | undefined): MoveExit {
  if (!raw) return MOVE_EXIT_DEFAULT;
  try {
    const v = JSON.parse(raw) as MoveExit;
    return moveExitProblems(v).length ? MOVE_EXIT_DEFAULT : keptMoveExit(v);
  } catch {
    return MOVE_EXIT_DEFAULT;
  }
}

/** One sale the rule buys back, and why in numbers. `slow`: named by the slow exit (14 Dec 2026), not the fast one. */
export type MovePick = { tradeId: string; side: 'CE' | 'PE'; strike: number; movePct: number; fromPx: number; nowPx: number; nearPct: number; slow?: true };

/**
 * The sales to buy back now (pure): each open short on a strategy, not already closing, whose side BTC has run against by
 * `pct`% since `max(now − minutes, its entry)`, with its strike within `nearPct`% of BTC now. `pxAt` is the perp's price
 * at or before a moment, null where it is not known -- and nothing is judged on a price not known.
 */
export function movePicks(
  trades: readonly Pick<TradeRecord, 'state' | 'plan'>[],
  s: MoveExit,
  now: number,
  nowPx: number,
  pxAt: (ms: number) => number | null,
): MovePick[] {
  // The numbers in force now: the row this moment is in, or the setting's own in its hours (30 Nov 2026).
  const at = s.on ? moveSettingAt(s, now) : null;
  if (!at || !(nowPx > 0)) return [];
  s = at;
  const out: MovePick[] = [];
  for (const t of trades) {
    const { state, plan } = t;
    if (state.position >= 0 || state.closing || plan.action === 'buy' || plan.origin !== 'strategy') continue;
    const side = plan.expect?.optionSide ?? plan.optionSide;
    const strike = plan.expect?.strike;
    if ((side !== 'CE' && side !== 'PE') || !(typeof strike === 'number' && strike > 0)) continue;
    const near = (Math.abs(strike - nowPx) / nowPx) * 100;
    if (near > s.nearPct) continue;
    const enteredAt = firstEntryAt(state) ?? now;
    const fromPx = pxAt(Math.max(now - s.minutes * 60_000, enteredAt));
    if (fromPx === null || !(fromPx > 0)) continue;
    const movePct = ((nowPx - fromPx) / fromPx) * 100;
    const against = side === 'CE' ? movePct >= s.pct : movePct <= -s.pct;
    if (against) out.push({ tradeId: state.tradeId, side, strike, movePct, fromPx, nowPx, nearPct: near });
  }
  return out;
}

/**
 * The sales the slow exit names now (pure, 14 Dec 2026): as `movePicks`, with the slow numbers and the slow hours; nothing
 * while the move exit or the slow exit is off, or outside its hours.
 */
export function slowPicks(
  trades: readonly Pick<TradeRecord, 'state' | 'plan'>[],
  s: MoveExit,
  now: number,
  nowPx: number,
  pxAt: (ms: number) => number | null,
): MovePick[] {
  const w = s.slow;
  if (!s.on || !w || !w.on || !inMoveHours(w, now)) return [];
  return movePicks(trades, { on: true, pct: w.pct, minutes: w.minutes, nearPct: w.nearPct, from: null, to: null }, now, nowPx, pxAt)
    .map((p) => ({ ...p, slow: true as const }));
}

/**
 * Whether the OI check lets the fast exit's hits go now (pure): on, a change known, and over the line. A change not known
 * (no snapshot near either end) never holds an exit back.
 */
export const oiHolds = (s: MoveExit, oiChangePct: number | null): boolean =>
  !!s.oiSkip?.on && oiChangePct !== null && Number.isFinite(oiChangePct) && oiChangePct > s.oiSkip.pct;

/** When the trade's position was first sold: its first entry fill, else null. */
function firstEntryAt(state: TradeRecord['state']): number | null {
  const ts = (state.fills ?? []).filter((f) => f.role === 'entry' && f.side === 'sell').map((f) => f.ts).filter((x) => x > 0);
  return ts.length ? Math.min(...ts) : null;
}

/** The close reason the trade keeps, in the desk's words: "btc move exit: BTC +0.84% in 10 min, the 60400 CE 0.3% away". */
export const moveExitWhy = (p: MovePick, minutes: number): string =>
  `btc move exit${p.slow ? ' (slow)' : ''}: BTC ${p.movePct >= 0 ? '+' : ''}${p.movePct.toFixed(2)}% in ${minutes} min against the ${p.strike} ${p.side}, ${p.nearPct.toFixed(1)}% away`;

export type MoveExitDeps = {
  setting: () => MoveExit;
  openTrades: () => Promise<Pick<TradeRecord, 'state' | 'plan'>[]>;
  /** The perp's last trade as the socket heard it, and when; null with none. */
  perpNow: () => { price: number; at: number } | null;
  /** Each sample as it is taken, written for the replay (`market/perp-samples.ts`, 22 Dec 2026); never waited on. */
  record?: (at: number, price: number) => void;
  /** The perp's price in a past minute from the record (`perpAtMinutes`), for a window older than the samples kept. */
  perpAtMinute?: (minute: number) => Promise<number | null>;
  /** The perp's average price in each of these minutes from the record (`perpAverages`): the slow exit by the minute (14 Dec 2026). */
  perpMinutes?: (minutes: number[]) => Promise<Map<number, number>>;
  /**
   * The perp's open interest change, per cent, over the `minutes` before `at − 1 min` (`perp_snapshots.oi_usd`), null when
   * not known: the OI check (14 Dec 2026). Absent: the check never holds an exit back.
   */
  oiChange?: (at: number, minutes: number) => Promise<number | null>;
  /** Said when the OI check lets the fast exit's hits go: at most once a minute. */
  held?: (r: { picks: MovePick[]; oiChangePct: number; s: MoveExit; at: number }) => void;
  /** Buy these back, the session square-off's way, each with its reason. */
  close: (picks: readonly MovePick[], why: (p: MovePick) => string) => Promise<{ closed: string[]; failed: { tradeId: string; reason: string }[] }>;
  /** Said once a look closes anything: the phone, the log. */
  said?: (r: { picks: MovePick[]; closed: number; failed: number; s: MoveExit; at: number }) => void;
  now?: () => number;
};

/**
 * The watch: samples the perp every look, and buys back what `movePicks` names. One close at a time per trade: a trade
 * being closed is not named again until that close is done.
 */
export class MoveExitWatch {
  private samples: { at: number; px: number }[] = [];
  private readonly closing = new Set<string>();
  private readonly minuteCache = new Map<number, number | null>();
  /** The OI change by minute (14 Dec 2026): a DB read once a minute at most, and only when the fast exit has hits. */
  private oiCache: { minute: number; minutes: number; v: number | null } | null = null;
  private heldSaid = -1;
  /** The minutes' average prices read for the slow exit by the minute (14 Dec 2026): only prices known are kept. */
  private readonly vwapCache = new Map<number, number>();
  private ticking = false;
  /** The closes sent by the last look that named any, while they run: for a test to wait on. */
  private running: Promise<void> | null = null;

  constructor(private readonly d: MoveExitDeps) {}

  /** The closes still running, if any; resolved at once when none are. */
  closesDone(): Promise<void> { return this.running ?? Promise.resolve(); }

  private now(): number { return this.d.now ? this.d.now() : Date.now(); }

  /** The perp's price at or before `ms`: the newest sample at or before it, if the samples reach back that far. */
  private sampleAt(ms: number): number | null {
    const xs = this.samples;
    if (!xs.length || xs[0]!.at > ms) return null;
    let lo = 0, hi = xs.length - 1, k = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (xs[m]!.at <= ms) { k = m; lo = m + 1; } else hi = m - 1; }
    // A sample a minute older than the moment is no price for it.
    return k >= 0 && ms - xs[k]!.at <= 60_000 ? xs[k]!.px : null;
  }

  /**
   * The slow exit judged on finished minutes (14 Dec 2026): BTC now = the minute finished before now, BTC then = the minute
   * finished before the window's start (`max(now − minutes, the sale's entry)`), each its average price from the record.
   * Nothing is judged until the last minute is on the record; minutes not known are read together, once.
   */
  private async slowByMinute(trades: readonly Pick<TradeRecord, 'state' | 'plan'>[], s: MoveExit, now: number): Promise<MovePick[]> {
    const w = s.slow;
    if (!s.on || !w?.on || !inMoveHours(w, now) || !this.d.perpMinutes) return [];
    const finished = (ms: number) => Math.floor(ms / 60_000) * 60_000 - 60_000;
    const read = async (ms: readonly number[]) => {
      const want = [...new Set(ms)].filter((m) => !this.vwapCache.has(m));
      if (!want.length) return;
      const got = await this.d.perpMinutes!(want).catch(() => new Map<number, number>());
      for (const [m, v] of got) if (v > 0) this.vwapCache.set(m, v);
      if (this.vwapCache.size > 600) for (const k of [...this.vwapCache.keys()].slice(0, 300)) this.vwapCache.delete(k);
    };
    const last = finished(now);
    await read([last]);
    const nowPx = this.vwapCache.get(last);
    if (nowPx === undefined) return [];
    const need: number[] = [];
    const pxAt = (ms: number): number | null => { const m = finished(ms); const v = this.vwapCache.get(m); if (v === undefined) { need.push(m); return null; } return v; };
    const first = slowPicks(trades, s, now, nowPx, pxAt);
    if (!need.length) return first;
    await read(need);
    return slowPicks(trades, s, now, nowPx, pxAt);
  }

  /** One look. Never throws. Returns the trades it sent to be closed. */
  async tick(): Promise<string[]> {
    if (this.ticking) return [];
    this.ticking = true;
    try {
      const now = this.now();
      const p = this.d.perpNow();
      const fresh = p && p.price > 0 && now - p.at <= MOVE_PERP_FRESH_MS ? p : null;
      if (fresh) {
        this.samples.push({ at: fresh.at, px: fresh.price });
        try { this.d.record?.(fresh.at, fresh.price); } catch { /* a lost sample never stops a look */ }
        while (this.samples.length && now - this.samples[0]!.at > MOVE_HISTORY_MS) this.samples.shift();
      }
      const s = this.d.setting();
      if (!s.on || !fresh) return [];
      const trades = (await this.d.openTrades()).filter((t) => !this.closing.has(t.state.tradeId));
      // Older than the samples kept (a restart): the record's minute, read once a minute.
      const needed = new Set<number>();
      const pxAt = (ms: number): number | null => {
        const got = this.sampleAt(ms);
        if (got !== null) return got;
        const minute = Math.floor(ms / 60_000) * 60_000;
        if (this.minuteCache.has(minute)) return this.minuteCache.get(minute)!;
        needed.add(minute);
        return null;
      };
      // The slow exit by the minute (14 Dec 2026): the finished minutes' average prices, not the last print.
      const byMinute = !!s.slow?.on && !!s.slow.minute;
      let fast = movePicks(trades, s, now, fresh.price, pxAt);
      let slow = byMinute ? await this.slowByMinute(trades, s, now) : slowPicks(trades, s, now, fresh.price, pxAt);
      if (needed.size && this.d.perpAtMinute) {
        for (const m of needed) this.minuteCache.set(m, await this.d.perpAtMinute(m).catch(() => null));
        if (this.minuteCache.size > 240) for (const k of [...this.minuteCache.keys()].slice(0, 120)) this.minuteCache.delete(k);
        fast = movePicks(trades, s, now, fresh.price, pxAt);
        if (!byMinute) slow = slowPicks(trades, s, now, fresh.price, pxAt);
      }
      // The OI check (14 Dec 2026): the fast exit's hits let go while OI is rising into the move; the slow exit's are not.
      if (fast.length && s.oiSkip?.on && this.d.oiChange) {
        const minute = Math.floor(now / 60_000);
        if (!this.oiCache || this.oiCache.minute !== minute || this.oiCache.minutes !== s.oiSkip.minutes) {
          this.oiCache = { minute, minutes: s.oiSkip.minutes, v: await this.d.oiChange(now, s.oiSkip.minutes).catch(() => null) };
        }
        const oi = this.oiCache.v;
        if (oiHolds(s, oi)) {
          if (this.heldSaid !== minute) {
            this.heldSaid = minute;
            try { this.d.held?.({ picks: fast, oiChangePct: oi!, s, at: now }); } catch { /* a message never stops a look */ }
          }
          fast = [];
        }
      }
      const fastIds = new Set(fast.map((x) => x.tradeId));
      const picks = [...fast, ...slow.filter((x) => !fastIds.has(x.tradeId))];
      if (!picks.length) return [];
      // The numbers the picks were judged on: the row in force (30 Nov 2026), for the reason and the message; the slow
      // exit's own (14 Dec 2026) for its picks.
      const used = moveSettingAt(s, now) ?? s;
      const usedSlow: MoveExit = s.slow ? { on: true, pct: s.slow.pct, minutes: s.slow.minutes, nearPct: s.slow.nearPct, from: s.slow.from ?? null, to: s.slow.to ?? null } : used;
      for (const x of picks) this.closing.add(x.tradeId);
      // Not waited on: the closes can take a minute or two, and the perp is sampled on meanwhile.
      const run = (async () => {
        try {
          const done = await this.d.close(picks, (x) => moveExitWhy(x, x.slow ? usedSlow.minutes : used.minutes));
          const closed = new Set(done.closed), failed = new Set(done.failed.map((f) => f.tradeId));
          for (const [group, setting] of [[picks.filter((x) => !x.slow), used], [picks.filter((x) => x.slow), usedSlow]] as const) {
            if (!group.length) continue;
            try {
              this.d.said?.({ picks: group, closed: group.filter((x) => closed.has(x.tradeId)).length, failed: group.filter((x) => failed.has(x.tradeId)).length, s: setting, at: now });
            } catch { /* a message never stops a close */ }
          }
        } catch { /* the trades stay open, with their own stops; the next look may name them again */ } finally {
          for (const x of picks) this.closing.delete(x.tradeId);
        }
      })();
      const tracked: Promise<void> = run.finally(() => { if (this.running === tracked) this.running = null; });
      this.running = tracked;
      return picks.map((x) => x.tradeId);
    } catch {
      return [];
    } finally {
      this.ticking = false;
    }
  }
}
