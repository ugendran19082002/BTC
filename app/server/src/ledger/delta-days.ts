import { bucketOf, type WalletDay } from './wallet.js';

/**
 * The P&L screen's days as Delta booked them (owner, 23 Dec 2026: "desk pnl, delta pnl rendu tab venum"): the same rows
 * the Daily P&L chart draws from the desk's own record, made instead from Delta's wallet, day by day, as the ledger keeps
 * it (`ledger_days.delta`, read from `GET /v2/wallet/transactions` each night at 11:59 PM and when synced by hand).
 * Nothing is asked of Delta here.
 *
 *   - profit and loss: Delta's trading entries that paid and that cost (`profitUsd` / `lossUsd`); a day kept before those
 *     were split is all the one or the other by its sign, as the desk's own older rows are;
 *   - funding is added to them by its sign (the desk sells options; it is nearly always none, and never hidden);
 *   - charges: Delta's commission and fees less rebates, as a positive number paid;
 *   - net = profit − loss − charges, which is Delta's own day net (`netUsd`: trading + charges + funding);
 *   - trades: Delta's trading entries, one a fill, so not the desk's count of trades.
 *
 * A day with an account Delta has not been read for is still counted from the accounts that were, and named in
 * `partial`, so a short figure is never passed off as the whole of it.
 */

export type DeltaDayRow = {
  day: string;
  realisedUsd: number;
  profitUsd: number;
  lossUsd: number;
  chargesUsd: number;
  netUsd: number;
  trades: number;
  cumulativeUsd: number;
};

export type DeltaDayInput = { day: string; delta: WalletDay | null };

const fillsOf = (w: WalletDay): number =>
  Object.entries(w.byType ?? {}).reduce((n, [type, v]) => n + (bucketOf(type).bucket === 'trading' ? v.n : 0), 0);

/** Every day in the rows, oldest first, every account's added together, with the running net. Pure. */
export function deltaDayRows(input: readonly DeltaDayInput[]): { days: DeltaDayRow[]; partial: string[] } {
  const by = new Map<string, { profit: number; loss: number; charges: number; trades: number; read: number }>();
  const partial = new Set<string>();
  for (const r of input) {
    const g = by.get(r.day) ?? { profit: 0, loss: 0, charges: 0, trades: 0, read: 0 };
    by.set(r.day, g);
    const w = r.delta;
    if (!w) { partial.add(r.day); continue; }
    if (w.complete === false) partial.add(r.day);
    const split = typeof w.profitUsd === 'number' && typeof w.lossUsd === 'number';
    g.profit += split ? w.profitUsd! : Math.max(0, w.tradingUsd);
    g.loss += split ? w.lossUsd! : Math.max(0, -w.tradingUsd);
    const funding = w.fundingUsd ?? 0;
    if (funding > 0) g.profit += funding; else g.loss -= funding;
    g.charges += -(w.chargesUsd ?? 0);
    g.trades += fillsOf(w);
    g.read += 1;
  }
  let running = 0;
  const days = [...by.entries()]
    .filter(([, g]) => g.read > 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([day, g]) => {
      const realisedUsd = g.profit - g.loss;
      const netUsd = realisedUsd - g.charges;
      running += netUsd;
      return { day, realisedUsd, profitUsd: g.profit, lossUsd: g.loss, chargesUsd: g.charges, netUsd, trades: g.trades, cumulativeUsd: running };
    });
  return { days, partial: [...partial].sort() };
}
