import { one, query, rows } from '../db/pool.js';
import { migrate, type Migration } from '../db/migrate.js';
import { DeltaRefused, RateLimited, RequestTimedOut, signed, type Creds } from './signed.js';
import { brokerAccounts, refusalInWords } from './accounts.js';

/**
 * Account transfer (owner, 23 Dec 2026: "main account to sub accounts, sub accounts to main account ... new menu
 * logs -> account transfer, user friendly and best practice"; then "main account ethuku deva ila, 4 account kula amount
 * transfer"): money moved on Delta from one of the desk's accounts to another (all four are sub-accounts of one main
 * account), from the desktop's Logs menu.
 *
 * Delta's own call (its API reference, Wallet: "Sub-account transfer"): `POST /v2/wallets/sub_account_balance_transfer`
 * with `transferrer_user_id`, `transferee_user_id`, `asset_symbol`, `amount` -- signed with the MAIN account's key
 * ("make sure that the api key used to make this api request belongs to the main/parent account"). The main account is
 * one of the desk's own accounts (owner, 23 Dec 2026: "main account 4 account la etho oru account ... default high"), so
 * no key of its own is kept: the account chosen as the main (High until another is chosen) signs with its saved key.
 *
 * What makes it safe:
 *  - only from one desk account to another (Delta: "from one subaccount to another subaccount or to the main/parent
 *    account ... should belong to the same parent account");
 *  - each side's Delta user id read from its own wallet (`/v2/wallet/balances` carries `user_id`), and each side is the
 *    main account itself or in its own sub-account list (`/v2/sub_accounts`) before anything is sent;
 *  - never more than the giving side's free money (`available_balance`): margin open sales hold is never taken; and at
 *    most `TRANSFER_MAX_USD` a transfer;
 *  - a fresh authenticator code for every transfer, each one said on the phone; the main account is chosen only after
 *    its key is shown to list sub-accounts;
 *  - one at a time (one `sending` row, a unique index); a request id, so a double click or a resent request is one
 *    transfer; a write is never resent -- no answer is checked by reading both wallets back;
 *  - every transfer kept (`account_transfers`), with both wallets before and after.
 */

/** The most one transfer may move, USD (a typo guard: an extra zero). */
export const TRANSFER_MAX_USD = Number(process.env.TRANSFER_MAX_USD ?? 1000);
/** A `sending` row this old was left by a stop mid-send: said as unknown, so it never blocks the next transfer. */
export const SENDING_STALE_MS = 2 * 60_000;
/** Within this much (USD) a wallet read back is taken to show the amount moved. */
const MOVED_TOLERANCE_USD = 0.02;

const MIGRATIONS: Migration[] = [{
  id: 'transfer-001',
  up: `
    CREATE TABLE IF NOT EXISTS transfer_main_key (
      id                SMALLINT PRIMARY KEY CHECK (id = 1),
      api_key_sealed    TEXT    NOT NULL,
      api_secret_sealed TEXT    NOT NULL,
      key_hint          TEXT    NOT NULL,
      saved_at          BIGINT  NOT NULL,
      last_test_at      BIGINT,
      last_test_ok      BOOLEAN,
      last_test_detail  TEXT
    );
    CREATE TABLE IF NOT EXISTS account_transfers (
      id           BIGINT  GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      request_id   TEXT    NOT NULL UNIQUE,
      at           BIGINT  NOT NULL,
      from_party   TEXT    NOT NULL,
      to_party     TEXT    NOT NULL,
      from_name    TEXT    NOT NULL,
      to_name      TEXT    NOT NULL,
      from_user_id TEXT,
      to_user_id   TEXT,
      asset        TEXT    NOT NULL,
      amount       NUMERIC NOT NULL CHECK (amount > 0),
      status       TEXT    NOT NULL CHECK (status IN ('sending', 'done', 'refused', 'unknown')),
      detail       TEXT    NOT NULL DEFAULT '',
      from_before  NUMERIC,
      to_before    NUMERIC,
      from_after   NUMERIC,
      to_after     NUMERIC,
      done_at      BIGINT,
      ip           TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS account_transfers_one_sending ON account_transfers ((true)) WHERE status = 'sending';
    CREATE INDEX IF NOT EXISTS account_transfers_by_at ON account_transfers (at DESC);
  `,
}, {
  // The main account became one of the desk's own (23 Dec 2026): which one, and its last test. The key table held no
  // row anywhere (checked before this shipped) and is dropped only while still empty.
  id: 'transfer-002-main-account',
  up: `
    CREATE TABLE IF NOT EXISTS transfer_main (
      id               SMALLINT PRIMARY KEY CHECK (id = 1),
      account_id       INTEGER NOT NULL,
      saved_at         BIGINT  NOT NULL,
      last_test_at     BIGINT,
      last_test_ok     BOOLEAN,
      last_test_detail TEXT
    );
    DO $$ BEGIN
      IF to_regclass('transfer_main_key') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM transfer_main_key) THEN DROP TABLE transfer_main_key; END IF;
    END $$;
  `,
}];
let ready: Promise<void> | null = null;
export function transferSchema(): Promise<void> {
  if (ready) return ready;
  ready = migrate(MIGRATIONS).then(() => {}, (e) => { ready = null; throw e; });
  return ready;
}

// ---------------------------------------------------------------- Delta

export type Wallet = { balance: number; available: number; asset: string; userId: string | null };
export type SubAccount = { id: string; name: string; sub: boolean };
/** Delta's three calls, given so a test can stand in for Delta. */
export type TransferDelta = {
  wallet: (creds: Creds) => Promise<Wallet>;
  subAccounts: (main: Creds) => Promise<SubAccount[]>;
  send: (main: Creds, t: { fromUserId: string; toUserId: string; asset: string; amount: string }) => Promise<void>;
};

const num = (v: unknown): number | null => { const n = Number(v); return v === null || v === undefined || v === '' || !Number.isFinite(n) ? null : n; };

export const deltaTransfer: TransferDelta = {
  async wallet(creds) {
    const r = await signed<{ asset_symbol?: string; balance?: string; available_balance?: string; user_id?: number | string }[]>(creds, { method: 'GET', path: '/v2/wallet/balances', timeoutMs: 10_000 });
    const usd = r.find((b) => b.asset_symbol === 'USD' || b.asset_symbol === 'USDT');
    if (!usd) throw new Error('Delta shows no USD wallet on this account.');
    const available = num(usd.available_balance) ?? 0;
    return { balance: num(usd.balance) ?? available, available, asset: String(usd.asset_symbol), userId: usd.user_id === undefined || usd.user_id === null ? null : String(usd.user_id) };
  },
  async subAccounts(main) {
    const r = await signed<{ id?: string | number; account_name?: string; is_sub_account?: boolean }[]>(main, { method: 'GET', path: '/v2/sub_accounts', timeoutMs: 10_000 });
    return r.filter((x) => x.id !== undefined && x.id !== null).map((x) => ({ id: String(x.id), name: String(x.account_name ?? ''), sub: x.is_sub_account === true }));
  },
  async send(main, t) {
    // A write: sent once, never retried (a silence is checked by reading the wallets back).
    await signed<unknown>(main, {
      method: 'POST', path: '/v2/wallets/sub_account_balance_transfer', timeoutMs: 15_000,
      body: { transferrer_user_id: t.fromUserId, transferee_user_id: t.toUserId, asset_symbol: t.asset, amount: t.amount },
    });
  },
};

/** Delta's "no", in words a person can act on. */
export function transferRefusalInWords(e: unknown): string {
  if (e instanceof DeltaRefused) {
    const c = e.code.toLowerCase();
    if (c.includes('insufficient') || c.includes('balance')) return `Delta says there is not enough free money for this (${e.code}).`;
    if (c.includes('ip') || c.includes('signature') || c.includes('api_key') || c.includes('unauthorized') || c.includes('forbidden') || c.includes('permission')) return `${refusalInWords(e.code)} (${e.code})`;
    return `Delta refused it: ${e.detail ?? e.message} (${e.code}).`;
  }
  if (e instanceof RateLimited) return 'Delta is rate-limiting this server. Try again in a minute.';
  if (e instanceof RequestTimedOut) return 'No answer from Delta.';
  return (e as Error)?.message || 'Delta could not be asked.';
}

// ---------------------------------------------------------------- the main account: one of the desk's own

/** High, until another is chosen (owner, 23 Dec 2026: "default high account use paniko"). */
export const DEFAULT_MAIN_ACCOUNT_ID = 1;

export type MainView = {
  /** The account that signs transfers; null when no account can. */
  accountId: number | null;
  name: string | null;
  /** Its saved key can be read. */
  readable: boolean;
  /** Chosen on the screen (false: the default). */
  chosen: boolean;
  lastTest: { at: number; ok: boolean; detail: string } | null;
};
type MainRow = { account_id: number; last_test_at: string | null; last_test_ok: boolean | null; last_test_detail: string | null };

/** The main account as chosen (or the default) and its key. */
export async function mainAccount(): Promise<{ view: MainView; creds: Creds | null }> {
  await transferSchema();
  const r = await one<MainRow>('SELECT account_id, last_test_at, last_test_ok, last_test_detail FROM transfer_main WHERE id = 1');
  const reg = brokerAccounts();
  const wanted = r ? Number(r.account_id) : DEFAULT_MAIN_ACCOUNT_ID;
  const a = reg.get(wanted) ?? (r ? null : reg.default());
  const creds = a ? reg.credsOf(a.id) : null;
  const tested = r && a && Number(r.account_id) === a.id && r.last_test_at !== null;
  return {
    view: {
      accountId: a?.id ?? null, name: a?.name ?? null, readable: creds !== null, chosen: !!r,
      lastTest: tested ? { at: Number(r!.last_test_at), ok: r!.last_test_ok === true, detail: r!.last_test_detail ?? '' } : null,
    },
    creds,
  };
}

/** An account's key tried as the main: its wallet and its sub-account list. Only the main account lists sub-accounts. */
export async function testMainKey(creds: Creds, name = 'This account', d: TransferDelta = deltaTransfer): Promise<{ ok: boolean; detail: string }> {
  try {
    const [, subs] = await Promise.all([d.wallet(creds), d.subAccounts(creds)]);
    const n = subs.filter((s) => s.sub).length;
    if (n === 0) return { ok: false, detail: `${name} lists no sub-accounts on Delta, so it is not the main (parent) account. Choose the account that is.` };
    return { ok: true, detail: `${name} is the main account: ${n} sub-account${n === 1 ? '' : 's'} on Delta.` };
  } catch (e) {
    return { ok: false, detail: transferRefusalInWords(e) };
  }
}

export class TransferRefused extends Error {
  constructor(message: string, readonly status: 404 | 409 | 422 | 503 = 422) { super(message); this.name = 'TransferRefused'; }
}

async function keepMain(accountId: number, r: { ok: boolean; detail: string }, now: number): Promise<void> {
  await transferSchema();
  await query(
    `INSERT INTO transfer_main (id, account_id, saved_at, last_test_at, last_test_ok, last_test_detail) VALUES (1, $1, $2, $2, $3, $4)
     ON CONFLICT (id) DO UPDATE SET account_id = EXCLUDED.account_id, saved_at = EXCLUDED.saved_at, last_test_at = EXCLUDED.last_test_at,
       last_test_ok = EXCLUDED.last_test_ok, last_test_detail = EXCLUDED.last_test_detail`,
    [accountId, now, r.ok, r.detail]);
}

/** Choose the main account: kept only if its key lists sub-accounts on Delta. */
export async function chooseMainAccount(id: unknown, now: number, d: TransferDelta = deltaTransfer): Promise<{ ok: boolean; detail: string }> {
  const n = typeof id === 'number' ? id : typeof id === 'string' && /^\d+$/.test(id) ? Number(id) : NaN;
  const reg = brokerAccounts();
  const a = Number.isInteger(n) ? reg.get(n) : null;
  if (!a) throw new TransferRefused('No such account.', 404);
  const creds = reg.credsOf(a.id);
  if (!creds) throw new TransferRefused(`The key of "${a.name}" cannot be read: add it again under Accounts.`, 409);
  const t = await testMainKey(creds, a.name, d);
  if (t.ok) await keepMain(a.id, t, now);
  return t;
}

/** Test the main account as it stands, and keep the answer beside it. */
export async function testMainAccount(now: number, d: TransferDelta = deltaTransfer): Promise<{ ok: boolean; detail: string }> {
  const { view, creds } = await mainAccount();
  if (view.accountId === null) throw new TransferRefused('There is no account to use as the main account.', 409);
  if (!creds) throw new TransferRefused(`The key of "${view.name}" cannot be read: add it again under Accounts.`, 409);
  const t = await testMainKey(creds, view.name ?? 'This account', d);
  await keepMain(view.accountId, t, now);
  return t;
}

// ---------------------------------------------------------------- the transfers

/** A side of a transfer: the main account, or one of the desk's accounts by id. */
export type Party = number;
export type TransferRow = {
  id: number; requestId: string; at: number; from: string; to: string; fromName: string; toName: string; asset: string; amount: number;
  status: 'sending' | 'done' | 'refused' | 'unknown'; detail: string;
  fromBefore: number | null; toBefore: number | null; fromAfter: number | null; toAfter: number | null; doneAt: number | null;
};
type DbRow = {
  id: string; request_id: string; at: string; from_party: string; to_party: string; from_name: string; to_name: string; asset: string; amount: string;
  status: TransferRow['status']; detail: string; from_before: string | null; to_before: string | null; from_after: string | null; to_after: string | null; done_at: string | null;
};
const rowOf = (r: DbRow): TransferRow => ({
  id: Number(r.id), requestId: r.request_id, at: Number(r.at), from: r.from_party, to: r.to_party, fromName: r.from_name, toName: r.to_name,
  asset: r.asset, amount: Number(r.amount), status: r.status, detail: r.detail,
  fromBefore: num(r.from_before), toBefore: num(r.to_before), fromAfter: num(r.from_after), toAfter: num(r.to_after), doneAt: num(r.done_at),
});

export async function transferLog(limit = 100): Promise<TransferRow[]> {
  await transferSchema();
  return (await rows<DbRow>('SELECT * FROM account_transfers ORDER BY at DESC, id DESC LIMIT $1', [limit])).map(rowOf);
}
async function byRequest(requestId: string): Promise<TransferRow | null> {
  const r = await one<DbRow>('SELECT * FROM account_transfers WHERE request_id = $1', [requestId]);
  return r ? rowOf(r) : null;
}

export const partyOf = (v: unknown): Party | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** An amount as typed: dollars and at most two decimals, over zero, at most the cap. The text Delta is sent. */
export function amountOf(v: unknown, max = TRANSFER_MAX_USD): string {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new TransferRefused('Type the amount in dollars, at most two decimals (for example 50 or 12.5).');
  const n = Number(s);
  if (!(n > 0)) throw new TransferRefused('The amount must be more than $0.');
  if (n > max) throw new TransferRefused(`At most $${max.toLocaleString('en-US')} in one transfer.`);
  return n.toFixed(2);
}

export type TransferAsk = { from: unknown; to: unknown; amount: unknown; requestId: unknown };
export type Checked = {
  from: Party; to: Party; fromName: string; toName: string; amount: string; requestId: string;
  main: Creds; fromWallet: Wallet; toWallet: Wallet; fromCreds: Creds; toCreds: Creds;
};

/**
 * Everything that can be said "no" to before the code is asked for (so a code is never spent on a transfer that cannot
 * be made): two of the desk's accounts, how much, the main account's key, the wallets read now, both in its family.
 */
export async function checkTransfer(ask: TransferAsk, d: TransferDelta = deltaTransfer): Promise<Checked> {
  if (ask.from === 'main' || ask.to === 'main') throw new TransferRefused('Money moves between the desk\'s accounts: choose two of them.');
  const from = partyOf(ask.from), to = partyOf(ask.to);
  if (from === null || to === null) throw new TransferRefused('Choose where the money comes from and where it goes.');
  if (from === to) throw new TransferRefused('From and To are the same account.');
  const requestId = typeof ask.requestId === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(ask.requestId) ? ask.requestId : null;
  if (!requestId) throw new TransferRefused('The request has no id: reload the page.');
  const amount = amountOf(ask.amount);
  const { view: mv, creds: main } = await mainAccount();
  if (mv.accountId === null) throw new TransferRefused('Choose which account is the main (parent) account on Delta.', 409);
  if (!main) throw new TransferRefused(`The key of "${mv.name}" (the main account) cannot be read: add it again under Accounts.`, 409);
  const reg = brokerAccounts();
  const fa = reg.get(from), ta = reg.get(to);
  if (!fa || !ta) throw new TransferRefused('No such account.', 404);
  const fromCreds = reg.credsOf(from), toCreds = reg.credsOf(to);
  if (!fromCreds || !toCreds) throw new TransferRefused(`The key of "${!fromCreds ? fa.name : ta.name}" cannot be read: add it again under Accounts.`, 409);
  let fromWallet: Wallet, toWallet: Wallet, mainWallet: Wallet, subs: SubAccount[];
  try {
    [fromWallet, toWallet, mainWallet, subs] = await Promise.all([d.wallet(fromCreds), d.wallet(toCreds), d.wallet(main), d.subAccounts(main)]);
  } catch (e) { throw new TransferRefused(`Delta could not be read: ${transferRefusalInWords(e)}`, 503); }
  if (!fromWallet.userId || !toWallet.userId || !mainWallet.userId) throw new TransferRefused('Delta did not say the account\'s user id, so nothing is sent.', 503);
  if (fromWallet.userId === toWallet.userId) throw new TransferRefused('Both keys belong to the same Delta account.');
  if (!subs.some((s) => s.sub)) throw new TransferRefused(`${mv.name} lists no sub-accounts on Delta, so it is not the main (parent) account. Choose the account that is.`, 409);
  for (const [w, nm] of [[fromWallet, fa.name], [toWallet, ta.name]] as const) {
    if (w.userId !== mainWallet.userId && !subs.some((s) => s.id === w.userId)) {
      throw new TransferRefused(`"${nm}" is not ${mv.name} or one of its sub-accounts on Delta, so nothing is sent.`, 409);
    }
  }
  if (fromWallet.asset !== toWallet.asset) throw new TransferRefused(`The two wallets are in different coins (${fromWallet.asset} and ${toWallet.asset}).`);
  if (Number(amount) > fromWallet.available + 1e-9) {
    throw new TransferRefused(`"${fa.name}" has $${fromWallet.available.toFixed(2)} free (its open sales hold the rest): at most that can move now.`);
  }
  return { from, to, fromName: fa.name, toName: ta.name, amount, requestId, main, fromWallet, toWallet, fromCreds, toCreds };
}

let inFlight = false;

/**
 * Send a checked transfer: one at a time, kept before it is sent, never resent. Delta's answer, or -- with none -- both
 * wallets read back, decides what is kept: done, refused, or unknown (look on Delta).
 */
export async function sendTransfer(c: Checked, ip: string | null, now: () => number = Date.now, d: TransferDelta = deltaTransfer): Promise<TransferRow> {
  await transferSchema();
  const again = await byRequest(c.requestId);
  if (again) return again;
  if (inFlight) throw new TransferRefused('Another transfer is being sent. Wait for it.', 409);
  inFlight = true;
  try {
    const t0 = now();
    await query(`UPDATE account_transfers SET status = 'unknown', detail = 'The server stopped while it was being sent: look at Delta''s transfer history.', done_at = $1
                 WHERE status = 'sending' AND at < $2`, [t0, t0 - SENDING_STALE_MS]);
    try {
      await query(
        `INSERT INTO account_transfers (request_id, at, from_party, to_party, from_name, to_name, from_user_id, to_user_id, asset, amount, status, from_before, to_before, ip)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'sending', $11, $12, $13)`,
        [c.requestId, t0, String(c.from), String(c.to), c.fromName, c.toName, c.fromWallet.userId, c.toWallet.userId, c.fromWallet.asset, c.amount, c.fromWallet.balance, c.toWallet.balance, ip]);
    } catch (e) {
      const dup = await byRequest(c.requestId);
      if (dup) return dup;
      if ((e as { code?: string }).code === '23505') throw new TransferRefused('Another transfer is being sent. Wait for it.', 409);
      throw e;
    }
    let status: TransferRow['status'] = 'done', detail = '';
    try {
      await d.send(c.main, { fromUserId: c.fromWallet.userId!, toUserId: c.toWallet.userId!, asset: c.fromWallet.asset, amount: c.amount });
      detail = `Moved $${c.amount} from ${c.fromName} to ${c.toName}.`;
    } catch (e) {
      if (e instanceof DeltaRefused || e instanceof RateLimited) { status = 'refused'; detail = transferRefusalInWords(e); }
      else { status = 'unknown'; detail = `${transferRefusalInWords(e)} It may or may not have moved: the wallets were read back.`; }
    }
    // Both wallets read back: what the screen shows, and -- with no answer -- whether it moved.
    const [fa, ta] = await Promise.all([d.wallet(c.fromCreds).catch(() => null), d.wallet(c.toCreds).catch(() => null)]);
    if (status === 'unknown' && fa && ta) {
      const amt = Number(c.amount);
      const moved = Math.abs(c.fromWallet.balance - amt - fa.balance) <= MOVED_TOLERANCE_USD && Math.abs(c.toWallet.balance + amt - ta.balance) <= MOVED_TOLERANCE_USD;
      const still = Math.abs(c.fromWallet.balance - fa.balance) <= MOVED_TOLERANCE_USD && Math.abs(c.toWallet.balance - ta.balance) <= MOVED_TOLERANCE_USD;
      if (moved) { status = 'done'; detail = `Moved $${c.amount} from ${c.fromName} to ${c.toName} (Delta did not answer; both wallets show it).`; }
      else if (still) { detail = 'No answer from Delta, and both wallets are as they were: it most likely did not move. Look at Delta\'s transfer history before trying again.'; }
      else detail = 'No answer from Delta, and the wallets changed by another amount (sales or fees meanwhile). Look at Delta\'s transfer history before trying again.';
    }
    await query('UPDATE account_transfers SET status = $2, detail = $3, from_after = $4, to_after = $5, done_at = $6 WHERE request_id = $1',
      [c.requestId, status, detail, fa?.balance ?? null, ta?.balance ?? null, now()]);
    return (await byRequest(c.requestId))!;
  } finally {
    inFlight = false;
  }
}
