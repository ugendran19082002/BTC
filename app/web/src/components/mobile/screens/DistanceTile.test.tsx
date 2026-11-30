import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { DistanceTile } from '@/components/mobile/screens/HomeScreen';

/** Home's 0.14 distance tile (owner, 30 Nov 2026): the per cent, the points, an hour before, Safe / Zone / Fall, the rule. */
const S = { on: true, ref: 0.14, zoneLo: 0.5, zoneHi: 0.8, near: 1.1, fall: 0.1, zoneDelta: 0.08, fallDelta: 0.1 };
const R = (now: number | null, by: 'zone' | 'fall' | null, delta: number | null) => ({ at: 0, now, hourAgo: 1.4, pts: 790, by, delta });

describe('the 0.14 distance tile', () => {
  it('[critical] safe: the distance, points and an hour before, green, the rule keeping the own delta', () => {
    render(<DistanceTile d={{ setting: S, reading: R(1.32, null, null) }} oneAccount />);
    expect(screen.getByText('1.32%')).toBeInTheDocument();
    expect(screen.getByText('790 pts')).toBeInTheDocument();
    expect(screen.getByText('1h ago 1.40%')).toBeInTheDocument();
    expect(screen.getByText('Safe')).toBeInTheDocument();
    expect(screen.getByText(/rule on · own delta/)).toBeInTheDocument();
  });
  it('[critical] in the zone or falling: the delta the rule sells; off, it says it would', () => {
    const { unmount } = render(<DistanceTile d={{ setting: S, reading: R(0.77, 'zone', 0.08) }} oneAccount />);
    expect(screen.getByText('Zone → Δ 0.08')).toBeInTheDocument();
    expect(screen.getByText(/strikes moved out/)).toBeInTheDocument();
    unmount();
    render(<DistanceTile d={{ setting: { ...S, on: false }, reading: R(0.85, 'fall', 0.1) }} oneAccount={false} />);
    expect(screen.getByText('Fall → Δ 0.10')).toBeInTheDocument();
    expect(screen.getByText(/each account's own/)).toBeInTheDocument();
  });
});
