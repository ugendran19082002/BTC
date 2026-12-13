import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

/** The BTC-level delta card (owner, 11 Dec 2026; rows by % below the 30-day high since 13 Dec): off by default; every row, session and delta typed in; Save. */
const getBtcLevelDelta = vi.fn();
const saveBtcLevelDelta = vi.fn();
vi.mock('@/api/desk', async (orig) => ({
  ...(await orig<typeof import('@/api/desk')>()),
  getBtcLevelDelta: (...a: unknown[]) => getBtcLevelDelta(...a),
  saveBtcLevelDelta: (...a: unknown[]) => saveBtcLevelDelta(...a),
}));
const { BtcLevelDeltaCard, fromDraft } = await import('@/components/trade/BtcLevelDeltaCard');
const OFF = {
  on: false, lowerOnly: false, windowDays: 30,
  sessions: [{ from: '07:00', to: '13:00' }, { from: '13:00', to: '17:30' }],
  levels: [{ from: 0, deltas: [0.13, 0.11] }, { from: 25, deltas: [0.11, null] }],
};
const READING = { at: 1, btc: 47_944, high: 70_304, days: 31, below: 31.80473, session: 0, level: 1, row: [0.11, null], delta: 0.11, why: 'x' };

beforeEach(() => {
  getBtcLevelDelta.mockReset(); saveBtcLevelDelta.mockReset();
  getBtcLevelDelta.mockResolvedValue({ setting: OFF, reading: READING });
  saveBtcLevelDelta.mockImplementation(async (setting) => ({ ok: true, setting }));
});

describe('BTC-level delta', () => {
  it('[critical] off by default, yet shows what it would do now by the fall from the 30-day high; blank cells read "own"', async () => {
    render(<BtcLevelDeltaCard />);
    const sw = await screen.findByRole('switch', { name: /^BTC-level delta/ });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText("Off: every sale takes the strategy's own delta.")).toBeInTheDocument();
    expect(screen.getByLabelText('BTC-level delta now')).toHaveTextContent(/^BTC 47,944 · 30-day high 70,304 · 31.8% below → row 25% → S1 0.11 \/ S2 own · rule off/);
    expect(screen.getByRole('columnheader', { name: '% below 30-day high, from' })).toBeInTheDocument();
    expect(screen.getByLabelText('High over days')).toHaveValue(30);
    expect(screen.getByLabelText('Row 2 session 2 delta')).toHaveValue(null);
    expect(screen.getByLabelText('Row 2 session 2 delta')).toHaveAttribute('placeholder', 'own');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('no 30-day high on record: said, and the strategy\'s own', async () => {
    getBtcLevelDelta.mockResolvedValue({ setting: OFF, reading: { ...READING, high: null, days: 20, below: null, level: null, row: null, delta: null } });
    render(<BtcLevelDeltaCard />);
    expect(await screen.findByLabelText('BTC-level delta now')).toHaveTextContent(/BTC 47,944 · 30-day high unavailable \(20 of 30 days on record\) → the strategy's own/);
  });

  it('[critical] rows, sessions, window and deltas are all typed in: add, change, remove, then Save sends them in order', async () => {
    render(<BtcLevelDeltaCard />);
    fireEvent.click(await screen.findByRole('switch', { name: /^BTC-level delta/ }));
    fireEvent.click(screen.getByRole('button', { name: '+ Row' }));
    fireEvent.change(screen.getByLabelText('Row 3 % below from'), { target: { value: '17.5' } });
    fireEvent.change(screen.getByLabelText('Row 3 session 1 delta'), { target: { value: '0.12' } });
    fireEvent.click(screen.getByRole('button', { name: '+ Session' }));
    fireEvent.change(screen.getByLabelText('Session 3 from'), { target: { value: '15:00' } });
    fireEvent.change(screen.getByLabelText('Row 1 session 3 delta'), { target: { value: '0.07' } });
    fireEvent.change(screen.getByLabelText('Row 2 session 1 delta'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('High over days'), { target: { value: '45' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveBtcLevelDelta).toHaveBeenCalledTimes(1));
    expect(saveBtcLevelDelta.mock.calls[0]![0]).toEqual({
      on: true, lowerOnly: false, windowDays: 45,
      sessions: [{ from: '07:00', to: '13:00' }, { from: '13:00', to: '17:30' }, { from: '15:00', to: '17:30' }],
      levels: [{ from: 0, deltas: [0.13, 0.11, 0.07] }, { from: 17.5, deltas: [0.12, null, null] }, { from: 25, deltas: [null, null, null] }],
    });
  });

  it('[critical] the owner\'s limits: morning 0.08–0.13, afternoon 0.07–0.11; out of range is said and not sent', async () => {
    render(<BtcLevelDeltaCard />);
    fireEvent.change(await screen.findByLabelText('Row 1 session 1 delta'), { target: { value: '0.07' } });
    expect(screen.getByRole('alert')).toHaveTextContent(/Row 1, session 1 \(07:00–13:00\): a delta is 0.08 to 0.13/);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Row 1 session 1 delta'), { target: { value: '0.13' } });
    fireEvent.change(screen.getByLabelText('Row 1 session 2 delta'), { target: { value: '0.12' } });
    expect(screen.getByRole('alert')).toHaveTextContent(/Row 1, session 2 \(13:00–17:30\): a delta is 0.07 to 0.11/);
    fireEvent.click(screen.getByRole('button', { name: 'Remove session 2' }));
    expect(screen.queryByLabelText('Row 1 session 2 delta')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(saveBtcLevelDelta).not.toHaveBeenCalled();
  });

  it('a refusal from the desk is shown in its words', async () => {
    saveBtcLevelDelta.mockRejectedValue(new Error('Row 2 starts above the row before it.'));
    render(<BtcLevelDeltaCard />);
    fireEvent.click(await screen.findByRole('switch', { name: /^Lower only/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Row 2 starts above the row before it.');
  });

  it('the draft: blank is the strategy\'s own; a missing %, a first row over 0 and a window out of 15–60 are reasons', () => {
    const d = { on: true, lowerOnly: false, windowDays: '30', sessions: OFF.sessions, levels: [{ from: '', deltas: ['', ''] }] };
    expect(fromDraft(d).why).toMatch(/give the % below the high/);
    expect(fromDraft({ ...d, levels: [{ from: '5', deltas: ['', ''] }] }).why).toMatch(/first row starts at 0%/);
    expect(fromDraft({ ...d, windowDays: '14', levels: [{ from: '0', deltas: ['', ''] }] }).why).toMatch(/15 to 60 days/);
    expect(fromDraft({ ...d, levels: [{ from: '0', deltas: ['', '0.09'] }] }).setting?.levels).toEqual([{ from: 0, deltas: [null, 0.09] }]);
  });

  it('with every account shown it points to each account\'s own tab', () => {
    render(<BtcLevelDeltaCard several />);
    expect(screen.getByText(/set on each account's own tab/)).toBeInTheDocument();
    expect(getBtcLevelDelta).not.toHaveBeenCalled();
  });
});
