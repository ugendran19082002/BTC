import { rows } from '../db/pool.js';

/**
 * The afternoon flow skip (owner, 11 Dec 2026: "From 13:00, funding or volume → skip ... account wise build ui backend db
 * ... default on"): from 13:00 to the close a new sale is not made while
 *   A. the perp's funding favours the side it sells -- no call while funding is at or over the line (the crowd long and
 *      paying, a squeeze up hits sold calls), no put while it is at or under minus the line; or
 *   B. BTC's traded volume over the last 15 finished minutes runs at the ratio or more of the last 2 hours' -- either side.
 *
 * Found in the 11 Dec 2026 pattern study: afternoon sales on the side funding favoured lost ₹1.07 a trade with 19% stop hits
 * (6% otherwise), and afternoon sales in a volume surge ₹0.41 a trade; in the morning the same flags mark winning trades,
 * so the rule holds from 13:00 only. Replayed 13 Oct – 11 Dec 2026 on every live setting ("xfv"): net +₹4,999, losses ₹9,365
 * fewer, stop hits 7,513 → 6,498, worst day −₹4,715 → −₹3,370, better in each month (Oct +₹1,104, Nov +₹562, Dec +₹3,333),
 * and +₹1,788 without the 5–9 Dec crash. A smaller delta in place of the skip earned far less (+₹663 to +₹1,947), and
 * starting earlier less again (12:30 +₹3,750, 12:00 +₹2,012, 11:30 −₹1,412).
 *
 * Funding is read as the desk's perp record keeps it (`perp_snapshots.funding_rate`, every 5 minutes) times 100: the line
 * 0.60 is a kept 0.006. Volume from `trade_flow_1m` (buy and sell volume a minute), finished minutes only, as the replay
 * read them. A reading the record cannot give does not skip. Kept per account (`FLOW_SKIP_KEY`); on until switched off
 * (owner: "default on"). Open trades are not touched.
 */
export type FlowSkip = {
  on: boolean; from: string; to: string;
  funding: { on: boolean; line: number };
  volume: { on: boolean; ratio: number };
};
export const FLOW_SKIP_KEY = 'signal_flow_skip';
export const FLOW_SKIP_DEFAULT: FlowSkip = { on: true, from: '13:00', to: '17:30', funding: { on: true, line: 0.6 }, volume: { on: true, ratio: 2.09 } };
/** The volume windows the replay read: the last 15 finished minutes against the last 120, and how many of each must be there. */
export const FLOW_SHORT_MIN = 15, FLOW_LONG_MIN = 120, FLOW_SHORT_NEED = 12, FLOW_LONG_NEED = 90;
/** How old the funding reading may be (the record is every 5 minutes). */
export const FLOW_FUNDING_MAX_AGE_MS = 11 * 60_000;

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const mins = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
const num = (n: unknown, lo: number, hi: number): n is number => typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi;

/** What is wrong with a setting, in words; empty when it can be kept. */
export function flowSkipProblems(x: unknown): string[] {
  if (!x || typeof x !== 'object') return ['Give the switch, the hours, the funding line and the volume ratio.'];
  const v = x as Partial<FlowSkip>;
  const bad: string[] = [];
  if (typeof v.on !== 'boolean') bad.push('The switch is on or off.');
  if (typeof v.from !== 'string' || !HM.test(v.from) || typeof v.to !== 'string' || !HM.test(v.to)) bad.push('The hours are a start and an end, HH:MM.');
  else if (v.from === v.to) bad.push('The hours start and end at different times.');
  if (!v.funding || typeof v.funding !== 'object' || typeof v.funding.on !== 'boolean') bad.push('The funding check is on or off.');
  else if (!num(v.funding.line, 0.05, 5)) bad.push('The funding line is 0.05 to 5.');
  if (!v.volume || typeof v.volume !== 'object' || typeof v.volume.on !== 'boolean') bad.push('The volume check is on or off.');
  else if (!num(v.volume.ratio, 1.1, 10)) bad.push('The volume ratio is 1.1 to 10 times.');
  return bad;
}
/** Only the setting's own fields, as kept. */
export const keptFlowSkip = (v: FlowSkip): FlowSkip => ({
  on: v.on, from: v.from, to: v.to, funding: { on: v.funding.on, line: v.funding.line }, volume: { on: v.volume.on, ratio: v.volume.ratio },
});
/** A kept setting, read: none kept is the default (on); one that will not read is the default too. */
export function parseFlowSkip(raw: string | null | undefined): FlowSkip {
  if (!raw) return FLOW_SKIP_DEFAULT;
  try {
    const v = JSON.parse(raw) as FlowSkip;
    return flowSkipProblems(v).length ? FLOW_SKIP_DEFAULT : keptFlowSkip(v);
  } catch {
    return FLOW_SKIP_DEFAULT;
  }
}

/** Whether the hours cover an IST minute of the day; hours that end at or before they start run over midnight. */
export function flowSkipHours(s: FlowSkip, istMin: number): boolean {
  const a = mins(s.from), b = mins(s.to);
  return a < b ? istMin >= a && istMin < b : istMin >= a || istMin < b;
}

/** Funding (× 100, as the line is set) and the volume ratio now; null where the record cannot give it. */
export type FlowReading = { funding: number | null; fundingAt: number | null; volRatio: number | null; shortBars: number; longBars: number };

/**
 * Why a sale on this side is not made now, in words; null when it is made: off, outside the hours, or neither check
 * firing (a check whose reading is missing does not fire).
 */
export function flowSkipWhy(s: FlowSkip, side: 'CE' | 'PE', r: FlowReading, istMin: number): string | null {
  if (!s.on || !flowSkipHours(s, istMin)) return null;
  const hours = `${s.from}–${s.to}`;
  if (s.funding.on && r.funding !== null) {
    const f = r.funding;
    if (side === 'CE' && f >= s.funding.line - 1e-9) return `flow skip: funding ${f.toFixed(2)} at or over ${s.funding.line} favours a rise -- no call sold (${hours})`;
    if (side === 'PE' && -f >= s.funding.line - 1e-9) return `flow skip: funding ${f.toFixed(2)} at or under −${s.funding.line} favours a fall -- no put sold (${hours})`;
  }
  if (s.volume.on && r.volRatio !== null && r.volRatio >= s.volume.ratio - 1e-9) {
    return `flow skip: volume over the last ${FLOW_SHORT_MIN} minutes ${r.volRatio.toFixed(2)}× the last ${FLOW_LONG_MIN} minutes', at or over ${s.volume.ratio}× -- nothing sold (${hours})`;
  }
  return null;
}

/** The volume ratio from minute rows (finished minutes before `minuteStart`): null with too few of either window. */
export function volumeRatio(bars: readonly { at: number; volume: number }[], minuteStart: number): { ratio: number | null; shortBars: number; longBars: number } {
  const long = bars.filter((b) => b.at < minuteStart && b.at >= minuteStart - FLOW_LONG_MIN * 60_000);
  const short = long.filter((b) => b.at >= minuteStart - FLOW_SHORT_MIN * 60_000);
  if (short.length < FLOW_SHORT_NEED || long.length < FLOW_LONG_NEED) return { ratio: null, shortBars: short.length, longBars: long.length };
  const avg = (xs: readonly { volume: number }[]) => xs.reduce((a, b) => a + b.volume, 0) / xs.length;
  const base = avg(long);
  return { ratio: base > 0 ? avg(short) / base : null, shortBars: short.length, longBars: long.length };
}

let cache: { minute: number; r: FlowReading } | null = null;
/** For tests: forget the minute's reading. */
export const resetFlowSkipCacheForTest = () => { cache = null; };

/** Funding and the volume ratio at a moment, from the desk's own record; read once a minute. */
export async function flowReading(nowMs: number): Promise<FlowReading> {
  const minute = Math.floor(nowMs / 60_000) * 60_000;
  if (cache && cache.minute === minute) return cache.r;
  let r: FlowReading = { funding: null, fundingAt: null, volRatio: null, shortBars: 0, longBars: 0 };
  try {
    const [f, bars] = await Promise.all([
      rows<{ at: string | number; funding_rate: number | null }>(
        'SELECT at, funding_rate FROM perp_snapshots WHERE at <= $1 AND funding_rate IS NOT NULL ORDER BY at DESC LIMIT 1', [nowMs]),
      rows<{ at: string | number; v: number }>(
        'SELECT at, buy_volume + sell_volume AS v FROM trade_flow_1m WHERE at >= $1 AND at < $2', [minute - FLOW_LONG_MIN * 60_000, minute]),
    ]);
    const fr = f[0];
    const fresh = fr && nowMs - Number(fr.at) <= FLOW_FUNDING_MAX_AGE_MS;
    const vr = volumeRatio(bars.map((b) => ({ at: Number(b.at), volume: Number(b.v) })), minute);
    r = { funding: fresh ? Number(fr.funding_rate) * 100 : null, fundingAt: fresh ? Number(fr.at) : null, volRatio: vr.ratio, shortBars: vr.shortBars, longBars: vr.longBars };
  } catch {
    // No record (a desk with no flow tables yet): nothing is skipped.
  }
  cache = { minute, r };
  return r;
}
