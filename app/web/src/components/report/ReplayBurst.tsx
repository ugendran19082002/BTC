import { useState } from 'react';
import type { BurstReplay, BurstReplayRow, BurstSum } from '@/api/replay';
import { TradeCard, useNarrow } from '@/components/trade/burst-parts';
import { clock, signedInr } from '@/lib/format';
import { cn } from '@/lib/utils';

const DAY_OF = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' });

/**
 * Burst buys on the Replay screen (owner, 15 Dec 2026: "add enable/disable replay for burst buy, full screen pakthala"):
 * with the switch on, each day's burst buys -- worked out from every account's replayed stops, with today's burst-buy
 * settings -- are added to the replay's money, and listed, bought and skipped, with why.
 */

const tone = (n: number) => (n > 0.5 ? 'text-[var(--up)]' : n < -0.5 ? 'text-[var(--down)]' : 'text-muted-foreground');
const EXIT_WORDS: Record<string, string> = { target: 'target', stop: 'stop', trail: 'trailed stop', time: 'time held', late: 'late trail', cost: 'stop at cost', liquidation: 'liquidation', end: 'session end' };

function sumLine(s: BurstSum): string {
  if (!s.buys) return 'no buy';
  return `${s.buys} buy${s.buys === 1 ? '' : 's'}, ${s.wins} of ${s.legRows} row${s.legRows === 1 ? '' : 's'} in profit${s.loss < -0.5 ? `, loss ${signedInr(s.loss)}` : ''}${s.open ? `, ${s.open} still open` : ''}`;
}

/** The range's burst buys in one strip: what they add to the replay. */
export function BurstSummary({ burst, replayNet, realNet, error }: { burst: BurstReplay | null; replayNet: number | null; realNet: number | null; error: string | null }) {
  if (error) return <p className="m-0 mt-2 rounded bg-[var(--down)]/10 px-2 py-1.5 text-[12.5px]">Could not work out the burst buys: {error}</p>;
  if (!burst) return <p className="m-0 mt-2 text-[12.5px] text-muted-foreground">Working out the burst buys…</p>;
  const on = burst.rule?.on === true;
  const t = burst.totals;
  const counted = burst.days.filter((d) => d.counted.length).length;
  return (
    <div className="mt-2 grid gap-1 rounded-lg border border-[var(--accent)]/40 bg-[var(--accent)]/5 p-2.5 text-[12.5px]" aria-label="Burst buys in the replay">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <b>Burst buys</b>
        {!on ? <span className="text-muted-foreground">The burst buy is off in the settings: nothing to add.</span> : (
          <>
            <span>Net <b className={cn('tabular-nums', tone(t.net))}>{signedInr(t.net)}</b> · {sumLine(t)}{t.skipped ? ` · ${t.skipped} skipped` : ''}</span>
            {replayNet !== null && <span>Replay + burst <b className={cn('tabular-nums', tone(replayNet + t.net))}>{signedInr(replayNet + t.net)}</b>{realNet !== null && <> (real {signedInr(realNet)})</>}</span>}
          </>
        )}
      </div>
      {on && (
        <div className="flex flex-wrap gap-x-3 text-muted-foreground">
          <span>With today's burst-buy setting, on the {counted} day{counted === 1 ? '' : 's'} replayed. Every buy is taken as filled at the offer.</span>
        </div>
      )}
    </div>
  );
}

const hm = (ms: number | null) => clock(ms);

function SkippedBox({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex min-h-8 w-fit items-center gap-1.5 text-[12px] text-muted-foreground">
      <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} /> Show skipped
    </label>
  );
}

/** Burst buy records: one per account and exit row, bought or skipped with why. */
export function BurstRows({ rows, names, showDay = false }: { rows: readonly BurstReplayRow[]; names: Map<number, string>; showDay?: boolean }) {
  const [skipped, setSkipped] = useState(true);
  const narrow = useNarrow();
  const shown = skipped ? rows : rows.filter((r) => r.status !== 'skipped');
  if (!rows.length) return <p className="m-0 text-[12.5px] text-muted-foreground">No burst: fewer stops than the hits, or the burst buy is off.</p>;
  const checks = (r: BurstReplayRow) => `${r.hits} hits${r.vol !== null ? ` · vol ${r.vol}×` : ''}${r.move4h !== null ? ` · 4h ${r.move4h}%` : ''}${r.move15 != null ? ` · 15m ${r.move15}%` : ''}${r.iv != null ? ` · IV ${r.iv}%` : ''}`;
  if (narrow) {
    return (
      <div className="grid gap-1.5">
        <SkippedBox on={skipped} onChange={setSkipped} />
        <ul aria-label="Burst buys" className="m-0 grid list-none gap-2 p-0">
          {shown.map((r, i) => {
            const head = <>{showDay && `${DAY_OF.format(new Date(r.buyAt))} · `}{hm(r.triggerAt)} · {names.get(r.account) ?? `#${r.account}`} · {r.side}{r.leg ? ` · row ${r.leg}/${r.legs}` : ''}</>;
            return r.status === 'skipped'
              ? <TradeCard key={i} head={head} right={<span className="text-muted-foreground">Skipped</span>} pairs={[]} foot={<>{r.skipWhy} · {checks(r)}</>} />
              : <TradeCard key={i} head={head} right={<span className={tone(r.netInr)}>{r.status === 'open' ? 'open' : signedInr(r.netInr)}</span>} foot={checks(r)}
                  pairs={[['Strike', `${r.strike} ${r.side}`], ['Lots', r.lots], ['Bought', `${r.entry} · ${hm(r.buyAt)}`], ['Out', r.status === 'open' ? 'still open' : `${r.exit} · ${hm(r.exitAt)} · ${EXIT_WORDS[r.exitWhy ?? ''] ?? r.exitWhy}`]]} />;
          })}
        </ul>
      </div>
    );
  }
  return (
    <div className="grid gap-1.5">
      <SkippedBox on={skipped} onChange={setSkipped} />
      <div className="overflow-x-auto rounded-xl border border-border">
        <table className="w-full min-w-[760px] border-collapse text-[12.5px] tabular-nums [&_td]:border [&_td]:border-border/70 [&_td]:px-2 [&_th]:border [&_th]:border-border/70 [&_th]:px-2" aria-label="Burst buys">
          <thead className="bg-muted/50">
            <tr className="text-[10.5px] uppercase tracking-[0.5px] text-muted-foreground">
              {showDay && <th className="py-1.5 text-left font-semibold">Day</th>}
              <th className="py-1.5 text-left font-semibold">Row</th>
              <th className="py-1.5 text-left font-semibold">Account</th>
              <th className="py-1.5 text-left font-semibold">Trigger</th>
              <th className="py-1.5 text-left font-semibold">Bought</th>
              <th className="py-1.5 text-left font-semibold">Out</th>
              <th className="py-1.5 text-right font-semibold">Net ₹</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r, i) => (
              <tr key={i} className={cn('odd:bg-muted/15', r.status === 'skipped' && 'text-muted-foreground')}>
                {showDay && <td className="py-1.5 text-left">{DAY_OF.format(new Date(r.buyAt))}</td>}
                <td className="py-1.5 text-left">{r.leg ? `${r.leg}/${r.legs}` : '—'}</td>
                <td className="py-1.5 text-left">{names.get(r.account) ?? `#${r.account}`}</td>
                <td className="py-1.5 text-left">{r.side} {hm(r.triggerAt)} · {checks(r)}</td>
                {r.status === 'skipped'
                  ? <td className="py-1.5 text-left" colSpan={3}>Skipped: {r.skipWhy}</td>
                  : <>
                    <td className="py-1.5 text-left">{r.strike} {r.side} · {r.lots} lot{r.lots === 1 ? '' : 's'} at {r.entry} · {hm(r.buyAt)}</td>
                    <td className="py-1.5 text-left">{r.status === 'open' ? 'still open' : `${r.exit} · ${hm(r.exitAt)} · ${EXIT_WORDS[r.exitWhy ?? ''] ?? r.exitWhy}`}</td>
                    <td className={cn('py-1.5 text-right', tone(r.netInr))}>{r.status === 'open' ? '—' : signedInr(r.netInr)}</td>
                  </>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

