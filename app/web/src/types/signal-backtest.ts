/*
 * The strategy form's method record (8 Dec 2026: the Backtest screen, its saved backtests and its studies were
 * removed with every type of theirs; this record is the strategy form's own and stays).
 */

/** Which board a day's options were priced from: the contract's own minutes, the mark's, or 5-minute boards. */
export type BoardGrain = 'own-1m' | 'mark-1m' | '5m';

/**
 * Every method's record as options under one strategy's rules as they stand on its form (`POST
 * /api/signal-backtest/methods`): each method on all its signals in the strategy's way and timeframes, sold and
 * bought back as the strategy would, in dollars after charges.
 */
export type MethodOptionRecord = {
  from: string; to: string;
  priced?: Record<BoardGrain, number>;
  /** What of the strategy could not be replayed, in words. */
  caveats: string[];
  signals: number; trades: number;
  methods: { method: string; trades: number; wins: number; net: number; byTf: { tf: string; trades: number; wins: number; net: number }[] }[];
};
