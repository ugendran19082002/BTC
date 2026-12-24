import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import type { BurstBuyRow } from '@/api/desk';
import { BurstExitPlan } from '@/components/trade/BurstExitPlan';

/** A burst buy's exits on its position card, desktop and phone (24 Dec 2026, owner: "SL and trailing etc elam theriyanum"). */
const row: BurstBuyRow = {
  id: 41, account: 1, mode: 'live', side: 'CE', triggerAt: 0, hits: 80, flow: null, leg: 1, legs: 1,
  rule: { lots: 20, targetPct: null, stopPct: 60, holdMin: null, trail: { move: 40, by: 20, unit: 'entry', more: [{ move: 60, by: 40 }] } },
  status: 'open', skipWhy: null, symbol: 'C-BTC-47400-241226', strike: 47400, delta: 0.8, lots: 20,
  entryAt: 0, entry: 501.3, exitAt: null, exit: null, exitWhy: null, grossInr: null, chargesInr: null, netInr: null,
  tradeId: 'T1', peak: 721, stopNow: 601.56, bidNow: 715, stopNetInr: 152, late: { from: Date.UTC(2026, 11, 24, 9, 30), pct: 30, peak: null, stop: null }, endAt: Date.UTC(2026, 11, 24, 11, 59),
};

describe('BurstExitPlan', () => {
  it('[critical] the SL now with what it leaves, each step ticked or still to go, the late trail and the target', () => {
    render(<BurstExitPlan row={row} now={Date.UTC(2026, 11, 24, 8, 0)} />);
    const sl = screen.getByLabelText('SL now');
    expect(sl).toHaveTextContent('601.56');
    expect(sl).toHaveTextContent('+20% locked');
    expect(sl).toHaveTextContent('if hit +₹152');
    const steps = within(screen.getByLabelText('Trail steps')).getAllByRole('listitem');
    expect(steps[0]).toHaveTextContent('at +40% (bid 701.82) → SL to entry +20% (601.56) · done');
    expect(steps[1]).toHaveTextContent('at +60% (bid 802.08) → SL to entry +40% (701.82) · 87.08 to go');
    expect(screen.getByLabelText('Late trail')).toHaveTextContent('Late trail from 15:00: SL 30% under the best bid since then · not started yet');
    expect(screen.getByLabelText('Burst buy exits')).toHaveTextContent('Target none');
  });
  it('a closed row: nothing', () => {
    const { container } = render(<BurstExitPlan row={{ ...row, status: 'closed' }} now={0} />);
    expect(container).toBeEmptyDOMElement();
  });
});
