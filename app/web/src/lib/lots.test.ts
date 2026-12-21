import { describe, expect, it } from 'vitest';
import type { LotDayRow } from '@/api/lots';
import { busiestDay, fitOf, lossDays, mostLots, netsOf, netsTogether, statsOf, sumOf, usualPeak } from '@/lib/lots';

/** The Lots menu's sums (owner, 21 Dec 2026): each checked by hand. */
const row = (day: string, net: number | null, peak = 50, live = false): LotDayRow => ({ day, live, trades: 10, lots: 1, net1Usd: net, peak1Usd: peak, peakAt: 1, peakOpen: 10 });
const DAYS = [row('2026-12-14', 4), row('2026-12-15', -2, 80), row('2026-12-16', -16, 70), row('2026-12-17', 15), row('2026-12-18', -5, 110), row('2026-12-21', null, 120, true)];

describe('the lots sums', () => {
  it('[critical] the biggest loss days, biggest first; the latest, newest first; today and unchecked days never', () => {
    const n = netsOf(DAYS);
    expect(n.map((d) => d.day)).not.toContain('2026-12-21');
    expect(lossDays(n, 'worst', 2)).toEqual([{ day: '2026-12-16', net: -16 }, { day: '2026-12-18', net: -5 }]);
    expect(lossDays(n, 'latest', 2).map((d) => d.day)).toEqual(['2026-12-18', '2026-12-16']);
    expect(sumOf(lossDays(n, 'worst', 10))).toBe(-23);
  });

  it('[critical] N lots: margin and loss are each N times; fits only while the wallet holds both', () => {
    // Wallet 200, busiest moment 60 a lot, loss days 30 a lot: 2 lots need 180, 3 need 270, 4 need 360.
    expect(fitOf(200, 60, 30, 2)).toEqual({ lots: 2, margin: 120, loss: 60, need: 180, spare: 80, after: 140, add: 0, verdict: 'fits' });
    expect(fitOf(200, 60, 30, 3)).toMatchObject({ need: 270, spare: 20, after: 110, add: 70, verdict: 'tight' });
    expect(fitOf(200, 60, 30, 4)).toMatchObject({ spare: -40, add: 160, verdict: 'no' });
    expect(mostLots(200, 90)).toBe(2);
    expect(mostLots(200, 60)).toBe(3);
    expect(mostLots(10, 60)).toBe(0);
    expect(mostLots(10, 0)).toBeNull();
  });

  it('the profit and loss days: averages, best, worst, the biggest fall and the longest run', () => {
    const s = statsOf(netsOf(DAYS));
    expect(s).toMatchObject({ days: 5, profitDays: 2, lossDays: 3, avgProfit: 9.5, net: -4, longestRun: 2 });
    expect(s.avgLoss).toBeCloseTo(-23 / 3);
    expect([s.best!.day, s.worst!.day]).toEqual(['2026-12-17', '2026-12-16']);
    expect(s.fall).toBe(18); // 4 down to -14
    expect(statsOf([])).toMatchObject({ days: 0, avgProfit: null, avgLoss: null, best: null, worst: null, fall: 0 });
  });

  it('[critical] the busiest moment counts today\'s so far; the usual day does not', () => {
    expect(busiestDay(DAYS)?.day).toBe('2026-12-21');
    expect(usualPeak(DAYS)).toBe(70);
    expect(busiestDay([])).toBeNull();
    expect(usualPeak([])).toBeNull();
  });

  it('accounts together: the same day added up, then judged as one', () => {
    const two = [{ days: DAYS }, { days: [row('2026-12-15', 3), row('2026-12-16', -10)] }];
    expect(netsTogether(two).slice(0, 3)).toEqual([{ day: '2026-12-14', net: 4 }, { day: '2026-12-15', net: 1 }, { day: '2026-12-16', net: -26 }]);
  });
});
