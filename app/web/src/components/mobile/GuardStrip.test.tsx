import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

const json = vi.fn();
vi.mock('@/api/client', () => ({ json: (...a: unknown[]) => json(...a) }));
const { GuardStrip } = await import('@/components/mobile/GuardStrip');

/** The entry guards over the home positions (1 Dec 2026): which are on, and CE / PE would go through now or not. */
const guard = (over: object = {}) => ({
  signalMomentumGuard: {
    on: true, pts: 200, unit: 'pct', pct: 0.8, sides: 'both', q15: { on: true, pct: 0.4 }, iv: { on: true, pts: 5 }, bid: { on: true, min: 500 },
    // BTC up 0.5% in 15 minutes: calls held back, puts free.
    now: { perp: 60_300, hourAgo: 60_100, rise: 200, quarterAgo: 60_000 }, ivNow: { iv: 0.40, hourAgo: 0.39 },
    ...over,
  },
});

beforeEach(() => json.mockReset());

describe('GuardStrip', () => {
  it('[critical] one row: the guards on, CE blocked and PE allowed, as the desk\'s pill reads them', async () => {
    json.mockResolvedValue(guard());
    render(<GuardStrip account={2} />);
    expect(await screen.findByRole('status', { name: 'Entry guards: Momentum ±0.8% · 15m ±0.4% · IV +5 · Bid 500' })).toBeInTheDocument();
    expect(json).toHaveBeenCalledWith('/api/strategies?account=2');
    expect(screen.getByLabelText('CE blocked: momentum 15m')).toHaveTextContent('CE ✕');
    expect(screen.getByLabelText('PE allowed')).toHaveTextContent('PE ✓');
  });

  it('every guard off says so; a server without guards shows nothing', async () => {
    json.mockResolvedValue(guard({ on: false, iv: { on: false, pts: 5 }, bid: { on: false, min: 500 } }));
    const { unmount } = render(<GuardStrip account={null} />);
    expect(await screen.findByText('Off: every signal can sell')).toBeInTheDocument();
    expect(json).toHaveBeenCalledWith('/api/strategies');
    unmount();
    json.mockResolvedValue({});
    const { container } = render(<GuardStrip account={null} />);
    await Promise.resolve();
    expect(container).toBeEmptyDOMElement();
  });
});
