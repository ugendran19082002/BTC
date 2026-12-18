import { useState } from 'react';
import { getStrategies } from '@/api/strategy';
import { usePoll } from '@/hooks/usePoll';
import type { StrategyStatus } from '@/types/strategy';

/**
 * The settings that are every strategy's of the account shown -- limits, guards, swaps, re-entry -- read every five
 * seconds and saved one at a time: which is being saved, and what the server said if it refused.
 */
export function useStrategySettings() {
  const { data, error, refresh } = usePoll<StrategyStatus>(getStrategies, 5_000);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  /** Do it and read again; false where it was refused, and then the field goes back to what is saved. */
  const act = async (key: string, fn: () => Promise<unknown>): Promise<boolean> => {
    setBusy(key);
    setFailed(null);
    try {
      await fn();
      refresh();
      return true;
    } catch (e) {
      setFailed((e as Error).message);
      return false;
    } finally {
      setBusy(null);
    }
  };
  return { data, error, busy, failed, setFailed, act };
}
export type StrategySettings = ReturnType<typeof useStrategySettings>;
