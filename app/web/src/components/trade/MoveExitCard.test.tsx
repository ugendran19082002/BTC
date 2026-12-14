import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/** The BTC-move exit card (owner, 22 Nov 2026): off by default; the move, the window and how near, a tap each; Save. */
const getMoveExit = vi.fn();
const saveMoveExit = vi.fn();
vi.mock('@/api/desk', async (orig) => ({
  ...(await orig<typeof import('@/api/desk')>()),
  getMoveExit: (...a: unknown[]) => getMoveExit(...a),
  saveMoveExit: (...a: unknown[]) => saveMoveExit(...a),
}));
const { MoveExitCard } = await import('@/components/trade/MoveExitCard');
const OFF = { on: false, pct: 0.8, minutes: 10, nearPct: 1.5, from: '12:00', to: null };

beforeEach(() => {
  getMoveExit.mockReset(); saveMoveExit.mockReset();
  getMoveExit.mockResolvedValue({ setting: OFF });
  saveMoveExit.mockImplementation(async (setting) => ({ ok: true, setting }));
});

describe('BTC-move exit', () => {
  it('[critical] off by default, nothing to choose and nothing saved until asked', async () => {
    render(<MoveExitCard />);
    const sw = await screen.findByRole('switch', { name: /^BTC-move exit/ });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('Off: sales are left to their own stops and targets.')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'BTC move' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('[critical] switched on with the study\'s numbers; each changed in a tap; saved as one setting', async () => {
    render(<MoveExitCard />);
    fireEvent.click(await screen.findByRole('switch', { name: /^BTC-move exit/ }));
    expect(within(screen.getByRole('group', { name: 'BTC move' })).getByRole('button', { name: '0.8%' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(screen.getByRole('group', { name: 'Within' })).getByRole('button', { name: '10 min' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(screen.getByRole('group', { name: 'Strikes near' })).getByRole('button', { name: '1.5%' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(screen.getByRole('group', { name: 'BTC move' })).getByRole('button', { name: '1%' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Within' })).getByRole('button', { name: '15 min' }));
    expect(screen.getByText(/From 12:00 to the 17:30 expiry: when BTC moves 1% against a sale within 15 min .* the sales with a strike within 1.5% of BTC are bought back at once, worst first\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveMoveExit).toHaveBeenCalledWith({ on: true, pct: 1, minutes: 15, nearPct: 1.5, from: '12:00', to: null }));
  });

  it('cancel puts it back as kept; a refusal is said', async () => {
    saveMoveExit.mockRejectedValue(new Error('The BTC move is 0.2% to 5%.'));
    render(<MoveExitCard />);
    fireEvent.click(await screen.findByRole('switch', { name: /^BTC-move exit/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The BTC move is 0.2% to 5%.');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('switch', { name: /^BTC-move exit/ })).toHaveAttribute('aria-checked', 'false');
  });

  it('on all accounts: set on each account\'s own tab, nothing read', () => {
    render(<MoveExitCard several />);
    expect(screen.getByText('BTC-move exit: set on each account\'s own tab.')).toBeInTheDocument();
    expect(getMoveExit).not.toHaveBeenCalled();
  });

  it('[critical] the hours: from 12:00 offered; all day or 13:00, and until 16:30, a tap each; saved with the rest', async () => {
    render(<MoveExitCard />);
    fireEvent.click(await screen.findByRole('switch', { name: /^BTC-move exit/ }));
    const from = screen.getByRole('group', { name: 'From' });
    expect(within(from).getByRole('button', { name: '12:00' })).toHaveAttribute('aria-pressed', 'true');
    const until = screen.getByRole('group', { name: 'Until' });
    expect(within(until).getByRole('button', { name: 'Expiry 17:30' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(until).getByRole('button', { name: '16:30' }));
    expect(screen.getByText(/^From 12:00 to 16:30: when BTC moves/)).toBeInTheDocument();
    fireEvent.click(within(from).getByRole('button', { name: 'All day' }));
    expect(screen.getByText(/^From the day's start to 16:30: when BTC moves/)).toBeInTheDocument();
    fireEvent.click(within(until).getByRole('button', { name: 'Expiry 17:30' }));
    expect(screen.getByText(/^All day: when BTC moves/)).toBeInTheDocument();
    fireEvent.click(within(from).getByRole('button', { name: '13:00' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveMoveExit).toHaveBeenCalledWith({ on: true, pct: 0.8, minutes: 10, nearPct: 1.5, from: '13:00', to: null }));
  });

  it('[critical] from 09:00 is a choice, in a tap, saved as such', async () => {
    render(<MoveExitCard />);
    fireEvent.click(await screen.findByRole('switch', { name: /^BTC-move exit/ }));
    const from = screen.getByRole('group', { name: 'From' });
    expect(within(from).getAllByRole('button').map((b) => b.textContent)).toEqual(['All day', '09:00', '12:00', '13:00']);
    fireEvent.click(within(from).getByRole('button', { name: '09:00' }));
    expect(screen.getByText(/^From 09:00 to the 17:30 expiry: when BTC moves/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveMoveExit).toHaveBeenCalledWith({ on: true, pct: 0.8, minutes: 10, nearPct: 1.5, from: '09:00', to: null }));
  });

  it('a setting kept before the hours existed reads as all day, and as unchanged', async () => {
    getMoveExit.mockResolvedValue({ setting: { on: true, pct: 0.8, minutes: 10, nearPct: 1.5 } });
    render(<MoveExitCard />);
    const from = await screen.findByRole('group', { name: 'From' });
    expect(within(from).getByRole('button', { name: 'All day' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });
});

describe('BTC-move exit, a custom figure (owner, 27 Nov 2026: "add custom, 0.7%")', () => {
  it('[critical] Custom opens a box; 0.7 taken on Enter, shown as the custom chip, and saved as the setting', async () => {
    getMoveExit.mockResolvedValue({ setting: { ...OFF, on: true, from: null } });
    render(<MoveExitCard />);
    const move = within(await screen.findByRole('group', { name: 'BTC move' }));
    fireEvent.click(move.getByRole('button', { name: 'Custom' }));
    const box = screen.getByLabelText('BTC move, custom');
    fireEvent.change(box, { target: { value: '0.7' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(move.getByRole('button', { name: 'Custom · 0.7%' })).toHaveAttribute('aria-pressed', 'true');
    expect(move.getByRole('button', { name: '0.8%' })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveMoveExit).toHaveBeenCalledWith({ on: true, pct: 0.7, minutes: 10, nearPct: 1.5, from: null, to: null }));
  });

  it('[critical] out of the server\'s range: said, not taken, nothing to save', async () => {
    getMoveExit.mockResolvedValue({ setting: { ...OFF, on: true } });
    render(<MoveExitCard />);
    const move = within(await screen.findByRole('group', { name: 'BTC move' }));
    fireEvent.click(move.getByRole('button', { name: 'Custom' }));
    const box = screen.getByLabelText('BTC move, custom');
    fireEvent.change(box, { target: { value: '7' } });
    fireEvent.blur(box);
    expect(screen.getByRole('alert')).toHaveTextContent('A number from 0.2 to 5 %, up to two decimals.');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    // The window takes whole minutes only.
    fireEvent.click(within(screen.getByRole('group', { name: 'Within' })).getByRole('button', { name: 'Custom' }));
    const mins = screen.getByLabelText('Within, custom');
    fireEvent.change(mins, { target: { value: '7.5' } });
    fireEvent.keyDown(mins, { key: 'Enter' });
    expect(screen.getAllByRole('alert').at(-1)).toHaveTextContent('A whole number from 1 to 60 min.');
  });

  it('a kept custom figure reads back as the custom chip, the presets not pressed', async () => {
    getMoveExit.mockResolvedValue({ setting: { ...OFF, on: true, pct: 0.7, nearPct: 1.2 } });
    render(<MoveExitCard />);
    expect(within(await screen.findByRole('group', { name: 'BTC move' })).getByRole('button', { name: 'Custom · 0.7%' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(screen.getByRole('group', { name: 'Strikes near' })).getByRole('button', { name: 'Custom · 1.2%' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('[critical] the live setting kept before the rows shows its one set of numbers; no rows unless asked', async () => {
    getMoveExit.mockResolvedValue({ setting: { on: true, pct: 0.7, minutes: 10, nearPct: 1.5, from: null, to: null } });
    render(<MoveExitCard />);
    expect(await screen.findByRole('checkbox', { name: 'Different numbers by time' })).not.toBeChecked();
    expect(screen.getByRole('group', { name: 'Strikes near' })).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'BTC-move exit by time' })).toBeNull();
  });

  it('[critical] by time: 07:00-12:00 near 1.3%, 12:00 to the expiry 1.5% -- saved as rows', async () => {
    getMoveExit.mockResolvedValue({ setting: { on: true, pct: 0.7, minutes: 10, nearPct: 1.5, from: null, to: null } });
    render(<MoveExitCard />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Different numbers by time' }));
    expect(screen.queryByRole('group', { name: 'Strikes near' })).toBeNull();
    expect(screen.getByLabelText('Row 1 from')).toHaveValue('07:00');
    expect(screen.getByLabelText('Row 1 until')).toHaveValue('12:00');
    expect(screen.getByLabelText('Row 2 from')).toHaveValue('12:00');
    expect(screen.getByLabelText('Row 2 until')).toHaveValue('');
    fireEvent.change(screen.getByLabelText('Row 1 strikes near, per cent'), { target: { value: '1.3' } });
    expect(screen.getByText(/By time: 07:00–12:00 0.7% \/ 10 min \/ 1.3% · 12:00–17:30 0.7% \/ 10 min \/ 1.5%/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveMoveExit).toHaveBeenCalledWith({
      on: true, pct: 0.7, minutes: 10, nearPct: 1.5, from: null, to: null,
      sessions: [{ from: '07:00', to: '12:00', pct: 0.7, minutes: 10, nearPct: 1.3 }, { from: '12:00', to: null, pct: 0.7, minutes: 10, nearPct: 1.5 }],
    }));
  });

  it('[critical] rows that overlap, or a number out of range, cannot be saved; a row added splits the last', async () => {
    getMoveExit.mockResolvedValue({ setting: { on: true, pct: 0.7, minutes: 10, nearPct: 1.5, from: null, to: null, sessions: [{ from: '07:00', to: null, pct: 0.7, minutes: 10, nearPct: 1.5 }] } });
    render(<MoveExitCard />);
    expect(await screen.findByRole('checkbox', { name: 'Different numbers by time' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: '+ Add row' }));
    expect(screen.getByLabelText('Row 1 until')).toHaveValue('12:30');
    expect(screen.getByLabelText('Row 2 from')).toHaveValue('12:30');
    fireEvent.change(screen.getByLabelText('Row 2 from'), { target: { value: '11:00' } });
    expect(screen.getByRole('alert')).toHaveTextContent('07:00 – 12:30 and 11:00 – 17:30 overlap.');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Row 2 from'), { target: { value: '12:30' } });
    fireEvent.change(screen.getByLabelText('Row 2 strikes near, per cent'), { target: { value: '11' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Row 2: strikes near');
  });

  it('switching by time off goes back to one set of numbers, saved without rows', async () => {
    getMoveExit.mockResolvedValue({ setting: { on: true, pct: 0.7, minutes: 10, nearPct: 1.5, from: null, to: null, sessions: [{ from: '07:00', to: '12:00', pct: 0.7, minutes: 10, nearPct: 1.3 }, { from: '12:00', to: null, pct: 0.7, minutes: 10, nearPct: 1.5 }] } });
    render(<MoveExitCard />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Different numbers by time' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveMoveExit).toHaveBeenCalledWith({ on: true, pct: 0.7, minutes: 10, nearPct: 1.5, from: null, to: null, sessions: undefined }));
  });

  it('[critical] OI check and slow exit (14 Dec 2026): off and not sent until switched on; then the study\'s numbers, saved with the rest', async () => {
    getMoveExit.mockResolvedValue({ setting: { ...OFF, on: true } });
    render(<MoveExitCard />);
    const oi = await screen.findByRole('switch', { name: /^Skip when OI is rising/ });
    const slow = screen.getByRole('switch', { name: /^Slow exit/ });
    expect(oi).toHaveAttribute('aria-checked', 'false');
    expect(slow).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    fireEvent.click(oi);
    expect(within(screen.getByRole('group', { name: 'OI rise over' })).getByRole('button', { name: '0%' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(screen.getByRole('group', { name: 'OI over' })).getByRole('button', { name: '30 min' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(slow);
    expect(within(screen.getByRole('group', { name: 'Slow: BTC move' })).getByRole('button', { name: '1.5%' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(screen.getByRole('group', { name: 'Slow: within' })).getByRole('button', { name: '90 min' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(screen.getByRole('group', { name: 'Slow: strikes near' })).getByRole('button', { name: '1.7%' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(screen.getByRole('group', { name: 'Slow: from' })).getByRole('button', { name: '09:00' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/From 09:00 to the 17:30 expiry: when BTC moves 1.5% against a sale within 90 min, the sales with a strike within 1.7% of BTC are bought back too/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveMoveExit).toHaveBeenCalledWith({
      ...OFF, on: true, sessions: undefined,
      oiSkip: { on: true, pct: 0, minutes: 30 },
      slow: { on: true, pct: 1.5, minutes: 90, nearPct: 1.7, from: '09:00', to: null, minute: true },
    }));
  });

  it('[critical] the slow exit\'s BTC price (14 Dec 2026): a kept setting without it reads as the last trade; the 1-min average a tap', async () => {
    const kept = { ...OFF, on: true, slow: { on: true, pct: 1.5, minutes: 90, nearPct: 1.7, from: '09:00', to: null } };
    getMoveExit.mockResolvedValue({ setting: kept });
    render(<MoveExitCard />);
    const g = await screen.findByRole('group', { name: 'Slow: BTC price' });
    expect(within(g).getByRole('button', { name: 'Last trade' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    fireEvent.click(within(g).getByRole('button', { name: '1-min average' }));
    expect(screen.getByText(/one stray trade cannot fire it/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveMoveExit).toHaveBeenCalledWith({ ...kept, sessions: undefined, slow: { ...kept.slow, minute: true } }));
  });

  it('a kept OI check / slow exit reads as unchanged; switched off, kept off with its numbers', async () => {
    const kept = { ...OFF, on: true, oiSkip: { on: true, pct: 0, minutes: 30 }, slow: { on: true, pct: 1.5, minutes: 90, nearPct: 1.7, from: '09:00', to: null } };
    getMoveExit.mockResolvedValue({ setting: kept });
    render(<MoveExitCard />);
    expect(await screen.findByRole('switch', { name: /^Slow exit/ })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    fireEvent.click(screen.getByRole('switch', { name: /^Slow exit/ }));
    expect(screen.queryByRole('group', { name: 'Slow: BTC move' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveMoveExit).toHaveBeenCalledWith({ ...kept, sessions: undefined, slow: { ...kept.slow, on: false } }));
  });
});
