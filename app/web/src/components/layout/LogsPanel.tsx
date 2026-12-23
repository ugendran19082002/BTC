import { AlertTriangle, ArrowLeftRight, Gauge, KeyRound, ListChecks, Send } from 'lucide-react';
import { ErrorLogPanel } from '@/components/layout/ErrorLogPanel';
import { TelegramLogCard } from '@/components/desk/TelegramLogCard';
import { DeskMetricsCard } from '@/components/desk/DeskMetricsCard';
import { AccountsPanel } from '@/components/accounts/AccountsPanel';
import { AccountTransferPanel, TransferKeyCard } from '@/components/accounts/AccountTransferPanel';
import { MethodUpdatesLog } from '@/components/strategy/MethodUpdatesLog';
import { usePersisted } from '@/hooks/usePersisted';
import { segGroup, segItem } from '@/components/ui/segment';

/**
 * The desk's logs in one screen: what went wrong, what was sent to the phone,
 * and how fast the desk is running. They were three places -- the Errors screen,
 * and two cards at the foot of Settings -- and Settings itself went on 4 Oct
 * 2026, so they are tabs here. Beside them since 5 Oct 2026, the broker accounts:
 * whose API key the desk trades with. Since 16 Oct 2026, every change to the signal strategies' methods.
 * Since 23 Dec 2026, Account transfer: money between the main Delta account and one account, either way.
 */
const LOG_TABS = [
  { id: 'errors', label: 'Errors', Icon: AlertTriangle },
  { id: 'telegram', label: 'Telegram', Icon: Send },
  { id: 'methods', label: 'Method updates', Icon: ListChecks },
  { id: 'speed', label: 'Speed', Icon: Gauge },
  { id: 'accounts', label: 'Accounts', Icon: KeyRound },
  { id: 'transfer', label: 'Account transfer', Icon: ArrowLeftRight },
] as const;
type LogTab = (typeof LOG_TABS)[number]['id'];

export function LogsPanel() {
  const [saved, setTab] = usePersisted<LogTab>('logs:tab', 'errors');
  const tab: LogTab = LOG_TABS.some((t) => t.id === saved) ? saved : 'errors';
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
      <div role="tablist" aria-label="Logs" className={segGroup('md', 'seg-tabs w-fit')}>
        {LOG_TABS.map(({ id, label, Icon }) => (
          <button
            key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
            className={segItem(tab === id)}
          >
            <Icon size={14} aria-hidden /> {label}
          </button>
        ))}
      </div>
      {tab === 'errors' ? <ErrorLogPanel /> : tab === 'telegram' ? <TelegramLogCard /> : tab === 'methods' ? <MethodUpdatesLog /> : tab === 'speed' ? <DeskMetricsCard /> : tab === 'transfer' ? <AccountTransferPanel /> : (
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3"><AccountsPanel /><TransferKeyCard /></div>
      )}
    </div>
  );
}
