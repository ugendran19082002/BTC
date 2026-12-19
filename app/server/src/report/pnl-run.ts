import { Worker } from 'node:worker_threads';
import { pnlDays as daysHere, pnlStats as statsHere, recentMoney as moneyHere, type PnlAsk, type PnlStats, type StrategyMoney } from './pnl-work.js';
import type { DaysReport } from '../trading/pnl-history.js';
import type { PnlAnswer, PnlMessage, PnlWork } from './pnl-worker.js';

/**
 * Where the P&L days, the statistics and the strategies' money are worked (19 Dec 2026): in a thread of their own once
 * the server has asked for one (`usePnlThread`, from index.ts), and otherwise here -- a test, a script.
 *
 * They were the last reports worked on the thread that watches every open trade's stop. Ninety days had become 135,000
 * trades. Not the backtest's thread: a backtest of minutes would hold the P&L screen behind it. A thread that has never
 * answered and fails is given up on for a while and the report worked here, as it always was; one that has answered is
 * started afresh with the next question, and this one is told what went wrong. It never keeps the process alive.
 */
export const PNL_TIMEOUT_MS = 60_000;
const GIVE_UP_MS = 10 * 60_000;

let wanted = false;
let worker: Worker | null = null;
let proven = false;
let gaveUpAt = 0;
let seq = 0;
let fileGiven: URL | null = null;
let onTrouble: (message: string) => void = () => {};
const waiting = new Map<number, { done: (a: PnlAnswer) => void; fail: (e: Error) => void; timer: NodeJS.Timeout }>();

/** From now on the P&L reports are worked in their own thread. `trouble` hears of one that failed, stalled or would not start. */
export function usePnlThread(trouble?: (message: string) => void, file?: URL): void {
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
  // Beside this file, whichever the process runs: the built `.js`, or the `.ts` under tsx.
  const file = import.meta.url.endsWith('.ts') ? './pnl-worker.ts' : './pnl-worker.js';
  const w = new Worker(fileGiven ?? new URL(file, import.meta.url), { name: 'pnl-reports', resourceLimits: { maxOldGenerationSizeMb: 768 } });
  w.unref();
  w.on('message', (a: PnlAnswer) => {
    proven = true;
    const x = waiting.get(a.id);
    if (!x) return;
    clearTimeout(x.timer); waiting.delete(a.id);
    x.done(a);
  });
  w.on('error', (e) => { if (worker === w) { onTrouble(`the P&L thread failed: ${e.message}`); drop(`The P&L thread failed: ${e.message}`); } });
  w.on('exit', (code) => { if (worker === w) drop(`The P&L thread stopped (code ${code}).`); });
  worker = w;
  return w;
}

function ask(m: PnlWork | { kind: 'close' }, timeoutMs: number): Promise<PnlAnswer> {
  return new Promise((done, fail) => {
    const id = ++seq;
    const w = thread();
    const timer = setTimeout(() => {
      waiting.delete(id);
      fail(new Error('The report took too long and was stopped.'));
      if (worker === w) { onTrouble('a P&L report ran past its time; its thread was stopped'); drop('The P&L thread was stopped.'); }
    }, timeoutMs);
    timer.unref();
    waiting.set(id, { done, fail, timer });
    w.postMessage({ id, ...m } satisfies PnlMessage);
  });
}

async function worked<T>(m: PnlWork, here: () => Promise<T>): Promise<T> {
  if (!wanted || Date.now() - gaveUpAt < GIVE_UP_MS) return here();
  let a: PnlAnswer;
  try {
    a = await ask(m, PNL_TIMEOUT_MS);
  } catch (e) {
    if (proven) throw e;
    gaveUpAt = Date.now();
    onTrouble(`no P&L thread could be started, so its reports are worked in the desk's own for now: ${(e as Error).message}`);
    return here();
  }
  if (!a.ok) throw new Error(a.error);
  return a.result as T;
}

/** Every trading day in the range, with the running total. */
export const pnlDays = (a: PnlAsk): Promise<DaysReport & { truncated: boolean }> => worked({ kind: 'days', ask: a }, () => daysHere(a));
/** How the closed trades did in the range. */
export const pnlStats = (a: PnlAsk): Promise<PnlStats> => worked({ kind: 'stats', ask: a }, () => statsHere(a));
/** Each strategy's money today and over the last seven days. */
export const recentMoney = (o: { now: number; dayFrom: number; spot: number | null }): Promise<StrategyMoney> => worked({ kind: 'money', ask: o }, () => moneyHere(o));

/**
 * The last ninety days read ahead of the first screen to ask -- the week first, which the strategies screen waits on.
 * Only ever in the thread: with none it does nothing.
 */
export async function warmPnl(o: { now: number; dayFrom: number; from: string; to: string }): Promise<void> {
  if (!wanted || Date.now() - gaveUpAt < GIVE_UP_MS) return;
  await recentMoney({ now: o.now, dayFrom: o.dayFrom, spot: null });
  await pnlDays({ from: o.from, to: o.to, account: null, spot: null, strategies: null, methods: null, tfs: null });
}

/** Stop the thread, closing its connections first: for a test. */
export async function stopPnlThread(): Promise<void> {
  if (worker) { await ask({ kind: 'close' }, 5_000).catch(() => {}); drop('The P&L thread was stopped.'); }
  wanted = false; proven = false; gaveUpAt = 0; fileGiven = null; onTrouble = () => {};
}
