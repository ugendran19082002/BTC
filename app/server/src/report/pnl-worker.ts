import { parentPort } from 'node:worker_threads';
import { closePool } from '../db/pool.js';
import { pnlDays, pnlStats, recentMoney, type PnlAsk } from './pnl-work.js';

/**
 * The P&L reports' own thread (19 Dec 2026), asked by `pnl-run.ts`. It reads the journal through a pool of its own and
 * keeps the days it has read (`trades-range.ts`). One question at a time, in the order asked: two at once over the same
 * cold days would each read them.
 */
export type PnlWork = { kind: 'days'; ask: PnlAsk } | { kind: 'stats'; ask: PnlAsk } | { kind: 'money'; ask: { now: number; dayFrom: number; spot: number | null } };
export type PnlMessage = { id: number } & (PnlWork | { kind: 'close' });
export type PnlAnswer = { id: number; ok: true; result?: unknown } | { id: number; ok: false; error: string };

export const workPnl = (m: PnlWork): Promise<unknown> => (m.kind === 'days' ? pnlDays(m.ask) : m.kind === 'stats' ? pnlStats(m.ask) : recentMoney(m.ask));

const port = parentPort;
if (port) {
  let last: Promise<unknown> = Promise.resolve();
  port.on('message', (m: PnlMessage) => {
    last = last.then(() => (m.kind === 'close' ? closePool() : workPnl(m))).then(
      (result) => port.postMessage({ id: m.id, ok: true, result: result ?? null } satisfies PnlAnswer),
      (e) => port.postMessage({ id: m.id, ok: false, error: e instanceof Error ? e.message : String(e) } satisfies PnlAnswer),
    );
  });
}
