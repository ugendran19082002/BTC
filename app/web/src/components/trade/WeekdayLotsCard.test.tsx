import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/** The weekday lots card (owner, 21 Dec 2026): off by default; each day its own lots, a tap each; Save. */
const getWeekdayLots = vi.fn();
const saveWeekdayLots = vi.fn();
vi.mock('@/api/desk', async (orig) => ({
  ...(await orig<typeof import('@/api/desk')>()),
  getWeekdayLots: (...a: unknown[]) => getWeekdayLots(...a),
  saveWeekdayLots: (...a: unknown[]) => saveWeekdayLots(...a),
}));
const { WeekdayLotsCard, mostTimes } = await import('@/components/trade/WeekdayLotsCard');
const OFF = { on: false, mon: 1, tue: 1, wed: 1, thu: 1, fri: 1, sat: 1, sun: 1 };
const MONDAY = { at: 0, day: 'mon', lots: null, own: 1 };
const day = (name: string) => within(screen.getByRole('group', { name }));

beforeEach(() => {
  getWeekdayLots.mockReset(); saveWeekdayLots.mockReset();
  getWeekdayLots.mockResolvedValue({ setting: OFF, reading: MONDAY });
  saveWeekdayLots.mockImplementation(async (setting) => ({ ok: true, setting }));
});

describe('Weekday lots', () => {
  it('[critical] off by default: no day to choose, nothing saved until asked', async () => {
    render(<WeekdayLotsCard />);
    expect(await screen.findByRole('switch', { name: /^Weekday lots/ })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(/Off: every day sells each strategy's own lots/)).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Monday' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.getByLabelText('Weekday lots now')).toHaveTextContent("Now Monday: each strategy's own lots (1) a sale.");
  });

  it('[critical] switched on, every day is at one lot until another is tapped; saved as one setting', async () => {
    render(<WeekdayLotsCard />);
    fireEvent.click(await screen.findByRole('switch', { name: /^Weekday lots/ }));
    for (const d of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']) expect(day(d).getByRole('button', { name: '1' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByLabelText('Weekday lots margin')).toBeNull();
    fireEvent.click(day('Monday').getByRole('button', { name: '2' }));
    fireEvent.click(day('Sunday').getByRole('button', { name: 'Own' }));
    // Twice the lots: twice the margin and the loss, said beside the figures.
    expect(screen.getByLabelText('Weekday lots margin')).toHaveTextContent('about 2× the margin, and wins or loses about 2× as much');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveWeekdayLots).toHaveBeenCalledWith({ ...OFF, on: true, mon: 2, sun: null }));
  });

  it('the day\'s lots now are said; Cancel puts back what is kept; off again is saved', async () => {
    getWeekdayLots.mockResolvedValue({ setting: { ...OFF, on: true, mon: 2 }, reading: { ...MONDAY, lots: 2 } });
    render(<WeekdayLotsCard />);
    const sw = await screen.findByRole('switch', { name: /^Weekday lots/ });
    expect(screen.getByLabelText('Weekday lots now')).toHaveTextContent('Now Monday: 2 lots a sale.');
    fireEvent.click(day('Monday').getByRole('button', { name: 'Own' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(day('Monday').getByRole('button', { name: '2' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(sw);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveWeekdayLots).toHaveBeenCalledWith({ ...OFF, on: false, mon: 2 }));
  });

  it('a kept value off the chips is shown; a refusal is said; several accounts point to each account\'s own tab', async () => {
    getWeekdayLots.mockResolvedValue({ setting: { ...OFF, on: true, tue: 8 }, reading: MONDAY });
    saveWeekdayLots.mockRejectedValue(new Error("Monday's lots are a whole number, 1 to 10"));
    const { unmount } = render(<WeekdayLotsCard />);
    await screen.findByRole('switch', { name: /^Weekday lots/ });
    expect(day('Tuesday').getByRole('button', { name: '8' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(day('Monday').getByRole('button', { name: '3' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('1 to 10');
    unmount();
    render(<WeekdayLotsCard several />);
    expect(screen.getByText(/set on each account's own tab/)).toBeInTheDocument();
  });

  it('the margin line only where a day has more than the strategies\' own', () => {
    expect(mostTimes({ ...OFF, on: true, mon: 1 } as never, 1)).toBeNull();
    expect(mostTimes({ ...OFF, on: true, mon: 3, tue: 2 } as never, 2)).toBe(1.5);
    expect(mostTimes({ ...OFF, on: false, mon: 3 } as never, 1)).toBeNull();
    expect(mostTimes({ ...OFF, on: true, mon: 3 } as never, null)).toBeNull();
  });
});
