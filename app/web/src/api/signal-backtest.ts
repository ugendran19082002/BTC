import { post } from '@/api/client';
import type { MethodOptionRecord } from '@/types/signal-backtest';
import type { AutoMethodsRun, StrategyConfig, WalkForward } from '@/types/strategy';

/*
 * The strategy form's calls on the signal record (8 Dec 2026: the Backtest screen, its saved backtests and its studies
 * were removed; these three are the strategy form's own and stay).
 */

/** Every method's record as options under a strategy's rules as they stand on its form -- saved or not; nothing is saved by asking. */
export const getMethodOptionRecord = (config: StrategyConfig) => post<MethodOptionRecord>('/api/signal-backtest/methods', { config });
/** The methods' daily update, now, on the form's draft: the list it would set by the draft's own win rate, trades and days. Nothing is saved. */
export const pickMethodsNow = (config: StrategyConfig) => post<AutoMethodsRun>('/api/strategies/auto-methods/pick', { config });
/** The draft's daily-update rule walked forward over finished days, the last `holdout` held out (`walkForward`). Read-only. */
export const walkMethodsForward = (config: StrategyConfig, o: { holdout: number }) => post<WalkForward>('/api/strategies/auto-methods/walk-forward', { config, holdout: o.holdout });
