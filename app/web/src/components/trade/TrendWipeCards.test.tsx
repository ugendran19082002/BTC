import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/** The 4-hour trend guard and wipe-out re-entry skip cards (owner, 12 Dec 2026): off by default; figures typed in; Save. */
const api = { getTrendGuard: vi.fn(), saveTrendGuard: vi.fn(), getWipeSkip: vi.fn(), saveWipeSkip: vi.fn() };
vi.mock('@/api/desk', async (orig) => ({
  ...(await orig<typeof import('@/api/desk')>()),
  getTrendGuard: (...a: unknown[]) => api.getTrendGuard(...a), saveTrendGuard: (...a: unknown[]) => api.saveTrendGuard(...a),
  getWipeSkip: (...a: unknown[]) => api.getWipeSkip(...a), saveWipeSkip: (...a: unknown[]) => api.saveWipeSkip(...a),
}));
const { TrendGuardCard } = await import('@/components/trade/TrendGuardCard');
const { WipeSkipCard, fromDraft } = await import('@/components/trade/WipeSkipCard');
const TG = { on: false, pct: 3, minutes: 240 };
const WS = { on: false, maxOpen: 19, volRatio: 0.67, ivPts: 2.9, ivMinutes: 30, from: '07:00', to: '17:30' };

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  api.getTrendGuard.mockResolvedValue({ setting: TG, reading: { at: 1, perp: 51_600, before: 50_000, movePct: 3.2, skipCe: true, skipPe: false } });
  api.saveTrendGuard.mockImplementation(async (setting) => ({ ok: true, setting }));
  api.getWipeSkip.mockResolvedValue({ setting: WS, reading: { at: 1, ce: 12, pe: 60, volRatio: 0.55, ivUp: 1.2, inHours: true, skipCe: true, skipPe: false } });
  api.saveWipeSkip.mockImplementation(async (setting) => ({ ok: true, setting }));
});

describe('4-hour trend guard', () => {
  it('[critical] off by default, shows the move now; switched on with its figures and saved', async () => {
    render(<TrendGuardCard />);
    const sw = await screen.findByRole('switch', { name: /^4-hour trend guard/ });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByLabelText('Trend guard now')).toHaveTextContent(/\+3.20% over 4 h → no call · rule off/);
    fireEvent.click(sw);
    fireEvent.change(screen.getByLabelText('Trend move %'), { target: { value: '2.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveTrendGuard).toHaveBeenCalledWith({ on: true, pct: 2.5, minutes: 240 }));
  });

  it('[critical] From (owner, 23 Dec 2026: "3% from 11:00"): all day unless kept; a time picked is saved; before it the reading says so', async () => {
    api.getTrendGuard.mockResolvedValue({ setting: { ...TG, on: true }, reading: { at: 1, perp: 51_600, before: 50_000, movePct: 3.2, skipCe: true, skipPe: false, inHours: true } });
    const { unmount } = render(<TrendGuardCard />);
    const from = within(await screen.findByRole('group', { name: 'From' }));
    expect(from.getByRole('button', { name: 'All day' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(from.getByRole('button', { name: '11:00' }));
    expect(screen.getByText(/From 11:00: no call .* Before 11:00 every sale goes through/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveTrendGuard).toHaveBeenCalledWith({ on: true, pct: 3, minutes: 240, from: '11:00' }));
    unmount();
    api.getTrendGuard.mockResolvedValue({ setting: { ...TG, on: true, from: '11:00' }, reading: { at: 1, perp: 51_600, before: 50_000, movePct: 3.2, skipCe: true, skipPe: false, inHours: false } });
    render(<TrendGuardCard />);
    expect(await screen.findByLabelText('Trend guard now')).toHaveTextContent(/no call · before 11:00: not held back yet/);
    expect(within(screen.getByRole('group', { name: 'From' })).getByRole('button', { name: '11:00' })).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('Wipe-out re-entry skip', () => {
  it('[critical] off by default, shows each side now; switched on and saved with its figures', async () => {
    render(<WipeSkipCard />);
    const sw = await screen.findByRole('switch', { name: /^Wipe-out re-entry skip/ });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(within(document.querySelector('[data-side="CE"]') as HTMLElement).getByText('Skip')).toBeInTheDocument();
    expect(within(document.querySelector('[data-side="PE"]') as HTMLElement).getByText('Sells')).toBeInTheDocument();
    fireEvent.click(sw);
    fireEvent.change(screen.getByLabelText('Wipe open count'), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveWipeSkip).toHaveBeenCalledWith({ ...WS, on: true, maxOpen: 25 }));
  });

  it('a figure out of range is said and not sent', async () => {
    render(<WipeSkipCard />);
    fireEvent.change(await screen.findByLabelText('Wipe volume ratio'), { target: { value: '3' } });
    expect(screen.getByRole('alert')).toHaveTextContent('The quiet volume ratio is 0.05 to 1 times.');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(fromDraft({ on: true, maxOpen: '1.5', volRatio: '0.6', ivPts: '3', ivMinutes: '30', from: '07:00', to: '17:30' }).why).toMatch(/whole number/);
  });
});
