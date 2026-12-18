import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/**
 * The burst sell's screen (owner, 17 Dec 2026): paper or live, off until set; the margin each account needs at the leverage and
 * the lots typed, beside its free balance; where Delta would close the sale; the sales of every account.
 */
const getBurstSell = vi.fn();
const saveBurstSell = vi.fn();
vi.mock('@/api/desk', async (orig) => ({
  ...(await orig<typeof import('@/api/desk')>()),
  getBurstSell: (...a: unknown[]) => getBurstSell(...a),
  saveBurstSell: (...a: unknown[]) => saveBurstSell(...a),
}));
const { BurstSellCard, BurstSellStatus, burstSellWords } = await import('@/components/trade/BurstSellCard');

const SET = {
  on: false, mode: 'paper' as const, hits: 80, windowMin: 3, rearmMin: 30, flowMax: null, blowMax: null, volMax: null, moveMax: null, move15Max: null, ivMax: null, delta: 0.98, leverage: 20, lots: 10, stopPct: 40, costAfterPct: 30, trail: { afterPct: 30, overLowPct: 50 }, targetPct: null,
  sizeByTime: [{ until: '11:00', pct: 150 }, { until: null, pct: 100 }], lastEntry: '14:00',
};
const T = Date.parse('2026-12-15T10:03:00+05:30');
const NAMES = [{ id: 1, name: 'High' }, { id: 2, name: 'Medium' }];
const row = (x: object) => ({
  id: 1, mode: 'paper', tradeId: null, account: 1, ruleNo: 0, burst: 'PE', side: 'CE', triggerAt: T - 30_000, hits: 104, flow: 2.1, blow: 30, move4h: 0.6, vol: 1.4, status: 'closed', skipWhy: null, symbol: 'C-BTC-42000-151226', strike: 42_000, delta: 0.98,
  lots: 15, leverage: 20, marginInr: 2_806, entryAt: T, entry: 1_300, liq: 2_400, low: 600, stopNow: null, exitAt: T + 600_000, exit: 905, exitWhy: 'trail', grossInr: 503, chargesInr: 60, netInr: 443, askNow: null, openNetInr: null, ...x,
});
const view = (setting: object = SET, sales: object[] = [], x: object = {}) => ({
  setting, reading: { at: T, spot: 44_000, watching: true, trigger: { need: 80, windowMin: 3, hits: { CE: 80, PE: 3 }, lastTrigger: { CE: null, PE: T } } },
  accounts: [{ id: 1, freeUsd: 50 }, { id: 2, freeUsd: 2 }, { id: 3, freeUsd: null }], usdInr: 85, days: 1, sales,
  totals: { bursts: 1, sales: 2, open: 1, skipped: 1, closed: 1, wins: 1, net: 443, openNet: -50, marginInr: 2_806 }, ...x,
});
beforeEach(() => {
  getBurstSell.mockReset(); saveBurstSell.mockReset();
  getBurstSell.mockResolvedValue(view());
  saveBurstSell.mockImplementation(async (setting) => ({ ok: true, setting }));
});

describe('Burst sell', () => {
  it('[critical] off until switched on, on paper until live is chosen, and the whole setting saved as it was', async () => {
    render(<BurstSellCard accounts={NAMES} />);
    const sw = await screen.findByRole('switch', { name: /^Burst sell \(paper\)/ });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(/No order is sent to Delta/)).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Paper' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    fireEvent.click(sw);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveBurstSell).toHaveBeenCalledWith({ ...SET, on: true }));
  });

  it('[critical] live (17 Dec 2026, "add paper tab live"): chosen on the Paper / Live buttons, said to be real money, saved by a button that says so; a live sale tagged and its totals live', async () => {
    render(<BurstSellCard accounts={NAMES} />);
    fireEvent.click(await screen.findByRole('radio', { name: 'Live' }));
    expect(screen.getByText(/a real sale on Delta on each account.*Real money/)).toBeInTheDocument();
    expect(saveBurstSell).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: /^Burst sell \(LIVE\)/ }));
    getBurstSell.mockResolvedValue(view({ ...SET, on: true, mode: 'live' }, [
      row({ mode: 'live', tradeId: 'T1', status: 'closing', exit: null, exitAt: null, netInr: null, askNow: 910, openNetInr: 430 }), row({ id: 2, mode: 'live', account: 2, exitWhy: 'desk' }), row({ id: 3 }),
      row({ id: 4, mode: 'live', account: 2, status: 'skipped', skipWhy: 'Not sold: Needs $33.98 at 20x, have $10.00.' }),
    ]));
    fireEvent.click(screen.getByRole('button', { name: 'Save — live orders' }));
    await waitFor(() => expect(saveBurstSell).toHaveBeenCalledWith({ ...SET, on: true, mode: 'live' }));
    const [, a, b, c, d] = within(await screen.findByRole('table', { name: 'Burst sales' })).getAllByRole('row');
    expect(a).toHaveTextContent(/High\s*LIVE.*offer 910\.0\s*Closing…\s*\+₹430/);
    expect(b).toHaveTextContent(/Medium\s*LIVE.*Closed by the desk/);
    expect(c).not.toHaveTextContent('LIVE');
    expect(d).toHaveTextContent(/Medium\s*LIVE.*Skipped: Not sold: Needs \$33\.98/);
    expect(screen.getByLabelText('Burst sell totals')).toHaveTextContent('Net today (live)');
    // Live already: an ordinary save.
    fireEvent.change(screen.getByLabelText('Burst sell lots'), { target: { value: '5' } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
  });

  it('[critical] the delta to take where none is near the first (17 Dec 2026): typed, saved, said; over the delta, refused; blank, not sent', async () => {
    render(<BurstSellCard accounts={NAMES} />);
    const other = await screen.findByLabelText('Burst sell delta else');
    expect(other).toHaveValue(null);
    fireEvent.change(other, { target: { value: '0.99' } });
    expect(screen.getByText(/under the delta, or blank/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Burst sell delta'), { target: { value: '0.9' } });
    fireEvent.change(other, { target: { value: '0.8' } });
    expect(burstSellWords({ ...SET, delta: 0.9, deltaElse: 0.8 })).toMatch(/nearest delta 0\.9 is sold \(none within 0\.10 of it: the one nearest 0\.8\):/);
    // A third, under the second.
    fireEvent.change(screen.getByLabelText('Burst sell delta else 2'), { target: { value: '0.85' } });
    expect(screen.getByText(/under the one before it/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Burst sell delta else 2'), { target: { value: '0.7' } });
    expect(burstSellWords({ ...SET, delta: 0.98, deltaElse: 0.9, deltaElse2: 0.8 })).toMatch(/the one nearest 0\.9, else 0\.8\):/);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveBurstSell).toHaveBeenCalledWith({ ...SET, delta: 0.9, deltaElse: 0.8, deltaElse2: 0.7 }));
  });

  it('[critical] the limits (18 Dec 2026, "max limit 2"): typed, saved, said; blank: none, not sent; a wrong one refused', async () => {
    const { unmount } = render(<BurstSellCard accounts={NAMES} />);
    const open = await screen.findByLabelText('Burst sell max open'), day = screen.getByLabelText('Burst sell max a day');
    expect(open).toHaveValue(null);
    fireEvent.change(open, { target: { value: '0' } });
    expect(screen.getByText(/most open at once is a whole number/)).toBeInTheDocument();
    fireEvent.change(open, { target: { value: '2' } });
    fireEvent.change(day, { target: { value: '2.5' } });
    expect(screen.getByText(/most sales a day is a whole number/)).toBeInTheDocument();
    fireEvent.change(day, { target: { value: '2' } });
    expect(screen.getByText(/At most 2 open at once and 2 a day on each account/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveBurstSell).toHaveBeenCalledWith({ ...SET, maxOpen: 2, maxPerDay: 2 }));
    unmount();
    expect(burstSellWords(SET)).not.toMatch(/At most/);
    getBurstSell.mockResolvedValue(view({ ...SET, maxPerDay: 3 }));
    render(<BurstSellStatus accounts={NAMES} />);
    expect(await screen.findByText(/at most 3 a day/)).toBeInTheDocument();
  });

  it('[critical] the margin each account needs: BTC ÷ leverage a lot, at each time band\'s lots, beside its free balance -- enough, short, or not read', async () => {
    render(<BurstSellCard accounts={NAMES} />);
    const table = await screen.findByRole('table', { name: 'Burst sell margin' });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Account', 'Before 11:00', 'From 11:00', 'Free now', 'Enough?']);
    const [, high, medium, third, all] = within(table).getAllByRole('row');
    // 44,000 ÷ 20 × 0.001 = $2.20 a lot: 15 lots $33.00 = ₹2,805; 10 lots $22.00 = ₹1,870.
    expect(high).toHaveTextContent(/High\s*₹2,805 \$33\.00 · 15 lots\s*₹1,870 \$22\.00 · 10 lots\s*₹4,250 \$50\.00\s*Enough, uses 66%/);
    expect(medium).toHaveTextContent(/Medium.*₹170 \$2\.00\s*Short by ₹2,635/);
    expect(third).toHaveTextContent(/#3.*not read yet\s*—/);
    expect(all).toHaveTextContent(/All 3\s*₹8,415 \$99\.00 · 45 lots\s*₹5,610 \$66\.00 · 30 lots/);
    expect(screen.getByText(/One lot at 20×: ₹187 \(\$2\.20\), with BTC at \$44,000/)).toBeInTheDocument();
    // As typed, before it is saved: twice the leverage, half the margin; only the accounts chosen.
    fireEvent.change(screen.getByLabelText('Burst sell leverage'), { target: { value: '40' } });
    fireEvent.click(within(screen.getByRole('group', { name: 'Burst sell accounts' })).getByRole('button', { name: 'High' }));
    const now = within(screen.getByRole('table', { name: 'Burst sell margin' })).getAllByRole('row');
    expect(now).toHaveLength(2);
    expect(now[1]).toHaveTextContent(/High\s*₹1,403 \$16\.50 · 15 lots/);
  });

  it('[critical] the close-out at the leverage: said at 20×, a warning at 200× that the stop is pulled in', async () => {
    render(<BurstSellCard accounts={NAMES} />);
    const line = await screen.findByLabelText('Burst sell close-out');
    expect(line).toHaveTextContent('At 20×, Delta would close the sale once the option is 1,100 points over the price sold (BTC about 2.5% against it). The 40% stop comes first on options sold up to 2,475.');
    expect(line).not.toHaveAttribute('role', 'alert');
    fireEvent.change(screen.getByLabelText('Burst sell leverage'), { target: { value: '200' } });
    expect(screen.getByLabelText('Burst sell close-out')).toHaveTextContent(/110 points over the price sold \(BTC about 0\.3% against it\)\. The 40% stop only fits on options sold under 248/);
    expect(screen.getByLabelText('Burst sell close-out')).toHaveAttribute('role', 'alert');
  });

  it('[critical] a figure that will not read: said, not saved; the server\'s own refusal shown', async () => {
    render(<BurstSellCard accounts={NAMES} />);
    await screen.findByLabelText('Burst sell leverage');
    for (const [box, bad, good, why] of [
      ['leverage', '0', '20', 'The leverage is a whole number, 1 to 200.'], ['lots', '', '10', 'The lots are a whole number, 1 to 500.'], ['delta', '1', '0.98', 'The delta is 0.50 to 0.99.'],
      ['stop', '2', '40', 'The stop is 5% to 300% over the price sold.'], ['trail after', '', '30', 'The trail starts 1% to 95% under the price sold and stays 1% to 500% over the lowest offer, or both blank.'],
      ['first sale', '15:00', '', 'The first sale comes before the last sale (the session runs 17:30 to 17:29).'],
    ] as const) {
      fireEvent.change(screen.getByLabelText(`Burst sell ${box}`), { target: { value: bad } });
      expect(screen.getByRole('alert')).toHaveTextContent(why);
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
      fireEvent.change(screen.getByLabelText(`Burst sell ${box}`), { target: { value: good } });
      expect(screen.queryByRole('alert')).toBeNull();
    }
    saveBurstSell.mockRejectedValueOnce(new Error('Refused by the server.'));
    fireEvent.change(screen.getByLabelText('Burst sell stop'), { target: { value: '50' } });
    fireEvent.change(screen.getByLabelText('Burst sell trail after'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Burst sell trail over low'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Burst sell cost after'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Burst sell target'), { target: { value: '40' } });
    // Its own trigger and checks (17 Dec 2026).
    fireEvent.change(screen.getByLabelText('Burst sell hits'), { target: { value: '5' } });
    expect(screen.getByRole('alert')).toHaveTextContent('The hits are a whole number, 10 to 2,000.');
    fireEvent.change(screen.getByLabelText('Burst sell hits'), { target: { value: '100' } });
    fireEvent.change(screen.getByLabelText('Burst sell 15-min move'), { target: { value: '25' } });
    expect(screen.getByRole('alert')).toHaveTextContent('The 15-minute move line is 0% to 20%, or blank (not checked).');
    fireEvent.change(screen.getByLabelText('Burst sell 15-min move'), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('Burst sell volume'), { target: { value: '3.5' } });
    fireEvent.change(screen.getByLabelText('Burst sell iv'), { target: { value: '80' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Refused by the server.')).toBeInTheDocument();
    expect(saveBurstSell.mock.calls[0]![0]).toEqual({ ...SET, hits: 100, move15Max: 1, volMax: 3.5, ivMax: 80, stopPct: 50, costAfterPct: null, trail: null, targetPct: 40 });
  });

  it('[critical] the sales: what was sold at which burst, its margin, stop now, bought back, why, net; a skipped burst with why; the hits on its own trigger; a sale from before it marked with the rule it followed', async () => {
    getBurstSell.mockResolvedValue(view({ ...SET, on: true }, [
      row({}), row({ id: 2, account: 2, status: 'open', exit: null, exitAt: null, exitWhy: null, netInr: null, stopNow: 900, askNow: 700, openNetInr: -50 }),
      row({ id: 3, account: null, burst: 'CE', side: 'PE', status: 'skipped', skipWhy: 'flow rising 8.00, not under 7', strike: null, lots: null }),
      row({ id: 4, ruleNo: 2, triggerAt: T - 86_400_000 }),
    ]));
    render(<BurstSellCard accounts={NAMES} />);
    const [, a, b, c, d] = within(await screen.findByRole('table', { name: 'Burst sales' })).getAllByRole('row');
    expect(d).toHaveTextContent(/High\s*PE · R2\s*104/);
    expect(a).toHaveTextContent(/10:02\s*High\s*PE\s*104\s*CE 42,000 Δ0\.98\s*15\s*₹2,806 20×\s*1300\.0 10:03\s*—\s*905\.0 10:13\s*Trailed stop\s*\+₹443/);
    expect(b).toHaveTextContent(/Medium.*900\.0\s*offer 700\.0\s*Open\s*−₹50\.00/);
    expect(c).toHaveTextContent('Skipped: flow rising 8.00, not under 7');
    expect(screen.getByLabelText('Burst sell totals')).toHaveTextContent(/Net today \(paper\)\s*\+₹443\s*1 closed \(1 won\)\s*Open now\s*1\s*−₹50\.00 at the offer\s*Bursts sold\s*1\s*2 sales · 1 skipped\s*Margin held\s*₹2,806/);
    expect(screen.getByLabelText('Burst sell hits now')).toHaveTextContent(/Stops hit in the last 3 min.*CE 80\/80.*PE 3\/80\s*last burst 10:03/);
    expect(screen.getByRole('meter', { name: 'CE hits' })).toHaveAttribute('aria-valuenow', '80');
    fireEvent.click(screen.getByRole('button', { name: '7 days' }));
    await waitFor(() => expect(getBurstSell).toHaveBeenLastCalledWith(7));
  });

  it('[critical] the phone: to read only -- the badge, the margin and the sales as cards; no price of BTC: said; a server from before it: said', async () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('760px'), addEventListener: () => undefined, removeEventListener: () => undefined }));
    try {
      getBurstSell.mockResolvedValue(view({ ...SET, on: true }, [row({})]));
      const { unmount } = render(<BurstSellStatus accounts={NAMES} />);
      const margin = await screen.findByRole('list', { name: 'Burst sell margin' });
      expect(within(margin).getAllByRole('listitem')[0]).toHaveTextContent(/High\s*Enough, uses 66%\s*Before 11:00\s*₹2,805.*From 11:00\s*₹1,870.*Free now\s*₹4,250/);
      expect(within(screen.getByRole('list', { name: 'Burst sales' })).getByRole('listitem')).toHaveTextContent(/High · CE sold\s*\+₹443.*Margin\s*₹2,806 at 20×/);
      expect(screen.getByLabelText('Burst sell status')).toHaveTextContent('Paper Δ0.98 · 20× · 10 lots an account · no target, stop +40%, at the price sold once 30% under it, then 50% over the lowest from −30%');
      expect(screen.queryByRole('switch')).toBeNull();
      expect(screen.queryByRole('table')).toBeNull();
      unmount();
      getBurstSell.mockResolvedValue(view(SET, [], { reading: { at: T, spot: null, watching: false, trigger: null } }));
      const second = render(<BurstSellStatus accounts={NAMES} />);
      expect(await screen.findByText(/No BTC price right now/)).toBeInTheDocument();
      second.unmount();
      getBurstSell.mockResolvedValue({});
      render(<BurstSellStatus />);
      expect(await screen.findByText('Burst sell: not on this server yet.')).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('the rule in words', () => {
    expect(burstSellWords({ ...SET, accounts: [1], volMax: 3.5, move15Max: 1, targetPct: 50, firstEntry: '07:00' })).toMatch(/^When 80 of the desk's sales on one side \(all accounts together\) are stopped out or BTC-move exited within 3 min and the last 15 minutes' volume is not over 3\.5× its 4-hour normal and BTC has not already moved over 1% that way in the last 15 minutes, the OTHER.*10 lots on each account chosen at 20×.*150% before 11:00, 100% after.*50% over the lowest offer; or at 50% under.*no sale before 07:00 or from 14:00\. Paper/s);
    expect(burstSellWords({ ...SET, mode: 'live' })).toMatch(/Live: a real sale on Delta.*session loss limit/);
  });
});
