import { describe, expect, it } from 'vitest';
import type { LotDayRow } from '@/api/lots';
import { accountAt, burstCounted, busiestDay, dayAt, fitOf, lossDays, mostAt, mostLots, netsOf, netsTogether, statsOf, sumOf, usualPeak } from '@/lib/lots';

/** The Lots menu's sums (owner, 21 Dec 2026): each checked by hand. */
const row = (day: string, net: number, peak = 50): LotDayRow => ({ day, trades: 10, lots: 1, net1Usd: net, peak1Usd: peak, peakAt: 1, peakOpen: 10 });
const DAYS = [row('2026-12-14', 4), row('2026-12-15', -2, 80), row('2026-12-16', -16, 70), row('2026-12-17', 15), row('2026-12-18', -5, 110)];

describe('the lots sums', () => {
  it('[critical] the biggest loss days, biggest first; the latest, newest first', () => {
    const n = netsOf(DAYS);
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

  it('[critical] the busiest moment is the day that held the most; the usual day is the middle one', () => {
    expect(busiestDay(DAYS)?.day).toBe('2026-12-18');
    expect(usualPeak(DAYS)).toBe(70);
    expect(busiestDay([])).toBeNull();
    expect(usualPeak([])).toBeNull();
  });

  it('accounts together: the same day added up, then judged as one', () => {
    const two = [{ days: DAYS }, { days: [row('2026-12-15', 3), row('2026-12-16', -10)] }];
    expect(netsTogether(two).slice(0, 3)).toEqual([{ day: '2026-12-14', net: 4 }, { day: '2026-12-15', net: 1 }, { day: '2026-12-16', net: -26 }]);
  });

  it('[critical] 22 Dec 2026: N lots from the server as it is (a burst is not N times one); an older server, N times one; the most that fit', () => {
    const ladder = (one: number) => [1, 2, 3, 4, 5].map((n) => ({ usd: one * n, at: null, open: 1 }));
    const d = { ...row('2026-12-16', -10), peak1Usd: 40, peaks: ladder(40), nets: [-10, -20, -30, -40, -50], burst: { sales: 2, peaks: [{ usd: 60, at: null, open: 1 }, ...ladder(40).slice(1)], nets: [-14, -20, -30, -40, -50] } };
    expect(dayAt(d, 1, true)).toMatchObject({ net: -14, peak: { usd: 60 } });
    expect(dayAt(d, 1, false)).toMatchObject({ net: -10, peak: { usd: 40 } });
    expect(dayAt(d, 3, true)).toMatchObject({ net: -30, peak: { usd: 120 } });
    expect(dayAt(row('2026-12-16', -10), 3, true).net).toBe(-30);
    const a = accountAt([d], 1, true, 'worst', 3);
    expect([a.loss, a.peak?.usd, a.peak?.day]).toEqual([14, 60, '2026-12-16']);
    // Wallet 100: 1 lot needs 60 + 14 = 74, 2 lots 80 + 20 = 100: two fit; with the margin alone also two (3 = 120).
    expect(mostAt(100, [d], true, 'worst', 3)).toBe(2);
    expect(mostAt(73, [d], true, 'worst', 3)).toBe(0);
    expect(mostAt(73, [d], false, 'worst', 3)).toBe(1);
    expect(mostAt(1000, [d], false, 'worst', 3)).toBe(20);
    expect(mostAt(null, [d], true, 'worst', 3)).toBeNull();
    expect(burstCounted({ burst: { on: false } as never }, 'set')).toBe(false);
    expect(burstCounted({ burst: { on: false } as never }, 'on')).toBe(true);
    expect(burstCounted({ burst: { on: true } as never }, 'off')).toBe(false);
  });
});
