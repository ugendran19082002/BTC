import { useEffect, useRef, useState, type ReactNode } from 'react';

/** How many rows a long list starts with, and how many more each time its end comes near. */
export const GROW_FIRST = 40;
export const GROW_STEP = 60;
/** How far under the screen the end may be when more are drawn: a fast flick should not reach a blank. */
const AHEAD = '1500px 0px';

/**
 * A long list drawn as it is scrolled to (19 Dec 2026). With 1,079 trades open every one was drawn, and drawn again with
 * each status, for the six or so a phone shows. Counts and totals are the caller's, over the whole list; only drawing
 * waits. `resetKey`: another filter or sort starts from the top. A browser without the observer draws them all.
 */
export function Growing<T>({ items, render, resetKey = '', as: Tag = 'div' }: {
  items: readonly T[]; render: (item: T) => ReactNode; resetKey?: string; as?: 'div' | 'li';
}) {
  const observes = typeof IntersectionObserver !== 'undefined';
  const [grown, setGrown] = useState({ key: resetKey, n: GROW_FIRST });
  const n = observes ? (grown.key === resetKey ? grown.n : GROW_FIRST) : items.length;
  const end = useRef<HTMLDivElement & HTMLLIElement>(null);
  const more = items.length > n;
  useEffect(() => {
    const el = end.current;
    if (!more || !el) return undefined;
    // Made again after each step: it answers at once on being set, so an end still near grows again without a scroll.
    const seen = new IntersectionObserver((es) => {
      if (es.some((e) => e.isIntersecting)) setGrown({ key: resetKey, n: n + GROW_STEP });
    }, { rootMargin: AHEAD });
    seen.observe(el);
    return () => seen.disconnect();
  }, [more, n, resetKey]);
  return (
    <>
      {(more ? items.slice(0, n) : items).map(render)}
      {more && <Tag ref={end} className="py-3 text-center text-[12px] text-muted-foreground">{items.length - n} more below</Tag>}
    </>
  );
}
