import { entryWaitWords } from '@/lib/entry-wait';
import { DeltaTag } from '@/components/trade/DeltaTag';
import { LeverageTag } from '@/components/trade/LeverageTag';
import { LotsTag } from '@/components/trade/LotsTag';
import { AlertOctagon, ChevronDown, ChevronRight, Clock } from 'lucide-react';
import type { Trade, TradeStatus } from '@/types/trade';
import { Card } from '@/components/ui/card';
import { clock, contractLabel, countdown, duration, inr, price, signedInr, usd, usdToInr } from '@/lib/format';
import { positionRisk } from '@/lib/position-risk';
import { cn } from '@/lib/utils';
import { ContractName, Rupees, SidePill } from '@/components/mobile/parts';
import { ExitRail } from '@/components/mobile/ExitRail';
import { BurstExitPlan } from '@/components/trade/BurstExitPlan';
import type { BurstBuyRow } from '@/api/desk';
import { isWaiting } from '@/lib/trade-events';
import { isLongTrade } from '@/lib/long-exits';
import { PlacedLine } from '@/components/mobile/StrategyTag';

/**
 * One open position, read only: what is wrong with it first, then entry, price now and P&L, then where the price
 * stands between the stop and the target, drawn and moving (ExitRail) -- the BTC perp's line for a signal trade,
 * whose real exits are there, and the option's own line only when the option has a stop or a target of its own --
 * then liquidation, settlement, how long it has been held and what opened it -- the strategy as a tag under the
 * contract (`StrategyTag`), with the signal and the account beside it. No trading button: the phone's
 * session could not use one, and a screen that offers what it cannot do is lying.
 */
export function PositionCard({ trade, alarms, perpMark, perpLive = false, now, showAccount, onOpen, burst = null }: {
  trade: Trade;
  /** A burst buy's own exits (its SL, trail steps, late trail), read off the burst watcher (24 Dec 2026). */
  burst?: BurstBuyRow | null;
  alarms: TradeStatus['alarms'];
  perpMark: number | null;
  /** The perp's price is arriving as it prints. */
  perpLive?: boolean;
  now: number;
  showAccount: boolean;
  /** Open the trade's whole journal. */
  onOpen?: () => void;
}) {
  if (isWaiting(trade)) return <WaitingCard trade={trade} now={now} showAccount={showAccount} onOpen={onOpen} />;
  const r = positionRisk(trade, { alarms, perpMark });
  const pnl = trade.live?.netIfClosedUsd ?? trade.live?.unrealisedPnl ?? null;
  const entry = trade.entryAvgPrice;
  const firstFill = trade.fills.filter((f) => f.role === 'entry').reduce<number | null>((m, f) => (m === null || f.ts < m ? f.ts : m), null);
  const signal = trade.plan?.signal ? `#${trade.plan.signal.n} ${trade.plan.signal.name} · ${trade.plan.signal.tf}` : null;

  const nearLiq = r.liquidation?.multiple != null && r.liquidation.multiple < 3;
  const hasPerpRail = Boolean(r.perp && (r.perp.stop !== null || r.perp.target !== null));

  const head = (
    // The contract is never cut -- it says which position this is; on a 320px phone it was "84,500 …" and "× 10"
    // broke over two lines. Narrower than that, the money goes to the line below, on the right (9 Oct 2026).
    <span className="flex w-full flex-wrap items-center gap-x-1.5 gap-y-0.5">
      <ContractName symbol={trade.symbol} />
      <SidePill long={r.long} />
      <DeltaTag delta={trade.plan?.signal?.delta} approx={trade.plan?.signal?.deltaApprox} />
      <LeverageTag leverage={trade.plan?.leverage} long={r.long} />
      {/* The lots beside the leverage (owner, 22 Dec 2026), in place of the bare "× 1". */}
      <LotsTag lots={Math.abs(trade.position)} />
      <span className="ml-auto flex shrink-0 items-center gap-1">
        <Rupees usd={pnl} signed size="sm" />
        {onOpen && <ChevronRight aria-hidden="true" className="h-4 w-4 text-muted-foreground" />}
      </span>
    </span>
  );

  return (
    <Card className={cn('!p-3', r.problems.length > 0 && 'border-[var(--down)]')}>
      {r.problems.length > 0 && (
        <div role="alert" className="mb-2 flex gap-2 rounded-md bg-[var(--down-bg)] px-2.5 py-1.5 text-[13px] leading-snug text-[var(--down-text)]">
          <AlertOctagon className="mt-0.5 h-4 w-4 shrink-0 text-[var(--down)]" aria-hidden="true" />
          <span>{r.problems.join(' ')}</span>
        </div>
      )}

      {/* 44px to the finger (24 and 10 over and under it), yet as tall as its own lines: where the money goes to a second line
          on a narrow phone, the line under it moves down rather than being written over (18 Dec 2026). */}
      {onOpen
        ? <button type="button" onClick={onOpen} aria-label={`${contractLabel(trade.symbol)}: what happened`} className="relative flex min-h-[24px] w-full items-center border-0 bg-transparent p-0 text-left font-[inherit] text-foreground before:absolute before:inset-x-0 before:-inset-y-[10px] before:content-['']">{head}</button>
        : head}
      {/* Who placed it: the strategy as a tag, first, then the signal and the account. */}
      <PlacedLine plan={trade.plan} rest={[signal, showAccount && trade.account ? trade.account.name : null]} className="mt-0.5" />

      {/* Entry, what leaving costs now, the mark -- and the book's other side after it (owner, 22 Nov 2026: "bid price next to
          the mark"): for a sale the bid, for a buy the ask. One line, where boxes made the card a screen tall. */}
      <dl className="m-0 mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[12.5px] tabular-nums">
        <Inline k="Entry" v={price(entry)} />
        <Inline k={r.long ? 'Bid' : 'Ask'} v={price(r.exitPx)} strong />
        <Inline k="Mark" v={price(trade.live?.markPrice)} />
        <Inline k={r.long ? 'Ask' : 'Bid'} v={price(r.long ? trade.live?.ask : trade.live?.bid)} />
        {/* What the trade holds at Delta, $ and ₹, at the right end of the line (owner, 16 Dec 2026: "evlo margin eduthu iruku", "margin right side end, entry left side end, same inline"). */}
        {trade.live?.marginUsd != null && (
          <div className="ml-auto flex items-baseline gap-1">
            <dt className="text-muted-foreground">Margin</dt>
            <dd className="m-0 font-semibold text-foreground">{usd(trade.live.marginUsd)} <span className="font-normal text-muted-foreground">· {inr(usdToInr(trade.live.marginUsd))}</span></dd>
          </div>
        )}
      </dl>

      <div className="mt-2.5 flex flex-col gap-2.5">
        {hasPerpRail && (
          <ExitRail
            title="BTC perp" entry={r.perp!.entry} target={r.perp!.target} stop={r.perp!.stop} current={perpMark}
            fmt={whole} nowLabel="last" live={perpLive} marker="progress"
          />
        )}
        {r.long && burst && <BurstExitPlan row={burst} bid={trade.live?.bid ?? null} now={now} />}
        {!(r.long && burst) && (r.stop || r.target) && (
          <div>
            <ExitRail
              title="Option" entry={entry} target={r.target?.level ?? null} stop={r.stop?.level ?? null} current={r.exitPx}
              fmt={(n) => price(n)} nowLabel={r.long ? 'bid' : 'ask'} marker="kept"
            />
            {(r.target?.moneyUsd != null || r.stop?.moneyUsd != null) && (
              <div className="flex justify-between gap-2 text-[11.5px] tabular-nums text-muted-foreground">
                <span>{r.target?.moneyUsd != null ? <>TGT leaves <b className={moneyTone(r.target.moneyUsd)}>{signedInr(usdToInr(r.target.moneyUsd))}</b></> : ''}</span>
                <span>{r.stop?.moneyUsd != null ? <>SL leaves <b className={moneyTone(r.stop.moneyUsd)}>{signedInr(usdToInr(r.stop.moneyUsd))}</b></> : ''}</span>
              </div>
            )}
          </div>
        )}
        {!r.stop && !r.target && !hasPerpRail && !(r.long && burst) && (
          <p className="m-0 text-[13px] text-muted-foreground">No stop and no target on this position.</p>
        )}
      </div>

      {/* The rest, a tap away: what is read once in a while, not at every glance. Near liquidation it is said anyway. */}
      <details className="group mt-2 border-t border-[var(--line-soft)] pt-1">
        {/* `!`: in the trade's own layer (a dialog) the desk's 36px phone rule outranks a plain class. */}
        <summary className="-mb-1 flex !min-h-11 cursor-pointer list-none items-center justify-between gap-2 text-[12px] text-muted-foreground [&::-webkit-details-marker]:hidden">
          <span className="flex min-w-0 items-center gap-1 truncate">
            {/* With the time it was sold (owner, 1 Dec 2026: "held pakkathula in time"), IST as everywhere on the desk. */}
            {firstFill !== null && <><Clock aria-hidden="true" className="h-3.5 w-3.5 shrink-0" /> held {duration(now - firstFill)} · in {clock(firstFill)}</>}
            {nearLiq && <b className="ml-1 text-[var(--down)]">· liquidation {r.liquidation!.multiple!.toFixed(1)}× now</b>}
          </span>
          <span className="flex shrink-0 items-center gap-0.5">Details <ChevronDown aria-hidden="true" className="h-4 w-4 transition-transform group-open:rotate-180 motion-reduce:transition-none" /></span>
        </summary>
        {/* A sale's stop, step by step to the close-out (owner, 1 Dec 2026: "show the three levels, there, expanded"). */}
        {!r.long && <StopLadder trade={trade} stop={r.stop?.level ?? null} liquidation={r.liquidation?.level ?? null} now={r.exitPx} nearLiq={nearLiq} />}
        <dl className="m-0 flex flex-col divide-y divide-[var(--line-soft)]">
          <Line label="Bid / Ask">{price(trade.live?.bid)} / {price(trade.live?.ask)}</Line>
          {r.long && r.liquidation && (
            <Line label="Liquidation">
              <span className={cn(nearLiq && 'font-semibold text-[var(--down)]')}>{price(r.liquidation.level)}</span>
              {r.liquidation.multiple !== null && <span className="text-muted-foreground"> · {r.liquidation.multiple.toFixed(1)}× now</span>}
            </Line>
          )}
          {r.settlesAt !== null && <Line label="Settles 17:30 IST">{countdown(r.settlesAt, now)}</Line>}
        </dl>
      </details>
    </Card>
  );
}

/**
 * An order sent and not filled yet: what it is, at what price it rests and for how long -- amber, with a dot that
 * breathes, so a waiting order is never taken for a position that is running.
 */
function WaitingCard({ trade, now, showAccount, onOpen }: { trade: Trade; now: number; showAccount: boolean; onOpen?: () => void }) {
  const long = isLongTrade(trade);
  const limit = trade.plan?.entry.limitPrice ?? null;
  const signal = trade.plan?.signal ? `#${trade.plan.signal.n} ${trade.plan.signal.name}` : null;
  const wait = entryWaitWords(trade.entryWait, now);
  const body = (
    <span className="block w-full">
      {/* As the running card's head: the contract whole, WAITING to the line below when they do not fit. */}
      <span className="flex w-full flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <ContractName symbol={trade.symbol} />
        <SidePill long={long} />
        <DeltaTag delta={trade.plan?.signal?.delta} approx={trade.plan?.signal?.deltaApprox} />
        <LeverageTag leverage={trade.plan?.leverage} long={long} />
        <LotsTag lots={trade.requestedSize} />
        <span className="ml-auto flex shrink-0 items-center gap-1.5 rounded bg-[var(--warn-bg)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--warn)]">
          <span aria-hidden="true" className="m-breathe h-2 w-2 rounded-full bg-[var(--warn)]" /> WAITING
        </span>
        {onOpen && <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />}
      </span>
      <span className="mt-0.5 block truncate text-[12.5px] tabular-nums text-muted-foreground">
        {limit !== null ? <>Resting at <b className="text-foreground">{price(limit)}</b></> : 'At market'}
        {' · '}sent {duration(Math.max(0, now - (trade.entryWait?.sentAt ?? trade.updatedAt)))} ago
      </span>
      {/* Until when it waits, and what then (14 Oct 2026): a signal order is cancelled five minutes after it is sent. */}
      {wait && <span aria-label="time limit" className={cn('mt-0.5 block text-[12.5px] leading-snug tabular-nums', wait.urgent ? 'font-medium text-[var(--warn)]' : 'text-muted-foreground')}>{wait.text}</span>}
      <PlacedLine plan={trade.plan} rest={[signal, showAccount && trade.account ? trade.account.name : null]} className="mt-1" />
    </span>
  );
  return (
    <Card className="!p-3 border-[color-mix(in_srgb,var(--warn)_45%,transparent)]">
      {onOpen
        ? <button type="button" onClick={onOpen} aria-label={`${contractLabel(trade.symbol)}, waiting to fill: what happened`} className="flex w-full border-0 bg-transparent p-0 text-left font-[inherit] text-foreground">{body}</button>
        : body}
    </Card>
  );
}

const whole = (n: number) => Math.round(n).toLocaleString('en-US');
const moneyTone = (usd: number) => (usd > 0 ? 'text-[var(--up)]' : usd < 0 ? 'text-[var(--down)]' : 'text-foreground');

function Inline({ k, v, strong = false }: { k: string; v: string; strong?: boolean }) {
  return (
    <div className="flex items-baseline gap-1">
      <dt className="text-muted-foreground">{k}</dt>
      <dd className={cn('m-0', strong ? 'font-semibold text-foreground' : 'text-foreground')}>{v}</dd>
    </div>
  );
}

function Line({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5">
      <dt className="shrink-0 whitespace-nowrap text-[13px] text-muted-foreground">{label}</dt>
      <dd className="m-0 min-w-0 text-right text-[13.5px] tabular-nums">{children}</dd>
    </div>
  );
}

/**
 * A sold option's stop, level by level up to the close-out (owner, 1 Dec 2026: "our side's liquidation guard price --
 * show the three levels, expanded; user-friendly, mobile-friendly"): where the stop fires, the most the desk's fallback
 * buys back at, and where Delta closes the position out -- each with how far over the price to close now it sits, and
 * a word when the last two run close together. Lowest first, as the price would meet them.
 */
function StopLadder({ trade, stop, liquidation, now, nearLiq }: {
  trade: Trade; stop: number | null; liquidation: number | null; now: number | null; nearLiq: boolean;
}) {
  const atDelta = trade.onBook?.stop ?? null;
  // Since 29 Nov the stop itself rests at Delta; with DESK_STOP_AT=desk the desk judges it and a backstop rests further out.
  const stopAtDelta = atDelta !== null && stop !== null && Math.abs(atDelta - stop) < 0.005;
  const backstop = trade.guard?.backstop ?? (atDelta !== null && !stopAtDelta ? atDelta : null);
  const levels: { key: string; label: string; hint: string; level: number; dot: string }[] = [];
  if (stop !== null) levels.push({ key: 'sl', label: 'Stop loss', hint: stopAtDelta ? 'rests at Delta · fires on the mark' : 'the desk buys back at the ask', level: stop, dot: 'bg-[var(--warn)]' });
  if (backstop !== null && (stop === null || backstop > stop + 0.005)) {
    levels.push({ key: 'guard', label: stopAtDelta ? 'Desk fallback, at most' : 'Backstop at Delta', hint: 'kept inside the close-out', level: backstop, dot: 'bg-[var(--guard)]' });
  }
  if (liquidation !== null) levels.push({ key: 'liq', label: 'Liquidation', hint: 'Delta closes it out', level: liquidation, dot: 'bg-[var(--down)]' });
  if (levels.length === 0) return null;
  levels.sort((a, b) => a.level - b.level);
  const away = (l: number) => (now !== null && now > 0 ? l - now : null);
  // The guard's own room to the close-out: under 3% of the liquidation price is said.
  const last = levels[levels.length - 1]!, prev = levels.length > 1 ? levels[levels.length - 2]! : null;
  const tight = last.key === 'liq' && prev !== null && prev.key !== 'liq' && (last.level - prev.level) / last.level < 0.03;
  return (
    <div className="mb-1 rounded-lg border border-solid border-[var(--line-soft)] px-2.5 py-1.5" aria-label="Stop levels">
      <p className="m-0 flex items-baseline justify-between text-[11.5px] font-semibold uppercase tracking-[0.5px] text-muted-foreground">
        <span>Stop levels</span>
        {now !== null && <span className="normal-case tracking-normal tabular-nums">ask {price(now)}</span>}
      </p>
      <ol className="m-0 list-none p-0">
        {levels.map((l, i) => {
          const a = away(l.level);
          return (
            <li key={l.key} className={cn('flex min-h-[40px] items-center gap-2 py-1', i > 0 && 'border-t border-solid border-x-0 border-b-0 border-[var(--line-soft)]')}>
              <span aria-hidden="true" className={cn('h-2.5 w-2.5 shrink-0 rounded-full', l.dot)} />
              <span className="flex min-w-0 flex-1 flex-col leading-tight">
                <span className={cn('text-[13.5px] font-medium', l.key === 'liq' && nearLiq && 'text-[var(--down)]')}>{l.label}</span>
                <span className="text-[11.5px] text-muted-foreground">{l.hint}</span>
              </span>
              <span className="flex shrink-0 flex-col items-end leading-tight tabular-nums">
                <b className={cn('text-[14px]', l.key === 'liq' ? 'text-[var(--down)]' : 'text-foreground')}>{price(l.level)}</b>
                {a !== null && <span className="text-[11.5px] text-muted-foreground">{a >= 0 ? `+${price(a)} away` : 'passed'}</span>}
              </span>
            </li>
          );
        })}
      </ol>
      {tight && prev && (
        <p role="note" className="m-0 mt-1 text-[11.5px] text-[var(--warn)]">
          {prev.label} is only {price(last.level - prev.level)} under the liquidation.
        </p>
      )}
    </div>
  );
}
