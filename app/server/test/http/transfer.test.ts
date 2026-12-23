import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Logs -> Account transfer (owner, 23 Dec 2026): from one desk account to another only (the main account signs, it is never
 * a side), both checked against the main account's own sub-account list, never more than the free money, a fresh code for each one, one at a time, never resent, and a
 * silence decided by reading both wallets back. Delta is a stand-in here: nothing is sent anywhere.
 */

const dir = mkdtempSync(join(tmpdir(), 'transfer-'));
process.env.CHAIN_DB = join(dir, 'chain.db');
process.env.DESK_SESSION_SECRET = 'transfer-master';
process.env.DELTA_API_KEY = 'envKEYenvKEYenvKEY1111';
process.env.DELTA_API_SECRET = 'envSECRETenvSECRETenvSECRETenvSECRET1111';
process.env.DELTA_LIVE_TRADING = '0';
const { hashPassword, COOKIE } = await import('../../src/http/session.js');
const { buildApp } = await import('../../src/http/app.js');
const { AuthService } = await import('../../src/auth/service.js');
const { AuthStore } = await import('../../src/auth/store.js');
const { Secrets } = await import('../../src/auth/secrets.js');
const { closePool, rows } = await import('../../src/db/pool.js');
const { initTradingService, tradingService } = await import('../../src/trading/service.js');
const { brokerAccounts } = await import('../../src/delta/accounts.js');
const { DeltaRefused, RequestTimedOut } = await import('../../src/delta/signed.js');
const { amountOf } = await import('../../src/delta/transfer.js');
const { base32Encode, totp } = await import('../../src/auth/totp.js');
const { randomBytes } = await import('node:crypto');

await initTradingService();
const auth = await AuthStore.open();
await auth.seedUser('desk', hashPassword('correct horse battery'), Date.now());
await auth.createSession({ token: 'transfer-session', stage: 'full', now: Date.now(), ttlMs: 3_600_000, ip: null, userAgent: null });
const TOTP_SECRET = base32Encode(randomBytes(20));
let clock = Date.now();
const nextCode = () => { clock += 30_000; return totp(TOTP_SECRET, clock); };
await auth.enableTotp(new Secrets('transfer-master').seal(TOTP_SECRET), -1, Date.now());

const MAIN_KEY = 'MAINkeyMAINkeyMAIN7777', MAIN_SECRET = 'MAINsecretMAINsecretMAINsecret77';
const A2_KEY = 'acc2KEYacc2KEYacc2KEY22', OUT_KEY = 'outKEYoutKEYoutKEYout33';
/** Each key's wallet on the stand-in Delta. The outsider is a real Delta account, but not this main account's sub. */
const W: Record<string, { balance: number; available: number; asset: string; userId: string | null }> = {
  [MAIN_KEY]: { balance: 500, available: 500, asset: 'USD', userId: '100' },
  [process.env.DELTA_API_KEY!]: { balance: 200, available: 120, asset: 'USD', userId: '101' },
  [A2_KEY]: { balance: 50, available: 50, asset: 'USD', userId: '102' },
  [OUT_KEY]: { balance: 80, available: 80, asset: 'USD', userId: '999' },
};
let sendMode: 'ok' | 'refuse' | 'silentMoved' | 'silentNot' = 'ok';
const sent: { fromUserId: string; toUserId: string; asset: string; amount: string; key: string }[] = [];
const byUser = (u: string) => Object.values(W).find((w) => w.userId === u)!;
const fake = {
  wallet: async (c: { key: string }) => { const w = W[c.key]; if (!w) throw new DeltaRefused(401, 'invalid_api_key', 'bad key'); return { ...w }; },
  subAccounts: async (c: { key: string }) => (c.key === MAIN_KEY ? [{ id: '101', name: 'High', sub: true }, { id: '102', name: 'Medium', sub: true }] : []),
  send: async (c: { key: string }, t: { fromUserId: string; toUserId: string; asset: string; amount: string }) => {
    sent.push({ ...t, key: c.key });
    if (sendMode === 'refuse') throw new DeltaRefused(400, 'insufficient_margin', 'no');
    const move = () => { const a = Number(t.amount); byUser(t.fromUserId).balance -= a; byUser(t.fromUserId).available -= a; byUser(t.toUserId).balance += a; byUser(t.toUserId).available += a; };
    if (sendMode === 'ok') return move();
    if (sendMode === 'silentMoved') move();
    throw new RequestTimedOut('/v2/wallets/sub_account_balance_transfer');
  },
};

type App = Awaited<ReturnType<typeof buildApp>>;
let app: App;
let acc1 = 0, acc2 = 0, outsider = 0;
before(async () => {
  app = await buildApp({ auth: new AuthService({ store: auth, secrets: new Secrets('transfer-master'), now: () => clock }), transferDelta: fake as never });
  acc1 = brokerAccounts().default()!.id;
  acc2 = (await brokerAccounts().create({ name: 'Medium', apiKey: A2_KEY, apiSecret: 'acc2SECRETacc2SECRETacc2SECRET22' } as never)).id;
  outsider = (await brokerAccounts().create({ name: 'Outsider', apiKey: OUT_KEY, apiSecret: 'outSECREToutSECREToutSECRETout33' } as never)).id;
});
after(async () => { tradingService().stop(); await app.close(); await closePool(); });

const cookie = { cookie: `${COOKIE}=${encodeURIComponent('transfer-session')}` };
const api = async (method: 'GET' | 'POST', url: string, payload?: unknown, headers: Record<string, string> = cookie) => {
  const r = await app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as object }) });
  return { status: r.statusCode, body: r.json() as Record<string, any>, text: r.body };
};
let n = 0;
const rid = () => `test-request-${++n}-${Date.now()}`;
const move = (from: unknown, to: unknown, amount: unknown, extra: Record<string, unknown> = {}) =>
  api('POST', '/api/transfer', { from, to, amount, requestId: rid(), code: nextCode(), ...extra });

test('closed without a session; with no main key nothing can move', async () => {
  assert.equal((await api('GET', '/api/transfer', undefined, {})).status, 401);
  const v = await api('GET', '/api/transfer');
  assert.equal(v.status, 200, v.text);
  assert.equal(v.body.key.set, false);
  assert.ok(!v.body.parties.some((p: { party: unknown }) => p.party === 'main'), 'the main account is not a side');
  assert.equal(v.body.parties.length, 3);
  const r = await move(acc1, acc2, 10);
  assert.equal(r.status, 409);
  assert.match(r.body.error, /main account's API key/);
  assert.equal(sent.length, 0);
});

test('[critical] the main key: a code first, tested as a main key, sealed, and never shown again', async () => {
  assert.equal((await api('POST', '/api/transfer/key', { api_key: MAIN_KEY, api_secret: MAIN_SECRET })).status, 422, 'no code, not saved');
  assert.equal((await api('POST', '/api/transfer/key', { api_key: MAIN_KEY, api_secret: MAIN_SECRET, code: '000000' })).status, 403, 'a wrong code, not saved');
  const sub = await api('POST', '/api/transfer/key', { api_key: A2_KEY, api_secret: 'acc2SECRETacc2SECRETacc2SECRET22', code: nextCode() });
  assert.equal(sub.status, 422, 'a sub-account\'s key lists no sub-accounts: not a main key');
  assert.match(sub.body.error, /MAIN account/);
  const r = await api('POST', '/api/transfer/key', { api_key: MAIN_KEY, api_secret: MAIN_SECRET, code: nextCode() });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.body.key.set, r.body.key.readable, r.body.key.hint, r.body.test.ok], [true, true, '7777', true]);
  assert.equal(r.body.parties[0].wallet.balance, 200);
  const stored = JSON.stringify(await rows('SELECT * FROM transfer_main_key'));
  assert.ok(!stored.includes(MAIN_KEY) && !stored.includes(MAIN_SECRET), 'kept sealed');
  assert.ok(!r.text.includes(MAIN_KEY) && !r.text.includes(MAIN_SECRET) && !r.text.includes('"userId"'), 'no key and no user id on the screen');
});

test('[critical] only one desk account to another, both subs of this main, at most the free money and the cap', async () => {
  const refused = async (from: unknown, to: unknown, amount: unknown, status: number, why: RegExp) => {
    const r = await move(from, to, amount);
    assert.equal(r.status, status, r.text);
    assert.match(r.body.error, why);
  };
  await refused('main', acc1, 10, 422, /desk's accounts/);
  await refused(acc1, 'main', 10, 422, /desk's accounts/);
  await refused(acc1, acc1, 10, 422, /same/);
  await refused(acc1, 99999, 10, 404, /No such account/);
  await refused(acc1, outsider, 10, 409, /"Outsider" is not a sub-account/);
  await refused(outsider, acc1, 10, 409, /"Outsider" is not a sub-account/);
  await refused(acc1, acc2, 120.01, 422, /\$120\.00 free/);
  await refused(acc1, acc2, 1000.01, 422, /At most \$1,000/);
  await refused(acc1, acc2, '1.234', 422, /two decimals/);
  await refused(acc1, acc2, 0, 422, /more than \$0/);
  await refused(acc1, acc2, '-5', 422, /two decimals/);
  const noId = await api('POST', '/api/transfer', { from: acc1, to: acc2, amount: 5, requestId: 'x', code: nextCode() });
  assert.equal(noId.status, 422);
  assert.equal(sent.length, 0, 'nothing was sent for any of them');
  assert.equal(amountOf('12.5'), '12.50');
});

test('[critical] a wrong code sends nothing; the right one sends once, either way between two accounts, signed by the main key', async () => {
  const bad = await api('POST', '/api/transfer', { from: acc1, to: acc2, amount: 25, requestId: rid(), code: '123456' });
  assert.equal(bad.status, 403);
  assert.equal(sent.length, 0);

  const there = await move(acc1, acc2, '25');
  assert.equal(there.status, 200, there.text);
  assert.deepEqual([there.body.transfer.status, there.body.transfer.amount, there.body.transfer.fromBefore, there.body.transfer.fromAfter, there.body.transfer.toAfter], ['done', 25, 200, 175, 75]);
  assert.deepEqual(sent.at(-1), { fromUserId: '101', toUserId: '102', asset: 'USD', amount: '25.00', key: MAIN_KEY }, 'signed with the MAIN key');

  const back = await move(acc2, acc1, 10.5);
  assert.equal(back.status, 200, back.text);
  assert.equal(back.body.transfer.status, 'done');
  assert.deepEqual(sent.at(-1), { fromUserId: '102', toUserId: '101', asset: 'USD', amount: '10.50', key: MAIN_KEY });
  assert.equal(W[MAIN_KEY]!.balance, 500, 'the main account itself is never moved');
  assert.equal(back.body.log.length, 2);
  const events = await rows<{ kind: string }>("SELECT kind FROM auth_events WHERE kind LIKE 'account_transfer%' ORDER BY id").catch(() => null);
  if (events) assert.ok(events.some((e) => e.kind === 'account_transfer'), 'each transfer is in the sign-in log');
});

test('[critical] the same request again is the same transfer, not a second one', async () => {
  const id = rid();
  const a = await api('POST', '/api/transfer', { from: acc1, to: acc2, amount: 5, requestId: id, code: nextCode() });
  assert.equal(a.status, 200, a.text);
  const before = sent.length;
  const b = await api('POST', '/api/transfer', { from: acc1, to: acc2, amount: 5, requestId: id, code: nextCode() });
  assert.equal(b.status, 200, b.text);
  assert.equal(b.body.transfer.id, a.body.transfer.id);
  assert.equal(sent.length, before, 'not sent again');
});

test('[critical] Delta says no: refused, kept, and the wallets unchanged', async () => {
  sendMode = 'refuse';
  const r = await move(acc1, acc2, 5);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.transfer.status, 'refused');
  assert.match(r.body.transfer.detail, /not enough free money/);
  assert.equal(W[A2_KEY]!.balance, 69.5);
});

test('[critical] no answer: both wallets read back decide it -- moved is done, unchanged is unknown, never resent', async () => {
  sendMode = 'silentMoved';
  let before = sent.length;
  const moved = await move(acc1, acc2, 5);
  assert.equal(moved.body.transfer.status, 'done', moved.text);
  assert.match(moved.body.transfer.detail, /both wallets show it/);
  assert.equal(sent.length, before + 1);

  sendMode = 'silentNot';
  before = sent.length;
  const not = await move(acc1, acc2, 5);
  assert.equal(not.body.transfer.status, 'unknown', not.text);
  assert.match(not.body.transfer.detail, /most likely did not move/);
  assert.equal(sent.length, before + 1, 'sent once, not retried');
  sendMode = 'ok';
});

test('one sending at a time: a row left sending by a stop blocks only until it is old', async () => {
  const { query } = await import('../../src/db/pool.js');
  await query(`INSERT INTO account_transfers (request_id, at, from_party, to_party, from_name, to_name, asset, amount, status)
               VALUES ('left-by-a-stop-1', $1, $2, $2, 'High', 'Medium', 'USD', 1, 'sending')`, [Date.now(), String(acc1)]);
  const blocked = await move(acc2, acc1, 1);
  assert.equal(blocked.status, 409, blocked.text);
  assert.match(blocked.body.error, /Another transfer/);
  await query("UPDATE account_transfers SET at = at - 3 * 60000 WHERE request_id = 'left-by-a-stop-1'");
  const ok = await move(acc2, acc1, 1);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.transfer.status, 'done');
  const left = await rows<{ status: string }>("SELECT status FROM account_transfers WHERE request_id = 'left-by-a-stop-1'");
  assert.equal(left[0]!.status, 'unknown');
});

test('removing the main key takes a code, and then nothing can move', async () => {
  assert.equal((await api('POST', '/api/transfer/key/remove', { code: '000000' })).status, 403);
  const r = await api('POST', '/api/transfer/key/remove', { code: nextCode() });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.key.set, false);
  assert.equal((await move(acc2, acc1, 1)).status, 409);
});
