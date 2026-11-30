import { AlertTriangle, ChevronRight } from 'lucide-react';
import { json } from '@/api/client';
import { getOrders, getStats } from '@/api/phone';
import { getDistanceDelta } from '@/api/desk';
import type { MtmReport } from '@/types/report';
import { usePoll } from '@/hooks/usePoll';
import { usePersisted } from '@/hooks/usePersisted';
import type { Trade } from '@/types/trade';
import { clock, contractLabel, pct, price, size } from '@/lib/format';
import { isRunning, isWaiting } from '@/lib/trade-events';
import { lossBudget, positionRisk } from '@/lib/position-risk';
import { phoneAlerts } from '@/lib/phone-alerts';
import { todayIst } from '@/lib/report';
import { cn } from '@/lib/utils';
import { usePhone } from '@/components/mobile/phone-context';
import { AreaChart, Bar, Empty, ListButton, Panel, Rupees, SidePill } from '@/components/mobile/parts';
import { orderStatusWord } from '@/components/mobile/order-status';
import { usePressure, usePressureWindow } from '@/components/mobile/usePressure';
import { usePriceMoves } from '@/components/mobile/usePriceMoves';
import { PressureStrip } from '@/components/mobile/PressureStrip';

/**
 * Home (6 Oct 2026): everything in one screen a person needs to know the desk is fine -- today's money, the
 * desk's health, the open positions, the margin, the last order -- each tapping through to its own screen.
 */
export function HomeScreen() {
  const p = usePhone();
  const s = p.status;
  const today = todayIst(p.now);
  const stats = usePoll(() => getStats(today, today, p.accountParam), 60_000, { deps: [today, p.accountParam] });
  const orders = usePoll(() => getOrders(today, today, p.accountParam), 30_000, { deps: [today, p.accountParam] });
  const mtm = usePoll(
    () => json<MtmReport>(p.accountParam === null ? '/api/report/mtm' : `/api/report/mtm?account=${p.accountParam}`),
    60_000, { deps: [p.accountParam] },
  );
  const alerts = phoneAlerts(s, p.glance, p.perp);
  // If everything closed now: the server prices open trades at the ask, with the charges to close (5 Nov 2026).
  const net = s ? (s.today?.netUsd ?? (s.realisedTodayUsd ?? 0) + (s.unrealisedPnlUsd ?? 0)) : null;
  const budget = s ? lossBudget(s) : null;
  const latest = orders.data?.trades.slice().sort((a, b) => b.openedAt - a.openedAt)[0] ?? null;
  const o = stats.data?.overall;
  const g = p.glance;
  const critical = alerts.filter((a) => a.level === 'red');
  const waitingN = (s?.open ?? []).filter(isWaiting).length;
  const running = (s?.open ?? []).filter(isRunning).length;
  const marginShare = s?.marginUsedUsd != null && s.walletUsd ? s.marginUsedUsd / s.walletUsd : null;
  const samples = mtm.data?.samples ?? [];
  // The 0.14 delta strike's distance from BTC and what the distance rule does with it (owner, 30 Nov 2026: "margin used,
  // available, delta distance of 0.14 now, user-friendly"). The distance is the market's; the rule is each account's own.
  const distance = usePoll(getDistanceDelta, 60_000, { deps: [p.accountParam] });
  // Four cards over today's P&L -- the two option tapes, the big-move read, BTC itself -- asked half as often as
  // their own screens ask. The window is the Pressure screen's: picked on either, it holds on both.
  const [pressureWindow, setPressureWindow] = usePressureWindow();
  const pressure = usePressure(30_000, pressureWindow);
  const priceMoves = usePriceMoves(30_000);
  // The positions by CE and PE, each with its count (owner, 29 Oct 2026: "on Home, in Positions, a small tab -- the CE
  // count, the PE count, phone friendly"). Remembered on the phone; a side with none left falls back to All.
  const [sidePick, setSidePick] = usePersisted<Side>('m-home-positions-side', 'all');
  const open = s?.open ?? [];
  const sideN: Record<Side, number> = { all: open.length, CE: open.filter((t) => t.optionSide === 'CE').length, PE: open.filter((t) => t.optionSide === 'PE').length };
  const side: Side = sidePick !== 'all' && sideN[sidePick] === 0 ? 'all' : sidePick;
  const listed = side === 'all' ? open : open.filter((t) => t.optionSide === side);

  return (
    <>
      <button
        type="button" onClick={() => p.go({ tab: 'more', sub: 'settings' })} aria-label="Desk status: open"
        // Two by two under 360px: four across left "Sched…", "Price f…" on a 320px phone.
        className="grid grid-cols-2 !gap-1.5 border-0 bg-transparent p-0 text-left font-[inherit] min-[360px]:grid-cols-4"
      >
        <Tile label="Trading" value={s ? (s.mode === 'live' ? 'LIVE' : 'PAPER') : '…'} tone={s?.mode === 'live' ? 'up' : 'dim'} />
        <Tile label="Scheduler" value={g ? (g.readings.schedulerOn ? 'ON' : 'OFF') : '…'} tone={g?.readings.schedulerOn ? 'up' : 'dim'} />
        <Tile label="Price feed" value={g ? (g.boardAgeMs === null ? '—' : g.boardAgeMs < 2_000 ? 'live' : `${Math.round(g.boardAgeMs / 1000)}s`) : '…'} tone={!g || g.boardAgeMs === null || g.boardAgeMs >= 15_000 ? 'warn' : 'up'} />
        <Tile label="API usage" value={g ? `${Math.round(g.readings.delta.usedPct)}%` : '…'} tone={g && g.readings.delta.usedPct >= 80 ? 'warn' : undefined} />
      </button>
      {/*
        One line, and only for what cannot wait (owner, 6 Oct 2026): the desk down, a position with no stop, a price
        through its stop, liquidation near. The warnings that can wait -- a slow pass, a wide spread -- are behind
        the bell, which wears a dot; said here too they filled Home with the same sentence twice.
      */}
      {critical.length > 0 && (
        <button
          type="button" onClick={() => p.go({ tab: 'more', sub: 'alerts' })}
          className="flex w-full items-center gap-2.5 rounded-lg border border-[var(--down)] bg-[var(--down-bg)] px-3 py-2.5 text-left font-[inherit] text-[var(--down-text)]"
        >
          <AlertTriangle className="h-5 w-5 shrink-0" aria-hidden="true" />
          {/* Two lines before it is cut: the line that cannot wait was losing its reason to the ellipsis. */}
          <span className="line-clamp-2 min-w-0 flex-1 text-[13.5px] leading-snug">
            {critical[0]!.title}{critical[0]!.detail ? ` · ${critical[0]!.detail}` : ''}{critical.length > 1 ? ` · +${critical.length - 1} more` : ''}
          </span>
          <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0" />
        </button>
      )}

      <PressureStrip
        pressure={pressure} window={pressureWindow} onWindow={setPressureWindow} price={priceMoves} perp={p.perp}
        onOpen={() => p.go({ tab: 'more', sub: 'pressure' })} onOpenPrice={() => p.go({ tab: 'more', sub: 'price' })}
      />

      <Panel>
        <button type="button" onClick={() => p.go({ tab: 'pnl' })} aria-label="Today's P&L: open the P&L" className="flex w-full items-start justify-between gap-3 border-0 bg-transparent p-0 text-left font-[inherit] text-foreground">
          <span className="min-w-0">
            <span className="block text-[13px] text-muted-foreground">Today's P&amp;L</span>
            {s ? <Rupees usd={net} signed size="xl" /> : <span className="text-[28px] text-muted-foreground">…</span>}
            <span className="block text-[11.5px] text-muted-foreground">if all closed now</span>
          </span>
          <span className="grid shrink-0 grid-cols-2 gap-x-4 text-right">
            <span className="text-[11.5px] text-muted-foreground">Trades</span>
            <span className="text-[11.5px] text-muted-foreground">Win rate</span>
            <span className="text-[16px] font-semibold tabular-nums">{o ? o.trades : '…'}</span>
            <span className="text-[16px] font-semibold tabular-nums">{o?.winRate != null ? pct(o.winRate, 0) : '—'}</span>
          </span>
        </button>
        {samples.length >= 2 ? (
          <div className="mt-2">
            <AreaChart values={samples.map((x) => x.netUsd)} label="Today's P&L, minute by minute" height={88} />
            <div className="mt-1 flex justify-between text-[11px] tabular-nums text-[var(--time)]">
              <span>{clock(samples[0]!.at)}</span><span>{clock(samples[samples.length - 1]!.at)}</span>
            </div>
          </div>
        ) : null}
        {budget && (
          <div className="mt-2.5">
            <div className="mb-1 flex justify-between text-[12px] text-muted-foreground"><span>Daily loss limit</span><span>{pct(1 - budget.usedPct, 0)} left</span></div>
            <Bar value={budget.usedPct} tone={budget.usedPct >= 0.8 ? 'down' : budget.usedPct >= 0.5 ? 'warn' : 'up'} label="Daily loss limit used" />
          </div>
        )}
        {/* Switched off, it says nothing here (owner, 22 Nov 2026: "remove the daily loss limit Off line"); the P&L screen still says Off. */}
      </Panel>

      {/* Under Today's P&L: Margin used and Available, then the positions (owner, 20 Nov 2026). */}
      <div className="grid grid-cols-2 gap-3">
        <button type="button" onClick={() => p.go({ tab: 'more', sub: 'account' })} className="rounded-lg border border-border bg-background px-3.5 py-3 text-left font-[inherit] text-foreground">
          <span className="block text-[12px] text-muted-foreground">Margin used</span>
          <span className="block text-[18px] font-semibold tabular-nums">{marginShare !== null ? pct(marginShare, 0) : '—'}</span>
          {marginShare !== null && <span className="mt-1.5 block"><Bar value={marginShare} tone={marginShare >= 0.9 ? 'down' : marginShare >= 0.7 ? 'warn' : 'up'} label="Margin used" /></span>}
        </button>
        <button type="button" onClick={() => p.go({ tab: 'more', sub: 'account' })} className="rounded-lg border border-border bg-background px-3.5 py-3 text-left font-[inherit] text-foreground">
          <span className="block text-[12px] text-muted-foreground">Available</span>
          {s?.balanceUsd != null ? <Rupees usd={s.balanceUsd} size="md" /> : <span className="block text-[18px] font-semibold">—</span>}
        </button>
        {distance.data?.reading && <DistanceTile d={distance.data} oneAccount={p.accountParam !== null} />}
      </div>

      <Panel title={s ? `Positions · ${running} running${waitingN ? ` · ${waitingN} waiting` : ''}` : 'Positions'} right={s && s.open.length > 0 ? <button type="button" onClick={() => p.go({ tab: 'positions' })} className="-my-[13px] inline-flex min-h-[44px] min-w-[44px] items-center justify-end border-0 bg-transparent p-0 font-[inherit] text-[12.5px] text-[var(--accent)]">Risk →</button> : undefined}>
        {s && s.open.length > 0 && <SideTabs n={sideN} value={side} onChange={setSidePick} />}
        {!s ? <Empty>Reading positions…</Empty> : s.open.length === 0 ? <Empty>No open positions, no order waiting.</Empty> : (
          <ul className="m-0 list-none divide-y divide-[var(--line-soft)] p-0" aria-label="Open positions">
            {/* Running first; an order still waiting to fill after them, in amber, with where it rests. */}
            {[...listed].sort((a, b) => Number(isWaiting(a)) - Number(isWaiting(b))).map((t) => {
              const r = positionRisk(t, { alarms: s.alarms, perpMark: p.perp });
              if (isWaiting(t)) {
                const limit = t.plan?.entry.limitPrice ?? null;
                return (
                  <li key={`${t.account?.id ?? ''}-${t.tradeId}`}>
                    <ListButton onClick={() => p.openTrade(t.tradeId)} label={`${contractLabel(t.symbol)}, waiting to fill: open the order`}>
                      <span className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate text-[15px] font-semibold">{contractLabel(t.symbol)}</span>
                          <SidePill long={r.long} />
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5 rounded bg-[var(--warn-bg)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--warn)]">
                          <span aria-hidden="true" className="m-breathe h-2 w-2 rounded-full bg-[var(--warn)]" /> WAITING
                        </span>
                      </span>
                      <span className="block text-[12px] tabular-nums text-muted-foreground">
                        × {size(t.requestedSize)} · {limit !== null ? `resting at ${price(limit)}` : 'at market'}{t.account && p.shown === 'all' ? ` · ${t.account.name}` : ''}
                      </span>
                    </ListButton>
                  </li>
                );
              }
              return (
                <li key={`${t.account?.id ?? ''}-${t.tradeId}`}>
                  <ListButton onClick={() => p.openTrade(t.tradeId)} label={`${contractLabel(t.symbol)} ${r.long ? 'buy' : 'sell'}: open the trade`}>
                    <span className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-[15px] font-semibold">{contractLabel(t.symbol)}</span>
                        <SidePill long={r.long} />
                        {r.problems.length > 0 && <AlertTriangle aria-label="has a problem" className="h-4 w-4 text-[var(--down)]" />}
                      </span>
                      <Rupees usd={t.live?.netIfClosedUsd ?? t.live?.unrealisedPnl ?? null} signed size="sm" />
                    </span>
                    <span className="block text-[12px] text-muted-foreground">
                      {r.stop?.pct != null && Number.isFinite(r.stop.points) ? `SL ${pct(r.stop.pct, 0)} away` : r.perp?.stop ? 'SL on the perp' : 'no stop'}
                      {r.target?.pct != null && Number.isFinite(r.target.points) ? ` · TGT ${pct(r.target.pct, 0)} to go` : ''}
                      {t.account && p.shown === 'all' ? ` · ${t.account.name}` : ''}
                    </span>
                  </ListButton>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>

      <Panel title="Latest order" right={<button type="button" onClick={() => p.go({ tab: 'orders' })} className="-my-[13px] inline-flex min-h-[44px] min-w-[44px] items-center justify-end border-0 bg-transparent p-0 font-[inherit] text-[12.5px] text-[var(--accent)]">All →</button>}>
        {!latest ? <Empty>{orders.data ? 'No order today.' : 'Reading orders…'}</Empty> : (
          <ListButton onClick={() => p.openTrade(latest.tradeId)} label="Open the latest order">
            <span className="flex items-center justify-between gap-2">
              <span className="truncate text-[14px] font-semibold">
                <span className={latest.plan?.action === 'buy' ? 'text-[var(--buy)]' : 'text-[var(--down)]'}>{latest.plan?.action === 'buy' ? 'BUY' : 'SELL'}</span> {contractLabel(latest.symbol)} × {size(latest.requestedSize)}
              </span>
              {orderStatusWord(latest)}
            </span>
            <span className="block truncate text-[12px] text-muted-foreground">{clock(latest.openedAt)} · {latest.outcome}</span>
          </ListButton>
        )}
      </Panel>
    </>
  );
}

type Side = 'all' | Trade['optionSide'];
const SIDES: { key: Side; label: string }[] = [{ key: 'all', label: 'All' }, { key: 'CE', label: 'CE' }, { key: 'PE', label: 'PE' }];

/**
 * All, CE and PE over the positions, each its count over its word, three equal tiles a thumb's height -- the
 * Strategies screen's tabs, smaller. Counted over everything open: positions and orders waiting to fill. A side with
 * none is shown, dimmed, and cannot be chosen.
 */
function SideTabs({ n, value, onChange }: { n: Record<Side, number>; value: Side; onChange: (s: Side) => void }) {
  return (
    <div role="group" aria-label="CE or PE" className="mb-1.5 grid grid-cols-3 gap-1.5">
      {SIDES.map((x) => {
        const on = value === x.key;
        return (
          <button
            key={x.key} type="button" aria-pressed={on} aria-label={`${x.label} ${n[x.key]}`} disabled={n[x.key] === 0 && x.key !== 'all'}
            onClick={() => onChange(x.key)}
            className={cn('flex h-11 min-w-0 items-center justify-center gap-1.5 rounded-lg border border-solid px-1 font-[inherit] disabled:opacity-40',
              on ? 'border-foreground/60 bg-muted' : 'border-border bg-transparent')}
          >
            <span className={cn('text-[16px] font-semibold tabular-nums', on ? 'text-foreground' : 'text-muted-foreground')}>{n[x.key]}</span>
            <span className={cn('truncate text-[12.5px]', on ? 'text-foreground' : 'text-muted-foreground')}>{x.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/** One of the four readings across the top of Home. */
function Tile({ label, value, tone }: { label: string; value: string; tone?: 'up' | 'warn' | 'dim' }) {
  return (
    <span className="min-w-0 rounded-lg border border-border bg-background px-2 py-2">
      <span className="block truncate text-[11px] text-muted-foreground">{label}</span>
      <span className={cn('block truncate text-[14px] font-semibold tabular-nums', tone === 'up' && 'text-[var(--up)]', tone === 'warn' && 'text-[var(--warn)]', tone === 'dim' && 'text-muted-foreground')}>{value}</span>
    </span>
  );
}

/**
 * The 0.14 delta strike's distance from BTC now, under Margin used and Available (owner, 30 Nov 2026): the per cent, the
 * points, an hour before, and the state -- green "Safe" while strikes are sold as usual, amber "Zone" / "Fall" while the
 * distance rule (on the account's own tab) moves them further out.
 */
export function DistanceTile({ d, oneAccount }: { d: { setting: import('@/api/desk').DistanceDeltaSetting; reading?: import('@/api/desk').DistanceReading }; oneAccount: boolean }) {
  const r = d.reading!;
  const s = d.setting;
  const danger = r.by !== null;
  const state = r.now === null ? 'No reading' : r.by === 'zone' ? `Zone → Δ ${r.delta!.toFixed(2)}` : r.by === 'fall' ? `Fall → Δ ${r.delta!.toFixed(2)}` : 'Safe';
  const tone = r.now === null ? 'var(--muted)' : danger ? 'var(--warn)' : 'var(--up)';
  const rule = !oneAccount ? 'rule: each account\'s own' : s.on ? (danger ? 'rule on · strikes moved out' : 'rule on · own delta') : `rule off${danger ? ' · would move out' : ''}`;
  return (
    <div className="col-span-2 rounded-lg border bg-background px-3.5 py-3" style={{ borderColor: `color-mix(in srgb, ${tone} 40%, transparent)` }} aria-label="0.14 delta distance from BTC">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-[12px] text-muted-foreground">{s.ref} Δ strike distance from BTC</span>
        <span className="rounded-full px-2 py-0.5 text-[12px] font-semibold" style={{ color: tone, background: `color-mix(in srgb, ${tone} 14%, transparent)` }}>{state}</span>
      </div>
      <div className="mt-0.5 flex items-baseline gap-2">
        <span className="text-[18px] font-semibold tabular-nums" style={{ color: tone }}>{r.now === null ? '—' : `${r.now.toFixed(2)}%`}</span>
        {r.pts !== null && <span className="text-[13px] tabular-nums text-foreground">{r.pts.toLocaleString('en-IN')} pts</span>}
        {r.hourAgo !== null && <span className="text-[12px] tabular-nums text-muted-foreground">1h ago {r.hourAgo.toFixed(2)}%</span>}
      </div>
      <span className="block text-[11.5px] text-muted-foreground">Danger zone {s.zoneLo.toFixed(2)}–{s.zoneHi.toFixed(2)}% · {rule}</span>
    </div>
  );
}
