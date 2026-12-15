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
const { ReplayScreen, linesOf, sameOrDiff, sessionDayOf, pairTrades, groupChanges, insideDiff, valueText, dayName } = await import('@/components/report/ReplayScreen');

const zero = { n: 0, inr: 0 };
const sum = (o: Omit<Partial<DaySummary>, 'byExit'> & { byExit?: Partial<DaySummary['byExit']> } = {}): DaySummary => ({
  net: 0, profit: 0, loss: 0, charges: 0, trades: 0, wins: 0, winPct: 0, ...o,
  byExit: { tgt: zero, sl: zero, 'btc-move': zero, 'slow-move': zero, 'swap-every': zero, 'swap-cap': zero, 'square-off': zero, other: zero, ...o.byExit },
});
const real = sum({ net: 100, profit: 150, loss: -50, charges: 10, trades: 3, wins: 2, winPct: 66.7, byExit: { tgt: { n: 2, inr: 150 }, sl: { n: 1, inr: -50 } } });
const rep = sum({ net: 160, profit: 180, loss: -20, charges: 10, trades: 3, wins: 2, winPct: 66.7, byExit: { tgt: { n: 2, inr: 180 }, 'btc-move': { n: 1, inr: -20 } } });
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
    { id: 1, at: Date.parse('2026-12-10T05:01:00Z'), kind: 'strategy', key: 'strategy:7', accountId: 1, field: 'config.takeProfitPct', before: 0.92, after: 0.94, source: 'watch', note: '' },
  ] });
  getRuns.mockResolvedValue({ runs: [] });
  getTrades.mockImplementation((_r: unknown, _a: unknown, side: string) => Promise.resolve(
    side === 'real' ? { side, by: 'tgt', from: '', to: '', total: 1, trades: [trade({ id: 'C-1', netInr: 75 })] }
      : { side, by: 'tgt', from: '', to: '', total: 1, trades: [trade({ id: 'r-1', netInr: 90, strike: 87_500 })] },
  ));
});

describe('the Replay menu', () => {
  it('[critical] tiles: real and replay with the difference; win % read as the per cent it is', async () => {
    render(<ReplayScreen account={1} accounts={[{ id: 1, name: 'High' }]} />);
    await screen.findAllByText('+₹100');
    expect(screen.getAllByText('+₹160').length).toBeGreaterThan(0);
    expect(screen.getAllByText('+₹60.00').length).toBeGreaterThan(0);
    expect(screen.getAllByText('66.7%').length).toBeGreaterThan(0);
    expect(screen.queryByText(/6670/)).toBeNull();
    // Every figure, behind its fold, with the exit kinds both sides have.
    fireEvent.click(screen.getByRole('button', { name: 'Every figure in a table' }));
    const table = screen.getByRole('table', { name: 'Real and replay' });
    expect(within(table).getByText('SL hits').closest('tr')!.textContent).toMatch(/SL hits10/);
    expect(within(table).queryByText('Slow move exits')).toBeNull();
  });

  it('[critical] the replay button is there before anything has loaded, and when the read failed', async () => {
    getCompare.mockReturnValue(new Promise(() => undefined));
    const { unmount } = render(<ReplayScreen account={1} />);
    expect(screen.getByRole('button', { name: /Replay these days/ })).toBeTruthy();
    unmount();
    getCompare.mockRejectedValue(new Error('canceling statement due to statement timeout'));
    render(<ReplayScreen account={1} />);
    expect(await screen.findByText(/Could not read the trades/)).toBeTruthy();
    askRun.mockResolvedValue({ run: {}, created: true });
    fireEvent.click(screen.getByRole('button', { name: /Replay these days/ }));
    await waitFor(() => expect(askRun).toHaveBeenCalled());
    expect(await screen.findByText(/Queued/)).toBeTruthy();
  });

  it('[critical] an exit card opens its trades, real and replay matched on one line each with in and out', async () => {
    render(<ReplayScreen account={1} />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Open TGT hits' }))[0]!);
    const t = await screen.findByRole('table', { name: 'Trades, real and replay' });
    expect(t.textContent).toContain('88,000 PE');
    expect(t.textContent).toContain('87,500 PE');
    expect(t.textContent).toContain('not taken');
    expect(screen.getByRole('button', { name: /Real only 1/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Replay only 1/ })).toBeTruthy();
  });

  it('each day is a row with its weekday; a day opened shows its own figures and setting changes', async () => {
    render(<ReplayScreen account={1} />);
    const days = await screen.findByRole('table', { name: 'Day by day' });
    fireEvent.click(within(days).getByText(dayName('2026-12-10')));
    expect(await screen.findByText(`${dayName('2026-12-10')} · real vs replay`)).toBeTruthy();
    expect(screen.getByText(/10-s book:/)).toBeTruthy();
    expect(screen.getAllByText('Target').length).toBeGreaterThan(0);
  });

  it('the small rules', () => {
    expect(sameOrDiff(100, 100.4)).toBe('same');
    expect(sameOrDiff(100, 150)).toBe('better');
    expect(sameOrDiff(100, null)).toBeNull();
    expect(sessionDayOf(Date.parse('2026-12-10T12:00:00Z'))).toBe('2026-12-11'); // 17:30 IST
    expect(sessionDayOf(Date.parse('2026-12-10T11:59:00Z'))).toBe('2026-12-10');
    expect(linesOf(real, null).some((l) => l.label === 'Square-offs')).toBe(false);
    expect(dayName('2026-12-14')).toBe('Mon 14 Dec');
    expect(valueText('config.takeProfitPct', 0.94)).toBe('94%');
  });

  it('matching: same account, side and strike within three minutes; the rest is one side only', () => {
    const at = Date.parse('2026-12-10T04:00:00Z');
    const p = pairTrades([trade({ id: 'a', entryAt: at }), trade({ id: 'b', entryAt: at, strike: 90_000 })],
      [trade({ id: 'r1', entryAt: at + 120_000 }), trade({ id: 'r2', entryAt: at + 3_600_000, strike: 90_000 })]);
    expect(p.map((x) => [x.real?.id ?? null, x.replay?.id ?? null])).toEqual([['a', 'r1'], ['b', null], [null, 'r2']]);
  });

  it('setting changes: one change to many strategies is one line; a list says which row changed, and an order-only difference says so', () => {
    const c = (id: number, acc: number, name: string) => ({ id, at: Date.parse('2026-12-15T05:01:10Z'), kind: 'strategy' as const, key: `s${id}`, accountId: acc, field: 'config.takeProfitPct', before: 0.92, after: 0.94, source: 'watch' as const, note: '', name });
    const g = groupChanges([c(1, 1, '3m time'), c(2, 1, '5m time'), c(3, 2, '3m time')], new Map([[1, 'High'], [2, 'Medium']]));
    expect(g).toHaveLength(1);
    expect(g[0]!.where).toEqual(['High 3m time', 'High 5m time', 'Medium 3m time']);
    const before = [{ from: '09:00', to: '13:00', pct: 0.8 }, { from: '13:00', to: '14:00', pct: 0.9 }];
    const after = [{ to: '13:00', pct: 0.8, from: '09:00' }, { from: '13:00', to: '14:00', pct: 1 }];
    expect(insideDiff('sessions', before, after)).toEqual(['13:00–14:00: pct 0.9 → 1']);
    expect(insideDiff('sessions', before, before.map((r) => ({ pct: r.pct, to: r.to, from: r.from })))).toEqual([]);
    expect(insideDiff('x', 1, 2)).toBeNull();
  });
});
