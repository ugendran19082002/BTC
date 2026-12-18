import { liquidationPrice } from '../trading/margin.js';
import { extraCheckProblems, sizeBandProblems, type BookRow, type BurstSizeBand } from './burst-buy.js';

/**
 * The burst sell (owner, 17 Dec 2026: "burst buy maari burst Sell menu vachu build panu, add Leverage 20× ... sell best
 * setting update"): at a burst -- the desk's own sales of one side stopped out together, on its own trigger and checks
 * (below) -- the OTHER side's deep option is sold: puts stopped (BTC falling), a call is sold; calls
 * stopped, a put. A deep option moves nearly one for one with BTC, so it is the burst's move ridden from the other side.
 *
 * As studied on the current-settings replay, 13 Oct – 16 Dec 2026 (1-minute board, 100 lots, lots by time, one sale a
 * burst), the setting below: 11 sales, 9 won, +₹66.6k net, loss −₹4.9k, worst −₹3.9k. It rests on 11 bursts over 9 days,
 * 4 Nov alone more than half of it, picked from hundreds of settings on those same days. Off until set. `mode`: paper prices
 * and follows each sale on the 10-second book and sends nothing; live (owner, 17 Dec 2026: "sell burst live now podu") is a
 * real sale on Delta on each account, at the leverage, its stop resting at Delta (trading/burst-sell.ts).
 *
 *  - The bursts: its own trigger (owner, 17 Dec 2026: "sell burst ui backend db build ... rule 1 rul2 remove keep build alone"):
 *    `hits` of the desk's sales on one side closed by a stop or a BTC move exit within `windowMin` minutes, counted as the burst
 *    buy counts them but on its own, and judged by its own checks (flow, blown up, volume, the 4-hour and 15-minute moves, the
 *    IV; each blank: not checked). That side again only after `rearmMin` minutes. Between `firstEntry` and `lastEntry`.
 *    Until 17 Dec 2026 it followed the burst buy's rules' bursts and checks (`bursts`: 1, 2 or both); a setting kept so reads
 *    as its own trigger at `SELL_TRIGGER_BEFORE`, its checks off.
 *    The sweep, 13 Oct – 17 Dec 2026 (100 lots a sale): 3 min / 80 hits, volume ≤ 3.5×, 4h ≤ 1.5%, 15 min ≤ 1%, to 17:20,
 *    target 30%, stop 40%, trail: 15 sales, +₹49.2k, loss −₹285.
 *  - The sale: the other side's strike of the session's contract nearest `delta`, at the bid.
 *  - The stop: the offer `stopPct`% over the price sold; once the offer has been `costAfterPct`% under it, the price sold;
 *    once `trail.afterPct`% under it, `trail.overLowPct`% over the lowest offer so far. It only ever comes down.
 *  - A target (the offer `targetPct`% under the price sold) if given; else held to the session's end.
 *  - The leverage sets the margin and where Delta closes the position out. At 200× a deep option is closed out after a rise
 *    of 5–10% (the replay: +₹2.3k); the stop is always held inside that line (`SELL_STOP_ROOM` of the way to it).
 */
export type BurstSellTrail = { afterPct: number; overLowPct: number };
export type BurstSell = {
  on: boolean;
  /** `paper`: priced on the book, nothing sent. `live`: a real order on Delta on each account. */
  mode: 'paper' | 'live';
  /** The trigger: `hits` closes on one side within `windowMin` minutes; that side again after `rearmMin`. */
  hits: number; windowMin: number;
  rearmMin: number;
  /** The checks, as the burst buy's (`burstCheckFail`), judged on the side whose sales were stopped; each null: not checked. */
  flowMax: number | null; blowMax: number | null; volMax: number | null; moveMax: number | null; move15Max: number | null; ivMax: number | null;
  delta: number;
  /** Where no strike is near `delta`: the one nearest this smaller delta instead (owner, 17 Dec 2026). Missing or null: the burst is skipped. */
  deltaElse?: number | null;
  /** And where none is near that one either: a smaller one again ("0.98, else 0.9 else 0.8"). Only with `deltaElse`. */
  deltaElse2?: number | null;
  leverage: number;
  /** Lots an account, before `sizeByTime`. */
  lots: number;
  /** The accounts that sell; missing or null: every account the desk runs. */
  accounts?: number[] | null;
  /** The most sales an account holds at once, and the most it makes in a session (17:30 to 17:29) (owner, 18 Dec 2026: "max limit 2 vai"). Missing or null: no limit. */
  maxOpen?: number | null;
  maxPerDay?: number | null;
  stopPct: number;
  costAfterPct: number | null;
  trail: BurstSellTrail | null;
  targetPct: number | null;
  sizeByTime?: BurstSizeBand[] | null;
  firstEntry?: string | null;
  lastEntry: string;
};
export const BURST_SELL_KEY = 'signal_burst_sell';
/** The studied setting, off until switched on. */
export const BURST_SELL_DEFAULT: BurstSell = {
  on: false, mode: 'paper', hits: 80, windowMin: 3, rearmMin: 30,
  flowMax: null, blowMax: null, volMax: null, moveMax: null, move15Max: null, ivMax: null,
  delta: 0.98, leverage: 20, lots: 10,
  stopPct: 40, costAfterPct: 30, trail: { afterPct: 30, overLowPct: 50 }, targetPct: null,
  sizeByTime: [{ until: '11:00', pct: 150 }, { until: null, pct: 100 }], lastEntry: '14:00',
};
/** A setting kept before its own trigger (it followed the burst buy's rules): read with this trigger and no checks. */
export const SELL_TRIGGER_BEFORE = { hits: 100, windowMin: 3 } as const;
/** A setting kept before its own trigger, with one: the trigger at `SELL_TRIGGER_BEFORE`, every check off. Anything else as it is. */
function withTrigger(x: unknown): unknown {
  if (!x || typeof x !== 'object' || 'hits' in x) return x;
  const { bursts: _bursts, ...rest } = x as Record<string, unknown>;
  return { ...rest, ...SELL_TRIGGER_BEFORE, flowMax: null, blowMax: null, volMax: null, moveMax: null, move15Max: null, ivMax: null };
}
/** The stop is held at most this share of the way from the price sold to the close-out (the owner's rule: never past it). */
export const SELL_STOP_ROOM = 0.9;
/** A strike further than this from the delta asked for is not sold. */
export const SELL_DELTA_OFF = 0.1;

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const num = (n: unknown, lo: number, hi: number): n is number => typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi;
const int = (n: unknown, lo: number, hi: number): n is number => num(n, lo, hi) && Number.isInteger(n);
/** Minutes from the session's start at 17:30 IST. */
const rel = (hm: string) => (Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5)) - 1_050 + 1_440) % 1_440;

/** What is wrong with a setting, in words; empty when it can be kept. */
export function burstSellProblems(raw: unknown): string[] {
  const x = withTrigger(raw);
  if (!x || typeof x !== 'object') return ['Give the switch and the numbers.'];
  const v = x as Partial<Omit<BurstSell, 'mode'>> & { mode?: unknown };
  const bad: string[] = [];
  if (typeof v.on !== 'boolean') bad.push('The switch is on or off.');
  if (v.mode !== 'paper' && v.mode !== 'live') bad.push('The mode is paper or live.');
  if (!int(v.hits, 10, 2_000)) bad.push('The hits are a whole number, 10 to 2,000.');
  if (!int(v.windowMin, 1, 30)) bad.push('The hits are counted over 1 to 30 whole minutes.');
  if (v.flowMax !== null && v.flowMax !== undefined && !num(v.flowMax, 0, 100)) bad.push('The flow line is 0 to 100, or off.');
  if (v.blowMax !== null && v.blowMax !== undefined && !num(v.blowMax, 0, 10_000)) bad.push('The blown-up line is 0% to 10,000%, or off.');
  if (v.volMax !== null && v.volMax !== undefined && !num(v.volMax, 0.5, 100)) bad.push('The volume line is 0.5 to 100 times, or off.');
  if (v.moveMax !== null && v.moveMax !== undefined && !num(v.moveMax, 0, 50)) bad.push('The 4-hour move line is 0% to 50%, or off.');
  bad.push(...extraCheckProblems(v));
  if (!int(v.rearmMin, 0, 600)) bad.push('Again on the same side after 0 to 600 whole minutes.');
  if (!num(v.delta, 0.5, 0.99)) bad.push('The delta is 0.50 to 0.99.');
  if (v.deltaElse !== undefined && v.deltaElse !== null && (!num(v.deltaElse, 0.5, 0.99) || !(v.deltaElse < (v.delta as number)))) bad.push('The delta to take instead is 0.50 or more and under the delta, or blank (skip).');
  if (v.deltaElse2 !== undefined && v.deltaElse2 !== null && (!num(v.deltaElse2, 0.5, 0.99) || typeof v.deltaElse !== 'number' || !(v.deltaElse2 < v.deltaElse))) bad.push('The last delta to take is 0.50 or more and under the one before it, or blank (skip).');
  if (!int(v.leverage, 1, 200)) bad.push('The leverage is a whole number, 1 to 200.');
  if (!int(v.lots, 1, 500)) bad.push('The lots are a whole number, 1 to 500.');
  if (!num(v.stopPct, 5, 300)) bad.push('The stop is 5% to 300% over the price sold.');
  if (v.costAfterPct !== null && !num(v.costAfterPct, 1, 95)) bad.push('The stop goes to the price sold after the offer is 1% to 95% under it, or never (blank).');
  if (v.trail !== null) {
    const t = v.trail as Partial<BurstSellTrail> | undefined;
    if (!t || !num(t.afterPct, 1, 95) || !num(t.overLowPct, 1, 500)) bad.push('The trail starts 1% to 95% under the price sold and stays 1% to 500% over the lowest offer, or both blank.');
  }
  if (v.targetPct !== null && !num(v.targetPct, 1, 99)) bad.push('The target is 1% to 99% under the price sold, or blank (none).');
  const a = v.accounts;
  if (a !== null && a !== undefined && (!Array.isArray(a) || a.length < 1 || a.length > 50 || !a.every((x) => int(x, 1, 2 ** 31 - 1)) || new Set(a).size !== a.length)) {
    bad.push('The accounts are one or more accounts, each once, or every account.');
  }
  if (v.maxOpen !== undefined && v.maxOpen !== null && !int(v.maxOpen, 1, 100)) bad.push('The most open at once is a whole number, 1 to 100, or blank (no limit).');
  if (v.maxPerDay !== undefined && v.maxPerDay !== null && !int(v.maxPerDay, 1, 100)) bad.push('The most sales a day is a whole number, 1 to 100, or blank (no limit).');
  bad.push(...sizeBandProblems(v.sizeByTime));
  if (typeof v.lastEntry !== 'string' || !HM.test(v.lastEntry)) bad.push('The last sale is a time, HH:MM (IST).');
  else if (v.firstEntry !== undefined && v.firstEntry !== null) {
    if (typeof v.firstEntry !== 'string' || !HM.test(v.firstEntry)) bad.push('The first sale is a time, HH:MM (IST), or off.');
    else if (rel(v.firstEntry) >= rel(v.lastEntry)) bad.push('The first sale comes before the last sale (the session runs 17:30 to 17:29).');
  }
  return bad;
}
/** Only the setting's own fields, as kept (a setting from before its own trigger with one). */
export const keptBurstSell = (raw: BurstSell): BurstSell => { const v = withTrigger(raw) as BurstSell; return {
  on: v.on, mode: v.mode, hits: v.hits, windowMin: v.windowMin, rearmMin: v.rearmMin,
  flowMax: v.flowMax ?? null, blowMax: v.blowMax ?? null, volMax: v.volMax ?? null, moveMax: v.moveMax ?? null, move15Max: v.move15Max ?? null, ivMax: v.ivMax ?? null, delta: v.delta, ...(typeof v.deltaElse === 'number' ? { deltaElse: v.deltaElse } : {}), ...(typeof v.deltaElse2 === 'number' ? { deltaElse2: v.deltaElse2 } : {}), leverage: v.leverage, lots: v.lots,
  ...(Array.isArray(v.accounts) ? { accounts: [...v.accounts].sort((x, y) => x - y) } : {}),
  ...(typeof v.maxOpen === 'number' ? { maxOpen: v.maxOpen } : {}), ...(typeof v.maxPerDay === 'number' ? { maxPerDay: v.maxPerDay } : {}),
  stopPct: v.stopPct, costAfterPct: v.costAfterPct, trail: v.trail ? { afterPct: v.trail.afterPct, overLowPct: v.trail.overLowPct } : null, targetPct: v.targetPct,
  ...(Array.isArray(v.sizeByTime) ? { sizeByTime: v.sizeByTime.map((b) => ({ until: b.until, pct: b.pct })) } : {}),
  ...(typeof v.firstEntry === 'string' ? { firstEntry: v.firstEntry } : {}), lastEntry: v.lastEntry,
}; };
/** A kept setting, read: anything that will not read is the studied setting, off. */
export function parseBurstSell(raw: string | null | undefined): BurstSell {
  if (!raw) return BURST_SELL_DEFAULT;
  try {
    const v = JSON.parse(raw) as BurstSell;
    return burstSellProblems(v).length ? BURST_SELL_DEFAULT : keptBurstSell(v);
  } catch {
    return BURST_SELL_DEFAULT;
  }
}

/** Why an account may not sell one more, from the sales it holds now and those it has made this session; null: it may. */
export function sellLimitFail(s: Pick<BurstSell, 'maxOpen' | 'maxPerDay'>, has: { open: number; today: number }): string | null {
  if (typeof s.maxPerDay === 'number' && has.today >= s.maxPerDay) return `limit: ${has.today} sold today, the most a day is ${s.maxPerDay}`;
  if (typeof s.maxOpen === 'number' && has.open >= s.maxOpen) return `limit: ${has.open} open now, the most at once is ${s.maxOpen}`;
  return null;
}

/** The side sold at a burst: the other one. */
export const sellSideOf = (burst: 'CE' | 'PE'): 'CE' | 'PE' => (burst === 'CE' ? 'PE' : 'CE');
/** The side's strike of the session's contract whose delta is nearest `want` (within `SELL_DELTA_OFF`), with a bid to sell at. */
export function pickSellStrike(rows: readonly BookRow[], side: 'CE' | 'PE', contract: string, want: number): BookRow | null {
  let best: BookRow | null = null;
  for (const r of rows) {
    if (r.symbol[0] !== side[0] || r.symbol.split('-')[3] !== contract || r.delta === null || !(r.bid !== null && r.bid > 0) || !(r.ask !== null && r.ask > 0)) continue;
    if (!best || Math.abs(Math.abs(r.delta) - want) < Math.abs(Math.abs(best.delta!) - want)) best = r;
  }
  return best && Math.abs(Math.abs(best.delta!) - want) <= SELL_DELTA_OFF ? best : null;
}
type SellDeltas = Pick<BurstSell, 'delta' | 'deltaElse' | 'deltaElse2'>;
/** The deltas looked for, in turn: the setting's own, then the ones to take instead where set. */
const sellDeltas = (s: SellDeltas): number[] => [s.delta, s.deltaElse, s.deltaElse2].filter((d): d is number => typeof d === 'number');
/** The strike a burst sells: near the first of the deltas that has one. */
export function pickSell(rows: readonly BookRow[], side: 'CE' | 'PE', contract: string, s: SellDeltas): BookRow | null {
  for (const d of sellDeltas(s)) { const k = pickSellStrike(rows, side, contract, d); if (k) return k; }
  return null;
}
/** The deltas looked for, in words. */
export const sellDeltaWords = (s: SellDeltas): string => `delta ${sellDeltas(s).join(' or ')}`;
/** Where Delta closes a sale out: the option's price at the leverage, BTC's spot and the price sold (`trading/margin.ts`). */
export const sellLiquidation = (entry: number, spot: number, leverage: number): number | null => liquidationPrice({ premium: entry, spot, leverage });

type SellExits = Pick<BurstSell, 'stopPct' | 'costAfterPct' | 'trail' | 'targetPct'>;
/** The stop at the sale: `stopPct` over the price sold, held inside the close-out (`SELL_STOP_ROOM`) where that is nearer. */
export function sellStopStart(s: Pick<BurstSell, 'stopPct'>, entry: number, liq: number | null): number {
  const own = entry * (1 + s.stopPct / 100);
  return liq === null ? own : Math.min(own, entry + (liq - entry) * SELL_STOP_ROOM);
}
/** The stop now, after the lowest offer so far (`low`): at its start, then the price sold, then over the low. Only ever down. */
export function sellStopAt(s: SellExits, entry: number, liq: number | null, low: number): number {
  let stop = sellStopStart(s, entry, liq);
  if (s.costAfterPct !== null && low <= entry * (1 - s.costAfterPct / 100) + 1e-9) stop = Math.min(stop, entry);
  if (s.trail && low <= entry * (1 - s.trail.afterPct / 100) + 1e-9) stop = Math.min(stop, low * (1 + s.trail.overLowPct / 100));
  return stop;
}
export type SellExitWhy = 'target' | 'stop' | 'cost' | 'trail' | 'liquidation' | 'end';
/**
 * Why an open sale is bought back at an offer, or null: held. `low`: the lowest offer before this one, as studied -- an offer
 * cannot move the stop it is judged by. An offer already at the close-out is 'liquidation': the stop was jumped.
 */
export function sellExitAt(s: SellExits, entry: number, liq: number | null, low: number, ask: number, at: number, endAt: number): SellExitWhy | null {
  if (liq !== null && ask >= liq) return 'liquidation';
  const stop = sellStopAt(s, entry, liq, low);
  if (ask >= stop) return stop >= sellStopStart(s, entry, liq) - 1e-9 ? 'stop' : Math.abs(stop - entry) < 1e-9 ? 'cost' : 'trail';
  if (s.targetPct !== null && ask <= entry * (1 - s.targetPct / 100) + 1e-9) return 'target';
  if (at >= endAt) return 'end';
  return null;
}
