import { useEffect, useRef, useState, type ReactNode } from 'react';

/** How many rows a long list starts with, and how many more each time its end comes near. */
export const GROW_FIRST = 40;
export const GROW_STEP = 60;
/**
 * The most rows kept drawn at once (23 Dec 2026). Past it, the rows scrolled far above the screen are folded, a step at a
 * time, into one empty block of their height, and drawn again as the list is scrolled back up to them.
 */
export const GROW_MAX = 200;
/** How far past the screen an edge may be when rows are drawn there: a fast flick should not reach a blank. */
const AHEAD = '1500px 0px';

type Win = { key: string; start: number; end: number; folded: number[]; gap: number };
const fresh = (key: string): Win => ({ key, start: 0, end: GROW_FIRST, folded: [], gap: 0 });

/**
 * A long list drawn only near where it is being looked at.
 *
 * 19 Dec 2026: drawn as it is scrolled to -- with 1,079 trades open every one was drawn, and drawn again with each status,
 * for the six or so a phone shows. 23 Dec 2026 (owner: "list virtualization ... best practice"): and no longer kept
 * drawn far above the screen. Scrolled all the way down a list of 1,300, every card was on the page and redrawn each
 * second; now at most `GROW_MAX` are, and the rows above them are one block of the height they took, measured as they
 * are folded, so nothing on the screen moves. A browser without the observer draws them all, as before.
 *
 * Counts and totals are the caller's, over the whole list; only drawing waits. `resetKey`: another filter or sort starts
 * from the top. The rows are the caller's own elements (a card, an `<li>`), measured from the page, never wrapped.
 */
export function Growing<T>({ items, render, resetKey = '', as: Tag = 'div' }: {
  items: readonly T[]; render: (item: T) => ReactNode; resetKey?: string; as?: 'div' | 'li';
}) {
  const observes = typeof IntersectionObserver !== 'undefined';
  const [win, setWin] = useState<Win>(() => fresh(resetKey));
  // Another filter, or a list now shorter than what is folded away: from the top.
  const w = win.key !== resetKey || (win.start > 0 && win.start >= items.length) ? fresh(resetKey) : win;
  const start = observes ? w.start : 0;
  const end = observes ? Math.min(items.length, w.end) : items.length;
  const padTop = observes ? w.folded.reduce((a, b) => a + b, 0) : 0;
  const more = items.length > end;
  const now = useRef(w);
  now.current = w;
  const top = useRef<HTMLDivElement & HTMLLIElement>(null);
  const bottom = useRef<HTMLDivElement & HTMLLIElement>(null);

  // Near the end: a step more below; past `GROW_MAX` drawn, the first step folded away above.
  useEffect(() => {
    const el = bottom.current;
    if (!more || !el) return undefined;
    // Made again after each step: it answers at once on being set, so an end still near grows again without a scroll.
    const seen = new IntersectionObserver((es) => {
      if (!es.some((e) => e.isIntersecting)) return;
      const c = now.current;
      const next: Win = { ...c, end: c.end + GROW_STEP };
      if (next.end - next.start > GROW_MAX) {
        const h = stepHeight(top.current, GROW_STEP);
        if (h !== null) {
          next.start = c.start + GROW_STEP;
          next.folded = [...c.folded, h];
          next.gap = rowGap(top.current);
        }
      }
      setWin(next);
    }, { rootMargin: AHEAD });
    seen.observe(el);
    return () => seen.disconnect();
  }, [more, end, start, resetKey]);

  // Near the folded block: its last step drawn again, and as many dropped far below.
  useEffect(() => {
    const el = top.current;
    if (!start || !el) return undefined;
    const seen = new IntersectionObserver((es) => {
      if (!es.some((e) => e.isIntersecting)) return;
      const c = now.current;
      if (!c.start) return;
      const s = Math.max(0, c.start - GROW_STEP);
      setWin({ ...c, start: s, folded: c.folded.slice(0, -1), end: Math.min(c.end, s + GROW_MAX) });
    }, { rootMargin: AHEAD });
    seen.observe(el);
    return () => seen.disconnect();
  }, [start, resetKey]);

  return (
    <>
      {/* The folded rows' height. Hidden while nothing is folded: no box, so a divided or gapped list is as it was. Its
          own gap in a flex or grid list is taken back, so the rows below stand where they stood. */}
      {observes && (
        <Tag ref={top} aria-hidden hidden={padTop === 0} data-folded={start || undefined}
             style={padTop ? { height: padTop, marginBottom: -w.gap, border: 0, padding: 0, listStyle: 'none' } : undefined} />
      )}
      {items.slice(start, end).map(render)}
      {more && <Tag ref={bottom} className="py-3 text-center text-[12px] text-muted-foreground">{items.length - end} more below</Tag>}
    </>
  );
}

/**
 * The height `n` rows take, from the first drawn row's top to the top of the row `n` after it -- gaps and dividers
 * between them included, as they stood on the page. Null where there are not that many drawn to measure.
 */
function stepHeight(spacer: Element | null, n: number): number | null {
  let first = spacer?.nextElementSibling ?? null;
  if (!first) return null;
  let after: Element | null = first;
  for (let i = 0; i < n && after; i++) after = after.nextElementSibling;
  if (!after) return null;
  return Math.max(0, after.getBoundingClientRect().top - first.getBoundingClientRect().top);
}

/** The list's own gap between rows (a flex or grid `gap`), which the folded block would otherwise add once more. */
function rowGap(spacer: Element | null): number {
  const parent = spacer?.parentElement;
  if (!parent) return 0;
  const g = parseFloat(getComputedStyle(parent).rowGap);
  return Number.isFinite(g) ? g : 0;
}
