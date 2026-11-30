import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { DeltaTag } from '@/components/trade/DeltaTag';

/** The delta tag (owner, 30 Nov 2026): the delta a trade was sold at, beside its side and size. */
describe('DeltaTag', () => {
  it('[critical] says the delta to two places; the exact figure in its title; from the record said so', () => {
    const { rerender, container } = render(<DeltaTag delta={0.128} />);
    expect(screen.getByLabelText('Delta 0.13 when sold')).toHaveTextContent('Δ0.13');
    expect(screen.getByLabelText('Delta 0.13 when sold')).toHaveAttribute('title', 'Delta 0.13 when sold · 0.128');
    rerender(<DeltaTag delta={0.091} approx />);
    expect(screen.getByLabelText('Delta 0.09 when sold (from the minute record at the entry)')).toHaveTextContent('Δ0.09');
    rerender(<DeltaTag delta={null} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<DeltaTag delta={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });
});
