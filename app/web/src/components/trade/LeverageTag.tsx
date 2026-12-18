/**
 * The leverage a sale went out at, as a small tag beside its delta's (owner, 18 Dec 2026: "delta tag pakathula leverage tag
 * venum"): "150×". The leverage by price gives each option its own, and a contract already sold on keeps its first one. A
 * bought option has none, so nothing is shown for it, nor where it is not known.
 */
export function LeverageTag({ leverage, long = false, className = '' }: { leverage: number | null | undefined; long?: boolean; className?: string }) {
  if (long || typeof leverage !== 'number' || !Number.isFinite(leverage) || leverage <= 0) return null;
  const words = `Leverage ${leverage}× when sold`;
  return (
    <span
      aria-label={words} title={words}
      className={`inline-flex shrink-0 items-center whitespace-nowrap rounded border border-solid border-border bg-muted px-1.5 py-px text-[11px] font-semibold tabular-nums text-foreground ${className}`}
    >
      {leverage}×
    </span>
  );
}
