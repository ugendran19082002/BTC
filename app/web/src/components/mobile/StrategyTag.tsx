import { Bot, CalendarClock, Hand } from 'lucide-react';
import type { Trade } from '@/types/trade';
import { cn } from '@/lib/utils';
import { GroupTag } from '@/components/strategy/GroupTag';

/**
 * Which strategy placed a trade, as a tag (owner, 8 Oct 2026: "strategy name tag -- orders history, trade history
 * and positions, on the phone"): the strategy's name in a small coloured pill, the same on Positions, Orders and
 * Trade history, so the eye finds it in the same shape on each. Until now the name was the last of a grey line --
 * after the signal's own name, where a long one pushed it off a 360px screen -- and on Orders a signal trade did
 * not say its strategy at all.
 *
 * A trade nobody scheduled reads "By hand", in grey; the best-pick auto-trade "Best pick". A long name is cut with
 * an ellipsis inside the tag, which never grows past the room it is given; the whole of it is read out.
 */

type Plan = NonNullable<Trade['plan']>;

/** Who placed it, in the words the tag shows: the strategy's name (its id for a trade from before names were kept), "By hand", "Best pick". */
export function placedBy(plan: Pick<Plan, 'origin' | 'strategyId' | 'strategyName'> | null | undefined): { kind: 'strategy' | 'manual' | 'best-pick' | 'burst' | 'burst-sell'; label: string } {
  const named = plan?.strategyName ?? plan?.strategyId ?? null;
  // A record from before the origin was written: a strategy if it carries one, by hand if not.
  const kind = plan?.origin ?? (named ? 'strategy' : 'manual');
  if (kind === 'best-pick') return { kind, label: 'Best pick' };
  if (kind === 'burst') return { kind, label: named ?? 'Burst buy' };
  if (kind === 'burst-sell') return { kind, label: named ?? 'Burst sell' };
  if (kind === 'strategy') return { kind, label: named ?? 'Strategy' };
  return { kind: 'manual', label: 'By hand' };
}

export function StrategyTag({ plan, className }: { plan: Pick<Plan, 'origin' | 'strategyId' | 'strategyName'> | null | undefined; className?: string }) {
  const { kind, label } = placedBy(plan);
  const Icon = kind === 'strategy' ? CalendarClock : kind === 'best-pick' || kind === 'burst' || kind === 'burst-sell' ? Bot : Hand;
  return (
    <span
      aria-label={kind === 'strategy' ? `Strategy: ${label}` : kind === 'best-pick' ? 'Placed by best pick' : kind === 'burst' ? `Burst buy: ${label}` : kind === 'burst-sell' ? `Burst sell: ${label}` : 'Placed by hand'}
      title={label}
      className={cn(
        'inline-flex min-w-0 max-w-full items-center gap-1 rounded px-1.5 py-0.5 text-[11.5px] font-semibold leading-tight',
        kind === 'manual' ? 'bg-muted text-muted-foreground' : 'bg-[var(--accent-soft)] text-[var(--accent)]',
        className,
      )}
    >
      <Icon className="h-3 w-3 shrink-0" aria-hidden />
      <span className="min-w-0 truncate">{label}</span>
    </span>
  );
}

/**
 * The tag, its group's, then what else there is to say on the same line -- the signal, the account -- in grey, cut
 * where the line ends. The strategy's tag keeps up to 45% of the line and its group's up to a third, so a long
 * strategy name, group name and signal name each show their start.
 */
export function PlacedLine({ plan, rest, className }: { plan: Parameters<typeof StrategyTag>[0]['plan']; rest?: (string | null | undefined | false)[]; className?: string }) {
  const more = (rest ?? []).filter(Boolean).join(' · ');
  return (
    <span className={cn('flex min-w-0 items-center gap-1.5', className)}>
      <StrategyTag plan={plan} className="max-w-[45%] shrink-0" />
      {/* Its group, beside it, with room of its own: the signal's grey words are the ones cut first. */}
      <GroupTag strategyId={plan?.strategyId} className="max-w-[32%] shrink-0" />
      {more && <span className="min-w-0 truncate text-[12px] text-muted-foreground">{more}</span>}
    </span>
  );
}
