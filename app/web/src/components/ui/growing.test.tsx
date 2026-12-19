import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GROW_FIRST, GROW_STEP, Growing } from '@/components/ui/growing';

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
