import { CheckCircle2, Circle } from 'lucide-react';
import type { BurstBuyRow } from '@/api/desk';
import { burstExitPlan, type BurstStep } from '@/lib/burst-exit-plan';
import { clock, price, signedInr } from '@/lib/format';
import { cn } from '@/lib/utils';

const sp = (p: number | null) => (p === null ? '' : `${p >= 0 ? '+' : '−'}${Math.abs(Math.round(p))}%`);

/**
 * A burst buy's exits on its position card, desktop and phone (24 Dec 2026, owner: "position buy card la SL and trailing
 * etc elam theriyanum user friendly"): the SL that sells it now and what it leaves, each trail step ticked when reached
 * with the bid still to go, the late trail, the target and the session's end. The desk watches the bid and sells by its
 * own order: no stop rests at Delta for a buy.
 */
export function BurstExitPlan({ row, bid, now, className }: { row: BurstBuyRow; bid?: number | null; now: number; className?: string }) {
  const p = burstExitPlan(row, now, bid);
  if (!p) return null;
  const tone = p.locked ? 'text-[var(--up)]' : 'text-[var(--down)]';
  return (
    <section aria-label="Burst buy exits" className={cn('rounded-lg border border-solid border-[var(--line-soft,var(--border))] px-2.5 py-2 text-[12px]', className)}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-semibold text-foreground">Burst buy exits</span>
        <span className="text-[11px] text-muted-foreground">the desk watches the bid</span>
      </div>

      {/* The SL now: the one number to read first. */}
      <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5" aria-label="SL now">
        <span className="text-muted-foreground">SL now</span>
        <b className={cn('text-[15px] tabular-nums', tone)}>{price(p.stop)}</b>
        {p.stopPct !== null && (
          <span className={cn('tabular-nums', tone)}>
            {p.locked ? `${sp(p.stopPct)} locked` : `${sp(p.stopPct)} max loss`}
          </span>
        )}
        {p.stopNetInr !== null && (
          <span className="text-muted-foreground">· if hit <b className={cn('tabular-nums', p.stopNetInr >= 0 ? 'text-[var(--up)]' : 'text-[var(--down)]')}>{signedInr(p.stopNetInr)}</b></span>
        )}
        {p.stopFrom === 'late' && <span className="text-muted-foreground">· set by the late trail</span>}
      </div>

      {(p.steps.length > 0 || p.every) && (
        <ol className="m-0 mt-1.5 flex list-none flex-col gap-1 p-0" aria-label="Trail steps">
          {p.steps.map((s, i) => <StepLine key={i} s={s} />)}
          {p.every && (
            <li className="text-muted-foreground">
              Trail: {p.every.words}
              {p.every.next && <> · next at bid <span className="tabular-nums text-foreground">{price(p.every.next.at)}</span>{p.every.next.lock !== null && <> → SL <span className="tabular-nums">{price(p.every.next.lock)}</span></>}{p.every.next.toGo !== null && p.every.next.toGo > 0 && <> · {price(p.every.next.toGo)} to go</>}</>}
            </li>
          )}
        </ol>
      )}
      {p.steps.length === 0 && !p.every && <p className="m-0 mt-1 text-muted-foreground">No trail: the SL stays at {price(p.stop)}.</p>}

      {p.late && (
        <p className="m-0 mt-1.5 text-muted-foreground" aria-label="Late trail">
          Late trail from <span className="tabular-nums text-foreground">{clock(p.late.from)}</span>: SL {p.late.pct}% under the best bid since then
          {!p.late.started
            ? ' · not started yet'
            : p.late.stop !== null
              ? <> · best <span className="tabular-nums">{price(p.late.peak)}</span> → <span className="tabular-nums text-foreground">{price(p.late.stop)}</span>{p.stop !== null && p.late.stop < p.stop - 1e-9 ? ' (under the SL now, so the SL holds)' : ' (this is the SL now)'}</>
              : ' · on'}
        </p>
      )}

      <p className="m-0 mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-muted-foreground">
        <span>Target <span className="tabular-nums text-foreground">{p.target === null ? 'none' : `${price(p.target)} (${sp(p.targetPct)})`}</span></span>
        <span>Best bid <span className="tabular-nums text-foreground">{price(p.best)}</span> ({sp(p.bestPct)})</span>
        {p.bid !== null && <span>Bid now <span className="tabular-nums text-foreground">{price(p.bid)}</span> ({sp(p.bidPct)})</span>}
        {p.holdMin !== null && <span>held at most {p.holdMin} min</span>}
        {p.endAt !== null && <span>sold by <span className="tabular-nums">{clock(p.endAt)}</span> at the latest</span>}
      </p>
    </section>
  );
}

function StepLine({ s }: { s: BurstStep }) {
  return (
    <li className={cn('flex items-start gap-1.5', s.reached ? 'text-foreground' : 'text-muted-foreground')}>
      {s.reached
        ? <CheckCircle2 aria-label="reached" className="mt-px h-3.5 w-3.5 shrink-0 text-[var(--up)]" />
        : <Circle aria-label="not reached" className="mt-px h-3.5 w-3.5 shrink-0" />}
      <span>
        at <b className="tabular-nums">+{s.movePct}%</b> (bid <span className="tabular-nums">{price(s.at)}</span>) → {s.words}
        {s.lock !== null && <> (<span className="tabular-nums">{price(s.lock)}</span>)</>}
        {s.reached ? <span className="text-[var(--up)]"> · done</span> : s.toGo !== null ? <> · <span className="tabular-nums">{price(s.toGo)}</span> to go</> : null}
      </span>
    </li>
  );
}
