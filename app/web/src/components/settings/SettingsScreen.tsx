import { useState, type ReactNode } from 'react';
import { ArrowLeftRight, Crosshair, Gauge, LogOut, ShieldCheck, SlidersHorizontal, type LucideIcon } from 'lucide-react';
import type { TradeStatus } from '@/types/trade';
import { BtcLevelDeltaCard } from '@/components/trade/BtcLevelDeltaCard';
import { CloseTogetherCard } from '@/components/trade/CloseTogetherCard';
import { DistanceDeltaCard } from '@/components/trade/DistanceDeltaCard';
import { DistanceSkipCard } from '@/components/trade/DistanceSkipCard';
import { FlowSkipCard } from '@/components/trade/FlowSkipCard';
import { LossBudget } from '@/components/trade/LossBudget';
import { MoveExitCard } from '@/components/trade/MoveExitCard';
import { SessionLossLimit } from '@/components/trade/SessionLossLimit';
import { ShortLimit } from '@/components/trade/ShortLimit';
import { TrendGuardCard } from '@/components/trade/TrendGuardCard';
import { WeekdayLotsCard } from '@/components/trade/WeekdayLotsCard';
import { ClusterLotsCard } from '@/components/trade/ClusterLotsCard';
import { WeekendDeltaCard } from '@/components/trade/WeekendDeltaCard';
import { WipeSkipCard } from '@/components/trade/WipeSkipCard';
import { LeveragePriceCard } from '@/components/strategy/LeveragePrice';
import { EntryGuards, OpenTradeLimits, SwapAndReentry } from './StrategyRules';
import { useStrategySettings, type StrategySettings } from './useStrategySettings';

/**
 * Settings (owner, 18 Dec 2026: "strategy menu la irukra settings and position la irukra setting move to new setting
 * section, section wise, user friendly, responsive"): everything that decides how the account shown trades, in five
 * sections. They were in two places -- a row of pills over the strategies, and a long list under the money on
 * Positions. Placement only: each card is the card it was, reads and saves what it did, and what it changes on the desk
 * is unchanged. A strategy's own settings stay on the strategy, a group's on the group, the bursts' on their menus.
 *
 * A section opened stays as it was left while another is looked at, so figures typed and not saved are not lost.
 */
type Ctx = { status: TradeStatus | null; s: StrategySettings };
type Section = { id: SettingsSection; title: string; says: string; icon: LucideIcon; body: (c: Ctx) => ReactNode };
type SettingsSection = 'limits' | 'guards' | 'strike' | 'exits' | 'repeat';

/** Cards one under the other: two stacks side by side where there is room, so a long card leaves no hole beside it. */
const Stack = ({ children }: { children: ReactNode }) => <div className="setting-stack">{children}</div>;
const Card = ({ title, children }: { title?: string; children: ReactNode }) => (
  <div className="setting-card">
    {title && <h3 className="setting-card-title">{title}</h3>}
    {children}
  </div>
);

const SETTINGS_SECTIONS: readonly Section[] = [
  {
    id: 'limits', title: 'Limits', says: 'How much may be open, and how much may be lost', icon: Gauge,
    body: ({ status, s }) => (
      <>
        <Stack>
          <Card title="Open trades"><OpenTradeLimits s={s} /></Card>
          {status && (
            <Card title="Lots and the day's loss">
              <LossBudget status={status} />
              <ShortLimit held={status.room?.sell.held ?? status.positions.reduce((n, p) => n + Math.abs(p.size), 0)} inForce={status.limits.maxShortContracts} />
            </Card>
          )}
        </Stack>
        <Stack>
          <Card><WeekdayLotsCard /></Card>
          <Card><ClusterLotsCard /></Card>
          <Card><SessionLossLimit /></Card>
        </Stack>
      </>
    ),
  },
  {
    id: 'guards', title: 'Entry guards', says: 'When a signal is not sold', icon: ShieldCheck,
    body: ({ s }) => (
      <>
        <Stack>
          <Card title="Market guards"><EntryGuards s={s} /></Card>
          <Card><TrendGuardCard /></Card>
          <Card><FlowSkipCard /></Card>
        </Stack>
        <Stack>
          <Card><DistanceSkipCard /></Card>
          <Card><WipeSkipCard /></Card>
        </Stack>
      </>
    ),
  },
  {
    id: 'strike', title: 'Strike & leverage', says: 'Which strike is sold, and at what leverage', icon: Crosshair,
    body: () => (
      <>
        <Stack>
          <Card><DistanceDeltaCard /></Card>
          <Card><WeekendDeltaCard /></Card>
        </Stack>
        <Stack>
          <Card><LeveragePriceCard /></Card>
          <Card><BtcLevelDeltaCard /></Card>
        </Stack>
      </>
    ),
  },
  {
    id: 'exits', title: 'Exits', says: 'When open trades are closed early, and how', icon: LogOut,
    body: () => (
      // One stack: the exit's rows of times and figures want the whole width.
      <Stack>
        <Card><MoveExitCard /></Card>
        <Card><CloseTogetherCard /></Card>
      </Stack>
    ),
  },
  {
    id: 'repeat', title: 'Swap & re-entry', says: 'Making room for a new signal, and selling again after an exit', icon: ArrowLeftRight,
    body: ({ s }) => <Stack><Card title="Swap and re-entry"><SwapAndReentry s={s} /></Card></Stack>,
  },
];

/** A section remembered from another build may be gone: the first, then. */
const asSection = (v: string): SettingsSection => SETTINGS_SECTIONS.find((x) => x.id === v)?.id ?? SETTINGS_SECTIONS[0]!.id;

export function SettingsScreen({ account, live = false, status, section: chosen, onSection }: {
  /** The name of the account shown; null while there is only one. */
  account: string | null;
  /** The desk trades real money: said beside the name. */
  live?: boolean;
  /** The account's own day; null where it has no desk of its own (switched off). */
  status: TradeStatus | null;
  /** The section left open last, as remembered. */
  section: string;
  onSection: (s: SettingsSection) => void;
}) {
  const s = useStrategySettings();
  const section = asSection(chosen);
  const [seen, setSeen] = useState<readonly SettingsSection[]>([section]);
  // Opened from a link elsewhere, the section comes in from outside: seen from then on.
  if (!seen.includes(section)) setSeen([...seen, section]);
  const shown = SETTINGS_SECTIONS.find((x) => x.id === section)!;
  return (
    <section className="settings" aria-label="Settings">
      <header className="settings-head">
        <span className="settings-head-icon"><SlidersHorizontal size={18} aria-hidden /></span>
        <div className="min-w-0">
          <h2 className="m-0 text-[16px] font-bold">Settings{account && <> · {account}</>}</h2>
          <p className="m-0 text-[12px] text-muted-foreground">
            {account ? 'A change here is this account’s only.' : 'How the desk trades.'} {live ? 'Real money: what is saved is used from the next signal.' : 'What is saved is used from the next signal.'}
          </p>
        </div>
      </header>
      <div className="settings-body">
        <nav className="settings-nav" aria-label="Settings sections">
          {SETTINGS_SECTIONS.map(({ id, title, says, icon: Icon }) => (
            <button key={id} type="button" aria-current={id === section ? 'true' : undefined} onClick={() => onSection(id)}>
              <Icon size={16} aria-hidden />
              <span className="min-w-0"><b>{title}</b><small>{says}</small></span>
            </button>
          ))}
        </nav>
        <div className="min-w-0">
          <p className="settings-says">{shown.says}.</p>
          {s.failed && <p role="alert" className="settings-failed">Not saved. {s.failed}</p>}
          {s.error && !s.data && <p role="alert" className="settings-failed">The strategies&apos; settings could not be read: {s.error.message}</p>}
          {SETTINGS_SECTIONS.filter((x) => seen.includes(x.id)).map((x) => (
            <section key={x.id} aria-label={x.title} hidden={x.id !== section} className="settings-grid">{x.body({ status, s })}</section>
          ))}
        </div>
      </div>
    </section>
  );
}
