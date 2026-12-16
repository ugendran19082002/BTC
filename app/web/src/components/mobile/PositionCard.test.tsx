import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { Trade } from '@/types/trade';
import { PositionCard } from '@/components/mobile/PositionCard';

const trade = (over: Partial<Trade> = {}): Trade => ({
  tradeId: 't1',
  symbol: 'P-BTC-43000-161226',
  productId: 1,
  optionSide: 'PE',
  phase: 'protected',
  position: -1,
  requestedSize: 1,
  entrySize: 1,
  entryAvgPrice: 71,
  exitSize: 0,
  exitAvgPrice: null,
  protection: { takeProfit: 'tp', stopLoss: 'sl' },
  realisedPnl: 0,
  fills: [],
  note: null,
  alarm: null,
  updatedAt: Date.now(),
  plan: { lots: 1, entry: { type: 'limit', timeoutMs: 5000, marketFallback: false }, takeProfitPrice: 20, stopPrice: 120, leverage: 200 },
  onBook: { target: 20, stop: 120 },
  ...over,
});

describe('the phone card: margin', () => {
  it('says what the trade holds, in dollars and rupees', () => {
    render(<PositionCard trade={trade({ live: { markPrice: 33, bid: 32, ask: 34, unrealisedPnl: 0, decayed: 0, liquidationPrice: 300, marginUsd: 0.433 } })} alarms={[]} perpMark={null} now={Date.now()} showAccount={false} />);
    expect(screen.getByText('Margin').parentElement).toHaveTextContent('Margin$0.433 · ₹36.80');
    // Entry first on the line, the margin last, pushed to the right end.
    const line = screen.getByText('Margin').closest('dl')!;
    expect(line.firstElementChild).toHaveTextContent(/^Entry/);
    expect(line.lastElementChild).toHaveTextContent(/^Margin/);
    expect(line.lastElementChild).toHaveClass('ml-auto');
  });

  it('is left out when the server does not send it', () => {
    render(<PositionCard trade={trade({ live: { markPrice: 33, bid: 32, ask: 34, unrealisedPnl: 0, decayed: 0, liquidationPrice: 300 } })} alarms={[]} perpMark={null} now={Date.now()} showAccount={false} />);
    expect(screen.queryByText(/Margin/)).not.toBeInTheDocument();
  });
});
