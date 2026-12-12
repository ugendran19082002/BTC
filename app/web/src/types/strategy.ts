/** The shapes the strategy API returns. Mirrors app/server/src/strategy/types.ts. */

export type PremiumMode = 'atLeast' | 'atMost';
export type LegConfig = 'CE' | 'PE' | 'both';

/**
 * A premium rule, whole (server: PremiumRule). `minOtm` is a condition on
 * distance, counted like a by-strike rule: the premium's own pick stands at
 * OTM n or further out. Else -- nearer than that, or no pick -- the strike
 * `elseOtm` names is sold, which may be the same strike or a different one;
 * absent, it reads as `minOtm`. `minOtm` null or absent: no condition.
 */
export type PremiumRule = {
  mode: PremiumMode; usd: number; fallbackUsd?: number | null;
  minOtm?: number | null; elseOtm?: number | null;
};

/** The strike a premium rule's else sells; null when there is no condition (server: elseOtmOf). */
export const elseOtmOf = (p: Pick<PremiumRule, 'minOtm' | 'elseOtm'>): number | null =>
  (p.minOtm === null || p.minOtm === undefined ? null : (p.elseOtm ?? p.minOtm));

/** The two ways a premium reads, as the form names them: the sign first, since the two are opposites. */
export const PREMIUM_MODE_LABEL: Record<PremiumMode, string> = { atLeast: '≥ Greater or equal', atMost: '≤ Less or equal' };

/** What "at least OTM" starts at when it is switched on. */
export const DEFAULT_MIN_OTM = 6;
export type EntryPrice = 'now' | 'offer' | 'set';

/** How the strike is chosen: by what it pays, or by where it sits. */
export type StrikeRule =
  | 'premium'
  | 'strict'
  /**
   * At the open-interest wall — the heaviest put strike for a PE, the heaviest
   * call strike for a CE, out of the money only.
   *
   * Differently untested from the other two: the premium rule carries a
   * 733-day record, `strict` carries none but is only a way of naming a strike
   * a person already chose, and this one is a claim — that the heaviest strike
   * is a better one to sell. Open interest is the thing `feature_screen.py`
   * tested as a trading rule and rejected. The form says so.
   */
  | 'oiWall'
  /** By delta (8 Oct 2026): the strike nearest the money whose delta is at or under a number. */
  | 'delta'
  /** By distance (8 Oct 2026): the strike nearest the money at least this far from BTC. */
  | 'distance'
  /** By σ (2 Dec 2026): the strike nearest the money at least k expected moves (spot x ATM IV x root of the time left) from BTC. */
  | 'sigma';

/** A delta rule: the delta, as a size, a strike must be at or under (server: DeltaRule). */
/**
 * A delta rule, and -- as a premium rule's (18 Oct 2026) -- the nearest strike it may sell: `minOtm`, with the strike
 * sold instead when its pick sits nearer the money or there is none, `elseOtm` (absent: `minOtm`). Off: no condition.
 */
export type DeltaRule = {
  max: number; minOtm?: number | null; elseOtm?: number | null;
  /**
   * Premium at most this, in dollars (30 Nov 2026, server: DeltaRule.premiumMax): the strike the delta -- or the else --
   * names that pays more is passed over for the first one further out paying this or less. Absent or null: off.
   */
  premiumMax?: number | null;
};
/** What the premium cap starts at when switched on (the owner's figure), and the most it takes (the server's). */
export const DEFAULT_DELTA_PREMIUM_CAP = 45;
export const MAX_DELTA_PREMIUM_CAP = 10_000;
export const MIN_DELTA = 0.01;
export const MAX_DELTA = 0.5;
export const DEFAULT_DELTA: DeltaRule = { max: 0.1 };
/** The quick picks beside the number. */
export const DELTA_PRESETS = [0.05, 0.07, 0.1, 0.15] as const;

/**
 * A distance rule (server: DistanceRule): `pct` percent of BTC all day (`fixed`), or `pct` times the square
 * root of the hours left to the settlement (`time`) -- 0.45 is 2.0% with 20 hours left and 0.6% with 2.
 */
export type DistanceScale = 'fixed' | 'time';
export type DistanceRule = { pct: number; scale: DistanceScale };
export const MAX_DISTANCE_PCT = 20;
export const DEFAULT_DISTANCE: DistanceRule = { pct: 0.45, scale: 'time' };
/** What a rule switched to the other reading starts at: a fixed 1.5% is about what 0.45 asks for with 11 hours left. */
export const DEFAULT_FIXED_DISTANCE_PCT = 1.5;

/** How far from BTC a distance rule asks for with this long left, in percent; null when it needs the time and has none (server: distanceNeeded). */
export function distanceNeeded(d: DistanceRule, hoursToExpiry: number | null | undefined): number | null {
  if (d.scale !== 'time') return d.pct;
  if (hoursToExpiry === null || hoursToExpiry === undefined || !Number.isFinite(hoursToExpiry) || hoursToExpiry < 0) return null;
  return d.pct * Math.sqrt(hoursToExpiry);
}

/** What is wrong with a delta rule -- the server's `deltaProblem`, in its words. */
export function deltaProblem(d: DeltaRule | null | undefined): string | null {
  const max = d?.max;
  if (!(typeof max === 'number' && max >= MIN_DELTA && max <= MAX_DELTA)) return `Delta must be between ${MIN_DELTA.toFixed(2)} and ${MAX_DELTA.toFixed(2)}.`;
  // Its distance condition, held to a premium rule's own limits (the server's words, word for word).
  const otm = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_STRIKE_STEP;
  if (d?.minOtm !== null && d?.minOtm !== undefined) {
    if (!otm(d.minOtm)) return `The nearest strike a delta rule may sell must be OTM 1 to OTM ${MAX_STRIKE_STEP}, or switched off.`;
    if (d.elseOtm !== null && d.elseOtm !== undefined && !otm(d.elseOtm)) return `The else strike must be OTM 1 to OTM ${MAX_STRIKE_STEP}.`;
  }
  const cap = d?.premiumMax;
  if (cap !== null && cap !== undefined && !(typeof cap === 'number' && cap > 0 && cap <= MAX_DELTA_PREMIUM_CAP)) {
    return `The premium cap must be above $0 and at most $${MAX_DELTA_PREMIUM_CAP.toLocaleString('en-US')}, or switched off.`;
  }
  return null;
}

/** What is wrong with a distance rule -- the server's `distanceProblem`, in its words. */
export function distanceProblem(d: DistanceRule | null | undefined): string | null {
  if (!d || typeof d.pct !== 'number' || !(d.pct > 0) || d.pct > MAX_DISTANCE_PCT) {
    return `The distance from BTC must be above 0% and at most ${MAX_DISTANCE_PCT}%.`;
  }
  return d.scale === 'fixed' || d.scale === 'time' ? null : 'The distance must be a fixed percentage, or one that shrinks with the time left.';
}

/**
 * A σ rule (server: SigmaRule): sell the strike nearest the money at least `k` expected moves from BTC. One expected
 * move is spot x the at-the-money IV x the root of the time to the settlement -- the board's own "σ away" figure.
 */
export type SigmaRule = {
  k: number;
  /**
   * 3 Dec 2026 (owner): when no strike k expected moves out pays the minimum premium, sell instead the same side's
   * strike nearest BTC with a delta at or under this. Null or absent: skip that side, as before.
   */
  elseDelta?: number | null;
};
export const MIN_SIGMA = 0.5;
export const MAX_SIGMA = 4;
export const DEFAULT_SIGMA: SigmaRule = { k: 2 };
/** The else delta a ticked box starts at, and the highest one allowed. */
export const DEFAULT_SIGMA_ELSE_DELTA = 0.1;
export const MAX_SIGMA_ELSE_DELTA = 0.5;
/** The quick picks beside the number: what the 2 Dec 2026 study measured. */
export const SIGMA_PRESETS = [1.75, 1.8, 2, 2.5] as const;

/** What is wrong with a σ rule -- the server's `sigmaProblem`, in its words. */
export function sigmaProblem(d: SigmaRule | null | undefined): string | null {
  const k = d?.k;
  if (!(typeof k === 'number' && Number.isFinite(k) && k >= MIN_SIGMA && k <= MAX_SIGMA)) return `σ must be between ${MIN_SIGMA} and ${MAX_SIGMA} expected moves.`;
  const e = d?.elseDelta;
  if (e !== null && e !== undefined && !(typeof e === 'number' && Number.isFinite(e) && e > 0 && e <= MAX_SIGMA_ELSE_DELTA)) {
    return `The σ rule's else delta must be over 0 and at most ${MAX_SIGMA_ELSE_DELTA}.`;
  }
  return null;
}

/** How far from the money a strict rule may reach, either way. */
export const MAX_STRIKE_STEP = 20;

/** 0 -> "ATM", 2 -> "OTM 2", -1 -> "ITM 1". */
export function strikeLabel(step: number): string {
  if (!Number.isFinite(step) || step === 0) return 'ATM';
  return step > 0 ? `OTM ${step}` : `ITM ${-step}`;
}

/** From `at` (IST "HH:MM"), strikes are picked by this rule until the next block. Mirrors the server's StrikeBlock. */
export type StrikeBlock = {
  at: string;
  strikeRule: 'premium' | 'strict' | 'delta' | 'distance' | 'sigma';
  strikeStep: number;
  premium: PremiumRule;
  delta?: DeltaRule | null;
  distance?: DistanceRule | null;
  sigma?: SigmaRule | null;
};

/** A block for every hour of a contract (server: MAX_STRIKE_BLOCKS). */
export const MAX_STRIKE_BLOCKS = 24;

/**
 * An exit read as a share (0.8 = 80%), as points from the entry, or as the
 * price itself -- the level, whatever the entry; its balance (level minus
 * entry) is re-measured from the entry that happens.
 */
export type MonitorOn = 'ltp' | 'close';

export type ExitMode = 'pct' | 'points' | 'price';

/** From `at` (IST "HH:MM"), the exit becomes `value`, in its rule's units. Zero turns it off. */
export type ExitStep = { at: string; value: number };

export type StrategyConfig = {
  /** IST, 24-hour "HH:MM". Shown as 12-hour with AM or PM. */
  entryTime: string;
  /** IST, 24-hour "HH:MM", later than entry and before the 17:30 settlement for a daytime entry. */
  exitTime: string;
  /** How the strike is chosen. Strategies saved before this read as 'premium'. */
  strikeRule: StrikeRule;
  /**
   * Which strike, counted from the money, when `strikeRule` is 'strict'.
   * 0 = ATM, +n = OTM n, -n = ITM n, over the strikes actually listed.
   */
  strikeStep: number;
  /**
   * `fallbackUsd`: tried only when `usd` finds no strike -- "at most $20, else
   * the last strike at or under $50". Above `usd` for at-most, below it for
   * at-least. Null or absent is no fallback.
   */
  premium: PremiumRule;
  /** The delta a strike must be at or under, when `strikeRule` is 'delta'. Absent on a strategy that never used it. */
  delta?: DeltaRule | null;
  /** How far from BTC a strike must sit, when `strikeRule` is 'distance'. Absent on a strategy that never used it. */
  distance?: DistanceRule | null;
  /** How many expected moves from BTC a strike must sit, when `strikeRule` is 'sigma'. Absent on a strategy that never used it. */
  sigma?: SigmaRule | null;
  /**
   * A signal strategy's strike rule over its window: from each block's time the
   * strike is picked by that block's rule, until the next. Before the first
   * block the rule above is in force. Absent or empty: one rule all window.
   */
  strikeBlocks?: StrikeBlock[];
  /** This strategy's own premium floor, in dollars. Null or absent: the desk's $5. */
  minPremiumUsd?: number | null;
  entryPrice: EntryPrice;
  entryLimit: number | null;
  /** Seconds to wait at the offer before crossing. Zero rests until filled. */
  crossAfterSec: number;
  /** Sell at the bid only while the spread is at most this (0.15 = 15%). Older strategies may lack it. */
  maxCrossSpreadPct?: number;
  takeProfitPct: number;
  /** Above 1 is allowed: a short option can multiply. 2000% is the typo guard. */
  stopLossPct: number;
  /** How the target is read: a share of the credit, or points under the entry. Absent is 'pct'. */
  targetMode?: ExitMode;
  /** Target as points under the entry price. Absent is 0. */
  takeProfitPoints?: number;
  /** Target as the price itself, in `price` mode. Absent is 0. */
  takeProfitAt?: number;
  /** From each step's time, the target becomes its value, in `targetMode` units. */
  targetSteps?: ExitStep[];
  /** How the stop is read: a share of the entry, or points over it. Absent is 'pct'. */
  stopMode?: ExitMode;
  /**
   * What the stop and the target are watched on: the touch, or the bar's close.
   *
   * `ltp` fires the moment the mark reaches the level, which is what a resting
   * stop at the exchange does. `close` waits for the bar to finish -- a wick
   * through a level is not a break, and a thin option's mark can print a price
   * nothing traded at. The difference is real money both ways, so it is the
   * operator's choice per strategy.
   */
  monitorOn?: MonitorOn;
  /** Stop as points over the entry price. Absent is 0. */
  stopLossPoints?: number;
  /** Stop as the price itself, in `price` mode: 70 is 70, whatever the entry. Absent is 0. */
  stopLossAt?: number;
  /** From each step's time, the stop becomes its value, in `stopMode` units. */
  stopSteps?: ExitStep[];
  lots: number;
  legs: LegConfig;
  /** null means the gate is off. */
  /**
   * How late an entry may still be taken, in minutes after its time.
   *
   * A desk that was down at 05:30 and comes up at 05:34 should still trade; one
   * that comes up at 09:00 should not. How long "still fine" lasts belongs to
   * the strategy: an hour into a twelve-hour contract is nothing, ten minutes
   * into a signal is everything. Absent on strategies saved before this
   * existed, which read as 60.
   */
  graceMin: number;
  /** 0 = Sunday … 6 = Saturday. */
  weekdays: number[];
  /**
   * What starts an entry: the clock (`entryTime`, once a day), or a signal from
   * the desk's entry methods. Absent: the clock. A signal strategy sells one leg
   * per signal -- BUY sells the put, SELL the call -- so `legs` is not read, and
   * `entryTime` to `exitTime` is the window it takes signals in.
   */
  trigger?: 'time' | 'signal';
  /** Which signals a signal strategy takes. */
  signal?: SignalRule;
  /** Real orders only with this on. Off (the default): it writes down what it would have sold. */
  liveOrders?: boolean;
  /**
   * A signal strategy's no-entry windows (9 Oct 2026): inside one no new entry is taken -- the signal is written
   * down as skipped -- and nothing already open is closed: it keeps its SL, TGT and exit time. The times are kept
   * while switched off. Absent or null: no window. Mirrors the server's `NoEntry`.
   */
  noEntry?: NoEntry | null;
};

/** From `from` (in the window) up to `to` (not in it), IST "HH:MM"; it may run past midnight. */
export type NoEntryWindow = { from: string; to: string };
export type NoEntry = { on: boolean; windows: NoEntryWindow[] };
/** The server's `MAX_NO_ENTRY_WINDOWS`. */
export const MAX_NO_ENTRY_WINDOWS = 6;

/** Mirrors the server's SignalRule (app/server/src/strategy/types.ts). */
export type SignalTf = '3m' | '5m' | '10m' | '15m' | '30m' | '1h' | '2h' | '4h';
/** How late a zone fill may still be entered, seconds by time frame (server `ZONE_FRESH_DEFAULT_S`, 28 Oct 2026). */
export const ZONE_FRESH_DEFAULT_S: Readonly<Record<SignalTf, number>> = { '3m': 90, '5m': 90, '10m': 120, '15m': 150, '30m': 210, '1h': 300, '2h': 450, '4h': 600 };
export const ZONE_FRESH_MIN_S = 10;
export const ZONE_FRESH_MAX_S = 1_800;
/**
 * The momentum guard, one account's (server `MOMENTUM_GUARD_KEY`, 30 Oct 2026): no call sold after the perp rose `pts` in
 * the hour -- or, with `unit` 'pct' (14 Nov 2026), `pct` per cent of its price. Absent `unit` (an older server) is points.
 */
export type MomentumUnit = 'pts' | 'pct';
/**
 * The entry guards kept beside it (server `MomentumGuard`, 21 Nov 2026), each with its own switch: `sides` -- calls only,
 * or a put after a fall too; `q15` -- the perp's move over the last 15 minutes, a per cent; `iv` -- ATM IV up `pts` vol
 * points in the hour holds back a sale on either side; `bid` -- the strike picked with fewer than `min` contracts bid is
 * not sold. Absent on an older server: calls only, the rest off.
 */
export type MomentumSides = 'ce' | 'both';
export type MomentumGuard = {
  on: boolean; pts: number; unit?: MomentumUnit; pct?: number;
  sides?: MomentumSides; q15?: { on: boolean; pct: number }; iv?: { on: boolean; pts: number }; bid?: { on: boolean; min: number };
};
export const MOMENTUM_GUARD_DEFAULT_PTS = 250;
export const MOMENTUM_GUARD_MIN_PTS = 50;
export const MOMENTUM_GUARD_MAX_PTS = 2_000;
export const MOMENTUM_GUARD_DEFAULT_PCT = 0.25;
export const MOMENTUM_GUARD_MIN_PCT = 0.05;
export const MOMENTUM_GUARD_MAX_PCT = 2;
export const Q15_GUARD_DEFAULT_PCT = 0.4;
export const IV_GUARD_DEFAULT_PTS = 5;
export const IV_GUARD_MIN_PTS = 1;
export const IV_GUARD_MAX_PTS = 30;
export const BID_GUARD_DEFAULT = 500;
export const BID_GUARD_MIN = 1;
export const BID_GUARD_MAX = 100_000;
/** Each guard as it reads with whatever an older server left out filled in: calls only, the rest off at their defaults. */
export const fullGuard = (g: MomentumGuard): Required<MomentumGuard> => ({
  on: g.on, pts: g.pts, unit: g.unit ?? 'pts', pct: g.pct ?? MOMENTUM_GUARD_DEFAULT_PCT, sides: g.sides ?? 'ce',
  q15: g.q15 ?? { on: false, pct: Q15_GUARD_DEFAULT_PCT }, iv: g.iv ?? { on: false, pts: IV_GUARD_DEFAULT_PTS },
  bid: g.bid ?? { on: false, min: BID_GUARD_DEFAULT },
});
/** Every guard off, each keeping its numbers: what a group's "Defaults" saves. */
export const guardsOff = (g: MomentumGuard): Required<MomentumGuard> => {
  const f = fullGuard(g);
  return { ...f, on: false, q15: { ...f.q15, on: false }, iv: { ...f.iv, on: false }, bid: { ...f.bid, on: false } };
};
/**
 * The 30-day study's best (21 Nov 2026, docs/research/2026-11-21-entry-guard-study.md): IV +5 pts/1h, momentum 1h 0.8% or
 * 15m 0.4% on both sides, and no sale into fewer than 500 bid -- +₹33,304 on the replay, worst day −₹11,840 to −₹1,404.
 */
export const ENTRY_GUARDS_TESTED: Readonly<Required<MomentumGuard>> = {
  on: true, pts: MOMENTUM_GUARD_DEFAULT_PTS, unit: 'pct', pct: 0.8, sides: 'both',
  q15: { on: true, pct: 0.4 }, iv: { on: true, pts: 5 }, bid: { on: true, min: 500 },
};
/** Whether any of the guards is on. */
export const anyGuardOn = (g: MomentumGuard): boolean => g.on || g.iv?.on === true || g.bid?.on === true;
/** The rise in points that holds a call back at this price: the points, or the per cent of it. Null: a per cent, no price. */
export const momentumPtsAt = (g: MomentumGuard, price: number | null): number | null =>
  g.unit === 'pct' ? (price !== null && price > 0 ? (price * (g.pct ?? MOMENTUM_GUARD_DEFAULT_PCT)) / 100 : null) : g.pts;
/** "+200", "+0.25%": the guard's level as the pill and the group summary say it. */
export const momentumLabel = (g: MomentumGuard): string => (g.unit === 'pct' ? `+${g.pct ?? MOMENTUM_GUARD_DEFAULT_PCT}%` : `+${g.pts}`);
/** "Momentum ±0.8% · 15m 0.4% · IV +5 · Bid 500": the guards that are on, as the pill and a group's summary say them; "off" for none. */
export const guardsLabel = (g: MomentumGuard): string => {
  const f = fullGuard(g);
  const out: string[] = [];
  if (f.on) {
    const lvl = momentumLabel(f);
    out.push(`Momentum ${f.sides === 'both' ? lvl.replace(/^\+/, '±') : lvl}`);
    if (f.q15.on) out.push(`15m ${f.sides === 'both' ? '±' : '+'}${f.q15.pct}%`);
  }
  if (f.iv.on) out.push(`IV +${f.iv.pts}`);
  if (f.bid.on) out.push(`Bid ${f.bid.min.toLocaleString('en-IN')}`);
  return out.length ? out.join(' · ') : 'off';
};
/**
 * Swap at full cap, one account's (server `CAP_SWAP_KEY`, 16 Nov 2026): when the account -- or a side -- is full, the open sale
 * that has kept `pct`% or more of its premium is bought back and the new signal sold in its place, at most `perMin` a minute.
 */
export type CapSwap = { on: boolean; pct: number; perMin: number };
export const CAP_SWAP_DEFAULT: Readonly<CapSwap> = { on: false, pct: 70, perMin: 20 };
export const CAP_SWAP_MIN_PCT = 50;
export const CAP_SWAP_MAX_PCT = 95;
export const CAP_SWAP_MAX_PER_MIN = 120;
/**
 * Swap on every signal, one account's (server `SIGNAL_SWAP_KEY`, 20 Nov 2026): under the cap, a new signal first buys back
 * the open sale that has kept the most of its premium -- this % or more -- then is sold; none that far, sold as ever. Off
 * unless set. At the cap, "Swap at full cap" is the rule.
 */
export type SignalSwap = CapSwap & {
  /**
   * The share kept by time of day (owner, 30 Nov 2026: "session based from to then % row"): from each row's `from` to its
   * `to` (IST "HH:MM", both minutes in) a sale must have kept `pct`% to be swapped; the later row where two meet; a minute
   * no row covers, no swap then. A setting saved before the rows reads as one row, 07:00 to 17:29, at its one %. An older
   * server sends none: read as that one row.
   */
  sessions?: SwapSession[];
};
export type SwapSession = { from: string; to: string; pct: number };
/** The signal strategies' day: the one row a setting without rows reads as. */
export const SIGNAL_SWAP_DAY = { from: '07:00', to: '17:29' } as const;
export const SIGNAL_SWAP_MAX_SESSIONS = 8;
export const SIGNAL_SWAP_DEFAULT: Readonly<SignalSwap> = { on: false, pct: 90, perMin: 20, sessions: [{ ...SIGNAL_SWAP_DAY, pct: 90 }] };
export const SIGNAL_SWAP_MIN_PCT = 50;
export const SIGNAL_SWAP_MAX_PCT = 99;
/** The rows in force: as sent, or the one row over the day at `pct` (an older server, a setting from before the rows). */
export const swapSessionsOf = (s: SignalSwap): SwapSession[] => (s.sessions && s.sessions.length ? s.sessions : [{ ...SIGNAL_SWAP_DAY, pct: s.pct }]);
/**
 * Re-entry after an option exit, one account's (server `REENTRY_KEY`, 1 Nov 2026): after an SL the other side, after a
 * target the same side -- each in its own IST time range, at the strategy's own lots. `entries` trades at once from the
 * exit of the signal's own trade, each re-entry after it followed by one; no most in a row (2 Nov 2026).
 */
export type ReentryRule = { on: boolean; from: string; to: string; entries: number };
export type Reentry = { sl: ReentryRule; tgt: ReentryRule };
export const REENTRY_DEFAULT: Readonly<Reentry> = {
  sl: { on: false, from: '07:00', to: '17:29', entries: 1 },
  tgt: { on: false, from: '07:00', to: '10:00', entries: 1 },
};
/** The most trades one exit opens at once (server: REENTRY_MAX_ENTRIES). */
export const REENTRY_MAX_ENTRIES = 4;
export const SIGNAL_TFS: readonly SignalTf[] = ['3m', '5m', '10m', '15m', '30m', '1h', '2h', '4h'];
/** "At most open at once" is typed, 1 to this (server: MAX_SIGNAL_OPEN). */
export const MAX_SIGNAL_OPEN = 200;
/** The most the desk-wide cap may be set to; 0 takes it off (server: MAX_GLOBAL_OPEN). */
export const MAX_GLOBAL_OPEN = 500;
/** The quick picks beside it. */
export const MAX_OPEN_PRESETS = [1, 5, 10, 25, 50, 75, 100, 150, 200] as const;
export type SignalTarget = 'tp1' | 'tp2' | 'tp3';
export type SignalRule = {
  /** The perp's own SL and TGT left out (18 Oct 2026): not closed when the perp reaches them; the option's own stop and target close it. Absent: both used. */
  skipPerpSl?: boolean; skipPerpTgt?: boolean;
  /** Which sides it sells (2 Dec 2026): a side switched off is not taken. Absent, or a side absent: on. */
  sides?: { ce?: boolean; pe?: boolean };
  /** With the timeframe chain (entry on 5m), or without it on `tf`. */
  mode: 'mtf' | 'single';
  /** The one timeframe a rule was saved with before there could be several; `tfs` is read when present. */
  tf: SignalTf;
  /** Without the chain, every timeframe it takes signals on. */
  tfs?: SignalTf[];
  /** Method ids whose TRADE signals it takes. */
  methods: string[];
  /** The signal's target the trade exits at; TGT2/TGT3 fall back to TGT1 where the signal has none. */
  target: SignalTarget;
  /** At most this many of its trades open at once. */
  maxOpen: number;
  /** When the option is sold: when the perp reaches the entry zone ("in the trade", the default), or at the signal. */
  enterOn?: 'zone' | 'signal';
  /**
   * Without the chain, per timeframe: the least distance, in BTC points, from the perp entry to the signal's SL
   * for the signal to be taken; nearer, it is skipped and the history says so. Absent or 0 for a timeframe: no filter.
   * With the chain it is the one number under `chain` (6 Oct 2026) -- its own, never a timeframe's carried over.
   */
  minSlPts?: PtsBy;
  /** The same on the other side: the least distance from the perp entry to the target the trade exits at. Absent or 0: no filter. */
  minTgtPts?: PtsBy;
  /** The other end of each: the most distance from the perp entry to the SL, and to the target; further, the signal is skipped. Absent or 0: no maximum. */
  maxSlPts?: PtsBy;
  maxTgtPts?: PtsBy;
  /**
   * The least setup score a signal needs to be taken (10 Nov 2026), per timeframe -- the one under `chain` with the chain --
   * as the SL minimum is. 0-100, the signal engine's setup quality (not a probability). Absent or 0: off.
   */
  minScore?: PtsBy;
  /**
   * What is done with the option: `sell` (a BUY signal sells the put, a SELL the call -- every strategy before the
   * choice) or `buy` (a BUY signal buys the call, a SELL the put). Absent reads as `sell`. With live orders on a
   * `buy` strategy buys at the offer and sells to close, its own target and stop judged by the desk on the bid.
   */
  action?: SignalAction;
  /** The methods picked again every day by their own record (16 Oct 2026). Absent or off: the list is the owner's own. */
  autoMethods?: AutoMethods | null;
  /** The strike's delta by how volatile it is at each signal (17 Oct 2026). Absent or off: the strategy's own delta. */
  deltaByVol?: DeltaByVol | null;
  /** The option's own SL by the same level (17 Oct 2026). Absent or off: the strategy's own SL. */
  slByVol?: SlByVol | null;
};
/** The option's SL at each level, shares of the premium over the entry (1.5 is +150%): wider when calm, tighter when volatile. */
export type SlByVol = { on: boolean; by: 'atr' | 'iv'; low: number; medium: number; high: number };
export const DEFAULT_SL_BY_VOL: SlByVol = { on: false, by: 'iv', low: 2.5, medium: 2, high: 1.5 };
/** The server's `slByVolProblems`, in its words. */
export function slByVolProblems(a: SlByVol | null | undefined): string[] {
  if (!a) return [];
  const bad: string[] = [];
  if (a.by !== 'atr' && a.by !== 'iv') bad.push('SL by volatility is read by ATR 2h or by ATM IV.');
  for (const l of ['low', 'medium', 'high'] as const) {
    const v = a[l];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0.1 || v > 10) bad.push(`The ${({ low: 'low', medium: 'normal', high: 'high' } as const)[l]} volatility SL must be from +10% to +1,000% of the premium.`);
  }
  return bad;
}
/**
 * The most delta a strike sold may have at each level, read by one source -- the candles' ATR over two hours, or the
 * board's ATM IV -- as the backtest reads a fill. A level that cannot be read keeps the strategy's own delta.
 */
export type DeltaByVol = { on: boolean; by: 'atr' | 'iv'; low: number; medium: number; high: number };
/** Measured 1-17 Oct 2026 on the live strategies: Low up to 0.19 added a little and kept every loss as it was; 0.20 began the losses. */
export const DEFAULT_DELTA_BY_VOL: DeltaByVol = { on: false, by: 'iv', low: 0.18, medium: 0.1, high: 0.08 };
const VOL_LEVEL_WORD = { low: 'low', medium: 'normal', high: 'high' } as const;
/** The server's `deltaByVolProblems`, in its words. */
export function deltaByVolProblems(a: DeltaByVol | null | undefined): string[] {
  if (!a) return [];
  const bad: string[] = [];
  if (a.by !== 'atr' && a.by !== 'iv') bad.push('Delta by volatility is read by ATR 2h or by ATM IV.');
  for (const l of ['low', 'medium', 'high'] as const) {
    const v = a[l];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0.02 || v > 0.5) bad.push(`The ${VOL_LEVEL_WORD[l]} volatility delta must be from 0.02 to 0.50.`);
  }
  return bad;
}
/** Once a day at `at` (IST): the methods that won `winPct`% or more of `minTrades`+ trades over the last `days` finished expiry days. */
/**
 * `every`: days between picks, 1 a day (absent too), 7 a week, up to `MAX_AUTO_EVERY`, counted from the last pick.
 * `onlyIfBetter`: the new list taken only where it made more over the look-back than the list in use (26 Oct 2026).
 */
export type AutoMethods = {
  on: boolean; at: string; winPct: number; minTrades: number; days: number; every?: number; onlyIfBetter?: boolean;
  exclude?: AutoExclude | null; include?: AutoInclude | null; last?: AutoMethodsRun | null;
};
/** Methods the daily update never picks, however they did (18 Oct 2026); off keeps the ticks for next time. */
export type AutoExclude = { on: boolean; methods: string[] };
/** Methods the daily update always keeps, however they did (3 Nov 2026): Exclude's other half; off keeps the ticks. */
export type AutoInclude = { on: boolean; methods: string[] };
/**
 * One pick: the days looked at, the list set (best net first) and the one before; `note` when the list was kept;
 * `excluded`, the excluded methods that passed and were left out; `included`, the included ones that did not pass and
 * are in all the same.
 */
/** `skipped`: days inside `from`–`to` the pick left out (the desk's skip list, 9 Nov 2026); absent when none. */
export type AutoMethodsRun = { at: number; from: string; to: string; skipped?: string[]; picked: string[]; before: string[]; note?: string | null; excluded?: string[]; included?: string[]; records?: MethodRecordLine[] };
/**
 * The daily-update rule walked forward (server `walkForward`, 18 Oct 2026): each test day traded with what the rule
 * picked from the days before it alone; the last days held out and reported apart; every method and the list as it
 * stands beside it.
 */
export type WalkScore = { trades: number; wins: number; net: number };
export type WalkLine = WalkScore & { days: number; upDays: number; downDays: number; worstDay: { day: string; net: number } | null };
export type WalkDay = { day: string; holdout: boolean; picked: string[]; kept: boolean; rule: WalkScore; all: WalkScore; current: WalkScore };
export type WalkForward = {
  from: string; to: string; holdoutFrom: string | null;
  /** `included`: absent from a server from before 3 Nov 2026. */
  rule: { winPct: number; minTrades: number; days: number; excluded: number; included?: number };
  days: WalkDay[];
  walk: { rule: WalkLine; all: WalkLine; current: WalkLine };
  holdout: { rule: WalkLine; all: WalkLine; current: WalkLine } | null;
};
/** A method's record as the daily update read it: trades, wins, and the net as options after charges ($). */
export type MethodRecordLine = { method: string; trades: number; wins: number; net: number };
export type MethodUpdateSource = 'daily' | 'manual';
/** One change to a strategy's methods, as kept: the desk's daily update, or a save from the form that changed the list. */
export type MethodUpdate = {
  id: number; at: number; strategyId: string; strategyName: string; accountId: number | null; source: MethodUpdateSource;
  /** The time frame the strategy read signals on when it changed: '15m', '15m+1h', 'chain'; null when not known. */
  tf: string | null;
  rule: { winPct: number; minTrades: number; days: number } | null;
  from: string | null; to: string | null;
  before: string[]; after: string[]; added: string[]; dropped: string[];
  records: MethodRecordLine[];
  note: string | null;
};
/** Win 75%, re-picked daily: what did best when it was measured (8-15 Oct 2026, each day from the days before it). */
export const DEFAULT_AUTO_METHODS: AutoMethods = { on: false, at: '21:00', winPct: 75, minTrades: 3, days: 7 };
export const MAX_AUTO_DAYS = 30;
export const MAX_AUTO_EVERY = 30;
/** The server's `autoMethodsProblems`, in its words. */
export function autoMethodsProblems(a: AutoMethods | null | undefined): string[] {
  if (!a) return [];
  const bad: string[] = [];
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(a.at)) bad.push('The methods\' daily update needs a time, HH:MM.');
  if (!Number.isFinite(a.winPct) || a.winPct < 1 || a.winPct > 100) bad.push('The daily update\'s win rate must be from 1% to 100%.');
  if (!Number.isInteger(a.minTrades) || a.minTrades < 1 || a.minTrades > 100) bad.push('The daily update\'s least trades must be a whole number from 1 to 100.');
  if (!Number.isInteger(a.days) || a.days < 1 || a.days > MAX_AUTO_DAYS) bad.push(`The daily update looks back 1 to ${MAX_AUTO_DAYS} days.`);
  if (a.every !== undefined && (!Number.isInteger(a.every) || a.every < 1 || a.every > MAX_AUTO_EVERY)) bad.push(`The update runs every 1 to ${MAX_AUTO_EVERY} days.`);
  if (a.exclude?.on && !a.exclude.methods.length) bad.push(EXCLUDE_NONE);
  if (a.include?.on && !a.include.methods.length) bad.push(INCLUDE_NONE);
  const both = bothSides(a);
  if (both.length) bad.push(bothWords(both));
  return bad;
}
export const EXCLUDE_NONE = 'Pick at least one method to exclude, or switch Exclude off.';
export const INCLUDE_NONE = 'Pick at least one method to include, or switch Include off.';
/** The methods ticked both to include and to exclude while both are on: a clash the save refuses. */
export const bothSides = (a: Pick<AutoMethods, 'exclude' | 'include'>): string[] => {
  const out = new Set(a.exclude?.on ? a.exclude.methods : []);
  return (a.include?.on ? a.include.methods : []).filter((m) => out.has(m));
};
/** The server's words for that clash (`autoMethodsProblems`). */
export const bothWords = (both: readonly string[]) =>
  `${both.length === 1 ? 'A method is' : `${both.length} methods are`} both included and excluded: ${both.join(', ')}. Untick ${both.length === 1 ? 'it' : 'each'} on one side.`;
export type SignalAction = 'sell' | 'buy';
/** Where a rule with the chain keeps its distance filters (server: CHAIN_PTS). */
export const CHAIN_PTS = 'chain' as const;
export type PtsKey = SignalTf | typeof CHAIN_PTS;
export type PtsBy = Partial<Record<PtsKey, number>>;
/** "for 15m", "with the chain" (the server's words). */
export const ptsWhere = (key: string): string => (key === CHAIN_PTS ? 'with the chain' : `for ${key}`);
/** The rows a rule's distance filters have: its timeframes without the chain, the chain's one with it. */
export const ptsKeysOf = (rule: Pick<SignalRule, 'mode' | 'tf' | 'tfs'>): PtsKey[] => (rule.mode === 'single' ? (rule.tfs ?? [rule.tf]) : [CHAIN_PTS]);
/** The most an SL-distance filter may ask for (server: MAX_SL_PTS). */
export const MAX_SL_PTS = 100_000;
/** The setup score's scale (server: MAX_SCORE): a minimum score is from 0 (off) to this. */
export const MAX_SCORE = 100;

/** A timeframe's distance filter: `pts` the least (0: none), `max` the most (0: none). */
export type DistanceFilter = { tf: PtsKey; pts: number; max: number };

/** The timeframes a rule filters by SL distance, with their points: only the ones it takes signals on, and only where a least or a most is set. */
export function slFilters(rule: SignalRule): DistanceFilter[] {
  return distanceFilters(rule, rule.minSlPts, rule.maxSlPts);
}

/** The same for the TGT distance. */
export function tgtFilters(rule: SignalRule): DistanceFilter[] {
  return distanceFilters(rule, rule.minTgtPts, rule.maxTgtPts);
}

type ByTf = PtsBy | undefined;
function distanceFilters(rule: SignalRule, least: ByTf, most: ByTf): DistanceFilter[] {
  return ptsKeysOf(rule).map((tf) => ({ tf, pts: least?.[tf] ?? 0, max: most?.[tf] ?? 0 })).filter((x) => x.pts > 0 || x.max > 0);
}

/** The leg a signal is traded as. Sold: a BUY sells the put, a SELL the call. Bought: a BUY buys the call, a SELL the put. */
export const legOfSignal = (dir: 'long' | 'short' | 1 | -1, action: SignalAction = 'sell'): 'CE' | 'PE' => {
  const up = dir === 'long' || dir === 1;
  return action === 'buy' ? (up ? 'CE' : 'PE') : (up ? 'PE' : 'CE');
};

export const DEFAULT_SIGNAL_RULE: SignalRule = { mode: 'mtf', tf: '5m', tfs: ['5m'], methods: [], target: 'tp1', maxOpen: 1, enterOn: 'zone', action: 'sell' };

/**
 * The timeframes a rule without the chain takes: `tfs`, or the one `tf` it was saved with. An empty `tfs` is
 * the form's "None" -- nothing picked, said as a problem -- not a fall back to `tf` (the server never stores one).
 */
export const ruleTfs = (rule: Pick<SignalRule, 'tf' | 'tfs'>): SignalTf[] => rule.tfs ?? [rule.tf];

/** "5m", "5m + 1h", or "with the chain" -- how a rule's timeframes are said. */
export const ruleTfWords = (rule: SignalRule): string => (rule.mode === 'mtf' ? 'with the chain' : `on ${ruleTfs(rule).join(' + ')}`);

/**
 * A config switched to signals: its rule, live orders off, and one lot -- a
 * signal is one leg at a time, and an untested setup is sized to be measured,
 * not to matter.
 */
export function asSignalConfig(c: StrategyConfig, fresh: boolean): StrategyConfig {
  return {
    ...c,
    trigger: 'signal',
    signal: c.signal ?? { ...DEFAULT_SIGNAL_RULE },
    liveOrders: c.liveOrders ?? false,
    /*
     * A new one: one lot, and NO option target or stop (owner, 2 Oct 2026: "the option TGT / SL only when I
     * give them; not otherwise"). Its exits are the signal's, on the perp; an option exit is placed at Delta
     * only when one is typed in. Nothing is put on the option by default.
     */
    ...(fresh ? {
      lots: 1,
      targetMode: 'pct' as const, takeProfitPct: 0, takeProfitPoints: 0, takeProfitAt: 0, targetSteps: [],
      stopMode: 'pct' as const, stopLossPct: 0, stopLossPoints: 0, stopLossAt: 0, stopSteps: [],
    } : {}),
  };
}

export type Strategy = {
  /** The broker account it belongs to; it enters only while the desk is on that account. Null: none. */
  accountId?: number | null;
  /** The group it is listed in -- always one of its own account's; null or absent: in none. */
  groupId?: string | null;
  /** Its place in its group's list, set by hand (Reorder); null: where it was made. Display only. */
  position?: number | null;
  id: string;
  name: string;
  enabled: boolean;
  config: StrategyConfig;
  createdAt: number;
  updatedAt: number;
  lastRunDate: string | null;
  ranToday: boolean;
  nextEntryAt: number | null;
  /** Why it is not entering right now, in the server's own words. */
  status: string;
  /** A signal strategy's open trades now -- positions and working orders -- and their lots. Absent on an older server. */
  open?: { trades: number; lots: number };
  /** A signal strategy's expiry day so far, from 5:30 PM IST: what became of its signals, and its last. Absent on an older server. */
  today?: SignalDay | null;
  /** Why the last signal not taken was not, by kind, since 5:30 PM (19 Oct 2026). Absent from an older server. */
  whyNot?: Partial<Record<'skipped' | 'refused' | 'failed', { at: number; why: string }>> | null;
  /** Its closed trades in money after charges: today (from 5:30 PM IST) and the last 7 days. Absent from an older server. */
  money?: { today: MoneyLine; week: MoneyLine };
};

/**
 * A group of one account's strategies (server: strategy/types.ts `StrategyGroup`). A way of listing them and of
 * switching them together; it is not a switch of its own -- each strategy keeps its own, and the runner reads those.
 */
export type StrategyGroup = {
  id: string;
  name: string;
  accountId: number | null;
  /** The account's name as the desk knows it; null for none. */
  accountName: string | null;
  createdAt: number;
  updatedAt: number;
  /** Its place among its account's groups, set by hand; null: where it was made. */
  position?: number | null;
  /** Its own settings (8 Nov 2026), each null where it takes its account's. Absent on a server from before them. */
  own?: GroupOwn;
  /** What its own limits count now: its strategies' open trades, all and by side. */
  openNow?: { all: number; CE: number; PE: number };
};

/** A group's own values of the account's seven settings; null where it takes the account's (server `group-limits.ts`). */
export type GroupOwn = {
  maxOpen: number | null; ce: number | null; pe: number | null; strikeMax: number | null;
  /** A fixed number a strike in place of the per cent (26 Nov 2026). Absent on a server from before it. */
  strikeFixed?: number | null; strikeFull: 'next' | 'skip' | null;
  zoneFresh: Record<SignalTf, number> | null; momentum: MomentumGuard | null; reentry: Reentry | null;
};

export type StrategyRun = {
  id: number;
  strategyId: string;
  runDate: string;
  status: 'placed' | 'refused' | 'failed' | 'skipped';
  detail: string;
  at: number;
};

export type SignalRunStatus = 'claimed' | 'placed' | 'would-place' | 'refused' | 'skipped' | 'failed';
/** What a signal strategy did with one signal, in the server's words. */
export type SignalRun = {
  id: number; strategyId: string; signalKey: string; method: string; mode: string; tf: string; dir: 1 | -1;
  status: SignalRunStatus; detail: string; tradeId: string | null; at: number;
};

/** A signal strategy's trade, for the history (server: strategy/store.ts `SignalTrade`). */
export type SignalTrade = {
  id: number; strategyId: string; at: number; method: string; mode: string; tf: string; dir: 1 | -1;
  /** placed / would-place are trades; skipped, refused and failed are signals not taken, the reason in `detail`. */
  status: Exclude<SignalRunStatus, 'claimed'>; detail: string; tradeId: string | null;
  /** Why not taken, as kinds read from `detail` (server: strategy/signal-reasons.ts); none when taken. An older server sends none. */
  reasons?: SignalReason[];
  /** On its own signal or as a re-entry, read from `detail` (2 Nov 2026). An older server sends none: read here the same way. */
  entry?: SignalEntry;
  /** The signal's own plan on the BTC perp. */
  levels: { entryLo: number; entryHi: number; stop: number; tp1: number; tp2: number | null; tp3: number | null } | null;
  /** What the paper log saw on the perp: open (waiting at the zone), filled, tp1, stop, timeout, expired. */
  perp: { status: string; fillPrice: number | null; filledAt: number | null; exitPrice: number | null; exitAt: number | null } | null;
  /** A real order's option. */
  option: {
    side: string; strike: number | null; size: number; open: boolean;
    entry: number | null; exit: number | null; pnlUsd: number; exitReason: string | null;
    perpStop: number | null; perpTarget: number | null;
    /** The perp's price as the option filled in; `perpEntryApprox`: the perp that minute (a trade from before it was kept). */
    perpEntry?: number | null;
    perpEntryApprox?: boolean;
    /** The perp's price as the option was bought back; `perpExitApprox`: the perp that minute. */
    perpExit?: number | null;
    perpExitApprox?: boolean;
    /** The option's own target and stop, as placed (the backstop at Delta); null when off. */
    optionTarget?: number | null; optionStop?: number | null;
    /** Which exit closed it: the perp's SL/TGT, the option's, the window's end, or by hand. Null while open. */
    exitBy?: 'perp-sl' | 'perp-tgt' | 'option-tgt' | 'option-sl' | 'window-end' | 'swap-cap' | 'swap-every' | 'session' | 'btc-move' | 'square-off' | 'manual' | null;
    /** When the option filled in, and when it was last bought back (epoch ms). */
    entryAt?: number | null; exitAt?: number | null;
  } | null;
};

/** Closed trades in money after charges: how many, won and lost, the net, and the winners' and losers' totals ($). */
export type MoneyLine = { n: number; wins: number; losses: number; net: number; won: number; lost: number };
/** A signal strategy's day so far (server: strategy/store.ts `SignalDay`). */
export type SignalDay = { placed: number; wouldPlace: number; skipped: number; refused: number; failed: number; lastAt: number; lastStatus: string | null };
export type VolLevelNow = 'low' | 'medium' | 'high' | null;
export type StrategyStatus = {
  /** How volatile it is now by each source, where a strategy shown sets its delta or SL by it; absent otherwise. */
  volNow?: { iv: VolLevelNow; atr: VolLevelNow };
  today: string;
  schedulerOn: boolean;
  /** The desk-wide "at most open at once" over every strategy; 0 is no cap. Absent on an older server. */
  signalMaxOpen?: number;
  /** Open trades the desk holds now -- positions and working orders -- which that cap is counted against. */
  openNow?: number;
  /** Each side's own limit under that cap, per cent of it -- independent, 80 each where none is chosen. Absent on an older server. */
  signalSideMaxPct?: { CE: number; PE: number };
  /** How many of each side are open now, which each limit is counted against. Absent on an older server. */
  openBySide?: { CE: number; PE: number };
  /** The most open at once on one strike, this account's (22 Oct 2026): per cent of "at most open", 10 where none is chosen. Absent on a server from before it. */
  signalStrikeMaxPct?: number;
  /** Or a fixed number of trades a strike in its place (26 Nov 2026): null, the per cent is the limit. Absent on a server from before it. */
  signalStrikeFixed?: number | null;
  /** At a full strike: the strategy's rule picks again further out ('next', the default), or the signal is skipped. */
  signalStrikeFull?: 'next' | 'skip';
  /** The fill window, this account's (28 Oct 2026): how late a zone fill may still be entered, seconds by time frame. Absent on an older server. */
  signalZoneFreshS?: Record<SignalTf, number>;
  /** The momentum guard, this account's (30 Oct 2026), and the perp's rise over the hour now (null when unknown). Absent on an older server. */
  signalMomentumGuard?: MomentumGuard & {
    now: { perp: number; hourAgo: number; rise: number; quarterAgo?: number | null } | null;
    /** ATM IV now and an hour ago, fractions (21 Nov 2026); null when the board kept none, absent on an older server. */
    ivNow?: { iv: number; hourAgo: number } | null;
  };
  /** Re-entry after an option SL or target, this account's (1 Nov 2026), and how many of each this session. Absent on an older server. */
  signalReentry?: Reentry & { today?: { sl: number; tgt: number } };
  /** Swap at full cap, this account's (16 Nov 2026). Absent on an older server. */
  signalCapSwap?: CapSwap;
  /** Swap on every signal, this account's (20 Nov 2026); absent from an older server. */
  signalSwap?: SignalSwap;
  /** The strike holding the most open trades now, and how many; null with none open. */
  busiestStrike?: { symbol: string; open: number } | null;
  /** The desk's limit on lots short at once (the order gate's), and the lots it holds short now. Absent on an older server. */
  shortCap?: number;
  shortNow?: number;
  /** Delta's own figures, where it gives them: the account's value and the margin in use. Null on paper. */
  walletUsd?: number | null;
  marginUsedUsd?: number | null;
  /** Which build the server is, and since when (epoch ms); the tag is null when run by hand. */
  build?: { tag: string | null; startedAt: number };
  /** Whether the loop that actually places the orders is installed. */
  runnerInstalled?: boolean;
  mode: 'live' | 'paper';
  /** For pricing a size in the editor while it is being typed. */
  balanceUsd: number | null;
  spot: number | null;
  strategies: Strategy[];
  /** The groups of the account(s) shown, oldest first; absent on an older server. */
  groups?: StrategyGroup[];
  runs: StrategyRun[];
  /** The latest signals the signal strategies took, or wrote down: only on `?journal=1`, else empty; absent on an older server. */
  signalRuns?: SignalRun[];
  /** The signal strategies' trades, newest first, with their levels and outcomes: only on `?journal=1`, else empty. */
  signalTrades?: SignalTrade[];
};

/** A strategy's Max spread when it sets none: the widest spread its order is sold into (server: DEFAULT_CONFIG). */
export const DEFAULT_MAX_SPREAD_PCT = 0.15;
export const DEFAULT_CONFIG: StrategyConfig = {
  entryTime: '05:30',
  exitTime: '17:29',
  strikeRule: 'premium',
  strikeStep: 0,
  premium: { mode: 'atLeast', usd: 15, fallbackUsd: null },
  entryPrice: 'offer',
  entryLimit: null,
  crossAfterSec: 5,
  maxCrossSpreadPct: DEFAULT_MAX_SPREAD_PCT,
  takeProfitPct: 0.95,
  stopLossPct: 0,
  targetMode: 'pct',
  monitorOn: 'ltp',
  takeProfitPoints: 0,
  takeProfitAt: 0,
  targetSteps: [],
  stopMode: 'pct',
  stopLossPoints: 0,
  stopLossAt: 0,
  stopSteps: [],
  lots: 10,
  legs: 'both',
  graceMin: 60,
  weekdays: [0, 1, 2, 3, 4, 5, 6],
};

export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** The server's words for the perp SL skipped with no option stop. */
export const SKIP_SL_NEEDS_STOP = 'With the perp SL skipped, the option stop is the only stop: set one, or keep the perp SL.';

/** The kinds of reason a signal was not taken (server: strategy/signal-reasons.ts `SIGNAL_REASONS`). */
export type SignalReason = 'sl-min' | 'sl-max' | 'tgt-min' | 'tgt-max' | 'score-min' | 'own-max' | 'desk-max' | 'side-max' | 'strike-max' | 'side-off' | 'no-entry' | 'late' | 'over'
  | 'premium' | 'spread' | 'no-strike' | 'margin' | 'loss-limit' | 'no-board' | 'delta' | 'stale-quote' | 'momentum' | 'iv-spike' | 'thin-bid' | 'distance-skip' | 'flow-skip' | 'trend-guard' | 'wipe-skip' | 'other';

/** How a signal row entered (server `signalEntryOf`, 2 Nov 2026): on its own signal, or a re-entry after an option SL or target. */
export type SignalEntry = 'signal' | 'swap' | 'sl' | 'tgt';
/**
 * A range's signals counted whole (server: strategy/signal-reasons.ts `signalCounts`); `placed`: the real orders of the
 * taken; `takenBy`: the taken by how they entered, absent from a server from before 2 Nov.
 */
export type SignalCounts = {
  all: number; taken: number; placed: number; takenBy?: Record<SignalEntry, number>; notTaken: number; byReason: Partial<Record<SignalReason, number>>;
};
