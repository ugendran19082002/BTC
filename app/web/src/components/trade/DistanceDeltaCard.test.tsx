import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/** The distance rule card (owner, 30 Nov 2026): off by default; the replay's numbers when switched on; a tap each; Save. */
const getDistanceDelta = vi.fn();
const saveDistanceDelta = vi.fn();
vi.mock('@/api/desk', async (orig) => ({
  ...(await orig<typeof import('@/api/desk')>()),
  getDistanceDelta: (...a: unknown[]) => getDistanceDelta(...a),
  saveDistanceDelta: (...a: unknown[]) => saveDistanceDelta(...a),
}));
const { DistanceDeltaCard } = await import('@/components/trade/DistanceDeltaCard');
const OFF = { on: false, ref: 0.14, zoneLo: 0.5, zoneHi: 0.8, near: 1.1, fall: 0.1, zoneDelta: 0.08, fallDelta: 0.1 };

beforeEach(() => {
  getDistanceDelta.mockReset(); saveDistanceDelta.mockReset();
  getDistanceDelta.mockResolvedValue({ setting: OFF });
  saveDistanceDelta.mockImplementation(async (setting) => ({ ok: true, setting }));
});

describe('Distance rule', () => {
  it('[critical] off by default: nothing to choose, nothing saved until asked', async () => {
    render(<DistanceDeltaCard />);
    const sw = await screen.findByRole('switch', { name: /^Distance rule/ });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('Off: each strategy sells its own delta at every minute.')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Zone delta' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('[critical] switched on with the replay\'s numbers, said in words; changed in a tap; saved as one setting', async () => {
    render(<DistanceDeltaCard />);
    fireEvent.click(await screen.findByRole('switch', { name: /^Distance rule/ }));
    expect(within(screen.getByRole('group', { name: 'Zone delta' })).getByRole('button', { name: '0.08' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(screen.getByRole('group', { name: 'Fall delta' })).getByRole('button', { name: '0.10' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/While it is 0.50%–0.80% away, new sales take delta 0.08; while it is under 1.10% and 0.10 closer than an hour ago, delta 0.10/)).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('group', { name: 'Zone delta' })).getByRole('button', { name: '0.09' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Fall in 1 hour' })).getByRole('button', { name: '0.12' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveDistanceDelta).toHaveBeenCalledWith({ ...OFF, on: true, fall: 0.12, zoneDelta: 0.09 }));
  });

  it('a refusal is said; several accounts point to each account\'s own tab', async () => {
    saveDistanceDelta.mockRejectedValue(new Error('The zone\'s delta is 0.02 to 0.5.'));
    const { unmount } = render(<DistanceDeltaCard />);
    fireEvent.click(await screen.findByRole('switch', { name: /^Distance rule/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('0.02 to 0.5');
    unmount();
    render(<DistanceDeltaCard several />);
    expect(screen.getByText(/set on each account's own tab/)).toBeInTheDocument();
    expect(getDistanceDelta).toHaveBeenCalledTimes(1);
  });
});
