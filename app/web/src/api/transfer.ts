import { json, post } from './client';

/** Money between the desk's accounts (Logs -> Account transfer), signed by the one chosen as the main account. */
export type TransferWallet = { balance: number; available: number; asset: string };
export type TransferParty = {
  /** The desk account's id. */
  party: number;
  name: string;
  active: boolean;
  /** Open sales on the account now (null when they could not be read). */
  open: number | null;
  wallet: TransferWallet | null;
  /** Why the wallet could not be read. */
  note: string | null;
};
export type TransferRow = {
  id: number; requestId: string; at: number; from: string; to: string; fromName: string; toName: string; asset: string; amount: number;
  status: 'sending' | 'done' | 'refused' | 'unknown'; detail: string;
  fromBefore: number | null; toBefore: number | null; fromAfter: number | null; toAfter: number | null; doneAt: number | null;
};
/** The account chosen as the main (parent) account on Delta: its saved key signs transfers. High until another is chosen. */
export type MainView = { accountId: number | null; name: string | null; readable: boolean; chosen: boolean; lastTest: { at: number; ok: boolean; detail: string } | null };
export type TransferAnswer = {
  maxUsd: number;
  main: MainView;
  parties: TransferParty[];
  log: TransferRow[];
  test?: { ok: boolean; detail: string };
  transfer?: TransferRow;
};

export const getTransfer = () => json<TransferAnswer>('/api/transfer');
export const chooseMainAccount = (accountId: number) => post<TransferAnswer>('/api/transfer/main', { accountId });
export const testMainAccount = () => post<TransferAnswer>('/api/transfer/main/test', {});
export const sendTransfer = (t: { from: number; to: number; amount: string; requestId: string; code: string }) =>
  post<TransferAnswer>('/api/transfer', t);
