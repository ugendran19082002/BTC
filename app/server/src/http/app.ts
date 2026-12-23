import Fastify, { type FastifyInstance, type FastifyRequest, type RouteOptions } from 'fastify';
import { config } from '../config.js';
import { COOKIE, readCookie } from './session.js';
import { registerSessionRoutes, type AuthLevel } from './routes/session.routes.js';
import { authFromEnv, type AuthService } from '../auth/service.js';
import { tradingService } from '../trading/service.js';
import { registerDeskRoutes } from './routes/desk.routes.js';
import { registerTradeRoutes } from './routes/trade.routes.js';
import { registerErrorRoutes } from './routes/errors.routes.js';
import { registerUiSettingsRoutes } from './routes/ui-settings.routes.js';
import { registerStrategyRoutes } from './routes/strategy.routes.js';
import { registerReportRoutes } from './routes/report.routes.js';
import { registerMarketRoutes } from './routes/market.routes.js';
import { registerStreamRoutes } from './routes/stream.routes.js';
import { registerEntryRoutes } from './routes/entry.routes.js';
import { registerAccountRoutes } from './routes/accounts.routes.js';
import { registerLedgerRoutes } from './routes/ledger.routes.js';
import { registerReplayRoutes } from './routes/replay.routes.js';
import { registerLotsRoutes } from './routes/lots.routes.js';
import { registerTransferRoutes } from './routes/transfer.routes.js';
import type { TransferDelta } from '../delta/transfer.js';
import { deskOfRequest } from './account-query.js';
import { runAsDesk } from '../trading/service.js';
import type { Tester } from '../delta/accounts.js';
import type { AccountSummaryReader } from './routes/accounts.routes.js';
import { noteError } from '../observability/errors.js';
import { logFiles, type LogStream } from '../observability/log-files.js';
import { refuse, wasRefusal, worthLogging } from './refuse.js';

/**
 * The Fastify app: the session gate, the CSRF origin check, trusted proxies,
 * and the two hooks that put every failure in the error log. Routes register
 * here; what each needs to be signed in for is `routeAuthLevel`.
 */

/** Open without a session: the health probe. Sign-in routes say so on their own route. */
const PUBLIC_ROUTES = new Set(['/api/health']);

/**
 * The session a matched route needs. Fail closed: a full session unless the
 * route says otherwise (`config.auth`). The gate and the generated API
 * reference both read it, so the page cannot describe a gate the code does not have.
 */
export function routeAuthLevel(url: string, routeConfig: unknown): AuthLevel {
  if (PUBLIC_ROUTES.has(url)) return 'public';
  return (routeConfig as { auth?: AuthLevel } | undefined)?.auth ?? 'full';
}

/**
 * Addresses of the proxies in front: the web container, and the edge proxy it
 * sits behind, all on private docker networks. Only these may say who the
 * client is through X-Forwarded-For. `trustProxy: true` trusted every hop, so
 * the left-most -- client-written -- value became `req.ip`, and a sign-in
 * limiter keyed on it could be walked past by writing a new address each time.
 */
const TRUSTED_PROXIES = ['127.0.0.1', '::1', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'];

/**
 * Where a request that changes something may come from.
 *
 * The session cookie is SameSite=Strict, which keeps other sites out -- but not
 * other sites on the same registrable domain: anything under thannigo.in is
 * "same-site" and gets the cookie. So a state-changing request must also carry
 * an Origin (or, failing that, a Referer) naming this host. A request with
 * neither is not from a browser page, and still needs the cookie.
 */
export function originAllowed(req: FastifyRequest, extra: string[] = []): boolean {
  const from = req.headers.origin ?? refererOrigin(req.headers.referer);
  if (!from) return true;
  let host: string;
  try { host = new URL(from).host; } catch { return false; }
  const own = [req.headers['x-forwarded-host'], req.headers.host]
    .flatMap((h) => (Array.isArray(h) ? h : [h]))
    .filter((h): h is string => typeof h === 'string' && h.length > 0)
    .map((h) => h.split(',')[0]!.trim());
  if (own.includes(host)) return true;
  return extra.some((o) => { try { return new URL(o).host === host; } catch { return false; } });
}

const refererOrigin = (ref: string | undefined): string | undefined => {
  if (!ref) return undefined;
  try { return new URL(ref).origin; } catch { return 'invalid:'; }
};

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/*
 * A view-only session (the phone, 6 Oct 2026) reads the desk and changes nothing. What it may still send: sign-in,
 * sign-out, and its own failures to the error log. An allow-list, so a route added later is closed to it until
 * somebody decides otherwise -- the screen that holds the session has no buttons, but a lost phone is not trusted
 * to keep to its screen.
 *
 * And a ledger check (29 Oct 2026, owner: "the ledger -- synced by hand on the phone"): it reads Delta's wallet with the
 * account's own key and keeps what it found in `ledger_days`, the same thing the desk does by itself at 11:59 PM. No
 * order, no setting, nothing a lost phone could use against the account.
 * Stopping that check (12 Nov 2026) is allowed with it: a phone that can start a sync can stop its own mistake.
 */
const VIEW_WRITES = new Set(['/api/login', '/api/login/code', '/api/logout', '/api/errors', '/api/ledger/sync', '/api/ledger/sync/cancel']);
/** Reads a view session is not given: the account's security page -- the devices, their addresses, the security log. */
const VIEW_HIDDEN = new Set(['/api/security']);
const VIEW_ONLY = { error: 'This device is signed in view only: it can read the desk, not change it.', viewOnly: true };

/** True when a view-only session must be refused this matched route. */
export function viewRefuses(method: string, route: string): boolean {
  return UNSAFE.has(method) ? !VIEW_WRITES.has(route) : VIEW_HIDDEN.has(route);
}

declare module 'fastify' {
  interface FastifyRequest {
    /**
     * A full session came with this request. Set by the gate; on a public route
     * it lets the route say more to someone signed in (`/api/health`).
     */
    signedIn: boolean;
  }
}

/** One log stream a process, whichever app is built: two would hold the same day's file open twice. */
let logs: LogStream | null = null;
const logStream = (o: NonNullable<typeof config.logFiles>) => (logs ??= logFiles(o));

export async function buildApp(o: {
  auth?: AuthService;
  now?: () => number;
  /** Told of every route as it is registered; docs/gen-docs.ts lists the API from it. */
  onRoute?: (route: RouteOptions) => void;
  /** A broker account's connection test; Delta itself unless a test says otherwise. */
  accountTest?: Tester;
  /** A broker account's wallet and positions as its exchange has them; Delta itself unless a test says otherwise. */
  accountSummary?: AccountSummaryReader;
  /** Delta's transfer calls (Logs -> Account transfer); a test stands in for Delta here. */
  transferDelta?: TransferDelta;
} = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: config.logLevel, ...(config.logFiles ? { stream: logStream(config.logFiles) } : {}) },
    trustProxy: TRUSTED_PROXIES,
  });
  if (o.onRoute) app.addHook('onRoute', o.onRoute);
  app.decorateRequest('signedIn', false);

  /*
   * No CORS. The page and the API share one origin through the proxy, so a
   * cross-origin browser call has no legitimate caller. It used to answer every
   * origin with credentials allowed -- any page could ask with the desk's cookie
   * and read the reply wherever SameSite let the cookie through.
   */

  const now = o.now ?? Date.now;
  const auth = o.auth ?? await authFromEnv({
    now,
    // security events reach the phone the way fills do
    onAlert: (text) => tradingService().notifier?.notify({ key: `security:${now()}`, text }),
  });
  const allowedOrigins = (process.env.DESK_ALLOWED_ORIGINS ?? '')
    .split(',').map((o) => o.trim()).filter(Boolean);

  /*
   * The gate.
   *
   * Decided on the route Fastify actually matched, never on the text of the
   * URL. It used to test `req.url.startsWith('/api/')`, and the router decodes
   * percent-escapes before matching: `/%61pi/trade/status` failed the text test,
   * skipped the gate, and was routed to /api/trade/status anyway. Every route,
   * placing orders included, answered without a session.
   *
   * Fail closed: every matched route needs a fully signed-in session -- password
   * and authenticator code -- unless it says otherwise (`config.auth`). A request
   * that matches nothing gets Fastify's 404, which carries no data. With sign-in
   * not set up on the server, nothing but the public routes answers.
   */
  app.addHook('onRequest', async (req, reply) => {
    const route = req.routeOptions.url;
    if (route === undefined) return;
    if (UNSAFE.has(req.method) && !originAllowed(req, allowedOrigins)) {
      return reply.send(refuse(reply, 403, { error: 'cross-origin request refused' }));
    }
    const level = routeAuthLevel(route, req.routeOptions.config);
    if (level === 'public') {
      const token = readCookie(req.headers.cookie, COOKIE);
      const s = token && await auth.configured() ? await auth.session(token) : null;
      if (s?.scope === 'view' && viewRefuses(req.method, route)) return reply.send(refuse(reply, 403, VIEW_ONLY));
      req.signedIn = s?.stage === 'full';
      return;
    }
    if (!(await auth.configured())) {
      return reply.send(refuse(reply, 503, { error: 'Sign-in is not set up on this server.' }));
    }
    const s = await auth.session(readCookie(req.headers.cookie, COOKIE));
    if (s && s.stage === level) {
      if (s.scope === 'view' && viewRefuses(req.method, route)) return reply.send(refuse(reply, 403, VIEW_ONLY));
      req.signedIn = s.stage === 'full';
      return;
    }
    reply.code(401);
    return reply.send({ error: 'not signed in', stage: s?.stage ?? 'none' });
  });

  // Anything a route throws lands in the log before Fastify turns it into a 500.
  // Without this the only record is a container log line nobody reads until the
  // desk is already behaving strangely.
  app.setErrorHandler((raw, req, reply) => {
    const err = raw as Error & { code?: string; statusCode?: number };
    noteError({
      source: 'server',
      message: err.message,
      code: err.code ?? String(err.statusCode ?? 500),
      stack: err.stack ?? null,
      where: `${req.method} ${req.url.split('?')[0]}`,
      context: { query: req.query, statusCode: err.statusCode ?? 500 },
    });
    req.log.error({ err }, 'request failed');
    reply.code(err.statusCode ?? 500).send({ error: err.message });
  });

  // A route that answers 4xx or 5xx without throwing is still a failure worth
  // seeing -- most of this API reports its problems in the body, not by throwing.
  // Except when the "no" was the point: a gate turning an order down, or the
  // mode switch holding the line, is the desk working. Those are marked by
  // `refuse` and stay out, or every blocked order becomes an error to triage.
  app.addHook('onResponse', async (req, reply) => {
    if (!worthLogging(reply.statusCode, wasRefusal(reply))) return;
    noteError({
      source: 'server',
      level: reply.statusCode >= 500 ? 'error' : 'warn',
      message: `${reply.statusCode} from ${req.url.split('?')[0]}`,
      code: String(reply.statusCode),
      where: `${req.method} ${req.url.split('?')[0]}`,
      context: { query: req.query },
    });
  });

  /*
   * Which account's desk a request is for (5 Oct 2026: a desk per active account). Named by `?account=`, by
   * `accountId` in the body, or by the trade it acts on; with none of those, the default account's. From here
   * on, `tradingService()` inside the request is that desk -- so closing a trade reaches the engine and the
   * exchange key that hold it, and no other.
   */
  app.addHook('preHandler', (req, _reply, done) => {
    deskOfRequest(req).then((desk) => (desk ? runAsDesk(desk, done) : done()), () => done());
  });

  registerSessionRoutes(app, auth, now);
  registerDeskRoutes(app);
  registerTradeRoutes(app);
  registerErrorRoutes(app);
  registerUiSettingsRoutes(app);
  registerStrategyRoutes(app);
  registerReportRoutes(app);
  registerMarketRoutes(app);
  registerStreamRoutes(app);
  // Telegram for the entry section's test alert; none when the trading service or Telegram is not set up.
  registerEntryRoutes(app, () => { try { return tradingService().notifier; } catch { return null; } });
  registerAccountRoutes(app, { test: o.accountTest, summary: o.accountSummary, auth });
  registerLedgerRoutes(app);
  registerReplayRoutes(app);
  registerLotsRoutes(app);
  registerTransferRoutes(app, { auth, delta: o.transferDelta });

  return app;
}
