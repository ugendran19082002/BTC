import { describe, expect, it } from 'vitest';
import { cleanDeskName } from '@/lib/desk-name';

describe('the desk name', () => {
  it('[critical] is trimmed, its spaces run together, and refused when empty or over 30 letters', () => {
    expect(cleanDeskName('  Ugendran   Desk ')).toBe('Ugendran Desk');
    expect(cleanDeskName('')).toBeNull();
    expect(cleanDeskName('   ')).toBeNull();
    expect(cleanDeskName('x'.repeat(30))).toBe('x'.repeat(30));
    expect(cleanDeskName('x'.repeat(31))).toBeNull();
  });
});

import { fireEvent, render, screen } from '@testing-library/react';
import { DeskNameField } from '@/components/auth/ProfileMenu';

describe('the desk name field', () => {
  it('[critical] saves a new name, and will not save an empty one', async () => {
    localStorage.clear();
    render(<DeskNameField />);
    const field = screen.getByLabelText('Desk name') as HTMLInputElement;
    expect(field.value).toBe('BTC Desk');
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    fireEvent.change(field, { target: { value: '   ' } });
    expect(save).toBeDisabled();
    expect(screen.getByText('A name is needed.')).toBeInTheDocument();
    fireEvent.change(field, { target: { value: '  Ugendran  Desk ' } });
    fireEvent.click(save);
    expect(JSON.parse(localStorage.getItem('btc-desk:desk:name')!)).toBe('Ugendran Desk');
    expect(await screen.findByRole('button', { name: 'Reset' })).toBeInTheDocument();
  });
});
