import type { ServerResponse } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { StreamHub, type Sink } from '../stream.js';
import { tradingService } from '../../trading/service.js';
import { liveSpot, tickerBatchAt, tickerFeedHealth } from '../../market/delta.js';
import { liveLtp } from '../../market/flow.js';

/**
 * `GET /api/stream` -- the status, the price and "the board changed", pushed.
 *
 * One tick a second, the same clock the polls used, but a tick only writes
 * what differs from the last one written (`StreamHub.publish`). The status
 * comes from the service's background answer, so a tick costs a JSON
 * comparison and nothing else; the price from the ticker cache; the board
 * event is the batch time, which is enough for a tab to know its chain is
 * behind.
 *
 * `ltp` is faster: the perpetual's last trade and the 1m / 5m candles in
 * progress, built from the tape, checked ten times a second and written only
 * when a new trade has printed -- a trade is on the screen within about a
 * tenth of a second plus the network. A check costs a scan of the current
 * candle's prints; a check with no new trade writes nothing. The chart's forming candle is drawn from it,
 * so its close, high and low are the perp's own trades -- not the index spot,
 * which differs by the basis and refreshes every eight seconds.
 *
 * A tab may ask for some events only (`?events=ltp`, 19 Dec 2026): the phone draws the perp's price from here and reads
 * its trades by its own poll, and was sent the whole status -- 400 KB with 275 trades open -- every second for nothing.
 * What nobody listening asked for is not worked out either.
 *
 * Fully signed in, like every route: the gate runs before this handler.
 * The reply is hijacked so Fastify does not try to end it; the raw response
 * stays open until the browser goes.
 */
export const STREAM_TICK_MS = 1_000;
export const LTP_TICK_MS = 100;
const PING_MS = 15_000;
/** The events a tab may ask for by name (`?events=`). */
const EVENTS = ['status', 'spot', 'board', 'ltp'] as const;
/**
 * How far a listener may fall behind, in bytes not yet taken, before frames to it are skipped (19 Dec 2026). A phone on a
 * slow line left what it had not read in this process's memory -- the process that trades. Skipped, it is given the
 * current picture once it has caught up: every frame is a whole answer, so nothing between is missed.
 */
export const BEHIND_BYTES = 2_000_000;

/** `?events=ltp,spot`: those alone. Nothing asked for, or nothing known: every event, as before. */
export function eventsOf(query: unknown): ReadonlySet<string> | undefined {
  const raw = (query as { events?: unknown } | null)?.events;
  if (typeof raw !== 'string') return undefined;
  const asked = raw.split(',').filter((e) => (EVENTS as readonly string[]).includes(e));
  return asked.length > 0 ? new Set(asked) : undefined;
}

/** A response as a listener: written to while it keeps up, skipped while it does not, and caught up after (`BEHIND_BYTES`). */
export function sinkOf(res: Pick<ServerResponse, 'write' | 'writableLength' | 'on'>, hub: StreamHub, only?: ReadonlySet<string>): Sink {
  let skipped = false;
  const sink: Sink = {
    only,
    write: (chunk) => {
      if (res.writableLength > BEHIND_BYTES) { skipped = true; return; }
      res.write(chunk);
    },
  };
  res.on('drain', () => { if (skipped) { skipped = false; hub.replay(sink); } });
  return sink;
}

export function registerStreamRoutes(app: FastifyInstance) {
  const hub = new StreamHub();
  let ticker: ReturnType<typeof setInterval> | null = null;
  let pinger: ReturnType<typeof setInterval> | null = null;
  let ltpTimer: ReturnType<typeof setInterval> | null = null;
  let lastLtpKey = '';

  const ltpTick = () => {
    if (hub.size === 0) return;
    const now = Date.now();
    const live = liveLtp(now);
    // A new trade, or a candle boundary passed with none: either changes what the chart shows.
    if (!live) return;
    const key = `${live.at}:${Math.floor(now / 60_000)}`;
    if (key === lastLtpKey) return;
    lastLtpKey = key;
    hub.publish('ltp', live);
  };

  const tick = async () => {
    if (hub.size === 0) return;
    const svc = tradingService();
    const [status, spot] = await Promise.all([
      hub.wants('status') ? svc.status<unknown>().catch(() => null) : null,
      hub.wants('spot') ? liveSpot().catch(() => null) : null,
    ]);
    if (status !== null) hub.publish('status', status);
    if (spot !== null) hub.publish('spot', { spot });
    const feed = tickerFeedHealth();
    hub.publish('board', { at: tickerBatchAt(), source: feed.source });
  };

  // The timers run only while someone is listening; an empty hub costs nothing.
  const ensureTimers = () => {
    ticker ??= setInterval(() => { void tick(); }, STREAM_TICK_MS);
    pinger ??= setInterval(() => hub.ping(), PING_MS);
    ltpTimer ??= setInterval(ltpTick, LTP_TICK_MS);
    ticker.unref?.();
    pinger.unref?.();
    ltpTimer.unref?.();
  };
  const settleTimers = () => {
    if (hub.size > 0) return;
    if (ticker) clearInterval(ticker);
    if (pinger) clearInterval(pinger);
    if (ltpTimer) clearInterval(ltpTimer);
    ticker = null;
    pinger = null;
    ltpTimer = null;
    lastLtpKey = '';
  };

  // Server-sent events: the live price as it prints, so the screen need not poll for it.
  app.get('/api/stream', (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // nginx reads this and stops buffering the response, at every layer,
      // without a config change on either proxy.
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    const leave = hub.add(sinkOf(res, hub, eventsOf(req.query)));
    ensureTimers();
    void tick();
    ltpTick();
    req.raw.on('close', () => {
      leave();
      // No longer kept up: a tab opening later must not be shown these as the desk now.
      for (const event of EVENTS) if (!hub.wants(event)) hub.forget(event);
      settleTimers();
    });
  });

  app.addHook('onClose', async () => {
    if (ticker) clearInterval(ticker);
    if (pinger) clearInterval(pinger);
    if (ltpTimer) clearInterval(ltpTimer);
  });

  return hub;
}
