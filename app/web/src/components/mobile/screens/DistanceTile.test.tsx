import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, renderHook, act, screen } from '@testing-library/react';
import { useDistanceRef } from '@/components/mobile/distance-ref';
import { DistanceTile } from '@/components/mobile/screens/HomeScreen';

/** Home's 0.14 distance tile (owner, 30 Nov 2026: one row of three, simple): the per cent and Safe / Zone / Fall; the rest in its title. */
const S = { on: true, ref: 0.14, zoneLo: 0.5, zoneHi: 0.8, near: 1.1, fall: 0.1, zoneDelta: 0.08, fallDelta: 0.1 };
const R = (now: number | null, by: 'zone' | 'fall' | null, delta: number | null) => ({ at: 0, now, hourAgo: 1.95, pts: 1061, by, delta });

describe('the 0.14 distance tile', () => {
  it('[critical] safe: the per cent and "Safe"; the points, the hour before and the rule in its title', () => {
    render(<DistanceTile d={{ setting: S, reading: R(1.77, null, null) }} oneAccount />);
    expect(screen.getByText('1.77%')).toBeInTheDocument();
    expect(screen.getByText('Safe')).toBeInTheDocument();
    expect(screen.getByLabelText(/1,061 pts, 1.95% an hour ago\. Danger zone 0.50–0.80%; rule on/)).toBeInTheDocument();
  });
  it('[critical] in the zone or falling: the delta the rule sells', () => {
    const { unmount } = render(<DistanceTile d={{ setting: S, reading: R(0.77, 'zone', 0.08) }} oneAccount />);
    expect(screen.getByText('Zone · Δ0.08')).toBeInTheDocument();
    unmount();
    render(<DistanceTile d={{ setting: S, reading: R(0.85, 'fall', 0.1) }} oneAccount={false} />);
    expect(screen.getByText('Fall · Δ0.10')).toBeInTheDocument();
    expect(screen.getByLabelText(/each account's own/)).toBeInTheDocument();
  });
  it('[critical] the call\'s and the put\'s own distance under the average, amber inside the danger zone; points in the title (7 Dec 2026)', () => {
    const { container } = render(<DistanceTile d={{ setting: S, reading: { ...R(1.2, null, null), ce: 1.62, pe: 0.78, cePts: 1_100, pePts: 530 } }} oneAccount />);
    expect(screen.getByText('1.20%')).toBeInTheDocument();
    const ce = container.querySelector('[data-side="CE"]')!, pe = container.querySelector('[data-side="PE"]')!;
    expect(ce.textContent).toBe('CE1.62%');
    expect(pe.textContent).toBe('PE0.78%');
    expect((ce.lastElementChild as HTMLElement).style.color).toBe('');
    expect((pe.lastElementChild as HTMLElement).style.color).toBe('var(--warn)');
    expect(screen.getByLabelText(/CE 1.62% from BTC, 1,100 pts; PE 0.78% from BTC, 530 pts\. Danger zone/)).toBeInTheDocument();
  });
  it('a side with no reading shows a dash; a server without the sides shows the tile as before', () => {
    const { container, unmount } = render(<DistanceTile d={{ setting: S, reading: { ...R(0.9, null, null), ce: null, pe: 0.9, cePts: null, pePts: 600 } }} oneAccount />);
    expect(container.querySelector('[data-side="CE"]')!.textContent).toBe('CE—');
    expect(screen.getByLabelText(/CE no reading; PE 0.90% from BTC, 600 pts/)).toBeInTheDocument();
    unmount();
    const old = render(<DistanceTile d={{ setting: S, reading: R(1.77, null, null) }} oneAccount />);
    expect(old.container.querySelector('[data-side]')).toBeNull();
    expect(screen.getByText('Safe')).toBeInTheDocument();
  });
  it('[critical] 24 Dec 2026: the corner picker shows another delta to look at; its Safe / Zone is not said; a tap opens Distance changes', () => {
    const onRef = vi.fn(), onOpen = vi.fn();
    const { unmount } = render(<DistanceTile d={{ setting: S, reading: R(1.36, null, null) }} oneAccount refShown={0.14} onRef={onRef} onOpen={onOpen} />);
    const pick = screen.getByRole('combobox', { name: 'Delta shown' }) as HTMLSelectElement;
    expect(pick.value).toBe('0.14');
    expect([...pick.options].map((o) => o.value)).toEqual(['0.15', '0.14', '0.13', '0.12', '0.11', '0.10', '0.09', '0.08', '0.07', '0.06', '0.05']);
    fireEvent.change(pick, { target: { value: '0.10' } });
    expect(onRef).toHaveBeenCalledWith(0.1);
    fireEvent.click(screen.getByRole('button', { name: /Opens Distance changes/ }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Safe')).toBeInTheDocument();
    unmount();
    // The 0.10 delta's reading: its distance only, no Safe / Zone, and no amber from the 0.14 rule's zone.
    const { container } = render(<DistanceTile d={{ setting: S, reading: { ...R(0.7, 'zone', 0.08), ref: 0.1, ce: 0.7, pe: 0.7 } }} oneAccount refShown={0.1} onRef={onRef} onOpen={onOpen} />);
    expect(screen.getByText('Look only · rule on 0.14')).toBeInTheDocument();
    expect(screen.queryByText(/Zone/)).toBeNull();
    expect(((container.querySelector('[data-side="CE"]')!).lastElementChild as HTMLElement).style.color).toBe('');
  });
  it('the choice is kept in this browser, and anything else read back is 0.14', () => {
    localStorage.clear();
    const a = renderHook(() => useDistanceRef());
    expect(a.result.current[0]).toBe(0.14);
    act(() => a.result.current[1](0.07));
    a.unmount();
    expect(renderHook(() => useDistanceRef()).result.current[0]).toBe(0.07);
    localStorage.setItem('btc-desk:phone:distance-ref', '0.3');
    expect(renderHook(() => useDistanceRef()).result.current[0]).toBe(0.14);
  });
});
