import { Activity, MoveHorizontal, ArrowDownUp, Bell, BookOpen, Bot, Calculator, CalendarRange, Gauge, Landmark, LineChart, ListChecks, ListOrdered, Settings, TrendingDown, Zap } from 'lucide-react';
import { usePhone, type Sub } from '@/components/mobile/phone-context';
import { Panel, ListButton } from '@/components/mobile/parts';
import { phoneAlerts } from '@/lib/phone-alerts';
import { DeskSwitch } from '@/components/mobile/DeskSwitch';

/** More (6 Oct 2026): the screens that do not need a tab of their own, one tap each. */

const ITEMS: { sub: Sub; label: string; hint: string; icon: typeof Bell }[] = [
  { sub: 'orders', label: 'Orders', hint: 'The day\'s orders: asked, filled, cancelled, rejected', icon: ListOrdered },
  { sub: 'ledger', label: 'Ledger', hint: 'Each day\'s profit, loss and charges, checked against Delta', icon: BookOpen },
  { sub: 'pairs', label: 'Signal history pairs', hint: 'Best and worst method + time frame', icon: ArrowDownUp },
  { sub: 'report', label: 'Market report', hint: 'Each expiry day\'s market type, and the best pairs on it', icon: CalendarRange },
  { sub: 'price', label: 'Price changes', hint: 'BTC now against 1m to 12h, from → now', icon: Activity },
  { sub: 'distance', label: 'Distance changes', hint: '0.14 delta strike from BTC, CE and PE, 1m to 12h', icon: MoveHorizontal },
  { sub: 'pressure', label: 'Pressure', hint: 'Option flow CE / PE, big move catch', icon: Gauge },
  { sub: 'account', label: 'Account', hint: 'Wallet, margin, each account', icon: Landmark },
  { sub: 'market', label: 'Market', hint: 'BTC perp, funding, the next expiry', icon: LineChart },
  { sub: 'strategies', label: 'Strategies', hint: 'Today\'s runs and signals', icon: Bot },
  { sub: 'burst', label: 'Burst buy', hint: 'Hits now and every account\'s buys (to read; set on the desktop)', icon: Zap },
  { sub: 'burst-sell', label: 'Burst sell', hint: 'Sales at a burst, and the margin each account needs (to read; set on the desktop)', icon: TrendingDown },
  { sub: 'lots', label: 'Calculator', hint: 'Margin, buffer and loss days at 1 to 5 lots (nothing is changed)', icon: Calculator },
  { sub: 'method-log', label: 'Method updates', hint: 'Each change to a strategy\'s methods: daily or by hand', icon: ListChecks },
  { sub: 'alerts', label: 'Alerts', hint: 'What needs a look, Telegram\'s log', icon: Bell },
  { sub: 'settings', label: 'Status & settings', hint: 'Desk health, sign-in, build', icon: Settings },
];

export const SUB_TITLE: Record<Sub, string> = {
  orders: 'Orders', history: 'Trade history', pairs: 'Signal pairs', report: 'Market report', price: 'Price change', distance: 'Distance change', pressure: 'Pressure', account: 'Account', market: 'Market', strategies: 'Strategies', 'method-log': 'Method updates', ledger: 'Ledger', alerts: 'Alerts', settings: 'Status', burst: 'Burst buy', 'burst-sell': 'Burst sell', lots: 'Calculator',
};

/** `orders`: today's count, as it stood under the Orders tab before the screen moved here. */
export function MoreScreen({ orders = 0 }: { orders?: number }) {
  const p = usePhone();
  const alerts = phoneAlerts(p.status, p.glance, p.perp).length;
  return (
    <>
      <Panel>
        <ul className="m-0 list-none divide-y divide-[var(--line-soft)] p-0">
          {ITEMS.map((it) => (
            <li key={it.sub}>
              <ListButton onClick={() => p.go({ tab: 'more', sub: it.sub })} label={it.label}>
                <span className="flex items-center gap-3">
                  <it.icon aria-hidden="true" className="h-5 w-5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0">
                    <span className="block text-[15px] font-medium">
                      {it.label}
                      {it.sub === 'orders' && orders > 0 && <span className="ml-2 rounded-full bg-muted px-1.5 text-[11px] font-semibold text-muted-foreground">{orders}</span>}
                      {it.sub === 'alerts' && alerts > 0 && <span className="ml-2 rounded-full bg-[var(--down)] px-1.5 text-[11px] font-semibold text-white">{alerts}</span>}
                    </span>
                    <span className="line-clamp-2 text-[12.5px] leading-snug text-muted-foreground">{it.hint}</span>
                  </span>
                </span>
              </ListButton>
            </li>
          ))}
        </ul>
      </Panel>
      <DeskSwitch />
    </>
  );
}
