/**
 * The delta a trade was sold at, as a small tag beside the side and size (owner, 30 Nov 2026: "SELL × 2 pakkathula delta
 * tag, order history strike pakkathula delta tag"): "Δ0.13". Kept on the trade since then; for one from before, read off
 * the option's minute record at the entry, said in its title. Nothing shown where neither is known.
 */
export const deltaLabel = (d: number): string => d.toFixed(2);

export function DeltaTag({ delta, approx = false, className = '' }: { delta: number | null | undefined; approx?: boolean; className?: string }) {
  if (typeof delta !== 'number' || !Number.isFinite(delta)) return null;
  const words = `Delta ${deltaLabel(delta)} when sold${approx ? ' (from the minute record at the entry)' : ''}`;
  return (
    <span
      aria-label={words} title={`${words} · ${delta.toFixed(3)}`}
      className={`inline-flex shrink-0 items-center whitespace-nowrap rounded border border-solid px-1.5 py-px text-[11px] font-semibold tabular-nums ${className}`}
      style={{ color: 'var(--accent, #60a5fa)', borderColor: 'color-mix(in srgb, var(--accent, #60a5fa) 40%, transparent)', background: 'color-mix(in srgb, var(--accent, #60a5fa) 10%, transparent)' }}
    >
      Δ{deltaLabel(delta)}
    </span>
  );
}
