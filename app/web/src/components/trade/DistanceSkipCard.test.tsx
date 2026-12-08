import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/** The distance skip card (owner, 7 Dec 2026, "csc"): off by default; the replay's lines; each side shown now; Save. */
const getDistanceSkip = vi.fn();
const saveDistanceSkip = vi.fn();
vi.mock('@/api/desk', async (orig) => ({
  ...(await orig<typeof import('@/api/desk')>()),
  getDistanceSkip: (...a: unknown[]) => getDistanceSkip(...a),
  saveDistanceSkip: (...a: unknown[]) => saveDistanceSkip(...a),
}));
const { DistanceSkipCard } = await import('@/components/trade/DistanceSkipCard');
const OFF = {
  on: false, ref: 0.14,
  rows: [{ from: '07:00', to: '10:00', atLeast: 4 }, { from: '10:00', to: '13:00', atLeast: 3.5 }, { from: '13:00', to: '15:00', atLeast: 3 }, { from: '15:00', to: null, atLeast: 2.5 }],
};
const READING = { at: 1, ce: 2.1, pe: 3.8, row: OFF.rows[1], skipCe: false, skipPe: true };

beforeEach(() => {
  getDistanceSkip.mockReset(); saveDistanceSkip.mockReset();
  getDistanceSkip.mockResolvedValue({ setting: OFF, reading: READING });
  saveDistanceSkip.mockImplementation(async (setting) => ({ ok: true, setting }));
});

describe('Distance skip', () => {
  it('[critical] off by default, yet shows what it would do now: each side, the session\'s line, skip or sells', async () => {
    render(<DistanceSkipCard />);
    const sw = await screen.findByRole('switch', { name: /^Distance skip/ });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('Off: a sale is made however far its strike sits from BTC.')).toBeInTheDocument();
    expect(screen.getByText(/Now 10:00–13:00 · line 3.5% · rule off: shown as it would act/)).toBeInTheDocument();
    const pe = document.querySelector('[data-side="PE"]') as HTMLElement;
    const ce = document.querySelector('[data-side="CE"]') as HTMLElement;
    expect(within(pe).getByText('3.80%')).toBeInTheDocument();
    expect(within(pe).getByText('Skip (≥ 3.5%)')).toBeInTheDocument();
    expect(within(ce).getByText('Sells (< 3.5%)')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: '07:00–10:00' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('[critical] switched on: the replay\'s lines by session, said in words; a line changed in a tap; saved as one setting', async () => {
    render(<DistanceSkipCard />);
    fireEvent.click(await screen.findByRole('switch', { name: /^Distance skip/ }));
    expect(within(screen.getByRole('group', { name: '07:00–10:00' })).getByRole('button', { name: '≥ 4%' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(screen.getByRole('group', { name: '15:00–close' })).getByRole('button', { name: '≥ 2.5%' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(screen.getByRole('group', { name: '07:00–10:00' })).getByRole('button', { name: '≥ 4.3%' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText(/07:00–10:00 4%, 10:00–13:00 3.5%, 13:00–15:00 3%, 15:00–close 2.5%/)).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('group', { name: '13:00–15:00' })).getByRole('button', { name: '≥ 2.5%' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveDistanceSkip).toHaveBeenCalledWith({ ...OFF, on: true, rows: OFF.rows.map((r, i) => (i === 2 ? { ...r, atLeast: 2.5 } : r)) }));
  });

  it('no session now and no reading are said plainly; a refusal is said; several accounts point to each account\'s own tab', async () => {
    getDistanceSkip.mockResolvedValue({ setting: OFF, reading: { at: 1, ce: null, pe: null, row: null, skipCe: false, skipPe: false } });
    saveDistanceSkip.mockRejectedValue(new Error('Session 1\'s line is 0.5% to 10%.'));
    const { unmount } = render(<DistanceSkipCard />);
    expect(await screen.findByText('No session now: nothing is skipped.')).toBeInTheDocument();
    expect(screen.getAllByText('no reading')).toHaveLength(2);
    fireEvent.click(screen.getByRole('switch', { name: /^Distance skip/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('0.5% to 10%');
    unmount();
    render(<DistanceSkipCard several />);
    expect(screen.getByText(/Distance skip: set on each account's own tab/)).toBeInTheDocument();
    expect(getDistanceSkip).toHaveBeenCalledTimes(1);
  });
});
