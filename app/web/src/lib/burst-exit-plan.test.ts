import { describe, expect, it } from 'vitest';
import type { BurstBuyRow } from '@/api/desk';
import { burstExitPlan, openBurstByTrade } from '@/lib/burst-exit-plan';

/** An open burst buy's exits in words (24 Dec 2026): the same rules as the desk's watcher (server `burstStopAt`). */
const row = (x: Partial<BurstBuyRow> = {}): BurstBuyRow => ({
  id: 41, account: 1, mode: 'live', side: 'CE', triggerAt: 0, hits: 80, flow: null, leg: 1, legs: 1,
  rule: { lots: 20, targetPct: null, stopPct: 60, holdMin: null, trail: { move: 40, by: 20, unit: 'entry', more: [{ move: 60, by: 40 }] } },
  status: 'open', skipWhy: null, symbol: 'C-BTC-47400-241226', strike: 47400, delta: 0.8, lots: 20,
  entryAt: 0, entry: 500, exitAt: null, exit: null, exitWhy: null, grossInr: null, chargesInr: null, netInr: null,
  tradeId: 'T1', peak: 500, stopNow: 200, bidNow: 520, stopNetInr: -2600, late: null, endAt: 1_000, ...x,
});

describe('burstExitPlan', () => {
  it('[critical] before any step: SL 60% under, both steps open with the bid still to go', () => {
    const p = burstExitPlan(row(), 0)!;
    expect([p.stop, Math.round(p.stopPct!), p.locked, p.stopFrom]).toEqual([200, -60, false, 'base']);
    expect(p.steps.map((s) => [s.at, s.lock, s.words, s.reached, s.toGo])).toEqual([
      [700, 600, 'SL to entry +20%', false, 180],
      [800, 700, 'SL to entry +40%', false, 280],
    ]);
  });
  it('[critical] past +60%: both ticked, +40% locked; the late trail sets the SL only when higher', () => {
    const p = burstExitPlan(row({ peak: 877, stopNow: 700, bidNow: 741 }), 0)!;
    expect([p.stop, Math.round(p.stopPct!), p.locked, p.stopFrom, p.steps.every((s) => s.reached), Math.round(p.bestPct)]).toEqual([700, 40, true, 'trail', true, 75]);
    const late = burstExitPlan(row({ peak: 1200, stopNow: 700, late: { from: 10, pct: 30, peak: 1200, stop: 840 } }), 20)!;
    expect([late.stop, late.stopFrom, late.late!.started]).toEqual([840, 'late', true]);
    const before = burstExitPlan(row({ peak: 1200, stopNow: 700, late: { from: 10, pct: 30, peak: null, stop: null } }), 5)!;
    expect([before.stop, before.late!.started]).toEqual([700, false]);
  });
  it('a peak trail and a repeating trail said in words; a target in $ and %', () => {
    const pk = burstExitPlan(row({ rule: { lots: 20, targetPct: 150, stopPct: 60, holdMin: null, trail: { move: 100, by: 20, unit: 'peak' } } }), 0)!;
    expect([pk.steps[0]!.words, pk.steps[0]!.lock, pk.target, pk.targetPct]).toEqual(['SL 20% under the best bid', null, 1250, 150]);
    const ev = burstExitPlan(row({ peak: 560, rule: { lots: 20, targetPct: null, stopPct: 60, holdMin: null, trail: { move: 10, by: 5, unit: 'pct' } } }), 0)!;
    expect([ev.every!.words, ev.every!.next!.at, ev.every!.next!.lock]).toEqual(['every +10% the SL goes up 5%', 600, 250]);
  });
  it('closed, skipped or with no price bought: no plan; open rows by their trade', () => {
    expect(burstExitPlan(row({ status: 'closed' }), 0)).toBeNull();
    expect(burstExitPlan(row({ entry: null }), 0)).toBeNull();
    expect([...openBurstByTrade([row(), row({ id: 42, tradeId: 'T2', status: 'closed' }), row({ id: 43, tradeId: null })]).keys()]).toEqual(['T1']);
  });
});
