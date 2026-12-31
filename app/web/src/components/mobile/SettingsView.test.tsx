import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';

/** The phone's settings, to read only (owner, 18 Dec 2026): on or off and the figures; nothing to press, type into or save. */
const desk = await vi.hoisted(async () => {
  const names = ['getSessionLoss', 'getMoveExit', 'getWeekendDelta', 'getWeekdayLots', 'getClusterLots', 'getDistanceDelta', 'getDistanceSkip', 'getFlowSkip', 'getTrendGuard', 'getWipeSkip', 'getCloseTogether', 'getBtcLevelDelta', 'getLeveragePrice'] as const;
  return Object.fromEntries(names.map((n) => [n, vi.fn()])) as Record<(typeof names)[number], ReturnType<typeof vi.fn>>;
});
vi.mock('@/api/desk', async (orig) => ({ ...(await orig<typeof import('@/api/desk')>()), ...desk }));
const phone = { shown: 1 as number | 'all', accountParam: 1 as number | null, trading: [{ id: 1, name: 'High' }, { id: 2, name: 'Medium' }] };
vi.mock('@/components/mobile/phone-context', async (orig) => ({ ...(await orig<typeof import('@/components/mobile/phone-context')>()), usePhoneData: () => phone, usePhone: () => phone }));
const { AccountSettingsView, LeverageView, moveLines, sessionLines } = await import('@/components/mobile/SettingsView');

const move = { on: true, pct: 0.8, minutes: 10, nearPct: 1.5, sessions: [{ from: '07:00', to: '12:00', pct: 0.8, minutes: 10, nearPct: 1.5 }, { from: '13:00', to: null, pct: 0.9, minutes: 15, nearPct: 1.5 }],
  oiSkip: { on: true, pct: 0, minutes: 30 }, slow: { on: false, pct: 1.5, minutes: 90, nearPct: 1.7 } };
beforeEach(() => {
  Object.assign(phone, { shown: 1, accountParam: 1 });
  desk.getSessionLoss.mockResolvedValue({ setting: { on: true, sessions: [{ from: '07:00', to: '17:30', limit: 20, unit: 'pct' }], pauseAt: 80, soft: null } });
  desk.getMoveExit.mockResolvedValue({ setting: move });
  desk.getWeekendDelta.mockResolvedValue({ setting: { on: true, am: 0.09, pm: 0.09 }, reading: { at: 1, weekend: false, delta: null, part: null } });
  desk.getClusterLots.mockResolvedValue({ setting: { on: true, count: 11, minutes: 2, lots: 2, until: '13:00', days: ['mon', 'tue', 'wed', 'thu', 'fri'] }, reading: { at: 1, inHours: false, day: 'mon', dayOn: true } });
  desk.getWeekdayLots.mockResolvedValue({ setting: { on: true, mon: 2, tue: null, wed: 1, thu: null, fri: null, sat: null, sun: null }, reading: { at: 1, day: 'mon', lots: 2, own: 1 } });
  desk.getDistanceDelta.mockResolvedValue({ setting: { on: true, ref: 0.14, zoneLo: 0.5, zoneHi: 0.8, near: 1.1, fall: 0.1, zoneDelta: 0.08, fallDelta: 0.1 } });
  desk.getDistanceSkip.mockResolvedValue({ setting: { on: true, ref: 0.14, rows: [{ from: '07:00', to: '10:00', atLeast: 4.3, under: 0.8 }, { from: '15:00', to: null, atLeast: 2.5, under: null }] },
    reading: { at: 1, ce: 4.5, pe: 1.2, row: { from: '07:00', to: '10:00', atLeast: 4.3, under: 0.8 }, skipCe: true, skipPe: false } });
  desk.getFlowSkip.mockResolvedValue({ setting: { on: true, from: '13:00', to: '17:30', funding: { on: true, line: 0.5 }, volume: { on: false, ratio: 2 } } });
  desk.getTrendGuard.mockResolvedValue({ setting: { on: true, pct: 3, minutes: 240 }, reading: { at: 1, perp: 1, before: 1, movePct: -3.4, skipCe: false, skipPe: true } });
  desk.getWipeSkip.mockResolvedValue({ setting: { on: false, maxOpen: 3, volRatio: 1, ivPts: 3, ivMinutes: 30, from: '09:00', to: '17:30' } });
  desk.getCloseTogether.mockResolvedValue({ setting: { on: false, min: 3 } });
  desk.getBtcLevelDelta.mockRejectedValue(new Error('500'));
  desk.getLeveragePrice.mockResolvedValue({ setting: { on: true, rows: [{ from: 50, leverage: 100 }, { from: 130, leverage: 50 }], below: 200 }, usdInr: 85, reading: { at: 1, spot: 1, freeUsd: 1, held: [] }, accounts: [{ id: 1, on: true }, { id: 2, on: false }] });
});
const nothingToPress = () => { for (const role of ['switch', 'button', 'textbox', 'spinbutton', 'checkbox', 'combobox'] as const) expect(screen.queryAllByRole(role)).toEqual([]); };

describe('the settings on the phone', () => {
  it('[critical] every rule on or off with its figures, and nothing to press, type into or save', async () => {
    render(<AccountSettingsView />);
    const rule = async (name: string) => within(await screen.findByRole('region', { name }));
    expect((await rule('Close stops together')).getByText('OFF')).toBeInTheDocument();
    expect((await rule('Close stops together')).getByText('The desk closes them one by one.')).toBeInTheDocument();
    expect((await rule('Session loss limit')).getByText('20% of the "At most open" margin')).toBeInTheDocument();
    expect((await rule('BTC-move exit')).getByText('13:00–17:30')).toBeInTheDocument();
    expect((await rule('Weekday lots')).getAllByRole('definition').map((x) => x.textContent)).toEqual(['2 lots', "strategy's own", '1 lot', ...Array<string>(4).fill("strategy's own"), '2 lots']);
    expect((await rule('Sell burst lots')).getAllByRole('definition').map((x) => x.textContent)).toEqual(['11+ sales on one side in 2 min', '13:00', 'off', 'off', '2 lots', 'Monday to Friday', 'outside its hours']);
    expect((await rule('Distance skip')).getByText('no sale at 4.3% or more, or under 0.8%')).toBeInTheDocument();
    expect((await rule('Distance skip')).getByText('CE 4.50%, PE 1.20% · CE skipped')).toBeInTheDocument();
    expect((await rule('4-hour trend guard')).getByText('BTC −3.40% · PE skipped')).toBeInTheDocument();
    expect((await rule('Wipe-out re-entry skip')).getByText('OFF')).toBeInTheDocument();
    nothingToPress();
  });

  it('a read that fails is said, and the others still show', async () => {
    render(<AccountSettingsView />);
    expect(await screen.findByText('BTC-level delta: could not read')).toBeInTheDocument();
    expect(await screen.findByRole('region', { name: 'Weekend delta' })).toBeInTheDocument();
  });

  it('[critical] another account chosen: the first one\'s figures are gone before its own are read', async () => {
    const { rerender } = render(<AccountSettingsView />);
    await screen.findByRole('region', { name: 'Weekend delta' });
    desk.getWeekendDelta.mockReturnValue(new Promise(() => undefined));
    Object.assign(phone, { shown: 2, accountParam: 2 });
    rerender(<AccountSettingsView />);
    await waitFor(() => expect(screen.getByText('Weekend delta: reading…')).toBeInTheDocument());
    expect(screen.queryByRole('region', { name: 'Weekend delta' })).toBeNull();
  });

  it('"All accounts": asks for one to be chosen, and reads none', () => {
    desk.getMoveExit.mockClear();
    Object.assign(phone, { shown: 'all', accountParam: null });
    render(<AccountSettingsView />);
    expect(screen.getByText('Choose one account above to see its settings.')).toBeInTheDocument();
    expect(desk.getMoveExit).not.toHaveBeenCalled();
  });

  it('the leverage: an account\'s rows, the dearest first; on all accounts, each one on or off', async () => {
    const { unmount } = render(<LeverageView />);
    expect((await screen.findAllByRole('term')).map((x) => x.textContent)).toEqual(['Price $130 or more', 'Price $50 or more', 'Cheaper', 'Each sale at its own price']);
    expect(screen.getAllByRole('definition').map((x) => x.textContent)).toEqual(['50×', '100×', '200×', 'Off']);
    nothingToPress();
    unmount();
    Object.assign(phone, { shown: 'all', accountParam: null });
    render(<LeverageView />);
    const rows = within(await screen.findByRole('list', { name: 'Leverage by price, each account' })).getAllByRole('listitem');
    expect(rows.map((x) => x.textContent)).toEqual(['HighON', 'MediumOFF']);
  });

  it('settings without time rows, rupee limits and switched-off parts read in words', () => {
    expect(moveLines({ on: true, pct: 0.8, minutes: 10, nearPct: 1.5, from: null, to: null })).toEqual([['All day', '0.8% in 10 min · strikes within 1.5%'], ['Skip when OI rises', 'Off'], ['Slow exit', 'Off']]);
    expect(sessionLines({ on: true, sessions: [{ from: '07:00', to: '08:00', limit: 12000, unit: 'inr' }], soft: { at: 80, share: 30 } }))
      .toEqual([['07:00–08:00', '₹12,000'], ['New entries pause', 'Off'], ['Early square-off', 'at 80%: worst 30% of positions']]);
  });
});
