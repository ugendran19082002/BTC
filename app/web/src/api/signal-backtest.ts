import { post } from '@/api/client';
import type { MethodOptionRecord } from '@/types/signal-backtest';
import type { StrategyConfig } from '@/types/strategy';

/*
 * The strategy form's calls on the signal record (8 Dec 2026: the Backtest screen, its saved backtests and its studies
 * were removed; this one is the strategy form's own and stays).
 */

/** Every method's record as options under a strategy's rules as they stand on its form -- saved or not; nothing is saved by asking. */
export const getMethodOptionRecord = (config: StrategyConfig) => post<MethodOptionRecord>('/api/signal-backtest/methods', { config });
