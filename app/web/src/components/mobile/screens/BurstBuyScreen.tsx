import { usePhone } from '@/components/mobile/phone-context';
import { Panel } from '@/components/mobile/parts';
import { BurstBuyStatus } from '@/components/trade/BurstBuyCard';

/**
 * The burst buy on the phone (15 Dec 2026, owner: "thaniya buy burst menu", "mobile app side read purpose, not update
 * setting"): its own screen under More, to read only -- on or off, paper or live, the rows, the hits now (all accounts
 * together) and every account's buys. The setting is changed on the desktop's Burst buy menu.
 */
export function BurstBuyScreen() {
  const p = usePhone();
  return (
    <Panel title="Burst buy">
      <BurstBuyStatus accounts={p.trading.map((a) => ({ id: a.id, name: a.name }))} />
      <p className="m-0 mt-2 text-[11px] text-muted-foreground">To read only. The setting is changed on the desktop&apos;s Burst buy menu.</p>
    </Panel>
  );
}
