import { Worker } from 'node:worker_threads';
import { clearSignalBacktestCache as clearHere, signalBacktestHere, type Ask, type SignalBacktest } from './signal-backtest.js';
import { clearOptionReplayCache, optionReplay as optionReplayHere, type OptionReplay, type OptionReplayAsk } from './option-replay.js';
import { clearMarketReportCache, marketBreakdown as marketBreakdownHere, marketReport as marketReportHere, type MarketBreakdownAsk, type MarketReportAsk } from './market-report.js';
import type { BacktestAnswer, BacktestAsk } from './backtest-worker.js';

/**
 * Where a signal backtest is worked out: in a thread of its own once the server has asked for one
 * (`useBacktestThread`, from index.ts), and otherwise here -- a test, a script, a tool.
 *
 * The thread is started at the first backtest and kept: its cache of days already worked is what makes the second
 * one quick. It never keeps the process alive. A backtest that fails there is an answer in words to whoever asked;
 * a thread that will not start at all is given up on for a while and the backtest is worked here instead, as it
 * always was -- slower for the rest of the desk, but an answer.
 */

/** A backtest that has not answered in this long is given up on, and its thread with it. */
export const BACKTEST_TIMEOUT_MS = 120_000;
/** What the thread is asked to work: a backtest (the methods' record and their daily pick), the option replay, or the market report and one day of it. */
type Work = { kind: 'run'; ask: Ask } | { kind: 'option-replay'; ask: OptionReplayAsk }
  | { kind: 'market-report'; ask: MarketReportAsk } | { kind: 'market-breakdown'; ask: MarketBreakdownAsk };
/** After a thread fails to start, none is tried again for this long. */
const GIVE_UP_MS = 10 * 60_000;

let wanted = false;
let worker: Worker | null = null;
let gaveUpAt = 0;
/** Whether a thread has ever answered: one that never has, and fails, could not be started here at all. */
let proven = false;
let seq = 0;
const waiting = new Map<number, { done: (a: BacktestAnswer) => void; fail: (e: Error) => void; timer: NodeJS.Timeout }>();
let onTrouble: (message: string) => void = () => {};
/** The thread's own file, where a test names another; null is the one beside this. */
let fileGiven: URL | null = null;

/** From now on backtests are worked in their own thread. `trouble` hears of a thread that died or would not start. */
export function useBacktestThread(trouble?: (message: string) => void, file?: URL): void {
  wanted = true;
  if (trouble) onTrouble = trouble;
  fileGiven = file ?? null;
}

function drop(why: string): void {
  const w = worker;
  worker = null;
  for (const [id, x] of waiting) { clearTimeout(x.timer); waiting.delete(id); x.fail(new Error(why)); }
  if (w) void w.terminate().catch(() => {});
}

function thread(): Worker {
  if (worker) return worker;
  // The same file as this one's sibling, whichever of the two the process runs: the built `.js`, or the `.ts` under tsx.
  const file = import.meta.url.endsWith('.ts') ? './backtest-worker.ts' : './backtest-worker.js';
  const w = new Worker(fileGiven ?? new URL(file, import.meta.url), { name: 'signal-backtest', resourceLimits: { maxOldGenerationSizeMb: 1_024 } });
  w.unref();
  w.on('message', (a: BacktestAnswer) => {
    proven = true;
    const x = waiting.get(a.id);
    if (!x) return;
    clearTimeout(x.timer); waiting.delete(a.id);
    x.done(a);
  });
  w.on('error', (e) => { if (worker === w) { onTrouble(`the backtest thread failed: ${e.message}`); drop(`The backtest thread failed: ${e.message}`); } });
  w.on('exit', (code) => { if (worker === w) { if (code !== 0) onTrouble(`the backtest thread stopped (code ${code})`); drop('The backtest thread stopped before it answered.'); } });
  worker = w;
  return w;
}

function ask(m: Work | { kind: 'warm'; from: string; to: string; now: number } | { kind: 'clear' } | { kind: 'close' }, timeoutMs = BACKTEST_TIMEOUT_MS): Promise<BacktestAnswer> {
  return new Promise((done, fail) => {
    const id = ++seq;
    const w = thread();
    const timer = setTimeout(() => {
      waiting.delete(id);
      fail(new Error('The backtest took too long and was stopped.'));
      // Whatever it was doing, it is still doing it: a new thread for the next one.
      if (worker === w) { onTrouble('a backtest ran past its time; its thread was stopped'); drop('The backtest thread was stopped.'); }
    }, timeoutMs);
    timer.unref();
    waiting.set(id, { done, fail, timer });
    w.postMessage({ id, ...m } satisfies BacktestAsk);
  });
}

/**
 * The same question asked again while it is being worked -- a second tab, the screen's own poll landing on a long
 * run -- shares the answer being worked rather than waiting in line behind it for a second, identical one (18 Oct 2026:
 * a portfolio is several backtests' work, and the thread works one at a time). Asked as the same, `now` apart.
 */
const asking = new Map<string, Promise<unknown>>();
function worked<T>(m: Work, here: () => Promise<T>, timeoutMs = BACKTEST_TIMEOUT_MS): Promise<T> {
  const key = JSON.stringify(m, (k, v) => (k === 'now' ? undefined : v));
  const held = asking.get(key);
  if (held) return held as Promise<T>;
  const run = workedNow(m, here, timeoutMs).finally(() => { if (asking.get(key) === run) asking.delete(key); });
  asking.set(key, run);
  return run;
}

/** In its thread where there is one, here where there is not. */
async function workedNow<T>(m: Work, here: () => Promise<T>, timeoutMs = BACKTEST_TIMEOUT_MS): Promise<T> {
  if (!wanted || Date.now() - gaveUpAt < GIVE_UP_MS) return here();
  let a: BacktestAnswer;
  try {
    a = await ask(m, timeoutMs);
  } catch (e) {
    // No thread has ever answered: it cannot be started here. Work it in this one, and do not try again for a while.
    if (!proven) {
      gaveUpAt = Date.now();
      onTrouble(`no backtest thread could be started, so backtests are worked in the desk's own for now: ${(e as Error).message}`);
      return here();
    }
    throw e;
  }
  if (!a.ok) throw new Error(a.error);
  return a.result as T;
}

/** One backtest. */
export const signalBacktest = (o: Ask): Promise<SignalBacktest> => worked({ kind: 'run', ask: o }, () => signalBacktestHere(o));

/** The desk's own trades, their exits worked again under other rules beside what they did (`optionReplay`). */
export const optionReplay = (o: OptionReplayAsk): Promise<OptionReplay> =>
  // Every signal is a board read for each fill as well: twice a backtest's time, the first time a month is asked.
  worked({ kind: 'option-replay', ask: o }, () => optionReplayHere(o), BACKTEST_TIMEOUT_MS * (o.source === 'signals' ? 2 : 1));

/**
 * The market report and one day of it (19 Nov 2026). Worked in the desk's own thread they held it for up to 1.5 s at a
 * time -- every stall of 0.3-1.5 s in the minute log that night ended as a `/api/market-report` answered -- while that
 * thread watches every open trade's stop. Its caches of days read now live in the backtest thread, beside the backtest's.
 */
export const marketReport = (o: MarketReportAsk): Promise<Awaited<ReturnType<typeof marketReportHere>>> =>
  worked({ kind: 'market-report', ask: o }, () => marketReportHere(o));
export const marketBreakdown = (o: MarketBreakdownAsk): Promise<Awaited<ReturnType<typeof marketBreakdownHere>>> =>
  worked({ kind: 'market-breakdown', ask: o }, () => marketBreakdownHere(o));

/**
 * Fill the report caches in the backtest thread, ahead of the first screen (`warmOptionReplayDays`, the market report's
 * days): their days are read cold after every start otherwise. Only ever in the thread -- never worked in the desk's own,
 * which is what this is for; with no thread it does nothing. Resolves with the number of days read.
 */
export async function warmReportCaches(from: string, to: string): Promise<number> {
  if (!wanted || Date.now() - gaveUpAt < GIVE_UP_MS) return 0;
  const a = await ask({ kind: 'warm', from, to, now: Date.now() }, BACKTEST_TIMEOUT_MS * 3);
  if (!a.ok) throw new Error(a.error);
  return (a.result as { days: number }).days;
}

export async function clearSignalBacktestCache(): Promise<void> {
  clearHere();
  clearOptionReplayCache();
  clearMarketReportCache();
  if (worker) await ask({ kind: 'clear' }, 5_000).catch(() => {});
}

/** Stop the thread, closing its connections first: for a process shutting down, and for a test. */
export async function stopBacktestThread(): Promise<void> {
  if (worker) {
    await ask({ kind: 'close' }, 5_000).catch(() => {});
    drop('The backtest thread was stopped.');
  }
  wanted = false; proven = false; gaveUpAt = 0; fileGiven = null;
}
