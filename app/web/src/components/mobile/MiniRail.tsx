import { markerPctOf, markerPctWords, railOf } from '@/lib/exit-rail';
import { price } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * One position's exits in a list row, on one line (owner, 1 Dec 2026: "SL 171% away · TGT 94% to go -- I don't follow
 * it; show it user-friendly, the way the card does, without the row getting taller"): the position card's own picture
 * (ExitRail), small -- the target's price at the left, the stop's at the right, a tick for the entry, and the price now
 * as a pill carrying the premium kept (+23%), the line filled green toward the target or red toward the stop.
 */
export function MiniRail({ entry, target, stop, current, nowLabel }: {
  entry: number | null;
  target: number | null;
  stop: number | null;
  current: number | null;
  /** "ask" for a sale, "bid" for a buy: what closing costs, for a screen reader. */
  nowLabel: string;
}) {
  const r = railOf({ entry, target, stop, current });
  if (!r) return null;
  const kept = markerPctOf('kept', { entry, target, stop, current });
  const down = r.side === 'stop' || r.hit === 'stop';
  const fillFrom = r.entryAt !== null && r.currentAt !== null ? Math.min(r.entryAt, r.currentAt) : null;
  const fillTo = r.entryAt !== null && r.currentAt !== null ? Math.max(r.entryAt, r.currentAt) : null;
  // The pill kept inside the line, so a phone never scrolls sideways for it.
  const pillAt = r.currentAt === null ? null : Math.min(86, Math.max(14, r.currentAt));
  const said = [
    `entry ${price(entry)}`, `${nowLabel} ${price(current)}`,
    kept !== null ? `${markerPctWords(kept)} of the premium kept` : null,
    target !== null ? `target ${price(target)}` : null, stop !== null ? `stop ${price(stop)}` : null,
  ].filter(Boolean).join(', ');
  return (
    <span role="img" aria-label={said} className="mt-1 flex h-4 items-center gap-1.5 text-[11.5px] tabular-nums">
      <span className="shrink-0 text-[var(--up)]">TGT {target !== null ? price(target) : '—'}</span>
      <span className="relative h-1.5 min-w-0 flex-1 rounded-full bg-[var(--line)]">
        {fillFrom !== null && fillTo !== null && (
          <span className={cn('absolute inset-y-0 rounded-full', down ? 'bg-[var(--down)]' : 'bg-[var(--up)]')}
                style={{ left: `${fillFrom}%`, width: `${Math.max(fillTo - fillFrom, 0.5)}%` }} />
        )}
        {r.entryAt !== null && <span className="absolute top-1/2 h-2.5 w-0.5 -translate-y-1/2 rounded bg-muted-foreground" style={{ left: `${r.entryAt}%` }} />}
        {pillAt !== null && (
          <span className={cn('absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full px-1.5 text-[10.5px] font-semibold leading-[15px] text-[var(--bg)]',
            down ? 'bg-[var(--down)]' : 'bg-[var(--up)]')} style={{ left: `${pillAt}%` }}>
            {kept !== null ? markerPctWords(kept) : price(current)}
          </span>
        )}
      </span>
      <span className="shrink-0 text-[var(--down)]">SL {stop !== null ? price(stop) : '—'}</span>
    </span>
  );
}
