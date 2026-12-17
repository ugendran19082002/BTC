import { useState } from 'react';
import type { BurstReplay, BurstReplayRow, BurstSellReplay, BurstSellReplayRow, BurstSum } from '@/api/replay';
import { TradeCard, useNarrow } from '@/components/trade/burst-parts';
import { clock, inr, signedInr, strike as strikeWords } from '@/lib/format';
import { cn } from '@/lib/utils';

const DAY_OF = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' });

/**
 * Burst buys on the Replay screen (owner, 15 Dec 2026: "add enable/disable replay for burst buy, full screen pakthala"):
 * with the switch on, each day's burst buys -- worked out from every account's replayed stops, with today's burst-buy
 * settings -- are added to the replay's money, and listed, bought and skipped, with why.
 */

const tone = (n: number) => (n > 0.5 ? 'text-[var(--up)]' : n < -0.5 ? 'text-[var(--down)]' : 'text-muted-foreground');
const EXIT_WORDS: Record<string, string> = { target: 'target', stop: 'stop', trail: 'trailed stop', time: 'time held', late: 'late trail', cost: 'stop at cost', liquidation: 'liquidation', end: 'session end' };
const rulesOn = (b: BurstReplay) => [b.rules[1]?.on && 'rule 1', b.rules[2]?.on && 'rule 2'].filter(Boolean) as string[];

function sumLine(s: BurstSum): string {
  if (!s.buys) return 'no buy';
  return `${s.buys} buy${s.buys === 1 ? '' : 's'}, ${s.wins} of ${s.legRows} row${s.legRows === 1 ? '' : 's'} in profit${s.loss < -0.5 ? `, loss ${signedInr(s.loss)}` : ''}${s.open ? `, ${s.open} still open` : ''}`;
}

/** The range's burst buys in one strip: what they add to the replay, by rule. */
export function BurstSummary({ burst, replayNet, realNet, error }: { burst: BurstReplay | null; replayNet: number | null; realNet: number | null; error: string | null }) {
  if (error) return <p className="m-0 mt-2 rounded bg-[var(--down)]/10 px-2 py-1.5 text-[12.5px]">Could not work out the burst buys: {error}</p>;
  if (!burst) return <p className="m-0 mt-2 text-[12.5px] text-muted-foreground">Working out the burst buys…</p>;
  const on = rulesOn(burst);
  const t = burst.totals;
  const counted = burst.days.filter((d) => d.counted.length).length;
  return (
    <div className="mt-2 grid gap-1 rounded-lg border border-[var(--accent)]/40 bg-[var(--accent)]/5 p-2.5 text-[12.5px]" aria-label="Burst buys in the replay">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <b>Burst buys</b>
        {!on.length ? <span className="text-muted-foreground">Both burst-buy rules are off in the settings: nothing to add.</span> : (
          <>
            <span>Net <b className={cn('tabular-nums', tone(t.net))}>{signedInr(t.net)}</b> · {sumLine(t)}{t.skipped ? ` · ${t.skipped} skipped` : ''}</span>
            {replayNet !== null && <span>Replay + burst <b className={cn('tabular-nums', tone(replayNet + t.net))}>{signedInr(replayNet + t.net)}</b>{realNet !== null && <> (real {signedInr(realNet)})</>}</span>}
          </>
        )}
      </div>
      {on.length > 0 && (
        <div className="flex flex-wrap gap-x-3 text-muted-foreground">
          {([1, 2] as const).filter((n) => burst.rules[n]?.on).map((n) => (
            <span key={n}>Rule {n}: <b className={tone(t.byRule[n].net)}>{signedInr(t.byRule[n].net)}</b> · {sumLine(t.byRule[n])}</span>
          ))}
          <span>With today's burst-buy settings ({on.join(' and ')}), on the {counted} day{counted === 1 ? '' : 's'} replayed. Every buy is taken as filled at the offer.</span>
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
  if (!rows.length) return <p className="m-0 text-[12.5px] text-muted-foreground">No burst: fewer stops than the hits, or the rules are off.</p>;
  const checks = (r: BurstReplayRow) => `${r.hits} hits${r.vol !== null ? ` · vol ${r.vol}×` : ''}${r.move4h !== null ? ` · 4h ${r.move4h}%` : ''}`;
  if (narrow) {
    return (
      <div className="grid gap-1.5">
        <SkippedBox on={skipped} onChange={setSkipped} />
        <ul aria-label="Burst buys" className="m-0 grid list-none gap-2 p-0">
          {shown.map((r, i) => {
            const head = <>{showDay && `${DAY_OF.format(new Date(r.buyAt))} · `}{hm(r.triggerAt)} · {names.get(r.account) ?? `#${r.account}`} · {r.side} · R{r.ruleNo}{r.leg ? ` row ${r.leg}/${r.legs}` : ''}</>;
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
              <th className="py-1.5 text-left font-semibold">Rule</th>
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
                <td className="py-1.5 text-left">R{r.ruleNo}{r.leg ? ` · row ${r.leg}/${r.legs}` : ''}</td>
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

/**
 * The range's burst sells in one strip (17 Dec 2026, owner: "replay screen add sell burst enable button"): what they add to
 * the replay, and the setting they were worked out with.
 */
export function SellSummary({ sell, replayNet, realNet, error }: { sell: BurstSellReplay | null; replayNet: number | null; realNet: number | null; error: string | null }) {
  if (error) return <p className="m-0 mt-2 rounded bg-[var(--down)]/10 px-2 py-1.5 text-[12.5px]">Could not work out the burst sells: {error}</p>;
  if (!sell) return <p className="m-0 mt-2 text-[12.5px] text-muted-foreground">Working out the burst sells…</p>;
  const t = sell.totals, s = sell.setting;
  const counted = sell.days.filter((d) => d.counted.length).length;
  return (
    <div className="mt-2 grid gap-1 rounded-lg border border-[var(--accent)]/40 bg-[var(--accent)]/5 p-2.5 text-[12.5px]" aria-label="Burst sells in the replay">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <b>Burst sells</b>
        <span>Net <b className={cn('tabular-nums', tone(t.net))}>{signedInr(t.net)}</b> · {t.sales ? `${t.bursts} burst${t.bursts === 1 ? '' : 's'} sold, ${t.wins} of ${t.sales} sale${t.sales === 1 ? '' : 's'} in profit${t.loss < -0.5 ? `, loss ${signedInr(t.loss)}` : ''}${t.open ? `, ${t.open} still open` : ''}` : 'no sale'}{t.skipped ? ` · ${t.skipped} skipped` : ''}</span>
        {replayNet !== null && <span>Replay + burst sells <b className={cn('tabular-nums', tone(replayNet + t.net))}>{signedInr(replayNet + t.net)}</b>{realNet !== null && <> (real {signedInr(realNet)})</>}</span>}
      </div>
      <span className="text-muted-foreground">
        With today&apos;s burst-sell setting (Δ{s.delta}, {s.leverage}×, {s.lots} lots an account{s.on ? '' : '; its switch is off on the desk'}), on the {counted} day{counted === 1 ? '' : 's'} replayed. Every sale is taken as filled at the bid. On the desk it is paper only.
      </span>
    </div>
  );
}

/** Burst sell records: one an account sold, or a burst not sold and why. */
export function SellRows({ rows, names, showDay = false }: { rows: readonly BurstSellReplayRow[]; names: Map<number, string>; showDay?: boolean }) {
  const [skipped, setSkipped] = useState(true);
  const narrow = useNarrow();
  const shown = skipped ? rows : rows.filter((r) => r.status !== 'skipped');
  if (!rows.length) return <p className="m-0 text-[12.5px] text-muted-foreground">No burst to sell: fewer stops than the hits, or after the last sale.</p>;
  const who = (r: BurstSellReplayRow) => (r.account === null ? 'All' : names.get(r.account) ?? `#${r.account}`);
  const out = (r: BurstSellReplayRow) => (r.status === 'open' ? 'still open' : `${r.exit} · ${hm(r.exitAt)} · ${EXIT_WORDS[r.exitWhy ?? ''] ?? r.exitWhy}`);
  const net = (r: BurstSellReplayRow) => <span className={tone(r.netInr)}>{r.status === 'open' ? '—' : signedInr(r.netInr)}</span>;
  return (
    <div className="grid gap-1.5">
      <SkippedBox on={skipped} onChange={setSkipped} />
      {narrow ? (
        <ul aria-label="Burst sells" className="m-0 grid list-none gap-2 p-0">
          {shown.map((r, i) => {
            const head = <>{showDay && `${DAY_OF.format(new Date(r.sellAt))} · `}{hm(r.triggerAt)} · {who(r)} · {r.burst} burst · R{r.ruleNo}</>;
            return r.status === 'skipped'
              ? <TradeCard key={i} head={head} right={<span className="text-muted-foreground">Skipped</span>} pairs={[]} foot={<>{r.skipWhy} · {r.hits} hits</>} />
              : <TradeCard key={i} head={head} right={net(r)} pairs={[['Sold', `${r.strike === null ? '—' : strikeWords(r.strike)} ${r.side}`], ['Lots', r.lots], ['At', `${r.entry} · ${hm(r.sellAt)}`], ['Margin', inr(r.marginInr)]]} foot={<>Bought back: {out(r)}</>} />;
          })}
        </ul>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border">
          <table className="w-full min-w-[760px] border-collapse text-[12.5px] tabular-nums [&_td]:border [&_td]:border-border/70 [&_td]:px-2 [&_th]:border [&_th]:border-border/70 [&_th]:px-2" aria-label="Burst sells">
            <thead className="bg-muted/50">
              <tr className="text-[10.5px] uppercase tracking-[0.5px] text-muted-foreground">
                {[...(showDay ? ['Day'] : []), 'Rule', 'Account', 'Burst', 'Sold', 'Margin', 'Bought back'].map((h) => <th key={h} className="py-1.5 text-left font-semibold">{h}</th>)}
                <th className="py-1.5 text-right font-semibold">Net ₹</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r, i) => (
                <tr key={i} className={cn('odd:bg-muted/15', r.status === 'skipped' && 'text-muted-foreground')}>
                  {showDay && <td className="py-1.5 text-left">{DAY_OF.format(new Date(r.sellAt))}</td>}
                  <td className="py-1.5 text-left">R{r.ruleNo}</td>
                  <td className="py-1.5 text-left">{who(r)}</td>
                  <td className="py-1.5 text-left">{r.burst} {hm(r.triggerAt)} · {r.hits} hits</td>
                  {r.status === 'skipped'
                    ? <td className="py-1.5 text-left" colSpan={4}>Skipped: {r.skipWhy}</td>
                    : <>
                      <td className="py-1.5 text-left">{r.strike === null ? '—' : strikeWords(r.strike)} {r.side} · {r.lots} lot{r.lots === 1 ? '' : 's'} at {r.entry} · {hm(r.sellAt)}</td>
                      <td className="py-1.5 text-left">{inr(r.marginInr)} at {r.leverage}×</td>
                      <td className="py-1.5 text-left">{out(r)}</td>
                      <td className="py-1.5 text-right">{net(r)}</td>
                    </>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
