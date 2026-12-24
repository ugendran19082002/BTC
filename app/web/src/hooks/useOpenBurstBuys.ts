import { useMemo } from 'react';
import { getBurstBuy, type BurstBuyRow } from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';
import { openBurstByTrade } from '@/lib/burst-exit-plan';

/**
 * Today's open burst buys by their trade on the desk, read every 10 s while `enabled` (a bought position is on the
 * list): their stop, trail steps and late trail are the burst watcher's, not on the trade (24 Dec 2026).
 */
export function useOpenBurstBuys(enabled: boolean): Map<string, BurstBuyRow> {
  const { data } = usePoll(() => getBurstBuy(1), 10_000, { enabled });
  return useMemo(() => openBurstByTrade(enabled ? data?.buys : null), [data, enabled]);
}
