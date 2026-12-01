import { ShieldCheck, ShieldAlert } from 'lucide-react';
import { json } from '@/api/client';
import { usePoll } from '@/hooks/usePoll';
import { anyGuardOn, guardsLabel, type StrategyStatus } from '@/types/strategy';
import { guardVerdict } from '@/components/strategy/MomentumGuard';
import { cn } from '@/lib/utils';

/**
 * The entry guards in one row on the phone's home, over the positions (owner, 1 Dec 2026: "put the guard label above
 * the positions, one small, user-friendly row"): which guards are on, and whether a CE and a PE sale would go through
 * now -- the desk's own pill (MomentumGuard), read the way the server reads it at a signal. The account picked, or the
 * desk's default one for All accounts: the guards are set the same on each. Read only.
 */
export function GuardStrip({ account }: { account: number | null }) {
  const { data } = usePoll(
    () => json<StrategyStatus>(account === null ? '/api/strategies' : `/api/strategies?account=${account}`),
    30_000, { deps: [account] },
  );
  const g = data?.signalMomentumGuard;
  if (!g) return null;
  const on = anyGuardOn(g);
  const v = guardVerdict(g, g.now, g.ivNow ?? null);
  const unknown = g.on && !v.moveKnown && !(g.iv?.on && g.ivNow);
  const blocked = on && (v.CE !== null || v.PE !== null);
  const side = (name: 'CE' | 'PE', why: string | null) => (
    <span
      aria-label={`${name} ${why ? `blocked: ${why}` : 'allowed'}`}
      title={why ?? undefined}
      className={cn('shrink-0 rounded-md px-1.5 py-0.5 text-[11.5px] font-semibold',
        why ? 'bg-[var(--down-bg)] text-[var(--down)]' : 'bg-[var(--up-bg)] text-[var(--up)]')}
    >
      {name} {why ? '✕' : '✓'}
    </span>
  );
  return (
    <div
      role="status" aria-label={`Entry guards: ${on ? guardsLabel(g) : 'off'}`}
      className={cn('mb-3 flex min-h-[40px] items-center gap-2 rounded-xl border border-solid px-3 py-1.5',
        !on ? 'border-[var(--line)] bg-transparent' : blocked ? 'border-[color-mix(in_srgb,var(--down)_35%,transparent)] bg-[color-mix(in_srgb,var(--down)_8%,transparent)]'
          : 'border-[color-mix(in_srgb,var(--up)_30%,transparent)] bg-[color-mix(in_srgb,var(--up)_6%,transparent)]')}
    >
      {blocked ? <ShieldAlert aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--down)]" /> : <ShieldCheck aria-hidden="true" className={cn('h-4 w-4 shrink-0', on ? 'text-[var(--up)]' : 'text-muted-foreground')} />}
      <span className="flex min-w-0 flex-1 flex-col leading-tight">
        <span className="text-[11px] font-semibold uppercase tracking-[0.5px] text-muted-foreground">Entry guards</span>
        <span className={cn('truncate text-[12.5px]', on ? 'text-foreground' : 'text-muted-foreground')}>{on ? guardsLabel(g) : 'Off: every signal can sell'}</span>
      </span>
      {on && (unknown
        ? <span className="shrink-0 text-[11.5px] text-muted-foreground">move unknown</span>
        : <>{side('CE', v.CE)}{side('PE', v.PE)}</>)}
    </div>
  );
}
