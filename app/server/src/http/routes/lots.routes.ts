import type { FastifyInstance } from 'fastify';
import { USDINR } from '../../domain/score.js';
import { realLotDays, replayLotDays } from '../../report/lot-days.js';
import { settingsNow } from '../../replay/plan.js';
import { istDate } from '../../strategy/schedule.js';
import { weekdayLotsAt } from '../../strategy/weekday-lots.js';
import { spotNow } from '../../trading/burst-sell.js';
import { fundsRequiredPerContract } from '../../trading/margin.js';
import { deskOpen, tradingServices, type TradingService } from '../../trading/service.js';
import { refuse } from '../refuse.js';

/**
 * The Lots menu (owner, 21 Dec 2026): what each account has now -- the wallet, the margin in use, what is free, what is
 * open, one lot's margin at each option price -- and its session days at one lot a sale (`report/lot-days.ts`), from the
 * real trades or the saved replays. The screen does the sums for the lots being thought of. Read-only: it changes nothing.
 */
const RANGES = [30, 60, 90] as const;
const shift = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** One account as it stands: Delta's own wallet, and the strategies' sales open on it. */
async function accountNow(svc: TradingService, spot: number | null, now: number) {
  const [wallet, open, own] = await Promise.all([svc.walletForDisplay(now).catch(() => null), svc.openTrades(), svc.strategyLots()]);
  const held = open.filter((t) => t.state.position < 0 && t.plan.origin !== 'burst' && t.plan.origin !== 'burst-sell');
  const lots = held.reduce((n, t) => n - t.state.position, 0);
  const lev = svc.leveragePriceSetting;
  const at = (leverage: number, premium: number) => (spot && spot > 0 ? fundsRequiredPerContract({ spot, premium, leverage }) : null);
  const steps = lev.on ? [...[...lev.rows].sort((a, b) => a.from - b.from).map((r) => ({ from: r.from as number | null, leverage: r.leverage }))] : [];
  return {
    id: svc.accountId!,
    wallet: wallet ? { totalUsd: wallet.balance, freeUsd: wallet.available, usedUsd: Math.max(0, wallet.balance - wallet.available) } : null,
    open: { sales: held.length, lots },
    /** The lots a new sale takes today: the weekday lots' where they are on, else the strategies' own. */
    lotsNow: weekdayLotsAt(svc.weekdayLotsSetting, now)?.lots ?? own,
    /** One lot's margin by the option's price, the cheapest first (`from` null: under every row). */
    perLot: [{ from: null as number | null, leverage: lev.on ? lev.below : 200 }, ...steps].map((s) => ({ ...s, usd: at(s.leverage, s.from ?? 0) })),
  };
}

export function registerLotsRoutes(app: FastifyInstance): void {
  app.get('/api/lots', async (req, reply) => {
    const q = (req.query ?? {}) as { days?: unknown; source?: unknown };
    const days = q.days === undefined ? 30 : Number(q.days);
    const source = q.source === undefined ? 'real' : q.source;
    if (!(RANGES as readonly number[]).includes(days)) return refuse(reply, 400, { error: `Days is one of ${RANGES.join(', ')}.` });
    if (source !== 'real' && source !== 'replay') return refuse(reply, 400, { error: 'Source is real or replay.' });
    const now = Date.now();
    const to = istDate(now), from = shift(to, -(days - 1));
    const list = Array.from({ length: days }, (_, i) => shift(from, i));
    const desks = tradingServices().filter((d) => d.accountId !== null && deskOpen(d.accountId));
    const ids = desks.map((d) => d.accountId!);
    const spot = await spotNow(now).catch(() => null);
    const byAccount = source === 'real' ? await realLotDays(list, ids, now)
      : await replayLotDays(list, ids, await settingsNow(ids), (id) => desks.find((d) => d.accountId === id)!.leveragePriceSetting, now);
    const accounts = await Promise.all(desks.map(async (d) => ({ ...await accountNow(d, spot, now), days: byAccount.get(d.accountId!) ?? [] })));
    return { at: now, usdInr: USDINR, spot, source, from, to, days, accounts };
  });
}
