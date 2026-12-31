import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/** Leverage by option price (owner, 17 Dec 2026): off by default with the owner's rows; each account's own; Save. */
const getLeveragePrice = vi.fn();
const saveLeveragePrice = vi.fn();
vi.mock('@/api/desk', async (orig) => ({
  ...(await orig<typeof import('@/api/desk')>()),
  getLeveragePrice: (...a: unknown[]) => getLeveragePrice(...a), saveLeveragePrice: (...a: unknown[]) => saveLeveragePrice(...a),
}));
const { LeveragePriceCard, fromLeverageDraft, marginPerLot, stopRoom } = await import('@/components/strategy/LeveragePrice');
const ROWS = [{ from: 150, leverage: 25 }, { from: 130, leverage: 50 }, { from: 110, leverage: 75 }, { from: 50, leverage: 100 }, { from: 40, leverage: 150 }, { from: 30, leverage: 175 }];
const OFF = { on: false, rows: ROWS, below: 200 };
const view = (over = {}) => ({
  setting: OFF, usdInr: 85, reading: { at: 1, spot: 45_000, freeUsd: 100, held: [{ leverage: 200, trades: 91 }] },
  accounts: [{ id: 1, on: true }, { id: 2, on: false }], ...over,
});

beforeEach(() => {
  getLeveragePrice.mockReset(); saveLeveragePrice.mockReset();
  getLeveragePrice.mockResolvedValue(view());
  saveLeveragePrice.mockImplementation(async (setting) => ({ ok: true, setting }));
});

describe('Leverage by option price', () => {
  it('[critical] off by default with the owner\'s rows, each with its margin and stop room; switched on and saved', async () => {
    render(<LeveragePriceCard />);
    const sw = await screen.findByRole('switch', { name: /^Leverage by option price/ });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(/Off: every sale goes out at 200×/)).toBeInTheDocument();
    expect(ROWS.map((_, i) => [(screen.getByLabelText(`Row ${i + 1} price from`) as HTMLInputElement).value, (screen.getByLabelText(`Row ${i + 1} leverage`) as HTMLInputElement).value]))
      .toEqual(ROWS.map((r) => [String(r.from), String(r.leverage)]));
    expect(screen.getByLabelText('Cheaper leverage')).toHaveValue(200);
    // 45,000 x 0.001 / 25 = $1.80 = ₹153 a lot; the stop at most 0.9 x 45,000 x 0.5 / 25 = $810 over.
    const first = within(screen.getByRole('table', { name: 'Leverage rows' })).getAllByRole('row')[1]!;
    expect(first).toHaveTextContent(/₹153/); expect(first).toHaveTextContent('+$810');
    expect(screen.getByText(/Open now: 91 at 200×/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    fireEvent.click(sw);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveLeveragePrice).toHaveBeenCalledWith({ ...OFF, on: true }));
  });

  it('[critical] "each sale at its own price": off by default, switched on and sent as follow; read back on', async () => {
    render(<LeveragePriceCard />);
    const sw = await screen.findByRole('switch', { name: /^Each sale at its own price/ });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(/a contract already sold on keeps its leverage, as before/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: /^Leverage by option price/ }));
    fireEvent.click(sw);
    expect(screen.getByText(/the contract follows/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveLeveragePrice).toHaveBeenCalledWith({ ...OFF, on: true, follow: true }));
    expect(fromLeverageDraft({ on: true, rows: [{ from: '50', leverage: '100' }], below: '200', follow: false }).setting).toEqual({ on: true, rows: [{ from: 50, leverage: 100 }], below: 200 });
  });

  it('a row added, changed and taken off; a figure that will not read is said and not sent', async () => {
    render(<LeveragePriceCard />);
    fireEvent.click(await screen.findByRole('button', { name: '+ Add row' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Row 7: the option price is $1 to $5,000.');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Row 7 price from'), { target: { value: '80' } });
    fireEvent.change(screen.getByLabelText('Row 7 leverage'), { target: { value: '90' } });
    fireEvent.click(screen.getByRole('button', { name: 'Remove row 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    // Kept the dearest first.
    await waitFor(() => expect(saveLeveragePrice).toHaveBeenCalledWith({ on: false, below: 200, rows: [ROWS[1], ROWS[2], { from: 80, leverage: 90 }, ROWS[3], ROWS[4], ROWS[5]] }));
    expect(fromLeverageDraft({ on: true, rows: [{ from: '50', leverage: '250' }], below: '200' }).why).toMatch(/Row 1: the leverage is a whole number, 1 to 200/);
    expect(fromLeverageDraft({ on: true, rows: [{ from: '50', leverage: '100' }, { from: '50', leverage: '75' }], below: '200' }).why).toMatch(/same price/);
    expect(fromLeverageDraft({ on: true, rows: [{ from: '50', leverage: '100' }], below: '' }).why).toMatch(/cheaper/);
  });

  it('the server\'s refusal is shown; Cancel puts the kept rows back', async () => {
    saveLeveragePrice.mockRejectedValue(new Error('Two rows start at the same price.'));
    render(<LeveragePriceCard />);
    fireEvent.change(await screen.findByLabelText('Row 2 leverage'), { target: { value: '60' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Two rows start at the same price.');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByLabelText('Row 2 leverage')).toHaveValue(50);
  });

  it('[critical] on all accounts: which have it on, by name, and nothing to change there', async () => {
    render(<LeveragePriceCard several accounts={[{ id: 1, name: 'High' }, { id: 2, name: 'Medium' }]} />);
    const list = await screen.findByRole('list', { name: 'Leverage by price, each account' });
    expect(within(list).getAllByRole('listitem').map((x) => x.textContent)).toEqual(['HighOn: by price', 'MediumOff: 200×']);
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('a server from before it says so; the figures are the server\'s own', async () => {
    getLeveragePrice.mockResolvedValue({});
    render(<LeveragePriceCard />);
    expect(await screen.findByText('Leverage by price: not on this server yet.')).toBeInTheDocument();
    expect(marginPerLot(45_000, 200)).toBeCloseTo(0.225); expect(stopRoom(45_000, 200)).toBe(101);
  });
});
