import { describe, expect, it } from 'vitest';
import { chipState } from '@/components/strategy/DistanceRuleChip';

/** The strategy screen's distance chip (owner, 30 Nov 2026): the 0.14 distance said, green as usual, amber while the rule moves strikes. */
const S = { on: true, ref: 0.14, zoneLo: 0.5, zoneHi: 0.8, near: 1.1, fall: 0.1, zoneDelta: 0.08, fallDelta: 0.1 };
const R = (now: number | null, hourAgo: number | null, by: 'zone' | 'fall' | null, delta: number | null, pts: number | null = 500) => ({ at: 0, now, hourAgo, pts, by, delta });

describe('the distance chip', () => {
  it('[critical] green and "normal" at a safe distance, with the distance, points and an hour before', () => {
    const c = chipState(S, R(1.32, 1.4, null, null, 790));
    expect(c.tone).toBe('up');
    expect(c.label).toBe('0.14 Δ distance 1.32% · 790 pts · 1h ago 1.40% · normal');
  });
  it('[critical] amber while the rule moves strikes: the zone\'s delta, the fall\'s', () => {
    expect(chipState(S, R(0.77, 0.85, 'zone', 0.08))).toMatchObject({ tone: 'warn', label: expect.stringMatching(/ZONE → Δ 0.08$/) });
    expect(chipState(S, R(0.85, 0.97, 'fall', 0.1))).toMatchObject({ tone: 'warn', label: expect.stringMatching(/FALL → Δ 0.10$/) });
  });
  it('the rule off: plain, still saying the distance; no reading said as such', () => {
    const off = chipState({ ...S, on: false }, R(0.77, 0.85, 'zone', 0.08));
    expect(off.tone).toBe('muted');
    expect(off.label).toMatch(/0.77% .* rule off$/);
    expect(chipState(S, R(null, null, null, null, null)).label).toBe('0.14 Δ distance no reading · normal');
  });
});
