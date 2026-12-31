import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';

// These failures are logged, and the log's file is fixed when paths.ts is first
// imported -- so point it somewhere disposable before anything imports it, or
// the fake outages below land in the desk's own errors.db.
const { DeltaExchange } = await import('../../src/trading/exchange/delta.js');
const { DeltaRefused } = await import('../../src/delta/signed.js');
const { ExchangeUnavailable, OrderGone, OrderRejected } = await import('../../src/trading/exchange/port.js');
type DeltaExchange = InstanceType<typeof DeltaExchange>;

/**
 * What the desk makes of Delta failing, as opposed to Delta saying no.
 *
 * Three rows from the live log on 10 September 2026:
 *
 *   21:35  GET /v2/orders/history   internal_server_error, once; the next poll
 *          a second later was fine.
 *   22:30  GET /v2/products/        "refused (http_200)": Delta's whole 3.7 MB
 *          product list, asked for by mistake, arriving unreadable.
 *
 * A read changes nothing on the account, so asking again is safe. Beyond that,
 * Delta's trouble must never be read as an answer: a lookup that fails is not
 * "no such order", and a cancel that fails is not "already gone".
 *
 * Writes are never resent: an order Delta may already have acted on could open
 * a second position.
 */

const realFetch = globalThis.fetch;
const { resetVenueState } = await import('../../src/trading/exchange/delta.js');
// The venue's states (a read outage, a restriction) are the process's: each test starts with none.
afterEach(() => { globalThis.fetch = realFetch; resetVenueState(); });

const creds = { key: 'k', secret: 's' };

type Reply = { status: number; body: unknown };

/** A transport that answers with the given replies in turn, and counts. */
function answers(...replies: Reply[]) {
  const seen: string[] = [];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    seen.push(`${init?.method ?? 'GET'} ${String(url)}`);
    const r = replies[Math.min(seen.length - 1, replies.length - 1)]!;
    // a string goes out as it is, so a reply can arrive broken
    return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
  return seen;
}

const serverError: Reply = { status: 500, body: { success: false, error: { code: 'internal_server_error' } } };
const okOrders: Reply = { status: 200, body: { success: true, result: [] } };
const cutOff: Reply = { status: 200, body: '{"success":true,"result":[{"symbol":"C-BTC-' };

const call = (ex: DeltaExchange, req: { method: string; path: string; body?: unknown }) =>
  (ex as unknown as { call: (r: typeof req) => Promise<unknown> }).call(req);

test('[critical] a read that Delta fails once is asked again, and the answer comes back', async () => {
  const seen = answers(serverError, okOrders);
  const result = await call(new DeltaExchange(creds), { method: 'GET', path: '/v2/orders/history' });
  assert.deepEqual(result, []);
  assert.equal(seen.length, 2, 'one failure, one retry');
});

test('[critical] a read Delta fails twice is an outage, and throws rather than reading as an answer', async () => {
  const seen = answers(serverError, serverError);
  await assert.rejects(
    call(new DeltaExchange(creds), { method: 'GET', path: '/v2/orders/history' }),
    (e: unknown) => e instanceof ExchangeUnavailable && /internal_server_error/.test((e as Error).message),
  );
  assert.equal(seen.length, 2, 'asked twice, not forever');
});

test('a 4xx is Delta saying no on purpose, and is not asked again', async () => {
  const seen = answers({ status: 400, body: { success: false, error: { code: 'bad_schema' } } }, okOrders);
  await assert.rejects(call(new DeltaExchange(creds), { method: 'GET', path: '/v2/orders' }), DeltaRefused);
  assert.equal(seen.length, 1);
});

test('[critical] a write that Delta fails is never sent twice', async () => {
  const seen = answers(serverError, okOrders);
  await assert.rejects(
    call(new DeltaExchange(creds), { method: 'DELETE', path: '/v2/orders', body: { id: 1, product_id: 1 } }),
    ExchangeUnavailable,
  );
  assert.equal(seen.length, 1, 'a resend could act twice on the account');
});

test('[critical] a success reply that arrives cut off is asked again, not called a refusal', async () => {
  const seen = answers(cutOff, okOrders);
  const result = await call(new DeltaExchange(creds), { method: 'GET', path: '/v2/orders' });
  assert.deepEqual(result, []);
  assert.equal(seen.length, 2);
});

test('cut off twice is an outage, and says the reply could not be read', async () => {
  answers(cutOff, cutOff);
  await assert.rejects(
    call(new DeltaExchange(creds), { method: 'GET', path: '/v2/orders' }),
    (e: unknown) => e instanceof ExchangeUnavailable && /could not be read/.test((e as Error).message),
  );
});

test('[critical] a cancel that Delta\'s server fails is not taken as "already gone"', async () => {
  const seen = answers(serverError);
  await assert.rejects(new DeltaExchange(creds).cancelOrder({ orderId: '1', productId: 1 }), ExchangeUnavailable);
  assert.equal(seen.length, 1, 'and it is not sent twice');
});

test('a cancel Delta refuses on purpose -- the order is already gone -- still counts as done', async () => {
  answers({ status: 400, body: { success: false, error: { code: 'open_order_not_found' } } });
  await new DeltaExchange(creds).cancelOrder({ orderId: '1', productId: 1 });
});

test('[critical] an order lookup that Delta\'s server fails throws, rather than saying the order never existed', async () => {
  answers(serverError);
  await assert.rejects(new DeltaExchange(creds).getOrderByClientId('009261789000000000E0'), ExchangeUnavailable);
});

test('[critical] no symbol is not a product lookup: nothing is fetched', async () => {
  const seen = answers(okOrders);
  assert.equal(await new DeltaExchange(creds).getProduct(''), null);
  assert.equal(seen.length, 0, 'the 3.7 MB product list is never downloaded');
});

test('[critical] an order Delta\'s server fails on is "unknown", never "rejected" -- and is not resent', async () => {
  const { SubmitTimeout, OrderRejected } = await import('../../src/trading/exchange/port.js');
  const seen = answers(serverError);
  await assert.rejects(
    new DeltaExchange(creds).placeOrder({
      clientOrderId: '009261789000000000E0', symbol: 'C-BTC-79800-110926', productId: 1,
      side: 'sell', type: 'limit', size: 1, limitPrice: 19, role: 'entry',
    }),
    // rejected means "certainly not on the book"; a 500 cannot promise that
    (e: unknown) => e instanceof SubmitTimeout && !(e instanceof OrderRejected),
  );
  assert.equal(seen.length, 1);
});

test('an order Delta refuses on purpose is still rejected', async () => {
  const { OrderRejected } = await import('../../src/trading/exchange/port.js');
  answers({ status: 400, body: { success: false, error: { code: 'insufficient_margin' } } });
  await assert.rejects(
    new DeltaExchange(creds).placeOrder({
      clientOrderId: '009261789000000000E1', symbol: 'C-BTC-79800-110926', productId: 1,
      side: 'sell', type: 'limit', size: 1, limitPrice: 19, role: 'entry',
    }),
    OrderRejected,
  );
});

/**
 * 31 Dec 2026: 53200 and 53000 CE, new strikes, were read before Delta opened them and refused as halted -- and a
 * product was read once a session, so they would have stayed refused until a restart. One Delta trades is still read
 * once; one it does not is asked again after `NOT_LIVE_RECHECK_MS`, and says what Delta said.
 */
test('[critical] a contract Delta has not opened is read again after 30 s; one it trades is read once', async () => {
  const { NOT_LIVE_RECHECK_MS } = await import('../../src/trading/exchange/delta.js');
  const product = (trading_status: string) => ({ status: 200, body: { success: true, result: {
    id: 7, symbol: 'C-BTC-53200-311226', contract_type: 'call_options', strike_price: '53200', settlement_time: '2026-12-31T12:00:00Z',
    tick_size: '0.1', contract_value: '0.001', state: 'live', trading_status,
  } } });
  const seen = answers(product('disrupted_post_only'), product('operational'));
  const ex = new DeltaExchange(creds);
  const realNow = Date.now;
  let now = 1_798_680_000_000;
  Date.now = () => now;
  try {
    const first = await ex.getProduct('C-BTC-53200-311226');
    assert.equal(first?.state, 'halted');
    assert.equal(first?.venueStatus, 'disrupted_post_only', 'Delta\'s own words kept');
    now += NOT_LIVE_RECHECK_MS - 1;
    assert.equal((await ex.getProduct('C-BTC-53200-311226'))?.state, 'halted', 'inside 30 s: the read kept');
    assert.equal(seen.length, 1);
    now += 2;
    const opened = await ex.getProduct('C-BTC-53200-311226');
    assert.equal(opened?.state, 'live', 'past 30 s: asked again, and Delta has opened it');
    assert.equal(opened?.venueStatus, undefined);
    assert.equal(seen.length, 2);
    now += 3_600_000;
    assert.equal((await ex.getProduct('C-BTC-53200-311226'))?.state, 'live');
    assert.equal(seen.length, 2, 'a live contract is read once a session, as ever');
  } finally {
    Date.now = realNow;
  }
});

test('a reply that is a list of products is not cached as one product', async () => {
  answers({ status: 200, body: { success: true, result: [{ symbol: 'C-BTC-79800-110926' }] } });
  assert.equal(await new DeltaExchange(creds).getProduct('C-BTC-79800-110926'), null);
});

/**
 * The one refusal on an edit that is not a refusal.
 *
 * 14 Sep 2026, 07:37: an add of 650 contracts filled at 9.90 five seconds after
 * it was sent, the chase's first step tried to walk an order that was no longer
 * there, and the log said "add chase failed: Delta refused the request
 * (open_order_not_found)" about a trade that had gone exactly right.
 */
test('[critical] an edit refused because the order has gone is OrderGone, not a rejection', async () => {
  answers({ status: 400, body: { success: false, error: { code: 'open_order_not_found' } } });
  await assert.rejects(
    new DeltaExchange(creds).editOrder({ orderId: '1535388639', productId: 1 }, { limitPrice: 9.5 }),
    (e: unknown) => e instanceof OrderGone && (e as { orderId: string }).orderId === '1535388639',
  );
});

test('so is "already filled", the other name Delta gives the same fact', async () => {
  answers({ status: 400, body: { success: false, error: { code: 'order_already_filled' } } });
  await assert.rejects(
    new DeltaExchange(creds).editOrder({ orderId: '2', productId: 1 }, { limitPrice: 9.5 }),
    OrderGone,
  );
});

test('every other refusal of an edit is still a rejection', async () => {
  answers({ status: 400, body: { success: false, error: { code: 'invalid_limit_price' } } });
  await assert.rejects(
    new DeltaExchange(creds).editOrder({ orderId: '1', productId: 1 }, { limitPrice: 9.5 }),
    OrderRejected,
  );
});

/**
 * A refused lookup is unknown, not "no such order".
 *
 * 14 Sep 2026, 08:15 IST: an add of 100 was acknowledged, the next lookup was
 * refused, the refusal was read as an empty list and the empty list as "never
 * reached the exchange". It had, and it filled, and the desk stopped tracking
 * it. The person added again; Delta held 100 more than the desk with no target
 * behind them.
 */
test('[critical] a refused lookup throws rather than reading as "no such order"', async () => {
  answers({ status: 401, body: { success: false, error: { code: 'ip_not_whitelisted_for_api_key' } } });
  await assert.rejects(
    new DeltaExchange(creds).getOrderByClientId('409261789344005840E101'),
    (e: unknown) => e instanceof ExchangeUnavailable && /ip_not_whitelisted/.test((e as Error).message),
  );
});

test('an order the venue numbered is found by that number, open or closed', async () => {
  const seen = answers({ status: 200, body: { success: true, result: {
    id: 1535451705, client_order_id: '409261789344005840E102', product_id: 1, product_symbol: 'C-BTC-78800-140926',
    side: 'sell', order_type: 'limit_order', size: 100, unfilled_size: 0, limit_price: '25', state: 'closed',
    average_fill_price: '25', reduce_only: false, created_at: '2026-09-14T02:46:58Z', updated_at: '2026-09-14T02:47:15Z',
  } } });
  const o = await new DeltaExchange(creds).getOrderById('1535451705');
  assert.equal(o?.orderId, '1535451705');
  assert.equal(o?.filledSize, 100);
  assert.match(seen[0]!, /\/v2\/orders\/1535451705$/);
});

test('only a 404 on the id lookup means the venue never issued it', async () => {
  answers({ status: 404, body: { success: false, error: { code: 'not_found' } } });
  assert.equal(await new DeltaExchange(creds).getOrderById('1'), null);
  answers({ status: 500, body: { success: false, error: { code: 'internal_server_error' } } });
  await assert.rejects(new DeltaExchange(creds).getOrderById('1'), ExchangeUnavailable);
});

/** A transport that answers by URL: the first pattern the request matches. Counts what was asked. */
function routes(table: [RegExp, unknown][]) {
  const seen: string[] = [];
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    seen.push(u);
    const hit = table.find(([re]) => re.test(u));
    if (!hit) return new Response(JSON.stringify({ success: false, error: { code: 'not_found' } }), { status: 404 });
    return new Response(JSON.stringify({ success: true, result: hit[1] }), { status: 200 });
  }) as typeof fetch;
  return seen;
}
const product = (symbol: string, id: number) => ({
  id, symbol, contract_type: symbol.startsWith('C') ? 'call_options' : 'put_options', tick_size: '0.1',
  contract_value: '0.001', state: 'live', strike_price: '88800', settlement_time: '2026-10-03T12:00:00Z',
  underlying_asset: { symbol: 'BTC' }, product_specs: {},
});

test('the contract\'s order history is asked by the product id Delta documents, and filtered here regardless', async () => {
  const row = (id: number, sym: string) => ({
    id, client_order_id: `c${id}`, product_id: 1, product_symbol: sym, side: 'sell', order_type: 'limit_order',
    size: 10, unfilled_size: 0, limit_price: '25', state: 'closed', average_fill_price: '25', reduce_only: false,
    created_at: '2026-09-14T02:46:58Z', updated_at: '2026-09-14T02:47:15Z',
  });
  const seen = routes([
    [/\/v2\/products\/C-BTC-78800-140926/, product('C-BTC-78800-140926', 4242)],
    [/\/v2\/orders\/history/, [row(1, 'C-BTC-78800-140926'), row(2, 'P-BTC-75200-140926')]],
  ]);
  const got = await new DeltaExchange(creds).getOrderHistory('C-BTC-78800-140926', 50);
  assert.deepEqual(got.map((o) => o.orderId), ['1'], 'the other contract\'s order is dropped');
  const asked = seen.find((u) => u.includes('/v2/orders/history'))!;
  assert.match(asked, /product_ids=4242/, 'the documented filter');
  assert.match(asked, /product_symbols=C-BTC-78800-140926/);
});

test('[critical] a filled target past the account\'s newest twenty is found in its contract\'s history (2 Oct 2026)', async () => {
  const filled = {
    id: 99, client_order_id: '409261789344005840T1', product_id: 7, product_symbol: 'C-BTC-88800-031026',
    side: 'buy', order_type: 'limit_order', size: 3, unfilled_size: 0, limit_price: '4', state: 'closed',
    average_fill_price: '4', reduce_only: true, created_at: '2026-10-02T12:45:00Z', updated_at: '2026-10-02T15:10:00Z',
  };
  const other = { ...filled, id: 1, client_order_id: 'someone-else', product_symbol: 'C-BTC-86400-031026' };
  const seen = routes([
    // Delta's direct lookup does not have it (its forum: some closed orders answer "not found")
    [/\/v2\/products\/C-BTC-88800-031026/, product('C-BTC-88800-031026', 7)],
    [/\/v2\/orders\/history\?product_ids=7/, [other, filled]],
    [/\/v2\/orders\/history\?client_order_id/, Array.from({ length: 20 }, () => other)],
    // the contract's open book, by the documented filter: not there (it filled)
    [/\/v2\/orders\?states=open,pending&page_size=100&product_ids=7/, []],
  ]);
  const ex = new DeltaExchange(creds);
  const o = await ex.getOrderByClientId('409261789344005840T1', 'C-BTC-88800-031026');
  assert.equal(o?.orderId, '99');
  assert.equal(o?.filledSize, 3, 'the fill, to be absorbed');
  assert.ok(seen.some((u) => /\/v2\/orders\/client_order_id\/409261789344005840T1/.test(u)), 'Delta\'s own lookup tried first');

  // a miss in the contract's history is not asked again inside thirty seconds: ten units of the quota each time
  const deep = () => seen.filter((u) => /history\?product_ids/.test(u)).length;
  const before = deep();
  assert.equal(await ex.getOrderByClientId('not-anywhere', 'C-BTC-88800-031026'), null);
  assert.equal(await ex.getOrderByClientId('not-anywhere', 'C-BTC-88800-031026'), null);
  assert.equal(deep() - before, 1, 'searched once, then held off');
});

test('[critical] Delta\'s direct lookup by client id answers first, in one call, when it has the order', async () => {
  const o = { id: 5, client_order_id: 'cid-5', product_id: 7, product_symbol: 'C-BTC-88800-031026', side: 'buy',
    order_type: 'limit_order', size: 3, unfilled_size: 3, limit_price: '4', state: 'open', average_fill_price: null,
    reduce_only: true, created_at: '2026-10-02T12:45:00Z', updated_at: '2026-10-02T12:45:00Z' };
  const seen = routes([[/\/v2\/orders\/client_order_id\/cid-5/, o]]);
  const got = await new DeltaExchange(creds).getOrderByClientId('cid-5', 'C-BTC-88800-031026');
  assert.equal(got?.orderId, '5');
  assert.equal(seen.length, 1, 'nothing else asked');
});

test('[critical] order_not_found refusal on direct client id lookup falls through quietly', async () => {
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    if (u.includes('/v2/orders/client_order_id/missing-cid')) {
      return new Response(JSON.stringify({ success: false, error: { code: 'order_not_found' } }), { status: 400 });
    }
    return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });
  }) as typeof fetch;

  const ex = new DeltaExchange(creds);
  const o = await ex.getOrderByClientId('missing-cid');
  assert.equal(o, null, 'order_not_found on direct lookup is an expected miss, not a crash');
});


/**
 * Delta's fills on a contract (14 Oct 2026), for an exit the order history no longer reaches: asked by the product id
 * and from the trade's start in microseconds, as its API reference documents `GET /v2/fills`; a full page followed
 * back by its oldest moment; each fill its own order id, side, size, price and moment.
 */
test('[critical] the fills on a contract: by product and start time, a full page followed back, each once', async () => {
  const fill = (i: number, at: string) => ({ id: i, order_id: 1000 + i, product_id: 7, product_symbol: 'C-BTC-84600-141026', side: 'buy', size: 1, price: '6', created_at: at });
  const page1 = Array.from({ length: 100 }, (_, i) => fill(i, new Date(Date.parse('2026-10-14T02:40:00Z') - i * 1_000).toISOString()));
  const page2 = [fill(100, '2026-10-14T02:30:00Z'), { ...fill(101, '2026-10-14T02:29:00Z'), product_symbol: 'C-BTC-84400-141026' }];
  const seen = routes([
    [/\/v2\/products\/C-BTC-84600-141026/, product('C-BTC-84600-141026', 7)],
    [/\/v2\/fills\?.*end_time=/, page2],
    [/\/v2\/fills\?/, page1],
  ]);
  const since = Date.parse('2026-10-13T17:30:00Z');
  const fills = await new DeltaExchange(creds).getFills('C-BTC-84600-141026', since);
  assert.equal(fills.length, 101, 'a hundred, then the one more on the page behind -- another contract\'s left out');
  assert.deepEqual(fills[0], { orderId: '1000', side: 'buy', size: 1, price: 6, at: Date.parse('2026-10-14T02:40:00Z') });
  const asked = seen.filter((u) => /\/v2\/fills/.test(u));
  assert.match(asked[0]!, new RegExp(`product_ids=7&start_time=${since * 1_000}&page_size=100`));
  assert.match(asked[1]!, /end_time=\d+/);
});

test('[critical] Delta\'s own reason for a cancel it made is read off the order', async () => {
  const o = { id: 6, client_order_id: 'cid-6', product_id: 7, product_symbol: 'C-BTC-84600-141026', side: 'buy',
    order_type: 'limit_order', size: 1, unfilled_size: 1, limit_price: '6', state: 'cancelled', average_fill_price: null,
    reduce_only: true, created_at: '2026-10-14T02:00:00Z', updated_at: '2026-10-14T02:01:00Z', cancellation_reason: 'reduce_only_order_cancelled' };
  routes([[/\/v2\/orders\/6$/, o]]);
  const got = await new DeltaExchange(creds).getOrderById('6');
  assert.deepEqual([got?.status, got?.reason], ['cancelled', 'reduce_only_order_cancelled']);
});

/** 19 Dec 2026: read as "no fills", a refused read would let an entry that filled be given up (`entryLost`). */
test('[critical] the fills that cannot be read are an error, never "no fills"', async () => {
  routes([[/\/v2\/products\/C-BTC-84600-141026/, product('C-BTC-84600-141026', 7)]]);
  await assert.rejects(new DeltaExchange(creds).getFills('C-BTC-84600-141026', Date.parse('2026-10-13T17:30:00Z')));
});
