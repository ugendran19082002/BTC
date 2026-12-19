import type { BriefStatus, TradeStatus } from '@/types/trade';

/**
 * The phone's status, read light where the screen does not show the trades (owner, 19 Dec 2026).
 *
 * Every screen read every account's whole status every five seconds: 143 KB a time with 1,059 trades open, 71% of all the
 * phone downloaded, on P&L and History and More too. There it now reads each account's brief one (`?view=brief`) -- every
 * total, and a short line a trade -- and keeps the trades from the last whole reading.
 *
 * What works from the trades on every screen -- the bell's warnings, the toasts, the count -- still has them whole:
 *
 *   - a trade opened, gone, or saved since (a fill, a moved stop, an alarm) is seen in the brief, and that account is
 *     read whole at once, in the same reading;
 *   - and each account is read whole every `WHOLE_EVERY_MS` whatever happens, for the option prices the warnings use.
 *
 * So the list is never one the totals beside it do not belong to, and never missing what a warning needs.
 */
export const WHOLE_EVERY_MS = 30_000;

type Id = number | undefined;
type Line = { tradeId: string; position: number; alarm: string | null; updatedAt: number };
/** What a trade's own change shows in: the same from a whole status and from a brief one. */
const markOf = (open: readonly Line[]): string => open.map((t) => `${t.tradeId}|${t.position}|${t.updatedAt}|${t.alarm ?? ''}`).sort().join('\n');

/** One account's status reader: `light` is a screen that shows no trades. It keeps each account's last whole reading. */
export function phoneStatusReader(
  read: { whole: (id: Id) => Promise<TradeStatus>; brief: (id: Id) => Promise<BriefStatus> }, now: () => number = Date.now,
): (id: Id, light: boolean) => Promise<TradeStatus> {
  const kept = new Map<Id, { open: TradeStatus['open']; mark: string; at: number }>();
  const whole = async (id: Id): Promise<TradeStatus> => {
    const s = await read.whole(id);
    kept.set(id, { open: s.open, mark: markOf(s.open), at: now() });
    return s;
  };
  return async (id, light) => {
    const k = kept.get(id);
    if (!light || !k || now() - k.at >= WHOLE_EVERY_MS) return whole(id);
    const b = await read.brief(id);
    return markOf(b.open) === k.mark ? { ...b, open: k.open } : whole(id);
  };
}
