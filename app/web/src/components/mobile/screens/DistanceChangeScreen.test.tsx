import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import type { DistanceChangeRow } from '@/api/desk';
import { PhoneContext, type PhoneData } from '@/components/mobile/phone-context';

/** Distance changes, under More (owner, 23 Dec 2026): the 0.14-delta strike's distance, CE and PE, from → now for each window. */
const getDistanceChange = vi.fn();
vi.mock('@/api/desk', () => ({ getDistanceChange: (...a: unknown[]) => getDistanceChange(...a) }));
const { DistanceChangeScreen } = await import('@/components/mobile/screens/DistanceChangeScreen');

const NOW = Date.UTC(2026, 11, 23, 5, 9); // 10:39 IST
const side = (cePts: number | null, pePts: number | null) => ({ cePts, pePts, ce: cePts === null ? null : cePts / 470, pe: pePts === null ? null : pePts / 470, spot: 47_000 });
const row = (minutes: number | null, cePts: number | null, pePts: number | null, mark: DistanceChangeRow['mark'] = null, expiry = '231226'): DistanceChangeRow =>
  ({ minutes, mark, asked: NOW - (minutes ?? 0) * 60_000, at: NOW - (minutes ?? 0) * 60_000, expiry, ...side(cePts, pePts) });
const show = () => render(<PhoneContext.Provider value={{ now: NOW, status: null, perp: 47_000, perpLive: true } as PhoneData}><DistanceChangeScreen /></PhoneContext.Provider>);

beforeEach(() => {
  getDistanceChange.mockReset();
  getDistanceChange.mockResolvedValue({ at: NOW, ref: 0.14, expiry: '231226', now: { ...side(900, 700), at: NOW },
    rows: [row(1, 905, 690), row(240, 1_200, 650), row(720, 1_400, 1_500, null, '221226'), row(null, null, null, 'dayStart')] });
});

describe('DistanceChangeScreen', () => {
  it('[critical] now, each side; every window from → now with the change; closer red, further green; another contract said', async () => {
    show();
    const now = await screen.findByLabelText('Distance now');
    expect(within(now).getByLabelText(/^CE 900 points/)).toBeInTheDocument();
    expect(within(now).getByLabelText(/^PE 700 points/)).toBeInTheDocument();
    const list = within(screen.getByRole('list', { name: 'Distance change by window' }));
    const four = within(list.getByLabelText('4h'));
    const ce = four.getByLabelText('CE: closer −300 points, from 1,200 to 900');
    expect(within(ce).getByText('−300').closest('span')).toHaveClass('text-[var(--down)]');
    const pe = four.getByLabelText('PE: further +50 points, from 650 to 700');
    expect(within(pe).getByText('+50').closest('span')).toHaveClass('text-[var(--up)]');
    expect(within(list.getByLabelText('12h')).getByText('day before')).toBeInTheDocument();
    expect(within(list.getByLabelText('1m')).queryByText('day before')).toBeNull();
    expect(within(screen.getByLabelText('Last settlement')).getByLabelText('CE: no record')).toBeInTheDocument();
    expect(getDistanceChange).toHaveBeenCalledWith(null, expect.any(Number), 0.14);
  });
});
