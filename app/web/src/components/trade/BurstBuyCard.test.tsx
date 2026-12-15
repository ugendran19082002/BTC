import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/** The burst buy card (owner, 15 Dec 2026): off by default, paper only, every figure typed in, Save; the hits now and the day's buys. */
const getBurstBuy = vi.fn();
const saveBurstBuy = vi.fn();
vi.mock('@/api/desk', async (orig) => ({
  ...(await orig<typeof import('@/api/desk')>()),
  getBurstBuy: (...a: unknown[]) => getBurstBuy(...a),
  saveBurstBuy: (...a: unknown[]) => saveBurstBuy(...a),
}));
const { BurstBuyCard, fromDraft } = await import('@/components/trade/BurstBuyCard');

const OFF = { on: false, mode: 'paper' as const, hits: 125, windowMin: 3, rearmMin: 30, flowMax: 2, delta: 0.6, lots: 100, targetPct: 100, stopPct: 50, holdMin: 120, lastEntry: '17:20' };
const T = Date.parse('2026-12-15T10:03:00+05:30');
const row = (x: object) => ({
  id: 1, account: 1, mode: 'paper', side: 'CE', triggerAt: T - 30_000, hits: 131, flow: 0.4, status: 'closed', skipWhy: null, symbol: 'C-BTC-45000-151226', strike: 45_000, delta: 0.61, lots: 100,
  entryAt: T, entry: 100, exitAt: T + 600_000, exit: 201, exitWhy: 'target', grossInr: 858.5, chargesInr: 60, netInr: 798.5, ...x,
});
const view = (setting = OFF, buys: object[] = []) => ({
  setting, reading: { at: T, watching: true, hits: { CE: 12, PE: 3 }, lastTrigger: { CE: T - 30_000, PE: null } }, days: 1, buys,
  totals: { bought: 1, open: 0, skipped: buys.length - 1, closed: 1, wins: 1, net: 798.5, openNet: 0 },
});

beforeEach(() => {
  getBurstBuy.mockReset(); saveBurstBuy.mockReset();
  getBurstBuy.mockResolvedValue(view());
  saveBurstBuy.mockImplementation(async (setting) => ({ ok: true, setting }));
});

describe('Burst buy', () => {
  it('[critical] off by default, labelled paper, no figures until on; the hits now still shown', async () => {
    render(<BurstBuyCard />);
    const sw = await screen.findByRole('switch', { name: /^Burst buy \(paper\)/ });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('Off: nothing is bought or written down.')).toBeInTheDocument();
    expect(screen.getByText(/No order is sent to Delta/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Burst buy hits')).toBeNull();
    expect(screen.getByLabelText('Burst buy now')).toHaveTextContent('Hits in the last 3 min: CE 12/125 (last 10:02) · PE 3/125 · rule off');
    expect(screen.getByText('No trigger today.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('[critical] switched on: the rule in words, every figure, Save sends paper mode; blanks are "off" and "to the end"', async () => {
    render(<BurstBuyCard />);
    fireEvent.click(await screen.findByRole('switch', { name: /^Burst buy/ }));
    expect(screen.getByText(/When 125 of the desk's sales on one side are stopped out or BTC-move exited within 3 min and the flow is calm \(under 2\), buy that side: 100 lots at delta 0.6/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Burst buy flow under'), { target: { value: '0.6' } });
    fireEvent.change(screen.getByLabelText('Burst buy hold min'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveBurstBuy).toHaveBeenCalledWith({ ...OFF, on: true, flowMax: 0.6, holdMin: null }));
  });

  it('a figure that will not read: said, and Save held', async () => {
    render(<BurstBuyCard />);
    fireEvent.click(await screen.findByRole('switch', { name: /^Burst buy/ }));
    fireEvent.change(screen.getByLabelText('Burst buy stop %'), { target: { value: '100' } });
    expect(screen.getByRole('alert')).toHaveTextContent('The stop is 5% to 95% under the price bought.');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('switch', { name: /^Burst buy/ })).toHaveAttribute('aria-checked', 'false');
  });

  it('[critical] the day\'s buys: bought, sold, out by, net; a skipped trigger with why; totals', async () => {
    getBurstBuy.mockResolvedValue(view({ ...OFF, on: true }, [row({}), row({ id: 2, side: 'PE', status: 'skipped', skipWhy: 'flow rising 2.40, not under 2', flow: 2.4, strike: null, entry: null })]));
    render(<BurstBuyCard />);
    const table = await screen.findByRole('table', { name: 'Burst buys' });
    const [, first, second] = within(table).getAllByRole('row');
    expect(first).toHaveTextContent(/10:02\s*CE\s*131\s*0\.40\s*45,000 Δ0\.61\s*100\.0 10:03\s*201\.0 10:13\s*Target\s*\+₹799/);
    expect(second).toHaveTextContent('Skipped: flow rising 2.40, not under 2');
    expect(screen.getByLabelText('Burst buy totals')).toHaveTextContent('1 bought · 1 closed (1 won) · 0 open · 1 skipped · net +₹799');
  });

  it('the range: 7 days asked for', async () => {
    render(<BurstBuyCard />);
    fireEvent.click(await screen.findByRole('button', { name: '7 days' }));
    await waitFor(() => expect(getBurstBuy).toHaveBeenLastCalledWith(7));
  });

  it('all accounts shown together: set on each account\'s own tab, nothing read', () => {
    render(<BurstBuyCard several />);
    expect(screen.getByText("Burst buy: set on each account's own tab.")).toBeInTheDocument();
    expect(getBurstBuy).not.toHaveBeenCalled();
  });

  it('fromDraft: blank flow and hold read as off / to the end; bad delta refused', () => {
    const d = { on: true, hits: '125', windowMin: '3', rearmMin: '30', flowMax: '', delta: '0.6', lots: '100', targetPct: '100', stopPct: '50', holdMin: '', lastEntry: '17:20' };
    expect(fromDraft(d).setting).toMatchObject({ flowMax: null, holdMin: null, mode: 'paper' });
    expect(fromDraft({ ...d, delta: '1.2' }).why).toBe('The delta is 0.10 to 0.95.');
  });
});
