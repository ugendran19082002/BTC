import type * as React from 'react';
import { SlidersHorizontal } from 'lucide-react';
import type { TradeStatus } from '@/types/trade';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { Button } from '@/components/ui/button';
import { Money } from '@/components/ui/money';
import { LossBudget } from '@/components/trade/LossBudget';
import { ShortLimit } from '@/components/trade/ShortLimit';
import { inr, signedInr, usdToInr } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * The money, in plain words: what there is altogether, what is free, what is
 * in use, how today is going after charges, and how much of today's loss limit
 * is left.
 */
export function AccountCard({ status, onSettings }: {
  status: TradeStatus | null;
  /** Opens Settings, where the account's limits and rules are changed. */
  onSettings?: () => void;
}) {
  if (!status) return null;

  const unrealised = status.unrealisedPnlUsd ?? 0;
  const booked = status.realisedTodayUsd ?? 0;
  const today = status.today ?? { realisedUsd: booked, unrealisedUsd: unrealised, chargesUsd: 0, netUsd: booked + unrealised };
  const lossToday = today.lossUsd ?? status.lossTodayUsd ?? (booked < 0 ? Math.abs(booked) : 0);
  const held = status.positions.reduce((n, p) => n + Math.abs(p.size), 0);
  /*
   * Delta's own figures where it gives them: the wallet balance its app shows, and the margin in use (the balance
   * less what is free). Until 2 Oct 2026 the used part was always an estimate from the positions -- $13.36 where
   * Delta said $8.48 -- and the total, built on it, was $4.88 over Delta's. The estimate stays for paper only.
   */
  const fromDelta = status.walletUsd != null && status.marginUsedUsd != null;
  const heldMargin = fromDelta ? status.marginUsedUsd! : heldMarginOf(status);
  const total = fromDelta
    ? status.walletUsd!
    : heldMargin === null || status.balanceUsd === null ? null : status.balanceUsd + heldMargin;

  // Several accounts together ("All accounts"): the sums, with each account's own part in a table below.
  const combined = status.combined ?? null;

  return (
    <CollapsibleCard
      id="account"
      title={combined ? `Account · all ${combined.accounts.length} accounts` : 'Account'}
      right={
        <span className={cn('text-[11px] font-semibold', status.mode === 'live' ? 'text-[var(--down)]' : 'text-[var(--warn)]')}>
          {status.mode === 'live' ? 'LIVE' : 'PAPER'}
        </span>
      }
    >
      {/*
        A plain column, each figure its own <dl>: one list around tiles, rules, tabs and buttons was not a list
        a screen reader could read (axe, 9 Oct 2026: dt / dd two wrappers deep, buttons among them).
      */}
      <div className="grid gap-3">
        {/* The money, then the day: four across on a wide window, two by two on a narrow one. */}
        <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          <Tile
            label={<span className="font-semibold text-foreground">Total</span>}
            hint={fromDelta
              ? 'Delta\'s wallet balance -- the same number as its app\'s FNO wallet.'
              : 'Available plus what open positions hold. The held part is estimated (paper), so Delta\'s screen is the authority.'}
          >
            <Money value={total} strong />
          </Tile>
          <Tile label="Available" hint='Money not tied up in a position. Delta calls this "Available Margin".'>
            <Money value={status.balanceUsd} />
          </Tile>
          <Tile
            label={<>Used for positions <span className="ml-1 text-[11px] text-[var(--dim)]">{held > 0 ? `${held} contract${held === 1 ? '' : 's'}` : 'none'}</span></>}
            hint={fromDelta ? 'Margin locked by open positions and orders, as Delta reports it: wallet balance less available.' : 'Margin locked while positions are open. It comes back when they close. Estimated.'}
          >
            <Money value={heldMargin} />
          </Tile>
          {/* If everything closed now, as the header and Positions: open trades at the ask, the charges to close (5 Nov 2026). */}
          <Tile label={<span className="font-semibold text-foreground">Net today, if all closed now</span>}>
            <Money value={today.netUsd} signed strong />
          </Tile>
          {/* The day's parts -- always all four, so the layout does not jump as figures appear. */}
          <Tile label="Open P&L" hint="Profit or loss on open positions if bought back now, at the ask. Not yours until you close.">
            <Money value={status.unrealisedPnlUsd ?? null} signed />
          </Tile>
          <Tile label="Booked today" hint="Trades closed since 05:30 IST.">
            <Money value={today.realisedUsd} signed />
          </Tile>
          <Tile label="Loss today" hint="Total losses from trades closed since 05:30 IST.">
            <Money value={lossToday > 0 ? -lossToday : 0} signed />
          </Tile>
          <Tile label="Charges today" hint="Delta's fee plus 18% GST on every fill today, and on the fills to close what is open.">
            <Money value={today.chargesUsd > 0 ? -today.chargesUsd : 0} signed />
          </Tile>
        </div>

        {/* The daily loss limit beside the short limit, to read: both are changed in Settings (18 Dec 2026), with every
            other rule of the account that was listed under here. */}
        <PositionLimits status={status} heldShort={held} lossCell={<LossBudget status={status} dense readOnly />} note={unrealised !== 0 && (
          <p className="m-0 mt-2 text-[11px] text-[var(--dim)]">₹ shown at ₹85 per $1.</p>
        )} />
        {onSettings && (
          <Button size="sm" variant="outline" className="h-8 justify-self-start" onClick={onSettings}>
            <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden /> {combined ? 'Account settings' : 'Limits, guards and exits'}
          </Button>
        )}
      </div>

      {/* Each account's own part of the totals above: the sums are these rows added. */}
      {combined && (
        <table aria-label="by account" className="mt-3 w-full border-collapse text-[12px]">
          <thead>
            <tr className="text-[10.5px] uppercase tracking-[0.5px] text-[var(--dim)]">
              <th scope="col" className="py-1 text-left font-medium">Account</th>
              <th scope="col" className="py-1 text-right font-medium">Total</th>
              <th scope="col" className="py-1 text-right font-medium">Open P&amp;L</th>
              <th scope="col" className="py-1 text-right font-medium">Net today</th>
            </tr>
          </thead>
          <tbody>
            {combined.accounts.map((a) => { const net = a.netTodayUsd; return (
              <tr key={a.id} className="border-0 border-t border-solid border-[var(--line)]">
                <td className="py-1 text-left font-[inherit]">
                  <span className="font-semibold text-foreground">{a.name}</span>
                  <span className="ml-1.5 text-[11px] text-[var(--dim)]">{a.positions} open</span>
                </td>
                <td className="py-1 text-right tabular-nums">{(a.totalUsd ?? a.availableUsd) === null ? '—' : inr(usdToInr((a.totalUsd ?? a.availableUsd)!))}</td>
                <td className={cn('py-1 text-right tabular-nums', a.openPnlUsd > 0 ? 'text-[var(--up)]' : a.openPnlUsd < 0 ? 'text-[var(--down)]' : '')}>{signedInr(usdToInr(a.openPnlUsd))}</td>
                <td className={cn('py-1 text-right font-semibold tabular-nums', net > 0 ? 'text-[var(--up)]' : net < 0 ? 'text-[var(--down)]' : '')}>{signedInr(usdToInr(net))}</td>
              </tr>
            ); })}
          </tbody>
        </table>
      )}
    </CollapsibleCard>
  );
}

/**
 * The account's position limit -- the short limit -- with how much more it can sell right now (5 Oct 2026). Selling
 * only (21 Oct 2026: "SELL only, no BUY choice"): the BUY tab, the long limit and the room to buy are gone.
 *
 * The figures are the order gates' own: the limit less what is held, and the margin the free balance carries for a
 * sale. The limit is per account and changed in Settings.
 */
function PositionLimits({ status, heldShort, lossCell, note }: { status: TradeStatus; heldShort: number; lossCell: React.ReactNode; note?: React.ReactNode }) {
  const room = status.room;
  // Several accounts together: the limit is a sum, read here and changed on each account's own tab.
  const several = Boolean(status.combined);
  const shortHeld = status.positions.reduce((n, p) => n + (p.size < 0 ? -p.size : 0), 0);
  return (
    <div className="grid grid-cols-2 gap-x-4 gap-y-2 border-0 border-t border-solid border-border pt-3">
      <div className="min-w-0">
        {lossCell}
        {note}
      </div>
      <div className="min-w-0">
        <ShortLimit held={several ? shortHeld : room?.sell.held ?? heldShort} inForce={status.limits.maxShortContracts} readOnly />
        {several && <p className="m-0 mt-1 text-[11px] leading-snug text-[var(--dim)]">Every account&apos;s limit added. Change one on its own tab.</p>}
        {room && (
          <p aria-label="room to sell" className="m-0 mt-2 flex flex-wrap gap-x-4 text-[11.5px] leading-snug text-muted-foreground">
            <span>Can still sell <b className="text-foreground tabular-nums">{room.sell.lots.toLocaleString('en-US')} lots</b></span>
            <span>Limit leaves {room.sell.byLimit.toLocaleString('en-US')}</span>
            {room.sell.byMargin !== null && <span>Margin carries {room.sell.byMargin.toLocaleString('en-US')} at 200x</span>}
            {room.sell.perLotUsd !== null && <span className="text-[var(--dim)]">About {inr(usdToInr(room.sell.perLotUsd))} margin a lot</span>}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * Margin the open positions are holding, estimated from each trade's leverage.
 * Delta reports free margin, not used, so this is worked out -- Delta's screen
 * is the authority.
 */
function heldMarginOf(status: TradeStatus): number | null {
  // Shorts only: a bought option is paid for in full and holds no margin.
  const rows = status.open.filter((t) => t.position < 0);
  if (rows.length === 0) return 0;
  let total = 0;
  for (const t of rows) {
    const leverage = t.plan?.leverage ?? 200;
    const spot = t.live?.liquidationPrice != null && t.entryAvgPrice != null
      // room = spot x 0.5 / leverage, so spot = room x leverage / 0.5
      ? (t.live.liquidationPrice - t.entryAvgPrice) * leverage * 2
      : null;
    if (spot === null) return null;
    total += (spot / leverage) * 0.001 * Math.abs(t.position);
  }
  return total;
}

/** A label over its value, for the figures laid out in a grid on the card. */
function Tile({ label, hint, children }: { label: React.ReactNode; hint?: string; children: React.ReactNode }) {
  return (
    <dl className="m-0 min-w-0 rounded-md border border-solid border-border bg-muted/60 px-2.5 py-1.5">
      <dt className={cn('m-0 text-[11.5px] text-muted-foreground', hint && 'cursor-help underline decoration-dotted underline-offset-2')} title={hint}>
        {label}
      </dt>
      <dd className="m-0 mt-0.5 tabular-nums">{children}</dd>
    </dl>
  );
}
