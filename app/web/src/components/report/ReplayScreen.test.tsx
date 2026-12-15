import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Compare, DaySummary, ReplayTrade } from '@/api/replay';

/**
 * The Replay menu (owner, 15 Dec 2026): real left, replay right, the difference; every exit kind counted and valued;
 * a count opens its trades on both sides with their in and out; each day a row; the setting changes as a timeline.
 */

const getCompare = vi.fn(), getTrades = vi.fn(), getTimeline = vi.fn(), getRuns = vi.fn(), askRun = vi.fn(), cancelRun = vi.fn();
vi.mock('@/api/replay', async (orig) => ({
  ...(await orig<typeof import('@/api/replay')>()),
  getCompare: (...a: unknown[]) => getCompare(...a), getTrades: (...a: unknown[]) => getTrades(...a),
  getTimeline: (...a: unknown[]) => getTimeline(...a), getRuns: (...a: unknown[]) => getRuns(...a),
  askRun: (...a: unknown[]) => askRun(...a), cancelRun: (...a: unknown[]) => cancelRun(...a),
}));
const { ReplayScreen, linesOf, sameOrDiff, sessionDayOf } = await import('@/components/report/ReplayScreen');

const zero = { n: 0, inr: 0 };
const sum = (o: Omit<Partial<DaySummary>, 'byExit'> & { byExit?: Partial<DaySummary['byExit']> } = {}): DaySummary => ({
  net: 0, profit: 0, loss: 0, charges: 0, trades: 0, wins: 0, winPct: 0, ...o,
  byExit: { tgt: zero, sl: zero, 'btc-move': zero, 'slow-move': zero, 'swap-every': zero, 'swap-cap': zero, 'square-off': zero, other: zero, ...o.byExit },
});
const real = sum({ net: 100, profit: 150, loss: -50, charges: 10, trades: 3, wins: 2, winPct: 2 / 3, byExit: { tgt: { n: 2, inr: 150 }, sl: { n: 1, inr: -50 } } });
const rep = sum({ net: 160, profit: 180, loss: -20, charges: 10, trades: 3, wins: 2, winPct: 2 / 3, byExit: { tgt: { n: 2, inr: 180 }, 'btc-move': { n: 1, inr: -20 } } });
const compare: Compare = {
  from: '2026-12-09', to: '2026-12-10', account: 1, accounts: [1],
  days: [
    { day: '2026-12-09', real: sum(), replay: null, replayed: [], missing: [1], changes: 0 },
    { day: '2026-12-10', real, replay: rep, replayed: [{ account: 1, book: '10s', replayedAt: 1, settingsAt: 1, note: '' }], missing: [], changes: 2 },
  ],
  totals: { real, replay: rep, realOnReplayed: real, replayedDays: 1 },
};
const trade = (o: Partial<ReplayTrade>): ReplayTrade => ({
  id: 'x', account: 1, day: '2026-12-10', side: 'PE', strike: 88_000, lots: 1, entryAt: Date.parse('2026-12-10T04:00:00Z'), entry: 40,
  exitAt: Date.parse('2026-12-10T06:00:00Z'), exit: 4, netInr: 75, chargesInr: 5, by: 'tgt', reason: 'target', method: 'pullback', tf: '5m', ...o,
});

beforeEach(() => {
  for (const f of [getCompare, getTrades, getTimeline, getRuns, askRun, cancelRun]) f.mockReset();
  getCompare.mockResolvedValue(compare);
  getTimeline.mockResolvedValue({ from: '', to: '', changes: [
    { id: 1, at: Date.parse('2026-12-10T05:01:00Z'), kind: 'strategy', key: 'strategy:7', accountId: 1, field: 'takeProfitPct', before: 0.92, after: 0.94, source: 'watch', note: '' },
  ] });
  getRuns.mockResolvedValue({ runs: [] });
  getTrades.mockImplementation((_r: unknown, _a: unknown, side: string) => Promise.resolve(
    side === 'real' ? { side, by: 'tgt', from: '', to: '', total: 1, trades: [trade({ id: 'C-1', netInr: 75 })] }
      : { side, by: 'tgt', from: '', to: '', total: 1, trades: [trade({ id: 'r-1', netInr: 90, strike: 87_500 })] },
  ));
});

describe('the Replay menu', () => {
  it('[critical] real and replay side by side with the difference, every exit kind counted and valued', async () => {
    render(<ReplayScreen account={1} accounts={[{ id: 1, name: 'High' }]} />);
    const table = await screen.findByRole('table', { name: 'Real and replay' });
    const net = within(table).getByText('Net').closest('tr')!;
    expect(net.textContent).toContain('₹100');
    expect(net.textContent).toContain('₹160');
    expect(net.textContent).toContain('+₹60');
    expect(within(table).getByText('SL hits').closest('tr')!.textContent).toMatch(/SL hits10/);
    expect(within(table).getByText('BTC move exits').closest('tr')!.textContent).toMatch(/BTC move exits01/);
    // Exit kinds neither side has are not listed.
    expect(within(table).queryByText('Slow move exits')).toBeNull();
  });

  it('[critical] a count opens its trades: real on the left, the replay on the right, each with its in and out', async () => {
    render(<ReplayScreen account={1} />);
    fireEvent.click(await screen.findAllByRole('button', { name: 'Open TGT hits' }).then((b) => b[0]!));
    const left = await screen.findByRole('table', { name: 'Real trades' });
    const right = await screen.findByRole('table', { name: 'Replay trades' });
    expect(left.textContent).toContain('88,000 PE');
    expect(right.textContent).toContain('87,500 PE');
    expect(getTrades).toHaveBeenCalledWith(expect.anything(), 1, 'real', 'tgt');
    expect(getTrades).toHaveBeenCalledWith(expect.anything(), 1, 'replay', 'tgt');
  });

  it('each day is a row; a day opened shows its own comparison and its setting changes', async () => {
    render(<ReplayScreen account={1} />);
    const days = await screen.findByRole('table', { name: 'Day by day' });
    expect(within(days).getByText('2026-12-09').closest('tr')!.textContent).toContain('—');
    fireEvent.click(within(days).getByText('2026-12-10'));
    expect(await screen.findByText('2026-12-10: real vs replay')).toBeTruthy();
    expect(screen.getByText(/10-s book/)).toBeTruthy();
    expect(screen.getByText('takeProfitPct')).toBeTruthy();
  });

  it('asks the worker for a replay of the days shown', async () => {
    askRun.mockResolvedValue({ run: {}, created: true });
    render(<ReplayScreen account={1} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Replay these days' }));
    await waitFor(() => expect(askRun).toHaveBeenCalled());
    expect(await screen.findByText(/the replay worker will run it/)).toBeTruthy();
  });

  it('the small rules: same within a rupee; 17:30 IST starts the next session day; rows skip empty kinds', () => {
    expect(sameOrDiff(100, 100.4)).toBe('same');
    expect(sameOrDiff(100, 150)).toBe('better');
    expect(sameOrDiff(100, null)).toBeNull();
    expect(sessionDayOf(Date.parse('2026-12-10T12:00:00Z'))).toBe('2026-12-11'); // 17:30 IST
    expect(sessionDayOf(Date.parse('2026-12-10T11:59:00Z'))).toBe('2026-12-10');
    expect(linesOf(real, null).some((l) => l.label === 'Square-offs')).toBe(false);
  });
});
