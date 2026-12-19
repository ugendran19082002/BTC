import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StreamHub, sseFrame } from '../../src/http/stream.js';

/**
 * The pushed desk.
 *
 * Two things the hub must do and one it must not: hand a new listener the
 * current picture at once, write to everyone when something changes, and
 * never write a tick that says what the last one said.
 */

test('[critical] a frame is sent once per change, not once per tick', () => {
  const got: string[] = [];
  const hub = new StreamHub();
  hub.add({ write: (c) => got.push(c) });
  assert.equal(hub.publish('spot', { spot: 77_000 }), true);
  assert.equal(hub.publish('spot', { spot: 77_000 }), false);
  assert.equal(hub.publish('spot', { spot: 77_000 }), false);
  assert.equal(hub.publish('spot', { spot: 77_010 }), true);
  assert.deepEqual(got, [sseFrame('spot', { spot: 77_000 }), sseFrame('spot', { spot: 77_010 })]);
});

test('[critical] a listener that arrives late sees the current picture at once', () => {
  const hub = new StreamHub();
  hub.publish('spot', { spot: 77_000 });
  hub.publish('status', { mode: 'paper' });
  hub.publish('spot', { spot: 77_020 });
  const got: string[] = [];
  hub.add({ write: (c) => got.push(c) });
  assert.equal(got.length, 2, 'one frame per event, the latest of each');
  assert.ok(got.includes(sseFrame('spot', { spot: 77_020 })));
  assert.ok(got.includes(sseFrame('status', { mode: 'paper' })));
});

test('a listener that has gone is dropped rather than taking the tick down', () => {
  const hub = new StreamHub();
  const alive: string[] = [];
  hub.add({ write: () => { throw new Error('EPIPE'); } });
  hub.add({ write: (c) => alive.push(c) });
  assert.equal(hub.size, 2);
  hub.publish('spot', { spot: 1 });
  assert.equal(hub.size, 1);
  assert.equal(alive.length, 1);
});

test('the frame is the SSE wire format, one line of JSON', () => {
  assert.equal(sseFrame('spot', { spot: 1 }), 'event: spot\ndata: {"spot":1}\n\n');
});

test('the keep-alive is an event the page can hear, not a comment only the proxy sees', () => {
  const got: string[] = [];
  const hub = new StreamHub();
  hub.add({ write: (c) => got.push(c) });
  hub.ping(5);
  assert.deepEqual(got, ['event: ping\ndata: {"at":5}\n\n']);
});

test('[critical] a listener that asked for the price alone is sent nothing else, at once or later; the others get it all', () => {
  const hub = new StreamHub();
  hub.publish('status', { mode: 'paper' });
  hub.publish('ltp', { price: 1 });
  const phone: string[] = [], desk: string[] = [];
  const leavePhone = hub.add({ write: (c) => phone.push(c), only: new Set(['ltp']) });
  assert.equal(hub.wants('status'), false, 'nobody hears the status: it need not be worked out');
  const leaveDesk = hub.add({ write: (c) => desk.push(c) });
  assert.equal(hub.wants('status'), true);
  hub.publish('status', { mode: 'live' });
  hub.publish('ltp', { price: 2 });
  assert.deepEqual(phone, [sseFrame('ltp', { price: 1 }), sseFrame('ltp', { price: 2 })]);
  assert.equal(desk.length, 4);
  leavePhone(); leaveDesk();
});

test('[critical] an event let go is not handed to a later listener as the desk now', () => {
  const hub = new StreamHub();
  hub.publish('status', { mode: 'paper' });
  hub.forget('status');
  const got: string[] = [];
  hub.add({ write: (c) => got.push(c) });
  assert.deepEqual(got, []);
  assert.equal(hub.publish('status', { mode: 'paper' }), true, 'and the next one is news again');
});

test('[critical] a phone that stops reading is skipped, not stored; caught up, it has the picture now', async () => {
  const { BEHIND_BYTES, sinkOf } = await import('../../src/http/routes/stream.routes.js');
  const got: string[] = [];
  let drained = () => {};
  const res = { writableLength: 0, write: (c: string) => { got.push(c); return true; }, on: (_: string, cb: () => void) => { drained = cb; return res; } };
  const hub = new StreamHub();
  hub.add(sinkOf(res as never, hub));
  hub.publish('status', { n: 1 });
  res.writableLength = BEHIND_BYTES + 1;
  for (let n = 2; n < 500; n++) hub.publish('status', { n });
  assert.equal(got.length, 1, 'nothing more held for it');
  assert.equal(hub.size, 1, 'still a listener');
  res.writableLength = 0;
  drained();
  assert.deepEqual(got.slice(1), [sseFrame('status', { n: 499 })]);
  drained();
  assert.equal(got.length, 2, 'once');
});

/** The route, end to end: the gate applies, and a signed-in tab gets frames. */
const dir = mkdtempSync(join(tmpdir(), 'stream-'));
process.env.CHAIN_DB = join(dir, 'chain.db');
process.env.DELTA_LIVE_TRADING = '0';
const { hashPassword, COOKIE } = await import('../../src/http/session.js');
const { buildApp } = await import('../../src/http/app.js');
const { AuthService } = await import('../../src/auth/service.js');
const { AuthStore } = await import('../../src/auth/store.js');
const { Secrets } = await import('../../src/auth/secrets.js');
const { tradingService } = await import('../../src/trading/service.js');
const { closePool } = await import('../../src/db/pool.js');
const { initTradingService } = await import('../../src/trading/service.js');
const { initStrategyStore } = await import('../../src/http/routes/strategy.routes.js');
await initTradingService();
await initStrategyStore();

type App = Awaited<ReturnType<typeof buildApp>>;
let app: App;
let base = '';
const store = await AuthStore.open();
await store.seedUser('desk', hashPassword('correct horse battery'), Date.now());
await store.createSession({ token: 'full-session-token', stage: 'full', now: Date.now(), ttlMs: 3_600_000, ip: null, userAgent: null });
before(async () => {
  app = await buildApp({ auth: new AuthService({ store, secrets: new Secrets('test-secret'), now: Date.now }) });
  // No exchange in a test: the price the stream publishes is canned.
  const real = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    String(input).includes('delta.exchange')
      ? Promise.resolve(new Response(JSON.stringify({ success: true, result: { spot_price: '77000' } })))
      : real(input, init)) as typeof fetch;
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  base = typeof addr === 'object' && addr ? `http://127.0.0.1:${addr.port}` : '';
});
after(async () => { tradingService().stop(); await app.close(); await closePool(); });

test('[critical] the stream is behind the gate like every other route', async () => {
  const r = await fetch(`${base}/api/stream`);
  assert.equal(r.status, 401);
});

test('[critical] the stream carries the perp\'s last trade and the candles in progress', async () => {
  const { FlowSocket } = await import('../../src/market/flow-socket.js');
  const { useFlowSocket } = await import('../../src/market/flow.js');
  const s = new FlowSocket({ now: () => Date.now() });
  s.receive(JSON.stringify({ type: 'all_trades', symbol: 'BTCUSD', price: '81234.5', size: 3, timestamp: Date.now() * 1000, buyer_role: 'taker', seller_role: 'maker' }));
  useFlowSocket(s);
  const ctl = new AbortController();
  const r = await fetch(`${base}/api/stream`, { headers: { cookie: `${COOKIE}=${encodeURIComponent('full-session-token')}` }, signal: ctl.signal });
  const reader = r.body!.getReader();
  let text = '';
  const deadline = Date.now() + 5_000;
  while (!text.includes('event: ltp') && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    text += Buffer.from(value).toString();
  }
  ctl.abort();
  useFlowSocket(null);
  const frame = /event: ltp\ndata: (.*)\n/.exec(text)?.[1];
  assert.ok(frame, 'an ltp frame');
  const live = JSON.parse(frame!) as { price: number; side: string; bars: { '1m': { close: number; volume: number } } };
  assert.equal(live.price, 81_234.5);
  assert.equal(live.side, 'buy');
  assert.deepEqual([live.bars['1m'].close, live.bars['1m'].volume], [81_234.5, 3]);
});

test('[critical] ?events=ltp: the price, and never the status, over two ticks', async () => {
  const { eventsOf } = await import('../../src/http/routes/stream.routes.js');
  assert.deepEqual(eventsOf({ events: 'ltp,nonsense' }), new Set(['ltp']));
  assert.equal(eventsOf({ events: 'nonsense' }), undefined);
  assert.equal(eventsOf({}), undefined);
  const ctl = new AbortController();
  const r = await fetch(`${base}/api/stream?events=ltp`, { headers: { cookie: `${COOKIE}=${encodeURIComponent('full-session-token')}` }, signal: ctl.signal });
  assert.equal(r.status, 200);
  let text = '';
  setTimeout(() => ctl.abort(), 2_500);
  try { for await (const c of r.body!) text += Buffer.from(c).toString(); } catch { /* aborted */ }
  assert.match(text, /^retry: 2000/);
  assert.doesNotMatch(text, /event: (status|spot|board)/);
});

test('[critical] ?view=brief: every figure of the status, each open trade cut to what the header reads', async () => {
  const { briefOf } = await import('../../src/http/routes/trade.routes.js');
  const trade = { tradeId: 'T', symbol: 'P-BTC-45000-191226', position: -1, alarm: 'no stop', updatedAt: 5, plan: { big: 1 }, fills: [1], live: { unrealisedPnl: 0.2, markPrice: 9 } };
  assert.deepEqual(briefOf({ mode: 'live', today: { netUsd: 3 }, open: [trade] }), {
    mode: 'live', today: { netUsd: 3 },
    open: [{ tradeId: 'T', symbol: 'P-BTC-45000-191226', position: -1, alarm: 'no stop', updatedAt: 5, live: { unrealisedPnl: 0.2 } }],
  });
  const headers = { cookie: `${COOKIE}=${encodeURIComponent('full-session-token')}` };
  const whole = await (await fetch(`${base}/api/trade/status`, { headers })).json() as object;
  const brief = await (await fetch(`${base}/api/trade/status?view=brief`, { headers })).json() as object;
  assert.deepEqual(Object.keys(brief).sort(), Object.keys(whole).sort());
});

test('[critical] a signed-in tab gets an event stream with the status in it', async () => {
  const ctl = new AbortController();
  const r = await fetch(`${base}/api/stream`, {
    headers: { cookie: `${COOKIE}=${encodeURIComponent('full-session-token')}` },
    signal: ctl.signal,
  });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.equal(r.headers.get('x-accel-buffering'), 'no');
  const reader = r.body!.getReader();
  let text = '';
  const deadline = Date.now() + 5_000;
  while (!text.includes('event: status') && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    text += Buffer.from(value).toString();
  }
  ctl.abort();
  assert.match(text, /^retry: 2000/);
  assert.match(text, /event: status\ndata: \{"mode":"paper"/);
  assert.match(text, /event: spot\ndata: \{"spot":77000\}/);
  assert.match(text, /event: board\ndata: \{"at":/);
});
