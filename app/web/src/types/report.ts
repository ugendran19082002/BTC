/** Mirrors app/server/src/trading/pnl-history.ts. */

export type DayRow = {
  /** IST calendar day, YYYY-MM-DD. */
  day: string;
  realisedUsd: number;
  /** The day's booked gains and booked losses, each positive: realised = profit − loss. Absent from an older server. */
  profitUsd?: number;
  lossUsd?: number;
  chargesUsd: number;
  /** realised − charges. */
  netUsd: number;
  trades: number;
  /** Running net from the first day in the range. */
  cumulativeUsd: number;
};

export type DaysReport = {
  mode: 'live' | 'paper';
  from: string;
  to: string;
  /** More trades in the range than the server reads at once (100,000): the figures are of the newest (4 Nov 2026). */
  truncated?: boolean;
  days: DayRow[];
  totals: {
    realisedUsd: number;
    chargesUsd: number;
    netUsd: number;
    tradingDays: number;
    winDays: number;
    lossDays: number;
    best: { day: string; netUsd: number } | null;
    worst: { day: string; netUsd: number } | null;
  };
};

/**
 * The same days from Delta's own wallet record (ledger_days, read nightly at 23:59 and by Logs -> Ledger sync),
 * not the desk's trades: GET /api/report/delta-days. `trades` there is the day's fill count. `partial`: days an
 * account had not been read for, or Delta's record was not complete yet.
 */
export type DeltaDaysReport = {
  mode: 'live' | 'paper';
  from: string;
  to: string;
  source: 'delta';
  syncedAt: number | null;
  partial: string[];
  days: DayRow[];
  totals: { realisedUsd: number; chargesUsd: number; netUsd: number; trades: number };
};

export type MtmSample = {
  at: number;
  day: string;
  realisedUsd: number;
  unrealisedUsd: number;
  chargesUsd: number;
  netUsd: number;
};

export type MtmReport = {
  mode: 'live' | 'paper';
  day: string;
  samples: MtmSample[];
  stats: {
    nowUsd: number | null;
    min: { at: number; netUsd: number } | null;
    max: { at: number; netUsd: number } | null;
    maxDrawdown: { usd: number; at: number } | null;
  };
  /** Days that have a line, newest first. */
  days: string[];
};
