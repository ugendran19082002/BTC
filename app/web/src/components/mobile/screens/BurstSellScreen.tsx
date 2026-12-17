import { usePhone } from '@/components/mobile/phone-context';
import { Panel } from '@/components/mobile/parts';
import { BurstSellStatus } from '@/components/trade/BurstSellCard';

/**
 * The burst sell on the phone (17 Dec 2026), as the burst buy's screen is: to read only -- on or off, the hits now, the
 * margin each account needs, and every account's paper sales. The setting is changed on the desktop's Burst sell menu.
 */
export function BurstSellScreen() {
  const p = usePhone();
  return (
    <Panel title="Burst sell">
      <BurstSellStatus accounts={p.trading.map((a) => ({ id: a.id, name: a.name }))} />
      <p className="m-0 mt-2 text-[11px] text-muted-foreground">To read only. The setting is changed on the desktop&apos;s Burst sell menu.</p>
    </Panel>
  );
}
