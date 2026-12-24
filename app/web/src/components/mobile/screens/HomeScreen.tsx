import { Growing } from '@/components/ui/growing';
import { AlertTriangle, ChevronRight } from 'lucide-react';
import { json } from '@/api/client';
import { getLatestOrder, getStats } from '@/api/phone';
import { getBtcLevelDelta, getDistanceDelta, type BtcLevelDeltaSetting, type BtcLevelReading } from '@/api/desk';
import type { MtmReport } from '@/types/report';
import { usePoll } from '@/hooks/usePoll';
import { usePersisted } from '@/hooks/usePersisted';
import type { Trade } from '@/types/trade';
import { clock, contractFull, contractLabel, pct, price, size } from '@/lib/format';
import { isRunning, isWaiting } from '@/lib/trade-events';
import { lossBudget, positionRisk } from '@/lib/position-risk';
import { phoneAlerts } from '@/lib/phone-alerts';
import { todayIst } from '@/lib/report';
import { cn } from '@/lib/utils';
import { usePhone } from '@/components/mobile/phone-context';
import { AreaChart, Bar, ContractName, Empty, ListButton, Panel, Rupees, SidePill } from '@/components/mobile/parts';
import { orderStatusWord } from '@/components/mobile/order-status';
import { DISTANCE_REFS, useDistanceRef } from '@/components/mobile/distance-ref';
import { usePressure, usePressureWindow } from '@/components/mobile/usePressure';
import { usePriceMoves } from '@/components/mobile/usePriceMoves';
import { PressureStrip } from '@/components/mobile/PressureStrip';
import { MiniRail } from '@/components/mobile/MiniRail';
import { GuardStrip } from '@/components/mobile/GuardStrip';
import { DeltaTag } from '@/components/trade/DeltaTag';
import { LeverageTag } from '@/components/trade/LeverageTag';
import { LotsTag } from '@/components/trade/LotsTag';

/** When a position was sold: its first entry fill; null before one. */
const soldAt = (t: Trade): number | null => {
  const ts = t.fills.filter((f) => f.role === 'entry').map((f) => f.ts);
  return ts.length ? Math.min(...ts) : null;
};

/**
 * Home (6 Oct 2026): everything in one screen a person needs to know the desk is fine -- today's money, the
 * desk's health, the open positions, the margin, the last order -- each tapping through to its own screen.
 */
export function HomeScreen() {
  const p = usePhone();
  const s = p.status;
  const today = todayIst(p.now);
  const stats = usePoll(() => getStats(today, today, p.accountParam), 60_000, { deps: [today, p.accountParam] });
  const orders = usePoll(() => getLatestOrder(today, p.accountParam), 30_000, { deps: [today, p.accountParam] });
  const mtm = usePoll(
    () => json<MtmReport>(p.accountParam === null ? '/api/report/mtm' : `/api/report/mtm?account=${p.accountParam}`),
    60_000, { deps: [p.accountParam] },
  );
  const alerts = phoneAlerts(s, p.glance, p.perp);
  // If everything closed now: the server prices open trades at the ask, with the charges to close (5 Nov 2026).
  const net = s ? (s.today?.netUsd ?? (s.realisedTodayUsd ?? 0) + (s.unrealisedPnlUsd ?? 0)) : null;
  const budget = s ? lossBudget(s) : null;
  const latest = orders.data?.order ?? null;
  const o = stats.data?.overall;
  const g = p.glance;
  const critical = alerts.filter((a) => a.level === 'red');
  const waitingN = (s?.open ?? []).filter(isWaiting).length;
  const running = (s?.open ?? []).filter(isRunning).length;
  const marginShare = s?.marginUsedUsd != null && s.walletUsd ? s.marginUsedUsd / s.walletUsd : null;
  const samples = mtm.data?.samples ?? [];
  // The 0.14 delta strike's distance from BTC and what the distance rule does with it (owner, 30 Nov 2026: "margin used,
  // available, delta distance of 0.14 now, user-friendly"). The distance is the market's; the rule is each account's own.
  // Another delta's distance, to look at only (owner, 24 Dec 2026): chosen on the card, kept in this phone's browser.
  const [distanceRef, setDistanceRef] = useDistanceRef();
  const distance = usePoll(() => getDistanceDelta(distanceRef), 60_000, { deps: [p.accountParam, distanceRef] });
  // The BTC-level delta's line (owner, 13 Dec 2026: "31.1% below → row 25% → 0.11 morning / 0.09 afternoon, phone home, small,
  // user-friendly"), only while the rule is on (owner, 19 Dec 2026: "only when the BTC level is on, else hide it"): the chosen
  // account's, or with every account shown the first that has it on.
  const levelOf: (number | null)[] = p.accountParam !== null ? [p.accountParam] : p.trading.length ? p.trading.map((a) => a.id) : [null];
  const btcLevel = usePoll(
    async () => (await Promise.all(levelOf.map((id) => getBtcLevelDelta(id)))).find((x) => x.setting?.on) ?? null,
    60_000, { deps: [levelOf.join(',')] },
  );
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

      {/* Under Today's P&L: Margin used, Available and the 0.14 distance, one row of three (owner, 20 / 30 Nov 2026), then the positions.
          The distance a little wider since 7 Dec 2026, for its CE and PE rows. */}
      <div className="grid grid-cols-[1fr_1fr_1.25fr] gap-2">
        <button type="button" onClick={() => p.go({ tab: 'more', sub: 'account' })} className="min-w-0 rounded-lg border border-border bg-background px-3 py-3 text-left font-[inherit] text-foreground">
          <span className="block text-[12px] text-muted-foreground">Margin used</span>
          <span className="block text-[18px] font-semibold tabular-nums">{marginShare !== null ? pct(marginShare, 0) : '—'}</span>
          {marginShare !== null && <span className="mt-1.5 block"><Bar value={marginShare} tone={marginShare >= 0.9 ? 'down' : marginShare >= 0.7 ? 'warn' : 'up'} label="Margin used" /></span>}
        </button>
        <button type="button" onClick={() => p.go({ tab: 'more', sub: 'account' })} className="min-w-0 rounded-lg border border-border bg-background px-3 py-3 text-left font-[inherit] text-foreground">
          <span className="block text-[12px] text-muted-foreground">Available</span>
          {s?.balanceUsd != null ? <Rupees usd={s.balanceUsd} size="md" /> : <span className="block text-[18px] font-semibold">—</span>}
        </button>
        {distance.data?.reading && (
          <DistanceTile d={distance.data} oneAccount={p.accountParam !== null} refShown={distanceRef}
                        onRef={setDistanceRef} onOpen={() => p.go({ tab: 'more', sub: 'distance' })} />
        )}
      </div>
      {btcLevel.data?.reading && <BtcLevelTile setting={btcLevel.data.setting} r={btcLevel.data.reading} onOpen={() => p.go({ tab: 'more', sub: 'account' })} />}

      {/* The entry guards, one row over the positions (owner, 1 Dec 2026). */}
      <GuardStrip account={p.accountParam} />

      <Panel title={s ? `Positions · ${running} running${waitingN ? ` · ${waitingN} waiting` : ''}` : 'Positions'} right={s && s.open.length > 0 ? <button type="button" onClick={() => p.go({ tab: 'positions' })} className="-my-[13px] inline-flex min-h-[44px] min-w-[44px] items-center justify-end border-0 bg-transparent p-0 font-[inherit] text-[12.5px] text-[var(--accent)]">Risk →</button> : undefined}>
        {s && s.open.length > 0 && <SideTabs n={sideN} value={side} onChange={setSidePick} />}
        {!s ? <Empty>Reading positions…</Empty> : s.open.length === 0 ? <Empty>No open positions, no order waiting.</Empty> : (
          <ul className="m-0 list-none divide-y divide-[var(--line-soft)] p-0" aria-label="Open positions">
            {/* Running first; an order still waiting to fill after them, in amber, with where it rests. */}
            <Growing as="li" items={[...listed].sort((a, b) => Number(isWaiting(a)) - Number(isWaiting(b)))} resetKey={`${side}|${p.shown}`} render={(t) => {
              const r = positionRisk(t, { alarms: s.alarms, perpMark: p.perp });
              if (isWaiting(t)) {
                const limit = t.plan?.entry.limitPrice ?? null;
                return (
                  <li key={`${t.account?.id ?? ''}-${t.tradeId}`}>
                    <ListButton onClick={() => p.openTrade(t.tradeId)} label={`${contractFull(t.symbol)}, waiting to fill: open the order`}>
                      <span className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                          <ContractName symbol={t.symbol} />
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
                  <ListButton onClick={() => p.openTrade(t.tradeId)} label={`${contractFull(t.symbol)} ${r.long ? 'buy' : 'sell'}: open the trade`}>
                    {/* The contract whole on its own line (owner, 18 Dec 2026: "strike name full varala"), the money at its right;
                        the tags under it, wrapping, so a narrow phone never cuts the name. */}
                    <span className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                        <ContractName symbol={t.symbol} />
                        <SidePill long={r.long} />
                      </span>
                      <Rupees usd={t.live?.netIfClosedUsd ?? t.live?.unrealisedPnl ?? null} signed size="sm" />
                    </span>
                    <span className="mt-1 flex flex-wrap items-center gap-1.5">
                        {/* The delta it was sold at and the time it was sold (owner, 1 Dec 2026), as on the Positions card. */}
                        <DeltaTag delta={t.plan?.signal?.delta} approx={t.plan?.signal?.deltaApprox} />
                        {/* The leverage only where the line has room: a narrow phone keeps the contract whole (it is on the Positions card). */}
                        <LeverageTag leverage={t.plan?.leverage} long={r.long} />
                        {/* Its lots (22 Dec 2026): a 2-lot burst sale stands out among the ones. */}
                        <LotsTag lots={Math.abs(t.position) || t.requestedSize} />
                        {soldAt(t) !== null && <span className="shrink-0 rounded bg-muted px-1 py-px text-[11px] tabular-nums text-muted-foreground" aria-label={`sold at ${clock(soldAt(t))}`}>in {clock(soldAt(t))}</span>}
                        {/* The account, on the first line now the second is the rail; it gives way first on a narrow phone. */}
                        {t.account && p.shown === 'all' && <span className="rounded bg-muted px-1.5 py-px text-[11.5px] font-medium text-foreground">{t.account.name}</span>}
                        {r.problems.length > 0 && <AlertTriangle aria-label="has a problem" className="h-4 w-4 shrink-0 text-[var(--down)]" />}
                    </span>
                    {r.stop || r.target ? (
                      <MiniRail entry={t.entryAvgPrice} target={r.target?.level ?? null} stop={r.stop?.level ?? null} current={r.exitPx} nowLabel={r.long ? 'bid' : 'ask'} />
                    ) : (
                      <span className="block text-[12px] text-muted-foreground">{r.perp?.stop ? 'SL on the perp' : 'no stop'}{t.account && p.shown === 'all' ? ` · ${t.account.name}` : ''}</span>
                    )}
                  </ListButton>
                </li>
              );
            }} />
          </ul>
        )}
      </Panel>

      <Panel title="Latest order" right={<button type="button" onClick={() => p.go({ tab: 'more', sub: 'orders' })} className="-my-[13px] inline-flex min-h-[44px] min-w-[44px] items-center justify-end border-0 bg-transparent p-0 font-[inherit] text-[12.5px] text-[var(--accent)]">All →</button>}>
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
 * The 0.14 delta strike's distance from BTC now, beside Margin used and Available (owner, 30 Nov 2026: "one row, three
 * columns, distance simple"): the per cent, green "Safe" while strikes are sold as usual, amber "Zone" / "Fall" while the
 * distance rule moves them further out. The points, the hour before and the rule are in its title.
 *
 * Under it the call's and the put's own distance (owner, 7 Dec 2026: "CE distance, PE distance separately, mobile friendly"),
 * amber when that side is inside the danger zone. The big number stays the average, which is what the rule reads.
 */
export function DistanceTile({ d, oneAccount, refShown, onRef, onOpen }: {
  d: { setting: import('@/api/desk').DistanceDeltaSetting; reading?: import('@/api/desk').DistanceReading }; oneAccount: boolean;
  /** 24 Dec 2026: the delta picked in the card's corner (look only), the picker, and a tap opening Distance changes. */
  refShown?: number; onRef?: (v: number) => void; onOpen?: () => void;
}) {
  const r = d.reading!;
  const s = d.setting;
  const ref = r.ref ?? s.ref;
  // Another delta than the rule's own: its distance only -- the rule's Safe / Zone / Fall is about its own delta.
  const own = Math.abs(ref - s.ref) < 1e-9;
  const danger = own && r.by !== null;
  const state = r.now === null ? '—' : !own ? `Look only · rule on ${s.ref.toFixed(2)}` : r.by === 'zone' ? `Zone · Δ${r.delta!.toFixed(2)}` : r.by === 'fall' ? `Fall · Δ${r.delta!.toFixed(2)}` : 'Safe';
  const tone = r.now === null ? 'var(--muted)' : !own ? 'var(--accent)' : danger ? 'var(--warn)' : 'var(--up)';
  const rule = !oneAccount ? 'the rule is each account\'s own' : s.on ? 'rule on' : 'rule off';
  const sideText = (name: string, v: number | null | undefined, pts: number | null | undefined) =>
    `${name} ${v == null ? 'no reading' : `${v.toFixed(2)}% from BTC`}${pts != null ? `, ${pts.toLocaleString('en-IN')} pts` : ''}`;
  // Sides only from a server that sends them (7 Dec 2026 on).
  const sides = r.ce !== undefined || r.pe !== undefined
    ? ([['CE', r.ce ?? null, r.cePts ?? null], ['PE', r.pe ?? null, r.pePts ?? null]] as const) : null;
  const title = `${ref.toFixed(2)} delta strike ${r.now === null ? 'no reading' : `${r.now.toFixed(2)}% from BTC`}${r.pts !== null ? `, ${r.pts.toLocaleString('en-IN')} pts` : ''}${r.hourAgo !== null ? `, ${r.hourAgo.toFixed(2)}% an hour ago` : ''}${sides ? `; ${sides.map(([n, v, p]) => sideText(n, v, p)).join('; ')}` : ''}. ${own ? `Danger zone ${s.zoneLo.toFixed(2)}–${s.zoneHi.toFixed(2)}%; ${rule}.` : `Look only: the rule reads ${s.ref.toFixed(2)}.`}`;
  return (
    <div className="min-w-0 rounded-lg border bg-background px-3 py-3" style={{ borderColor: `color-mix(in srgb, ${tone} 40%, transparent)` }} title={title}>
      <span className="flex items-center justify-between gap-1">
        <span className="truncate text-[12px] text-muted-foreground">{onRef ? 'Δ distance' : `${ref.toFixed(2)} Δ distance`}</span>
        {onRef && (
          <select aria-label="Delta shown" value={(refShown ?? ref).toFixed(2)} onChange={(e) => onRef(Number(e.target.value))}
                  className="-my-1 h-7 shrink-0 cursor-pointer rounded-md border border-solid border-border bg-background px-1 font-[inherit] text-[12px] font-semibold tabular-nums text-foreground">
            {DISTANCE_REFS.map((v) => <option key={v} value={v.toFixed(2)}>{v.toFixed(2)}</option>)}
          </select>
        )}
      </span>
      <button type="button" onClick={onOpen} disabled={!onOpen} aria-label={`${ref.toFixed(2)} delta distance: ${title}${onOpen ? ' Opens Distance changes.' : ''}`}
              className="m-0 block w-full appearance-none border-0 bg-transparent p-0 text-left font-[inherit] text-foreground disabled:cursor-default">
      <span className="block text-[18px] font-semibold tabular-nums" style={{ color: tone }}>{r.now === null ? '—' : `${r.now.toFixed(2)}%`}</span>
      {sides && (
        <span className="mt-1 block space-y-0.5">
          {sides.map(([name, v]) => {
            const near = own && v !== null && v < s.zoneHi;
            return (
              <span key={name} data-side={name} className="flex items-baseline justify-between gap-1.5 text-[13px] leading-tight">
                <span className="text-[11px] font-medium text-muted-foreground">{name}</span>
                <span className="font-semibold tabular-nums" style={near ? { color: 'var(--warn)' } : undefined}>{v === null ? '—' : `${v.toFixed(2)}%`}</span>
              </span>
            );
          })}
        </span>
      )}
      <span className="mt-1 block truncate text-[12px] font-semibold" style={{ color: tone }}>{state}</span>
      </button>
    </div>
  );
}

/** "morning" / "afternoon" when the table has those two sessions (the default), else S1, S2, ... */
const sessionNames = (x: BtcLevelDeltaSetting): string[] => {
  const hm = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const two = x.sessions.length === 2 && hm(x.sessions[0]!.from) < 13 * 60 && hm(x.sessions[1]!.from) >= 13 * 60;
  return x.sessions.map((_, i) => (two ? (i === 0 ? 'morning' : 'afternoon') : `S${i + 1}`));
};

/**
 * The BTC-level delta in one line on Home (owner, 13 Dec 2026: "31.1% below → row 25% → 0.11 morning / 0.09 afternoon, phone
 * home, small, user-friendly"): how far BTC is under its 30-day high, the table's row and its delta by session -- the one in
 * force now in bold -- with On / Off. Home shows it only while the rule is on (19 Dec 2026). A tap opens Account.
 */
export function BtcLevelTile({ setting, r, onOpen }: { setting: BtcLevelDeltaSetting; r: BtcLevelReading; onOpen?: () => void }) {
  const names = sessionNames(setting);
  const row = r.level !== null ? setting.levels[r.level] : null;
  const hd = `${setting.windowDays}-day high`;
  const below = r.below !== null && r.below !== undefined ? `${Math.round(r.below * 10) / 10}%` : null;
  const words = r.btc === null ? 'No BTC price now'
    : r.high === null ? `${hd} unavailable → strategy's own`
      : `${below} below${row ? ` → row ${row.from}%` : ''}`;
  const tone = setting.on ? 'var(--accent)' : 'var(--muted)';
  return (
    <button
      type="button" onClick={onOpen} aria-label={`BTC-level delta: ${words}${r.row ? ` → ${r.row.map((d, i) => `${d ?? 'own'} ${names[i]}`).join(' / ')}` : ''}; ${setting.on ? 'on' : 'off'}`}
      className="flex w-full min-w-0 items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 text-left font-[inherit] text-foreground"
    >
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12px] text-muted-foreground">
          BTC level{r.high !== null && r.btc !== null ? ` · ${hd} ${Math.round(r.high).toLocaleString('en-IN')}` : ''}
        </span>
        <span className="block truncate text-[13.5px] tabular-nums">
          <span className="font-semibold">{words}</span>
          {r.row && r.high !== null && (
            <>
              {' → '}
              {r.row.map((d, i) => (
                <span key={i} data-session={names[i]} className={i === r.session ? 'font-semibold' : 'text-muted-foreground'}>
                  {i > 0 ? ' / ' : ''}{d === null ? 'own' : d.toFixed(2)} {names[i]}
                </span>
              ))}
            </>
          )}
        </span>
      </span>
      <span className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-semibold" style={{ color: tone, background: `color-mix(in srgb, ${tone} 12%, transparent)` }}>
        {setting.on ? 'On' : 'Off'}
      </span>
      <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  );
}
