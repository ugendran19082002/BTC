import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/** The sell burst lots card (owner, 21 Dec 2026): off by default at the tested rule; figures a tap each; Save. */
const getClusterLots = vi.fn();
const saveClusterLots = vi.fn();
vi.mock('@/api/desk', async (orig) => ({
  ...(await orig<typeof import('@/api/desk')>()),
  getClusterLots: (...a: unknown[]) => getClusterLots(...a),
  saveClusterLots: (...a: unknown[]) => saveClusterLots(...a),
}));
const { ClusterLotsCard } = await import('@/components/trade/ClusterLotsCard');
const OFF = { on: false, count: 11, minutes: 2, lots: 2, until: '13:00' };
const row = (name: string) => within(screen.getByRole('group', { name }));

beforeEach(() => {
  getClusterLots.mockReset(); saveClusterLots.mockReset();
  getClusterLots.mockResolvedValue({ setting: OFF, reading: { at: 0, inHours: true } });
  saveClusterLots.mockImplementation(async (setting) => ({ ok: true, setting }));
});

describe('Sell burst lots', () => {
  it('[critical] off by default: no figures, the tested result said, nothing saved until asked', async () => {
    render(<ClusterLotsCard />);
    expect(await screen.findByRole('switch', { name: /^Sell burst lots/ })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(/Off: every sale at its own lots/)).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Sales in a burst' })).toBeNull();
    expect(screen.getByLabelText('Sell burst lots tested')).toHaveTextContent('+₹8,872 net, ₹3,636 more loss');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('[critical] switched on at the tested rule, with the margin warning; another figure is flagged as untested; saved as one setting', async () => {
    render(<ClusterLotsCard />);
    fireEvent.click(await screen.findByRole('switch', { name: /^Sell burst lots/ }));
    expect(row('Sales in a burst').getByRole('button', { name: '11+' })).toHaveAttribute('aria-pressed', 'true');
    expect(row('Within').getByRole('button', { name: '2 min' })).toHaveAttribute('aria-pressed', 'true');
    expect(row('Lots in a burst').getByRole('button', { name: '2' })).toHaveAttribute('aria-pressed', 'true');
    expect(row('Until').getByRole('button', { name: '13:00' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('Sell burst lots margin')).toHaveTextContent('about 25% more margin');
    expect(screen.getByLabelText('Sell burst lots tested')).not.toHaveTextContent('not the tested ones');
    fireEvent.click(row('Until').getByRole('button', { name: '14:00' }));
    expect(screen.getByLabelText('Sell burst lots tested')).toHaveTextContent('These figures are not the tested ones.');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveClusterLots).toHaveBeenCalledWith({ on: true, count: 11, minutes: 2, lots: 2, until: '14:00' }));
  });

  it('a refusal is said; Cancel puts the kept setting back', async () => {
    saveClusterLots.mockRejectedValue(new Error('The lots in a burst are a whole number, 2 to 10.'));
    render(<ClusterLotsCard />);
    fireEvent.click(await screen.findByRole('switch', { name: /^Sell burst lots/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('2 to 10');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('switch', { name: /^Sell burst lots/ })).toHaveAttribute('aria-checked', 'false');
  });
});
