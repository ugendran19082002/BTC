import type { FastifyInstance, FastifyReply } from 'fastify';
import { refuse } from '../refuse.js';
import { accountOf } from '../account-query.js';
import { istDate } from '../../strategy/schedule.js';
import { brokerAccounts } from '../../delta/accounts.js';
import { rows } from '../../db/pool.js';
import { EXIT_KINDS, realSignals, realTrades, type ExitKind } from '../../replay/real.js';
import { sumReal, sumReplay, type ReplaySkips, type SignalCompare } from '../../replay/skip-reasons.js';
import type { SignalCounts } from '../../strategy/signal-reasons.js';
import { BURST_BUY_2_KEY, BURST_BUY_KEY, parseBurstBuy } from '../../strategy/burst-buy.js';
import { burstOfDay, type BurstAccount, type BurstReplayRow } from '../../replay/burst.js';
import { BURST_SELL_KEY, parseBurstSell } from '../../strategy/burst-sell.js';
import { burstSellOfDay, burstSellSum, type BurstSellReplayRow } from '../../replay/burst-sell.js';
import { changesBetween } from '../../replay/changes.js';
import { planOf, secondsPerDay, settingsDiff, settingsNow, workerState, type DayState, type PlanCell } from '../../replay/plan.js';
import {
  RANGE_MAX_DAYS, askRun, cancelRun, daysIn, labelSettings, listRuns, replayDays, replayTrades, savedReplays, summarise,
  type DaySummary, type Pick,
} from '../../replay/store.js';

/**
 * The Replay screen's routes (owner, 15 Dec 2026): each session day's real trades beside the same day replayed, the
 * counts and money of every kind of exit on both sides, each trade behind a count, the settings timeline, the runs --
 * and every replay saved under the settings it was run with (the replay log), so the screen can show the current
 * settings' replay, a day's own settings' replay, or any older saved one; days already replayed with the same
 * settings are reused, not run again; a run says how long it should take.
 *
 * Everything is read for a range of session days (`from`, `to`, YYYY-MM-DD, at most `RANGE_MAX_DAYS`) and one account
 * (`?account=`) or all of them. `with`: `now` (default, the settings as they are), `own` (each day's own) or a saved
 * settings fingerprint.
 */

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const HASH = /^[0-9a-f]{16}$/;
const IST_MS = 5.5 * 3_600_000;
/** How far back the date picker's calendar marks the replayed days. */
const CALENDAR_DAYS = 120;
const shift = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const daysOf = (from: string, to: string) => { const out: string[] = []; for (let d = from; d <= to; d = shift(d, 1)) out.push(d); return out; };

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

const accountsOf = (account: number | null) => account === null ? [...brokerAccounts().list()].filter((a) => a.active).map((a) => a.id) : [account];

/** Which saved replay a request means: now's settings, each day's own, or one saved fingerprint (one account's). */
async function pickOf(q: unknown, accounts: readonly number[]): Promise<{ pick: Pick; with: string; now: Map<number, string> } | { error: string }> {
  const w = typeof (q as { with?: unknown } | null)?.with === 'string' ? (q as { with: string }).with : 'now';
  const now = await settingsNow(accounts);
  if (w === 'now') return { pick: now, with: 'now', now };
  if (w === 'own') return { pick: 'own', with: 'own', now };
  if (!HASH.test(w)) return { error: 'No such saved replay.' };
  const r = await rows<{ account_id: string }>('SELECT account_id FROM replay_settings WHERE hash = $1', [w]);
  if (!r[0]) return { error: 'No such saved replay.' };
  return { pick: new Map([[Number(r[0].account_id), w]]), with: w, now };
}

export type CompareDay = {
  day: string;
  real: DaySummary;
  /** Null: no account's day is replayed with the settings picked. */
  replay: DaySummary | null;
  /** Each account's replay of the day: which book it read, when it ran, with which settings. */
  replayed: { account: number; book: '10s' | '1m'; replayedAt: number; settingsAt: number; settingsHash: string; own: boolean; note: string }[];
  /** Accounts asked for whose day is not replayed with the settings picked. */
  missing: number[];
  /** The real side over the accounts this day is replayed for only: what its replay is fairly set against. */
  realOnReplayed: DaySummary | null;
  /** Per account, against now's settings: saved with them, only with older ones, or not at all. */
  states: { account: number; state: DayState }[];
  changes: number;
  /** The day's signals, taken and not taken by reason, real beside replay (`signalsOver`). */
  signals: SignalCompare;
};

/**
 * Taken and not taken, by reason, real beside replay (owner, 15 Dec 2026: "taken venum and not taken venum with
 * reason"), over the account-days whose replay counted them; like the money, a day replayed for one account of four is
 * set against that account's real signals only. None counted yet: the real side alone, over every account-day asked.
 */
function signalsOver(keys: readonly string[], saved: readonly { account: number; day: string; skips?: ReplaySkips | null }[], real: ReadonlyMap<string, SignalCounts>): SignalCompare {
  const counted = saved.filter((x) => x.skips);
  const uncounted = saved.length - counted.length;
  if (!counted.length) return { accountDays: 0, uncounted, real: sumReal(keys.flatMap((k) => real.get(k) ?? [])), replay: null, outside: 0 };
  const r = sumReplay(counted.map((x) => x.skips!));
  return { accountDays: counted.length, uncounted, real: sumReal(counted.flatMap((x) => real.get(`${x.account}|${x.day}`) ?? [])), replay: r.side, outside: r.outside };
}

function planSummary(cells: readonly PlanCell[], perDay: { seconds: number; measured: boolean }, today: string) {
  const past = cells.filter((c) => c.day <= today);
  const fresh = past.filter((c) => c.state === 'fresh').length;
  const old = past.filter((c) => c.state === 'old-settings' || c.state === 'old-engine').length;
  const missing = past.filter((c) => c.state === 'missing').length;
  const partial = past.filter((c) => c.state === 'partial').length;
  const toRun = old + missing + partial;
  return { fresh, old, missing, partial, toRun, secondsPerDay: perDay.seconds, measured: perDay.measured, estimateSeconds: toRun * perDay.seconds };
}

export function registerReplayRoutes(app: FastifyInstance): void {
  app.get('/api/replay/compare', async (req, reply) => {
    const range = rangeOf(req.query, reply);
    if ('error' in range) return range;
    const account = accountOf(req.query);
    const accounts = accountsOf(account);
    const p = await pickOf(req.query, accounts);
    if ('error' in p) return refuse(reply, 404, p);
    const days = daysOf(range.from, range.to);
    const [real, rep, saved, cells, changes, perDay, sigs] = await Promise.all([
      realTrades(range.from, range.to, account), replayTrades(range.from, range.to, account, p.pick),
      replayDays(range.from, range.to, account, p.pick), planOf(days, accounts, p.now),
      changesBetween(Date.parse(`${range.from}T00:00:00Z`) - IST_MS - 6.5 * 3_600_000, Date.parse(`${range.to}T00:00:00Z`) - IST_MS + 17.5 * 3_600_000, account),
      secondsPerDay(), realSignals(days),
    ]);
    const out: CompareDay[] = days.map((d) => {
      const dr = saved.filter((x) => x.day === d);
      // A session day runs 17:30 IST the evening before to 17:30 IST: the changes made in it.
      const s = Date.parse(`${d}T00:00:00Z`) - IST_MS - 6.5 * 3_600_000, e = s + 86_400_000;
      return {
        day: d,
        real: summarise(real.filter((t) => t.day === d)),
        replay: dr.length ? summarise(rep.filter((t) => t.day === d)) : null,
        realOnReplayed: dr.length ? summarise(real.filter((t) => t.day === d && dr.some((x) => x.account === t.account))) : null,
        replayed: dr.map((x) => ({ account: x.account, book: x.book, replayedAt: x.replayedAt, settingsAt: x.settingsAt, settingsHash: x.settingsHash, own: x.own, note: x.note })),
        missing: accounts.filter((a) => !dr.some((x) => x.account === a)),
        states: cells.filter((c) => c.day === d).map((c) => ({ account: c.account, state: c.state })),
        changes: changes.filter((c) => c.at >= s && c.at < e).length,
        signals: signalsOver(accounts.map((a) => `${a}|${d}`), dr, sigs),
      };
    });
    const replayedDays = new Set(out.filter((d) => d.replay).map((d) => d.day));
    // An account-day replayed: only those are set side by side (a day replayed for one account of four is not set
    // against all four accounts' real trades).
    const replayedKeys = new Set(saved.map((x) => `${x.account}|${x.day}`));
    return {
      from: range.from, to: range.to, account, accounts, with: p.with, days: out,
      settingsNow: Object.fromEntries(p.now),
      plan: planSummary(cells, perDay, istDate(Date.now())),
      totals: {
        real: summarise(real),
        replay: summarise(rep),
        // The real side over the replayed days alone: what the replay's total is fairly set against.
        realOnReplayed: summarise(real.filter((t) => replayedKeys.has(`${t.account}|${t.day}`))),
        replayedDays: replayedDays.size,
        replayedAccountDays: replayedKeys.size,
        accountDays: days.length * accounts.length,
      },
      signals: signalsOver(days.flatMap((d) => accounts.map((a) => `${a}|${d}`)), saved, sigs),
    };
  });

  /*
   * Which days have a replay, for the date picker's calendar (owner, 15 Dec 2026: "replay data irukathuku highlight
   * pani kaatu"): the last `CALENDAR_DAYS` session days, each `full` (every account asked for replayed with the
   * settings picked -- for `now`, up to date: counted, after the day ended), `part` (some, or only older replays) or
   * absent (none). Read-only, one query of replay_days.
   */
  app.get('/api/replay/calendar', async (req, reply) => {
    const account = accountOf(req.query);
    const accounts = accountsOf(account);
    const p = await pickOf(req.query, accounts);
    if ('error' in p) return refuse(reply, 404, p);
    const today = istDate(Date.now());
    const days = daysOf(shift(today, -(CALENDAR_DAYS - 1)), today);
    const marks: Record<string, 'full' | 'part'> = {};
    if (p.with === 'now') {
      const cells = await planOf(days, accounts, p.now);
      for (const d of days) {
        const mine = cells.filter((c) => c.day === d);
        if (mine.length && mine.every((c) => c.state === 'fresh')) marks[d] = 'full';
        else if (mine.some((c) => c.state !== 'missing')) marks[d] = 'part';
      }
    } else {
      const saved = await replayDays(days[0]!, today, account, p.pick);
      for (const d of days) {
        const n = new Set(saved.filter((x) => x.day === d).map((x) => x.account)).size;
        if (n) marks[d] = n >= accounts.length ? 'full' : 'part';
      }
    }
    return { from: days[0], to: today, account, with: p.with, marks };
  });

  /*
   * Burst buys in the replay (owner, 15 Dec 2026: "add enable/disable replay for burst buy"): each day's burst buys worked
   * out from the replayed closes of every account (a burst is desk-wide, whichever account is shown), with the burst-buy
   * settings as they are now (`replay/burst.ts`). A day counts the closes of the accounts replayed with the settings
   * picked; `counted` says which. Read-only; a finished day's answer is kept in memory.
   */
  app.get('/api/replay/burst', async (req, reply) => {
    const range = rangeOf(req.query, reply);
    if ('error' in range) return range;
    const account = accountOf(req.query);
    const all = accountsOf(null);
    const p = await pickOf(req.query, all);
    if ('error' in p) return refuse(reply, 404, p);
    const [trades, saved, st] = await Promise.all([
      replayTrades(range.from, range.to, null, p.pick), replayDays(range.from, range.to, null, p.pick),
      rows<{ key: string; value: string }>("SELECT key, value FROM settings WHERE key LIKE 'signal_burst_buy%'"),
    ]);
    // As the desk reads it: the desk-wide setting, else the account's own.
    const settingOf = (key: string, id: number) => {
      const v = st.find((r) => r.key === key)?.value ?? st.find((r) => r.key === `${key}@${id}`)?.value ?? null;
      return v === null ? null : parseBurstBuy(v);
    };
    const accs: BurstAccount[] = all.map((id) => ({ id, rule: settingOf(BURST_BUY_KEY, id), rule2: settingOf(BURST_BUY_2_KEY, id) }));
    const now = Date.now();
    const days = [];
    for (const d of daysOf(range.from, range.to)) {
      const counted = [...new Set(saved.filter((x) => x.day === d).map((x) => x.account))].sort((a, b) => a - b);
      if (!counted.length) { days.push({ day: d, counted, book: null, rows: [] as BurstReplayRow[], ...burstSum([]) }); continue; }
      const hits = trades.filter((t) => t.day === d).map((t) => ({ at: t.exitAt, side: t.side, by: t.by }));
      const r = await burstOfDay(d, hits, accs, now);
      const shown = account === null ? r.rows : r.rows.filter((x) => x.account === account);
      days.push({ day: d, counted, book: r.book10s ? '10s' as const : '1m' as const, rows: shown, ...burstSum(shown) });
    }
    return {
      from: range.from, to: range.to, account, with: p.with, accounts: all,
      rules: { 1: accs[0]?.rule ?? null, 2: accs[0]?.rule2 ?? null },
      days, totals: burstSum(days.flatMap((d) => d.rows)),
    };
  });

  /*
   * Burst sells in the replay (owner, 17 Dec 2026: "replay screen add sell burst enable button"): as the burst buys above,
   * from the same replayed closes, with the burst-sell setting as it is now -- switched on for the desk or not
   * (`replay/burst-sell.ts`). For one account: its own sales and the bursts not sold. Read-only.
   */
  app.get('/api/replay/burst-sell', async (req, reply) => {
    const range = rangeOf(req.query, reply);
    if ('error' in range) return range;
    const account = accountOf(req.query);
    const all = accountsOf(null);
    const p = await pickOf(req.query, all);
    if ('error' in p) return refuse(reply, 404, p);
    const [trades, saved, st] = await Promise.all([
      replayTrades(range.from, range.to, null, p.pick), replayDays(range.from, range.to, null, p.pick),
      rows<{ key: string; value: string }>('SELECT key, value FROM settings WHERE key = ANY($1)', [[BURST_SELL_KEY, BURST_BUY_KEY, BURST_BUY_2_KEY]]),
    ]);
    const kept = (key: string) => st.find((r) => r.key === key)?.value ?? null;
    const setting = parseBurstSell(kept(BURST_SELL_KEY)), rules = { 1: parseBurstBuy(kept(BURST_BUY_KEY)), 2: parseBurstBuy(kept(BURST_BUY_2_KEY)) };
    const now = Date.now();
    const days = [];
    for (const d of daysOf(range.from, range.to)) {
      const counted = [...new Set(saved.filter((x) => x.day === d).map((x) => x.account))].sort((a, b) => a - b);
      if (!counted.length) { days.push({ day: d, counted, book: null, rows: [] as BurstSellReplayRow[], ...burstSellSum([]) }); continue; }
      const r = await burstSellOfDay(d, trades.filter((t) => t.day === d).map((t) => ({ at: t.exitAt, side: t.side, by: t.by })), setting, rules, all, now);
      const shown = account === null ? r.rows : r.rows.filter((x) => x.account === null || x.account === account);
      days.push({ day: d, counted, book: r.book10s ? '10s' as const : '1m' as const, rows: shown, ...burstSellSum(shown) });
    }
    return { from: range.from, to: range.to, account, with: p.with, accounts: all, setting, days, totals: burstSellSum(days.flatMap((d) => d.rows)) };
  });

  app.get('/api/replay/trades', async (req, reply) => {
    const range = rangeOf(req.query, reply);
    if ('error' in range) return range;
    const q = (req.query ?? {}) as { side?: unknown; by?: unknown };
    const side = q.side === 'replay' ? 'replay' : 'real';
    const by = typeof q.by === 'string' && (EXIT_KINDS as readonly string[]).includes(q.by) ? (q.by as ExitKind) : null;
    const account = accountOf(req.query);
    let list;
    if (side === 'real') list = await realTrades(range.from, range.to, account);
    else {
      const p = await pickOf(req.query, accountsOf(account));
      if ('error' in p) return refuse(reply, 404, p);
      list = await replayTrades(range.from, range.to, account, p.pick);
    }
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

  /** The replay log: every set of settings replays were saved under, with what differs from now. */
  app.get('/api/replay/saved', async (req, reply) => {
    const range = rangeOf(req.query, reply);
    if ('error' in range) return range;
    const account = accountOf(req.query);
    const now = await settingsNow(accountsOf(account));
    const list = await savedReplays(account, range.from, range.to);
    const out = [];
    for (const s of list) {
      const cur = now.get(s.account) ?? null;
      const diff = cur && cur !== s.hash ? await settingsDiff(s.hash, cur) : [];
      out.push({ ...s, current: cur === s.hash, changesToNow: (diff ?? []).slice(0, 40), changesToNowCount: diff?.length ?? 0 });
    }
    return { from: range.from, to: range.to, account, settingsNow: Object.fromEntries(now), saved: out };
  });

  app.post('/api/replay/saved/:hash/label', async (req, reply) => {
    const hash = (req.params as { hash?: string }).hash ?? '';
    const label = (req.body as { label?: unknown } | null)?.label;
    if (!HASH.test(hash) || typeof label !== 'string') return refuse(reply, 400, { error: 'A saved replay and a label are needed.' });
    if (!(await labelSettings(hash, label.trim()))) return refuse(reply, 404, { error: 'No such saved replay.' });
    return { ok: true };
  });

  app.get('/api/replay/runs', async () => {
    const [runs, worker, perDay] = await Promise.all([listRuns(30), workerState(), secondsPerDay()]);
    return { runs, worker, secondsPerDay: perDay.seconds, measured: perDay.measured };
  });

  /**
   * A run asked for: only the account-days not already saved with the settings asked for. Everything saved already:
   * nothing is queued, and the answer says so.
   */
  app.post('/api/replay/runs', async (req, reply) => {
    const b = (req.body ?? {}) as { from?: unknown; to?: unknown; account?: unknown; mode?: unknown; fresh?: unknown };
    // `fresh`: every account-day replayed again from the start, the saved ones too; else (the default, best practice)
    // only the missing and the old, the rest reused.
    const fresh = b.fresh === true;
    const range = rangeOf({ from: b.from, to: b.to }, reply);
    if ('error' in range) return range;
    if (range.to > istDate(Date.now())) return refuse(reply, 400, { error: 'A day still to come cannot be replayed.' });
    const mode = b.mode === 'then' ? 'then' : 'now';
    const account = accountOf({ account: b.account === undefined || b.account === null ? undefined : String(b.account) });
    const accounts = accountsOf(account);
    const now = await settingsNow(accounts);
    const cells = await planOf(daysOf(range.from, range.to), accounts, mode === 'now' ? now : null);
    const work = cells.filter((c) => fresh || c.state !== 'fresh').map((c) => ({ account: c.account, day: c.day }));
    const reused = cells.length - work.length;
    const perDay = await secondsPerDay();
    if (work.length === 0) return { upToDate: true, reused, run: null, created: false, estimateSeconds: 0 };
    const hashes = mode === 'now' ? Object.fromEntries([...now].map(([a, h]) => [String(a), h])) : {};
    const r = await askRun('button', mode, range.from, range.to, accounts, hashes, work, reused, Date.now(), fresh);
    if ('refused' in r) return refuse(reply, 429, { error: r.refused });
    return { ...r, upToDate: false, reused, estimateSeconds: work.length * perDay.seconds };
  });

  app.post('/api/replay/runs/:id/cancel', async (req, reply) => {
    const id = Number((req.params as { id?: string }).id);
    if (!Number.isInteger(id) || id <= 0) return refuse(reply, 400, { error: 'No such run.' });
    if (!(await cancelRun(id))) return refuse(reply, 409, { error: 'That run is not waiting or running.' });
    return { ok: true };
  });
}

/** The money of some burst rows: net, loss, buys (an account's trigger bought), rows bought (`legRows`), wins, skipped; and per rule. */
export function burstSum(xs: readonly BurstReplayRow[]) {
  const one = (ys: readonly BurstReplayRow[]) => {
    const got = ys.filter((x) => x.status !== 'skipped');
    const key = (x: BurstReplayRow) => `${x.account}|${x.ruleNo}|${x.side}|${x.triggerAt}`;
    return {
      net: got.reduce((n, x) => n + x.netInr, 0), loss: got.reduce((n, x) => n + Math.min(0, x.netInr), 0),
      buys: new Set(got.map(key)).size, legRows: got.length, wins: got.filter((x) => x.netInr > 0).length,
      open: got.filter((x) => x.status === 'open').length, skipped: new Set(ys.filter((x) => x.status === 'skipped').map(key)).size,
    };
  };
  return { ...one(xs), byRule: { 1: one(xs.filter((x) => x.ruleNo === 1)), 2: one(xs.filter((x) => x.ruleNo === 2)) } };
}
