import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/** The Lots menu (owner, 21 Dec 2026): what each account needs at the lots chosen, and whether its wallet holds it. */
const getLots = vi.fn();
vi.mock('@/api/lots', () => ({ getLots: (...a: unknown[]) => getLots(...a) }));
const { LotsScreen, dayWord } = await import('@/components/lots/LotsScreen');
const NAMES = [{ id: 1, name: 'High' }, { id: 2, name: 'Medium' }];
const day = (d: string, net: number, peak: number) => ({ day: d, trades: 5, lots: 1, net1Usd: net, peak1Usd: peak, peakAt: Date.parse(`${d}T12:01:00+05:30`), peakOpen: 5 });
const steps = [{ from: null, leverage: 200, usd: 0.2 }, { from: 40, leverage: 175, usd: 0.25 }];
// USD at 100 rupees, so every figure can be read off: High 300, Medium 150.
const view = (over: object = {}) => ({
  at: 1, usdInr: 100, spot: 45_900, from: '2026-11-22', to: '2026-12-21', days: 30,
  accounts: [
    { id: 1, wallet: { totalUsd: 300, freeUsd: 200, usedUsd: 100 }, open: { sales: 400, lots: 400 }, lotsNow: 1, perLot: steps, days: [day('2026-12-16', -20, 60), day('2026-12-17', 15, 50), day('2026-12-19', 5, 100)] },
    { id: 2, wallet: { totalUsd: 150, freeUsd: 50, usedUsd: 100 }, open: { sales: 380, lots: 380 }, lotsNow: 1, perLot: steps, days: [day('2026-12-16', -30, 60), day('2026-12-17', 10, 50), day('2026-12-18', 5, 90)] },
  ],
  ...over,
});
const rowOf = (table: string, name: string) => within(screen.getByRole('table', { name: table })).getByRole('row', { name: new RegExp(`^${name}`) });

beforeEach(() => { localStorage.clear(); getLots.mockReset(); getLots.mockResolvedValue(view()); });

describe('the Lots menu', () => {
  it('[critical] at 2 lots: the margin and the loss twice over, the money short, and the answer in a sentence', async () => {
    render(<LotsScreen accounts={NAMES} />);
    const answer = await screen.findByRole('status', { name: 'The answer' });
    // High: 2 × 100 margin + 2 × 20 loss = 240 of 300. Medium: 2 × 90 = 180 of 150.
    expect(answer).toHaveTextContent('At 2 lots a sale:');
    expect(answer).toHaveTextContent('Fits: High, even after the 10 biggest loss days.');
    expect(answer).toHaveTextContent('Does not fit: Medium.');
    expect(answer).toHaveTextContent('add ₹9,000 in all');
    const high = rowOf('At the lots chosen', 'High'), medium = rowOf('At the lots chosen', 'Medium');
    expect(high).toHaveTextContent('₹20,000');
    expect(high).toHaveTextContent('Sat 19 Dec');
    expect(high).toHaveTextContent('33% buffer');
    expect(high).toHaveTextContent('₹24,000');
    expect(medium).toHaveTextContent('short ₹3,000');
    expect(medium).toHaveTextContent('add ₹9,000');
    expect(rowOf('At the lots chosen', 'All 2')).toHaveTextContent('Add ₹9,000');
  });

  it('[critical] at 1 lot both fit; the count of loss days and which ones change the sum', async () => {
    render(<LotsScreen accounts={NAMES} />);
    fireEvent.click(within(await screen.findByRole('radiogroup', { name: 'Lots a sale' })).getByRole('radio', { name: '1' }));
    expect(await screen.findByRole('status', { name: 'The answer' })).toHaveTextContent('Fits: High, Medium');
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Loss days to survive' })).getByRole('radio', { name: '5' }));
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Which loss days' })).getByRole('radio', { name: 'Latest' }));
    expect(screen.getByRole('status', { name: 'The answer' })).toHaveTextContent('after the 5 latest loss days');
  });

  it('what there is now: the wallet, in use, free and its share, one lot\'s margin, the room for more', async () => {
    render(<LotsScreen accounts={NAMES} />);
    await screen.findByRole('table', { name: 'Now' });
    const high = rowOf('Now', 'High');
    for (const t of ['₹30,000', '₹10,000', '33%', '₹20,000', '67%', '400 sales', '₹25.00', 'about 800 lots']) expect(high).toHaveTextContent(t);
    expect(within(screen.getByRole('table', { name: 'Margin by option price' })).getAllByRole('row').map((r) => r.textContent)).toEqual(['Option priceLeverage1 lot2 lots', 'Under $40200×₹20.00₹40.00', '$40 or more175×₹25.00₹50.00']);
  });

  it('[critical] the loss days added up one by one, all together or one account\'s, with the wallet left', async () => {
    render(<LotsScreen accounts={NAMES} />);
    await screen.findByRole('table', { name: 'Loss days' });
    // Both on 16 Dec: 50 at 1 lot, 100 at 2; the wallets together 450.
    expect(rowOf('Loss days', '1. Wed 16 Dec')).toHaveTextContent('₹10,000');
    expect(rowOf('Loss days', '1. Wed 16 Dec')).toHaveTextContent('₹35,000');
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Whose loss days' })).getByRole('radio', { name: 'Medium' }));
    expect(rowOf('Loss days', '1. Wed 16 Dec')).toHaveTextContent('₹9,000');
  });

  it('[critical] another range is read again, and the last one\'s figures are gone until it is', async () => {
    render(<LotsScreen accounts={NAMES} />);
    await screen.findByRole('table', { name: 'Now' });
    expect(getLots).toHaveBeenLastCalledWith(30);
    getLots.mockReturnValue(new Promise(() => undefined));
    fireEvent.click(screen.getByRole('radio', { name: '60 days' }));
    await waitFor(() => expect(getLots).toHaveBeenLastCalledWith(60));
    expect(screen.queryByRole('table', { name: 'Now' })).toBeNull();
    expect(screen.getByText(/Reading the wallets/)).toBeInTheDocument();
  });

  it('a wallet not read, no days, and a failed read are said, never shown as zero', async () => {
    getLots.mockResolvedValue(view({ accounts: [{ ...view().accounts[0], wallet: null }, { ...view().accounts[1], days: [] }] }));
    const { unmount } = render(<LotsScreen accounts={NAMES} />);
    expect(await screen.findByRole('status', { name: 'The answer' })).toHaveTextContent('Not known yet: High, Medium');
    expect(rowOf('Now', 'High')).toHaveTextContent('not read yet');
    expect(rowOf('At the lots chosen', 'Medium')).toHaveTextContent('none');
    unmount();
    getLots.mockRejectedValue(new Error('no answer'));
    render(<LotsScreen accounts={NAMES} />);
    expect(await screen.findByText('Lots: no answer')).toBeInTheDocument();
  });

  it('[critical] the choices are kept: the same after leaving and coming back, and read again with them', async () => {
    const first = render(<LotsScreen accounts={NAMES} />);
    const press = async (group: string, name: string) => fireEvent.click(within(await screen.findByRole('radiogroup', { name: group })).getByRole('radio', { name }));
    await press('Lots a sale', '3'); await press('Loss days to survive', '5'); await press('Which loss days', 'Latest');
    await press('Over the last', '60 days');
    first.unmount(); getLots.mockClear();
    render(<LotsScreen accounts={NAMES} />);
    for (const [group, name] of [['Lots a sale', '3'], ['Loss days to survive', '5'], ['Which loss days', 'Latest'], ['Over the last', '60 days']] as const) {
      expect(within(screen.getByRole('radiogroup', { name: group })).getByRole('radio', { name })).toHaveAttribute('aria-checked', 'true');
    }
    await waitFor(() => expect(getLots).toHaveBeenCalledWith(60));
  });

  it('a kept choice no longer offered, or unreadable, is the first one again', async () => {
    localStorage.setItem('btc-desk:calculator', JSON.stringify({ lots: 99, days: 7, source: 'real', count: 0, who: 'nobody' }));
    render(<LotsScreen accounts={NAMES} />);
    await waitFor(() => expect(getLots).toHaveBeenCalledWith(30));
    expect(within(screen.getByRole('radiogroup', { name: 'Lots a sale' })).getByRole('radio', { name: '2' })).toHaveAttribute('aria-checked', 'true');
    expect(within(screen.getByRole('radiogroup', { name: 'Loss days to survive' })).getByRole('radio', { name: '10' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByText('Real trades')).toBeNull();
  });

  it('[critical] a count of my own: used in the sums, kept, no button lit; one that cannot be used changes nothing', async () => {
    const first = render(<LotsScreen accounts={NAMES} />);
    const own = () => screen.getByRole('textbox', { name: /Your own number of loss days/ });
    const lit = () => within(screen.getByRole('radiogroup', { name: 'Loss days to survive' })).getAllByRole('radio').filter((r) => r.getAttribute('aria-checked') === 'true').map((r) => r.textContent);
    await screen.findByRole('status', { name: 'The answer' });
    expect(own()).toHaveValue('');
    fireEvent.change(own(), { target: { value: '7' } });
    expect(screen.getByRole('status', { name: 'The answer' })).toHaveTextContent('even after the 7 biggest loss days');
    expect(lit()).toEqual([]);
    for (const bad of ['0', '91', '2.5', '']) { fireEvent.focus(own()); fireEvent.change(own(), { target: { value: bad } }); fireEvent.blur(own()); expect(own()).toHaveValue('7'); }
    first.unmount();
    render(<LotsScreen accounts={NAMES} />);
    expect(own()).toHaveValue('7');
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Loss days to survive' })).getByRole('radio', { name: '3' }));
    expect(own()).toHaveValue('');
    expect(lit()).toEqual(['3']);
  });

  it('[critical] the sell burst lots (22 Dec 2026): as set, on for all, off for all; at 1 lot a burst day holds more, at 2 nothing more', async () => {
    // High has it on: its 19 Dec at 1 lot holds 130 with the bursts at 2 (100 without); at 2 lots 200 either way.
    const ladder = (one: number) => [1, 2, 3, 4, 5].map((n) => ({ usd: one * n, at: null, open: 5 }));
    const withBurst = (d: ReturnType<typeof day>, b1: number, net1: number) => ({
      ...d, peaks: ladder(d.peak1Usd), nets: [1, 2, 3, 4, 5].map((n) => d.net1Usd * n),
      burst: { sales: 3, peaks: [{ usd: b1, at: null, open: 5 }, ...ladder(d.peak1Usd).slice(1)], nets: [net1, ...[2, 3, 4, 5].map((n) => d.net1Usd * n)] },
    });
    const v = view();
    v.accounts[0] = { ...v.accounts[0]!, burst: { on: true, count: 11, minutes: 2, lots: 2, until: '13:00', days: [] }, days: v.accounts[0]!.days.map((d) => withBurst(d, d.day === '2026-12-19' ? 130 : d.peak1Usd, d.net1Usd)) } as never;
    v.accounts[1] = { ...v.accounts[1]!, burst: { on: false, count: 11, minutes: 2, lots: 2, until: '13:00', days: [] }, days: v.accounts[1]!.days.map((d) => withBurst(d, d.day === '2026-12-18' ? 140 : d.peak1Usd, d.net1Usd)) } as never;
    getLots.mockResolvedValue(v);
    render(<LotsScreen accounts={NAMES} />);
    fireEvent.click(within(await screen.findByRole('radiogroup', { name: 'Lots a sale' })).getByRole('radio', { name: '1' }));
    const margin = (name: string) => rowOf('At the lots chosen', name);
    expect(margin('High')).toHaveTextContent('₹13,000');
    expect(margin('Medium')).toHaveTextContent('₹9,000');
    expect(screen.getByLabelText('Sell burst lots counted')).toHaveTextContent('Sell burst lots counted for High');
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Sell burst lots' })).getByRole('radio', { name: 'On for all' }));
    expect(margin('Medium')).toHaveTextContent('₹14,000');
    expect(screen.getByLabelText('Sell burst lots counted')).toHaveTextContent('as if it were on');
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Sell burst lots' })).getByRole('radio', { name: 'Off for all' }));
    expect(margin('High')).toHaveTextContent('₹10,000');
    expect(screen.queryByLabelText('Sell burst lots counted')).toBeNull();
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Sell burst lots' })).getByRole('radio', { name: 'As set' }));
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Lots a sale' })).getByRole('radio', { name: '2' }));
    expect(margin('High')).toHaveTextContent('₹20,000');
  });

  it('[critical] each account in plain words: safe lots, the sum written out, short or left over', async () => {
    render(<LotsScreen accounts={NAMES} />);
    const cards = await screen.findByRole('list', { name: 'Each account' });
    // High at 2 lots: wallet 300, margin 2 × 100, loss 2 × 20 -> 60 left; safe up to 300 / 120 = 2 lots.
    const high = within(cards).getByRole('listitem', { name: 'High at 2 lots' });
    for (const t of ['Fits', 'Safe up to 2 lots a sale', '₹30,000', '− ₹20,000', '− ₹4,000', 'Left over', '₹6,000']) expect(high).toHaveTextContent(t);
    // Medium at 2 lots: wallet 150, margin 2 × 90, loss 2 × 30 -> 240 needed, short 90; safe up to 150 / 120 = 1 lot.
    const medium = within(cards).getByRole('listitem', { name: 'Medium at 2 lots' });
    for (const t of ['Does not fit', 'Safe up to 1 lot a sale', 'Short by', '₹9,000', 'Sales would be refused']) expect(medium).toHaveTextContent(t);
    expect(screen.getByRole('list', { name: 'How to use' })).toHaveTextContent('Pick the lots a sale');
  });

  it('a day in words', () => { expect(dayWord('2026-12-21')).toBe('Mon 21 Dec'); });
});
