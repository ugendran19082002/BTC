import { useMemo, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import type { SignalCompare } from '@/api/replay';
import { REASON_WORDS } from '@/components/mobile/screens/StrategiesScreen';
import { cn } from '@/lib/utils';

/**
 * Taken and not taken, by reason, real beside replay (owner, 15 Dec 2026: "not taken filter skip count type wise new
 * section add real, replay ... user friendly", "taken venum and not taken venum with reason", "datatable user
 * friendly"): one table, three groups -- all signals, taken (and how each entered), not taken (each reason the
 * Strategies screen counts by) -- each row the desk's count and the replay's, their share of all, and the difference.
 * The reason rows sort by any column; chips show one group; "only rows that differ" hides the equal ones.
 *
 * Both sides cover the same account-days: those whose replay counted its signals. A day replayed before the count was
 * kept has the real side only, and the note under the table says how many such days there are.
 */

const REAL_C = 'var(--series-real)', REPLAY_C = 'var(--series-replay)';
const Dot = ({ c }: { c: string }) => <span aria-hidden className="inline-block size-2 shrink-0 rounded-full" style={{ background: c }} />;
const count = (n: number) => Math.round(n).toLocaleString('en-IN');
const pct = (n: number, all: number) => (all > 0 ? `${((100 * n) / all).toFixed(n * 1000 < all ? 2 : 1)}%` : '—');

const ENTRY_WORDS = { signal: 'On its own signal', swap: 'Swap entry (bought back an open sale)', sl: 'Re-entry after SL', tgt: 'Re-entry after target' } as const;

type Group = 'all' | 'taken' | 'not';
type Row = { key: string; label: string; group: Group; real: number; replay: number | null; head?: boolean; note?: string };
type SortKey = 'reason' | 'real' | 'replay' | 'diff';
type Sort = { key: SortKey; dir: 'asc' | 'desc' };

/** The table's rows: each group's head row, then its own (reasons with a count on either side only). */
export function signalRows(s: SignalCompare): Row[] {
  const rep = s.replay;
  const out: Row[] = [
    { key: 'all', label: 'All signals', group: 'all', real: s.real.all, replay: rep?.all ?? null, head: true },
    { key: 'taken', label: 'Taken', group: 'taken', real: s.real.taken, replay: rep?.taken ?? null, head: true },
  ];
  for (const k of ['signal', 'swap', 'sl', 'tgt'] as const) {
    const r = s.real.takenBy[k], p = rep ? rep.takenBy[k] : null;
    if (r === 0 && !p) continue;
    // The replay does not re-enter after an SL or a target: its 0 there is "not replayed", not "none".
    const notIn = rep !== null && (k === 'sl' || k === 'tgt');
    out.push({ key: `taken:${k}`, label: ENTRY_WORDS[k], group: 'taken', real: r, replay: notIn ? null : p, ...(notIn ? { note: 'not in the replay' } : {}) });
  }
  out.push({ key: 'not', label: 'Not taken', group: 'not', real: s.real.notTaken, replay: rep?.notTaken ?? null, head: true });
  const keys = new Set([...Object.keys(s.real.byReason), ...Object.keys(rep?.byReason ?? {})]);
  for (const k of keys) {
    const r = s.real.byReason[k] ?? 0, p = rep ? rep.byReason[k] ?? 0 : null;
    if (r === 0 && !p) continue;
    out.push({ key: `not:${k}`, label: (REASON_WORDS as Record<string, string>)[k] ?? k, group: 'not', real: r, replay: p });
  }
  return out;
}

const diffOf = (r: Row) => (r.replay === null ? null : r.replay - r.real);
function sortRows(rows: Row[], sort: Sort): Row[] {
  const val = (r: Row): number | string => sort.key === 'reason' ? r.label.toLowerCase() : sort.key === 'real' ? r.real
    : sort.key === 'replay' ? r.replay ?? -1 : Math.abs(diffOf(r) ?? -1);
  const sign = sort.dir === 'asc' ? 1 : -1;
  // Heads stay where they are; the rows under each sort among themselves.
  const out: Row[] = [];
  for (const g of ['all', 'taken', 'not'] as Group[]) {
    const mine = rows.filter((r) => r.group === g);
    out.push(...mine.filter((r) => r.head), ...mine.filter((r) => !r.head).sort((a, b) => {
      const x = val(a), y = val(b);
      return (typeof x === 'string' ? x.localeCompare(y as string) : x - (y as number)) * sign || a.label.localeCompare(b.label);
    }));
  }
  return out;
}

function Bars({ real, replay, top }: { real: number; replay: number | null; top: number }) {
  const bar = (v: number, c: string) => (
    <div className="h-[5px] w-full rounded-full bg-muted/50"><div className="h-full rounded-full" style={{ width: `${v > 0 ? Math.max(2, (v / top) * 100) : 0}%`, background: c }} /></div>
  );
  return <div className="grid w-[90px] gap-[3px]" aria-hidden>{bar(real, REAL_C)}{replay !== null ? bar(replay, REPLAY_C) : <div className="h-[5px]" />}</div>;
}

const SHOW: { key: 'every' | Group; label: string }[] = [
  { key: 'every', label: 'Everything' }, { key: 'taken', label: 'Taken' }, { key: 'not', label: 'Not taken' },
];

export function SignalsTable({ s, what }: { s: SignalCompare | undefined; what: string }) {
  const [sort, setSort] = useState<Sort>({ key: 'real', dir: 'desc' });
  const [show, setShow] = useState<'every' | Group>('every');
  const [differ, setDiffer] = useState(false);
  const rows = useMemo(() => (s ? sortRows(signalRows(s), sort) : []), [s, sort]);
  if (!s) return <p className="m-0 text-[12.5px] text-muted-foreground">The signal counts come with the next server update.</p>;
  const rep = s.replay;
  const shown = rows.filter((r) => (show === 'every' || r.group === show || r.group === 'all') && (!differ || r.head || diffOf(r) !== 0));
  const top = Math.max(1, ...rows.filter((r) => !r.head).flatMap((r) => [r.real, r.replay ?? 0]));
  const by = (key: SortKey) => setSort((x) => ({ key, dir: x.key === key ? (x.dir === 'desc' ? 'asc' : 'desc') : key === 'reason' ? 'asc' : 'desc' }));
  const Th = ({ k, children, className }: { k: SortKey; children: ReactNode; className?: string }) => (
    <th className={cn('py-2 font-semibold', className)} aria-sort={sort.key === k ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button type="button" onClick={() => by(k)} className="inline-flex items-center gap-1 uppercase hover:text-foreground">
        {children}
        {sort.key === k ? (sort.dir === 'asc' ? <ArrowUp size={11} aria-hidden /> : <ArrowDown size={11} aria-hidden />) : <ArrowUpDown size={11} aria-hidden className="opacity-40" />}
      </button>
    </th>
  );
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
        {SHOW.map((x) => (
          <button key={x.key} type="button" aria-pressed={show === x.key} onClick={() => setShow(x.key)}
            className={cn('rounded-full border px-2.5 py-0.5', show === x.key ? 'border-[var(--accent)] bg-[var(--accent)]/15 text-foreground' : 'border-border text-muted-foreground hover:text-foreground')}>
            {x.label}
          </button>
        ))}
        {rep && (
          <label className="ml-1 inline-flex items-center gap-1.5 text-muted-foreground">
            <input type="checkbox" checked={differ} onChange={(e) => setDiffer(e.target.checked)} /> Only rows that differ
          </label>
        )}
        <span className="text-[11.5px] text-muted-foreground min-[761px]:ml-auto">Tap a column to sort the rows under each heading</span>
      </div>
      <div className="max-h-[560px] overflow-auto rounded-xl border border-border">
        <table className="w-full border-collapse text-[13px] tabular-nums min-[761px]:min-w-[640px] [&_td]:border-t [&_td]:border-border/60 [&_td]:px-1.5 min-[761px]:[&_td]:px-2.5" aria-label={`Signals taken and not taken: ${what}`}>
          <thead className="sticky top-0 z-[1] bg-[var(--card)]">
            <tr className="text-[10.5px] tracking-[0.5px] text-muted-foreground [&_th]:px-1.5 min-[761px]:[&_th]:px-2.5">
              <Th k="reason" className="text-left">Reason</Th>
              <Th k="real" className="text-right"><Dot c={REAL_C} />Real</Th>
              <th className="py-2 text-right font-semibold uppercase max-[760px]:hidden">% of all</th>
              <Th k="replay" className="text-right"><Dot c={REPLAY_C} />Replay</Th>
              <th className="py-2 text-right font-semibold uppercase max-[760px]:hidden">% of all</th>
              <Th k="diff" className="text-right">Replay − real</Th>
              <th className="py-2 max-[760px]:hidden" aria-label="Bars" />
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => {
              const d = diffOf(r);
              return (
                <tr key={r.key} className={cn(r.head ? 'bg-muted/40 font-semibold' : 'hover:bg-muted/25')}>
                  <td className={cn('py-1.5 text-left max-[760px]:whitespace-normal', !r.head && 'pl-3 text-muted-foreground min-[761px]:pl-6')}>
                    {r.label}{r.note && <span className="ml-1.5 text-[11px] font-normal">({r.note})</span>}
                  </td>
                  <td className="py-1.5 text-right">{count(r.real)}</td>
                  <td className="py-1.5 text-right text-[12px] text-muted-foreground max-[760px]:hidden">{r.key === 'all' ? '' : pct(r.real, s.real.all)}</td>
                  <td className="py-1.5 text-right">{r.replay === null ? <span className="text-muted-foreground">—</span> : count(r.replay)}</td>
                  <td className="py-1.5 text-right text-[12px] text-muted-foreground max-[760px]:hidden">{r.replay === null || r.key === 'all' ? '' : pct(r.replay, rep?.all ?? 0)}</td>
                  <td className={cn('py-1.5 text-right', d !== null && d !== 0 && 'text-foreground')}>
                    {d === null ? <span className="text-muted-foreground">—</span> : d === 0 ? <span className="text-muted-foreground">same</span> : `${d > 0 ? '+' : '−'}${count(Math.abs(d))}`}
                  </td>
                  <td className="py-1.5 max-[760px]:hidden">{!r.head && <Bars real={r.real} replay={r.replay} top={top} />}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="m-0 text-[11.5px] text-muted-foreground">
        {rep
          ? <>Both sides over the same <b className="text-foreground">{s.accountDays}</b> account-day{s.accountDays === 1 ? '' : 's'}. One signal can be not taken for two reasons and is then under each. </>
          : <>Real only: no day here was replayed since the replay started counting its signals (15 Dec). Replay these days to fill the replay side. </>}
        {rep && s.uncounted > 0 && <>{s.uncounted} more account-day{s.uncounted === 1 ? ' was' : 's were'} replayed before the count and {s.uncounted === 1 ? 'is' : 'are'} left out until replayed again. </>}
        {rep && s.outside > 0 && <>The replay also saw {count(s.outside)} signals outside the strategies' hours, which the desk does not write down; they are not in "All signals".</>}
      </p>
    </div>
  );
}

