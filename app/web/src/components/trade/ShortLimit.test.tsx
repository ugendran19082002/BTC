import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const setShortCap = vi.fn();
vi.mock('@/api/desk', () => ({
  getSettings: () => Promise.resolve({ settings: {}, shortCap: { inForce: 159, ceiling: 3000, chosen: 159 } }),
  setShortCap: (...a: unknown[]) => setShortCap(...a),
}));
const { ShortLimit } = await import('@/components/trade/ShortLimit');
beforeEach(() => { setShortCap.mockReset(); });

describe('the short limit, changed in Settings', () => {
  const edit = async () => { await screen.findByText('97'); fireEvent.click(await screen.findByRole('button', { name: 'Edit the short limit' })); };

  it('[critical] opens on the limit in force, saves the new one, and shows what the server kept', async () => {
    setShortCap.mockResolvedValue({ shortCap: { inForce: 120, ceiling: 3000, chosen: 120 } });
    render(<ShortLimit held={97} inForce={159} />);
    await edit();
    expect(screen.getByLabelText('most contracts short')).toHaveValue(159);
    fireEvent.change(screen.getByLabelText('most contracts short'), { target: { value: '120' } });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(setShortCap).toHaveBeenCalledWith(120));
    await waitFor(() => expect(screen.getByLabelText('short cap')).toHaveTextContent('97 of 120 contracts'));
  });

  it('refuses a cap that is not a whole number of contracts, without asking the server', async () => {
    render(<ShortLimit held={97} inForce={159} />);
    await edit();
    fireEvent.change(screen.getByLabelText('most contracts short'), { target: { value: '2.5' } });
    fireEvent.click(screen.getByText('Save'));
    expect(await screen.findByText(/whole number of contracts/)).toBeInTheDocument();
    expect(setShortCap).not.toHaveBeenCalled();
  });

  it('the server\'s refusal is shown, and the limit stays', async () => {
    setShortCap.mockRejectedValue(new Error('Margin carries 300.'));
    render(<ShortLimit held={97} inForce={159} />);
    await edit();
    fireEvent.change(screen.getByLabelText('most contracts short'), { target: { value: '900' } });
    fireEvent.click(screen.getByText('Save'));
    expect(await screen.findByText('Margin carries 300.')).toBeInTheDocument();
    expect(screen.getByLabelText('short cap')).toHaveTextContent('97 of 159 contracts');
  });

  it('read-only: no Edit', () => {
    render(<ShortLimit held={11} inForce={126} readOnly />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
