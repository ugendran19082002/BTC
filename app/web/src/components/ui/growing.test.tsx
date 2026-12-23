import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GROW_FIRST, GROW_MAX, GROW_STEP, Growing } from '@/components/ui/growing';

let fire: ((near: boolean) => void) | null = null;
beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb: (es: { isIntersecting: boolean }[]) => void) { fire = (near) => cb([{ isIntersecting: near }]); }
    observe() {} disconnect() {}
  });
});
afterEach(() => { vi.unstubAllGlobals(); fire = null; });
const rows = (n: number) => Array.from({ length: n }, (_, i) => i);
const list = (n: number, key = '') => <Growing items={rows(n)} resetKey={key} render={(i) => <p key={i}>row {i}</p>} />;
const drawn = () => screen.queryAllByText(/^row /).length;

describe('Growing', () => {
  it('[critical] draws the first rows, says how many are left, and reaches every one as it is scrolled', () => {
    render(list(150));
    expect(drawn()).toBe(GROW_FIRST);
    expect(screen.getByText(`${150 - GROW_FIRST} more below`)).toBeTruthy();
    act(() => fire!(false));
    expect(drawn()).toBe(GROW_FIRST);
    act(() => fire!(true));
    expect(drawn()).toBe(GROW_FIRST + GROW_STEP);
    act(() => fire!(true));
    expect(drawn()).toBe(150);
    expect(screen.queryByText(/more below/)).toBeNull();
  });
  it('a short list is whole, and a new filter starts again from the top', () => {
    const { rerender } = render(list(GROW_FIRST));
    expect(drawn()).toBe(GROW_FIRST);
    rerender(list(150, 'a'));
    act(() => fire!(true));
    expect(drawn()).toBe(GROW_FIRST + GROW_STEP);
    rerender(list(150, 'b'));
    expect(drawn()).toBe(GROW_FIRST);
  });
  it('[critical] without the observer every row is drawn', () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    render(list(150));
    expect(drawn()).toBe(150);
  });
});

/*
 * Kept drawn only near the screen (23 Dec 2026): scrolled far down a long list, the rows high above are folded into one
 * block of their measured height, and drawn again when the list is scrolled back up. Each observer is told apart by the
 * element it watches: the "more below" line, or the folded block.
 */
describe('Growing, folded above', () => {
  type Obs = { cb: (es: { isIntersecting: boolean }[]) => void; el: Element | null };
  let all: Obs[] = [];
  beforeEach(() => {
    all = [];
    vi.stubGlobal('IntersectionObserver', class {
      o: Obs;
      constructor(cb: Obs['cb']) { this.o = { cb, el: null }; all.push(this.o); }
      observe(el: Element) { this.o.el = el; } disconnect() { all = all.filter((x) => x !== this.o); }
    });
    // Every row 50 px below the one before, as the page would lay them out.
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const m = /^row (\d+)$/.exec(this.textContent ?? '');
      const top = m ? Number(m[1]) * 50 : 0;
      return { top, bottom: top + 50, left: 0, right: 0, width: 0, height: 50, x: 0, y: top, toJSON() {} } as DOMRect;
    });
  });
  afterEach(() => { vi.restoreAllMocks(); });
  const near = (which: 'bottom' | 'top') => { let hit = false; act(() => { hit = step(which); }); return hit; };
  const step = (which: 'bottom' | 'top') => {
    const o = all.find((x) => (which === 'bottom' ? /more below/.test(x.el?.textContent ?? '') : x.el?.hasAttribute('data-folded')));
    if (!o) return false;
    o.cb([{ isIntersecting: true }]);
    return true;
  };
  const block = (c: HTMLElement) => c.querySelector<HTMLElement>('[aria-hidden]')!;

  it('[critical] however far it is scrolled, at most GROW_MAX rows are drawn, and the rows above keep their height', () => {
    const { container } = render(list(1_300));
    for (let i = 0; i < 12; i++) near('bottom');  // to about row 760 of 1,300
    expect(drawn()).toBeLessThanOrEqual(GROW_MAX);
    const first = Number(/^row (\d+)$/.exec(screen.getAllByText(/^row /)[0]!.textContent!)![1]);
    expect(first).toBeGreaterThan(0);
    expect(first % GROW_STEP).toBe(0);
    // The block stands for exactly the rows it replaced: 50 px each.
    expect(block(container).style.height).toBe(`${first * 50}px`);
    expect(block(container).hidden).toBe(false);
  });

  it('[critical] scrolled back up, the folded rows are drawn again, down to the top', () => {
    const { container } = render(list(1_300));
    for (let i = 0; i < 12; i++) near('bottom');  // to about row 760 of 1,300
    let guard = 0;
    while (block(container).hasAttribute('data-folded') && guard++ < 50) near('top');
    expect(screen.getAllByText(/^row /)[0]!.textContent).toBe('row 0');
    expect(block(container).hidden).toBe(true);
    expect(drawn()).toBeLessThanOrEqual(GROW_MAX);
  });

  it('a list that shrinks under the fold starts again from the top', () => {
    const { container, rerender } = render(list(1_300));
    for (let i = 0; i < 12; i++) near('bottom');  // to about row 760 of 1,300
    rerender(list(30));
    expect(drawn()).toBe(30);
    expect(block(container).hidden).toBe(true);
  });
});
