import { json } from '@/api/client';

/**
 * The Lots menu (owner, 21 Dec 2026; server: http/routes/lots.routes.ts, report/lot-days.ts): each account's wallet now and
 * its replayed days, every day's figure at ONE lot a sale. Read-only.
 */
export type LotDayRow = {
  day: string;
  trades: number; lots: number;
  /** The sales' net after charges. */
  net1Usd: number;
  peak1Usd: number; peakAt: number | null; peakOpen: number;
  /** Replayed with settings older than now's. */
  old?: boolean;
  /**
   * (22 Dec 2026) At 1 to 5 lots a sale, index = lots - 1, every margin at BTC now; and the same with the sell burst lots
   * (`sales`: the sales it raised). Not linear: a burst sale is at max(lots, the rule's lots). Absent from an older server.
   */
  peaks?: LotPeak[]; nets?: number[];
  burst?: { sales: number; peaks: LotPeak[]; nets: number[] } | null;
};
export type LotPeak = { usd: number; at: number | null; open: number };
export type LotsAccount = {
  id: number;
  wallet: { totalUsd: number; freeUsd: number; usedUsd: number } | null;
  open: { sales: number; lots: number };
  lotsNow: number | null;
  /** The account's sell burst lots: on or off, and the rule the days are also worked with (its own, else the tested one). */
  burst?: { on: boolean; count: number; minutes: number; lots: number; until: string; days: string[] };
  /** One lot's margin at an option price of `from` or more (null: under every row). */
  perLot: { from: number | null; leverage: number; usd: number | null }[];
  days: LotDayRow[];
};
export type LotsView = { at: number; usdInr: number; spot: number | null; from: string; to: string; days: number; accounts: LotsAccount[] };
export const getLots = (days: number) => json<LotsView>(`/api/lots?days=${days}`);
