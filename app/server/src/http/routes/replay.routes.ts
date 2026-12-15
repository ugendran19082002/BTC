import type { FastifyInstance, FastifyReply } from 'fastify';
import { refuse } from '../refuse.js';
import { accountOf } from '../account-query.js';
import { istDate } from '../../strategy/schedule.js';
import { brokerAccounts } from '../../delta/accounts.js';
import { EXIT_KINDS, realTrades, type ExitKind } from '../../replay/real.js';
import { changesBetween } from '../../replay/changes.js';
import {
  RANGE_MAX_DAYS, askRun, cancelRun, daysIn, listRuns, replayDays, replayTrades, summarise, type DaySummary,
} from '../../replay/store.js';

/**
 * The Replay screen's routes (owner, 15 Dec 2026): each session day's real trades beside the same day replayed with the
 * settings live that day, the counts and money of every kind of exit on both sides, each trade behind a count, the
 * settings timeline, and the replay runs -- asked for here, done by the replay worker.
 *
 * Everything is read for a range of session days (`from`, `to`, YYYY-MM-DD, at most `RANGE_MAX_DAYS`) and one account
 * (`?account=`) or all of them.
 */

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const IST_MS = 5.5 * 3_600_000;
const shift = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** The range a request asks for, or the refusal to send. Defaults to the last seven days. */
function rangeOf(q: unknown, reply: FastifyReply): { from: string; to: string } | { error: string } {
  const r = (q ?? {}) as { from?: unknown; to?: unknown };
  const today = istDate(Date.now());
  const to = typeof r.to === 'string' ? r.to : today;
  const from = typeof r.from === 'string' ? r.from : shift(to, -6);
  if (!DAY.test(from) || !DAY.test(to) || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) return refuse(reply, 400, { error: 'Dates must be YYYY-MM-DD.' });
  if (from > to) return refuse(reply, 400, { error: 'The start date must not be after the end date.' });
  if (daysIn(from, to) > RANGE_MAX_DAYS) return refuse(reply, 400, { error: `At most ${RANGE_MAX_DAYS} days at a time.` });
  return { from, to };
}

export type CompareDay = {
  day: string;
  real: DaySummary;
  /** Null: no account's day is replayed yet. */
  replay: DaySummary | null;
  /** Each account's replay of the day: which book it read and when it ran. */
  replayed: { account: number; book: '10s' | '1m'; replayedAt: number; settingsAt: number; note: string }[];
  /** Accounts asked for whose day is not replayed. */
  missing: number[];
  changes: number;
};

export function registerReplayRoutes(app: FastifyInstance): void {
  app.get('/api/replay/compare', async (req, reply) => {
    const range = rangeOf(req.query, reply);
    if ('error' in range) return range;
    const account = accountOf(req.query);
    const accounts = account === null ? [...brokerAccounts().list()].filter((a) => a.active).map((a) => a.id) : [account];
    const [real, rep, days, changes] = await Promise.all([
      realTrades(range.from, range.to, account), replayTrades(range.from, range.to, account),
      replayDays(range.from, range.to, account),
      changesBetween(Date.parse(`${range.from}T00:00:00Z`) - IST_MS - 6.5 * 3_600_000, Date.parse(`${range.to}T00:00:00Z`) - IST_MS + 17.5 * 3_600_000, account),
    ]);
    const out: CompareDay[] = [];
    for (let d = range.from; d <= range.to; d = shift(d, 1)) {
      const dr = days.filter((x) => x.day === d);
      // A session day runs 17:30 IST the evening before to 17:30 IST: the changes made in it.
      const s = Date.parse(`${d}T00:00:00Z`) - IST_MS - 6.5 * 3_600_000, e = s + 86_400_000;
      out.push({
        day: d,
        real: summarise(real.filter((t) => t.day === d)),
        replay: dr.length ? summarise(rep.filter((t) => t.day === d)) : null,
        replayed: dr.map((x) => ({ account: x.account, book: x.book, replayedAt: x.replayedAt, settingsAt: x.settingsAt, note: x.note })),
        missing: accounts.filter((a) => !dr.some((x) => x.account === a)),
        changes: changes.filter((c) => c.at >= s && c.at < e).length,
      });
    }
    const replayedDays = new Set(out.filter((d) => d.replay).map((d) => d.day));
    return {
      from: range.from, to: range.to, account, accounts, days: out,
      totals: {
        real: summarise(real),
        replay: summarise(rep),
        // The real side over the replayed days alone: what the replay's total is fairly set against.
        realOnReplayed: summarise(real.filter((t) => replayedDays.has(t.day))),
        replayedDays: replayedDays.size,
      },
    };
  });

  app.get('/api/replay/trades', async (req, reply) => {
    const range = rangeOf(req.query, reply);
    if ('error' in range) return range;
    const q = (req.query ?? {}) as { side?: unknown; by?: unknown };
    const side = q.side === 'replay' ? 'replay' : 'real';
    const by = typeof q.by === 'string' && (EXIT_KINDS as readonly string[]).includes(q.by) ? (q.by as ExitKind) : null;
    const account = accountOf(req.query);
    const list = side === 'real' ? await realTrades(range.from, range.to, account) : await replayTrades(range.from, range.to, account);
    const shown = by ? list.filter((t) => t.by === by) : list;
    // 20,000 (15 Dec 2026): the screen matches both sides' whole lists, and a week of every account is ~12,600 real trades.
    return { side, by, from: range.from, to: range.to, total: shown.length, trades: shown.slice(0, 20_000) };
  });

  app.get('/api/replay/timeline', async (req, reply) => {
    const range = rangeOf(req.query, reply);
    if ('error' in range) return range;
    const s = Date.parse(`${range.from}T00:00:00Z`) - IST_MS - 6.5 * 3_600_000;
    const e = Date.parse(`${range.to}T00:00:00Z`) - IST_MS + 17.5 * 3_600_000;
    return { from: range.from, to: range.to, changes: await changesBetween(s, e, accountOf(req.query)) };
  });

  app.get('/api/replay/runs', async () => ({ runs: await listRuns(30) }));

  app.post('/api/replay/runs', async (req, reply) => {
    const b = (req.body ?? {}) as { from?: unknown; to?: unknown; account?: unknown };
    const range = rangeOf({ from: b.from, to: b.to }, reply);
    if ('error' in range) return range;
    if (range.to > istDate(Date.now())) return refuse(reply, 400, { error: 'A day still to come cannot be replayed.' });
    const account = accountOf({ account: b.account === undefined || b.account === null ? undefined : String(b.account) });
    const accounts = account === null ? [...brokerAccounts().list()].filter((a) => a.active).map((a) => a.id) : [account];
    const r = await askRun('button', range.from, range.to, accounts);
    if ('refused' in r) return refuse(reply, 429, { error: r.refused });
    return r;
  });

  app.post('/api/replay/runs/:id/cancel', async (req, reply) => {
    const id = Number((req.params as { id?: string }).id);
    if (!Number.isInteger(id) || id <= 0) return refuse(reply, 400, { error: 'No such run.' });
    if (!(await cancelRun(id))) return refuse(reply, 409, { error: 'That run is not waiting or running.' });
    return { ok: true };
  });
}
