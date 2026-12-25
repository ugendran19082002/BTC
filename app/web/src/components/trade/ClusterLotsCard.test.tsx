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
const WEEK = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const OFF = { on: false, count: 11, minutes: 2, lots: 2, until: '13:00', days: WEEK };
const row = (name: string) => within(screen.getByRole('group', { name }));

beforeEach(() => {
  getClusterLots.mockReset(); saveClusterLots.mockReset();
  getClusterLots.mockResolvedValue({ setting: OFF, reading: { at: 0, inHours: true, day: 'mon', dayOn: true } });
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
    await waitFor(() => expect(saveClusterLots).toHaveBeenCalledWith({ on: true, count: 11, minutes: 2, lots: 2, until: '14:00', days: WEEK }));
  });

  it('[critical] the afternoon window (owner, 22 Dec 2026: "afternoon ku high and medium venum"): off unless kept; on at the tested 14:00 to 16:15; times a tap each; saved with the rule', async () => {
    getClusterLots.mockResolvedValue({ setting: { ...OFF, on: true }, reading: { at: 0, inHours: true, day: 'mon', dayOn: true } });
    render(<ClusterLotsCard />);
    const pm = await screen.findByRole('switch', { name: /^Afternoon window/ });
    expect(pm).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByRole('group', { name: 'From' })).toBeNull();
    fireEvent.click(pm);
    expect(row('From').getByRole('button', { name: '14:00' })).toHaveAttribute('aria-pressed', 'true');
    expect(row('To').getByRole('button', { name: '16:15' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/before 13:00, on every day, is sold at 2 lots; from 14:00 to 16:15, the 11th or later within 2 min at 2 lots/)).toBeInTheDocument();
    fireEvent.click(row('Afternoon sales').getByRole('button', { name: '20+' }));
    fireEvent.click(row('To').getByRole('button', { name: '16:00' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveClusterLots).toHaveBeenCalledWith({ on: true, count: 11, minutes: 2, lots: 2, until: '13:00', days: WEEK, pm: { from: '14:00', until: '16:00', count: 20, minutes: 2, lots: 2 } }));
  });

  it('[critical] the strong burst (owner, 25 Dec 2026: "yes build version A"): off unless kept; on at the tested 11 in 2 min, one lot above the morning\'s; saved with the rule; off saved as none', async () => {
    const ON3 = { on: true, count: 25, minutes: 15, lots: 3, until: '13:00', days: WEEK };
    getClusterLots.mockResolvedValue({ setting: ON3, reading: { at: 0, inHours: true, day: 'mon', dayOn: true } });
    const { unmount } = render(<ClusterLotsCard />);
    const sw = await screen.findByRole('switch', { name: /^Strong burst \(morning\)/ });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByRole('group', { name: 'Strong sales' })).toBeNull();
    expect(screen.getByLabelText('Sell burst lots tested')).toHaveTextContent('+₹36,065 net, ₹2,558 more loss');
    fireEvent.click(sw);
    expect(row('Strong sales').getByRole('button', { name: '11+' })).toHaveAttribute('aria-pressed', 'true');
    expect(row('Strong within').getByRole('button', { name: '2 min' })).toHaveAttribute('aria-pressed', 'true');
    expect(row('Strong lots').getByRole('button', { name: '4' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveClusterLots).toHaveBeenCalledWith({ ...ON3, strong: { count: 11, minutes: 2, lots: 4 } }));
    unmount(); saveClusterLots.mockClear();
    getClusterLots.mockResolvedValue({ setting: { ...ON3, strong: { count: 11, minutes: 2, lots: 4 } }, reading: { at: 0, inHours: true, day: 'mon', dayOn: true } });
    render(<ClusterLotsCard />);
    const kept = await screen.findByRole('switch', { name: /^Strong burst \(morning\)/ });
    expect(kept).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(kept);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveClusterLots).toHaveBeenCalledWith({ ...ON3, strong: null }));
  });

  it('a kept afternoon window shows on; switched off it is saved as none', async () => {
    getClusterLots.mockResolvedValue({ setting: { ...OFF, on: true, pm: { from: '14:00', until: '16:15', count: 11, minutes: 2, lots: 2 } }, reading: { at: 0, inHours: true, day: 'mon', dayOn: true } });
    render(<ClusterLotsCard />);
    const pm = await screen.findByRole('switch', { name: /^Afternoon window/ });
    expect(pm).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    fireEvent.click(pm);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveClusterLots).toHaveBeenCalledWith({ on: true, count: 11, minutes: 2, lots: 2, until: '13:00', days: WEEK, pm: null }));
  });

  it('[critical] days (owner, 21 Dec 2026: "days select"): all seven on by default; a tap takes one off, the last cannot go; quick picks; saved in week order', async () => {
    render(<ClusterLotsCard />);
    fireEvent.click(await screen.findByRole('switch', { name: /^Sell burst lots/ }));
    for (const d of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']) expect(row('Days').getByRole('button', { name: d })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/on every day, is sold at 2 lots/)).toBeInTheDocument();
    fireEvent.click(row('Quick days').getByRole('button', { name: 'Mon–Fri' }));
    expect(row('Days').getByRole('button', { name: 'Saturday' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText(/on Monday to Friday/)).toBeInTheDocument();
    expect(screen.getByLabelText('Sell burst lots tested')).toHaveTextContent('These figures are not the tested ones.');
    for (const d of ['Tuesday', 'Wednesday', 'Thursday', 'Monday']) fireEvent.click(row('Days').getByRole('button', { name: d }));
    expect(screen.getByText(/on Friday only/)).toBeInTheDocument();
    fireEvent.click(row('Days').getByRole('button', { name: 'Friday' }));
    expect(row('Days').getByRole('button', { name: 'Friday' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(row('Days').getByRole('button', { name: 'Sunday' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveClusterLots).toHaveBeenCalledWith({ on: true, count: 11, minutes: 2, lots: 2, until: '13:00', days: ['sun', 'fri'] }));
  });

  it('[critical] Custom (owner, 22 Dec 2026: "custom add"): any count, minutes and lots in the server\'s range; a kept custom figure shows as Custom', async () => {
    render(<ClusterLotsCard />);
    fireEvent.click(await screen.findByRole('switch', { name: /^Sell burst lots/ }));
    fireEvent.click(row('Sales in a burst').getByRole('button', { name: 'Custom' }));
    const count = screen.getByRole('textbox', { name: 'Sales in a burst, custom' });
    fireEvent.change(count, { target: { value: '201' } }); fireEvent.keyDown(count, { key: 'Enter' });
    expect(screen.getByRole('alert')).toHaveTextContent('A whole number from 2 to 200 sales.');
    fireEvent.change(count, { target: { value: '27' } }); fireEvent.keyDown(count, { key: 'Enter' });
    expect(row('Sales in a burst').getByRole('button', { name: 'Custom · 27+' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(row('Within').getByRole('button', { name: 'Custom' }));
    const mins = screen.getByRole('textbox', { name: 'Within, custom' });
    fireEvent.change(mins, { target: { value: '10' } }); fireEvent.keyDown(mins, { key: 'Enter' });
    fireEvent.click(row('Lots in a burst').getByRole('button', { name: 'Custom' }));
    const lots = screen.getByRole('textbox', { name: 'Lots in a burst, custom' });
    fireEvent.change(lots, { target: { value: '4' } }); fireEvent.keyDown(lots, { key: 'Enter' });
    expect(row('Lots in a burst').getByRole('button', { name: 'Custom · 4' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/27th or later on the same side .* within 10 min/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveClusterLots).toHaveBeenCalledWith({ ...OFF, on: true, count: 27, minutes: 10, lots: 4 }));
  });

  it('a kept custom figure opens as Custom', async () => {
    getClusterLots.mockResolvedValue({ setting: { ...OFF, on: true, count: 25, minutes: 10 }, reading: { at: 0, inHours: true, day: 'mon', dayOn: true } });
    render(<ClusterLotsCard />);
    expect(await screen.findByRole('button', { name: 'Custom · 25+' })).toHaveAttribute('aria-pressed', 'true');
    expect(row('Within').getByRole('button', { name: 'Custom · 10 min' })).toHaveAttribute('aria-pressed', 'true');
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
