import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { PhoneContext, type PhoneData } from '@/components/mobile/phone-context';
import type { Trade } from '@/types/trade';
import { PositionsScreen, SORTS, kindOf, sortItems, type Sort } from '@/components/mobile/screens/PositionsScreen';

/**
 * Positions on the phone (owner, 9 Oct 2026: "position phone la user friendly upgrades"): three tiles on top, which
 * to show with a count each, and how to sort -- with a problem always on top and a waiting order always after the
 * running ones, whatever the sort.
 */

const trade = (id: string, net: number | null, over: Partial<Trade> = {}): Trade => ({
  tradeId: id, symbol: 'P-BTC-78500-091026', productId: 1, optionSide: 'PE', phase: 'protected',
  position: -5, requestedSize: 5, entrySize: 5, entryAvgPrice: 50, exitSize: 0, exitAvgPrice: null,
  protection: { takeProfit: 'tp', stopLoss: 'sl' }, realisedPnl: 0, note: null, alarm: null, updatedAt: 0,
  fills: [{ orderId: id, role: 'entry', side: 'sell', size: 5, price: 50, ts: Number(id.replace(/\D/g, '')) * 1_000 }],
  plan: { lots: 5, strategyName: '1h time', entry: { type: 'limit', limitPrice: 50, timeoutMs: 5000, marketFallback: false }, takeProfitPrice: 5, stopPrice: 200 },
  live: net === null ? undefined : { netIfClosedUsd: net, bid: 40, ask: 41, markPrice: 40.5 },
  ...over,
} as Trade);
const waitingOrder = (id: string) => trade(id, null, { phase: 'entry_pending', position: 0, entrySize: 0, entryAvgPrice: null, fills: [] });

const OPEN = [trade('w1', 2), trade('w2', 5), trade('l3', -1), trade('l4', -4), trade('l5', -0.5), waitingOrder('q6')];
const show = (open = OPEN, extra: Partial<PhoneData['status']> = {}) => render(
  <PhoneContext.Provider value={{
    now: 10_000_000, status: { open, alarms: [], marginUsedUsd: 70, walletUsd: 100, ...extra }, perp: null, perpLive: false,
    shown: 'one', openTrade: () => {},
  } as unknown as PhoneData}><PositionsScreen /></PhoneContext.Provider>,
);
const cards = () => screen.getAllByRole('button', { name: /what happened$/ });
/** Sort through the sheet (22 Nov 2026): the face opens it, a choice sorts and closes it. */
const sortBy = (value: Sort) => {
  fireEvent.click(screen.getByRole('button', { name: /^Sort positions by/ }));
  fireEvent.click(within(screen.getByRole('dialog', { name: 'Sort positions by' })).getByRole('radio', { name: new RegExp(`^${SORTS.find((x) => x.key === value)!.label}`) }));
};
const chip = (name: RegExp) => within(screen.getByRole('group', { name: 'Show positions' })).getByRole('button', { name });

beforeEach(() => window.localStorage.clear());

describe('PositionsScreen', () => {
  it('[critical] three tiles: running with the waiting beside it, the total if closed now, and the margin with its bar', () => {
    show();
    const tiles = screen.getByLabelText('positions summary');
    expect(tiles).toHaveTextContent('Running5+1 waiting');
    expect(tiles).toHaveTextContent(/Total P&L\+₹/);
    expect(tiles).toHaveTextContent('Margin used70%');
    expect(screen.getByRole('meter', { name: 'Margin used of the wallet' })).toHaveAttribute('aria-valuenow', '70');
  });

  it('[critical] the chips count each kind, and a tap shows only that kind -- a second tap, all again', () => {
    show();
    expect(chip(/^All/)).toHaveAccessibleName('All 6');
    expect(chip(/^Winning/)).toHaveAccessibleName('Winning 2');
    expect(chip(/^Losing/)).toHaveAccessibleName('Losing 3');
    expect(chip(/^Waiting/)).toHaveAccessibleName('Waiting 1');
    expect(within(screen.getByRole('group', { name: 'Show positions' })).queryByRole('button', { name: /^Alerts/ })).not.toBeInTheDocument();
    fireEvent.click(chip(/^Losing/));
    expect(cards()).toHaveLength(3);
    expect(screen.getByText(/3 of 6/)).toBeInTheDocument();
    fireEvent.click(chip(/^Losing/));
    expect(cards()).toHaveLength(6);
  });

  it('[critical] CE / PE in the middle of the row (22 Nov 2026): each with its count, the list and the tiles follow, remembered, All for both', () => {
    const calls = [trade('c7', 3, { optionSide: 'CE', symbol: 'C-BTC-80000-091026' }), trade('c8', -2, { optionSide: 'CE', symbol: 'C-BTC-80000-091026' })];
    const { unmount } = show([...OPEN, ...calls]);
    const side = within(screen.getByRole('group', { name: 'Option side' }));
    expect(side.getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Both sides 8', 'CE 2', 'PE 6']);
    expect(side.getByRole('button', { name: /^Both sides/ })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(side.getByRole('button', { name: /^CE/ }));
    expect(cards()).toHaveLength(2);
    expect(screen.getByText('2 of 8')).toBeInTheDocument();
    expect(chip(/^Winning/)).toHaveAccessibleName('Winning 1');
    expect(chip(/^Losing/)).toHaveAccessibleName('Losing 1');
    // remembered, and Losing on top of it narrows further
    unmount();
    show([...OPEN, ...calls]);
    expect(cards()).toHaveLength(2);
    fireEvent.click(chip(/^Losing/));
    expect(cards()).toHaveLength(1);
    fireEvent.click(within(screen.getByRole('group', { name: 'Option side' })).getByRole('button', { name: /^Both sides/ }));
    expect(cards()).toHaveLength(4);
  });

  it('[critical] Buy / Sell (owner, 16 Dec 2026: "buy entry sell entry filter"): only with a bought position open; each with its count, the list follows, remembered', () => {
    const { unmount } = show();
    expect(screen.queryByRole('group', { name: 'Buy or sell' })).toBeNull();
    unmount();
    const buy = (id: string, net: number) => trade(id, net, { position: 3, fills: [{ orderId: id, role: 'entry', side: 'buy', size: 3, price: 400, ts: 9_000 }], plan: { lots: 3, action: 'buy', strategyName: 'Burst buy PE row 1/2', entry: { type: 'limit', limitPrice: 408, timeoutMs: 30000, marketFallback: false }, takeProfitPrice: null, stopPrice: null } as unknown as Trade['plan'] });
    const all = [...OPEN, buy('b9', 1), buy('b10', 2)];
    const r = show(all);
    const g = within(screen.getByRole('group', { name: 'Buy or sell' }));
    expect(g.getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['All entries 8', 'Sell 6', 'Buy 2']);
    fireEvent.click(g.getByRole('button', { name: /^Buy/ }));
    expect(cards()).toHaveLength(2);
    expect(screen.getByText('2 of 8')).toBeInTheDocument();
    r.unmount();
    show(all);
    expect(cards()).toHaveLength(2);
    fireEvent.click(within(screen.getByRole('group', { name: 'Buy or sell' })).getByRole('button', { name: /^Sell/ }));
    expect(cards()).toHaveLength(6);
  });

  it('[critical] P&L high to low and low to high, remembered; the waiting order stays last', () => {
    const { unmount } = show();
    sortBy('pnl-desc');
    expect(screen.queryByRole('dialog', { name: 'Sort positions by' })).not.toBeInTheDocument();
    expect(screen.getByText('P&L high to low', { selector: 'span' })).toBeInTheDocument();
    expect(cards()).toHaveLength(6);
    expect(sortItems(OPEN.map((t) => ({ t, problem: false, room: Infinity, pnl: t.live?.netIfClosedUsd ?? null, waiting: t.position === 0 })), 'pnl-desc').map((x) => x.t.tradeId))
      .toEqual(['w2', 'w1', 'l5', 'l3', 'l4', 'q6']);
    expect(sortItems(OPEN.map((t) => ({ t, problem: false, room: Infinity, pnl: t.live?.netIfClosedUsd ?? null, waiting: t.position === 0 })), 'pnl-asc').map((x) => x.t.tradeId))
      .toEqual(['l4', 'l3', 'l5', 'w1', 'w2', 'q6']);
    unmount();
    show();
    expect(screen.getByRole('button', { name: 'Sort positions by: P&L high to low' })).toBeInTheDocument();
  });

  it('[critical] a position with a problem stays on top under any sort, and gets an Alerts tile', () => {
    const items = OPEN.map((t) => ({ t, problem: t.tradeId === 'l5', room: Infinity, pnl: t.live?.netIfClosedUsd ?? null, waiting: t.position === 0 }));
    for (const s of ['risk', 'pnl-desc', 'pnl-asc', 'new', 'old'] as const) expect(sortItems(items, s)[0]!.t.tradeId).toBe('l5');
    show(OPEN, { alarms: [{ tradeId: 'l5', symbol: 'P-BTC-78500-091026', message: 'POSITION UNPROTECTED' }] } as never);
    expect(chip(/^Alerts/)).toHaveAccessibleName('Alerts 1');
  });

  it('newest and oldest by the first entry fill', () => {
    const items = OPEN.slice(0, 5).map((t) => ({ t, problem: false, room: Infinity, pnl: 0, waiting: false }));
    expect(sortItems(items, 'new').map((x) => x.t.tradeId)).toEqual(['l5', 'l4', 'l3', 'w2', 'w1']);
    expect(sortItems(items, 'old').map((x) => x.t.tradeId)).toEqual(['w1', 'w2', 'l3', 'l4', 'l5']);
  });

  it('[critical] nearest exit first: a level already crossed before one ahead, a position without that exit last', () => {
    const at = (id: string, o: { perpStop?: number; perpTarget?: number; optStop?: number; optTarget?: number }, extra: Partial<{ problem: boolean; waiting: boolean }> = {}) =>
      ({ t: trade(id, 0), problem: false, room: Infinity, pnl: 0, waiting: false, ...o, ...extra });
    const items = [
      at('a', { perpStop: 300, perpTarget: 50, optStop: 0.4, optTarget: 0.9 }),
      at('b', { perpStop: -20, perpTarget: 400, optStop: 1.2, optTarget: 0.1 }),   // perp already through its stop
      at('c', { optStop: 0.05, optTarget: 0.5 }),                                 // a manual trade: no perp levels
      at('d', { perpStop: 10, perpTarget: 5, optStop: 0.01, optTarget: 0.01 }, { waiting: true }),
      at('e', { perpStop: 900, perpTarget: 900, optStop: 3, optTarget: 3 }, { problem: true }),
    ];
    const order = (s: Sort) => sortItems(items, s).map((x) => x.t.tradeId);
    // Whatever the sort: the one with a problem on top, the waiting order last.
    expect(order('perp-sl')).toEqual(['e', 'b', 'a', 'c', 'd']);
    expect(order('perp-tgt')).toEqual(['e', 'a', 'b', 'c', 'd']);
    expect(order('opt-sl')).toEqual(['e', 'c', 'a', 'b', 'd']);
    expect(order('opt-tgt')).toEqual(['e', 'b', 'c', 'a', 'd']);
  });

  it('[critical] Details: the three stop levels, lowest first -- the stop at Delta, the desk fallback\'s most, the liquidation -- each its distance (1 Dec 2026)', () => {
    show([trade('w1', 2, {
      entryAvgPrice: 62, plan: { ...OPEN[0]!.plan, stopPrice: 195.4, takeProfitPrice: 4.3 } as Trade['plan'],
      onBook: { target: 4.3, stop: 195.4 }, guard: { backstop: 202.7 },
      live: { netIfClosedUsd: 2, bid: 35, ask: 37, markPrice: 36.45, liquidationPrice: 206.58 } as Trade['live'],
    })]);
    const ladder = screen.getByLabelText('Stop levels');
    const rows = within(ladder).getAllByRole('listitem');
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringMatching(/^Stop loss.*rests at Delta.*195\.40\+158\.40 away$/),
      expect.stringMatching(/^Desk fallback, at most.*inside the close-out202\.70\+165\.70 away$/),
      expect.stringMatching(/^Liquidation.*Delta closes it out206\.58\+169\.58 away$/),
    ]);
    expect(within(ladder).getByRole('note')).toHaveTextContent('Desk fallback, at most is only 3.88 under the liquidation.');
  });

  it('each card says how long it is held and the time it was sold, IST (1 Dec 2026)', () => {
    show([trade('w1', 2)]);
    // Sold at 1,000 ms (05:30 IST on the epoch's day), read at 10,000,000: 2h 46m held.
    expect(screen.getByText(/held 2h 46m · in 05:30/)).toBeInTheDocument();
  });

  it('[critical] by the delta it was sold at (1 Dec 2026): high first or low first, one with none last, in a sheet group of its own', () => {
    const withDelta = (id: string, delta: number | null, extra: Partial<{ problem: boolean; waiting: boolean }> = {}) => ({
      t: trade(id, 0, { plan: { ...OPEN[0]!.plan, signal: { method: 'm', n: 1, name: 'x', mode: 'single', tf: '5m', dir: -1, triggerTime: 0, delta } } as Trade['plan'] }),
      problem: false, room: Infinity, pnl: 0, waiting: false, ...extra });
    const items = [withDelta('a', 0.11), withDelta('b', 0.14), withDelta('c', null), withDelta('d', 0.09), withDelta('e', 0.13, { waiting: true })];
    const order = (s: Sort) => sortItems(items, s).map((x) => x.t.tradeId);
    expect(order('delta-desc')).toEqual(['b', 'a', 'd', 'c', 'e']);
    expect(order('delta-asc')).toEqual(['d', 'a', 'b', 'c', 'e']);
    expect(SORTS.filter((s) => s.group === 'Delta when sold').map((s) => s.label)).toEqual(['High delta first', 'Low delta first']);
  });

  it('[critical] by lots (22 Dec 2026): high lot first or low lot first, equal lots riskiest first; problems on top and waiting orders last either way', () => {
    const withLots = (id: string, position: number, room: number, extra: Partial<{ problem: boolean; waiting: boolean }> = {}) => ({
      t: trade(id, 0, { position, requestedSize: Math.abs(position) || 2 }), problem: false, room, pnl: 0, waiting: false, ...extra });
    const items = [withLots('a', -1, 5), withLots('b', -2, 9), withLots('c', -1, 1), withLots('d', -2, 3), withLots('e', 0, 0, { waiting: true }), withLots('f', -1, 7, { problem: true })];
    const order = (s: Sort) => sortItems(items, s).map((x) => x.t.tradeId);
    expect(order('lots-desc')).toEqual(['f', 'd', 'b', 'c', 'a', 'e']);
    expect(order('lots-asc')).toEqual(['f', 'c', 'a', 'd', 'b', 'e']);
    expect(SORTS.filter((s) => s.group === 'Lots').map((s) => s.label)).toEqual(['High lot first', 'Low lot first']);
  });

  it('[critical] the four nearest sorts on the screen, from the perp mark and each option\'s own price', () => {
    // Shorts priced at an offer of 41, the perp at 82,000. Room: the perp's in points, the option's as a share of 41.
    const sell = (id: string, strike: number, plan: { stopPrice: number; takeProfitPrice: number; underlying?: object }) =>
      trade(id, 0, { symbol: `P-BTC-${strike}-091026`, plan: { ...OPEN[0]!.plan, ...plan } as Trade['plan'] });
    const open = [
      sell('a', 80000, { stopPrice: 60, takeProfitPrice: 20, underlying: { dir: 1, stop: 81_800, target: 82_600, source: 's' } }), // perp 200 / 600, option 46% / 51%
      sell('b', 79000, { stopPrice: 120, takeProfitPrice: 38, underlying: { dir: 1, stop: 81_500, target: 82_100, source: 's' } }), // perp 500 / 100, option 193% / 7%
      sell('c', 78000, { stopPrice: 45, takeProfitPrice: 10 }), // no perp levels; option 10% / 76%
    ];
    render(
      <PhoneContext.Provider value={{
        now: 10_000_000, status: { open, alarms: [], marginUsedUsd: 10, walletUsd: 100 }, perp: 82_000, perpLive: true,
        shown: 'one', openTrade: () => {},
      } as unknown as PhoneData}><PositionsScreen /></PhoneContext.Provider>,
    );
    const strikes = () => cards().map((c) => /(\d{2},\d{3})/.exec(c.getAttribute('aria-label') ?? '')?.[1]);
    const pick = sortBy;
    pick('perp-sl');
    expect(screen.getByText('Nearest perp SL', { selector: 'span' })).toBeInTheDocument();
    expect(strikes()).toEqual(['80,000', '79,000', '78,000']);
    pick('perp-tgt');
    expect(strikes()).toEqual(['79,000', '80,000', '78,000']);
    pick('opt-sl');
    expect(strikes()).toEqual(['78,000', '80,000', '79,000']);
    pick('opt-tgt');
    expect(strikes()).toEqual(['79,000', '80,000', '78,000']);
  });

  it('nothing of a kind: says so, with a way back to all', () => {
    show([trade('w1', 2)]);
    fireEvent.click(chip(/^Winning/));
    fireEvent.click(chip(/^Losing/));
    expect(screen.getByText(/No losing positions right now/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(cards()).toHaveLength(1);
  });

  it('[critical] the tiles add up to All (24 Nov 2026): a position with no close price is counted under No price, not left out', () => {
    // No quote at all, and one Delta priced only at the mark: neither has a price it could close at.
    const noQuote = trade('n7', null);
    const markOnly = trade('n8', null, { live: { unrealisedPnl: 9, markPrice: 40 } as Trade['live'] });
    show([...OPEN, noQuote, markOnly]);
    const n = (re: RegExp) => Number(chip(re).getAttribute('aria-label')!.replace(/\D+/g, ' ').trim().split(' ').pop());
    expect(chip(/^All/)).toHaveAccessibleName('All 8');
    expect(chip(/^Winning/)).toHaveAccessibleName('Winning 2');
    expect(chip(/^Losing/)).toHaveAccessibleName('Losing 3');
    expect(chip(/^Waiting/)).toHaveAccessibleName('Waiting 1');
    expect(chip(/^No price/)).toHaveAccessibleName('No price 2');
    expect(n(/^Winning/) + n(/^Losing/) + n(/^Waiting/) + n(/^No price/)).toBe(n(/^All/));
    // the total is what closing would leave: the mark-only one adds nothing, and the summary says some have no price
    expect(screen.getByLabelText('positions summary')).toHaveTextContent('2 with no price');
    fireEvent.click(chip(/^No price/));
    expect(cards()).toHaveLength(2);
  });

  it('[critical] the No price tile is there only when one is: with every position priced the four tiles are the whole', () => {
    show();
    expect(within(screen.getByRole('group', { name: 'Show positions' })).queryByRole('button', { name: /^No price/ })).not.toBeInTheDocument();
    expect(within(screen.getByRole('group', { name: 'Show positions' })).getAllByRole('button')).toHaveLength(4);
    expect(screen.getByLabelText('positions summary')).toHaveTextContent('if closed now');
  });

  it('every position is one kind: waiting, no price, losing, or winning (an exact ₹0 is not a loss)', () => {
    expect(kindOf({ waiting: true, pnl: null })).toBe('waiting');
    expect(kindOf({ waiting: false, pnl: null })).toBe('noprice');
    expect(kindOf({ waiting: false, pnl: -0.01 })).toBe('loss');
    expect(kindOf({ waiting: false, pnl: 0 })).toBe('win');
    expect(kindOf({ waiting: false, pnl: 3 })).toBe('win');
  });

  it('[critical] with CE or PE picked the All tile names the side it counts, beside a Running of both', () => {
    const calls = [trade('c7', 3, { optionSide: 'CE', symbol: 'C-BTC-80000-091026' }), trade('c8', -2, { optionSide: 'CE', symbol: 'C-BTC-80000-091026' })];
    show([...OPEN, ...calls]);
    fireEvent.click(within(screen.getByRole('group', { name: 'Option side' })).getByRole('button', { name: /^CE/ }));
    expect(chip(/^All/)).toHaveAccessibleName('All CE 2');
    expect(screen.getByLabelText('positions summary')).toHaveTextContent('Running7');
    fireEvent.click(within(screen.getByRole('group', { name: 'Option side' })).getByRole('button', { name: /^Both sides/ }));
    expect(chip(/^All/)).toHaveAccessibleName('All 8');
  });

  it('[critical] the delta each was sold at sits beside SELL × size, a running card and a waiting one alike (30 Nov 2026)', () => {
    const sig = (delta: number) => ({ method: 'm', n: 59, name: 'Footprint', mode: 'single' as const, tf: '2h', dir: 1 as const, triggerTime: 0, delta });
    const run = trade('t1', 1.1);
    const wait = waitingOrder('q2');
    show([{ ...run, plan: { ...run.plan!, signal: sig(0.128), leverage: 150 } }, { ...wait, plan: { ...wait.plan!, signal: sig(0.091), leverage: 125 } }]);
    // And the leverage it was sold at, beside it (18 Dec 2026).
    expect(screen.getByLabelText('Leverage 150× when sold')).toHaveTextContent('150×');
    expect(screen.getByLabelText('Leverage 125× when sold')).toHaveTextContent('125×');
    expect(screen.getByLabelText('Delta 0.13 when sold')).toHaveTextContent('Δ0.13');
    expect(screen.getByLabelText('Delta 0.09 when sold')).toHaveTextContent('Δ0.09');
  });
});
