import type { FastifyInstance } from 'fastify';
import { USDINR } from '../../domain/score.js';
import { replayLotDays } from '../../report/lot-days.js';
import { settingsNow } from '../../replay/plan.js';
import { istDate } from '../../strategy/schedule.js';
import { weekdayLotsAt } from '../../strategy/weekday-lots.js';
import { CLUSTER_LOTS_DEFAULT } from '../../strategy/cluster-lots.js';
import { spotNow } from '../../trading/burst-sell.js';
import { fundsRequiredPerContract } from '../../trading/margin.js';
import { deskOpen, tradingServices, type TradingService } from '../../trading/service.js';
import { refuse } from '../refuse.js';

/**
 * The Lots menu (owner, 21 Dec 2026): what each account has now -- the wallet, the margin in use, what is free, what is
 * open, one lot's margin at each option price -- and its session days at one lot a sale (`report/lot-days.ts`), from the
 * saved replays. The screen does the sums for the lots being thought of. Read-only: it changes nothing.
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
    /** The account's sell burst lots (22 Dec 2026): on or off, and the rule its days are also worked with. */
    burst: burstFor(svc),
    /** One lot's margin by the option's price, the cheapest first (`from` null: under every row). */
    perLot: [{ from: null as number | null, leverage: lev.on ? lev.below : 200 }, ...steps].map((s) => ({ ...s, usd: at(s.leverage, s.from ?? 0) })),
  };
}

/**
 * The rule an account's days are worked with as well: its own where it is on; else the tested one (11 in 2 min, 2 lots,
 * until 13:00, every day), so the screen can show what switching it on would hold. `madeWith`: what the replays were made
 * with -- its own, on.
 */
function burstFor(svc: TradingService) {
  const own = svc.clusterLotsSetting;
  const rule = own.on ? own : { ...CLUSTER_LOTS_DEFAULT, on: true };
  return { on: own.on, count: rule.count, minutes: rule.minutes, lots: rule.lots, until: rule.until, days: rule.days, pm: rule.pm ?? null, test: rule, madeWith: own.on ? own : null };
}

export function registerLotsRoutes(app: FastifyInstance): void {
  app.get('/api/lots', async (req, reply) => {
    const q = (req.query ?? {}) as { days?: unknown };
    const days = q.days === undefined ? 30 : Number(q.days);
    if (!(RANGES as readonly number[]).includes(days)) return refuse(reply, 400, { error: `Days is one of ${RANGES.join(', ')}.` });
    const now = Date.now();
    const to = istDate(now), from = shift(to, -(days - 1));
    const list = Array.from({ length: days }, (_, i) => shift(from, i));
    const desks = tradingServices().filter((d) => d.accountId !== null && deskOpen(d.accountId));
    const ids = desks.map((d) => d.accountId!);
    const spot = await spotNow(now).catch(() => null);
    const svcOf = (id: number) => desks.find((d) => d.accountId === id)!;
    // Every sale's margin at BTC now (22 Dec 2026), and each day worked with the account's burst rule as well.
    const byAccount = await replayLotDays(list, ids, await settingsNow(ids), (id) => svcOf(id).leveragePriceSetting, now, {
      spot, burstOf: (id) => { const b = burstFor(svcOf(id)); return { test: b.test, madeWith: b.madeWith }; },
    });
    const accounts = await Promise.all(desks.map(async (d) => {
      const { burst, ...a } = await accountNow(d, spot, now);
      const { test: _t, madeWith: _m, ...words } = burst;
      return { ...a, burst: words, days: byAccount.get(d.accountId!) ?? [] };
    }));
    return { at: now, usdInr: USDINR, spot, from, to, days, accounts };
  });
}
