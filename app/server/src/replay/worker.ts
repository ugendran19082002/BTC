import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rows, one, closePool } from '../db/pool.js';
import { ENGINE, planOf, settingsNow, settingsThen, workerSeen } from './plan.js';
import { askRun, finishRun, nightlyAsked, replaySchema, requeueStale, runProgress, saveReplayDay, setRunWork, takeRun, type ReplayRun, type WorkItem } from './store.js';
import { pruneDayCache } from './engine/day-cache.js';
import { fillSeries } from './engine/series.js';
import type { AccountValue } from './engine/setup.js';
import type { Answer, Job } from './engine/run-one.js';

/**
 * The replay worker (owner, 15 Dec 2026: "nightly + button", "full complete best practice"): a process of its own, never
 * the live API's, that takes the Replay menu's runs from the queue (`replay_jobs`) one at a time and fills the replay side.
 *
 *  - Each account-day is replayed in a child process (run-one.ts) with the settings the run is for -- `now`: the
 *    fingerprint per account kept when the run was asked for; `then`: the day's own, read back from the settings log
 *    (`settingsThen`) -- and saved under that fingerprint (`saveReplayDay`), so it is reused, not run again.
 *  - The child reads the desk's database through the read-only account (`REPLAY_READ_URL`); this process writes only
 *    the replay tables.
 *  - Between days it says how far it is (`runProgress`); a run called off stops there. It says it is alive every
 *    `BEAT_MS` (`workerSeen`), which the screen shows.
 *  - After the session ends (17:30 IST, from `NIGHTLY_AT`) it asks once for the day just over, with that day's settings.
 *  - A run left half done by a stop is queued again when it starts; the days already saved are reused.
 *  - Replay speed (owner, 23 Dec 2026: "A + B + C"): the day process keeps the market records it reads in a file cache
 *    (`REPLAY_CACHE_DIR`, engine/day-cache.ts), which this process keeps to its size (`pruneDayCache`, hourly); and this
 *    process works out the two daily series the replay reads (`fillSeries`, engine/series.ts) -- the day just over at
 *    once, before its nightly run, older days a couple at a time out of trading hours.
 */

const BEAT_MS = 30_000;
const PRUNE_MS = 3_600_000;
const IDLE_MS = 15_000;
/** IST minute of the day from which the day just ended is replayed (17:30 close + 10 minutes for the last records). */
export const NIGHTLY_AT = 17 * 60 + 40;
/** The longest one account-day may take before it is given up (a stuck read, a lost connection). */
const DAY_TIMEOUT_MS = Number(process.env.REPLAY_DAY_TIMEOUT_MS ?? 45 * 60_000);
/**
 * A day lost to a passing cause is tried once more, after this pause, before it counts as failed (26 Dec 2026): the 25 Dec
 * nightly run and the 26 Dec 17:26 button run each lost account 1 to a read of the 10-second book cut off by the statement
 * limit while the server was busy (the 17:30 expiry, a deploy's build) -- the same read takes ~3 s when it is not.
 */
const RETRY_PAUSE_MS = Number(process.env.REPLAY_RETRY_PAUSE_MS ?? 30_000);
/** What a passing cause looks like: a statement cut off by its limit, a connection lost, refused or out of slots (the read-only account holds 5: on 26 Dec 17:51-18:12 five button runs failed while a check held them). */
export const passingFailure = (error: string) => /statement timeout|timeout exceeded|Connection terminated|ECONNRESET|ECONNREFUSED|too many clients|too many connections|remaining connection slots|terminating connection/i.test(error);
/** The child's heap: a 10-second day's book takes a few GB. */
const CHILD_HEAP_MB = Number(process.env.REPLAY_CHILD_HEAP_MB ?? 4500);

const istParts = (t: number) => { const d = new Date(t + 19_800_000); return { day: d.toISOString().slice(0, 10), min: d.getUTCHours() * 60 + d.getUTCMinutes() }; };
const shift = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const daysOf = (from: string, to: string) => { const out: string[] = []; for (let d = from; d <= to; d = shift(d, 1)) out.push(d); return out; };

let stopping = false;

/**
 * The database the replay reads: the read-only account (`desk_ro`, deploy/db-readonly-role.sh) on the desk's own
 * database -- REPLAY_READ_URL if given, else built from DATABASE_URL's host and DB_READONLY_PASSWORD. Without either,
 * the desk's own URL (tests, a laptop).
 */
export function readOnlyUrl(env: NodeJS.ProcessEnv): string | undefined {
  if (env.REPLAY_READ_URL) return env.REPLAY_READ_URL;
  if (env.DB_READONLY_PASSWORD && env.DATABASE_URL) {
    const u = new URL(env.DATABASE_URL);
    u.username = 'desk_ro'; u.password = encodeURIComponent(env.DB_READONLY_PASSWORD);
    u.search = '?options=' + encodeURIComponent('-c default_transaction_read_only=on');
    return u.toString();
  }
  return env.DATABASE_URL;
}

/** One account-day in a child process; its answer, or why there is none. */
export function replayOneDay(job: Job, env: NodeJS.ProcessEnv = process.env): Promise<Answer> {
  const self = fileURLToPath(import.meta.url);
  const child = self.replace(/worker\.(ts|js)$/, (_m, ext: string) => `engine/run-one.${ext}`);
  return new Promise((resolve) => {
    const readUrl = readOnlyUrl(env);
    const p = fork(child, [], {
      execArgv: [...process.execArgv.filter((a) => !a.startsWith('--max-old-space-size')), `--max-old-space-size=${CHILD_HEAP_MB}`],
      // The child gets the read-only URL only: no password of the desk's own account, none to build another from.
      env: { ...env, DATABASE_URL: readUrl, REPLAY_READ_URL: undefined, DB_READONLY_PASSWORD: undefined, POSTGRES_PASSWORD: undefined, NODE_OPTIONS: undefined, REPLAY_CHILD: '1' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let err = '';
    p.stderr?.on('data', (b: Buffer) => { err = (err + b.toString()).slice(-2000); });
    let done = false;
    const finish = (a: Answer) => { if (done) return; done = true; clearTimeout(timer); resolve(a); if (p.exitCode === null) p.kill('SIGKILL'); };
    const timer = setTimeout(() => finish({ ok: false, error: `took longer than ${Math.round(DAY_TIMEOUT_MS / 60_000)} min` }), DAY_TIMEOUT_MS);
    p.on('message', (a: Answer) => finish(a));
    p.on('exit', (code, sig) => finish({ ok: false, error: `the replay process ended (${sig ?? code})${err ? ': ' + err.trim().split('\n').slice(-3).join(' | ') : ''}` }));
    p.send(job);
  });
}

async function valueOf(hash: string): Promise<AccountValue | null> {
  const r = await one<{ value: AccountValue }>('SELECT value FROM replay_settings WHERE hash = $1', [hash]);
  return r?.value ?? null;
}

/** A run asked for before runs carried their work: planned now, as the button plans one. */
async function planned(run: ReplayRun): Promise<ReplayRun> {
  if (run.work.length > 0) return run;
  const hashes = run.mode === 'now' && Object.keys(run.hashes).length === 0
    ? Object.fromEntries([...(await settingsNow(run.accounts))].map(([a, h]) => [String(a), h])) : run.hashes;
  const cells = await planOf(daysOf(run.from, run.to), run.accounts, run.mode === 'now' ? new Map(Object.entries(hashes).map(([a, h]) => [Number(a), h])) : null);
  const work: WorkItem[] = cells.filter((c) => c.state !== 'fresh').map((c) => ({ account: c.account, day: c.day }));
  await setRunWork(run.id, hashes, work, cells.length - work.length);
  return { ...run, hashes, work, totalDays: work.length, reused: cells.length - work.length };
}

export async function doRun(run0: ReplayRun, replay = replayOneDay, now = () => Date.now(), pauseMs = RETRY_PAUSE_MS): Promise<void> {
  const run = await planned(run0);
  const errors: string[] = [];
  let done = 0;
  for (const w of run.work) {
    if (stopping) return;            // left `running`: queued again at the next start
    if (!(await runProgress(run.id, done, w.day))) return;   // called off
    await workerSeen(`run #${run.id}: account ${w.account}, ${w.day}`, now());
    let hash: string, value: AccountValue | null, own: boolean, settingsAt: number, extra = '';
    if (run.mode === 'now') {
      hash = run.hashes[String(w.account)] ?? ''; value = hash ? await valueOf(hash) : null; own = false; settingsAt = run.requestedAt;
    } else {
      const t = await settingsThen(w.account, w.day, now());
      hash = t.hash; value = t.value as AccountValue; own = true; settingsAt = Date.parse(`${w.day}T01:30:00Z`);
      if (!t.complete) extra = `settings log starts ${t.since ? new Date(t.since + 19_800_000).toISOString().slice(0, 16).replace('T', ' ') : 'later'}: changes before it are not known, today's settings with the known changes undone were used`;
    }
    if (!value) { errors.push(`account ${w.account} ${w.day}: the settings are not kept`); done++; continue; }
    // Saved meanwhile (a run picked up again after a stop, or another run): reused, not run again. A run asked to replay
    // from the start reuses only what it saved itself (picked up again after a stop).
    const have = (await planOf([w.day], [w.account], new Map([[w.account, hash]]), now()))[0];
    if (have?.state === 'fresh' && (!run.fresh || (have.replayedAt ?? 0) >= run.requestedAt)) { done++; continue; }
    let a = await replay({ account: w.account, day: w.day, value, now: now() });
    if (!a.ok && passingFailure(a.error) && !stopping) {
      await new Promise((r) => setTimeout(r, pauseMs));
      a = await replay({ account: w.account, day: w.day, value, now: now() });
    }
    if (!a.ok) { errors.push(`account ${w.account} ${w.day}: ${a.error}`); done++; continue; }
    await saveReplayDay({
      account: w.account, day: w.day, settingsHash: hash, own, runId: run.id, book: a.book, settingsAt, replayedAt: now(),
      note: [...a.notes, extra].filter(Boolean).join('; '), engine: ENGINE, skips: a.skips ?? null,
    }, a.trades);
    done++;
  }
  await runProgress(run.id, done, null);
  await finishRun(run.id, errors.length ? `${errors.length} of ${run.work.length} account-days failed: ${errors.slice(0, 3).join('; ')}` : null, now());
}

/** How often the worker looks for a series day to fill; after a failed fill, the longer wait, so a day too slow to fill
 *  is not read again and again. */
export const SERIES_EVERY_MS = 5 * 60_000;
export const SERIES_RETRY_MS = 10 * 60_000;
let seriesPausedUntil = 0;
/** The replay's daily series kept up to date (engine/series.ts); a failure is logged and tried again after a pause. */
export async function keepSeries(t = Date.now(), fill = fillSeries): Promise<'filled' | 'nothing' | 'paused' | 'failed'> {
  if (t < seriesPausedUntil) return 'paused';
  seriesPausedUntil = t + SERIES_EVERY_MS;
  try {
    await replaySchema();
    const done = await fill(t);
    if (done.length) console.log(JSON.stringify({ msg: 'series filled', days: done.map((d) => `${d.kind} ${d.day} ${d.rows}`) }));
    return done.length ? 'filled' : 'nothing';
  } catch (e) {
    seriesPausedUntil = t + SERIES_RETRY_MS;
    console.error(JSON.stringify({ msg: 'series fill error', error: e instanceof Error ? e.message : String(e) }));
    return 'failed';
  }
}

/** The day just over, with its own settings, once, after the close. */
export async function nightly(t = Date.now()): Promise<boolean> {
  const { day, min } = istParts(t);
  if (min < NIGHTLY_AT || await nightlyAsked(day)) return false;
  const acc = (await rows<{ id: string }>('SELECT id FROM broker_accounts WHERE active ORDER BY id')).map((r) => Number(r.id));
  if (!acc.length) return false;
  const cells = await planOf([day], acc, null, t);
  const work = cells.filter((c) => c.state !== 'fresh').map((c) => ({ account: c.account, day: c.day }));
  const r = await askRun('nightly', 'then', day, day, acc, {}, work, cells.length - work.length, t);
  return 'run' in r && r.created;
}

async function main(): Promise<void> {
  const back = await requeueStale();
  console.log(JSON.stringify({ msg: 'replay worker up', engine: ENGINE, requeued: back }));
  let beat = 0, pruned = 0;
  for (;;) {
    if (stopping) break;
    const t = Date.now();
    try {
      if (t - beat >= BEAT_MS) { await workerSeen('waiting for a run', t); beat = t; }
      if (t - pruned >= PRUNE_MS) {
        pruned = t;
        const p = pruneDayCache();
        if (process.env.REPLAY_CACHE_DIR) console.log(JSON.stringify({ msg: 'day cache', files: p.files, mb: Math.round(p.bytes / 2 ** 20), removed: p.removed }));
      }
      await keepSeries(t);
      await nightly(t);
      const run = await takeRun(t);
      if (run) {
        console.log(JSON.stringify({ msg: 'run start', id: run.id, mode: run.mode, from: run.from, to: run.to, days: run.totalDays }));
        await doRun(run);
        beat = 0;
        console.log(JSON.stringify({ msg: 'run end', id: run.id }));
        continue;
      }
    } catch (e) {
      console.error(JSON.stringify({ msg: 'worker error', error: e instanceof Error ? e.message : String(e) }));
    }
    await new Promise((r) => setTimeout(r, IDLE_MS));
  }
  await closePool();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => { stopping = true; setTimeout(() => process.exit(0), 5_000).unref(); });
  void main();
}
