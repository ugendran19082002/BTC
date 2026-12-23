import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AccountTransferPanel, TransferKeyCard } from '@/components/accounts/AccountTransferPanel';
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
    party({ party: 1, name: 'High', open: 3 }),
    party({ party: 2, name: 'Medium', wallet: { balance: 50, available: 50, asset: 'USD' } }),
    party({ party: 3, name: 'Low', wallet: { balance: 80, available: 70, asset: 'USD' } }),
  ],
  log: [],
  ...o,
});
const row = (id: number, fromName: string, toName: string, status: 'done' | 'unknown', amount = 25) => ({
  id, requestId: `r${id}`, at: Date.now(), from: '1', to: '2', fromName, toName, asset: 'USD', amount, status, detail: status === 'done' ? `Moved $${amount}.00 from ${fromName} to ${toName}.` : 'No answer from Delta.',
  fromBefore: null, toBefore: null, fromAfter: null, toAfter: null, doneAt: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  api.getTransfer.mockResolvedValue(answer());
});

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const card = (name: RegExp) => within(screen.getByRole('list', { name: 'accounts' })).getByRole('listitem', { name });

describe('account transfer', () => {
  it('[critical] only the desk\'s accounts: no main account to choose; from the first to the second at first', async () => {
    render(<AccountTransferPanel />);
    await screen.findByLabelText('move money');
    expect(within(screen.getByRole('list', { name: 'accounts' })).getAllByRole('listitem')).toHaveLength(3);
    expect(screen.queryByText('Main account', { selector: 'option' })).toBeNull();
    expect(screen.getByLabelText('from account')).toHaveValue('1');
    expect(screen.getByLabelText('to account')).toHaveValue('2');
    expect(card(/^High \(from\)/)).toBeInTheDocument();
    expect(card(/^Medium \(to\)/)).toBeInTheDocument();
  });

  it('[critical] account -> account: checked on the screen, confirmed with a code, sent once with one request id', async () => {
    api.sendTransfer.mockResolvedValue(answer({ transfer: row(1, 'High', 'Medium', 'done') }));
    render(<AccountTransferPanel />);
    await screen.findByLabelText('move money');
    type('amount in dollars', '130');
    expect(await screen.findByText('High has $120.00 free: at most that can move now.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '$25' }));
    expect(screen.getByLabelText('after the transfer')).toHaveTextContent('High$200.00 → $175.00Medium$50.00 → $75.00');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText(/Enter your authenticator code to confirm/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Move $25.00' })).toBeDisabled();
    type('authenticator code to confirm the transfer', '123456');
    fireEvent.click(screen.getByRole('button', { name: 'Move $25.00' }));
    expect(await screen.findByText('Moved $25.00 from High to Medium.')).toBeInTheDocument();
    expect(api.sendTransfer).toHaveBeenCalledTimes(1);
    const sent = api.sendTransfer.mock.calls[0]![0] as Record<string, unknown>;
    expect(sent).toMatchObject({ from: 1, to: 2, amount: '25.00', code: '123456' });
    expect(String(sent.requestId)).toMatch(/^[A-Za-z0-9-]{8,64}$/);
  });

  it('tapping a card picks To; tapping To swaps; the swap button swaps; Max fills the giving account\'s free money', async () => {
    render(<AccountTransferPanel />);
    await screen.findByLabelText('move money');
    fireEvent.click(card(/^Low/));
    expect(screen.getByLabelText('to account')).toHaveValue('3');
    fireEvent.click(card(/^Low/));
    expect(screen.getByLabelText('from account')).toHaveValue('3');
    expect(screen.getByLabelText('to account')).toHaveValue('1');
    fireEvent.click(screen.getByRole('button', { name: 'swap from and to' }));
    expect(screen.getByLabelText('from account')).toHaveValue('1');
    expect(screen.getByText(/High has 3 open sales/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Max/ }));
    expect(screen.getByLabelText('amount in dollars')).toHaveValue('120.00');
    expect(screen.getByRole('button', { name: '$100' })).toBeEnabled();
  });

  it('choosing the same account in both: the other side swaps, never the same', async () => {
    render(<AccountTransferPanel />);
    await screen.findByLabelText('move money');
    fireEvent.change(screen.getByLabelText('to account'), { target: { value: '1' } });
    expect(screen.getByLabelText('to account')).toHaveValue('1');
    expect(screen.getByLabelText('from account')).toHaveValue('2');
  });

  it('a wrong code is said, and the confirm step stays open for another try', async () => {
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

  it('[critical] no key card on the transfer screen: with no main key, one line points to Accounts and nothing can move', async () => {
    api.getTransfer.mockResolvedValue(answer({ key: { set: false, readable: false, hint: null, savedAt: null, lastTest: null } }));
    render(<AccountTransferPanel />);
    await screen.findByLabelText('move money');
    expect(screen.queryByLabelText('main account key')).toBeNull();
    expect(screen.queryByRole('button', { name: /Add main key/ })).toBeNull();
    expect(screen.getByText('To move money, add the main account\'s key once under Logs → Accounts.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
  });

  it('the key card (under Accounts) says what it is for, and saving takes the key, the secret and a code', async () => {
    api.getTransfer.mockResolvedValue(answer({ key: { set: false, readable: false, hint: null, savedAt: null, lastTest: null } }));
    api.saveMainKey.mockResolvedValue(answer({ test: { ok: true, detail: 'Connected. Main wallet $500.00; 4 sub-accounts.' } }));
    render(<TransferKeyCard />);
    expect(await screen.findByText(/Used only by Logs → Account transfer/)).toBeInTheDocument();
    expect(screen.getByText(/main account's own money is never touched/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Add main key/ }));
    type('Main account API key', 'MAINkeyMAINkey7777');
    type('API secret', 'secretsecretsecret');
    type('authenticator code to save the main key', '123456');
    fireEvent.click(screen.getByRole('button', { name: 'Test and save' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Connected. Main wallet $500.00; 4 sub-accounts.');
    expect(api.saveMainKey).toHaveBeenCalledWith('MAINkeyMAINkey7777', 'secretsecretsecret', '123456');
  });

  it('the transfer log shows each one with its status', async () => {
    api.getTransfer.mockResolvedValue(answer({ log: [row(2, 'Medium', 'High', 'unknown', 10), row(1, 'High', 'Medium', 'done')] }));
    render(<AccountTransferPanel />);
    expect(await screen.findByText('Check on Delta')).toBeInTheDocument();
    expect(screen.getByText('Done')).toBeInTheDocument();
    expect(screen.getByLabelText('transfers')).toHaveTextContent('Medium → High');
  });
});
