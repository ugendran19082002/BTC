import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PhoneContext, type PhoneData } from '@/components/mobile/phone-context';
import { istMs } from '@/lib/date-time-range';
import type { OrderRecord } from '@/types/trade';
import { signedInr, usdToInr } from '@/lib/format';

const inr = (usd: number) => signedInr(usdToInr(usd));

/**
 * Trade history on the phone (owner, 19 Oct 2026: "a custom date and time range, user friendly; a time frame filter,
 * responsive"): a From and a To each a date and a time, a trade counted by its entry or its exit; and the signal's
 * time frame, one or several, each with its count.
 */
const getClosed = vi.fn();
vi.mock('@/api/phone', () => ({ getClosed: (...a: unknown[]) => getClosed(...a) }));
const { HistoryScreen } = await import('@/components/mobile/screens/HistoryScreen');

const NOW = istMs('2026-10-19', '15:00');
const at = (day: string, t: string) => istMs(day, t);
const closed = (id: string, tf: string, mode: 'mtf' | 'single', inAt: number, outAt: number, net: number): OrderRecord => ({
  tradeId: id, symbol: 'P-BTC-78500-201026', productId: 1, optionSide: 'PE', phase: 'closed', status: 'completed', outcome: 'Closed',
  position: 0, requestedSize: 5, entrySize: 5, entryAvgPrice: 50, exitSize: 5, exitAvgPrice: 40, openedAt: inAt,
  protection: { takeProfit: null, stopLoss: null }, realisedPnl: net, netRealisedUsd: net, note: null, alarm: null, updatedAt: outAt,
  fills: [{ orderId: `${id}e`, role: 'entry', side: 'sell', size: 5, price: 50, ts: inAt }, { orderId: `${id}x`, role: 'exit', side: 'buy', size: 5, price: 40, ts: outAt }],
  plan: {
    lots: 5, strategyName: `S ${id}`, origin: 'strategy', entry: { type: 'limit', limitPrice: 50, timeoutMs: 5000, marketFallback: false }, takeProfitPrice: 5, stopPrice: 200,
    signal: { method: 'm', n: 1, name: 'M', mode, tf, dir: -1, triggerTime: inAt },
  },
} as unknown as OrderRecord);
const TRADES = [
  closed('a', '5m', 'single', at('2026-10-18', '22:00'), at('2026-10-19', '01:00'), 2),
  { ...closed('b', '15m', 'single', at('2026-10-19', '10:00'), at('2026-10-19', '10:30'), -1), exitBy: 'perp-sl' as const },
  closed('c', '5m', 'mtf', at('2026-10-19', '11:00'), at('2026-10-19', '11:30'), 1),
  { ...closed('d', '5m', 'single', at('2026-10-19', '12:00'), at('2026-10-19', '13:00'), 3), exitBy: 'option-tgt' as const },
];
const show = () => render(
  <PhoneContext.Provider value={{ now: NOW, accountParam: null, shown: 'one', openTrade: () => {} } as unknown as PhoneData}>
    <HistoryScreen />
  </PhoneContext.Provider>,
);
const rows = () => screen.queryAllByRole('button', { name: /open the trade$/ });
const tfChip = (name: RegExp) => within(screen.getByRole('group', { name: 'Time frame' })).getByRole('button', { name });
const filters = () => screen.getByRole('dialog', { name: 'Filters' });
const openFilters = () => fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));
const sheet = () => screen.getByRole('dialog', { name: 'Date and time' });

beforeEach(() => {
  window.localStorage.clear();
  getClosed.mockReset().mockResolvedValue({ from: '', to: '', truncated: false, trades: TRADES });
});

describe('HistoryScreen', () => {
  it('[critical] time frame chips in the Filters sheet, each with its count; one or several picked, All TF clears', async () => {
    show();
    await waitFor(() => expect(rows()).toHaveLength(4));
    openFilters();
    expect(tfChip(/^5m/)).toHaveTextContent('5m 2');
    expect(tfChip(/^15m/)).toHaveTextContent('15m 1');
    expect(tfChip(/^TF chain/)).toHaveTextContent('TF chain 1');
    fireEvent.click(tfChip(/^5m/));
    expect(rows()).toHaveLength(2);
    fireEvent.click(tfChip(/^TF chain/));
    expect(rows()).toHaveLength(3);
    fireEvent.click(tfChip(/^All TF/));
    expect(rows()).toHaveLength(4);
  });

  it('[critical] Custom: a quick pick, Show -- only the trades entered then, the range said, the days around it asked', async () => {
    show();
    await waitFor(() => expect(rows()).toHaveLength(4));
    fireEvent.click(screen.getByRole('radio', { name: 'Custom' }));
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Last night' }));
    expect(within(sheet()).getByRole('status')).toHaveTextContent('18 Oct 9:30 PM → 19 Oct 6:00 AM · by entry time, IST');
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Show' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Custom range')).toHaveTextContent('18 Oct 9:30 PM → 19 Oct 6:00 AM · by entry time');
    expect(rows()).toHaveLength(1);
    expect(getClosed).toHaveBeenLastCalledWith('2026-10-17', '2026-10-19', null);
  });

  it('[critical] by exit time: a trade entered before the From and closed in it counts', async () => {
    show();
    await waitFor(() => expect(rows()).toHaveLength(4));
    fireEvent.click(screen.getByRole('radio', { name: 'Custom' }));
    const d = sheet();
    fireEvent.change(within(d).getByLabelText('From date'), { target: { value: '2026-10-19' } });
    fireEvent.change(within(d).getByLabelText('From time'), { target: { value: '00:30' } });
    fireEvent.change(within(d).getByLabelText('To date'), { target: { value: '2026-10-19' } });
    fireEvent.change(within(d).getByLabelText('To time'), { target: { value: '10:45' } });
    fireEvent.click(within(d).getByRole('radio', { name: 'By when it closed' }));
    fireEvent.click(within(d).getByRole('button', { name: 'Show' }));
    await waitFor(() => expect(rows()).toHaveLength(2)); // a (closed 1:00 AM) and b (10:30 AM)
    expect(screen.getByLabelText('Custom range')).toHaveTextContent('by exit time');
  });

  it('[critical] each row: In and Out side by side, each its time and price -- a date where it is not today -- and how long it was held', async () => {
    show();
    await waitFor(() => expect(rows()).toHaveLength(4));
    const a = rows().find((r) => r.textContent!.includes('S a'))!;
    const [inLeg, outLeg] = [within(a).getByText('In').parentElement!.parentElement!, within(a).getByText('Out').parentElement!.parentElement!];
    expect(inLeg).toHaveTextContent(/18 Oct.*22:00/);        // entered the evening before: its date said
    expect(inLeg).toHaveTextContent('50.00');
    expect(outLeg).toHaveTextContent('01:00');                // closed today: the time alone
    expect(outLeg).not.toHaveTextContent(/Oct/);
    expect(outLeg).toHaveTextContent('40.00');
    expect(a).toHaveTextContent('held 3h 00m');
  });

  it('[critical] sorted: newest exit first to begin with; by entry, by money either way, by time held -- remembered on the phone', async () => {
    const order = () => rows().map((r) => /S ([abcd])/.exec(r.textContent!)![1]);
    const { unmount } = show();
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(order()).toEqual(['d', 'c', 'b', 'a']);
    const sortTo = (label: string) => {
      fireEvent.click(screen.getByRole('button', { name: /^Sort trades by/ }));
      fireEvent.click(within(screen.getByRole('dialog', { name: 'Sort trades by' })).getByRole('radio', { name: new RegExp(`^${label}`) }));
    };
    for (const [label, want] of [
      ['Oldest exit', ['a', 'b', 'c', 'd']],
      ['Newest entry', ['d', 'c', 'b', 'a']],
      ['Oldest entry', ['a', 'b', 'c', 'd']],
      ['Most made', ['d', 'a', 'c', 'b']],
      ['Most lost', ['b', 'c', 'a', 'd']],
      ['Held longest', ['a', 'd', 'c', 'b']],      // 3 h, 1 h, then the two half-hours newest first
    ] as const) {
      sortTo(label);
      expect(order(), label).toEqual(want);
    }
    expect(screen.getByText(/4 trades · 3 won/)).toBeInTheDocument();      // the count is the same in any order
    unmount();
    show();
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(order()).toEqual(['a', 'd', 'c', 'b']);
  });

  it('[critical] on top, what the trades shown made: net after charges, trades and won, the average win and loss, the best and the worst', async () => {
    show();
    const card = within(await screen.findByRole('region', { name: 'What these trades made' }));
    expect(card.getByText('Today')).toBeInTheDocument();
    expect(card.getByText(/^4 trades · 75% won$/)).toBeInTheDocument();
    const tile = (label: string) => card.getByText(label).nextSibling;
    expect(tile('Avg win')).toHaveTextContent(inr(2));          // (2 + 1 + 3) / 3
    expect(tile('Avg loss')).toHaveTextContent(inr(-1));
    expect(tile('Best')).toHaveTextContent(inr(3));
    expect(tile('Worst')).toHaveTextContent(inr(-1));
  });

  it('[critical] Won and Lost under the summary, as on P&L: a tap shows only that side, both keep their counts, a tap again shows all', async () => {
    show();
    await waitFor(() => expect(rows()).toHaveLength(4));
    const box = () => within(screen.getByRole('region', { name: 'Won and lost' }));
    const won = () => box().getByRole('button', { name: /^Won: / });
    const lost = () => box().getByRole('button', { name: /^Lost: / });
    expect(won()).toHaveAccessibleName(`Won: 3 trades, ${inr(6)}. Show only these`);
    expect(lost()).toHaveAccessibleName(`Lost: 1 trade, ${inr(-1)}. Show only these`);
    expect(won()).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(won());
    expect(rows()).toHaveLength(3);
    expect(won()).toHaveAttribute('aria-pressed', 'true');
    expect(lost()).toHaveAccessibleName(`Lost: 1 trade, ${inr(-1)}. Show only these`);   // the other side still counted
    expect(within(screen.getByRole('group', { name: 'Filters on' })).getByRole('button', { name: 'Take off Won' })).toBeInTheDocument();
    fireEvent.click(lost());
    expect(rows()).toHaveLength(1);
    fireEvent.click(lost());
    expect(rows()).toHaveLength(4);
    expect(screen.queryByRole('group', { name: 'Filters on' })).not.toBeInTheDocument();
    // the other filters narrow both sides: 5m holds a and d (c is the chain's), both won
    openFilters();
    fireEvent.click(within(filters()).getByRole('button', { name: /^5m/ }));
    fireEvent.click(within(filters()).getByRole('button', { name: /^Show/ }));
    expect(won()).toHaveAccessibleName(`Won: 2 trades, ${inr(5)}. Show only these`);
    expect(lost()).toHaveAccessibleName('Lost: none');
  });

  it('[critical] the filters in one sheet: each choice its count, at once, said over the list a tap to take off, counted on the button, remembered; Clear all', async () => {
    const { unmount } = show();
    await waitFor(() => expect(rows()).toHaveLength(4));
    openFilters();
    const sheet = within(filters());
    expect(within(sheet.getByRole('group', { name: 'Result' })).getAllByRole('button').map((b) => b.textContent)).toEqual(['All 4', 'Won 3', 'Lost 1']);
    expect(within(sheet.getByRole('group', { name: 'How it closed' })).getAllByRole('button').map((b) => b.textContent)).toEqual(['Any', 'TGT 1', 'Perp SL 1']);
    fireEvent.click(sheet.getByRole('button', { name: 'Won 3' }));
    expect(sheet.getByRole('button', { name: 'Show 3 trades' })).toBeInTheDocument();
    fireEvent.click(sheet.getByRole('button', { name: 'Show 3 trades' }));
    expect(screen.queryByRole('dialog', { name: 'Filters' })).not.toBeInTheDocument();
    expect(rows()).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'Filters, 1 on' })).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'What these trades made' })).getByText(/filtered/)).toBeInTheDocument();
    // remembered
    unmount();
    show();
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.click(within(screen.getByRole('group', { name: 'Filters on' })).getByRole('button', { name: 'Take off Won' }));
    expect(rows()).toHaveLength(4);
    expect(screen.queryByRole('group', { name: 'Filters on' })).not.toBeInTheDocument();
    // two on, then Clear all
    openFilters();
    fireEvent.click(within(filters()).getByRole('button', { name: 'Perp SL 1' }));
    fireEvent.click(within(filters()).getByRole('button', { name: /^5m/ }));
    fireEvent.click(within(filters()).getByRole('button', { name: /^Show/ }));
    expect(screen.getByRole('button', { name: 'Filters, 2 on' })).toBeInTheDocument();
    expect(rows()).toHaveLength(0);
    expect(screen.getByText('None match these filters.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(rows()).toHaveLength(4);
  });

  it('[critical] how it closed, one chip row (22 Nov 2026): a swap and a session square-off are their own, each with its count; a tap shows only those, again for all', async () => {
    getClosed.mockResolvedValue({ from: '', to: '', truncated: false, trades: [
      ...TRADES,
      { ...closed('e', '5m', 'single', at('2026-10-19', '13:00'), at('2026-10-19', '13:10'), 1.5), exitBy: 'swap-every' as const },
      { ...closed('f', '5m', 'single', at('2026-10-19', '13:20'), at('2026-10-19', '13:30'), 1.2), exitBy: 'swap-every' as const },
      { ...closed('g', '5m', 'single', at('2026-10-19', '13:40'), at('2026-10-19', '13:50'), -4), exitBy: 'session' as const },
    ] });
    show();
    await waitFor(() => expect(rows()).toHaveLength(7));
    const row = within(screen.getByRole('group', { name: 'How it closed' }));
    expect(row.getAllByRole('button').map((b) => b.textContent)).toEqual(['All7', 'TGT1', 'Swap2', 'Session limit1', 'Perp SL1']);
    fireEvent.click(row.getByRole('button', { name: /^Swap/ }));
    expect(rows()).toHaveLength(2);
    expect(row.getByRole('button', { name: /^Swap/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Filters, 1 on' })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Filters on' })).not.toBeInTheDocument();
    fireEvent.click(row.getByRole('button', { name: /^Swap/ }));
    expect(rows()).toHaveLength(7);
  });

  it('[critical] the boxes say the average TGT kept and SL risen, inside Avg win / Avg loss (22 Nov 2026), no card of their own', async () => {
    getClosed.mockResolvedValue({ from: '', to: '', truncated: false, trades: [
      { ...closed('t1', '5m', 'single', at('2026-10-19', '10:00'), at('2026-10-19', '11:00'), 2), exitBy: 'option-tgt' as const, entryAvgPrice: 50, exitAvgPrice: 2.5 },
      { ...closed('t2', '5m', 'single', at('2026-10-19', '10:10'), at('2026-10-19', '11:10'), 2), exitBy: 'option-tgt' as const, entryAvgPrice: 40, exitAvgPrice: 4 },
      { ...closed('s1', '5m', 'single', at('2026-10-19', '10:20'), at('2026-10-19', '11:20'), -5), exitBy: 'option-sl' as const, entryAvgPrice: 20, exitAvgPrice: 70 },
    ] });
    show();
    await waitFor(() => expect(rows()).toHaveLength(3));
    const summary = within(screen.getByRole('region', { name: 'What these trades made' }));
    // TGT: 95% and 90% kept -> 93% (92.5 rounded); SL: 20 -> 70 is +250%.
    expect(summary.getByText(/TGT avg/).closest('div')).toHaveTextContent('Avg win');
    expect(summary.getByText(/TGT avg/)).toHaveTextContent('TGT avg 93% kept');
    expect(summary.getByText(/SL avg/)).toHaveTextContent('SL avg +250%');
  });

  it('[critical] in time order the list is by day, each day with its count and money; in money order it is one list', async () => {
    show();
    await waitFor(() => expect(rows()).toHaveLength(4));
    const heads = () => screen.queryAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(heads()).toEqual(['Today']);                          // every exit on the 19th, a's at 1:00 AM
    expect(screen.getByRole('heading', { level: 3, name: 'Today' }).nextSibling).toHaveTextContent(`4 trades · ${inr(5)}`);
    fireEvent.click(screen.getByRole('button', { name: /^Sort trades by/ }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Sort trades by' })).getByRole('radio', { name: /^Newest entry/ }));
    expect(heads()).toEqual(['Today', 'Yesterday']);             // a entered on the 18th
    fireEvent.click(screen.getByRole('button', { name: /^Sort trades by/ }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Sort trades by' })).getByRole('radio', { name: /^Most made/ }));
    expect(heads()).toEqual([]);
  });

  it('each row says how it closed: a target in green words, a stop in red', async () => {
    show();
    await waitFor(() => expect(rows()).toHaveLength(4));
    const row = (id: string) => rows().find((r) => r.textContent!.includes(`S ${id}`))!;
    // With the exit's per cent (17 Nov 2026): 50 in, 40 out -- the target kept 20%; the perp's stop closed it 20% cheaper.
    expect(within(row('d')).getByText('TGT 20%')).toBeInTheDocument();
    expect(within(row('b')).getByText('Perp SL −20%')).toBeInTheDocument();
    expect(within(row('a')).queryByText(/TGT|SL/)).toBeNull();
  });

  it('[critical] the exit badge says the exit as a per cent of the sale (17 Nov 2026): an SL by how far it rose, a target by what it kept', async () => {
    const { exitPct } = await import('@/components/mobile/screens/HistoryScreen');
    const sold = (e: number, x: number) => ({ entryAvgPrice: e, exitAvgPrice: x, fills: [{ role: 'entry', side: 'sell', size: 1, price: e, ts: 0 }] }) as never;
    expect(exitPct(sold(15, 84), 'option-sl')).toBe('+460%');
    expect(exitPct(sold(15, 0.75), 'option-tgt')).toBe('95%');
    expect(exitPct(sold(20, 2), 'window-end')).toBe('90%');
    expect(exitPct(sold(20, 30), 'manual')).toBe('+50%');
    expect(exitPct({ entryAvgPrice: null, exitAvgPrice: 3, fills: [] } as never, 'option-tgt')).toBeNull();
  });

  it('[critical] a backwards range is said and cannot be shown; Cancel keeps what was there', async () => {
    show();
    await waitFor(() => expect(rows()).toHaveLength(4));
    fireEvent.click(screen.getByRole('radio', { name: 'Custom' }));
    const d = sheet();
    fireEvent.change(within(d).getByLabelText('From date'), { target: { value: '2026-10-19' } });
    fireEvent.change(within(d).getByLabelText('From time'), { target: { value: '12:00' } });
    fireEvent.change(within(d).getByLabelText('To date'), { target: { value: '2026-10-19' } });
    fireEvent.change(within(d).getByLabelText('To time'), { target: { value: '09:00' } });
    expect(within(d).getByRole('alert')).toHaveTextContent('The From must be before the To.');
    expect(within(d).getByRole('button', { name: 'Show' })).toBeDisabled();
    fireEvent.click(within(d).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Custom range')).not.toBeInTheDocument();
    expect(rows()).toHaveLength(4);
  });

  it('[critical] the delta each was sold at: a tag beside the strike; a chip row of the deltas the range holds, several at once, and in the Filters sheet', async () => {
    const withDelta = (o: OrderRecord, delta: number | null, approx = false) => ({ ...o, plan: { ...o.plan, signal: { ...o.plan!.signal!, delta, ...(approx ? { deltaApprox: true } : {}) } } });
    getClosed.mockResolvedValue({ from: '', to: '', truncated: false, trades: [
      ((o) => ({ ...o, plan: { ...o.plan, leverage: 175 } }))(withDelta(TRADES[0]!, 0.138)), withDelta(TRADES[1]!, 0.131, true), withDelta(TRADES[2]!, 0.128), withDelta(TRADES[3]!, null),
    ] });
    show();
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(screen.getByLabelText('Delta 0.14 when sold')).toHaveTextContent('Δ0.14');
    expect(screen.getByLabelText('Leverage 175× when sold')).toHaveTextContent('175×');
    expect(screen.getByLabelText('Delta 0.13 when sold (from the minute record at the entry)')).toBeInTheDocument();
    const row = screen.getByRole('group', { name: 'Delta when sold' });
    const chip = (name: RegExp) => within(row).getByRole('button', { name });
    expect(within(row).getAllByRole('button').map((b) => b.textContent)).toEqual(['All Δ', 'Δ0.141', 'Δ0.132', 'No Δ1']);
    fireEvent.click(chip(/^Δ0\.13/));
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(chip(/^Δ0\.13/)).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(chip(/^Δ0\.14/));
    await waitFor(() => expect(rows()).toHaveLength(3));
    openFilters();
    const inSheet = within(within(filters()).getByRole('group', { name: 'Delta when sold' }));
    expect(inSheet.getByRole('button', { name: /^Δ0\.14/ })).toHaveTextContent('Δ0.14 1');
    fireEvent.click(inSheet.getByRole('button', { name: /^All Δ/ }));
    await waitFor(() => expect(rows()).toHaveLength(4));
  });

  it('[critical] the lots each was sold at (22 Dec 2026): in the Filters sheet only where the range holds more than one size; a tap shows that size, said over the list', async () => {
    const sized = (o: OrderRecord, n: number) => ({ ...o, requestedSize: n, entrySize: n, exitSize: n });
    getClosed.mockResolvedValue({ from: '', to: '', truncated: false, trades: [sized(TRADES[0]!, 1), sized(TRADES[1]!, 2), sized(TRADES[2]!, 1), sized(TRADES[3]!, 1)] });
    show();
    await waitFor(() => expect(rows()).toHaveLength(4));
    openFilters();
    const lots = within(within(filters()).getByRole('group', { name: 'Lots' }));
    expect(lots.getAllByRole('button').map((b) => b.textContent)).toEqual(['All', '1 lot 3', '2 lots 1']);
    fireEvent.click(lots.getByRole('button', { name: /^2 lots/ }));
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(screen.getByRole('button', { name: /Show 1 trade/ })).toBeInTheDocument();
    fireEvent.click(lots.getByRole('button', { name: /^1 lot/ }));
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.click(lots.getByRole('button', { name: /^All/ }));
    await waitFor(() => expect(rows()).toHaveLength(4));
  });

  it('no Lots choice where every trade was the same size', async () => {
    show();
    await waitFor(() => expect(rows()).toHaveLength(4));
    openFilters();
    expect(within(filters()).queryByRole('group', { name: 'Lots' })).toBeNull();
  });
});
