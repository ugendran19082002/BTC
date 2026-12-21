import { usePhone } from '@/components/mobile/phone-context';
import { Panel } from '@/components/mobile/parts';
import { LotsScreen } from '@/components/lots/LotsScreen';

/** The Lots calculator on the phone (21 Dec 2026): the desktop's own, its tables as cards. It saves nothing, so nothing here is a setting. */
export function LotsPhone() {
  const p = usePhone();
  return <Panel><LotsScreen accounts={p.trading.map((a) => ({ id: a.id, name: a.name }))} /></Panel>;
}
