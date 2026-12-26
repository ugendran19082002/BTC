import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/**
 * The burst buy card (owner, 15 Dec 2026): off by default; paper or live; exit rows added and taken off, each its lots,
 * target, stop, time and trail (move / step, pt or %); Save; the hits now and the day's buys row by row.
 */
const getBurstBuy = vi.fn();
const saveBurstBuy = vi.fn();
vi.mock('@/api/desk', async (orig) => ({
  ...(await orig<typeof import('@/api/desk')>()),
  getBurstBuy: (...a: unknown[]) => getBurstBuy(...a),
  saveBurstBuy: (...a: unknown[]) => saveBurstBuy(...a),
}));
const { BurstBuyCard, BurstBuyStatus, burstBuyWords, fromDraft, legWords, sizeWords } = await import('@/components/trade/BurstBuyCard');

const LEG = { lots: 100, targetPct: 100, stopPct: 50, holdMin: 120, trail: null };
const OFF = { on: false, mode: 'paper' as const, hits: 125, windowMin: 3, rearmMin: 30, flowMax: 2, blowMax: null, moveMax: null, volMax: null, move15Max: null, ivMax: null, delta: 0.6, legs: [LEG], lastEntry: '17:20' };
const T = Date.parse('2026-12-15T10:03:00+05:30');
const row = (x: object) => ({
  id: 1, account: 1, mode: 'paper', side: 'CE', triggerAt: T - 30_000, hits: 131, flow: 0.4, leg: 1, legs: 3, rule: { lots: 4, targetPct: 100, stopPct: 50, holdMin: null, trail: null },
  status: 'closed', skipWhy: null, symbol: 'C-BTC-45000-151226', strike: 45_000, delta: 0.61, lots: 4,
  entryAt: T, entry: 100, exitAt: T + 600_000, exit: 201, exitWhy: 'target', grossInr: 34.3, chargesInr: 3, netInr: 798.5, tradeId: null, peak: 201, stopNow: 50, ...x,
});
const view = (setting: object = OFF, buys: object[] = [], totals = { bought: 0, rows: 0, open: 0, skipped: 0, closed: 0, wins: 0, net: 0, openNet: 0 }) => ({
  setting, reading: { at: T, watching: true, hits: { CE: 12, PE: 3 }, lastTrigger: { CE: T - 30_000, PE: null } }, days: 1, buys, totals,
});

beforeEach(() => {
  getBurstBuy.mockReset(); saveBurstBuy.mockReset();
  getBurstBuy.mockResolvedValue(view());
  saveBurstBuy.mockImplementation(async (setting) => ({ ok: true, setting }));
});

const draftOf = () => ({ on: true, mode: 'paper' as const, hits: '125', windowMin: '3', rearmMin: '30', flowMax: '2', blowMax: '', moveMax: '', volMax: '', delta: '0.6', lastEntry: '17:20', legs: [{ lots: '4', targetPct: '100', stopPct: '50', holdMin: '', move: '', by: '', unit: 'pt' as const, accounts: null }] });
const turnOn = async () => fireEvent.click(await screen.findByRole('switch', { name: /^Burst buy/ }));

describe('Burst buy', () => {
  it('[critical] off by default, paper, no figures until on; the hits now still shown', async () => {
    render(<BurstBuyCard />);
    const sw = await screen.findByRole('switch', { name: /^Burst buy \(paper\)/ });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('radio', { name: 'Paper' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText(/No order is sent to Delta/)).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'Burst buy exit rows' })).toBeNull();
    expect(screen.getByLabelText('Burst buy now')).toHaveTextContent('Stops hit in the last 3 min, all accounts together · rule off');
    expect(screen.getByLabelText('Burst buy now')).toHaveTextContent(/CE 12\/125\s*last burst 10:02/);
    expect(screen.getByLabelText('Burst buy now')).toHaveTextContent(/PE 3\/125\s*no burst yet/);
    expect(screen.getByRole('meter', { name: 'CE hits' })).toHaveAttribute('aria-valuenow', '12');
    expect(screen.getByText('No trigger today.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('[critical] the owner\'s split: 12 lots in 3 rows -- 4 and 4 at +100%, 4 held to the end with no target and a trail -- saved as rows', async () => {
    render(<BurstBuyCard />);
    await turnOn();
    fireEvent.change(screen.getByLabelText('Row 1 lots'), { target: { value: '4' } });
    fireEvent.change(screen.getByLabelText('Row 1 hold min'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '+ Add row' }));
    fireEvent.click(screen.getByRole('button', { name: '+ Add row' }));
    expect(screen.getByLabelText('Burst buy total lots')).toHaveTextContent('Total 12 lots in 3 rows');
    fireEvent.change(screen.getByLabelText('Row 3 target %'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Row 3 trail in'), { target: { value: 'pct' } });
    fireEvent.change(screen.getByLabelText('Row 3 trail move'), { target: { value: '50' } });
    fireEvent.change(screen.getByLabelText('Row 3 trail by'), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveBurstBuy).toHaveBeenCalledWith({
      ...OFF, on: true,
      legs: [
        { lots: 4, targetPct: 100, stopPct: 50, holdMin: null, trail: null },
        { lots: 4, targetPct: 100, stopPct: 50, holdMin: null, trail: null },
        { lots: 4, targetPct: null, stopPct: 50, holdMin: null, trail: { move: 50, by: 25, unit: 'pct' } },
      ],
    }));
  });

  it('[critical] Save changes the open buys at once (24 Dec 2026, owner: "setting update pana ... trades reflect aakunum udana instant"): said before and after', async () => {
    getBurstBuy.mockResolvedValue(view({ ...OFF, on: true }, [row({ status: 'open', exit: null, exitWhy: null })], { bought: 1, rows: 1, open: 1, skipped: 0, closed: 0, wins: 0, net: 0, openNet: 0 }));
    saveBurstBuy.mockImplementation(async (setting) => ({ ok: true, setting, applied: 4 }));
    render(<BurstBuyCard />);
    expect(await screen.findByLabelText('Open burst buys and this save')).toHaveTextContent('1 burst buy is open: Save changes its SL, target and trail at once (lots stay as bought).');
    fireEvent.change(screen.getByLabelText('Row 1 stop %'), { target: { value: '55' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByLabelText('Open burst buys and this save')).toHaveTextContent('Saved. 4 open burst buys took the new SL, target and trail now.'));
  });

  it('a row taken off; the last one cannot be', async () => {
    render(<BurstBuyCard />);
    await turnOn();
    expect(screen.getByRole('button', { name: 'Remove row 1' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '+ Add row' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove row 1' }));
    expect(screen.getByLabelText('Burst buy total lots')).toHaveTextContent('Total 4 lots in 1 row');
  });

  it('[critical] live: said in red, Save says "live orders", and live is what is sent', async () => {
    render(<BurstBuyCard />);
    await turnOn();
    fireEvent.click(screen.getByRole('radio', { name: 'Live' }));
    expect(screen.getByText(/real buy order on Delta at the offer \(\+2%, or \+5% with Buy at once; 30 s to fill\).*Real money/)).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: /^Burst buy \(LIVE\)/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save — live orders' }));
    await waitFor(() => expect(saveBurstBuy).toHaveBeenCalledWith({ ...OFF, on: true, mode: 'live' }));
  });

  it('a figure that will not read: said with its row, and Save held; a trail with no stop refused', async () => {
    render(<BurstBuyCard />);
    await turnOn();
    fireEvent.change(screen.getByLabelText('Row 1 stop %'), { target: { value: '100' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Row 1: the stop is 5% to 95%, or blank (none).');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Row 1 stop %'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Row 1 trail move'), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText('Row 1 trail by'), { target: { value: '5' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Row 1: a trail moves the stop: give the stop too.');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('switch', { name: /^Burst buy/ })).toHaveAttribute('aria-checked', 'false');
  });

  it('[critical] the day\'s buys row by row: row, lots, bought, stop now, sold, out by, net; skipped with why; live marked; totals', async () => {
    getBurstBuy.mockResolvedValue(view({ ...OFF, on: true }, [
      row({}),
      row({ id: 3, leg: 3, status: 'open', exit: null, exitAt: null, exitWhy: null, netInr: null, bidNow: 180, openNetInr: 250, stopNow: 150, mode: 'live' }),
      row({ id: 2, side: 'PE', leg: null, legs: null, rule: null, status: 'skipped', skipWhy: 'flow rising 2.40, not under 2', flow: 2.4, strike: null, entry: null }),
    ], { bought: 1, rows: 2, open: 1, skipped: 1, closed: 1, wins: 1, net: 798.5, openNet: 250 }));
    render(<BurstBuyCard />);
    const table = await screen.findByRole('table', { name: 'Burst buys' });
    const [, first, second, third] = within(table).getAllByRole('row');
    expect(first).toHaveTextContent(/10:02\s*#1\s*CE\s*1\/3\s*131\s*0\.40\s*—\s*—\s*—\s*—\s*—\s*45,000 Δ0\.61\s*4\s*100\.0 10:03\s*—\s*201\.0 10:13\s*Target\s*\+₹799/);
    expect(second).toHaveTextContent(/LIVE.*3\/3.*150\.0\s*bid 180\.0\s*Open\s*\+₹250/);
    expect(third).toHaveTextContent('Skipped: flow rising 2.40, not under 2');
    expect(screen.getByLabelText('Burst buy totals')).toHaveTextContent(/Net today\s*\+₹799\s*1 closed \(1 won\)\s*Open now\s*1\s*\+₹250 at the bid\s*Bought\s*1\s*2 rows\s*Skipped\s*1/);
  });

  it('the range: 7 days asked for', async () => {
    render(<BurstBuyCard />);
    fireEvent.click(await screen.findByRole('button', { name: '7 days' }));
    await waitFor(() => expect(getBurstBuy).toHaveBeenLastCalledWith(7));
  });

  it('[critical] one setting for the whole desk: every account named, each buy under its account', async () => {
    getBurstBuy.mockResolvedValue(view({ ...OFF, on: true }, [row({}), row({ id: 2, account: 2 }), row({ id: 3, account: 9 })]));
    render(<BurstBuyCard accounts={[{ id: 1, name: 'High' }, { id: 2, name: 'Medium' }]} />);
    expect(await screen.findByLabelText('Burst buy accounts')).toHaveTextContent('One setting for the whole desk: every account (High, Medium) buys the rows\' lots.');
    const table = screen.getByRole('table', { name: 'Burst buys' });
    expect(within(table).getByRole('columnheader', { name: 'Account' })).toBeInTheDocument();
    expect(within(table).getByText('High')).toBeInTheDocument();
    expect(within(table).getByText('Medium')).toBeInTheDocument();
    expect(within(table).getByText('#9')).toBeInTheDocument();
    expect(getBurstBuy).toHaveBeenCalledWith(1);
  });

  it('[critical] each row its accounts: All by default; a name chosen buys that row on it only; none left is All again; kept with the setting', async () => {
    getBurstBuy.mockResolvedValue(view({ ...OFF, on: true, legs: [{ lots: 25, targetPct: 100, stopPct: 50, holdMin: null, trail: null }] }));
    render(<BurstBuyCard accounts={[{ id: 1, name: 'High' }, { id: 2, name: 'Medium' }]} />);
    const pick = await screen.findByRole('group', { name: 'Row 1 accounts' });
    expect(within(pick).getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('Burst buy total lots')).toHaveTextContent('Total 25 lots in 1 row · each trigger: High 25, Medium 25');
    fireEvent.click(within(pick).getByRole('button', { name: 'Medium' }));
    expect(within(pick).getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'false');
    expect(within(pick).getByRole('button', { name: 'Medium' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('Burst buy total lots')).toHaveTextContent('each trigger: High 0, Medium 25');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveBurstBuy).toHaveBeenCalled());
    expect(saveBurstBuy.mock.calls[0]![0].legs).toEqual([{ lots: 25, targetPct: 100, stopPct: 50, holdMin: null, trail: null, accounts: [2] }]);
    // Medium off again: no account left is every account.
    fireEvent.click(within(screen.getByRole('group', { name: 'Row 1 accounts' })).getByRole('button', { name: 'Medium' }));
    expect(within(screen.getByRole('group', { name: 'Row 1 accounts' })).getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true');
    expect(legWords({ lots: 5, targetPct: 100, stopPct: 50, holdMin: null, trail: null, accounts: [1, 7] }, [{ id: 1, name: 'High' }])).toBe('5 lots: +100%, −50%, to the end · on High, #7');
  });

  it('[critical] stop to entry with a second step (24 Dec 2026): saved with its steps, said in words, refused when it is not higher', () => {
    const leg = { lots: '20', targetPct: '', stopPct: '60', holdMin: '', move: '60', by: '30', unit: 'entry' as const, accounts: null, move2: '80', by2: '' };
    const out = fromDraft({ ...draftOf(), legs: [leg] });
    expect(out.why).toBeNull();
    expect(out.setting!.legs[0]!.trail).toEqual({ move: 60, by: 30, unit: 'entry', more: [{ move: 80, by: 0 }] });
    expect(legWords(out.setting!.legs[0]!)).toBe('20 lots: no target, −60% stop to entry +30% from +60%, to entry from +80%, to the end');
    expect(fromDraft({ ...draftOf(), legs: [{ ...leg, move2: '50' }] }).why).toMatch(/second step starts higher than the first/);
    expect(fromDraft({ ...draftOf(), legs: [{ ...leg, move2: '', by2: '' }] }).setting!.legs[0]!.trail).toEqual({ move: 60, by: 30, unit: 'entry' });
    // Another kind of trail keeps no second step.
    expect(fromDraft({ ...draftOf(), legs: [{ ...leg, unit: 'peak' as const, move: '100', by: '20' }] }).setting!.legs[0]!.trail).toEqual({ move: 100, by: 20, unit: 'peak' });
  });

  it('[critical] stop to entry with a third and fourth step (26 Dec 2026): boxes on the card, saved in order, kept when loaded, refused out of order', async () => {
    const leg = { lots: '15', targetPct: '', stopPct: '60', holdMin: '', move: '40', by: '20', unit: 'entry' as const, accounts: null, move2: '60', by2: '40', move3: '100', by3: '70', move4: '', by4: '' };
    const out = fromDraft({ ...draftOf(), legs: [leg] });
    expect(out.why).toBeNull();
    expect(out.setting!.legs[0]!.trail).toEqual({ move: 40, by: 20, unit: 'entry', more: [{ move: 60, by: 40 }, { move: 100, by: 70 }] });
    expect(legWords(out.setting!.legs[0]!)).toBe('15 lots: no target, −60% stop to entry +20% from +40%, to entry +40% from +60%, to entry +70% from +100%, to the end');
    expect(fromDraft({ ...draftOf(), legs: [{ ...leg, move4: '150', by4: '120' }] }).setting!.legs[0]!.trail!.more).toEqual([{ move: 60, by: 40 }, { move: 100, by: 70 }, { move: 150, by: 120 }]);
    expect(fromDraft({ ...draftOf(), legs: [{ ...leg, move3: '50' }] }).why).toMatch(/third step starts higher than the second/);
    expect(fromDraft({ ...draftOf(), legs: [{ ...leg, move2: '', by2: '' }] }).why).toMatch(/third step needs the second step first/);
    // The live setting with three steps loads into the boxes and saves back unchanged.
    getBurstBuy.mockResolvedValue(view({ ...OFF, on: true, legs: [{ lots: 15, targetPct: null, stopPct: 60, holdMin: null, trail: { move: 40, by: 20, unit: 'entry', more: [{ move: 60, by: 40 }, { move: 100, by: 70 }] } }] }, []));
    render(<BurstBuyCard />);
    expect(await screen.findByLabelText('Row 1 third step at')).toHaveValue(100);
    expect(screen.getByLabelText('Row 1 third step lock')).toHaveValue(70);
    expect(screen.getByLabelText('Row 1 fourth step at')).toHaveValue(null);
    fireEvent.change(screen.getByLabelText('Row 1 fourth step at'), { target: { value: '150' } });
    fireEvent.change(screen.getByLabelText('Row 1 fourth step lock'), { target: { value: '120' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveBurstBuy).toHaveBeenCalled());
    expect(saveBurstBuy.mock.calls.at(-1)![0].legs[0].trail).toEqual({ move: 40, by: 20, unit: 'entry', more: [{ move: 60, by: 40 }, { move: 100, by: 70 }, { move: 150, by: 120 }] });
  });

  it('[critical] the phone\'s glance: live or off, the hits now (all accounts together), the buys by account; nothing to set', async () => {
    getBurstBuy.mockResolvedValue(view({ ...OFF, on: true, mode: 'live', hits: 125, legs: [{ lots: 25, targetPct: 100, stopPct: 50, holdMin: null, trail: null }] }, [row({ account: 2 })]));
    render(<BurstBuyStatus accounts={[{ id: 2, name: 'Medium' }]} />);
    const box = await screen.findByLabelText('Burst buy status');
    expect(box).toHaveTextContent('LIVE · 125 hits in 3 min · 25 lots: +100%, −50%, to the end');
    expect(screen.getByLabelText('Burst buy now')).toHaveTextContent(/Stops hit in the last 3 min, all accounts together\s*CE 12\/125/);
    expect(within(screen.getByRole('table', { name: 'Burst buys' })).getByText('Medium')).toBeInTheDocument();
    expect(screen.queryByRole('switch')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '7 days' }));
    await waitFor(() => expect(getBurstBuy).toHaveBeenLastCalledWith(7));
  });

  it('[critical] not blown up: blank is off; a line typed is kept, said in words; each buy shows its 07:00 delta-0.14 strike\'s rise', async () => {
    getBurstBuy.mockResolvedValue(view({ ...OFF, on: true }, [row({ blow: 70 }), row({ id: 2, blow: null })]));
    render(<BurstBuyCard />);
    const box = await screen.findByLabelText('Burst buy blown up');
    expect(box).toHaveValue(null);
    fireEvent.change(box, { target: { value: '60' } });
    expect(screen.getByText(/and the side is not blown up \(its 07:00 delta-0\.14 strike up 60% or less\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveBurstBuy).toHaveBeenCalled());
    expect(saveBurstBuy.mock.calls[0]![0].blowMax).toBe(60);
    const table = screen.getByRole('table', { name: 'Burst buys' });
    expect(within(table).getByRole('columnheader', { name: '07:00 Δ0.14' })).toBeInTheDocument();
    expect(within(table).getByText('+70%')).toBeInTheDocument();
    expect(fromDraft({ ...draftOf(), blowMax: '-5' }).why).toBe('The blown-up line is 0% to 10,000%, or blank (not checked).');
    expect(fromDraft({ ...draftOf(), blowMax: '' }).setting?.blowMax).toBeNull();
  });

  it('[critical] not late (owner: "Wide 4h ≤ 1.5%"): blank is off; a line typed is kept, said in words; each buy shows BTC\'s 4-hour move toward its side', async () => {
    getBurstBuy.mockResolvedValue(view({ ...OFF, on: true }, [row({ move4h: 1.2 }), row({ id: 2, move4h: null })]));
    render(<BurstBuyCard />);
    const box = await screen.findByLabelText('Burst buy 4h move');
    expect(box).toHaveValue(null);
    fireEvent.change(box, { target: { value: '1.5' } });
    expect(screen.getByText(/and BTC has not already moved over 1\.5% toward the side in the last 4 hours/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveBurstBuy).toHaveBeenCalled());
    expect(saveBurstBuy.mock.calls[0]![0].moveMax).toBe(1.5);
    const table = screen.getByRole('table', { name: 'Burst buys' });
    expect(within(table).getByRole('columnheader', { name: 'BTC 4h' })).toBeInTheDocument();
    expect(within(table).getByText('+1.20%')).toBeInTheDocument();
    expect(fromDraft({ ...draftOf(), moveMax: '60' }).why).toBe('The 4-hour move line is 0% to 50%, or blank (not checked).');
    expect(fromDraft({ ...draftOf(), moveMax: '' }).setting?.moveMax).toBeNull();
  });

  it('[critical] the volume check (owner: "+ volume check (> 3.5 times)"): blank is off; a line typed is kept, said in words; each buy shows its volume ×', async () => {
    getBurstBuy.mockResolvedValue(view({ ...OFF, on: true }, [row({ vol: 2.08 }), row({ id: 2, vol: null })]));
    render(<BurstBuyCard />);
    const box = await screen.findByLabelText('Burst buy volume');
    expect(box).toHaveValue(null);
    fireEvent.change(box, { target: { value: '3.5' } });
    expect(screen.getByText(/and the last 15 minutes' volume is not over 3\.5× its 4-hour normal/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveBurstBuy).toHaveBeenCalled());
    expect(saveBurstBuy.mock.calls[0]![0].volMax).toBe(3.5);
    const table = screen.getByRole('table', { name: 'Burst buys' });
    expect(within(table).getByRole('columnheader', { name: 'Vol ×' })).toBeInTheDocument();
    expect(within(table).getByText('2.08')).toBeInTheDocument();
    expect(fromDraft({ ...draftOf(), volMax: '0.2' }).why).toBe('The volume line is 0.5 to 100 times, or blank (not checked).');
    expect(fromDraft({ ...draftOf(), volMax: '' }).setting?.volMax).toBeNull();
  });

  it('[critical] the 15-minute move and IV checks (17 Dec 2026): blank is off; typed, kept, said in words; each buy shows them; one rule, a buy of the old second rule still marked R2', async () => {
    getBurstBuy.mockImplementation(async () => view({ ...OFF, on: true }, [row({ ruleNo: 2 }), row({ id: 2, move15: 0.42, iv: 61.5 })]));
    render(<BurstBuyCard />);
    const m15 = await screen.findByLabelText('Burst buy 15-min move');
    expect(getBurstBuy).toHaveBeenCalledWith(1);
    expect(m15).toHaveValue(null);
    expect(screen.getByLabelText('Burst buy iv')).toHaveValue(null);
    expect(screen.queryByText(/rule 2/i)).toBeNull();
    fireEvent.change(m15, { target: { value: '25' } });
    expect(screen.getByRole('alert')).toHaveTextContent('The 15-minute move line is 0% to 20%, or blank (not checked).');
    fireEvent.change(m15, { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('Burst buy iv'), { target: { value: '80' } });
    expect(screen.getByText(/and BTC has not already moved over 1% toward the side in the last 15 minutes and the at-the-money IV is not over 80%, buy that side/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveBurstBuy).toHaveBeenCalled());
    expect(saveBurstBuy.mock.calls[0]).toHaveLength(1);
    expect(saveBurstBuy.mock.calls[0]![0]).toMatchObject({ move15Max: 1, ivMax: 80 });
    expect(saveBurstBuy.mock.calls[0]![0]).not.toHaveProperty('alsoRule1');
    const table = screen.getByRole('table', { name: 'Burst buys' });
    expect(within(table).getAllByText('R2')).toHaveLength(1);
    expect(within(table).getByRole('columnheader', { name: 'BTC 15m' })).toBeInTheDocument();
    expect(within(table).getByText('+0.42%')).toBeInTheDocument();
    expect(within(table).getByText('61.5%')).toBeInTheDocument();
    expect(fromDraft({ ...draftOf(), ivMax: '0' }).why).toBe('The IV line is 1% to 500%, or blank (not checked).');
    expect(fromDraft(draftOf()).setting).toMatchObject({ move15Max: null, ivMax: null });
  });

  it('[critical] the late trail and first burst a side only (16 Dec 2026): off by default; on, saved and said; a bad late trail refused', async () => {
    getBurstBuy.mockImplementation(async () => view({ ...OFF, on: true }));
    render(<BurstBuyCard />);
    const late = await screen.findByRole('switch', { name: /Late trail \(before expiry\)/ });
    const first = screen.getByRole('switch', { name: /First burst a side only/ });
    expect(late).toHaveAttribute('aria-checked', 'false');
    expect(first).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByLabelText('Burst buy late trail from')).toBeNull();
    fireEvent.click(late);
    expect(screen.getByLabelText('Burst buy late trail from')).toHaveValue('16:30');
    expect(screen.getByLabelText('Burst buy late trail %')).toHaveValue(30);
    fireEvent.click(first);
    expect(screen.getByText(/On: a side's second burst in the same session is skipped/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveBurstBuy).toHaveBeenCalled());
    expect(saveBurstBuy.mock.calls[0]![0]).toMatchObject({ lateTrail: { at: '16:30', pct: 30 }, firstOnly: true });
    const d = { on: true, mode: 'paper' as const, hits: '100', windowMin: '5', rearmMin: '30', flowMax: '7', blowMax: '', moveMax: '', volMax: '', delta: '0.7', lastEntry: '17:20', legs: [{ lots: '5', targetPct: '50', stopPct: '40', holdMin: '', move: '', by: '', unit: 'pt' as const, accounts: null }] };
    const off = fromDraft(d).setting!;
    expect(off).not.toHaveProperty('lateTrail');
    expect(off).not.toHaveProperty('firstOnly');
    expect(fromDraft({ ...d, late: { on: true, at: '17:40', pct: '30' } }).why).toBe('The late trail starts at a time before 17:29, HH:MM.');
    expect(fromDraft({ ...d, late: { on: true, at: '16:30', pct: '99' } }).why).toBe('The late trail is 5% to 95% under the best bid.');
    expect(fromDraft({ ...d, late: { on: false, at: '16:30', pct: '99' } }).setting).not.toHaveProperty('lateTrail');
    expect(burstBuyWords({ ...off, lateTrail: { at: '16:30', pct: 30 }, firstOnly: true })).toMatch(/From 16:30, a row still held is sold 30% under its best bid since then\. Only the first burst a side in a session is bought\.$/);
  });

  it('[critical] buy at once (owner, 22 Dec 2026: "jump aaka thaduka"): off by default; on, saved and said in words', async () => {
    getBurstBuy.mockImplementation(async () => view({ ...OFF, on: true }));
    render(<BurstBuyCard />);
    const fast = await screen.findByRole('switch', { name: /Buy at once/ });
    expect(fast).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(/Off: sent at the next minute, at the offer \+ 2%, chased to \+ 10%/)).toBeInTheDocument();
    fireEvent.click(fast);
    expect(screen.getByText(/On: sent the moment the burst is counted, at the offer \+ 5%, chased to \+ 15%/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveBurstBuy).toHaveBeenCalled());
    expect(saveBurstBuy.mock.calls[0]![0]).toMatchObject({ fast: true });
    const d = { on: true, mode: 'paper' as const, hits: '100', windowMin: '5', rearmMin: '30', flowMax: '7', blowMax: '', moveMax: '', volMax: '', delta: '0.7', lastEntry: '17:20', legs: [{ lots: '5', targetPct: '50', stopPct: '40', holdMin: '', move: '', by: '', unit: 'pt' as const, accounts: null }] };
    const off = fromDraft(d).setting!;
    expect(off).not.toHaveProperty('fast');
    expect(burstBuyWords(off)).toMatch(/at the next minute, at the offer \+ 2% \(chased to \+ 10%\)/);
    expect(burstBuyWords({ ...off, fast: true })).toMatch(/at once, at the offer \+ 5% \(chased to \+ 15%\)/);
  });

  it('[critical] lots by time of day (16 Dec 2026): off by default; on, the replay\'s 150 / 100 / 50 bands filled, each saying its lots; saved; bad bands refused', async () => {
    getBurstBuy.mockImplementation(async () => view({ ...OFF, on: true, legs: [{ lots: 7, targetPct: null, stopPct: 50, holdMin: null, trail: null }, { lots: 3, targetPct: 300, stopPct: 50, holdMin: null, trail: null }] }));
    render(<BurstBuyCard />);
    const sw = await screen.findByRole('switch', { name: /Lots by time of day/ });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByLabelText('Burst buy lots band 1')).toBeNull();
    fireEvent.click(sw);
    expect(screen.getByLabelText('Burst buy lots band 1 before')).toHaveValue('11:00');
    expect(screen.getByLabelText('Burst buy lots band 1')).toHaveTextContent('15 lots');
    expect(screen.getByLabelText('Burst buy lots band 2')).toHaveTextContent('10 lots');
    expect(screen.getByLabelText('Burst buy lots band 3')).toHaveTextContent('after 14:00');
    expect(screen.getByLabelText('Burst buy lots band 3')).toHaveTextContent('5 lots');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveBurstBuy).toHaveBeenCalled());
    expect(saveBurstBuy.mock.calls[0]![0]).toMatchObject({ sizeByTime: [{ until: '11:00', pct: 150 }, { until: '14:00', pct: 100 }, { until: null, pct: 50 }] });
    const d = { on: true, mode: 'paper' as const, hits: '100', windowMin: '3', rearmMin: '30', flowMax: '7', blowMax: '', moveMax: '', volMax: '', delta: '0.6', lastEntry: '17:20', legs: [{ lots: '7', targetPct: '', stopPct: '50', holdMin: '', move: '', by: '', unit: 'pt' as const, accounts: null }] };
    expect(fromDraft(d).setting).not.toHaveProperty('sizeByTime');
    expect(fromDraft({ ...d, size: { on: true, bands: [{ until: '14:00', pct: '100' }, { until: '11:00', pct: '150' }, { until: '', pct: '50' }] } }).why).toBe('Lots by time, band 2: a time before 17:29, after the band before it.');
    expect(fromDraft({ ...d, size: { on: true, bands: [{ until: '', pct: '400' }] } }).why).toBe("Lots by time, band 1: 0% to 300% of the lots, whole.");
    expect(sizeWords([{ until: '11:00', pct: 150 }, { until: '14:00', pct: 100 }, { until: null, pct: 50 }])).toBe('150% before 11:00, 100% before 14:00, 50% after');
  });

  it('[critical] first buy (16 Dec 2026): blank by default (any time); a time is saved and said; one after the last buy refused', () => {
    const d = { on: true, mode: 'paper' as const, hits: '100', windowMin: '3', rearmMin: '30', flowMax: '7', blowMax: '', moveMax: '', volMax: '', delta: '0.6', lastEntry: '17:20', legs: [{ lots: '7', targetPct: '', stopPct: '50', holdMin: '', move: '', by: '', unit: 'pt' as const, accounts: null }] };
    expect(fromDraft(d).setting).not.toHaveProperty('firstEntry');
    const s = fromDraft({ ...d, firstEntry: '07:00' }).setting!;
    expect(s).toMatchObject({ firstEntry: '07:00' });
    expect(burstBuyWords(s)).toMatch(/no buy before 07:00 or from 17:20\./);
    expect(fromDraft({ ...d, firstEntry: '17:25' }).why).toBe('The first buy comes before the last buy (the session runs 17:30 to 17:29).');
    expect(fromDraft({ ...d, firstEntry: '20:00' }).setting).toMatchObject({ firstEntry: '20:00' });
  });

  it('fromDraft and the row in words', () => {
    const d = { on: true, mode: 'paper' as const, hits: '125', windowMin: '3', rearmMin: '30', flowMax: '', blowMax: '', moveMax: '', volMax: '', delta: '0.6', lastEntry: '17:20', legs: [{ lots: '4', targetPct: '', stopPct: '50', holdMin: '', move: '20', by: '10', unit: 'pt' as const, accounts: null }] };
    expect(fromDraft(d).setting).toMatchObject({ flowMax: null, legs: [{ lots: 4, targetPct: null, stopPct: 50, holdMin: null, trail: { move: 20, by: 10, unit: 'pt' } }] });
    expect(fromDraft({ ...d, delta: '1.2' }).why).toBe('The delta is 0.10 to 0.95.');
    expect(fromDraft({ ...d, legs: [{ ...d.legs[0]!, lots: '300' }, { ...d.legs[0]!, lots: '300' }] }).why).toBe("The rows' lots together are at most 500 (now 600).");
    expect(legWords({ lots: 4, targetPct: null, stopPct: 50, holdMin: null, trail: { move: 20, by: 10, unit: 'pt' } })).toBe('4 lots: no target, −50% trailing 10 pt per 20 pt, to the end');
  });

  it('[critical] % from peak (owner, 16 Dec 2026): a third trail choice, checked 1-1,000% / 1-95%, saved as "peak" and said in words', async () => {
    const d = { on: true, mode: 'paper' as const, hits: '100', windowMin: '5', rearmMin: '30', flowMax: '7', blowMax: '', moveMax: '', volMax: '', delta: '0.6', lastEntry: '17:20', legs: [{ lots: '25', targetPct: '', stopPct: '50', holdMin: '', move: '100', by: '40', unit: 'peak' as const, accounts: null }] };
    expect(fromDraft(d).setting!.legs[0]!.trail).toEqual({ move: 100, by: 40, unit: 'peak' });
    expect(fromDraft({ ...d, legs: [{ ...d.legs[0]!, by: '100' }] }).why).toMatch(/1% to 95% under the best bid/);
    expect(legWords({ lots: 25, targetPct: null, stopPct: 50, holdMin: null, trail: { move: 100, by: 40, unit: 'peak' } })).toBe('25 lots: no target, −50% trailing 40% under the best from +100%, to the end');
    render(<BurstBuyCard />);
    await turnOn();
    const pick = screen.getByLabelText('Row 1 trail in');
    expect([...(pick as HTMLSelectElement).options].map((o) => o.textContent)).toEqual(['pt', '%', '% from peak', 'Stop to entry']);
    fireEvent.change(pick, { target: { value: 'peak' } });
    fireEvent.change(screen.getByLabelText('Row 1 trail move'), { target: { value: '100' } });
    fireEvent.change(screen.getByLabelText('Row 1 trail by'), { target: { value: '40' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveBurstBuy).toHaveBeenCalledWith(expect.objectContaining({ legs: [expect.objectContaining({ trail: { move: 100, by: 40, unit: 'peak' } })] })));
  });

  it('[critical] stop to entry (owner, 22 Dec 2026): a fourth trail choice; from +move% the stop goes to the price bought + by% (blank 0), saved as "entry" and said in words', async () => {
    const d = { on: true, mode: 'live' as const, hits: '100', windowMin: '2', rearmMin: '30', flowMax: '', blowMax: '', moveMax: '', volMax: '', delta: '0.8', lastEntry: '14:00', legs: [{ lots: '20', targetPct: '', stopPct: '40', holdMin: '', move: '60', by: '', unit: 'entry' as const, accounts: null }] };
    expect(fromDraft(d).setting!.legs[0]!.trail).toEqual({ move: 60, by: 0, unit: 'entry' });
    expect(fromDraft({ ...d, legs: [{ ...d.legs[0]!, by: '30' }] }).setting!.legs[0]!.trail).toEqual({ move: 60, by: 30, unit: 'entry' });
    expect(fromDraft({ ...d, legs: [{ ...d.legs[0]!, by: '60' }] }).why).toMatch(/less than the start/);
    expect(fromDraft({ ...d, legs: [{ ...d.legs[0]!, stopPct: '' }] }).why).toMatch(/give the stop too/);
    expect(legWords({ lots: 20, targetPct: null, stopPct: 40, holdMin: null, trail: { move: 60, by: 0, unit: 'entry' } })).toBe('20 lots: no target, −40% stop to entry from +60%, to the end');
    expect(legWords({ lots: 20, targetPct: null, stopPct: 40, holdMin: null, trail: { move: 60, by: 30, unit: 'entry' } })).toBe('20 lots: no target, −40% stop to entry +30% from +60%, to the end');
    render(<BurstBuyCard />);
    await turnOn();
    fireEvent.change(screen.getByLabelText('Row 1 trail in'), { target: { value: 'entry' } });
    fireEvent.change(screen.getByLabelText('Row 1 trail move'), { target: { value: '60' } });
    fireEvent.change(screen.getByLabelText('Row 1 trail by'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveBurstBuy).toHaveBeenCalledWith(expect.objectContaining({ legs: [expect.objectContaining({ trail: { move: 60, by: 0, unit: 'entry' } })] })));
  });

  it('[critical] a narrow screen (17 Dec 2026): the exit rows and the buys are cards, with the same boxes and figures; no wide table', async () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('760px'), addEventListener: () => undefined, removeEventListener: () => undefined }));
    try {
      getBurstBuy.mockResolvedValue(view({ ...OFF, on: true }, [
        row({ account: 2 }), row({ id: 3, status: 'open', exit: null, exitAt: null, exitWhy: null, netInr: null, bidNow: 180, openNetInr: 250, stopNow: 150 }),
        row({ id: 2, side: 'PE', status: 'skipped', skipWhy: 'flow rising 2.40, not under 2', strike: null, entry: null }),
      ]));
      render(<BurstBuyCard accounts={[{ id: 1, name: 'High' }, { id: 2, name: 'Medium' }]} />);
      const list = await screen.findByRole('list', { name: 'Burst buys' });
      expect(screen.queryByRole('table')).toBeNull();
      const [a, b, c] = within(list).getAllByRole('listitem');
      expect(a).toHaveTextContent(/10:02 · Medium · CE\s*\+₹799.*Strike\s*45,000 Δ0\.61.*Bought\s*100\.0 at 10:03.*Sold\s*201\.0 at 10:13.*Out by\s*Target/);
      expect(b).toHaveTextContent(/\+₹250.*Bid now\s*180\.0.*Out by\s*Open.*Stop now\s*150\.0/);
      expect(c).toHaveTextContent('flow rising 2.40, not under 2');
      fireEvent.change(screen.getByLabelText('Row 1 stop %'), { target: { value: '40' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(saveBurstBuy).toHaveBeenCalled());
      expect(saveBurstBuy.mock.calls[0]![0].legs[0].stopPct).toBe(40);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
