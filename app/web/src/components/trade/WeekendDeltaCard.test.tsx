import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/** The weekend delta card (owner, 14 Dec 2026): off by default; morning and afternoon, a tap each; Save. */
const getWeekendDelta = vi.fn();
const saveWeekendDelta = vi.fn();
vi.mock('@/api/desk', async (orig) => ({
  ...(await orig<typeof import('@/api/desk')>()),
  getWeekendDelta: (...a: unknown[]) => getWeekendDelta(...a),
  saveWeekendDelta: (...a: unknown[]) => saveWeekendDelta(...a),
}));
const { WeekendDeltaCard } = await import('@/components/trade/WeekendDeltaCard');
const OFF = { on: false, am: 0.09, pm: 0.09 };
const WEEKDAY = { at: 0, weekend: false, delta: null, part: null };

beforeEach(() => {
  getWeekendDelta.mockReset(); saveWeekendDelta.mockReset();
  getWeekendDelta.mockResolvedValue({ setting: OFF, reading: WEEKDAY });
  saveWeekendDelta.mockImplementation(async (setting) => ({ ok: true, setting }));
});

describe('Weekend delta', () => {
  it('[critical] off by default: nothing to choose, nothing saved until asked', async () => {
    render(<WeekendDeltaCard />);
    expect(await screen.findByRole('switch', { name: /^Weekend delta/ })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(/Off: weekends sell each strategy's own delta/)).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Morning (to 13:00)' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('[critical] switched on at 0.09 and 0.09, each changed in a tap, saved as one setting', async () => {
    render(<WeekendDeltaCard />);
    fireEvent.click(await screen.findByRole('switch', { name: /^Weekend delta/ }));
    const am = within(screen.getByRole('group', { name: 'Morning (to 13:00)' })), pm = within(screen.getByRole('group', { name: 'Afternoon (13:00 on)' }));
    expect(am.getByRole('button', { name: '0.09' })).toHaveAttribute('aria-pressed', 'true');
    expect(pm.getByRole('button', { name: '0.09' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(am.getByRole('button', { name: '0.10' }));
    fireEvent.click(pm.getByRole('button', { name: '0.08' }));
    expect(screen.getByText(/take delta 0.10 until 13:00 and 0.08 from 13:00/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveWeekendDelta).toHaveBeenCalledWith({ on: true, am: 0.1, pm: 0.08 }));
  });

  it('[critical] switched off and saved; Cancel puts back what is kept', async () => {
    getWeekendDelta.mockResolvedValue({ setting: { ...OFF, on: true }, reading: { at: 0, weekend: true, delta: 0.09, part: 'am' } });
    render(<WeekendDeltaCard />);
    const sw = await screen.findByRole('switch', { name: /^Weekend delta/ });
    expect(screen.getByLabelText('Weekend delta now')).toHaveTextContent('Now: weekend morning, delta 0.09.');
    fireEvent.click(sw);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(sw).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(sw);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveWeekendDelta).toHaveBeenCalledWith({ on: false, am: 0.09, pm: 0.09 }));
  });

  it('a kept value off the chips is shown; a refusal is said; several accounts point to each account\'s own tab', async () => {
    getWeekendDelta.mockResolvedValue({ setting: { on: true, am: 0.095, pm: 0.09 }, reading: WEEKDAY });
    saveWeekendDelta.mockRejectedValue(new Error('The afternoon delta is 0.03 to 0.15.'));
    const { unmount } = render(<WeekendDeltaCard />);
    await screen.findByRole('switch', { name: /^Weekend delta/ });
    expect(within(screen.getByRole('group', { name: 'Morning (to 13:00)' })).getAllByRole('button')).toHaveLength(7);
    fireEvent.click(within(screen.getByRole('group', { name: 'Afternoon (13:00 on)' })).getByRole('button', { name: '0.08' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('0.03 to 0.15');
    unmount();
    render(<WeekendDeltaCard several />);
    expect(screen.getByText(/set on each account's own tab/)).toBeInTheDocument();
  });
});
