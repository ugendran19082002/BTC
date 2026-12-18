import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

/** Stops closed together in a spike (owner, 18 Dec 2026): off by default; from how many trades typed in; Save. */
const api = { get: vi.fn(), save: vi.fn() };
vi.mock('@/api/desk', async (orig) => ({
  ...(await orig<typeof import('@/api/desk')>()),
  getCloseTogether: (...a: unknown[]) => api.get(...a), saveCloseTogether: (...a: unknown[]) => api.save(...a),
}));
const { CloseTogetherCard } = await import('@/components/trade/CloseTogetherCard');

beforeEach(() => {
  api.get.mockReset().mockResolvedValue({ setting: { on: false, min: 3 } });
  api.save.mockReset().mockImplementation(async (setting) => ({ ok: true, setting }));
});

it('[critical] off by default; switched on from its number of trades, and saved', async () => {
  render(<CloseTogetherCard />);
  const sw = await screen.findByRole('switch', { name: /^Close stops together/ });
  expect(sw).toHaveAttribute('aria-checked', 'false');
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  fireEvent.click(sw);
  fireEvent.change(screen.getByLabelText('Close together from'), { target: { value: '5' } });
  expect(screen.getByText(/close 5 or more trades of one contract, it sends one order/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(api.save).toHaveBeenCalledWith({ on: true, min: 5 }));
});

it('a number out of range is said and not sent; a refusal from the desk is shown', async () => {
  render(<CloseTogetherCard />);
  const n = await screen.findByLabelText('Close together from');
  fireEvent.change(n, { target: { value: '1' } });
  expect(screen.getByRole('alert')).toHaveTextContent('2 to 50');
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  api.save.mockRejectedValue(new Error('not now'));
  fireEvent.change(n, { target: { value: '4' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText('not now')).toBeInTheDocument();
});

it('on "All accounts" it says where it is set, and asks nothing', () => {
  render(<CloseTogetherCard several />);
  expect(screen.getByText(/set on each account's own tab/)).toBeInTheDocument();
  expect(api.get).not.toHaveBeenCalled();
});
