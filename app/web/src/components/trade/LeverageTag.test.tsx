import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { LeverageTag } from '@/components/trade/LeverageTag';

/** The leverage tag (owner, 18 Dec 2026): the leverage a sale went out at, beside its delta. */
describe('LeverageTag', () => {
  it('[critical] says the leverage of a sale; nothing for a bought option or where it is not known', () => {
    const { rerender, container } = render(<LeverageTag leverage={150} />);
    expect(screen.getByLabelText('Leverage 150× when sold')).toHaveTextContent('150×');
    rerender(<LeverageTag leverage={150} long />);
    expect(container).toBeEmptyDOMElement();
    for (const none of [null, undefined, 0, Number.NaN]) {
      rerender(<LeverageTag leverage={none} />);
      expect(container).toBeEmptyDOMElement();
    }
  });
});
