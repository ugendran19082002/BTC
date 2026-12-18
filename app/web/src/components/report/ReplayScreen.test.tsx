import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Compare, DaySummary, ReplayTrade } from '@/api/replay';

/**
 * The Replay menu (owner, 15 Dec 2026): real left, replay right, the difference; every exit kind counted and valued;
 * a count opens its trades on both sides with their in and out; each day a row; the setting changes as a timeline.
 */

const getReplayBurst = vi.fn(), getReplayBurstSell = vi.fn(), getCompare = vi.fn(), getTrades = vi.fn(), getTimeline = vi.fn(), getRuns = vi.fn(), askRun = vi.fn(), cancelRun = vi.fn(), getSaved = vi.fn(), labelSaved = vi.fn(), getCalendar = vi.fn();
vi.mock('@/api/replay', async (orig) => ({
  ...(await orig<typeof import('@/api/replay')>()),
  getCompare: (...a: unknown[]) => getCompare(...a), getTrades: (...a: unknown[]) => getTrades(...a),
  getTimeline: (...a: unknown[]) => getTimeline(...a), getRuns: (...a: unknown[]) => getRuns(...a),
  askRun: (...a: unknown[]) => askRun(...a), cancelRun: (...a: unknown[]) => cancelRun(...a),
  getSaved: (...a: unknown[]) => getSaved(...a), labelSaved: (...a: unknown[]) => labelSaved(...a),
  getCalendar: (...a: unknown[]) => getCalendar(...a), getReplayBurst: (...a: unknown[]) => getReplayBurst(...a), getReplayBurstSell: (...a: unknown[]) => getReplayBurstSell(...a),
}));
const { rangeFromKept, keptOfRange } = await import('@/components/report/ReplayScreen');
const { signalRows } = await import('@/components/report/ReplaySignals');
const { ReplayScreen, partOf, linesOf, sameOrDiff, sessionDayOf, pairTrades, groupChanges, insideDiff, valueText, dayName, span, clockOf, timeLeft, groupDiffs, whereText, batchChanges } = await import('@/components/report/ReplayScreen');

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
    { day: '2026-12-09', real: sum(), replay: null, replayed: [], missing: [1], states: [{ account: 1, state: 'old-settings' }], changes: 0, realOnReplayed: null },
    { day: '2026-12-10', real, replay: rep, replayed: [{ account: 1, book: '10s', replayedAt: 1, settingsAt: 1, settingsHash: 'aaaaaaaaaaaaaaaa', own: false, note: '' }], missing: [], states: [{ account: 1, state: 'fresh' }], changes: 2, realOnReplayed: real },
  ],
  with: 'now', settingsNow: { 1: 'aaaaaaaaaaaaaaaa' },
  plan: { fresh: 1, old: 1, missing: 0, toRun: 1, secondsPerDay: 60, measured: false, estimateSeconds: 60 },
  totals: { real, replay: rep, realOnReplayed: real, replayedDays: 1, replayedAccountDays: 1, accountDays: 2 },
};
const runsNone = { runs: [], worker: { alive: true, seenAt: 1, engine: 'study-1', note: '' }, secondsPerDay: 60, measured: false };
const savedOld = {
  hash: 'bbbbbbbbbbbbbbbb', account: 1, firstSeen: Date.parse('2026-12-14T12:57:00Z'), label: '', days: 1, ownDays: 1, from: '2026-12-09', to: '2026-12-09',
  lastReplayedAt: 1, net: 42, trades: 7, current: false, changesToNowCount: 2,
  changesToNow: [
    { field: 'strategies.s1.config.takeProfitPct', before: 0.92, after: 0.94 },
    { field: 'strategies.s2.config.takeProfitPct', before: 0.92, after: 0.94 },
  ],
};
const trade = (o: Partial<ReplayTrade>): ReplayTrade => ({
  id: 'x', account: 1, day: '2026-12-10', side: 'PE', strike: 88_000, lots: 1, entryAt: Date.parse('2026-12-10T04:00:00Z'), entry: 40,
  exitAt: Date.parse('2026-12-10T06:00:00Z'), exit: 4, netInr: 75, chargesInr: 5, by: 'tgt', reason: 'target', method: 'pullback', tf: '5m', ...o,
});

beforeEach(() => {
  for (const f of [getCompare, getTrades, getTimeline, getRuns, askRun, cancelRun]) f.mockReset();
  getCompare.mockResolvedValue(compare);
  getCalendar.mockReset(); getCalendar.mockResolvedValue({ from: '', to: '', marks: {} });
  getTimeline.mockResolvedValue({ from: '', to: '', changes: [
    { id: 1, at: Date.parse('2026-12-10T05:01:00Z'), kind: 'strategy', key: 'strategy:7', accountId: 1, field: 'config.takeProfitPct', before: 0.92, after: 0.94, source: 'watch', note: '' },
  ] });
  getRuns.mockResolvedValue(runsNone);
  getSaved.mockResolvedValue({ saved: [savedOld], settingsNow: { 1: 'aaaaaaaaaaaaaaaa' } });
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
    askRun.mockResolvedValue({ run: { totalDays: 3 }, created: true, upToDate: false, reused: 4, estimateSeconds: 180 });
    fireEvent.click(screen.getByRole('button', { name: /Replay these days/ }));
    await waitFor(() => expect(askRun).toHaveBeenCalled());
    expect(await screen.findByText(/Queued 3 account-days \(about 3m\); 4 reused/)).toBeTruthy();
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

  it('[critical] reuse: the button says what it will run and how long; nothing to run is "Up to date"; old settings are named, with a replay-again', async () => {
    render(<ReplayScreen account={1} accounts={[{ id: 1, name: 'High' }]} />);
    expect(await screen.findByRole('button', { name: /Replay again 1 account-day · about 1m/ })).toBeTruthy();
    expect(screen.getByText(/1 day was replayed with older settings/)).toBeTruthy();
    expect(screen.getAllByText('old settings').length).toBeGreaterThan(0);
    expect(screen.getAllByText('up to date').length).toBeGreaterThan(0);
  });

  it('a day replayed before it ended: the button offers to replay it again (no "Up to date")', async () => {
    getCompare.mockResolvedValue({ ...compare, days: [compare.days[1]!], plan: { ...compare.plan, old: 0, missing: 0, partial: 1, toRun: 1, fresh: 0, estimateSeconds: 60 } });
    render(<ReplayScreen account={1} />);
    expect(await screen.findByRole('button', { name: /Replay again 1 account-day/ })).toBeTruthy();
    expect(screen.getByText(/replayed before the day ended/)).toBeTruthy();
  });

  it('nothing to run: the button is "Up to date" and cannot be pressed', async () => {
    getCompare.mockResolvedValue({ ...compare, days: [compare.days[1]!], plan: { ...compare.plan, old: 0, toRun: 0, fresh: 1, estimateSeconds: 0 } });
    render(<ReplayScreen account={1} />);
    const b = await screen.findByRole('button', { name: /Up to date/ });
    expect((b as HTMLButtonElement).disabled).toBe(true);
  });

  it('[critical] the replay log: the old settings\' replay kept with its result and what differs from now; "Show this" puts it on the replay side', async () => {
    render(<ReplayScreen account={1} accounts={[{ id: 1, name: 'High' }]} />);
    expect(await screen.findByText('older settings')).toBeTruthy();
    expect(screen.getAllByText('+₹42.00').length).toBeGreaterThan(0);
    // A data table: the older row says its first difference in its own cell; the rest opens under it.
    const log = screen.getByRole('table', { name: 'Replay log' });
    const row = within(log).getByText('older settings').closest('tr')!;
    expect(within(row).getByText('High')).toBeTruthy();
    expect(within(row).getByText('7')).toBeTruthy(); // trades
    expect(within(row).getByText(/92% → 94%/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /2 differences from now/ }));
    expect(screen.getByText(/2 strategies/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Older/ }));
    expect(within(log).queryByText('current settings')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show this' }));
    await waitFor(() => expect(getCompare).toHaveBeenLastCalledWith(expect.anything(), 1, 'bbbbbbbbbbbbbbbb'));
  });

  it('[critical] a run shows its clock, what is left and when it should be done; a stopped worker is said plainly', async () => {
    const now = Date.now();
    getRuns.mockResolvedValue({
      ...runsNone,
      runs: [{ id: 1, kind: 'button', mode: 'now', from: '2026-12-09', to: '2026-12-10', accounts: [1, 2], status: 'running', doneDays: 2, totalDays: 8, currentDay: '2026-12-10', error: null, requestedAt: now - 130_000, startedAt: now - 120_000, finishedAt: null, reused: 0 }],
    });
    const { unmount } = render(<ReplayScreen account={1} />);
    expect(await screen.findByText(/2\/8/)).toBeTruthy();
    expect(screen.getByText(/^2:0\d$/)).toBeTruthy();
    expect(screen.getByText('6m')).toBeTruthy(); // 60 s an account-day so far × 6 left
    unmount();
    getRuns.mockResolvedValue({ ...runsNone, worker: { alive: false, seenAt: null, engine: null, note: '' } });
    render(<ReplayScreen account={1} />);
    expect(await screen.findByText(/The replay worker is not running/)).toBeTruthy();
  });

  it('time in words', () => {
    expect(span(45)).toBe('45s');
    expect(span(360)).toBe('6m');
    expect(span(4_800)).toBe('1h 20m');
    expect(clockOf(125_000)).toBe('2:05');
    expect(clockOf(3_725_000)).toBe('1:02:05');
    const r = { status: 'queued', doneDays: 0, totalDays: 4, startedAt: null } as never;
    expect(timeLeft(r, 0, 30)).toBe(120);
    expect(groupDiffs(savedOld.changesToNow)).toEqual([{ what: 'Target', how: '92% → 94%', n: 2 }]);
  });
  it('[critical] a day replayed for some accounts only is said so', () => {
    const d = { ...compare.days[1]!, replayed: [compare.days[1]!.replayed[0]!], missing: [2, 3, 4], realOnReplayed: sum({ net: 40 }) };
    expect(partOf(d)).toBe('1 of 4 accounts replayed');
    expect(partOf(compare.days[1]!)).toBeNull();
  });

  it('a full-screen button is on the top bar', async () => {
    render(<ReplayScreen account={1} accounts={[{ id: 1, name: 'High' }]} />);
    expect(await screen.findByRole('button', { name: 'Full screen' })).toBeTruthy();
  });

  it('[critical] the filters are kept: a preset by its name (it moves with the days), dates of their own as dates; bad ones fall back', () => {
    expect(keptOfRange({ from: '2026-12-09', to: '2026-12-15' }, '2026-12-15')).toEqual({ preset: 'last 7 days' });
    expect(rangeFromKept({ preset: 'last 7 days' }, '2026-12-20')).toEqual({ from: '2026-12-14', to: '2026-12-20' });
    expect(keptOfRange({ from: '2026-12-01', to: '2026-12-03' }, '2026-12-15')).toEqual({ from: '2026-12-01', to: '2026-12-03' });
    expect(rangeFromKept({ from: '2026-12-01', to: '2026-12-03' }, '2026-12-15')).toEqual({ from: '2026-12-01', to: '2026-12-03' });
    const fallback = { from: '2026-12-09', to: '2026-12-15' };
    expect(rangeFromKept({ from: '2026-01-01', to: '2026-12-15' }, '2026-12-15')).toEqual(fallback);
    expect(rangeFromKept({ from: 'x', to: '2026-12-15' }, '2026-12-15')).toEqual(fallback);
    expect(rangeFromKept({ preset: 'no such' }, '2026-12-15')).toEqual(fallback);
    expect(rangeFromKept('junk', '2026-12-15')).toEqual(fallback);
  });

  it('[critical] the compare-with choice is kept between visits, and can be reset', async () => {
    localStorage.clear();
    const { unmount } = render(<ReplayScreen account={1} />);
    const sel = await screen.findByLabelText('Compare with');
    fireEvent.change(sel, { target: { value: 'own' } });
    unmount();
    render(<ReplayScreen account={1} />);
    expect(((await screen.findByLabelText('Compare with')) as HTMLSelectElement).value).toBe('own');
    fireEvent.click(screen.getByText('Reset filters'));
    expect((screen.getByLabelText('Compare with') as HTMLSelectElement).value).toBe('now');
    localStorage.clear();
  });

  const signals = {
    accountDays: 4, uncounted: 1, outside: 120,
    real: { all: 100, taken: 40, takenBy: { signal: 30, swap: 6, sl: 4, tgt: 0 }, notTaken: 60, byReason: { 'sl-min': 35, momentum: 20, 'flow-skip': 5 } },
    replay: { all: 90, taken: 38, takenBy: { signal: 33, swap: 5, sl: 0, tgt: 0 }, notTaken: 52, byReason: { 'sl-min': 35, momentum: 12, 'desk-max': 5 } },
  };
  it('[critical] taken and not taken by reason: every reason on either side a row; the re-entries are said not to be replayed', () => {
    const rows = signalRows(signals);
    const by = (k: string) => rows.find((r) => r.key === k)!;
    expect([by('all').real, by('all').replay]).toEqual([100, 90]);
    expect([by('taken:swap').real, by('taken:swap').replay]).toEqual([6, 5]);
    expect(by('taken:sl').replay).toBeNull();
    expect(rows.some((r) => r.key === 'taken:tgt')).toBe(false);
    expect([by('not:flow-skip').real, by('not:flow-skip').replay]).toEqual([5, 0]);
    expect([by('not:desk-max').real, by('not:desk-max').replay]).toEqual([0, 5]);
    expect(by('not:momentum').label).toBe('Momentum guard');
  });

  it('the signals table: groups, sort, chips and only-differ; the counts\' basis said under it', async () => {
    getCompare.mockResolvedValue({ ...compare, signals });
    render(<ReplayScreen account={1} />);
    const table = await screen.findByRole('table', { name: /Signals taken and not taken/ });
    const t = within(table);
    expect(t.getByText('Perp SL under min')).toBeTruthy();
    expect(within(t.getByText('Momentum guard').closest('tr')!).getByText('−8')).toBeTruthy(); // 12 against 20
    expect(screen.getByText(/120 signals outside the strategies' hours/)).toBeTruthy();
    expect(screen.getByText(/1 more account-day was replayed before the count/)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: /Only rows that differ/ }));
    expect(t.queryByText('Perp SL under min')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Taken' }));
    expect(t.queryByText('Momentum guard')).toBeNull();
    expect(t.getByText(/Swap entry/)).toBeTruthy();
  });

  it('[critical] the runs are a table: one run a row with its days, accounts, account-days, progress, time taken and end', async () => {
    const now = Date.now();
    getRuns.mockResolvedValue({
      ...runsNone,
      runs: [{ id: 2, kind: 'button', mode: 'now', from: '2026-12-09', to: '2026-12-15', accounts: [1, 2, 3, 4], status: 'done', doneDays: 17, totalDays: 17, currentDay: null, error: null, requestedAt: now - 400_000, startedAt: now - 300_000, finishedAt: now - 60_000, reused: 11 }],
    });
    render(<ReplayScreen account={1} />);
    const table = await screen.findByRole('table', { name: 'Replay runs' });
    const row = within(table).getAllByRole('row')[1]!;
    expect(within(row).getByText('Done')).toBeTruthy();
    expect(within(row).getByText('4 accounts')).toBeTruthy();
    expect(within(row).getByText(/11 reused/)).toBeTruthy();
    expect(within(row).getByText('17/17')).toBeTruthy();
    expect(within(row).getByText('4m')).toBeTruthy();
  });

  it('[critical] the calendar marks the days that have a replay: green all accounts up to date, orange partly; with a legend', async () => {
    const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    // Another day of the same month (the calendar opens on this month): the 1st, or the 2nd on the 1st.
    const y = today.endsWith('-01') ? `${today.slice(0, 8)}02` : `${today.slice(0, 8)}01`;
    getCalendar.mockResolvedValue({ from: '', to: today, marks: { [today]: 'full', [y]: 'part' } });
    localStorage.clear();
    render(<ReplayScreen account={1} />);
    await waitFor(() => expect(getCalendar).toHaveBeenCalledWith(1, 'now'));
    fireEvent.click(document.querySelector<HTMLElement>('button[aria-haspopup="dialog"]')!);
    const legend = await screen.findByTestId('calendar-legend');
    expect(within(legend).getByText(/Replayed, up to date/)).toBeTruthy();
    expect(document.querySelectorAll('.after\\:bg-\\[var\\(--up\\)\\]').length).toBe(1);
    expect(document.querySelectorAll('.after\\:bg-\\[var\\(--warn\\)\\]').length).toBe(1);
  });

  it('[critical] burst buys (15 Dec 2026): off until switched on; on, worked out, added to the replay and listed with why skipped', async () => {
    localStorage.clear();
    const at = Date.parse('2026-12-10T04:31:00Z');
    const row = (o: object) => ({
      account: 1, side: 'CE', triggerAt: at - 60_000, buyAt: at, hits: 104, flow: 1.2, blow: 40, move4h: 0.6, vol: 1.4, move15: 0.4, iv: 62,
      status: 'bought', skipWhy: null, symbol: 'C-BTC-92000-101226', strike: 92_000, delta: 0.6, leg: 1, legs: 2, lots: 3,
      entry: 50, exitAt: at + 3_600_000, exit: 210, exitWhy: 'target', netInr: 70, chargesInr: 2, ...o,
    });
    const s0 = { net: 0, loss: 0, buys: 0, legRows: 0, wins: 0, open: 0, skipped: 0 };
    const s1 = { net: 50, loss: -20, buys: 1, legRows: 2, wins: 1, open: 0, skipped: 0 };
    const rows = [row({}), row({ leg: 2, exitWhy: 'stop', exit: 25, netInr: -20 }), row({ triggerAt: at + 600_000, status: 'skipped', skipWhy: 'jumped: BTC already up 1.20% in the last 15 minutes, over 1%', leg: null, legs: 2, lots: 6, netInr: 0 })];
    getReplayBurst.mockReset();
    getReplayBurst.mockResolvedValue({
      from: '2026-12-09', to: '2026-12-10', account: 1, with: 'now', accounts: [1], rule: { on: true },
      days: [
        { day: '2026-12-09', counted: [], book: null, rows: [], ...s0 },
        { day: '2026-12-10', counted: [1], book: '10s', rows, ...s1, skipped: 1 },
      ],
      totals: { ...s1, skipped: 1 },
    });
    const { unmount } = render(<ReplayScreen account={1} accounts={[{ id: 1, name: 'High' }]} />);
    await screen.findAllByText('+₹160');
    expect(getReplayBurst).not.toHaveBeenCalled();
    expect(screen.queryByRole('columnheader', { name: 'Burst buys' })).toBeNull();
    fireEvent.click(screen.getByRole('switch', { name: 'Burst buys' }));
    const strip = await screen.findByLabelText('Burst buys in the replay');
    expect(getReplayBurst).toHaveBeenCalledWith(expect.objectContaining({ from: expect.any(String) }), 1, 'now');
    expect(strip.textContent).toMatch(/Net \+₹50\.00 · 1 buy, 1 of 2 rows in profit, loss −₹20\.00 · 1 skipped/);
    expect(strip.textContent).toMatch(/Replay \+ burst \+₹210 \(real \+₹100\)/);
    expect(strip.textContent).not.toMatch(/Rule/);
    // The day's row: the burst beside the replay, and the difference with it added (160 + 50 against 100).
    expect(screen.getByRole('columnheader', { name: 'Burst buys' })).toBeTruthy();
    const day = within(screen.getByRole('table', { name: 'Day by day' })).getByText('+₹50.00').closest('tr')!;
    expect(day.textContent).toMatch(/\+₹110/);
    // Every record of the range, the skipped one with its why; hidden on request.
    const list = screen.getByRole('table', { name: 'Burst buys' });
    expect(within(list).getAllByRole('row')).toHaveLength(4);
    expect(list.textContent).toMatch(/Skipped: jumped: BTC already up 1\.20% in the last 15 minutes, over 1%/);
    expect(list.textContent).toMatch(/15m 0\.4% · IV 62%/);
    expect(list.textContent).toMatch(/92000 CE · 3 lots at 50/);
    expect(list.textContent).toMatch(/210 · \d\d:\d\d · target/);
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Show skipped' })[0]!);
    expect(within(screen.getByRole('table', { name: 'Burst buys' })).getAllByRole('row')).toHaveLength(3);
    // Kept switched on.
    unmount();
    render(<ReplayScreen account={1} accounts={[{ id: 1, name: 'High' }]} />);
    await screen.findByLabelText('Burst buys in the replay');
    expect((screen.getByRole('switch', { name: 'Burst buys' }) as HTMLInputElement).checked).toBe(true);
    localStorage.clear();
  });

  it('[critical] replay all again (16 Dec 2026: "not reused"): every account-day from the start, after a confirm; the main button still reuses', async () => {
    askRun.mockReset();
    askRun.mockResolvedValue({ upToDate: false, reused: 0, created: true, run: { id: 9, totalDays: 2 }, estimateSeconds: 120 });
    render(<ReplayScreen account={1} accounts={[{ id: 1, name: 'High' }]} />);
    const again = await screen.findByRole('button', { name: /Replay all again \(2\)/ });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false);
    fireEvent.click(again);
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/^Replay all 2 account-days of this range again from the start\? Saved replays are not reused; about 2m\.$/));
    expect(askRun).not.toHaveBeenCalled();
    confirm.mockReturnValueOnce(true);
    fireEvent.click(again);
    await waitFor(() => expect(askRun).toHaveBeenCalledWith(expect.objectContaining({ from: expect.any(String) }), 1, 'now', true));
    expect(await screen.findByText(/Queued 2 account-days from the start/)).toBeTruthy();
    askRun.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /^Replay again 1 account-day/ }));
    await waitFor(() => expect(askRun).toHaveBeenCalledWith(expect.anything(), 1, 'now', false));
    confirm.mockRestore();
  });

  const at = Date.parse('2026-12-10T04:31:00Z');
  const sale = (o: object) => ({
    account: 1, burst: 'PE', side: 'CE', triggerAt: at - 60_000, sellAt: at, hits: 104, flow: 1.2, blow: 40, move4h: 0.6, vol: 1.4, status: 'sold', skipWhy: null,
    strike: 88_000, delta: 0.98, lots: 15, leverage: 20, marginInr: 5_865, entry: 4_000, exitAt: at + 3_600_000, exit: 3_010, exitWhy: 'trail', netInr: 1_200, chargesInr: 40, ...o,
  });
  const none = { net: 0, loss: 0, bursts: 0, sales: 0, wins: 0, open: 0, skipped: 0 };
  const sold = { net: 1_200, loss: 0, bursts: 1, sales: 1, wins: 1, open: 0, skipped: 1 };
  const sells = {
    from: '2026-12-09', to: '2026-12-10', account: 1, with: 'now', accounts: [1], setting: { on: false, delta: 0.98, leverage: 20, lots: 10 },
    days: [
      { day: '2026-12-09', counted: [], book: null, rows: [], ...none },
      { day: '2026-12-10', counted: [1], book: '10s', rows: [sale({}), sale({ account: null, burst: 'CE', side: 'PE', status: 'skipped', skipWhy: 'flow rising 8.00, not under 7', strike: null })], ...sold },
    ],
    totals: sold,
  };

  it('[critical] burst sells (17 Dec 2026): their own switch, off until switched on and kept; on, added to the replay and the day, listed with the margin and why skipped', async () => {
    localStorage.clear();
    getReplayBurst.mockReset(); getReplayBurstSell.mockReset();
    getReplayBurstSell.mockResolvedValue(sells);
    const { unmount } = render(<ReplayScreen account={1} accounts={[{ id: 1, name: 'High' }]} />);
    await screen.findAllByText('+₹160');
    expect(getReplayBurstSell).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('switch', { name: 'Burst sells' }));
    const strip = await screen.findByLabelText('Burst sells in the replay');
    expect(getReplayBurstSell).toHaveBeenCalledWith(expect.objectContaining({ from: expect.any(String) }), 1, 'now');
    expect(getReplayBurst).not.toHaveBeenCalled();
    expect(strip.textContent).toMatch(/Net \+₹1,200 · 1 burst sold, 1 of 1 sale in profit · 1 skipped/);
    expect(strip.textContent).toMatch(/Replay \+ burst sells \+₹1,360 \(real \+₹100\)/);
    expect(strip.textContent).toMatch(/Δ0\.98, 20×, 10 lots an account; its switch is off on the desk/);
    const days = screen.getByRole('table', { name: 'Day by day' });
    expect(within(days).getByRole('columnheader', { name: 'Burst sells' })).toBeTruthy();
    expect(within(days).getByText('+₹1,200').closest('tr')!.textContent).toMatch(/\+₹1,260/); // 160 + 1,200 against 100
    const list = screen.getByRole('table', { name: 'Burst sells' });
    expect(list.textContent).toMatch(/PE 10:00 · 104 hits88,000 CE · 15 lots at 4000 · 10:01₹5,865 at 20×3010 · 11:01 · trailed stop\+₹1,200/);
    expect(list.textContent).toMatch(/AllCE 10:00 · 104 hitsSkipped: flow rising 8\.00, not under 7/);
    unmount();
    render(<ReplayScreen account={1} />);
    await screen.findByLabelText('Burst sells in the replay');
    expect((screen.getByRole('switch', { name: 'Burst sells' }) as HTMLInputElement).checked).toBe(true);
    localStorage.clear();
  });

  it('[critical] both bursts on: the replay with the two added is said once; one that cannot be worked out says so', async () => {
    localStorage.clear();
    const b0 = { net: 50, loss: 0, buys: 1, legRows: 1, wins: 1, open: 0, skipped: 0 };
    getReplayBurst.mockResolvedValue({ from: '', to: '', account: 1, with: 'now', accounts: [1], rule: { on: true }, days: [], totals: b0 });
    getReplayBurstSell.mockResolvedValue(sells);
    const { unmount } = render(<ReplayScreen account={1} />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Burst sells' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Burst buys' }));
    expect((await screen.findByLabelText('Replay with both bursts')).textContent).toBe('Replay + burst buys + burst sells: +₹1,410 (real +₹100)');
    unmount();
    getReplayBurstSell.mockRejectedValue(new Error('timeout'));
    render(<ReplayScreen account={1} />);
    expect(await screen.findByText(/Could not work out the burst sells: timeout/)).toBeTruthy();
    localStorage.clear();
  });

  it('[critical] a narrow window: the days, the trades, the runs, the log and the bursts are cards, none a wide table', async () => {
    localStorage.clear();
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('760px'), addEventListener: () => undefined, removeEventListener: () => undefined }));
    try {
      getReplayBurstSell.mockResolvedValue(sells);
      const now = Date.now();
      getRuns.mockResolvedValue({ ...runsNone, runs: [{ id: 2, kind: 'button', mode: 'now', from: '2026-12-09', to: '2026-12-10', accounts: [1, 2], status: 'running', doneDays: 2, totalDays: 8, currentDay: '2026-12-10', error: null, requestedAt: now - 130_000, startedAt: now - 120_000, finishedAt: null, reused: 1 }] });
      render(<ReplayScreen account={1} accounts={[{ id: 1, name: 'High' }]} />);
      fireEvent.click(await screen.findByRole('switch', { name: 'Burst sells' }));
      const days = await screen.findByRole('list', { name: 'Day by day' });
      await waitFor(() => expect(days.textContent).toMatch(/Burst sells\+₹1,200/));
      expect(screen.getByRole('list', { name: 'Burst sells' }).textContent).toMatch(/High · PE burst\+₹1,200.*Margin₹5,865.*Bought back: 3010 · 11:01 · trailed stop/);
      expect(screen.getByRole('list', { name: 'Replay runs' }).textContent).toMatch(/Running.*2\/8 \+ 1 reused.*Still needsabout 6m/);
      expect(screen.getByRole('list', { name: 'Replay log' }).textContent).toMatch(/older settings.*2 differences from now/);
      fireEvent.click(within(days).getByRole('button', { name: new RegExp(dayName('2026-12-10')) }));
      expect(await screen.findByText(/10-s book:/)).toBeTruthy();
      fireEvent.click(screen.getAllByRole('button', { name: 'Open TGT hits' })[0]!);
      expect((await screen.findByRole('list', { name: 'Trades, real and replay' })).textContent).toMatch(/88,000 PE.*Real09:30→11:30 · 40\.0→4\.0 · TGT.*Replaynot taken/);
      for (const name of ['Day by day', 'Trades, real and replay', 'Replay runs', 'Replay log', 'Burst sells']) expect(screen.queryByRole('table', { name })).toBeNull();
    } finally {
      vi.unstubAllGlobals(); localStorage.clear();
    }
  });

  it('the parts fold, kept folded; a quick link opens the one it goes to', async () => {
    localStorage.clear();
    const { unmount } = render(<ReplayScreen account={1} />);
    expect(await screen.findByRole('table', { name: 'Day by day' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }));
    expect(screen.queryByRole('table', { name: 'Day by day' })).toBeNull();
    unmount();
    render(<ReplayScreen account={1} />);
    expect(await screen.findByRole('button', { name: 'Day by day' })).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(screen.getByRole('link', { name: 'Day by day' }));
    expect(screen.getByRole('table', { name: 'Day by day' })).toBeTruthy();
    localStorage.clear();
  });
});

describe('the setting changes, in plain words', () => {
  it('[critical] says where plainly and puts one edit of one setting on one card', () => {
    expect(whereText(['Desk'])).toBe('Whole desk');
    expect(whereText(['High', 'Medium', 'Low', 'Income'])).toBe('All 4 accounts');
    expect(whereText(['High', 'Low'])).toBe('High, Low');
    expect(whereText(['High 3m time', 'High 5m time', 'Low 3m time'])).toBe('High · 2 strategies, Low · 1 strategy');
    expect(valueText('stopPct', 50)).toBe('50%');
    expect(valueText('rearmMin', 10)).toBe('10 min');
    expect(valueText('rows', { from: 40, leverage: 175 })).toBe('from 40 · leverage 175');
    const at = Date.parse('2026-12-18T06:14:10Z');
    const c = (field: string, before: unknown, after: unknown, dt = 0) => ({ id: 1, at: at + dt, kind: 'setting' as const, key: 'signal_burst_sell', accountId: null, field, before, after, source: 'watch' as const, note: '' });
    const groups = groupChanges([c('hits', 80, 20), c('stopPct', 40, 50, 5_000), c('lots', 6, 5, 120_000)], new Map());
    const b = batchChanges(groups);
    expect(b.map((x) => [x.title, x.lines.map((l) => l.part)])).toEqual([['Burst sell', ['Hits needed', 'Stop']], ['Burst sell', ['Lots']]]);
  });
});
