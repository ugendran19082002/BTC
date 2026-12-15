import { usePhone } from '@/components/mobile/phone-context';
import { Panel } from '@/components/mobile/parts';
import { BurstBuyCard } from '@/components/trade/BurstBuyCard';

/**
 * The burst buy on the phone (15 Dec 2026, owner: "thaniya buy burst menu", "acocunt wise vaikatha"): its own screen under
 * More, one setting for the whole desk -- every trading account follows it -- and every account's buys, by account.
 */
export function BurstBuyScreen() {
  const p = usePhone();
  return (
    <Panel title="Burst buy">
      <BurstBuyCard accounts={p.trading.map((a) => ({ id: a.id, name: a.name }))} />
    </Panel>
  );
}
