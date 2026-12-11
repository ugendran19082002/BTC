import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

/** The BTC-level delta card (owner, 11 Dec 2026): off by default; every level, session and delta typed in; Save. */
const getBtcLevelDelta = vi.fn();
const saveBtcLevelDelta = vi.fn();
vi.mock('@/api/desk', async (orig) => ({
  ...(await orig<typeof import('@/api/desk')>()),
  getBtcLevelDelta: (...a: unknown[]) => getBtcLevelDelta(...a),
  saveBtcLevelDelta: (...a: unknown[]) => saveBtcLevelDelta(...a),
}));
const { BtcLevelDeltaCard, fromDraft } = await import('@/components/trade/BtcLevelDeltaCard');
const OFF = {
  on: false, lowerOnly: false,
  sessions: [{ from: '17:30', to: '13:00' }, { from: '13:00', to: '17:30' }],
  levels: [{ from: 0, deltas: [0.07, 0.05] }, { from: 60_000, deltas: [0.13, null] }],
};
const READING = { at: 1, btc: 48_210, session: 0, level: 0, delta: 0.07, why: 'x' };

beforeEach(() => {
  getBtcLevelDelta.mockReset(); saveBtcLevelDelta.mockReset();
  getBtcLevelDelta.mockResolvedValue({ setting: OFF, reading: READING });
  saveBtcLevelDelta.mockImplementation(async (setting) => ({ ok: true, setting }));
});

describe('BTC-level delta', () => {
  it('[critical] off by default, yet shows what it would do now; the table is shown, blank cells read "own"', async () => {
    render(<BtcLevelDeltaCard />);
    const sw = await screen.findByRole('switch', { name: /^BTC-level delta/ });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText("Off: every sale takes the strategy's own delta.")).toBeInTheDocument();
    expect(screen.getByLabelText('BTC-level delta now')).toHaveTextContent(/Now BTC 48,210 · level 0–60,000 · 17:30–13:00 → delta 0.07 · rule off/);
    expect(screen.getByLabelText('Level 2 session 2 delta')).toHaveValue(null);
    expect(screen.getByLabelText('Level 2 session 2 delta')).toHaveAttribute('placeholder', 'own');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('[critical] levels, sessions and deltas are all typed in: add, change, remove, then Save sends them in BTC order', async () => {
    render(<BtcLevelDeltaCard />);
    fireEvent.click(await screen.findByRole('switch', { name: /^BTC-level delta/ }));
    fireEvent.click(screen.getByRole('button', { name: '+ Level' }));
    fireEvent.change(screen.getByLabelText('Level 3 BTC from'), { target: { value: '50000' } });
    fireEvent.change(screen.getByLabelText('Level 3 session 1 delta'), { target: { value: '0.09' } });
    fireEvent.click(screen.getByRole('button', { name: '+ Session' }));
    fireEvent.change(screen.getByLabelText('Session 3 from'), { target: { value: '15:00' } });
    fireEvent.change(screen.getByLabelText('Level 1 session 3 delta'), { target: { value: '0.04' } });
    fireEvent.change(screen.getByLabelText('Level 2 session 1 delta'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveBtcLevelDelta).toHaveBeenCalledTimes(1));
    expect(saveBtcLevelDelta.mock.calls[0]![0]).toEqual({
      on: true, lowerOnly: false,
      sessions: [{ from: '17:30', to: '13:00' }, { from: '13:00', to: '17:30' }, { from: '15:00', to: '17:30' }],
      levels: [{ from: 0, deltas: [0.07, 0.05, 0.04] }, { from: 50_000, deltas: [0.09, null, null] }, { from: 60_000, deltas: [null, null, null] }],
    });
  });

  it('removing a session drops its column; a delta out of range is said and not sent', async () => {
    render(<BtcLevelDeltaCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove session 2' }));
    expect(screen.queryByLabelText('Level 1 session 2 delta')).toBeNull();
    fireEvent.change(screen.getByLabelText('Level 1 session 1 delta'), { target: { value: '0.9' } });
    expect(screen.getByRole('alert')).toHaveTextContent(/Level 1, session 1: a delta is 0.02 to 0.5/);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(saveBtcLevelDelta).not.toHaveBeenCalled();
  });

  it('a refusal from the desk is shown in its words', async () => {
    saveBtcLevelDelta.mockRejectedValue(new Error('Level 2 starts above the level before it.'));
    render(<BtcLevelDeltaCard />);
    fireEvent.click(await screen.findByRole('switch', { name: /^Lower only/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Level 2 starts above the level before it.');
  });

  it('the draft reads blank as the strategy\'s own and a missing price as a reason', () => {
    const d = { on: true, lowerOnly: false, sessions: OFF.sessions, levels: [{ from: '', deltas: ['', ''] }] };
    expect(fromDraft(d).why).toMatch(/give the BTC price/);
    expect(fromDraft({ ...d, levels: [{ from: '45,000', deltas: ['', '0.05'] }] }).setting?.levels).toEqual([{ from: 45_000, deltas: [null, 0.05] }]);
  });

  it('with every account shown it points to each account\'s own tab', () => {
    render(<BtcLevelDeltaCard several />);
    expect(screen.getByText(/set on each account's own tab/)).toBeInTheDocument();
    expect(getBtcLevelDelta).not.toHaveBeenCalled();
  });
});
