import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DEFAULT_CONFIG, type Strategy, type StrategyStatus } from '@/types/strategy';
import { setAccountScope } from '@/lib/account-scope';
import type { TradeStatus } from '@/types/trade';

/** Settings (18 Dec 2026): the rules that sat on Strategy and on Positions, in sections; each saved as it was there. */
const getStrategies = vi.fn();
const setSignalMaxOpen = vi.fn();
const setMomentumGuard = vi.fn();
const setZoneFresh = vi.fn();
const setReentry = vi.fn();
const setSignalSwap = vi.fn();
vi.mock('@/api/strategy', async (orig) => ({
  ...(await orig<typeof import('@/api/strategy')>()),
  getStrategies: (...a: unknown[]) => getStrategies(...a),
  setSignalMaxOpen: (...a: unknown[]) => setSignalMaxOpen(...a),
  setMomentumGuard: (...a: unknown[]) => setMomentumGuard(...a),
  setZoneFresh: (...a: unknown[]) => setZoneFresh(...a),
  setReentry: (...a: unknown[]) => setReentry(...a),
  setSignalSwap: (...a: unknown[]) => setSignalSwap(...a),
}));
const trend = { on: true, pct: 3, minutes: 240 };
const saveTrendGuard = vi.fn();
vi.mock('@/api/desk', async (orig) => {
  const real = await orig<typeof import('@/api/desk')>();
  const waiting = () => new Promise(() => {});
  return {
    ...real, ...Object.fromEntries(Object.keys(real).filter((k) => k.startsWith('get')).map((k) => [k, waiting])),
    getTrendGuard: async () => ({ setting: trend }), saveTrendGuard: (...a: unknown[]) => saveTrendGuard(...a),
    getCloseTogether: async () => ({ setting: { on: false, min: 3 } }),
  };
});
const { SettingsScreen } = await import('@/components/settings/SettingsScreen');

const SIG = { trigger: 'signal' as const, lots: 1, liveOrders: false, signal: { mode: 'single' as const, tf: '15m' as const, methods: ['bos'], target: 'tp2' as const, maxOpen: 2 } };
const strat = (id: string, over: Partial<Strategy['config']> = {}): Strategy => ({
  id, name: id.toUpperCase(), enabled: true, createdAt: 0, updatedAt: 0, lastRunDate: null, ranToday: false, nextEntryAt: null, status: '', config: { ...DEFAULT_CONFIG, ...over },
});
const status = (strategies: Strategy[], over: Partial<StrategyStatus> = {}): StrategyStatus => ({
  today: '2026-12-18', schedulerOn: true, mode: 'paper', balanceUsd: 228, spot: 85_000, strategies, runs: [], ...over,
});
// 28 entries between them.
const five = () => ([['a', 3, 1], ['b', 5, 9], ['c', 6, 10], ['d', 5, 7], ['e', 3, 1]] as const)
  .map(([id, lots, maxOpen]) => strat(id, { ...SIG, lots, signal: { ...SIG.signal, maxOpen } }));
const day = { mode: 'live', positions: [], open: [], today: null, limits: { maxShortContracts: 159, maxDailyLossUsd: 40, dailyLossOn: true } } as unknown as TradeStatus;

function Screen({ at = 'limits', status: s = day as TradeStatus | null }) {
  const [section, setSection] = useState(at);
  return <SettingsScreen account="High" live status={s} section={section} onSection={setSection} />;
}
const Limits = () => <Screen />;
const go = (name: RegExp) => fireEvent.click(within(screen.getByRole('navigation', { name: 'Settings sections' })).getByRole('button', { name }));

beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); setAccountScope(1); getStrategies.mockResolvedValue(status(five(), { signalMaxOpen: 6, openNow: 3 })); });

describe('the sections', () => {
  it('[critical] says whose settings they are, and shows the section chosen; every rule is in one', async () => {
    render(<Screen />);
    expect(screen.getByRole('heading', { name: 'Settings · High' })).toBeInTheDocument();
    expect(screen.getByText(/this account’s only\. Real money/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Limits/ })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByText('Daily loss limit')).toBeVisible();
    go(/^Entry guards/);
    expect(await screen.findByRole('switch', { name: /^4-hour trend guard/ })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Entry guards' })).not.toHaveAttribute('hidden');
    expect(document.querySelector('section[aria-label="Limits"]')).toHaveAttribute('hidden');
    go(/^Exits/);
    expect(await screen.findByRole('switch', { name: /^Close stops together/ })).toBeInTheDocument();
  });

  it('[critical] figures typed and not saved are there when the section is opened again', async () => {
    render(<Screen at="guards" />);
    const sw = await screen.findByRole('switch', { name: /^4-hour trend guard/ });
    fireEvent.click(sw);
    go(/^Exits/);
    go(/^Entry guards/);
    expect(screen.getByRole('switch', { name: /^4-hour trend guard/ })).toHaveAttribute('aria-checked', 'false');
    expect(saveTrendGuard).not.toHaveBeenCalled();
  });

  it('a section remembered from another build shows the first; an account with no desk shows no day\'s loss', () => {
    render(<Screen at="gone" status={null} />);
    expect(screen.getByRole('button', { name: /^Limits/ })).toHaveAttribute('aria-current', 'true');
    expect(screen.queryByText('Daily loss limit')).toBeNull();
  });
});

describe('the strategies\' rules, opened where they stand', () => {
  const guard = { on: true, unit: 'pct' as const, pts: 400, pct: 0.8, sides: 'both' as const, q15: { on: true, pct: 0.4 }, iv: { on: true, pts: 15 }, bid: { on: true, min: 500 }, now: null, ivNow: null };

  it('[critical] the guards: what is in force on the row, the form under it, saved as before and folded again', async () => {
    getStrategies.mockResolvedValue(status(five(), { signalMomentumGuard: guard }));
    setMomentumGuard.mockResolvedValue({ ok: true });
    render(<Screen at="guards" />);
    const row = await screen.findByRole('button', { name: /^Entry guards.*±0\.8%.*IV \+15.*Bid 500/ });
    expect(row).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(row);
    const form = screen.getByRole('group', { name: 'Entry guards' });
    fireEvent.change(within(form).getByLabelText('ATM IV rise in the last hour, vol points'), { target: { value: '20' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(setMomentumGuard).toHaveBeenCalledWith(expect.objectContaining({ pct: 0.8, iv: { on: true, pts: 20 }, bid: { on: true, min: 500 } })));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Entry guards' })).toBeNull());
  });

  it('a refusal is said at the top, and the form stays open with what was typed', async () => {
    getStrategies.mockResolvedValue(status(five(), { signalMomentumGuard: guard }));
    setMomentumGuard.mockRejectedValue(new Error('Not now.'));
    render(<Screen at="guards" />);
    fireEvent.click(await screen.findByRole('button', { name: /^Entry guards.*±0\.8%/ }));
    fireEvent.change(screen.getByLabelText('Least contracts bid on the strike'), { target: { value: '250' } });
    fireEvent.click(within(screen.getByRole('group', { name: 'Entry guards' })).getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved. Not now.');
    expect(screen.getByLabelText('Least contracts bid on the strike')).toHaveValue('250');
  });

  it('[critical] swap on every signal and re-entry are in Swap & re-entry; one not sent by the server is not there', async () => {
    const reentry = { sl: { on: false, from: '07:00', to: '17:00', entries: 1 }, tgt: { on: true, from: '07:00', to: '14:00', entries: 1 } };
    getStrategies.mockResolvedValue(status(five(), { signalSwap: { on: true, pct: 81, perMin: 10 }, signalReentry: reentry }));
    render(<Screen at="repeat" />);
    expect(await screen.findByRole('button', { name: /^Swap on every signal.*81% kept/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Re-entry.*TGT→same 7–14/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Swap at full cap/ })).toBeNull();
  });
});

describe('at most open at once, across all strategies', () => {
  const field = () => screen.getByLabelText('At most open at once, all strategies');
  const type = (v: string) => { fireEvent.focus(field()); fireEvent.change(field(), { target: { value: v } }); fireEvent.blur(field()); };
  beforeEach(() => { setSignalMaxOpen.mockResolvedValue({ ok: true }); });

  it('[critical] with no limit set the field shows what the strategies allow between them -- the limit in force', async () => {
    getStrategies.mockResolvedValue(status(five(), { signalMaxOpen: 0, openNow: 18 }));
    render(<Limits />);
    await screen.findByLabelText('open now, of the limit');
    expect(field()).toHaveValue('28');
    expect(screen.getByLabelText('open now, of the limit')).toHaveTextContent('all the strategies allow · 18 open');
  });

  it('[critical] a lower limit is saved, and the settings are read again', async () => {
    getStrategies.mockResolvedValue(status(five(), { signalMaxOpen: 0, openNow: 3 }));
    render(<Limits />);
    await screen.findByLabelText('open now, of the limit');
    const before = getStrategies.mock.calls.length;
    type('6');
    await waitFor(() => expect(setSignalMaxOpen).toHaveBeenCalledWith(6));
    await waitFor(() => expect(getStrategies.mock.calls.length).toBeGreaterThan(before));
  });

  it('[critical] a limit above what the strategies allow is refused in words, put back, and not sent', async () => {
    getStrategies.mockResolvedValue(status(five(), { signalMaxOpen: 0, openNow: 18 }));
    render(<Limits />);
    await screen.findByLabelText('open now, of the limit');
    type('30');
    expect(screen.getByRole('alert')).toHaveTextContent('The strategies switched on allow 28 entries between them, so a limit above 28 changes nothing. Enter 28 or less.');
    expect(field()).toHaveValue('28');
    expect(setSignalMaxOpen).not.toHaveBeenCalled();
  });

  it('[critical] typing the sum back is "no extra limit" again: saved as 0, so it follows the strategies', async () => {
    getStrategies.mockResolvedValue(status(five(), { signalMaxOpen: 6, openNow: 3 }));
    render(<Limits />);
    await screen.findByLabelText('open now, of the limit');
    type('28');
    await waitFor(() => expect(setSignalMaxOpen).toHaveBeenCalledWith(0));
  });

  it('[critical] unchanged is not sent; blank or over 500 is said and put back; letters cannot be typed', async () => {
    getStrategies.mockResolvedValue(status(five(), { signalMaxOpen: 6, openNow: 1 }));
    render(<Limits />);
    await screen.findByLabelText('open now, of the limit');
    type('6');
    type('');
    expect(screen.getByText(/At most open at once, across all strategies, must be a whole number from 0 \(no limit\) to 500\./)).toBeInTheDocument();
    expect(field()).toHaveValue('6');
    type('501');
    expect(field()).toHaveValue('6');
    expect(setSignalMaxOpen).not.toHaveBeenCalled();
    fireEvent.focus(field());
    fireEvent.change(field(), { target: { value: '1x2' } });
    expect(field()).toHaveValue('12');
  });

  it('the server\'s refusal is shown', async () => {
    setSignalMaxOpen.mockRejectedValue(new Error('The strategies switched on allow 5 entries between them, so a limit above 5 changes nothing. Enter 5 or less.'));
    getStrategies.mockResolvedValue(status(five(), { signalMaxOpen: 6, openNow: 1 }));
    render(<Limits />);
    await screen.findByLabelText('open now, of the limit');
    type('7');
    expect(await screen.findByText(/allow 5 entries between them/)).toBeInTheDocument();
  });

  it('an older server that does not send it shows no field', async () => {
    getStrategies.mockResolvedValue(status([strat('sig', SIG)]));
    render(<Limits />);
    expect(await screen.findByText('Not on this server yet.')).toBeInTheDocument();
    expect(screen.queryByLabelText('At most open at once, all strategies')).toBeNull();
  });
});
