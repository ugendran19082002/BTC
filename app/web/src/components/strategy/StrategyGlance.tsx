import { SlidersHorizontal } from 'lucide-react';
import { DistanceRuleChip } from '@/components/strategy/DistanceRuleChip';
import { guardVerdict } from '@/components/strategy/MomentumGuard';
import { Button } from '@/components/ui/button';
import { sideCaps, strikeMostOf, strikeWords } from '@/lib/side-max';
import { anyGuardOn, type StrategyStatus } from '@/types/strategy';
import { cn } from '@/lib/utils';

/**
 * How the account stands against its limits and guards, to read only (18 Dec 2026): the pills that set them are in
 * Settings now, and what they said at a glance -- full or not, a side held back or not -- is still said here.
 */
const Fact = ({ label, value, tone }: { label: string; value: string; tone?: 'up' | 'warn' | 'down' }) => (
  <span className="glance-fact">
    <span className="text-muted-foreground">{label}</span>{' '}
    <b className={cn('tabular-nums', tone === 'down' ? 'text-[var(--down)]' : tone === 'warn' ? 'text-[var(--warn)]' : tone === 'up' ? 'text-[var(--up)]' : 'text-foreground')}>{value}</b>
  </span>
);

export function StrategyGlance({ data, allowed, oneAccount, onSettings }: {
  data: StrategyStatus;
  /** What the strategies switched on allow between them. */
  allowed: number;
  /** An account's own tab: the distance rule is one account's. */
  oneAccount: boolean;
  onSettings?: () => void;
}) {
  const cap = data.signalMaxOpen;
  if (cap === undefined) return null;
  const openNow = data.openNow ?? 0;
  const caps = data.signalSideMaxPct ? sideCaps(cap, data.signalSideMaxPct) : null;
  const most = data.signalStrikeMaxPct === undefined ? null : strikeMostOf(cap, data.signalStrikeMaxPct, data.signalStrikeFixed ?? null);
  const busiest = data.busiestStrike ?? null;
  const guard = data.signalMomentumGuard;
  const verdict = guard && anyGuardOn(guard) ? guardVerdict(guard, guard.now, guard.ivNow) : null;
  const held = verdict ? (['CE', 'PE'] as const).filter((side) => verdict[side]) : [];
  const of = (n: number, max: number) => ({ value: `${n} of ${max}`, tone: n >= max ? 'warn' as const : undefined });
  return (
    <div role="group" aria-label="Limits and guards now" className="glance">
      <Fact label="Open" {...(cap > 0 ? of(openNow, cap) : { value: `${openNow}${allowed > 0 ? ` of ${allowed}` : ''}` })} />
      {data.openBySide && (['CE', 'PE'] as const).map((side) => (
        <Fact key={side} label={side} {...(caps ? of(data.openBySide![side], caps[side]) : { value: String(data.openBySide![side]) })} />
      ))}
      {most !== null && <Fact label="Fullest strike" {...(busiest ? { ...of(busiest.open, most), value: `${strikeWords(busiest.symbol)}: ${busiest.open} of ${most}` } : { value: 'none open' })} />}
      {guard && (
        <Fact label="Guards" tone={!verdict ? undefined : held.length ? 'down' : 'up'}
              value={!verdict ? 'off' : held.length ? `no ${held.join(' or ')} now (${[...new Set(held.map((x) => verdict[x]))].join(', ')})` : 'CE and PE allowed'} />
      )}
      {oneAccount && <DistanceRuleChip />}
      {onSettings && (
        <Button size="sm" variant="outline" className="ml-auto h-8" onClick={onSettings}>
          <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden /> Change in Settings
        </Button>
      )}
    </div>
  );
}
