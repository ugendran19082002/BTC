import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccountTransferPanel } from '@/components/accounts/AccountTransferPanel';
import type { TransferAnswer, TransferParty } from '@/api/transfer';

const api = { getTransfer: vi.fn(), saveMainKey: vi.fn(), testMainKey: vi.fn(), removeMainKey: vi.fn(), sendTransfer: vi.fn() };
vi.mock('@/api/transfer', () => ({
  getTransfer: (...a: unknown[]) => api.getTransfer(...a),
  saveMainKey: (...a: unknown[]) => api.saveMainKey(...a),
  testMainKey: (...a: unknown[]) => api.testMainKey(...a),
  removeMainKey: (...a: unknown[]) => api.removeMainKey(...a),
  sendTransfer: (...a: unknown[]) => api.sendTransfer(...a),
}));

const party = (o: Partial<TransferParty>): TransferParty => ({ party: 1, name: 'High', active: true, open: 0, wallet: { balance: 200, available: 120, asset: 'USD' }, note: null, ...o });
const answer = (o: Partial<TransferAnswer> = {}): TransferAnswer => ({
  canStore: true, maxUsd: 1000,
  key: { set: true, readable: true, hint: '7777', savedAt: 0, lastTest: { at: Date.now(), ok: true, detail: 'Connected. Main wallet $500.00; 4 sub-accounts.' } },
  parties: [
    party({ party: 'main', name: 'Main account', open: null, wallet: { balance: 500, available: 500, asset: 'USD' } }),
    party({ party: 1, name: 'High', open: 3 }),
    party({ party: 2, name: 'Medium', wallet: { balance: 50, available: 50, asset: 'USD' } }),
  ],
  log: [],
  ...o,
});

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  api.getTransfer.mockResolvedValue(answer());
});

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('account transfer', () => {
  it('[critical] main -> account: checked on the screen, confirmed with a code, sent once with one request id', async () => {
    api.sendTransfer.mockResolvedValue(answer({ transfer: { id: 1, requestId: 'r', at: Date.now(), from: 'main', to: '1', fromName: 'Main account', toName: 'High', asset: 'USD', amount: 25, status: 'done', detail: 'Moved $25.00 from Main account to High.', fromBefore: 500, toBefore: 200, fromAfter: 475, toAfter: 225, doneAt: Date.now() } }));
    render(<AccountTransferPanel />);
    await screen.findByLabelText('move money');
    type('amount in dollars', '600');
    expect(await screen.findByText('Main account has $500.00 free: at most that can move now.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    type('amount in dollars', '25');
    expect(screen.getByText(/Main account/, { selector: 'b' }).parentElement).toHaveTextContent('$500.00 → $475.00');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText(/Enter your authenticator code to confirm/)).toBeInTheDocument();
    const go = screen.getByRole('button', { name: 'Move $25.00' });
    expect(go).toBeDisabled();
    type('authenticator code to confirm the transfer', '123456');
    fireEvent.click(screen.getByRole('button', { name: 'Move $25.00' }));
    expect(await screen.findByText('Moved $25.00 from Main account to High.')).toBeInTheDocument();
    expect(api.sendTransfer).toHaveBeenCalledTimes(1);
    const sent = api.sendTransfer.mock.calls[0]![0] as Record<string, unknown>;
    expect(sent).toMatchObject({ from: 'main', to: 1, amount: '25.00', code: '123456' });
    expect(String(sent.requestId)).toMatch(/^[A-Za-z0-9-]{8,64}$/);
  });

  it('account -> main: Max fills the free money, and open sales are pointed out', async () => {
    render(<AccountTransferPanel />);
    await screen.findByLabelText('move money');
    fireEvent.click(screen.getByRole('radio', { name: /Account → main/ }));
    expect(screen.getByText(/High has 3 open sales/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Max/ }));
    expect(screen.getByLabelText('amount in dollars')).toHaveValue('120.00');
  });

  it('a refusal is said, and a wrong code leaves the confirm step open for another try', async () => {
    api.sendTransfer.mockRejectedValue(new Error('The authenticator code is not right. Use the newest code in the app.'));
    render(<AccountTransferPanel />);
    await screen.findByLabelText('move money');
    type('amount in dollars', '5');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    type('authenticator code to confirm the transfer', '000000');
    fireEvent.click(screen.getByRole('button', { name: 'Move $5.00' }));
    expect(await screen.findByText(/code is not right/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Move $5.00' })).toBeDisabled());
  });

  it('with no main key: says how to get one, and nothing can be moved', async () => {
    api.getTransfer.mockResolvedValue(answer({ key: { set: false, readable: false, hint: null, savedAt: null, lastTest: null } }));
    render(<AccountTransferPanel />);
    expect(await screen.findByRole('button', { name: /Add main key/ })).toBeEnabled();
    expect(screen.getByText('Save the main account\'s key first (above).')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
  });

  it('the transfer log shows each one with its status', async () => {
    api.getTransfer.mockResolvedValue(answer({ log: [
      { id: 2, requestId: 'b', at: Date.now(), from: '1', to: 'main', fromName: 'High', toName: 'Main account', asset: 'USD', amount: 10, status: 'unknown', detail: 'No answer from Delta.', fromBefore: null, toBefore: null, fromAfter: null, toAfter: null, doneAt: null },
      { id: 1, requestId: 'a', at: Date.now(), from: 'main', to: '1', fromName: 'Main account', toName: 'High', asset: 'USD', amount: 25, status: 'done', detail: 'Moved.', fromBefore: null, toBefore: null, fromAfter: null, toAfter: null, doneAt: null },
    ] }));
    render(<AccountTransferPanel />);
    expect(await screen.findByText('Check on Delta')).toBeInTheDocument();
    expect(screen.getByText('Done')).toBeInTheDocument();
    expect(screen.getByLabelText('transfers')).toHaveTextContent('High → Main account');
  });
});
