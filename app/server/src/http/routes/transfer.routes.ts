import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { brokerAccounts } from '../../delta/accounts.js';
import {
  TRANSFER_MAX_USD, TransferRefused, checkTransfer, chooseMainAccount, deltaTransfer, mainAccount, sendTransfer, testMainAccount,
  transferLog, transferRefusalInWords, type TransferDelta, type Wallet,
} from '../../delta/transfer.js';
import { tradingServiceFor } from '../../trading/service.js';
import { refuse } from '../refuse.js';
import type { AuthService } from '../../auth/service.js';
import type { Creds } from '../../delta/signed.js';
import { ctxOf, tokenOf } from './session.routes.js';

/**
 * Logs -> Account transfer (owner, 23 Dec 2026): money from one of the desk's accounts to another, signed by the one chosen
 * as the main (parent) account -- High until another is chosen (delta/transfer.ts holds the rules). Desktop only on the
 * screen; every send takes a fresh authenticator code, the way removing an account does.
 */

export function registerTransferRoutes(app: FastifyInstance, o: { auth?: AuthService; delta?: TransferDelta } = {}): void {
  const d = o.delta ?? deltaTransfer;
  /** Each side's wallet now: held 5 seconds, so the screen open on it is a few reads, not a stream. */
  let held: { at: number; value: unknown } | null = null;
  const view = async (fresh = false) => {
    if (!fresh && held && Date.now() - held.at < 5_000) return held.value;
    const main = await mainAccount();
    const read = async (creds: Creds | null): Promise<{ wallet: Wallet | null; note: string | null }> => {
      if (!creds) return { wallet: null, note: 'Its key cannot be read.' };
      try { return { wallet: await d.wallet(creds), note: null }; } catch (e) { return { wallet: null, note: transferRefusalInWords(e) }; }
    };
    const accounts = brokerAccounts().list();
    const accW = await Promise.all(accounts.map((a) => read(brokerAccounts().credsOf(a.id))));
    const openOf = async (id: number): Promise<number | null> => {
      const svc = tradingServiceFor(id);
      if (!svc) return null;
      try { return (await svc.openTrades()).filter((t) => t.state.position !== 0).length; } catch { return null; }
    };
    const value = {
      maxUsd: TRANSFER_MAX_USD,
      main: main.view,
      // The desk's accounts only: the main account signs, it is never a side (owner, 23 Dec 2026).
      parties: await Promise.all(accounts.map(async (a, i) => ({ party: a.id, name: a.name, active: a.active, open: await openOf(a.id), ...strip(accW[i]!) }))),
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

  // Choose which account is the main (parent) account: kept only if its key lists sub-accounts on Delta.
  app.post('/api/transfer/main', async (req, reply) => {
    try {
      const t = await chooseMainAccount((req.body as { accountId?: unknown } | undefined)?.accountId, Date.now(), d);
      if (!t.ok) return refuse(reply, 422, { error: `Not changed: ${t.detail}` });
      return { ...(await view(true)) as object, test: t };
    } catch (e) { return said(reply, e); }
  });

  // Try the main account again (a read: no code).
  app.post('/api/transfer/main/test', async (_req, reply) => {
    try {
      const t = await testMainAccount(Date.now(), d);
      return { ...(await view(true)) as object, test: t };
    } catch (e) { return said(reply, e); }
  });

  // Move money: checked in full first (no code is spent on one that cannot be made), then the code, then sent once.
  app.post('/api/transfer', async (req, reply) => {
    const b = (req.body ?? {}) as { from?: unknown; to?: unknown; amount?: unknown; requestId?: unknown };
    try {
      const c = await checkTransfer({ from: b.from, to: b.to, amount: b.amount, requestId: b.requestId }, d);
      const what = `$${c.amount} from ${c.fromName} to ${c.toName}`;
      const no = await code(req, reply, { event: 'account_transfer', detail: what, alert: `💸 BTC Desk: moving ${what}, asked from ${req.ip || 'unknown'}.` }); if (no) return no;
      const row = await sendTransfer(c, req.ip || null, Date.now, d);
      return { ...(await view(true)) as object, transfer: row };
    } catch (e) { return said(reply, e); }
  });
}
