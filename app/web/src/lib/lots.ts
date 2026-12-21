import type { LotDayRow, LotsAccount } from '@/api/lots';

/**
 * The Lots menu's sums (owner, 21 Dec 2026), from days kept at one lot a sale: everything is that figure times the lots.
 *
 * Whether N lots fit is asked twice, the second the harder:
 *   the busiest moment's margin × N must be in the wallet, or sales are refused for margin;
 *   and with the loss days chosen taken off first, it must still be.
 * So the money N lots need = N × (busiest margin + the loss days' sum).
 */
export type LossKind = 'worst' | 'latest';
export type DayNet = { day: string; net: number };

/** Days over and checked, oldest first, as money. */
export const netsOf = (days: readonly LotDayRow[]): DayNet[] =>
  days.filter((d) => !d.live && d.net1Usd !== null).map((d) => ({ day: d.day, net: d.net1Usd! })).sort((a, b) => a.day.localeCompare(b.day));

/** Every account's days added up, day by day. */
export function netsTogether(accounts: readonly Pick<LotsAccount, 'days'>[]): DayNet[] {
  const by = new Map<string, number>();
  for (const a of accounts) for (const d of netsOf(a.days)) by.set(d.day, (by.get(d.day) ?? 0) + d.net);
  return [...by].map(([day, net]) => ({ day, net })).sort((a, b) => a.day.localeCompare(b.day));
}

/** The loss days asked for: the `n` biggest, biggest first; or the `n` latest, newest first. Fewer where there are fewer. */
export function lossDays(days: readonly DayNet[], kind: LossKind, n: number): DayNet[] {
  const lost = days.filter((d) => d.net < 0);
  return (kind === 'worst' ? [...lost].sort((a, b) => a.net - b.net) : [...lost].reverse()).slice(0, n);
}
export const sumOf = (days: readonly DayNet[]) => days.reduce((t, d) => t + d.net, 0);

export type DayStats = {
  days: number; profitDays: number; lossDays: number; avgProfit: number | null; avgLoss: number | null;
  best: DayNet | null; worst: DayNet | null; net: number;
  /** The most the total fell from its highest, in a row of days. */
  fall: number;
  /** The most loss days one after another. */
  longestRun: number;
};
export function statsOf(days: readonly DayNet[]): DayStats {
  const won = days.filter((d) => d.net > 0), lost = days.filter((d) => d.net < 0);
  let total = 0, top = 0, fall = 0, run = 0, longestRun = 0;
  for (const d of days) {
    total += d.net; top = Math.max(top, total); fall = Math.max(fall, top - total);
    run = d.net < 0 ? run + 1 : 0; longestRun = Math.max(longestRun, run);
  }
  const pick = (f: (a: DayNet, b: DayNet) => boolean) => days.reduce<DayNet | null>((b, d) => (b === null || f(d, b) ? d : b), null);
  return {
    days: days.length, profitDays: won.length, lossDays: lost.length,
    avgProfit: won.length ? sumOf(won) / won.length : null, avgLoss: lost.length ? sumOf(lost) / lost.length : null,
    best: pick((a, b) => a.net > b.net), worst: pick((a, b) => a.net < b.net), net: total, fall, longestRun,
  };
}

/** The day whose busiest moment held the most, today's so far among them. */
export const busiestDay = (days: readonly LotDayRow[]): LotDayRow | null => days.reduce<LotDayRow | null>((b, d) => (b === null || d.peak1Usd > b.peak1Usd ? d : b), null);
/** An ordinary day's busiest moment: the middle one. */
export function usualPeak(days: readonly LotDayRow[]): number | null {
  const p = days.filter((d) => !d.live).map((d) => d.peak1Usd).sort((a, b) => a - b);
  return p.length ? (p.length % 2 ? p[(p.length - 1) / 2]! : (p[p.length / 2 - 1]! + p[p.length / 2]!) / 2) : null;
}

export type Fit = {
  lots: number;
  /** The busiest moment's margin, the loss days' sum (above zero), and both. */
  margin: number; loss: number; need: number;
  /** What the busiest moment leaves; the wallet after the loss days; what is to be added for both. */
  spare: number; after: number; add: number;
  verdict: 'fits' | 'tight' | 'no';
};
/** `margin1` and `loss1` (above zero) at one lot. */
export function fitOf(wallet: number, margin1: number, loss1: number, lots: number): Fit {
  const margin = margin1 * lots, loss = loss1 * lots, need = margin + loss;
  return {
    lots, margin, loss, need, spare: wallet - margin, after: wallet - loss, add: Math.max(0, need - wallet),
    verdict: wallet >= need ? 'fits' : wallet >= margin ? 'tight' : 'no',
  };
}
/** The most whole lots a wallet holds, `each` a lot; null with nothing to divide by. */
export const mostLots = (wallet: number, each: number): number | null => (each > 0 ? Math.max(0, Math.floor(wallet / each + 1e-9)) : null);
