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
  rows: [
    { from: '07:00', to: '10:00', atLeast: 4, under: null }, { from: '10:00', to: '13:00', atLeast: 3.5, under: null },
    { from: '13:00', to: '15:00', atLeast: 3, under: null }, { from: '15:00', to: null, atLeast: 2.5, under: null },
  ] as { from: string; to: string | null; atLeast: number; under: number | null }[],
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

  it('[critical] the too-close line (13 Dec 2026): Off on every session by default; picked per session; the side nearer BTC shows why it skips', async () => {
    const near = { ...OFF, on: true, rows: OFF.rows.map((r) => (r.from === '15:00' ? { ...r, under: 0.6 } : r)) };
    getDistanceSkip.mockResolvedValue({ setting: near, reading: { at: 1, ce: 0.57, pe: 0.61, row: near.rows[3], skipCe: true, skipPe: false } });
    render(<DistanceSkipCard />);
    expect(await screen.findByText(/Now 15:00–close · line 2.5% · too close under 0.6%/)).toBeInTheDocument();
    const ce = document.querySelector('[data-side="CE"]') as HTMLElement;
    const pe = document.querySelector('[data-side="PE"]') as HTMLElement;
    expect(within(ce).getByText('Skip (too close, < 0.6%)')).toBeInTheDocument();
    expect(within(pe).getByText('Sells (0.6–2.5%)')).toBeInTheDocument();
    expect(within(screen.getByRole('group', { name: '07:00–10:00 too close' })).getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(screen.getByRole('group', { name: '15:00–close too close' })).getByRole('button', { name: '< 0.6%' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/Nor while it is too close: 15:00–close under 0.6%/)).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('group', { name: '13:00–15:00 too close' })).getByRole('button', { name: '< 0.8%' }));
    fireEvent.click(within(screen.getByRole('group', { name: '15:00–close too close' })).getByRole('button', { name: 'Off' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveDistanceSkip).toHaveBeenCalledWith({ ...near, rows: near.rows.map((r) => (r.from === '13:00' ? { ...r, under: 0.8 } : r.from === '15:00' ? { ...r, under: null } : r)) }));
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
