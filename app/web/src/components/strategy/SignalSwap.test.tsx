import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SignalSwap, signalSwapWords } from '@/components/strategy/CapSwap';

const DAY = (pct: number) => [{ from: '07:00', to: '17:29', pct }];
const LADDER = [
  { from: '07:00', to: '09:00', pct: 81 }, { from: '09:00', to: '11:00', pct: 79 }, { from: '12:00', to: '13:00', pct: 77 },
  { from: '13:00', to: '14:30', pct: 75 }, { from: '14:30', to: '16:00', pct: 74 }, { from: '16:00', to: '17:29', pct: 74 },
];
const open = () => fireEvent.click(screen.getByRole('button', { name: /Swap on every signal/ }));

/** Swap on every signal on the strategies card (20 Nov 2026), its share by time of day in rows (30 Nov 2026). */
describe('swap on every signal', () => {
  it('[critical] the pill says off, or on with its % (or its rows) and its most a minute', () => {
    const { rerender } = render(<SignalSwap swap={{ on: false, pct: 90, perMin: 20 }} onSave={async () => true} />);
    expect(screen.getByRole('button', { name: /Swap on every signal/ })).toHaveTextContent('Swap on every signaloff');
    rerender(<SignalSwap swap={{ on: true, pct: 85, perMin: 10 }} onSave={async () => true} />);
    expect(screen.getByRole('button', { name: /Swap on every signal/ })).toHaveTextContent('on · 85% kept · max 10/min');
    rerender(<SignalSwap swap={{ on: true, pct: 81, perMin: 100, sessions: LADDER }} onSave={async () => true} />);
    expect(screen.getByRole('button', { name: /Swap on every signal/ })).toHaveTextContent('on · 81→74% by time (6 rows) · max 100/min');
  });

  it('words for the pill', () => {
    expect(signalSwapWords({ on: true, pct: 75, perMin: 1, sessions: DAY(75) })).toBe('75% kept');
    expect(signalSwapWords({ on: true, pct: 80, perMin: 1, sessions: [{ from: '09:00', to: '15:00', pct: 80 }] })).toBe('80% kept 09:00–15:00');
    expect(signalSwapWords({ on: true, pct: 80, perMin: 1, sessions: [{ from: '07:00', to: '12:00', pct: 80 }, { from: '12:00', to: '17:29', pct: 80 }] })).toBe('80% by time (2 rows)');
  });

  it('[critical] the live setting saved before the rows shows as one row, 07:00 to 17:29, at its own %', () => {
    render(<SignalSwap swap={{ on: true, pct: 75, perMin: 100 }} onSave={async () => true} />);
    open();
    expect(screen.getByLabelText('Row 1 from')).toHaveValue('07:00');
    expect(screen.getByLabelText('Row 1 to')).toHaveValue('17:29');
    expect(screen.getByLabelText('Row 1 kept, per cent')).toHaveValue('75');
    expect(screen.queryByLabelText('Row 2 from')).toBeNull();
    expect(screen.getByRole('button', { name: 'Remove row 1' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('[critical] says what it does: before each new signal, one out one in; none that far, sold as usual', () => {
    render(<SignalSwap swap={{ on: false, pct: 90, perMin: 20 }} onSave={async () => true} />);
    open();
    const box = screen.getByRole('dialog', { name: 'Swap on every signal' });
    expect(box).toHaveTextContent('Before a new signal is sold');
    expect(box).toHaveTextContent('If none has, the new signal is sold as usual');
    expect(box).toHaveTextContent('Off by default');
    expect(box).toHaveTextContent('where two rows meet the later one counts');
  });

  it('[critical] a row added splits the last one on the half hour; each set; saved in time order with the first row\'s % as pct', async () => {
    const onSave = vi.fn(async () => true);
    render(<SignalSwap swap={{ on: true, pct: 75, perMin: 100 }} onSave={onSave} />);
    open();
    fireEvent.click(screen.getByRole('button', { name: '+ Add row' }));
    expect(screen.getByLabelText('Row 1 to')).toHaveValue('12:00');
    expect(screen.getByLabelText('Row 2 from')).toHaveValue('12:00');
    expect(screen.getByLabelText('Row 2 to')).toHaveValue('17:29');
    expect(screen.getByLabelText('Row 2 kept, per cent')).toHaveValue('75');
    fireEvent.change(screen.getByLabelText('Row 1 kept, per cent'), { target: { value: '81' } });
    fireEvent.change(screen.getByLabelText('Row 2 from'), { target: { value: '13:00' } });
    // 12:00-13:00 is not covered: said, and still savable.
    expect(screen.getByLabelText('Not covered')).toHaveTextContent('No row for 12:00–13:00: no swap then');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({
      on: true, pct: 81, perMin: 100, sessions: [{ from: '07:00', to: '12:00', pct: 81 }, { from: '13:00', to: '17:29', pct: 75 }],
    }));
  });

  it('[critical] overlapping rows, a to before its from, or a % out of range cannot be saved', () => {
    render(<SignalSwap swap={{ on: true, pct: 81, perMin: 100, sessions: LADDER }} onSave={async () => true} />);
    open();
    const save = screen.getByRole('button', { name: 'Save' });
    fireEvent.change(screen.getByLabelText('Row 1 to'), { target: { value: '10:00' } });
    expect(screen.getByRole('alert')).toHaveTextContent('07:00–10:00 and 09:00–11:00 overlap.');
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Row 1 to'), { target: { value: '06:00' } });
    expect(screen.getByRole('alert')).toHaveTextContent('07:00–06:00: the to must be after the from.');
    fireEvent.change(screen.getByLabelText('Row 1 to'), { target: { value: '09:00' } });
    fireEvent.change(screen.getByLabelText('Row 2 kept, per cent'), { target: { value: '49' } });
    expect(screen.getByRole('alert')).toHaveTextContent('A whole % from 50 to 99.');
    fireEvent.change(screen.getByLabelText('Row 2 kept, per cent'), { target: { value: '99' } });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a row taken off; the last one cannot be', () => {
    const onSave = vi.fn(async () => true);
    render(<SignalSwap swap={{ on: true, pct: 81, perMin: 100, sessions: LADDER.slice(0, 2) }} onSave={onSave} />);
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Remove row 2' }));
    expect(screen.queryByLabelText('Row 2 from')).toBeNull();
    expect(screen.getByRole('button', { name: 'Remove row 1' })).toBeDisabled();
    expect(screen.getByLabelText('Not covered')).toHaveTextContent('No row for 09:00–17:29');
  });

  it('defaults (off) is offered only when something differs from them', () => {
    const onSave = vi.fn(async () => true);
    const { unmount } = render(<SignalSwap swap={{ on: false, pct: 90, perMin: 20 }} onSave={onSave} />);
    open();
    expect(screen.getByRole('button', { name: 'Defaults (off)' })).toBeDisabled();
    unmount();
    render(<SignalSwap swap={{ on: true, pct: 85, perMin: 20 }} onSave={onSave} />);
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Defaults (off)' }));
    expect(onSave).toHaveBeenCalledWith(null);
  });
});
