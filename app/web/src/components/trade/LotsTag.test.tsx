import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { LotsTag } from '@/components/trade/LotsTag';

/** The lots tag beside the leverage (owner, 22 Dec 2026: "leverage pakathula lot tag"). */
describe('LotsTag', () => {
  it('[critical] says the lots; more than one stands out; nothing where not known', () => {
    const { rerender, container } = render(<LotsTag lots={1} />);
    expect(screen.getByLabelText('1 lot')).toHaveTextContent('1 lot');
    const one = screen.getByLabelText('1 lot').className;
    rerender(<LotsTag lots={2} />);
    expect(screen.getByLabelText('2 lots')).toHaveTextContent('2 lots');
    expect(screen.getByLabelText('2 lots').className).not.toBe(one);
    for (const x of [0, null, undefined, Number.NaN]) { rerender(<LotsTag lots={x} />); expect(container).toBeEmptyDOMElement(); }
  });
});
