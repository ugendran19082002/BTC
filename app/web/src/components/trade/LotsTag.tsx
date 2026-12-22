/**
 * The lots a position holds, as a small tag beside its delta and leverage (owner, 22 Dec 2026: "row-la lot size?"): "1 lot",
 * "2 lots". More than one stands out -- a sell burst sale at 2 lots, or the weekday lots raised -- so it is seen in a long
 * list of ones. Nothing where the size is not known.
 */
export function LotsTag({ lots, className = '' }: { lots: number | null | undefined; className?: string }) {
  if (typeof lots !== 'number' || !Number.isFinite(lots) || lots <= 0) return null;
  const words = `${lots} lot${lots === 1 ? '' : 's'}`;
  const more = lots > 1;
  return (
    <span
      aria-label={words} title={words}
      className={`inline-flex shrink-0 items-center whitespace-nowrap rounded border border-solid px-1.5 py-px text-[11px] font-semibold tabular-nums ${more ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--bg)]' : 'border-border bg-muted text-muted-foreground'} ${className}`}
    >
      {words}
    </span>
  );
}
