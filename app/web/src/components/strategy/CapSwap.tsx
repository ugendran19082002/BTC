import { useEffect, useState, type ReactNode } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import {
  CAP_SWAP_DEFAULT, CAP_SWAP_MAX_PCT, CAP_SWAP_MAX_PER_MIN, CAP_SWAP_MIN_PCT,
  SIGNAL_SWAP_DAY, SIGNAL_SWAP_DEFAULT, SIGNAL_SWAP_MAX_PCT, SIGNAL_SWAP_MAX_SESSIONS, SIGNAL_SWAP_MIN_PCT, swapSessionsOf,
  type CapSwap as Swap, type SignalSwap as SignalSwapSetting, type SwapSession,
} from '@/types/strategy';

/**
 * The account's two swaps, each a pill beside the re-entry one opening to the switch, the % kept (its levels one tap
 * away) and the most a minute:
 *
 *   Swap at full cap (owner, 16 Nov 2026: "swap button vachu kudu ui ... user friendly"): when the account's "at most open"
 *     -- or a side's -- is full, the open sale that has kept the most of its premium, if that is the % set or more, is
 *     bought back and the new signal sold in its place. Server `CAP_SWAP_KEY`.
 *   Swap on every signal (owner, 20 Nov 2026: "every new signal swap nadakra maari, tgt 80, 90% editable"): under the cap,
 *     a new signal first buys back the sale that has kept the % set or more, then is sold; none that far, sold as ever.
 *     Server `SIGNAL_SWAP_KEY`.
 */

type Kind = {
  title: string;
  tip: string;
  heading: string;
  body: ReactNode;
  quick: readonly number[];
  min: number;
  max: number;
  def: Readonly<Swap>;
  note: string;
};

const KINDS: Record<'cap' | 'every', Kind> = {
  cap: {
    title: 'Swap at full cap',
    tip: 'When the account (or a side) is full, a trade that has already kept this much of its premium is bought back, so the new signal can be sold in its place.',
    heading: 'When "at most open" is full',
    body: (
      <>
        Instead of skipping a new signal, buy back the open trade that has kept the most of its premium, if it has
        kept at least this much, and sell the new signal in its place. The number of open trades stays the same.
        If a side (CE or PE) is the full one, only a trade on that side is swapped.
      </>
    ),
    /** The levels studied (docs/research/2026-11-16-held-swap*), one tap each. */
    quick: [60, 70, 75, 80],
    min: CAP_SWAP_MIN_PCT,
    max: CAP_SWAP_MAX_PCT,
    def: CAP_SWAP_DEFAULT,
    note: 'Tested 1 Oct – 16 Nov: 70% kept +₹7,461, 75% +₹5,603, 80% +₹3,843 over the period. Works only while auto-trading is on.',
  },
  every: {
    title: 'Swap on every signal',
    tip: 'On every new signal (the account not full), a trade that has already kept this much of its premium is bought back first, then the new signal is sold. None that far: the signal is sold as usual.',
    heading: 'On every new signal',
    body: (
      <>
        Before a new signal is sold, buy back the open trade that has kept the most of its premium, if it has kept at
        least this much (either side), then sell the new signal: one out, one in. If none has, the new signal is sold as
        usual. When &ldquo;at most open&rdquo; is full, &ldquo;Swap at full cap&rdquo; decides instead.
      </>
    ),
    quick: [80, 85, 90, 95],
    min: SIGNAL_SWAP_MIN_PCT,
    max: SIGNAL_SWAP_MAX_PCT,
    def: SIGNAL_SWAP_DEFAULT,
    note: 'Off by default. Each row: from and to (IST, both minutes in), the % kept then; where two rows meet the later one counts. Works only while auto-trading is on.',
  },
};

function SwapSetting({ kind, swap, busy, onSave }: {
  kind: Kind;
  /** The account's setting as saved. */
  swap: Swap;
  busy?: boolean;
  /** The setting to keep; null, back to the default (off). */
  onSave: (swap: Swap | null) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [on, setOn] = useState(swap.on);
  const [pctText, setPctText] = useState(String(swap.pct));
  const [perMinText, setPerMinText] = useState(String(swap.perMin));
  useEffect(() => {
    if (!open) { setOn(swap.on); setPctText(String(swap.pct)); setPerMinText(String(swap.perMin)); }
  }, [open, swap.on, swap.pct, swap.perMin]);
  const pctProblemOf = (text: string): string | null => {
    const n = Number(text);
    return /^\d+$/.test(text.trim()) && n >= kind.min && n <= kind.max ? null : `A whole % from ${kind.min} to ${kind.max}.`;
  };
  const perMinProblemOf = (text: string): string | null => {
    const n = Number(text);
    return /^\d+$/.test(text.trim()) && n >= 1 && n <= CAP_SWAP_MAX_PER_MIN ? null : `Swaps a minute: 1 to ${CAP_SWAP_MAX_PER_MIN}.`;
  };
  const problem = pctProblemOf(pctText) ?? perMinProblemOf(perMinText);
  const pct = Number(pctText);
  const perMin = Number(perMinText);
  const edited = on !== swap.on || pct !== swap.pct || perMin !== swap.perMin;
  const save = async (s: Swap | null) => { if (await onSave(s)) setOpen(false); };
  const tone = 'var(--up)';
  // The example in words: a sale at 20 with this % kept is bought back at or under this price.
  const exampleAt = problem ? null : Math.round(20 * (1 - pct / 100) * 10) / 10;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className="desk-badge-pill inline-flex cursor-pointer items-center gap-1.5"
        title={kind.tip}
        style={swap.on
          ? { background: `color-mix(in srgb, ${tone} 12%, transparent)`, color: tone, border: `1px solid color-mix(in srgb, ${tone} 30%, transparent)` }
          : { background: 'color-mix(in srgb, var(--text) 5%, transparent)', color: 'var(--text)', border: '1px solid var(--line)' }}
      >
        <span>{kind.title}</span>
        <span className={cn(!swap.on && 'text-muted-foreground')}>
          {swap.on ? `on · ${swap.pct}% kept · max ${swap.perMin}/min` : 'off'}
        </span>
      </PopoverTrigger>
      <PopoverContent aria-label={kind.title} className="w-[19rem]">
        <p className="m-0 mb-1.5 text-[12.5px] font-semibold leading-snug">{kind.heading}</p>
        <p className="m-0 mb-2 text-[12px] leading-snug text-muted-foreground">{kind.body}</p>
        <label className="mb-2.5 flex items-center gap-2 text-[12.5px]">
          <input type="checkbox" checked={on} disabled={busy} onChange={(e) => setOn(e.target.checked)} />
          On
        </label>
        <div className="mb-1.5 text-[12px]">Swap a trade that has kept at least</div>
        <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
          {kind.quick.map((q) => (
            <button
              key={q} type="button" disabled={busy} aria-pressed={pct === q} onClick={() => setPctText(String(q))}
              className={cn('m-0 h-7 appearance-none rounded-md border border-solid px-2.5 font-[inherit] text-[12px] tabular-nums',
                pct === q ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-transparent text-foreground')}
            >
              {q}%
            </button>
          ))}
          {/* The box and its sign kept together on one line. */}
          <span className="inline-flex items-center gap-1 whitespace-nowrap">
            <input
              aria-label="Premium kept, per cent" inputMode="numeric" value={pctText} disabled={busy}
              onChange={(e) => setPctText(e.target.value.replace(/[^0-9]/g, '').slice(0, 2))}
              className={cn('m-0 h-7 w-10 rounded border border-solid border-border bg-[var(--bg)] px-1.5 text-right font-[inherit] text-[12px] tabular-nums text-foreground', pctProblemOf(pctText) && 'border-[var(--down)]')}
            />
            <span className="text-[12px]">%</span>
          </span>
        </div>
        <p aria-label="Example" className="m-0 mb-2.5 text-[11.5px] tabular-nums text-muted-foreground">
          {exampleAt !== null ? `e.g. sold at 20 → swapped once it can be bought back at ${exampleAt} or less` : ' '}
        </p>
        <label className="flex items-center gap-2 text-[12px]">
          <span>At most</span>
          <input
            aria-label="Swaps a minute" inputMode="numeric" value={perMinText} disabled={busy}
            onChange={(e) => setPerMinText(e.target.value.replace(/[^0-9]/g, '').slice(0, 3))}
            className={cn('m-0 h-7 w-12 rounded border border-solid border-border bg-[var(--bg)] px-1.5 text-right font-[inherit] text-[12px] tabular-nums text-foreground', perMinProblemOf(perMinText) && 'border-[var(--down)]')}
          />
          <span>swaps a minute</span>
        </label>
        <p className="m-0 mt-2 text-[11.5px] leading-snug text-muted-foreground">{kind.note}</p>
        {problem && <p role="alert" className="m-0 mt-2 text-[11.5px] text-[var(--down)]">{problem}</p>}
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          <button type="button" disabled={busy || problem !== null || !edited} onClick={() => void save({ on, pct, perMin })}
                  className="m-0 h-8 appearance-none rounded-md border-0 bg-primary px-3 font-[inherit] text-[12px] font-semibold text-primary-foreground disabled:opacity-50">
            Save
          </button>
          <button type="button" disabled={busy || (!swap.on && swap.pct === kind.def.pct && swap.perMin === kind.def.perMin)} onClick={() => void save(null)}
                  className="m-0 h-8 appearance-none rounded-md border border-solid border-border bg-transparent px-3 font-[inherit] text-[12px] text-muted-foreground disabled:opacity-50">
            Defaults (off)
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

type Props = { swap: Swap; busy?: boolean; onSave: (swap: Swap | null) => Promise<boolean> };

/** Swap at full cap: `CAP_SWAP_KEY`. */
export function CapSwap(p: Props) {
  return <SwapSetting kind={KINDS.cap} {...p} />;
}

const minOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const hhmmOf = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const sortRows = <T extends { from: string }>(rows: readonly T[]): T[] => [...rows].sort((a, b) => a.from.localeCompare(b.from));
/** "75%" for one row over the day; "81→74% by time (6 rows)" for more. */
export const signalSwapWords = (s: SignalSwapSetting): string => {
  const rows = sortRows(swapSessionsOf(s));
  if (rows.length === 1) {
    const r = rows[0]!;
    return r.from === SIGNAL_SWAP_DAY.from && r.to === SIGNAL_SWAP_DAY.to ? `${r.pct}% kept` : `${r.pct}% kept ${r.from}–${r.to}`;
  }
  const first = rows[0]!.pct, last = rows[rows.length - 1]!.pct;
  return `${first === last ? `${first}%` : `${first}→${last}%`} by time (${rows.length} rows)`;
};
type RowText = { from: string; to: string; pct: string };
/** Why the rows cannot be saved, in words, as the server says it; null when they can. */
const rowsProblemOf = (rows: readonly RowText[]): string | null => {
  if (!rows.length) return 'Keep at least one time row.';
  if (rows.length > SIGNAL_SWAP_MAX_SESSIONS) return `At most ${SIGNAL_SWAP_MAX_SESSIONS} time rows.`;
  for (const r of rows) {
    if (!HHMM.test(r.from) || !HHMM.test(r.to)) return 'Each row needs a from and a to time.';
    if (minOf(r.from) >= minOf(r.to)) return `${r.from}–${r.to}: the to must be after the from.`;
    const n = Number(r.pct);
    if (!/^\d+$/.test(r.pct.trim()) || n < SIGNAL_SWAP_MIN_PCT || n > SIGNAL_SWAP_MAX_PCT) return `A whole % from ${SIGNAL_SWAP_MIN_PCT} to ${SIGNAL_SWAP_MAX_PCT}.`;
  }
  const s = sortRows(rows);
  for (let i = 1; i < s.length; i++) {
    if (minOf(s[i]!.from) < minOf(s[i - 1]!.to)) return `${s[i - 1]!.from}–${s[i - 1]!.to} and ${s[i]!.from}–${s[i]!.to} overlap.`;
  }
  return null;
};
/** The stretches of the signal day no row covers (no swap then), e.g. "11:00–12:00". */
const gapsOf = (rows: readonly RowText[]): string[] => {
  const out: string[] = [];
  let at = minOf(SIGNAL_SWAP_DAY.from);
  for (const r of sortRows(rows)) {
    if (minOf(r.from) > at + 1) out.push(`${hhmmOf(at)}–${r.from}`);
    at = Math.max(at, minOf(r.to));
  }
  if (at < minOf(SIGNAL_SWAP_DAY.to)) out.push(`${hhmmOf(at)}–${SIGNAL_SWAP_DAY.to}`);
  return out;
};
const textRows = (s: SignalSwapSetting): RowText[] => sortRows(swapSessionsOf(s)).map((r) => ({ from: r.from, to: r.to, pct: String(r.pct) }));

/**
 * Swap on every signal (owner, 20 Nov 2026) with its share by time of day (owner, 30 Nov 2026: "session based from to
 * then % row add pandra mari venum, already iruntha 7 to 5.29 % set paniru"): rows of from → to → %, one added at a tap
 * (the last row split in two), one taken off at a tap; a setting from before the rows shows as its one row, 07:00 to
 * 17:29. Server `SIGNAL_SWAP_KEY`.
 */
export function SignalSwap({ swap, busy, onSave }: { swap: SignalSwapSetting; busy?: boolean; onSave: (swap: SignalSwapSetting | null) => Promise<boolean> }) {
  const kind = KINDS.every;
  const [open, setOpen] = useState(false);
  const [on, setOn] = useState(swap.on);
  const [rows, setRows] = useState<RowText[]>(() => textRows(swap));
  const [perMinText, setPerMinText] = useState(String(swap.perMin));
  const savedRows = JSON.stringify(textRows(swap));
  useEffect(() => {
    if (!open) { setOn(swap.on); setRows(JSON.parse(savedRows) as RowText[]); setPerMinText(String(swap.perMin)); }
  }, [open, swap.on, swap.perMin, savedRows]);
  const perMinProblem = /^\d+$/.test(perMinText.trim()) && Number(perMinText) >= 1 && Number(perMinText) <= CAP_SWAP_MAX_PER_MIN
    ? null : `Swaps a minute: 1 to ${CAP_SWAP_MAX_PER_MIN}.`;
  const problem = rowsProblemOf(rows) ?? perMinProblem;
  const perMin = Number(perMinText);
  const edited = on !== swap.on || perMin !== swap.perMin || JSON.stringify(rows) !== savedRows;
  const gaps = problem ? [] : gapsOf(rows);
  const def = SIGNAL_SWAP_DEFAULT;
  const atDefault = !swap.on && swap.perMin === def.perMin && JSON.stringify(textRows(swap)) === JSON.stringify(textRows(def));
  const set = (i: number, k: keyof RowText, v: string) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  // A row added splits the last one at its middle, on the half hour: the day stays covered, each half at the same %.
  const addRow = () => setRows((rs) => {
    const s = sortRows(rs), last = s[s.length - 1];
    if (!last || !HHMM.test(last.from) || !HHMM.test(last.to) || minOf(last.to) - minOf(last.from) < 2) return [...s, { from: '', to: '', pct: last?.pct ?? '75' }];
    const a = minOf(last.from), b = minOf(last.to);
    let mid = Math.round((a + b) / 2 / 30) * 30;
    if (mid <= a || mid >= b) mid = Math.floor((a + b) / 2);
    return [...s.slice(0, -1), { ...last, to: hhmmOf(mid) }, { from: hhmmOf(mid), to: last.to, pct: last.pct }];
  });
  const save = async (s: SignalSwapSetting | null) => { if (await onSave(s)) setOpen(false); };
  const sessions = (): SwapSession[] => sortRows(rows).map((r) => ({ from: r.from, to: r.to, pct: Number(r.pct) }));
  const tone = 'var(--up)';
  const input = 'm-0 h-7 rounded border border-solid border-border bg-[var(--bg)] px-1 font-[inherit] text-[12px] tabular-nums text-foreground';

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className="desk-badge-pill inline-flex cursor-pointer items-center gap-1.5"
        title={kind.tip}
        style={swap.on
          ? { background: `color-mix(in srgb, ${tone} 12%, transparent)`, color: tone, border: `1px solid color-mix(in srgb, ${tone} 30%, transparent)` }
          : { background: 'color-mix(in srgb, var(--text) 5%, transparent)', color: 'var(--text)', border: '1px solid var(--line)' }}
      >
        <span>{kind.title}</span>
        <span className={cn(!swap.on && 'text-muted-foreground')}>
          {swap.on ? `on · ${signalSwapWords(swap)} · max ${swap.perMin}/min` : 'off'}
        </span>
      </PopoverTrigger>
      <PopoverContent aria-label={kind.title} className="w-[22rem]">
        <p className="m-0 mb-1.5 text-[12.5px] font-semibold leading-snug">{kind.heading}</p>
        <p className="m-0 mb-2 text-[12px] leading-snug text-muted-foreground">{kind.body}</p>
        <label className="mb-2.5 flex items-center gap-2 text-[12.5px]">
          <input type="checkbox" checked={on} disabled={busy} onChange={(e) => setOn(e.target.checked)} />
          On
        </label>
        <div className="mb-1.5 text-[12px]">Swap a trade that has kept at least, by time (IST)</div>
        <div role="table" aria-label="Swap by time" className="mb-1.5 flex flex-col gap-1">
          <div role="row" className="grid grid-cols-[1fr_1fr_4.2rem_1.6rem] gap-1 text-[11px] text-muted-foreground">
            <span role="columnheader">From</span><span role="columnheader">To</span><span role="columnheader">Kept</span><span />
          </div>
          {rows.map((r, i) => (
            <div role="row" key={i} className="grid grid-cols-[1fr_1fr_4.2rem_1.6rem] items-center gap-1">
              <input type="time" step={60} aria-label={`Row ${i + 1} from`} value={r.from} disabled={busy} onChange={(e) => set(i, 'from', e.target.value)} className={input} />
              <input type="time" step={60} aria-label={`Row ${i + 1} to`} value={r.to} disabled={busy} onChange={(e) => set(i, 'to', e.target.value)} className={input} />
              <span className="inline-flex items-center gap-1 whitespace-nowrap">
                <input
                  aria-label={`Row ${i + 1} kept, per cent`} inputMode="numeric" value={r.pct} disabled={busy}
                  onChange={(e) => set(i, 'pct', e.target.value.replace(/[^0-9]/g, '').slice(0, 2))}
                  className={cn(input, 'w-10 text-right')}
                />
                <span className="text-[12px]">%</span>
              </span>
              <button
                type="button" aria-label={`Remove row ${i + 1}`} disabled={busy || rows.length <= 1}
                onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}
                className="m-0 h-7 appearance-none rounded border border-solid border-border bg-transparent p-0 font-[inherit] text-[12px] text-muted-foreground disabled:opacity-40"
              >
                ×
              </button>
            </div>
          ))}
        </div>
        <button
          type="button" disabled={busy || rows.length >= SIGNAL_SWAP_MAX_SESSIONS} onClick={addRow}
          className="m-0 mb-1.5 h-7 appearance-none rounded-md border border-dashed border-border bg-transparent px-2.5 font-[inherit] text-[12px] text-foreground disabled:opacity-50"
        >
          + Add row
        </button>
        {gaps.length > 0 && (
          <p aria-label="Not covered" className="m-0 mb-1.5 text-[11.5px] text-[var(--warn,#d4a017)]">
            No row for {gaps.join(', ')}: no swap then -- the signal is sold as usual.
          </p>
        )}
        <label className="mt-1 flex items-center gap-2 text-[12px]">
          <span>At most</span>
          <input
            aria-label="Swaps a minute" inputMode="numeric" value={perMinText} disabled={busy}
            onChange={(e) => setPerMinText(e.target.value.replace(/[^0-9]/g, '').slice(0, 3))}
            className={cn(input, 'w-12 px-1.5 text-right', perMinProblem && 'border-[var(--down)]')}
          />
          <span>swaps a minute</span>
        </label>
        <p className="m-0 mt-2 text-[11.5px] leading-snug text-muted-foreground">{kind.note}</p>
        {problem && <p role="alert" className="m-0 mt-2 text-[11.5px] text-[var(--down)]">{problem}</p>}
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          <button
            type="button" disabled={busy || problem !== null || !edited}
            onClick={() => { const ss = sessions(); void save({ on, pct: ss[0]!.pct, perMin, sessions: ss }); }}
            className="m-0 h-8 appearance-none rounded-md border-0 bg-primary px-3 font-[inherit] text-[12px] font-semibold text-primary-foreground disabled:opacity-50"
          >
            Save
          </button>
          <button type="button" disabled={busy || atDefault} onClick={() => void save(null)}
                  className="m-0 h-8 appearance-none rounded-md border border-solid border-border bg-transparent px-3 font-[inherit] text-[12px] text-muted-foreground disabled:opacity-50">
            Defaults (off)
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
