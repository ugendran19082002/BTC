import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { BtcLevelTile } from '@/components/mobile/screens/HomeScreen';

/** Home's BTC-level line (owner, 13 Dec 2026): "31.1% below → row 25% → 0.11 morning / 0.09 afternoon", small, On / Off. */
const S = {
  on: false, lowerOnly: false, windowDays: 30, sessions: [{ from: '07:00', to: '13:00' }, { from: '13:00', to: '17:30' }],
  levels: [{ from: 0, deltas: [0.13, 0.11] }, { from: 17.5, deltas: [0.12, 0.1] }, { from: 25, deltas: [0.11, 0.09] }],
};
const R = { at: 1, btc: 48_200, high: 69_949, days: 31, below: 31.09, session: 0, level: 2, row: [0.11, 0.09], delta: 0.11, why: 'x' };

describe('the BTC-level tile', () => {
  it('[critical] one line: % below the 30-day high, the row, morning / afternoon deltas -- the one now in bold; Off; a tap opens', () => {
    const open = vi.fn();
    const { container } = render(<BtcLevelTile setting={S} r={R} onOpen={open} />);
    const tile = screen.getByRole('button', { name: /^BTC-level delta: 31.1% below → row 25% → 0.11 morning \/ 0.09 afternoon; off$/ });
    expect(tile).toHaveTextContent('BTC level · 30-day high 69,949');
    expect(tile).toHaveTextContent('31.1% below → row 25% → 0.11 morning / 0.09 afternoon');
    expect(screen.getByText('Off')).toBeInTheDocument();
    expect(container.querySelector('[data-session="morning"]')).toHaveClass('font-semibold');
    expect(container.querySelector('[data-session="afternoon"]')).not.toHaveClass('font-semibold');
    fireEvent.click(tile);
    expect(open).toHaveBeenCalledTimes(1);
  });
  it('on, in the afternoon; no 30-day high on record says so; other sessions are S1, S2', () => {
    const { container, unmount } = render(<BtcLevelTile setting={{ ...S, on: true }} r={{ ...R, session: 1 }} />);
    expect(screen.getByText('On')).toBeInTheDocument();
    expect(container.querySelector('[data-session="afternoon"]')).toHaveClass('font-semibold');
    unmount();
    const r2 = render(<BtcLevelTile setting={S} r={{ ...R, high: null, below: null, level: null, row: null, delta: null }} />);
    expect(r2.getByRole('button')).toHaveTextContent("30-day high unavailable → strategy's own");
    r2.unmount();
    render(<BtcLevelTile setting={{ ...S, sessions: [{ from: '07:00', to: '10:00' }, { from: '10:00', to: '13:00' }, { from: '13:00', to: '17:30' }], levels: [{ from: 0, deltas: [0.13, 0.12, 0.11] }] }} r={{ ...R, level: 0, row: [0.13, 0.12, 0.11] }} />);
    expect(screen.getByRole('button')).toHaveTextContent('0.13 S1 / 0.12 S2 / 0.11 S3');
  });
});
