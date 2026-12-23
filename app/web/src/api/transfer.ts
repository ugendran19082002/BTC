import { json, post } from './client';

/** Money between the main Delta account and the desk's accounts (Logs -> Account transfer). */
export type TransferWallet = { balance: number; available: number; asset: string };
export type TransferParty = {
  /** 'main', or a desk account's id. */
  party: 'main' | number;
  name: string;
  active: boolean;
  /** Open sales on the account now (null for the main account, or when it could not be read). */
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
export type MainKeyView = { set: boolean; readable: boolean; hint: string | null; savedAt: number | null; lastTest: { at: number; ok: boolean; detail: string } | null };
export type TransferAnswer = {
  canStore: boolean;
  maxUsd: number;
  key: MainKeyView;
  parties: TransferParty[];
  log: TransferRow[];
  test?: { ok: boolean; detail: string };
  transfer?: TransferRow;
};

export const getTransfer = () => json<TransferAnswer>('/api/transfer');
export const saveMainKey = (apiKey: string, apiSecret: string, code: string) =>
  post<TransferAnswer>('/api/transfer/key', { api_key: apiKey, api_secret: apiSecret, code });
export const testMainKey = () => post<TransferAnswer>('/api/transfer/key/test', {});
export const removeMainKey = (code: string) => post<TransferAnswer>('/api/transfer/key/remove', { code });
export const sendTransfer = (t: { from: 'main' | number; to: 'main' | number; amount: string; requestId: string; code: string }) =>
  post<TransferAnswer>('/api/transfer', t);
