import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AccountTransferPanel } from '@/components/accounts/AccountTransferPanel';
import type { TransferAnswer, TransferParty } from '@/api/transfer';

const api = { getTransfer: vi.fn(), chooseMainAccount: vi.fn(), testMainAccount: vi.fn(), sendTransfer: vi.fn() };
vi.mock('@/api/transfer', () => ({
  getTransfer: (...a: unknown[]) => api.getTransfer(...a),
  chooseMainAccount: (...a: unknown[]) => api.chooseMainAccount(...a),
  testMainAccount: (...a: unknown[]) => api.testMainAccount(...a),
  sendTransfer: (...a: unknown[]) => api.sendTransfer(...a),
}));

const party = (o: Partial<TransferParty>): TransferParty => ({ party: 1, name: 'High', active: true, open: 0, wallet: { balance: 200, available: 120, asset: 'USD' }, note: null, ...o });
const answer = (o: Partial<TransferAnswer> = {}): TransferAnswer => ({
  maxUsd: 1000,
  main: { accountId: 1, name: 'High', readable: true, chosen: false, lastTest: null },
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
  it('[critical] the main account is one of the four, High by default; no key to add, no main row to move to', async () => {
    render(<AccountTransferPanel />);
    await screen.findByLabelText('move money');
    expect(screen.getByLabelText('main account')).toHaveValue('1');
    expect(screen.getByText('Default · not tested yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add main key/ })).toBeNull();
    expect(within(screen.getByRole('list', { name: 'accounts' })).getAllByRole('listitem')).toHaveLength(3);
    expect(card(/^High/)).toHaveTextContent('Main');
    expect(screen.getByLabelText('from account')).toHaveValue('1');
    expect(screen.getByLabelText('to account')).toHaveValue('2');
  });

  it('choosing another main account asks the server, which says whether it is the main on Delta', async () => {
    api.chooseMainAccount.mockRejectedValue(new Error('Not changed: Medium lists no sub-accounts on Delta, so it is not the main (parent) account. Choose the account that is.'));
    render(<AccountTransferPanel />);
    await screen.findByLabelText('move money');
    fireEvent.change(screen.getByLabelText('main account'), { target: { value: '2' } });
    expect(await screen.findByText(/Medium lists no sub-accounts/)).toBeInTheDocument();
    expect(api.chooseMainAccount).toHaveBeenCalledWith(2);
  });

  it('[critical] rupees by default: ₹2,125 is sent as $25.00, confirmed with a code, once, with one request id', async () => {
    api.sendTransfer.mockResolvedValue(answer({ transfer: row(1, 'High', 'Medium', 'done') }));
    render(<AccountTransferPanel />);
    await screen.findByLabelText('move money');
    expect(screen.getByRole('radio', { name: '₹ INR' })).toHaveAttribute('aria-checked', 'true');
    type('amount in rupees', '20000');
    expect(await screen.findByText(/High has \$120\.00 · ₹10,200 free/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    type('amount in rupees', '2125');
    expect(screen.getByLabelText('amount in both')).toHaveTextContent('= $25.00 · ₹2,125');
    expect(screen.getByLabelText('after the transfer')).toHaveTextContent('$175.00');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText(/Enter your authenticator code to confirm/)).toBeInTheDocument();
    type('authenticator code to confirm the transfer', '123456');
    fireEvent.click(screen.getByRole('button', { name: 'Move ₹2,125' }));
    expect(await screen.findByText('Moved $25.00 from High to Medium.')).toBeInTheDocument();
    expect(api.sendTransfer).toHaveBeenCalledTimes(1);
    const sent = api.sendTransfer.mock.calls[0]![0] as Record<string, unknown>;
    expect(sent).toMatchObject({ from: 1, to: 2, amount: '25.00', code: '123456' });
    expect(String(sent.requestId)).toMatch(/^[A-Za-z0-9-]{8,64}$/);
  });

  it('Delta moves whole cents: ₹10 is the nearest, $0.12 = ₹10.20, and the screen says why (never "$0.110")', async () => {
    render(<AccountTransferPanel />);
    await screen.findByLabelText('move money');
    type('amount in rupees', '10');
    expect(screen.getByLabelText('amount in both')).toHaveTextContent('= $0.12 · ₹10.20');
    expect(screen.getByLabelText('amount in both')).toHaveTextContent('Delta moves whole cents — $0.01 is ₹0.85 — so ₹10 becomes the nearest, ₹10.20');
    type('amount in rupees', '2000');
    expect(screen.getByLabelText('amount in both')).toHaveTextContent('= $23.53 · ₹2,000.05');
    type('amount in rupees', '2125');
    expect(screen.getByLabelText('amount in both')).toHaveTextContent('(Delta is sent dollars, at ₹85 a dollar)');
  });

  it('dollars too: the amount carries over when switching, and the choice is remembered', async () => {
    const { unmount } = render(<AccountTransferPanel />);
    await screen.findByLabelText('move money');
    type('amount in rupees', '850');
    fireEvent.click(screen.getByRole('radio', { name: '$ USD' }));
    expect(screen.getByLabelText('amount in dollars')).toHaveValue('10.00');
    expect(screen.getByLabelText('amount in both')).toHaveTextContent('= $10.00 · ₹850');
    expect(screen.getByRole('button', { name: '$100' })).toBeEnabled();
    unmount();
    render(<AccountTransferPanel />);
    await screen.findByLabelText('move money');
    expect(screen.getByRole('radio', { name: '$ USD' })).toHaveAttribute('aria-checked', 'true');
  });

  it('tapping a card picks To; tapping To swaps; Max fills the giving account\'s free money in rupees', async () => {
    render(<AccountTransferPanel />);
    await screen.findByLabelText('move money');
    fireEvent.click(card(/^Low/));
    expect(screen.getByLabelText('to account')).toHaveValue('3');
    fireEvent.click(card(/^Low/));
    expect(screen.getByLabelText('from account')).toHaveValue('3');
    fireEvent.click(screen.getByRole('button', { name: 'swap from and to' }));
    expect(screen.getByLabelText('from account')).toHaveValue('1');
    expect(screen.getByText(/High has 3 open sales/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Max/ }));
    expect(screen.getByLabelText('amount in rupees')).toHaveValue('10200');
  });

  it('a wrong code is said, and the confirm step stays open for another try', async () => {
    api.sendTransfer.mockRejectedValue(new Error('The authenticator code is not right. Use the newest code in the app.'));
    render(<AccountTransferPanel />);
    await screen.findByLabelText('move money');
    type('amount in rupees', '425');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    type('authenticator code to confirm the transfer', '000000');
    fireEvent.click(screen.getByRole('button', { name: 'Move ₹425' }));
    expect(await screen.findByText(/code is not right/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Move ₹425' })).toBeDisabled());
  });

  it('the transfer log shows each one with its status, in dollars and rupees', async () => {
    api.getTransfer.mockResolvedValue(answer({ log: [row(2, 'Medium', 'High', 'unknown', 10), row(1, 'High', 'Medium', 'done')] }));
    render(<AccountTransferPanel />);
    expect(await screen.findByText('Check on Delta')).toBeInTheDocument();
    expect(screen.getByText('Done')).toBeInTheDocument();
    expect(screen.getByLabelText('transfers')).toHaveTextContent('Medium → High');
    expect(screen.getByLabelText('transfers')).toHaveTextContent('$25.00 · ₹2,125');
  });
});
