import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { brokerAccounts } from '../../delta/accounts.js';
import {
  TRANSFER_MAX_USD, TransferRefused, canStoreMainKey, checkTransfer, deltaTransfer, mainKey, noteMainKeyTest, removeMainKey, saveMainKey,
  sendTransfer, testMainKey, transferLog, transferRefusalInWords, type Party, type PartyInfo, type TransferDelta, type Wallet,
} from '../../delta/transfer.js';
import { tradingServiceFor } from '../../trading/service.js';
import { refuse } from '../refuse.js';
import type { AuthService } from '../../auth/service.js';
import type { Creds } from '../../delta/signed.js';
import { ctxOf, tokenOf } from './session.routes.js';

/**
 * Logs -> Account transfer (owner, 23 Dec 2026): money between the main Delta account and the desk's accounts
 * (delta/transfer.ts holds the rules). Desktop only on the screen; every send and every change of the main key takes a
 * fresh authenticator code, the way removing an account does.
 */

export function registerTransferRoutes(app: FastifyInstance, o: { auth?: AuthService; delta?: TransferDelta } = {}): void {
  const d = o.delta ?? deltaTransfer;
  /** A side of a transfer: the main account's key, or one of the desk's accounts. */
  const withMain = async (p: Party): Promise<PartyInfo | null> => {
    if (p === 'main') return { creds: (await mainKey()).creds, name: 'Main account' };
    const a = brokerAccounts().get(p);
    return a ? { creds: brokerAccounts().credsOf(p), name: a.name } : null;
  };

  /** Each side's wallet now: held 5 seconds, so the screen open on it is a few reads, not a stream. */
  let held: { at: number; value: unknown } | null = null;
  const view = async (fresh = false) => {
    if (!fresh && held && Date.now() - held.at < 5_000) return held.value;
    const key = await mainKey();
    const read = async (creds: Creds | null): Promise<{ wallet: Wallet | null; note: string | null }> => {
      if (!creds) return { wallet: null, note: 'Its key cannot be read.' };
      try { return { wallet: await d.wallet(creds), note: null }; } catch (e) { return { wallet: null, note: transferRefusalInWords(e) }; }
    };
    const accounts = brokerAccounts().list();
    const [mainW, ...accW] = await Promise.all([key.creds ? read(key.creds) : Promise.resolve({ wallet: null, note: key.view.set ? 'The main key cannot be read: save it again.' : 'Save the main account\'s API key first.' }),
      ...accounts.map((a) => read(brokerAccounts().credsOf(a.id)))]);
    const openOf = async (id: number): Promise<number | null> => {
      const svc = tradingServiceFor(id);
      if (!svc) return null;
      try { return (await svc.openTrades()).filter((t) => t.state.position !== 0).length; } catch { return null; }
    };
    const value = {
      canStore: canStoreMainKey(),
      maxUsd: TRANSFER_MAX_USD,
      key: key.view,
      parties: [
        { party: 'main', name: 'Main account', active: true, open: null, ...strip(mainW) },
        ...await Promise.all(accounts.map(async (a, i) => ({ party: a.id, name: a.name, active: a.active, open: await openOf(a.id), ...strip(accW[i]!) }))),
      ],
      log: await transferLog(100),
    };
    held = { at: Date.now(), value };
    return value;
  };
  /** The user id stays on the server: the screen needs only the money. */
  const strip = (x: { wallet: Wallet | null; note: string | null }) => ({ wallet: x.wallet ? { balance: x.wallet.balance, available: x.wallet.available, asset: x.wallet.asset } : null, note: x.note });

  const said = (reply: FastifyReply, e: unknown) => {
    if (e instanceof TransferRefused) return refuse(reply, e.status, { error: e.message });
    throw e;
  };
  /** A fresh authenticator code: null when it is right, else the refusal to answer with. */
  const code = async (req: FastifyRequest, reply: FastifyReply, done: { event: string; detail: string; alert: string }): Promise<{ error: string; restart?: true } | null> => {
    if (!o.auth) return refuse(reply, 409, { error: 'Sign-in is not set up on this server, so this cannot be confirmed.' });
    const c = (req.body as { code?: unknown } | undefined)?.code;
    if (typeof c !== 'string' || !/^\d{6}$/.test(c.replace(/\s+/g, ''))) return refuse(reply, 422, { error: 'Enter the 6-digit code from your authenticator app.' });
    const r = await o.auth.confirmWithCode(tokenOf(req), c, ctxOf(req), done);
    if (!r.ok) return refuse(reply, r.status, { error: r.error, ...(r.restart ? { restart: true as const } : {}) });
    return null;
  };

  app.get('/api/transfer', async () => await view());

  // Save or replace the main account's key: tested first (it must list sub-accounts), then kept sealed. Takes a code.
  app.post('/api/transfer/key', async (req, reply) => {
    const b = (req.body ?? {}) as { api_key?: unknown; api_secret?: unknown };
    try {
      if (!canStoreMainKey()) throw new TransferRefused('This server cannot encrypt a key (DESK_SESSION_SECRET is not set).', 409);
      const no = await code(req, reply, { event: 'transfer_key_saved', detail: 'main account key for transfers', alert: `🔐 BTC Desk: the main account's API key for transfers was saved, from ${req.ip || 'unknown'}.` }); if (no) return no;
      const t = await saveMainKey(b.api_key, b.api_secret, Date.now(), d);
      if (!t.ok) return refuse(reply, 422, { error: `Not saved: ${t.detail}` });
      return { ...(await view(true)) as object, test: t };
    } catch (e) { return said(reply, e); }
  });

  // Try the saved main key again (a read: no code).
  app.post('/api/transfer/key/test', async (_req, reply) => {
    const { creds, view: v } = await mainKey();
    if (!v.set) return refuse(reply, 409, { error: 'No main key saved.' });
    if (!creds) return refuse(reply, 409, { error: 'The saved main key cannot be read: save it again.' });
    const t = await testMainKey(creds, d);
    await noteMainKeyTest(t, Date.now());
    return { ...(await view(true)) as object, test: t };
  });

  // Remove the main key: no transfer can be made until one is saved again. Takes a code.
  app.post('/api/transfer/key/remove', async (req, reply) => {
    const no = await code(req, reply, { event: 'transfer_key_removed', detail: 'main account key for transfers', alert: `🔐 BTC Desk: the main account's API key for transfers was removed, from ${req.ip || 'unknown'}.` }); if (no) return no;
    await removeMainKey();
    return await view(true);
  });

  // Move money: checked in full first (no code is spent on one that cannot be made), then the code, then sent once.
  app.post('/api/transfer', async (req, reply) => {
    const b = (req.body ?? {}) as { from?: unknown; to?: unknown; amount?: unknown; requestId?: unknown };
    try {
      const c = await checkTransfer({ from: b.from, to: b.to, amount: b.amount, requestId: b.requestId }, withMain, d);
      const what = `$${c.amount} from ${c.fromName} to ${c.toName}`;
      const no = await code(req, reply, { event: 'account_transfer', detail: what, alert: `💸 BTC Desk: moving ${what}, asked from ${req.ip || 'unknown'}.` }); if (no) return no;
      const row = await sendTransfer(c, req.ip || null, Date.now, d);
      return { ...(await view(true)) as object, transfer: row };
    } catch (e) { return said(reply, e); }
  });
}
