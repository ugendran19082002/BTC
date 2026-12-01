import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MiniRail } from '@/components/mobile/MiniRail';

/** The home list's one-line rail (1 Dec 2026): prices at the ends, the premium kept on the pill, said in full to a reader. */
describe('MiniRail', () => {
  it('[critical] a sale: TGT left, SL right, the premium kept on the pill -- one line, prices not shares', () => {
    render(<MiniRail entry={58.8} target={4.1} stop={192.4} current={45} nowLabel="ask" />);
    const rail = screen.getByRole('img');
    expect(rail).toHaveAccessibleName('entry 58.80, ask 45.00, +23% of the premium kept, target 4.10, stop 192.40');
    expect(rail).toHaveTextContent('TGT 4.10');
    expect(rail).toHaveTextContent('+23%');
    expect(rail).toHaveTextContent('SL 192.40');
    expect(rail.textContent).not.toMatch(/away|to go/);
  });

  it('toward the stop: the pill says the loss, in red', () => {
    render(<MiniRail entry={20} target={1.6} stop={70} current={30} nowLabel="ask" />);
    const pill = screen.getByText('−50%');
    expect(pill.className).toContain('bg-[var(--down)]');
  });

  it('nothing to draw without a target or a stop', () => {
    const { container } = render(<MiniRail entry={20} target={null} stop={null} current={18} nowLabel="ask" />);
    expect(container).toBeEmptyDOMElement();
  });
});
