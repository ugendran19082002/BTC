import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { SessionLossView } from '@/api/desk';

/**
 * The session loss limit card (owner, 4 Nov 2026): off by default on every account; sessions of the day each with a
 * limit in ₹ or %; at it the account is squared off and stopped for the rest of the day.
 */

const getSessionLoss = vi.fn();
const saveSessionLoss = vi.fn();
const previewSessionRecompute = vi.fn();
const recomputeSessionLimit = vi.fn();
vi.mock('@/api/desk', async (orig) => ({
  ...(await orig<typeof import('@/api/desk')>()),
  getSessionLoss: (...a: unknown[]) => getSessionLoss(...a),
  saveSessionLoss: (...a: unknown[]) => saveSessionLoss(...a),
  previewSessionRecompute: (...a: unknown[]) => previewSessionRecompute(...a),
  recomputeSessionLimit: (...a: unknown[]) => recomputeSessionLimit(...a),
}));
const { SessionLossLimit, draftProblems, everyHour } = await import('@/components/trade/SessionLossLimit');

const view = (o: Partial<SessionLossView> = {}): SessionLossView => ({
  setting: { on: false, sessions: [] }, now: null, blocked: null, hits: [],
  pctBase: { maxOpen: 200, perPositionUsd: 0.47, source: 'delta', totalUsd: 94 }, ...o,
});

beforeEach(() => {
  getSessionLoss.mockReset(); saveSessionLoss.mockReset(); previewSessionRecompute.mockReset(); recomputeSessionLimit.mockReset();
  getSessionLoss.mockResolvedValue(view());
  saveSessionLoss.mockImplementation(async (setting) => ({ ok: true, ...view({ setting }) }));
});

describe('Session loss limit', () => {
  it('[critical] the sales only (16 Dec 2026): it says so, and today\'s burst buys are shown apart, not in the session\'s figure', async () => {
    const now = { from: '07:00', to: '17:29', limit: 1000, unit: 'inr' as const, limitInr: 1000, lossInr: 400, hit: false, breachSince: null };
    getSessionLoss.mockResolvedValue(view({ setting: { on: true, sessions: [{ from: '07:00', to: '17:29', limit: 1000, unit: 'inr' }] }, now, buys: { n: 3, netInr: -1116.4 } }));
    render(<SessionLossLimit />);
    const apart = await screen.findByLabelText('Burst buys, not counted');
    expect(apart).toHaveTextContent('Sales only · burst buys apart: 3 today, −₹1,116 (not counted)');
    expect(screen.getByLabelText('This session')).toHaveTextContent('lost ₹400 of ₹1,000');
    expect(screen.getByText(/Burst buys are apart: not counted, not closed, not stopped/)).toBeInTheDocument();
  });

  it('no buys today: no line for them', async () => {
    const now = { from: '07:00', to: '17:29', limit: 1000, unit: 'inr' as const, limitInr: 1000, lossInr: 400, hit: false, breachSince: null };
    getSessionLoss.mockResolvedValue(view({ setting: { on: true, sessions: [{ from: '07:00', to: '17:29', limit: 1000, unit: 'inr' }] }, now, buys: null }));
    render(<SessionLossLimit />);
    await screen.findByLabelText('This session');
    expect(screen.queryByLabelText('Burst buys, not counted')).toBeNull();
  });

  it('[critical] off by default, with no session; nothing saved until asked', async () => {
    render(<SessionLossLimit />);
    const sw = await screen.findByRole('switch', { name: /^Session loss limit/ });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('Off: no session limit on this account.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(saveSessionLoss).not.toHaveBeenCalled();
  });

  it('[critical] every hour 07:00–17:00 at ₹1,000, switched on, saved as sessions of the day', async () => {
    render(<SessionLossLimit />);
    await screen.findByRole('switch', { name: /^Session loss limit/ });
    fireEvent.click(screen.getByRole('button', { name: 'Every hour 07:00–17:00' }));
    fireEvent.click(screen.getByRole('switch', { name: /^Session loss limit/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveSessionLoss).toHaveBeenCalledTimes(1));
    const sent = saveSessionLoss.mock.calls[0]![0];
    expect(sent.on).toBe(true);
    expect(sent.sessions).toHaveLength(10);
    expect(sent.sessions[0]).toEqual({ from: '07:00', to: '08:00', limit: 1000, unit: 'inr' });
    expect(sent.sessions[9]).toEqual({ from: '16:00', to: '17:00', limit: 1000, unit: 'inr' });
  });

  it('[critical] a session in per cent: chosen on the row, sent as such', async () => {
    render(<SessionLossLimit />);
    await screen.findByRole('switch', { name: /^Session loss limit/ });
    fireEvent.click(screen.getByRole('button', { name: '+ Add session' }));
    const row = screen.getByRole('group', { name: 'Session 1 limit in' });
    fireEvent.click(within(row).getByRole('button', { name: '%' }));
    fireEvent.change(screen.getByLabelText('Session 1 limit'), { target: { value: '2.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveSessionLoss).toHaveBeenCalled());
    expect(saveSessionLoss.mock.calls[0]![0].sessions).toEqual([{ from: '07:00', to: '08:00', limit: 2.5, unit: 'pct' }]);
    // What it is of: "At most open" 200 × ₹40 a position = ₹7,990; 2.5% of it ≈ ₹200. Not the wallet.
    expect(screen.getByLabelText('What a % is of')).toHaveTextContent('% is of “At most open” 200 × ₹40 margin a position (Delta\'s, measured) = ₹7,990');
    expect(screen.getByText('≈ ₹200')).toBeInTheDocument();
  });

  it('a session that ends before it starts is said, and cannot be saved', async () => {
    render(<SessionLossLimit />);
    await screen.findByRole('switch', { name: /^Session loss limit/ });
    fireEvent.click(screen.getByRole('button', { name: '+ Add session' }));
    fireEvent.change(screen.getByLabelText('Session 1 to'), { target: { value: '06:00' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Session 1: it must end after it starts.');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('[critical] the session now against its limit; and the day stopped, said plainly with the square-off', async () => {
    getSessionLoss.mockResolvedValue(view({
      setting: { on: true, sessions: [{ from: '07:00', to: '08:00', limit: 1000, unit: 'inr' }] },
      now: { from: '07:00', to: '08:00', limit: 1000, unit: 'inr', limitInr: 1000, lossInr: 420, hit: false, breachSince: null },
    }));
    const { unmount } = render(<SessionLossLimit />);
    expect(await screen.findByText(/lost ₹420 of ₹1,000/)).toBeInTheDocument();
    unmount();
    getSessionLoss.mockResolvedValue(view({
      setting: { on: true, sessions: [{ from: '07:00', to: '08:00', limit: 1000, unit: 'inr' }] },
      blocked: 'The 07:00–08:00 session lost ₹1,234, at its ₹1,000 limit: the account was squared off and takes no new entry today.',
      hits: [{ day: '2026-11-04', from: '07:00', to: '08:00', limitInr: 1000, lossInr: 1234, at: Date.parse('2026-11-04T07:40:00+05:30'), closed: 12, cancelled: 2, failed: 0, detail: '' }],
    }));
    render(<SessionLossLimit />);
    expect(await screen.findByText(/Stopped for today/)).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Squared off by the session limit' })).toHaveTextContent('11-04 07:40 · 07:00–08:00 lost ₹1,234 of ₹1,000 · 12 closed');
  });

  it('[critical] pause new entries near the limit: off by default, chosen in one tap, saved with the sessions', async () => {
    getSessionLoss.mockResolvedValue(view({ setting: { on: true, sessions: [{ from: '07:00', to: '17:00', limit: 19, unit: 'pct' }] } }));
    render(<SessionLossLimit />);
    const group = await screen.findByRole('group', { name: 'Pause new entries near the limit' });
    expect(within(group).getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Off: entries go on right up to the limit.')).toBeInTheDocument();
    fireEvent.click(within(group).getByRole('button', { name: '90%' }));
    expect(screen.getByText(/At 90% of a session's limit no new entry is taken; open positions are kept\. Entries come back under 85%\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveSessionLoss).toHaveBeenCalled());
    expect(saveSessionLoss.mock.calls[0]![0]).toEqual({ on: true, sessions: [{ from: '07:00', to: '17:00', limit: 19, unit: 'pct' }], pauseAt: 90 });
  });

  it('back to Off: nothing to save when it was off', async () => {
    getSessionLoss.mockResolvedValue(view({ setting: { on: true, sessions: [{ from: '07:00', to: '17:00', limit: 19, unit: 'pct' }] } }));
    render(<SessionLossLimit />);
    const group = await screen.findByRole('group', { name: 'Pause new entries near the limit' });
    fireEvent.click(within(group).getByRole('button', { name: '95%' }));
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
    fireEvent.click(within(group).getByRole('button', { name: 'Off' }));
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('[critical] entries paused near the limit: said as a pause, not a day stopped -- the session bar stays', async () => {
    getSessionLoss.mockResolvedValue(view({
      setting: { on: true, sessions: [{ from: '07:00', to: '17:00', limit: 1000, unit: 'inr' }], pauseAt: 90 },
      now: { from: '07:00', to: '17:00', limit: 1000, unit: 'inr', limitInr: 1000, lossInr: 920, hit: false, breachSince: null, entriesPaused: true },
      blocked: 'Near the 07:00–17:00 session\'s loss limit: lost ₹920 of ₹1,000 (90% or more) -- no new entry until the loss is back under 85%.',
    }));
    render(<SessionLossLimit />);
    expect(await screen.findByText(/New entries paused\./)).toBeInTheDocument();
    expect(screen.queryByText(/Stopped for today/)).toBeNull();
    expect(screen.getByLabelText('This session')).toHaveTextContent(/lost ₹920 of ₹1,000/);
  });

  it('a square-off\'s report is shown under it: its time and its fills against the ask', async () => {
    getSessionLoss.mockResolvedValue(view({
      setting: { on: true, sessions: [{ from: '07:00', to: '08:00', limit: 1000, unit: 'inr' }] },
      blocked: 'The 07:00–08:00 session lost ₹1,050: squared off.',
      hits: [{ day: '2026-11-22', from: '07:00', to: '08:00', limitInr: 1000, lossInr: 1050, at: Date.parse('2026-11-22T07:40:00+05:30'), closed: 40, cancelled: 0, failed: 0, detail: 'Square-off 52s, 40 closes · fills vs the ask at each close: avg +0.8%, 90% within +2.1%, worst +6.0% (P-BTC-58200-221126)' }],
    }));
    render(<SessionLossLimit />);
    expect(await screen.findByText(/Square-off 52s, 40 closes · fills vs the ask/)).toBeInTheDocument();
  });

  it('[critical] close the worst early: off by default; at 95%, the worst 20% unless chosen; saved with the sessions', async () => {
    getSessionLoss.mockResolvedValue(view({ setting: { on: true, sessions: [{ from: '07:00', to: '17:00', limit: 19, unit: 'pct' }] } }));
    render(<SessionLossLimit />);
    const at = await screen.findByRole('group', { name: 'Close the worst early, at' });
    expect(within(at).getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('group', { name: 'Close the worst early, how many' })).toBeNull();
    expect(screen.getByText('Off: nothing is closed before the limit.')).toBeInTheDocument();
    fireEvent.click(within(at).getByRole('button', { name: '95%' }));
    const many = screen.getByRole('group', { name: 'Close the worst early, how many' });
    expect(within(many).getByRole('button', { name: 'worst 20%' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(many).getByRole('button', { name: 'worst 30%' }));
    expect(screen.getByText(/Once a session, at 95% of the limit \(held 15 s\), the 30% of positions losing most are bought back; the rest stay\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveSessionLoss).toHaveBeenCalled());
    expect(saveSessionLoss.mock.calls[0]![0]).toEqual({ on: true, sessions: [{ from: '07:00', to: '17:00', limit: 19, unit: 'pct' }], soft: { at: 95, share: 30 } });
  });

  it('close the worst early back to Off: nothing to save when it was off', async () => {
    getSessionLoss.mockResolvedValue(view({ setting: { on: true, sessions: [{ from: '07:00', to: '17:00', limit: 19, unit: 'pct' }] } }));
    render(<SessionLossLimit />);
    const at = await screen.findByRole('group', { name: 'Close the worst early, at' });
    fireEvent.click(within(at).getByRole('button', { name: '90%' }));
    fireEvent.click(within(at).getByRole('button', { name: 'Off' }));
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('a % with no max open set on the account says so', async () => {
    getSessionLoss.mockResolvedValue(view({ setting: { on: false, sessions: [{ from: '07:00', to: '08:00', limit: 1, unit: 'pct' }] }, pctBase: { maxOpen: 0, perPositionUsd: 0.4, source: 'model', totalUsd: null } }));
    render(<SessionLossLimit />);
    expect(await screen.findByText(/% needs “At most open” set on this account/)).toBeInTheDocument();
  });

  it('on all accounts: set on each account\'s own tab, nothing read', () => {
    render(<SessionLossLimit several />);
    expect(screen.getByText(/set on each account's own tab/)).toBeInTheDocument();
    expect(getSessionLoss).not.toHaveBeenCalled();
  });
});

describe('the parts', () => {
  it('every hour, and the rules', () => {
    expect(everyHour(7, 9, 500, 'pct')).toEqual([{ from: '07:00', to: '08:00', limit: 500, unit: 'pct' }, { from: '08:00', to: '09:00', limit: 500, unit: 'pct' }]);
    expect(draftProblems({ on: true, sessions: [] })).toEqual(['Add a session to switch it on.']);
    expect(draftProblems({ on: true, sessions: [{ from: '07:00', to: '08:30', limit: 1, unit: 'inr' }, { from: '08:00', to: '09:00', limit: 1, unit: 'inr' }] })).toEqual(['Sessions 1 and 2 overlap.']);
    expect(draftProblems({ on: false, sessions: [{ from: '07:00', to: '08:00', limit: 150, unit: 'pct' }] })).toEqual(['Session 1: at most 100% of the "At most open" margin.']);
  });

  describe('Recompute limit (20 Nov 2026)', () => {
    const running = (unit: 'pct' | 'inr' = 'pct') => view({
      setting: { on: true, sessions: [{ from: '07:00', to: '15:00', limit: unit === 'pct' ? 18 : 1000, unit }] },
      now: { from: '07:00', to: '15:00', limit: unit === 'pct' ? 18 : 1000, unit, limitInr: 1430, lossInr: 124, hit: false, breachSince: null },
    });

    it('[critical] shown in a % session; asks first, with now and new, and changes nothing until confirmed', async () => {
      getSessionLoss.mockResolvedValue(running());
      previewSessionRecompute.mockResolvedValue({ ok: true, from: '07:00', to: '15:00', limit: 18, beforeInr: 1430, afterInr: 2860, lossInr: 124 });
      recomputeSessionLimit.mockResolvedValue({ ok: true, from: '07:00', to: '15:00', limit: 18, beforeInr: 1430, afterInr: 2860, lossInr: 124, ...running() });
      render(<SessionLossLimit />);
      fireEvent.click(await screen.findByRole('button', { name: '↻ Recompute limit' }));
      const box = await screen.findByRole('alertdialog', { name: 'Recompute the session limit' });
      expect(within(box).getByText(/₹1,430/)).toBeInTheDocument();
      expect(within(box).getByText(/₹2,860/)).toBeInTheDocument();
      expect(recomputeSessionLimit).not.toHaveBeenCalled();
      fireEvent.click(within(box).getByRole('button', { name: 'Recompute' }));
      await waitFor(() => expect(recomputeSessionLimit).toHaveBeenCalledTimes(1));
      expect(await screen.findByRole('status')).toHaveTextContent('₹1,430 → ₹2,860');
    });

    it('cancel leaves it as it was', async () => {
      getSessionLoss.mockResolvedValue(running());
      previewSessionRecompute.mockResolvedValue({ ok: true, from: '07:00', to: '15:00', limit: 18, beforeInr: 1430, afterInr: 2860, lossInr: 124 });
      render(<SessionLossLimit />);
      fireEvent.click(await screen.findByRole('button', { name: '↻ Recompute limit' }));
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(recomputeSessionLimit).not.toHaveBeenCalled();
    });

    it('[critical] a refusal is said in words, with no button to press past it', async () => {
      getSessionLoss.mockResolvedValue(running());
      previewSessionRecompute.mockResolvedValue({ ok: false, reason: 'The session has lost ₹3,000 already, at or over the new limit of ₹2,860: working it out again would square the account off at once.' });
      render(<SessionLossLimit />);
      fireEvent.click(await screen.findByRole('button', { name: '↻ Recompute limit' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(/square the account off at once/);
      expect(screen.queryByRole('button', { name: 'Recompute' })).toBeNull();
    });

    it('not offered for a rupee limit (lots do not change it), nor with no session running', async () => {
      getSessionLoss.mockResolvedValue(running('inr'));
      const { unmount } = render(<SessionLossLimit />);
      await screen.findByRole('switch', { name: /^Session loss limit/ });
      expect(screen.queryByRole('button', { name: '↻ Recompute limit' })).toBeNull();
      unmount();
      getSessionLoss.mockResolvedValue(view({ setting: { on: true, sessions: [{ from: '07:00', to: '15:00', limit: 18, unit: 'pct' }] } }));
      render(<SessionLossLimit />);
      await screen.findByRole('switch', { name: /^Session loss limit/ });
      expect(screen.queryByRole('button', { name: '↻ Recompute limit' })).toBeNull();
    });
  });
  describe('only up in a session (21 Nov 2026)', () => {
    const running = () => view({
      setting: { on: true, sessions: [{ from: '07:00', to: '15:00', limit: 19, unit: 'pct' }] },
      now: { from: '07:00', to: '15:00', limit: 19, unit: 'pct', limitInr: 3856, lossInr: 2944, hit: false, breachSince: null },
    });

    it('[critical] a lowering the server allows: in red, its own "Lower it" button, Cancel first', async () => {
      getSessionLoss.mockResolvedValue(running());
      previewSessionRecompute.mockResolvedValue({ ok: true, from: '07:00', to: '15:00', limit: 19, beforeInr: 3856, afterInr: 3158, lossInr: 1200, lowers: true });
      recomputeSessionLimit.mockResolvedValue({ ok: true, from: '07:00', to: '15:00', limit: 19, beforeInr: 3856, afterInr: 3158, lossInr: 1200, lowers: true, ...running() });
      render(<SessionLossLimit />);
      fireEvent.click(await screen.findByRole('button', { name: '↻ Recompute limit' }));
      const box = await screen.findByRole('alertdialog', { name: 'Lower the session limit' });
      expect(box).toHaveTextContent('This LOWERS the session limit');
      expect(box).toHaveTextContent('squared off if it reaches ₹3,158');
      expect(within(box).queryByRole('button', { name: 'Recompute' })).toBeNull();
      fireEvent.click(within(box).getByRole('button', { name: 'Lower it to ₹3,158' }));
      await waitFor(() => expect(recomputeSessionLimit).toHaveBeenCalledTimes(1));
    });

    it('[critical] a lowering too close to the loss: the server\'s words, no button to do it', async () => {
      getSessionLoss.mockResolvedValue(running());
      previewSessionRecompute.mockResolvedValue({ ok: false, reason: 'Not lowered: the 07:00–15:00 session has lost ₹3,000, and ₹3,158 would leave less than ₹250 of room.' });
      render(<SessionLossLimit />);
      fireEvent.click(await screen.findByRole('button', { name: '↻ Recompute limit' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('less than ₹250 of room');
      expect(screen.queryByRole('button', { name: /Lower it/ })).toBeNull();
      expect(recomputeSessionLimit).not.toHaveBeenCalled();
    });

    it('a raise is asked once and made', async () => {
      getSessionLoss.mockResolvedValue(running());
      previewSessionRecompute.mockResolvedValue({ ok: true, from: '07:00', to: '15:00', limit: 19, beforeInr: 3158, afterInr: 3856, lossInr: 100, lowers: false });
      recomputeSessionLimit.mockResolvedValue({ ok: true, from: '07:00', to: '15:00', limit: 19, beforeInr: 3158, afterInr: 3856, lossInr: 100, lowers: false, ...running() });
      render(<SessionLossLimit />);
      fireEvent.click(await screen.findByRole('button', { name: '↻ Recompute limit' }));
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Recompute' }));
      await waitFor(() => expect(recomputeSessionLimit).toHaveBeenCalledTimes(1));
    });

    it('[critical] a lower % on Save: the server\'s refusal is said, the draft kept to fix', async () => {
      getSessionLoss.mockResolvedValue(running());
      saveSessionLoss.mockRejectedValue(new Error('During the 07:00–15:00 session the limit can only go up: it is ₹3,856 now, and this would make it ₹3,040.'));
      render(<SessionLossLimit />);
      fireEvent.change(await screen.findByLabelText('Session 1 limit'), { target: { value: '15' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(await screen.findByText(/can only go up: it is ₹3,856 now/)).toBeInTheDocument();
    });
  });
});
