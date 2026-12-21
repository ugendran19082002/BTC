import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { History, Maximize2, Minimize2, Play, RotateCcw, Square } from 'lucide-react';
import {
  EXIT_KINDS, EXIT_LABEL, askRun, cancelRun, getCalendar, getCompare, getReplayBurst, getReplayBurstSell, getRuns, getSaved, getTimeline, getTrades, labelSaved,
  type BurstReplay, type BurstSellReplay, type CalendarMarks, type Compare, type CompareDay, type DayState, type DaySummary, type ExitKind, type Range, type ReplayRun, type ReplayTrade, type Runs as RunsAnswer,
  type SavedReplay, type SettingChange, type SettingDiff, type With,
} from '@/api/replay';
import { DateRangePicker, describeRange, istToday, presetOf, presetRange } from '@/components/ui/date-range-picker';
import { usePersisted } from '@/hooks/usePersisted';
import { SignalsTable } from './ReplaySignals';
import { BurstRows, BurstSummary, SellRows, SellSummary } from './ReplayBurst';
import { TradeCard, useNarrow } from '@/components/trade/burst-parts';
import { ALL_OPEN, Empty, FoldAll, Panel, PanelFolds, When, type FoldState } from '@/components/mobile/parts';
import { clock, inr, signedInr } from '@/lib/format';
import { cn } from '@/lib/utils';
import { segGroup, segItem } from '@/components/ui/segment';

/**
 * The Replay menu (owner, 15 Dec 2026): "real trades left, replay right, net / profit / loss / trades / SL hits / BTC
 * move exits / slow move exits counted and valued, a count clicked opens its trades with their in and out; same or
 * different; every day's setting changes as a timeline; a custom date filter; the 10-second book where it is kept,
 * else the 1-minute" -- and the same day "more user friendly": the totals as tiles, each kind of exit a card that opens
 * its trades, the two sides' trades matched (in both / real only / replay only), the setting changes grouped and in
 * words, and the replay button always on top. Since 17 Dec 2026 (owner: "replay menu screen upgrade user friendly, window
 * responsive") the parts fold and have quick links, the burst buys and burst sells each have a switch, and on a narrow
 * window every wide table is a list of cards.
 *
 * The replay side is worked out by the replay worker -- each night after the session, by the button here, or the
 * backfill -- with the settings that were live on that day, and read here from what it stored. Rupees after charges.
 */

const shift = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const toneCls = (n: number) => (n > 0.5 ? 'text-[var(--up)]' : n < -0.5 ? 'text-[var(--down)]' : 'text-muted-foreground');
/** Under a rupee apart reads as the same. */
export const sameOrDiff = (real: number, replay: number | null): 'same' | 'better' | 'worse' | null =>
  replay === null ? null : Math.abs(replay - real) < 1 ? 'same' : replay > real ? 'better' : 'worse';
/** Win % as the server sends it: already a per cent (69.9), not a fraction. */
const pctText = (x: number) => `${x.toFixed(1)}%`;
const count = (n: number) => n.toLocaleString('en-IN');
const DAY_FMT = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
/** "Mon 14 Dec". */
export const dayName = (d: string) => DAY_FMT.format(new Date(`${d}T12:00:00Z`));

export type Opened = { from: string; to: string; by: ExitKind | null; title: string };

// ---------------------------------------------------------------- the figures

type Line = { label: string; real: number; replay: number | null; money: boolean; open?: ExitKind | 'all' };

/** The figures in rows: real, replay, the difference. A count is a button onto its trades. */
export function linesOf(real: DaySummary, replay: DaySummary | null): Line[] {
  const out: Line[] = [
    { label: 'Net', real: real.net, replay: replay?.net ?? null, money: true },
    { label: 'Profit', real: real.profit, replay: replay?.profit ?? null, money: true },
    { label: 'Loss', real: real.loss, replay: replay?.loss ?? null, money: true },
    { label: 'Charges', real: -real.charges, replay: replay ? -replay.charges : null, money: true },
    { label: 'Trades', real: real.trades, replay: replay?.trades ?? null, money: false, open: 'all' },
    { label: 'Win %', real: real.winPct, replay: replay?.winPct ?? null, money: false },
  ];
  for (const k of EXIT_KINDS) {
    const a = real.byExit[k], b = replay?.byExit[k];
    if (a.n === 0 && (!b || b.n === 0)) continue;
    out.push({ label: EXIT_LABEL[k], real: a.n, replay: b?.n ?? null, money: false, open: k });
    out.push({ label: `${EXIT_LABEL[k]} ₹`, real: a.inr, replay: b?.inr ?? null, money: true });
  }
  return out;
}

function Badge({ tone, children }: { tone: 'up' | 'down' | 'dim' | 'accent'; children: ReactNode }) {
  const cls = { up: 'bg-[var(--up)]/15 text-[var(--up)]', down: 'bg-[var(--down)]/15 text-[var(--down)]', dim: 'bg-muted text-muted-foreground', accent: 'bg-[var(--accent)]/15 text-[var(--accent)]' }[tone];
  return <span className={cn('inline-block whitespace-nowrap rounded px-1.5 py-[1px] text-[11px] font-medium', cls)}>{children}</span>;
}
const DiffBadge = ({ real, replay }: { real: number; replay: number | null }) => {
  const s = sameOrDiff(real, replay);
  if (s === null) return <Badge tone="dim">not replayed</Badge>;
  if (s === 'same') return <Badge tone="dim">same</Badge>;
  return <Badge tone={s === 'better' ? 'up' : 'down'}>{signedInr(replay! - real)}</Badge>;
};

/** The two sides' own colours (styles.css --series-real / --series-replay): identity, never gain or loss. */
const REAL_C = 'var(--series-real)', REPLAY_C = 'var(--series-replay)';
const Dot = ({ c }: { c: string }) => <span aria-hidden className="inline-block size-2 shrink-0 rounded-full" style={{ background: c }} />;

/** Two thin bars, real and replay, to the larger of the two: how far apart they are at a glance. */
function PairBars({ real, replay }: { real: number; replay: number | null }) {
  const top = Math.max(Math.abs(real), Math.abs(replay ?? 0), 1e-9);
  const bar = (v: number, c: string) => (
    <div className="h-[5px] w-full rounded-full bg-muted/60"><div className="h-full rounded-full" style={{ width: `${Math.max(2, (Math.abs(v) / top) * 100)}%`, background: c }} /></div>
  );
  return <div className="mt-1.5 grid gap-[3px]" aria-hidden>{bar(real, REAL_C)}{replay !== null ? bar(replay, REPLAY_C) : <div className="h-[5px]" />}</div>;
}

/** Which way a figure reads: higher is better (net, profit, loss as a negative, win %), or neither (a count). */
type Better = 'higher' | 'none';
function verdict(real: number, replay: number | null, better: Better): 'better' | 'worse' | 'same' | null {
  if (replay === null) return null;
  if (better === 'none' || Math.abs(replay - real) < 0.5) return 'same';
  return replay > real ? 'better' : 'worse';
}
const STRIPE = { better: 'border-l-[var(--up)]', worse: 'border-l-[var(--down)]', same: 'border-l-[var(--muted)]', none: 'border-l-border' } as const;

/** One figure as a card: real and replay with their bars, the difference, and whether the replay did better. */
function Tile({ label, real, replay, money = true, fmt, onOpen, better = 'higher', hint }: {
  label: string; real: number; replay: number | null; money?: boolean; fmt?: (n: number) => string; onOpen?: () => void; better?: Better; hint?: string;
}) {
  const f = fmt ?? (money ? signedInr : count);
  const v = verdict(real, replay, better);
  const d = replay === null ? null : replay - real;
  const body = (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-[0.7px] text-muted-foreground">{label}</span>
        {v === 'better' && <Badge tone="up">replay better</Badge>}
        {v === 'worse' && <Badge tone="down">replay worse</Badge>}
        {onOpen && <span className="text-[10.5px] text-[var(--accent)]">open ›</span>}
      </div>
      <div className="mt-1.5 flex items-baseline justify-between gap-2">
        <span className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground"><Dot c={REAL_C} />Real</span>
        <b className={cn('text-[20px] leading-tight tabular-nums', money && toneCls(real))}>{f(real)}</b>
      </div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground"><Dot c={REPLAY_C} />Replay</span>
        <span className={cn('text-[16px] font-semibold tabular-nums', money && replay !== null && toneCls(replay))}>{replay === null ? '—' : f(replay)}</span>
      </div>
      <PairBars real={real} replay={replay} />
      <div className="mt-1.5 flex items-center justify-between border-t border-border/60 pt-1 text-[11.5px] tabular-nums text-muted-foreground">
        <span>{hint ?? 'replay − real'}</span>
        <span className={cn(money && d !== null && toneCls(d), 'font-medium')}>
          {d === null ? 'not replayed' : label === 'Win %' ? `${d >= 0 ? '+' : ''}${d.toFixed(1)} pts` : money ? signedInr(d) : `${d > 0 ? '+' : ''}${count(d)}`}
        </span>
      </div>
    </>
  );
  const cls = cn('min-w-0 rounded-xl border border-l-4 border-border bg-muted/25 p-3 text-left shadow-sm', STRIPE[v ?? 'none']);
  return onOpen
    ? <button type="button" className={cn(cls, 'cursor-pointer transition-colors hover:border-[var(--accent)] hover:bg-muted/40')} onClick={onOpen} aria-label={`Open ${label}`}>{body}</button>
    : <div className={cls}>{body}</div>;
}

function Tiles({ real, replay, onOpen }: { real: DaySummary; replay: DaySummary | null; onOpen: (by: ExitKind | null, title: string) => void }) {
  const avg = (x: DaySummary | null) => (x && x.trades ? x.net / x.trades : null);
  const ra = avg(real), pa = avg(replay);
  return (
    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 xl:grid-cols-6">
      <Tile label="Net" real={real.net} replay={replay?.net ?? null} />
      <Tile label="Profit" real={real.profit} replay={replay?.profit ?? null} />
      <Tile label="Loss" real={real.loss} replay={replay?.loss ?? null} hint="less loss is better" />
      <Tile label="Trades" real={real.trades} replay={replay?.trades ?? null} money={false} better="none" onOpen={() => onOpen(null, 'All trades')} />
      <Tile label="Win %" real={real.winPct} replay={replay?.winPct ?? null} money={false} fmt={pctText} />
      <Tile label="Net a trade" real={ra ?? 0} replay={pa} fmt={(n) => `${n >= 0 ? '+' : '−'}₹${Math.abs(n).toFixed(2)}`} />
    </div>
  );
}

/** Each kind of exit a card: how many, what they made and a trade's average, on both sides. A card opens its trades. */
function ExitCards({ real, replay, onOpen }: { real: DaySummary; replay: DaySummary | null; onOpen: (by: ExitKind, title: string) => void }) {
  const kinds = EXIT_KINDS.filter((k) => real.byExit[k].n > 0 || (replay?.byExit[k].n ?? 0) > 0);
  if (kinds.length === 0) return null;
  const per = (x: { n: number; inr: number }) => (x.n ? `${x.inr / x.n >= 0 ? '+' : '−'}₹${Math.abs(x.inr / x.n).toFixed(1)} each` : '');
  return (
    <div className="mt-2.5 grid grid-cols-2 gap-2.5 sm:grid-cols-3 xl:grid-cols-6">
      {kinds.map((k) => {
        const a = real.byExit[k], b = replay?.byExit[k] ?? null;
        const v = verdict(a.inr, b ? b.inr : null, 'higher');
        return (
          <button key={k} type="button" onClick={() => onOpen(k, EXIT_LABEL[k])} aria-label={`Open ${EXIT_LABEL[k]}`}
            className={cn('min-w-0 cursor-pointer rounded-xl border border-l-4 border-border bg-muted/25 p-2.5 text-left text-[12.5px] tabular-nums shadow-sm transition-colors hover:border-[var(--accent)] hover:bg-muted/40', STRIPE[v ?? 'none'])}>
            <div className="mb-1 flex items-center justify-between gap-1"><b className="text-[13px]">{EXIT_LABEL[k]}</b><span className="text-[10.5px] text-[var(--accent)]">open ›</span></div>
            <div className="flex items-baseline justify-between gap-1"><span className="flex items-center gap-1.5 text-muted-foreground"><Dot c={REAL_C} />{count(a.n)}</span><span className={toneCls(a.inr)}>{signedInr(a.inr)}</span></div>
            <div className="flex items-baseline justify-between gap-1"><span className="flex items-center gap-1.5 text-muted-foreground"><Dot c={REPLAY_C} />{b ? count(b.n) : '—'}</span><span className={b ? toneCls(b.inr) : 'text-muted-foreground'}>{b ? signedInr(b.inr) : '—'}</span></div>
            <PairBars real={a.n} replay={b ? b.n : null} />
            <div className="mt-1 flex justify-between text-[10.5px] text-muted-foreground"><span>{per(a)}</span><span>{b ? per(b) : ''}</span></div>
          </button>
        );
      })}
    </div>
  );
}

/** Every figure in rows, for reading across: real, replay, the difference. */
function CompareTable({ real, replay, onOpen }: { real: DaySummary; replay: DaySummary | null; onOpen: (by: ExitKind | null, label: string) => void }) {
  const lines = linesOf(real, replay);
  const fmt = (l: Line, v: number | null) => v === null ? '—' : l.money ? inr(v) : l.label === 'Win %' ? pctText(v) : count(v);
  const diff = (l: Line) => {
    if (l.replay === null) return '—';
    const d = l.replay - l.real;
    if (l.label === 'Win %') return `${d >= 0 ? '+' : ''}${d.toFixed(1)} pts`;
    return l.money ? signedInr(d) : `${d > 0 ? '+' : ''}${count(d)}`;
  };
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[420px] text-[13px] tabular-nums" aria-label="Real and replay">
        <thead>
          <tr className="text-[11px] uppercase tracking-[0.6px] text-muted-foreground">
            <th className="py-1 text-left font-medium" />
            <th className="py-1 text-right font-medium">Real</th>
            <th className="py-1 text-right font-medium">Replay</th>
            <th className="py-1 text-right font-medium">Replay − real</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => {
            const open = l.open;
            const cell = (v: number | null) => open && v !== null && v > 0
              ? <button type="button" className="cursor-pointer border-0 bg-transparent p-0 text-right font-[inherit] text-[var(--accent)] underline decoration-dotted"
                  onClick={() => onOpen(open === 'all' ? null : open, l.label)}>{fmt(l, v)}</button>
              : fmt(l, v);
            const d = l.replay === null ? 0 : l.replay - l.real;
            return (
              <tr key={l.label} className={cn('border-t border-border/50', l.label === 'Net' && 'font-semibold')}>
                <td className="py-1 pr-2 text-left text-muted-foreground">{l.label}</td>
                <td className={cn('py-1 text-right', l.money && toneCls(l.real))}>{cell(l.real)}</td>
                <td className={cn('py-1 text-right', l.money && l.replay !== null && toneCls(l.replay))}>{l.replay === null ? <span className="text-muted-foreground">not replayed</span> : cell(l.replay)}</td>
                <td className={cn('py-1 text-right', l.money && toneCls(d))}>{diff(l)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** The figures of a range or a day: tiles, exit cards, and every row behind a fold. */
function Figures({ real, replay, onOpen }: { real: DaySummary; replay: DaySummary | null; onOpen: (by: ExitKind | null, title: string) => void }) {
  const [rows, setRows] = useState(false);
  return (
    <>
      <Tiles real={real} replay={replay} onOpen={onOpen} />
      <ExitCards real={real} replay={replay} onOpen={onOpen} />
      <button type="button" className="mt-2 text-[12.5px] text-[var(--accent)]" onClick={() => setRows(!rows)} aria-expanded={rows}>
        {rows ? 'Hide every figure' : 'Every figure in a table'}
      </button>
      {rows && <div className="mt-1"><CompareTable real={real} replay={replay} onOpen={onOpen} /></div>}
    </>
  );
}

// ---------------------------------------------------------------- the trades

export type Pair = { real: ReplayTrade | null; replay: ReplayTrade | null };
const MATCH_MS = 3 * 60_000;
/**
 * The two sides' trades matched: the same account, side and strike, entered within three minutes of each other, the
 * nearest first. What is left over is real only (the replay did not take it) or replay only (the desk did not).
 */
export function pairTrades(real: readonly ReplayTrade[], replay: readonly ReplayTrade[]): Pair[] {
  const free = new Map<string, ReplayTrade[]>();
  const keyOf = (t: ReplayTrade) => `${t.account}|${t.side}|${t.strike}`;
  for (const t of replay) { const k = keyOf(t); (free.get(k) ?? free.set(k, []).get(k)!).push(t); }
  const out: Pair[] = [];
  for (const r of real) {
    const list = free.get(keyOf(r)) ?? [];
    let best = -1, bestGap = MATCH_MS + 1;
    list.forEach((t, i) => { const g = Math.abs(t.entryAt - r.entryAt); if (g < bestGap) { best = i; bestGap = g; } });
    if (best >= 0 && bestGap <= MATCH_MS) out.push({ real: r, replay: list.splice(best, 1)[0]! });
    else out.push({ real: r, replay: null });
  }
  for (const list of free.values()) for (const t of list) out.push({ real: null, replay: t });
  return out.sort((a, b) => (a.real ?? a.replay)!.entryAt - (b.real ?? b.replay)!.entryAt);
}

const held = (t: ReplayTrade) => {
  const m = Math.max(0, Math.round((t.exitAt - t.entryAt) / 60_000));
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
};
const shortWhy = (k: ExitKind) => EXIT_LABEL[k].replace(/ (hits|exits)$/, '').replace(/s$/, '').replace('Swaps', 'Swap');

function SideCells({ t }: { t: ReplayTrade | null }) {
  if (!t) return <td colSpan={4} className="py-1 text-center text-muted-foreground">not taken</td>;
  return (
    <>
      <td className="py-1 pr-1 whitespace-nowrap text-left"><When>{clock(t.entryAt)}</When>→<When>{clock(t.exitAt)}</When> <span className="text-muted-foreground">{held(t)}</span></td>
      <td className="py-1 pr-1 text-right whitespace-nowrap">{t.entry.toFixed(1)}→{t.exit === null ? '—' : t.exit.toFixed(1)}</td>
      <td className="py-1 pr-1 whitespace-nowrap text-left" title={t.reason}>{shortWhy(t.by)}</td>
      <td className={cn('py-1 pr-2 text-right whitespace-nowrap font-medium', toneCls(t.netInr))}>{signedInr(t.netInr)}</td>
    </>
  );
}

type Show = 'all' | 'both' | 'real' | 'replay' | 'differ';
const SHOW_LABEL: Record<Show, string> = { all: 'All', both: 'In both', differ: 'Different result', real: 'Real only', replay: 'Replay only' };

/** A count opened: every trade in it, real on the left and the replay on the right, matched line by line. */
function TradesOpened({ opened, account, names, onClose, onKind, w }: {
  opened: Opened; account: number | null; names: Map<number, string>; w: With; onClose: () => void; onKind: (by: ExitKind | null, title: string) => void;
}) {
  const [real, setReal] = useState<ReplayTrade[] | null>(null);
  const [rep, setRep] = useState<ReplayTrade[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [show, setShow] = useState<Show>('all');
  const [cut, setCut] = useState(false);
  const [limit, setLimit] = useState(300);
  const narrow = useNarrow();
  useEffect(() => {
    let live = true;
    setReal(null); setRep(null); setError(null); setLimit(300); setCut(false);
    const r = { from: opened.from, to: opened.to };
    // Both sides whole for the range, the kind picked here: a trade the replay closed another way is still matched.
    getTrades(r, account, 'real', null).then((x) => { if (live) { setReal(x.trades); if (x.total > x.trades.length) setCut(true); } }, (e: Error) => { if (live) setError(e.message); });
    getTrades(r, account, 'replay', null, w).then((x) => { if (live) { setRep(x.trades); if (x.total > x.trades.length) setCut(true); } }, (e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [opened.from, opened.to, account, w]);

  const pairs = useMemo(() => (real && rep ? pairTrades(real, rep) : null), [real, rep]);
  const ofKind = useMemo(() => pairs?.filter((p) => opened.by === null || p.real?.by === opened.by || p.replay?.by === opened.by) ?? null, [pairs, opened.by]);
  const shown = useMemo(() => ofKind?.filter((p) => {
    if (show === 'both') return p.real && p.replay;
    if (show === 'real') return p.real && !p.replay;
    if (show === 'replay') return !p.real && p.replay;
    if (show === 'differ') return p.real && p.replay && Math.abs(p.real.netInr - p.replay.netInr) >= 1;
    return true;
  }) ?? null, [ofKind, show]);
  const tally = (f: (p: Pair) => boolean) => ofKind?.filter(f).length ?? 0;
  const sum = (side: 'real' | 'replay') => (shown ?? []).reduce((s, p) => s + (p[side]?.netInr ?? 0), 0);
  const many = account === null;

  return (
    <Panel foldKey="trades" title={`${opened.title} · ${opened.from === opened.to ? dayName(opened.from) : `${dayName(opened.from)} – ${dayName(opened.to)}`}`}
      right={<button type="button" className="text-[12.5px] text-[var(--accent)]" onClick={onClose}>Close</button>}>
      <div className="mb-2 flex flex-wrap gap-1.5 text-[12px]">
        {([null, ...EXIT_KINDS] as (ExitKind | null)[]).map((k) => (
          <button key={k ?? 'all'} type="button" onClick={() => onKind(k, k ? EXIT_LABEL[k] : 'All trades')}
            className={cn('rounded-full border px-2 py-0.5', opened.by === k ? 'border-[var(--accent)] text-[var(--accent)]' : 'border-border text-muted-foreground')}>
            {k ? EXIT_LABEL[k] : 'All exits'}
          </button>
        ))}
      </div>
      {cut && <p className="m-0 mb-1 text-[12px] text-[var(--down)]">Too many trades for one list: only the first 20,000 of a side are here. Pick fewer days or one account.</p>}
      {error ? <Empty>Could not read the trades: {error}</Empty> : !shown ? <Empty>Reading the trades…</Empty> : (
        <>
          <div className="mb-2 flex flex-wrap gap-1.5 text-[12px]">
            {(['all', 'both', 'differ', 'real', 'replay'] as Show[]).map((s) => {
              const n = s === 'all' ? ofKind!.length : s === 'both' ? tally((p) => !!(p.real && p.replay)) : s === 'real' ? tally((p) => !!p.real && !p.replay)
                : s === 'replay' ? tally((p) => !p.real && !!p.replay) : tally((p) => !!(p.real && p.replay) && Math.abs(p.real!.netInr - p.replay!.netInr) >= 1);
              return (
                <button key={s} type="button" onClick={() => setShow(s)}
                  className={cn('rounded-full border px-2 py-0.5', show === s ? 'border-[var(--accent)] bg-[var(--accent)]/10 text-[var(--accent)]' : 'border-border text-muted-foreground')}>
                  {SHOW_LABEL[s]} {count(n)}
                </button>
              );
            })}
          </div>
          {shown.length === 0 ? <Empty>No trades here.</Empty> : narrow ? (
            <>
              <p className="m-0 mb-2 text-[12.5px]">{count(shown.length)} lines · real <b className={toneCls(sum('real'))}>{signedInr(sum('real'))}</b> · replay <b className={toneCls(sum('replay'))}>{signedInr(sum('replay'))}</b></p>
              <ul aria-label="Trades, real and replay" className="m-0 grid list-none gap-2 p-0">
                {shown.slice(0, limit).map((p, i) => {
                  const t = (p.real ?? p.replay)!;
                  const side = (x: ReplayTrade | null, name: string, c: string) => (
                    <div className="flex items-baseline justify-between gap-2 text-[12px] tabular-nums">
                      <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground"><Dot c={c} />{name}</span>
                      {x ? <span className="text-right"><When>{clock(x.entryAt)}</When>→<When>{clock(x.exitAt)}</When> · {x.entry.toFixed(1)}→{x.exit === null ? '—' : x.exit.toFixed(1)} · {shortWhy(x.by)} <b className={toneCls(x.netInr)}>{signedInr(x.netInr)}</b></span>
                        : <span className="text-muted-foreground">not taken</span>}
                    </div>
                  );
                  return (
                    <li key={i} className="grid gap-1 rounded-lg border border-solid border-border/60 bg-muted/25 px-3 py-2">
                      <div className="text-[13px]"><b>{t.strike.toLocaleString('en-US')} {t.side}</b>{t.lots !== 1 ? ` ×${t.lots}` : ''} <span className="text-[11px] text-muted-foreground">{opened.from !== opened.to ? `${dayName(t.day)} · ` : ''}{many ? `${names.get(t.account) ?? `#${t.account}`} · ` : ''}{t.method ?? ''}{t.tf ? ` ${t.tf}` : ''}</span></div>
                      {side(p.real, 'Real', REAL_C)}
                      {side(p.replay, 'Replay', REPLAY_C)}
                    </li>
                  );
                })}
              </ul>
              {shown.length > limit && <button type="button" className="mt-2 text-[12.5px] text-[var(--accent)]" onClick={() => setLimit(shown.length)}>Show all {count(shown.length)}</button>}
            </>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[820px] text-[12.5px] tabular-nums" aria-label="Trades, real and replay">
                <thead>
                  <tr className="text-[10.5px] uppercase tracking-[0.5px] text-muted-foreground">
                    <th className="py-1 text-left font-medium">Option</th>
                    <th colSpan={4} className="border-l border-border py-1 pl-2 text-left font-medium">Real · in → out · price · why · net</th>
                    <th colSpan={4} className="border-l border-border py-1 pl-2 text-left font-medium">Replay · in → out · price · why · net</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.slice(0, limit).map((p, i) => {
                    const t = (p.real ?? p.replay)!;
                    return (
                      <tr key={i} className="border-t border-border/40 [&>td:nth-child(2)]:border-l [&>td:nth-child(2)]:pl-2 [&>td:nth-child(6)]:border-l [&>td:nth-child(6)]:pl-2 [&>td]:border-border">
                        <td className="py-1 pr-2 whitespace-nowrap text-left">
                          <b>{t.strike.toLocaleString('en-US')} {t.side}</b>{t.lots !== 1 ? ` ×${t.lots}` : ''}
                          <div className="text-[11px] text-muted-foreground">{opened.from !== opened.to ? `${dayName(t.day)} · ` : ''}{many ? `${names.get(t.account) ?? `#${t.account}`} · ` : ''}{t.method ?? ''}{t.tf ? ` ${t.tf}` : ''}</div>
                        </td>
                        <SideCells t={p.real} />
                        <SideCells t={p.replay} />
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr className="border-t border-border font-semibold">
                    <td className="py-1 text-left">{count(shown.length)} lines</td>
                    <td colSpan={3} className="border-l border-border py-1 pl-2 text-right text-muted-foreground">real net</td>
                    <td className={cn('py-1 pr-2 text-right', toneCls(sum('real')))}>{signedInr(sum('real'))}</td>
                    <td colSpan={3} className="border-l border-border py-1 pl-2 text-right text-muted-foreground">replay net</td>
                    <td className={cn('py-1 pr-2 text-right', toneCls(sum('replay')))}>{signedInr(sum('replay'))}</td>
                  </tr>
                </tfoot>
              </table>
              {shown.length > limit && (
                <button type="button" className="mt-1 text-[12.5px] text-[var(--accent)]" onClick={() => setLimit(shown.length)}>Show all {count(shown.length)}</button>
              )}
            </div>
          )}
        </>
      )}
    </Panel>
  );
}

// ---------------------------------------------------------------- the setting changes

/** What a setting or a strategy field is called on the screens, where it is known. */
const FIELD_WORDS: Record<string, string> = {
  'config.takeProfitPct': 'Target', 'config.targetSteps': 'Target steps', 'config.stopLossPct': 'Stop loss', 'config.stopSteps': 'Stop steps',
  'config.signal.methods': 'Methods', 'config.delta.max': 'Max delta', 'config.minPremiumUsd': 'Min premium $', 'config.maxCrossSpreadPct': 'Max spread',
  'config.signal.maxOpen': 'Max open', 'config.noEntry.windows': 'No-entry windows', 'config.signal.sides': 'Sides', 'config.signal.maxSlPts': 'Max SL points',
  'config.signal.minTgtPts': 'Min TGT points', 'config.strikeStep': 'Strike step', 'config.strikeBlocks': 'Strike blocks', enabled: 'On / off', name: 'Name',
  'config.signal.deltaByVol.low': 'Delta (low vol)', 'config.signal.deltaByVol.medium': 'Delta (medium vol)', 'config.premium.usd': 'Premium $',
  'config.signal.autoMethods': 'Auto-update of methods (removed)', 'config.signal.autoMethods.include.methods': 'Auto methods: added', 'config.signal.autoMethods.exclude.methods': 'Auto methods: left out',
  // A setting's own parts (18 Dec 2026, owner: "koncha user friendly"): the burst rules and the time tables in words.
  delta: 'Delta', deltaElse: 'Delta, 2nd time band', deltaElse2: 'Delta, 3rd time band', hits: 'Hits needed', lastEntry: 'Last sale time',
  maxOpen: 'Most open at once', maxPerDay: 'Most in a day', moveMax: 'BTC move limit', move15Max: '15-min move limit', rearmMin: 'Wait before the next burst',
  stopPct: 'Stop', targetPct: 'Target', volMax: 'Volume limit', flowMax: 'Flow limit', windowMin: 'Window', blowMax: 'Blow-up limit', ivMax: 'IV limit',
  lots: 'Lots', legs: 'Legs', mode: 'Mode', on: 'On / off', sizeByTime: 'Lots by time', lateTrail: 'Late trail', alsoRule1: "Also on rule 1's bursts",
  bursts: 'Bursts', rows: 'Rows', sessions: 'Time rows', from: 'From', 'funding.line': 'Funding line', 'volume.ratio': 'Volume ratio',
  mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday',
};
/** Units for a setting's parts: what the bare number means. */
const FIELD_UNITS: Record<string, string> = { stopPct: '%', targetPct: '%', moveMax: '%', move15Max: '%', blowMax: '%', rearmMin: ' min', windowMin: ' min', volMax: '×' };
const SETTING_WORDS: Record<string, string> = {
  signal_move_exit: 'BTC move exit', signal_distance_delta: 'Distance rule', signal_distance_skip: 'Distance skip', signal_flow_skip: 'Flow skip',
  signal_trend_guard: 'Trend guard', signal_wipe_skip: 'Wipe-out skip', signal_leverage_by_price: 'Leverage by price', signal_every_swap: 'Every swap', signal_cap_swap: 'Cap swap',
  signal_momentum_guard: 'Momentum guard', signal_reentry: 'Re-entry', signal_zone_fresh_s: 'Zone fresh', signal_max_open: 'Max open',
  signal_strike_max_pct: 'Strike max %', signal_strike_max_fixed: 'Strike max (fixed)', session_loss_limit: 'Session loss limit',
  daily_loss_limit_on: 'Daily loss limit', signal_weekend_delta: 'Weekend delta', signal_weekday_lots: 'Weekday lots', signal_btc_level_delta: 'BTC-level delta',
  signal_burst_buy: 'Burst buy', signal_burst_buy_2: 'Burst buy rule 2', signal_burst_sell: 'Burst sell', signal_stop_together: 'Close stops together',
};
const words = (s: string) => s.replace(/^config\./, '').replace(/[._]/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^\w/, (c) => c.toUpperCase());
export function whatChanged(c: SettingChange): string {
  if (c.kind === 'setting') {
    const base = c.key.replace(/@\d+$/, '');
    const name = SETTING_WORDS[base] ?? words(base);
    return c.field ? `${name}: ${FIELD_WORDS[c.field] ?? words(c.field)}` : name;
  }
  return FIELD_WORDS[c.field] ?? (c.field ? words(c.field) : 'Strategy');
}
/**
 * A value in words: a fraction on a field named for a per cent (takeProfitPct, stopLossPct) as a per cent; a field
 * called plain `pct` (the move exit's BTC move) is a per cent already and is left as it is. Lists by length.
 */
export function valueText(field: string, v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'boolean') return v ? 'on' : 'off';
  const unit = FIELD_UNITS[field.split('.').pop() ?? ''];
  if (typeof v === 'number' && unit) return `${+v.toFixed(4)}${unit}`;
  if (typeof v === 'number') return /Pct$|takeProfit|stopLoss/.test(field) && Math.abs(v) <= 10 ? `${+(v * 100).toFixed(2)}%` : String(+v.toFixed(4));
  // A row of a table, in words: "from 40 · leverage 175", not its JSON.
  if (isObj(v) && Object.values(v).every((x) => x === null || ['number', 'string', 'boolean'].includes(typeof x))) {
    const s = Object.entries(v).map(([k, x]) => `${words(k).toLowerCase()} ${valueText(k, x)}`).join(' · ');
    return s.length > 90 ? `${s.slice(0, 87)}…` : s;
  }
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.length <= 4 ? v.join(', ') : `${v.length} items`;
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 70 ? `${s.slice(0, 67)}…` : s;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const same = (a: unknown, b: unknown): boolean => {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (isObj(a) && isObj(b)) { const ks = new Set([...Object.keys(a), ...Object.keys(b)]); return [...ks].every((k) => same(a[k], b[k])); }
  return a === b || (a == null && b == null);
};
/** A row of a list named by what it is: its hours ("13:00–14:00") where it has them, else its place ("row 2"). */
const rowName = (r: unknown, i: number) => isObj(r) && typeof r.from === 'string' && typeof r.to === 'string' ? `${r.from}–${r.to}` : `row ${i + 1}`;
/**
 * What differs inside a value, in words: a list of rows compared row by row ("13:00–14:00: pct 0.8 → 0.9"; "row 3
 * added"), an object key by key. Null where the value is plain (a number, a word) and says itself.
 */
export function insideDiff(field: string, a: unknown, b: unknown): string[] | null {
  const out: string[] = [];
  const walk = (x: unknown, y: unknown, at: string) => {
    if (same(x, y)) return;
    if (Array.isArray(x) && Array.isArray(y) && [...x, ...y].some(isObj)) {
      for (let i = 0; i < Math.max(x.length, y.length); i++) {
        if (i >= x.length) out.push(`${at}${rowName(y[i], i)} added: ${valueText(field, y[i])}`);
        else if (i >= y.length) out.push(`${at}${rowName(x[i], i)} removed`);
        else walk(x[i], y[i], `${at}${rowName(y[i], i)}: `);
      }
      return;
    }
    if (isObj(x) && isObj(y)) {
      for (const k of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) {
        if (!same(x[k], y[k])) {
          if ((Array.isArray(x[k]) || isObj(x[k])) && (Array.isArray(y[k]) || isObj(y[k]))) walk(x[k], y[k], `${at}${k} `);
          else out.push(`${at}${k} ${valueText(k, x[k])} → ${valueText(k, y[k])}`);
        }
      }
      return;
    }
    out.push(`${at}${valueText(field, x)} → ${valueText(field, y)}`);
  };
  if (!(Array.isArray(a) || isObj(a)) || !(Array.isArray(b) || isObj(b))) return null;
  walk(a, b, '');
  return out;
}

type Group = { at: number; what: string; before: unknown; after: unknown; note: string; field: string; where: string[]; source: SettingChange['source'] };
/** The same change made to many strategies in the same minute is one line: "Target 92% → 94%, 36 strategies". */
export function groupChanges(xs: readonly SettingChange[], names: Map<number, string>): Group[] {
  const out = new Map<string, Group>();
  for (const c of xs) {
    const what = whatChanged(c);
    const k = `${Math.floor(c.at / 60_000)}|${what}|${JSON.stringify(c.before)}|${JSON.stringify(c.after)}|${c.note}`;
    const where = `${c.accountId === null ? 'Desk' : names.get(c.accountId) ?? `#${c.accountId}`}${c.kind === 'strategy' ? ` ${c.name ?? c.key}` : ''}`;
    const g = out.get(k);
    if (g) g.where.push(where);
    else out.set(k, { at: c.at, what, before: c.before, after: c.after, note: c.note, field: c.field, where: [where], source: c.source });
  }
  return [...out.values()];
}
/** The session day a moment belongs to: 17:30 IST onward is the next day's session. */
export function sessionDayOf(ms: number): string {
  const ist = new Date(ms + 5.5 * 3_600_000);
  const d = ist.toISOString().slice(0, 10);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes() >= 17 * 60 + 30 ? shift(d, 1) : d;
}

/** Where a change was made, said plainly: "Whole desk", "All 4 accounts", "High, Low", "High · 3 strategies". */
export function whereText(where: string[], accounts = 4): string {
  if (where.every((w) => w === 'Desk')) return 'Whole desk';
  const by = new Map<string, number>();
  for (const w of where) { const a = w.split(' ')[0]!; by.set(a, (by.get(a) ?? 0) + 1); }
  const strategies = where.some((w) => w.includes(' '));
  const all = by.size >= accounts && !by.has('Desk');
  if (!strategies) return all ? `All ${by.size} accounts` : [...by.keys()].join(', ');
  const n = where.length;
  if (all) return `All ${by.size} accounts · ${n} strateg${n === 1 ? 'y' : 'ies'}`;
  return [...by].map(([a, k]) => `${a} · ${k} strateg${k === 1 ? 'y' : 'ies'}`).join(', ');
}
/** The change itself, short: "0.98 → 0.9", "new", "removed", or what differs inside a table. */
function ChangeText({ g }: { g: Group }) {
  if (g.note && !/^(new|removed)/.test(g.note) && g.field.endsWith('methods')) return <span>{g.note}</span>;
  if (g.before === null) return <span className="text-[var(--up)]">{g.after === true ? 'turned on' : g.note.split(',')[0] && !/^new$/.test(g.note.split(',')[0]!) ? g.note.split(',')[0] : `added${g.after !== undefined && typeof g.after !== 'object' ? `: ${valueText(g.field, g.after)}` : ''}`}</span>;
  if (g.after === null) return <span className="text-[var(--down)]">removed</span>;
  if (g.before === false && g.after === true) return <span className="text-[var(--up)]">turned on</span>;
  if (g.before === true && g.after === false) return <span className="text-[var(--down)]">turned off</span>;
  const inside = insideDiff(g.field, g.before, g.after);
  if (inside === null) return <span><span className="text-muted-foreground line-through">{valueText(g.field, g.before)}</span> → <b>{valueText(g.field, g.after)}</b></span>;
  if (inside.length === 0) return <span className="text-muted-foreground">no real difference (only the order it is stored in)</span>;
  return (
    <ul className="m-0 grid list-none gap-0.5 p-0">
      {inside.slice(0, 8).map((x) => <li key={x}>{x}</li>)}
      {inside.length > 8 && <li className="text-muted-foreground">and {inside.length - 8} more</li>}
    </ul>
  );
}

/** Changes made in the same minute to one setting, in the same places: one card with a line for each part. */
type Batch = { at: number; title: string; where: string[]; backfill: boolean; lines: { part: string; g: Group }[] };
export function batchChanges(groups: Group[]): Batch[] {
  const out: Batch[] = [];
  for (const g of groups) {
    const cut = g.what.indexOf(': ');
    const title = cut >= 0 ? g.what.slice(0, cut) : g.what;
    const part = cut >= 0 ? g.what.slice(cut + 2) : '';
    const last = out[out.length - 1];
    const where = whereText(g.where);
    if (last && Math.floor(last.at / 60_000) === Math.floor(g.at / 60_000) && last.title === title && whereText(last.where) === where) last.lines.push({ part, g });
    else out.push({ at: g.at, title, where: g.where, backfill: g.source === 'backfill', lines: [{ part, g }] });
  }
  return out;
}

function Timeline({ changes, names, day }: { changes: SettingChange[] | null; names: Map<number, string>; day: string | null }) {
  const [open, setOpen] = useState<string | null>(null);
  if (changes === null) return <Empty>Reading the setting changes…</Empty>;
  const mine = day === null ? changes : changes.filter((c) => sessionDayOf(c.at) === day);
  if (mine.length === 0) {
    return <Empty>No setting changes{day ? ` in the ${dayName(day)} session` : ' in these days'}. Changes are recorded from 15 Dec 11:57 onward; older ones come in with the backfill.</Empty>;
  }
  const groups = groupChanges(mine, names).reverse();
  const byDay = new Map<string, Group[]>();
  for (const g of groups) { const d = sessionDayOf(g.at); (byDay.get(d) ?? byDay.set(d, []).get(d)!).push(g); }
  return (
    <div className="grid gap-4">
      {[...byDay].map(([d, gs]) => {
        const batches = batchChanges(gs);
        return (
          <section key={d} aria-label={`${dayName(d)} session`}>
            <h4 className="m-0 mb-2 text-[13px] font-semibold">
              {dayName(d)} session <span className="font-normal text-muted-foreground">· {gs.length} change{gs.length === 1 ? '' : 's'} in {batches.length} edit{batches.length === 1 ? '' : 's'}</span>
            </h4>
            <ol className="m-0 grid list-none gap-2 p-0">
              {batches.map((b, i) => {
                const id = `${d}-${i}`;
                return (
                  <li key={id} className="rounded-lg border border-solid border-border px-3 py-2.5 text-[12.5px]">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[12px] font-semibold text-[var(--accent)]">{clock(b.at)}</span>
                      <b className="text-[13.5px]">{b.title}</b>
                      {b.lines.length > 1 && <span className="text-muted-foreground">· {b.lines.length} changes</span>}
                      <button type="button" className="ml-auto rounded-full bg-muted px-2.5 py-0.5 text-[11.5px] text-muted-foreground" title="Show every place" onClick={() => setOpen(open === id ? null : id)}>
                        {whereText(b.where)}
                      </button>
                      {b.backfill && <Badge tone="dim">from the evening snapshot</Badge>}
                    </div>
                    <dl className="m-0 mt-1.5 grid grid-cols-[minmax(0,auto)_1fr] gap-x-4 gap-y-1">
                      {b.lines.map(({ part, g }, k) => (
                        <div key={k} className="contents">
                          <dt className="text-muted-foreground">{part || 'Value'}</dt>
                          <dd className="m-0 min-w-0 break-words"><ChangeText g={g} /></dd>
                        </div>
                      ))}
                    </dl>
                    {open === id && <div className="mt-1.5 text-[11.5px] text-muted-foreground">{[...new Set(b.lines.flatMap((l) => l.g.where))].join(' · ')}</div>}
                  </li>
                );
              })}
            </ol>
          </section>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- time

/** "45s", "6m", "1h 20m": how long, said short. */
export function span(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
/** "2:05" or "1:02:05": a running clock. */
export function clockOf(ms: number): string {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
/**
 * How long a running run still needs: from its own pace once a day is done (what it took per account-day so far),
 * before that from the finished runs' pace.
 */
export function timeLeft(r: ReplayRun, now: number, secondsPerDay: number): number {
  const left = Math.max(0, r.totalDays - r.doneDays);
  if (r.status === 'running' && r.startedAt && r.doneDays > 0) return ((now - r.startedAt) / 1000 / r.doneDays) * left;
  if (r.status === 'running' && r.startedAt) return Math.max(0, r.totalDays * secondsPerDay - (now - r.startedAt) / 1000);
  return left * secondsPerDay;
}
function useNow(on: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { if (!on) return; const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, [on]);
  return now;
}

// ---------------------------------------------------------------- the runs

const RUN_WORDS: Record<ReplayRun['status'], string> = { queued: 'Waiting', running: 'Running', done: 'Done', failed: 'Failed', cancelled: 'Stopped' };
const RUN_TONE: Record<ReplayRun['status'], 'up' | 'down' | 'dim' | 'accent'> = { queued: 'dim', running: 'accent', done: 'up', failed: 'down', cancelled: 'dim' };

const RUNS_SHOWN = 10;
function Runs({ data, onCancel, names }: { data: RunsAnswer | null; onCancel: (id: number) => void; names: Map<number, string> }) {
  const active = data?.runs.some((r) => r.status === 'running' || r.status === 'queued') ?? false;
  const now = useNow(active);
  const [all, setAll] = useState(false);
  const narrow = useNarrow();
  if (data === null) return <Empty>Reading…</Empty>;
  const { runs, worker, secondsPerDay } = data;
  // The waiting ones start in order after the running one: each one's start is the sum of what is ahead of it.
  let ahead = runs.filter((r) => r.status === 'running').reduce((s, r) => s + timeLeft(r, now, secondsPerDay), 0);
  const startsIn = new Map<number, number>();
  for (const r of [...runs].filter((x) => x.status === 'queued').sort((a, b) => a.requestedAt - b.requestedAt)) { startsIn.set(r.id, ahead); ahead += timeLeft(r, now, secondsPerDay); }
  return (
    <>
      {!worker.alive && (
        <p className="m-0 mb-2 rounded bg-[var(--down)]/10 px-2 py-1.5 text-[12.5px] text-[var(--down)]">
          The replay worker is not running{worker.seenAt ? ` (last seen ${clock(worker.seenAt)})` : ''}. Asked replays wait in the queue and start as soon as it runs.
        </p>
      )}
      {runs.length === 0 ? <Empty>No replay asked for yet. Pick the days at the top and press the replay button.</Empty> : narrow ? (
        <>
          <ul aria-label="Replay runs" className="m-0 grid list-none gap-2 p-0">
            {runs.slice(0, all ? runs.length : RUNS_SHOWN).map((r) => {
              const live = r.status === 'running' || r.status === 'queued';
              const left = timeLeft(r, now, secondsPerDay);
              const who = r.accounts.length > 1 ? `${r.accounts.length} accounts` : names.get(r.accounts[0]!) ?? `#${r.accounts[0]}`;
              return (
                <TradeCard key={r.id}
                  head={<><Badge tone={RUN_TONE[r.status]}>{RUN_WORDS[r.status]}</Badge> {r.from === r.to ? dayName(r.from) : `${dayName(r.from)} – ${dayName(r.to)}`}</>}
                  right={live ? <button type="button" className="inline-flex min-h-8 items-center gap-1 text-[12.5px] text-[var(--accent)]" onClick={() => onCancel(r.id)}><Square size={11} aria-hidden /> Stop</button> : null}
                  pairs={[
                    ['Accounts', who], ['Done', `${r.doneDays}/${r.totalDays}${r.reused ? ` + ${r.reused} reused` : ''}`],
                    ['Took', r.status === 'running' ? clockOf(now - (r.startedAt ?? now)) : r.startedAt && r.finishedAt ? span((r.finishedAt - r.startedAt) / 1000) : '—'],
                    [live ? 'Still needs' : 'Ended', live ? `about ${span(left)}` : r.finishedAt ? <When>{clock(r.finishedAt)}</When> : '—'],
                  ]}
                  foot={<>{r.mode === 'then' ? "Each day's own settings" : 'Settings at the time asked'}{r.fresh ? ' · from the start' : ''}{r.status === 'running' && r.currentDay ? ` · now ${dayName(r.currentDay)}` : ''}{r.error && <span className="block text-[var(--down)]">{r.error}</span>}</>} />
              );
            })}
          </ul>
          {runs.length > RUNS_SHOWN && <button type="button" className="mt-2 text-[12.5px] text-[var(--accent)]" onClick={() => setAll(!all)}>{all ? `Show the newest ${RUNS_SHOWN}` : `Show all ${runs.length} runs`}</button>}
        </>
      ) : (
        // A data table (owner, 15 Dec 2026: "datatable user friendly"): one run a row, the newest first, its columns
        // lined up -- what it ran, for whom, how far it got, how long it took, when it ended or should.
        <div className="overflow-x-auto rounded-xl border border-border">
          <table className="w-full min-w-[760px] border-collapse text-[12.5px] tabular-nums [&_td]:border-t [&_td]:border-border/60 [&_td]:px-2.5 [&_td]:py-1.5 [&_th]:px-2.5" aria-label="Replay runs">
            <thead className="bg-muted/50">
              <tr className="text-[10.5px] uppercase tracking-[0.5px] text-muted-foreground">
                <th className="py-2 text-left font-semibold">Status</th>
                <th className="py-2 text-left font-semibold">Days</th>
                <th className="py-2 text-left font-semibold">Accounts</th>
                <th className="py-2 text-left font-semibold">Settings</th>
                <th className="py-2 text-right font-semibold">Account-days</th>
                <th className="py-2 text-left font-semibold">Progress</th>
                <th className="py-2 text-right font-semibold">Took</th>
                <th className="py-2 text-right font-semibold">Ended / done by</th>
              </tr>
            </thead>
            <tbody>
              {runs.slice(0, all ? runs.length : RUNS_SHOWN).map((r) => {
                const pct = r.totalDays ? Math.round((r.doneDays / r.totalDays) * 100) : 0;
                const who = r.accounts.length > 1 ? `${r.accounts.length} accounts` : names.get(r.accounts[0]!) ?? `#${r.accounts[0]}`;
                const live = r.status === 'running' || r.status === 'queued';
                const left = timeLeft(r, now, secondsPerDay);
                return (
                  <tr key={r.id} className={cn('hover:bg-muted/25', r.status === 'running' && 'bg-[var(--accent)]/5')}>
                    <td className="whitespace-nowrap text-left">
                      <span className="inline-flex items-center gap-2">
                        <Badge tone={RUN_TONE[r.status]}>{RUN_WORDS[r.status]}</Badge>
                        {r.fresh && <Badge tone="dim">from the start</Badge>}
                        {live && <button type="button" className="inline-flex items-center gap-1 text-[var(--accent)]" onClick={() => onCancel(r.id)}><Square size={11} aria-hidden /> Stop</button>}
                      </span>
                    </td>
                    <td className="whitespace-nowrap font-medium text-left">{r.from === r.to ? dayName(r.from) : `${dayName(r.from)} – ${dayName(r.to)}`}</td>
                    <td className="whitespace-nowrap text-left">{who}</td>
                    <td className="text-muted-foreground text-left">{r.mode === 'then' ? "Each day's own" : 'At the time asked'}</td>
                    <td className="whitespace-nowrap text-right">{r.totalDays}{r.reused ? <span className="text-muted-foreground"> + {r.reused} reused</span> : null}</td>
                    <td className="whitespace-nowrap text-left">
                      <span className="flex items-center gap-1.5">
                        <span className="inline-block h-[6px] w-[70px] overflow-hidden rounded bg-muted">
                          <span className={cn('block h-full', r.status === 'failed' ? 'bg-[var(--down)]' : r.status === 'done' ? 'bg-[var(--up)]' : 'bg-[var(--accent)]')} style={{ width: `${pct}%` }} />
                        </span>
                        {r.doneDays}/{r.totalDays}{r.status === 'running' && r.currentDay ? <span className="text-muted-foreground"> · now {dayName(r.currentDay)}</span> : null}
                      </span>
                      {r.error && <span className="block max-w-[260px] truncate text-[11.5px] text-[var(--down)]" title={r.error}>{r.error}</span>}
                    </td>
                    <td className="whitespace-nowrap text-right">
                      {r.status === 'running' ? <b className="text-foreground">{clockOf(now - (r.startedAt ?? now))}</b>
                        : r.startedAt && r.finishedAt ? <b className="text-foreground">{span((r.finishedAt - r.startedAt) / 1000)}</b>
                        : <span className="text-muted-foreground">—</span>}
                    </td>
                    <td className="whitespace-nowrap text-right">
                      {r.status === 'running' && <>about <b className="text-foreground">{span(left)}</b> left · <When>{clock(now + left * 1000)}</When></>}
                      {r.status === 'queued' && (worker.alive
                        ? <>starts in <b className="text-foreground">{span(startsIn.get(r.id) ?? 0)}</b>, takes <b className="text-foreground">{span(left)}</b></>
                        : <>takes <b className="text-foreground">{span(left)}</b> once the worker runs</>)}
                      {!live && r.finishedAt && <When>{clock(r.finishedAt)}</When>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {runs.length > RUNS_SHOWN && (
            <button type="button" className="w-full border-t border-border/60 py-1.5 text-[12.5px] text-[var(--accent)]" onClick={() => setAll(!all)}>
              {all ? `Show the newest ${RUNS_SHOWN}` : `Show all ${runs.length} runs`}
            </button>
          )}
        </div>
      )}
      <p className="m-0 mt-2 text-[11.5px] text-muted-foreground">
        One account's day takes about {span(secondsPerDay)}{data.measured ? ' (from the last runs)' : ' (a first guess until a run has been timed)'}.
      </p>
    </>
  );
}

// ---------------------------------------------------------------- the replay log

/** A settings difference in words: "Target 92% → 94%", "Move exit: sessions 13:00–14:00: pct 0.8 → 0.9". */
export function diffWords(d: SettingDiff): { what: string; how: string } {
  const m = /^(settings|strategies)\.([^.]+)(?:\.(.*))?$/.exec(d.field);
  let what = d.field, field = d.field;
  if (m && m[1] === 'settings') { const c = { kind: 'setting', key: m[2]!, field: m[3] ?? '' } as SettingChange; what = whatChanged(c); field = m[3] ?? m[2]!; }
  else if (m) { const f = m[3] ?? ''; field = f; what = FIELD_WORDS[f] ?? (f ? words(f) : 'Strategy'); }
  const inside = insideDiff(field, d.before, d.after);
  const how = inside === null ? `${valueText(field, d.before)} → ${valueText(field, d.after)}`
    : inside.length ? inside.slice(0, 3).join('; ') + (inside.length > 3 ? `; +${inside.length - 3} more` : '') : 'order only';
  return { what, how };
}
/** The same difference on many strategies is one line, with how many. */
export function groupDiffs(ds: readonly SettingDiff[]): { what: string; how: string; n: number }[] {
  const out = new Map<string, { what: string; how: string; n: number }>();
  for (const d of ds) { const w = diffWords(d); const k = `${w.what}|${w.how}`; const g = out.get(k); if (g) g.n++; else out.set(k, { ...w, n: 1 }); }
  return [...out.values()];
}

type LogSort = { key: 'seen' | 'account' | 'days' | 'net' | 'trades'; dir: 'asc' | 'desc' };
type LogShow = 'all' | 'current' | 'older';
/**
 * The replay log as a data table (owner, 15 Dec 2026: "datatable user friendly"): one saved set of settings a row --
 * current or older, its name (tap to rename), the account, when it was first seen, its days, net and trades in the
 * range, what differs from now (the first difference in words, the rest a tap away) and "Show this". Sorts by any
 * number column; chips show the current or the older ones alone.
 */
function SavedLog({ saved, names, shown, onShow, onLabel }: {
  saved: SavedReplay[] | null; names: Map<number, string>; shown: With; onShow: (w: With) => void; onLabel: (hash: string, label: string) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ hash: string; text: string } | null>(null);
  const [sort, setSort] = useState<LogSort>({ key: 'seen', dir: 'desc' });
  const [which, setWhich] = useState<LogShow>('all');
  const narrow = useNarrow();
  if (saved === null) return <Empty>Reading the saved replays…</Empty>;
  const used = saved.filter((s) => s.days > 0 || s.current);
  if (used.length === 0) return <Empty>Nothing saved yet. Each replay is kept here under the settings it used, so old settings' results stay to compare.</Empty>;
  const val = (s: SavedReplay): number | string => sort.key === 'seen' ? s.firstSeen : sort.key === 'account' ? (names.get(s.account) ?? `#${s.account}`)
    : sort.key === 'days' ? s.days : sort.key === 'net' ? s.net : s.trades;
  const rows = used.filter((s) => which === 'all' || (which === 'current') === s.current).sort((x, y) => {
    const a = val(x), b = val(y);
    return (typeof a === 'string' ? a.localeCompare(b as string) : a - (b as number)) * (sort.dir === 'asc' ? 1 : -1) || y.firstSeen - x.firstSeen;
  });
  const by = (key: LogSort['key']) => setSort((x) => ({ key, dir: x.key === key ? (x.dir === 'desc' ? 'asc' : 'desc') : key === 'account' ? 'asc' : 'desc' }));
  const Th = ({ k, children, right }: { k: LogSort['key']; children: ReactNode; right?: boolean }) => (
    <th className={cn('py-2 font-semibold', right ? 'text-right' : 'text-left')} aria-sort={sort.key === k ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button type="button" onClick={() => by(k)} className="inline-flex items-center gap-1 uppercase hover:text-foreground">
        {children}<span aria-hidden className={sort.key === k ? '' : 'opacity-40'}>{sort.key === k ? (sort.dir === 'asc' ? '↑' : '↓') : '↕'}</span>
      </button>
    </th>
  );
  const nCur = used.filter((s) => s.current).length;
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
        {([['all', `All ${used.length}`], ['current', `Current ${nCur}`], ['older', `Older ${used.length - nCur}`]] as [LogShow, string][]).map(([k, t]) => (
          <button key={k} type="button" aria-pressed={which === k} onClick={() => setWhich(k)}
            className={cn('rounded-full border px-2.5 py-0.5', which === k ? 'border-[var(--accent)] bg-[var(--accent)]/15 text-foreground' : 'border-border text-muted-foreground hover:text-foreground')}>{t}</button>
        ))}
        <span className="text-[11.5px] text-muted-foreground min-[761px]:ml-auto">Net and trades over the days chosen at the top{narrow ? '' : ' · tap a name to rename it'}</span>
      </div>
      {narrow ? (
        <ul aria-label="Replay log" className="m-0 grid list-none gap-2 p-0">
          {rows.map((s) => {
            const g = groupDiffs(s.changesToNow);
            const isOpen = open === s.hash;
            return (
              <TradeCard key={s.hash} head={<>{s.label || `Settings of ${clock(s.firstSeen)}`} <Badge tone={s.current ? 'up' : 'dim'}>{s.current ? 'current settings' : 'older settings'}</Badge></>}
                right={s.days > 0 ? <span className={toneCls(s.net)}>{signedInr(s.net)}</span> : null}
                pairs={[['Account', names.get(s.account) ?? `#${s.account}`], ['First seen', <When>{clock(s.firstSeen)}</When>], ['Days', s.days || '—'], ['Trades', s.days > 0 ? count(s.trades) : '—']]}
                foot={s.current ? 'In use now' : (
                  <span className="grid gap-1.5">
                    {s.changesToNowCount === 0 ? 'Nothing differs from now.' : (
                      <button type="button" aria-expanded={isOpen} className="w-fit text-left text-[12px] text-[var(--accent)] underline decoration-dotted" onClick={() => setOpen(isOpen ? null : s.hash)}>
                        {isOpen ? 'Hide the differences' : `${s.changesToNowCount} difference${s.changesToNowCount === 1 ? '' : 's'} from now`}
                      </button>
                    )}
                    {isOpen && <span>{g.map((x, i) => <span key={i} className="block"><b>{x.what}</b> {x.how}{x.n > 1 ? ` · ${x.n} strategies` : ''}</span>)}</span>}
                    {s.days > 0 && <button type="button" className={cn('min-h-9 w-fit rounded border px-3 text-[12.5px]', shown === s.hash ? 'border-[var(--accent)] text-[var(--accent)]' : 'border-border text-foreground')} onClick={() => onShow(shown === s.hash ? 'now' : s.hash)}>{shown === s.hash ? 'Showing' : 'Show this'}</button>}
                  </span>
                )} />
            );
          })}
        </ul>
      ) : <div className="overflow-x-auto rounded-xl border border-border">
        <table className="w-full min-w-[860px] border-collapse text-[12.5px] tabular-nums [&_td]:border-t [&_td]:border-border/60 [&_td]:px-2.5 [&_td]:py-1.5 [&_th]:px-2.5" aria-label="Replay log">
          <thead className="bg-muted/50">
            <tr className="text-[10.5px] tracking-[0.5px] text-muted-foreground">
              <th className="py-2 text-left font-semibold uppercase">Settings</th>
              <Th k="account">Account</Th>
              <Th k="seen">First seen</Th>
              <Th k="days" right>Days</Th>
              <Th k="net" right>Net</Th>
              <Th k="trades" right>Trades</Th>
              <th className="py-2 text-left font-semibold uppercase">Differs from now</th>
              <th className="py-2 text-right font-semibold uppercase" aria-label="Show" />
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => {
              const g = groupDiffs(s.changesToNow);
              const isOpen = open === s.hash;
              const first = g[0];
              return [
                <tr key={s.hash} className={cn('hover:bg-muted/25', shown === s.hash && 'bg-[var(--accent)]/10')}>
                  <td className="whitespace-nowrap text-left">
                    <span className="inline-flex items-center gap-2">
                      {s.current ? <Badge tone="up">current settings</Badge> : <Badge tone="dim">older settings</Badge>}
                      {editing?.hash === s.hash ? (
                        <form className="inline-flex gap-1" onSubmit={(e) => { e.preventDefault(); onLabel(s.hash, editing.text); setEditing(null); }}>
                          <input autoFocus aria-label="Name" className="rounded border border-border bg-transparent px-1 text-[12.5px]" value={editing.text}
                            onChange={(e) => setEditing({ hash: s.hash, text: e.target.value })} maxLength={80} />
                          <button type="submit" className="text-[var(--accent)]">Save</button>
                        </form>
                      ) : (
                        <button type="button" className="font-semibold" title="Name it" onClick={() => setEditing({ hash: s.hash, text: s.label })}>
                          {s.label || `Settings of ${clock(s.firstSeen)}`} ✎
                        </button>
                      )}
                    </span>
                  </td>
                  <td className="whitespace-nowrap text-left">{names.get(s.account) ?? `#${s.account}`}</td>
                  <td className="whitespace-nowrap text-left"><When>{clock(s.firstSeen)}</When></td>
                  <td className="text-right">{s.days > 0 ? s.days : <span className="text-muted-foreground">—</span>}</td>
                  <td className="text-right">{s.days > 0 ? <b className={toneCls(s.net)}>{signedInr(s.net)}</b> : <span className="text-muted-foreground">—</span>}</td>
                  <td className="text-right">{s.days > 0 ? count(s.trades) : <span className="text-muted-foreground">—</span>}</td>
                  <td className="max-w-[320px] text-left">
                    {s.current ? <span className="text-muted-foreground">— (in use now)</span> : s.changesToNowCount === 0 ? <span className="text-muted-foreground">nothing</span> : (
                      <span className="flex min-w-0 items-center gap-1.5">
                        {first && <span className="truncate" title={`${first.what} ${first.how}`}><b>{first.what}</b> {first.how}</span>}
                        <button type="button" aria-expanded={isOpen} aria-label={`${s.changesToNowCount} difference${s.changesToNowCount === 1 ? '' : 's'} from now`}
                          className="shrink-0 whitespace-nowrap text-[12px] text-[var(--accent)] underline decoration-dotted" onClick={() => setOpen(isOpen ? null : s.hash)}>
                          {isOpen ? 'hide' : s.changesToNowCount > 1 ? `all ${s.changesToNowCount}` : 'details'}
                        </button>
                      </span>
                    )}
                  </td>
                  <td className="whitespace-nowrap text-right">
                    {!s.current && s.days > 0 && (
                      <button type="button" className={cn('rounded border px-2 py-0.5', shown === s.hash ? 'border-[var(--accent)] text-[var(--accent)]' : 'border-border hover:border-[var(--accent)]')}
                        onClick={() => onShow(shown === s.hash ? 'now' : s.hash)}>{shown === s.hash ? 'Showing' : 'Show this'}</button>
                    )}
                  </td>
                </tr>,
                isOpen && (
                  <tr key={`${s.hash}-diff`} className="bg-muted/20">
                    <td colSpan={8}>
                      <ul className="m-0 list-disc py-1 pl-5 text-[12px]">
                        {g.map((x, i) => <li key={i}><b>{x.what}</b> {x.how}{x.n > 1 ? <span className="text-muted-foreground"> · {x.n} strategies</span> : null}</li>)}
                        {s.changesToNowCount > s.changesToNow.length && <li className="text-muted-foreground">and {s.changesToNowCount - s.changesToNow.length} more</li>}
                      </ul>
                    </td>
                  </tr>
                ),
              ];
            })}
          </tbody>
        </table>
      </div>}
    </div>
  );
}

// ---------------------------------------------------------------- the screen

function bookOf(d: CompareDay): string {
  if (d.replayed.length === 0) return '';
  const b = new Set(d.replayed.map((x) => x.book));
  return b.size > 1 ? '10-s / 1-min' : b.has('10s') ? '10-s' : '1-min';
}
const STATE_BADGE: Record<DayState, { tone: 'up' | 'down' | 'dim' | 'accent'; text: string }> = {
  fresh: { tone: 'up', text: 'up to date' }, 'old-settings': { tone: 'down', text: 'old settings' },
  'old-engine': { tone: 'down', text: 'older replay' }, missing: { tone: 'dim', text: 'not replayed' },
  partial: { tone: 'accent', text: 'part of the day' },
};
/** A day's state across its accounts: the worst one says it. */
/** "2 of 4 accounts" when a day is replayed for some of its accounts only; null when all or none. */
export function partOf(d: CompareDay): string | null {
  const all = d.replayed.length + d.missing.length;
  return d.replayed.length > 0 && d.missing.length > 0 ? `${d.replayed.length} of ${all} accounts replayed` : null;
}
export function dayState(d: CompareDay): DayState {
  const s = new Set(d.states.map((x) => x.state));
  return s.has('old-settings') ? 'old-settings' : s.has('old-engine') ? 'old-engine' : s.has('missing') ? 'missing' : s.has('partial') ? 'partial' : 'fresh';
}

/*
 * The filters kept between visits (owner, 15 Dec 2026: "filter choose save setting best practice"): the range and what
 * the replay side is compared with, in this browser. A preset is kept by its name, so "last 7 days" is the last seven
 * days on every visit, not the seven it was when picked; a range of its own by its dates. What is read back is checked
 * -- a bad or too-long range, or a saved replay no longer listed, falls back to the defaults -- never trusted.
 */
export type KeptRange = { preset: string } | { from: string; to: string };
export const DEFAULT_RANGE: KeptRange = { preset: 'last 7 days' };
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export function rangeFromKept(k: unknown, today: string): Range {
  const fallback = { from: shift(today, -6), to: today };
  if (!k || typeof k !== 'object') return fallback;
  const x = k as { preset?: unknown; from?: unknown; to?: unknown };
  if (typeof x.preset === 'string') return presetRange(x.preset, today) ?? fallback;
  if (typeof x.from !== 'string' || typeof x.to !== 'string' || !DAY_RE.test(x.from) || !DAY_RE.test(x.to) || x.from > x.to) return fallback;
  // At most 31 days (the server's limit), and never past today.
  if ((Date.parse(x.to) - Date.parse(x.from)) / 86_400_000 > 30) return fallback;
  return { from: x.from, to: x.to > today ? today : x.to };
}
export const keptOfRange = (r: Range, today: string): KeptRange => { const p = presetOf(r, today); return p ? { preset: p } : { from: r.from, to: r.to }; };
const keptWith = (x: unknown): With => (typeof x === 'string' && (x === 'now' || x === 'own' || /^[0-9a-f]{16}$/.test(x)) ? x : 'now');

export function ReplayScreen({ account, accounts = [] }: { account: number | null; accounts?: { id: number; name: string }[] }) {
  const today = istToday();
  const [kept, setKept, resetKept] = usePersisted<KeptRange>('replay-range', DEFAULT_RANGE);
  const range = useMemo(() => rangeFromKept(kept, today), [JSON.stringify(kept), today]);
  const setRange = (r: Range) => setKept(keptOfRange(r, today));
  const [w0, setW, resetW] = usePersisted<With>('replay-with', 'now');
  const w = keptWith(w0);
  const [data, setData] = useState<Compare | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [changes, setChanges] = useState<SettingChange[] | null>(null);
  const [runs, setRuns] = useState<RunsAnswer | null>(null);
  const [saved, setSaved] = useState<SavedReplay[] | null>(null);
  const [marks, setMarks] = useState<CalendarMarks>({});
  const [day, setDay] = useState<string | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  // Burst buys in the replay (owner, 15 Dec 2026: "add enable/disable replay for burst buy, full screen pakthala"): off
  // until switched on, kept switched; on, each day's burst buys are worked out and added to the replay's money.
  const [burstOn, setBurstOn] = usePersisted<boolean>('replay-burst', false);
  const [burst, setBurst] = useState<BurstReplay | null>(null);
  const [burstError, setBurstError] = useState<string | null>(null);
  // Burst sells (owner, 17 Dec 2026: "replay screen add sell burst enable button"): the same, with today's burst-sell setting.
  const [sellOn, setSellOn] = usePersisted<boolean>('replay-burst-sell', false);
  const [sell, setSell] = useState<BurstSellReplay | null>(null);
  const [sellError, setSellError] = useState<string | null>(null);
  const narrow = useNarrow();
  const [folds, setFolds] = usePersisted<FoldState>('replay-folds', ALL_OPEN);
  /** The part of the screen last jumped to: marked in the pill bar. */
  const [part, setPart] = useState<string>('result');
  const names = useMemo(() => new Map(accounts.map((a) => [a.id, a.name])), [accounts]);
  // Full screen (owner, 15 Dec 2026: "full screen"): the whole Replay screen on its own, the browser's chrome gone.
  const root = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  useEffect(() => {
    const on = () => setFull(document.fullscreenElement === root.current && root.current !== null);
    document.addEventListener('fullscreenchange', on);
    return () => document.removeEventListener('fullscreenchange', on);
  }, []);
  const toggleFull = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void root.current?.requestFullscreen?.().catch(() => undefined);
  };

  const load = useCallback(() => {
    let live = true;
    setError(null); setData(null);
    getCompare(range, account, w).then((x) => { if (live) setData(x); }, (e: Error) => { if (live) setError(e.message); });
    getTimeline(range, account).then((x) => { if (live) setChanges(x.changes); }, () => { if (live) setChanges([]); });
    getSaved(range, account).then((x) => { if (live) setSaved(x.saved); }, () => { if (live) setSaved([]); });
    // The calendar's marks: which days have a replay with the settings compared with.
    getCalendar(account, w).then((x) => { if (live) setMarks(x.marks); }, () => undefined);
    setBurst(null); setBurstError(null);
    if (burstOn) getReplayBurst(range, account, w).then((x) => { if (live) setBurst(x); }, (e: Error) => { if (live) setBurstError(e.message); });
    setSell(null); setSellError(null);
    if (sellOn) getReplayBurstSell(range, account, w).then((x) => { if (live) setSell(x); }, (e: Error) => { if (live) setSellError(e.message); });
    return () => { live = false; };
  }, [range.from, range.to, account, w, burstOn, sellOn]);
  useEffect(() => load(), [load]);
  /** A quick link: the part opened if it is folded, and brought to the top. */
  const jump = (id: string, key: string) => {
    const isOpen = (folds.mode === 'open') !== folds.except.includes(key);
    if (!isOpen) setFolds({ mode: folds.mode, except: folds.except.includes(key) ? folds.except.filter((x) => x !== key) : [...folds.except, key] });
    document.getElementById(`replay-${id}`)?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  };

  const busy = runs?.runs.some((r) => r.status === 'queued' || r.status === 'running') ?? false;
  useEffect(() => {
    let live = true;
    const read = () => getRuns().then((x) => { if (live) setRuns(x); }, () => undefined);
    void read();
    // While a replay is waiting or running its progress is read every five seconds, and the days again when it ends.
    const id = setInterval(read, busy ? 5_000 : 30_000);
    return () => { live = false; clearInterval(id); };
  }, [busy]);
  const [wasBusy, setWasBusy] = useState(false);
  useEffect(() => { if (wasBusy && !busy) load(); setWasBusy(busy); }, [busy]);

  // The default (best practice): only the days missing or replayed with old settings, the rest reused. `fresh` (owner,
  // 16 Dec 2026: "replay again, not reused"): every day of the range again from the start, asked for with a confirm.
  const ask = async (fresh = false) => {
    setAsking('Asking…');
    try {
      const r = await askRun({ from: range.from, to: range.to > today ? today : range.to }, account, 'now', fresh);
      setAsking(r.upToDate ? `Already up to date: all ${r.reused} account-days are saved with the current settings.`
        : r.created ? `Queued ${r.run?.totalDays ?? 0} account-days${fresh ? ' from the start' : ''} (about ${span(r.estimateSeconds)})${r.reused ? `; ${r.reused} reused` : ''}.`
        : 'These days are already waiting or running.');
      setRuns(await getRuns());
      if (r.upToDate) load();
    } catch (e) { setAsking((e as Error).message); }
  };
  const stop = async (id: number) => { try { await cancelRun(id); setRuns(await getRuns()); } catch (e) { setAsking((e as Error).message); } };
  const label = async (hash: string, text: string) => { try { await labelSaved(hash, text); setSaved((await getSaved(range, account)).saved); } catch (e) { setAsking((e as Error).message); } };

  // A kept saved replay that this range does not list any more: back to the current settings.
  useEffect(() => {
    if (w !== 'now' && w !== 'own' && saved !== null && !saved.some((s) => s.hash === w && !s.current && s.days > 0)) setW('now');
  }, [saved, w]);
  const filtersKept = JSON.stringify(kept) !== JSON.stringify(DEFAULT_RANGE) || w !== 'now';
  const resetFilters = () => { resetKept(); resetW(); setDay(null); setOpened(null); };

  const dayRow = day ? data?.days.find((d) => d.day === day) ?? null : null;
  const burstOf = (d: string) => (burstOn ? burst?.days.find((x) => x.day === d) ?? null : null);
  const burstDay = dayRow ? burstOf(dayRow.day) : null;
  const sellOf = (d: string) => (sellOn ? sell?.days.find((x) => x.day === d) ?? null : null);
  const sellDay = dayRow ? sellOf(dayRow.day) : null;
  const addedOn = (d: string) => (burstOf(d)?.net ?? 0) + (sellOf(d)?.net ?? 0);
  const adds = [burstOn && 'burst buys', sellOn && 'burst sells'].filter(Boolean).join(' and ');
  const t = data?.totals;
  const plan = data?.plan;
  // Every account-day of the range up to today: what "Replay all again" runs.
  const allDays = plan ? plan.fresh + plan.old + plan.missing + (plan.partial ?? 0) : 0;
  const askFresh = () => {
    if (!allDays) return;
    if (window.confirm(`Replay all ${allDays} account-days of this range again from the start? Saved replays are not reused; about ${span(allDays * (plan?.secondsPerDay ?? 60))}.`)) void ask(true);
  };
  const who = account === null ? 'All accounts' : names.get(account) ?? `Account ${account}`;
  const openRange = (by: ExitKind | null, title: string) => setOpened({ from: range.from, to: range.to, by, title });
  const oldDays = data ? data.days.filter((d) => dayState(d) === 'old-settings').length : 0;
  const shownSaved = w !== 'now' && w !== 'own' ? saved?.find((s) => s.hash === w) ?? null : null;
  const withText = w === 'now' ? 'current settings' : w === 'own' ? "each day's own settings" : shownSaved?.label || (shownSaved ? `settings of ${clock(shownSaved.firstSeen)}` : 'saved settings');

  const button = !plan ? { text: 'Replay these days', disabled: false }
    : plan.toRun === 0 ? { text: 'Up to date', disabled: true }
    : { text: `${(plan.old || plan.partial) && !plan.missing ? 'Replay again' : 'Replay'} ${plan.toRun} account-day${plan.toRun === 1 ? '' : 's'} · about ${span(plan.estimateSeconds)}`, disabled: false };

  return (
    <div ref={root} className={cn('grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3', full && 'h-screen overflow-y-auto bg-background p-4')}>
      {/* Always on top, whatever has loaded: the days, what is shown, and the button that has them replayed. */}
      <div className="grid gap-2.5 rounded-lg border border-border bg-[var(--card)] p-2.5">
        <div className="flex items-center gap-2">
          <History size={16} aria-hidden className="shrink-0 text-[var(--accent)]" />
          {/* What this is, said once (18 Dec 2026, owner: "koncha user friendly"): the account is a chip, not a second title. */}
          <b className="min-w-0 truncate text-[14px]">Real trades vs the replay</b>
          <span className="shrink-0 rounded-full bg-[var(--accent-soft)] px-2.5 py-0.5 text-[12px] font-semibold text-[var(--accent)]">{who}</span>
          {filtersKept && (
            <button type="button" onClick={resetFilters} title="Back to the last 7 days, compared with the current settings"
              className="ml-auto shrink-0 text-[12px] text-muted-foreground underline decoration-dotted hover:text-foreground">Reset filters</button>
          )}
          <button type="button" onClick={toggleFull} aria-label={full ? 'Leave full screen' : 'Full screen'} title={full ? 'Leave full screen' : 'Full screen'}
            className={cn('inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-md border border-border px-2.5 text-[12.5px] hover:border-[var(--accent)]', !filtersKept && 'ml-auto')}>
            {full ? <Minimize2 size={14} aria-hidden /> : <Maximize2 size={14} aria-hidden />}{!narrow && (full ? ' Exit full screen' : ' Full screen')}
          </button>
        </div>
        <div className="flex flex-wrap items-end gap-x-3 gap-y-2 max-[760px]:flex-col max-[760px]:items-stretch">
          <div className="grid min-w-0 gap-1 text-[11.5px] text-muted-foreground">
            <span className="flex items-center gap-1.5 text-[12px] font-medium text-foreground"><span aria-hidden="true" className="flex h-[18px] w-[18px] items-center justify-center rounded-full bg-muted text-[10.5px] font-semibold text-muted-foreground">1</span>Days</span>
            <DateRangePicker value={range} onChange={(v) => { setRange(v); setDay(null); setOpened(null); }} marks={marks}
              markWords={w === 'now'
                ? { full: 'Replayed, up to date (all accounts)', part: 'Partly replayed, or older settings' }
                : { full: 'Replayed (all accounts)', part: 'Some accounts only' }} />
          </div>
          <label className="grid min-w-0 gap-1 text-[11.5px] text-muted-foreground">
            <span className="flex items-center gap-1.5 text-[12px] font-medium text-foreground"><span aria-hidden="true" className="flex h-[18px] w-[18px] items-center justify-center rounded-full bg-muted text-[10.5px] font-semibold text-muted-foreground">2</span>Compare with</span>
            <select aria-label="Compare with" className="min-h-9 w-full rounded-md border border-border bg-[var(--bg)] px-2 text-[13px] text-foreground" value={w}
              onChange={(e) => { setW(e.target.value); setOpened(null); }}>
              <option value="now">Current settings</option>
              <option value="own">Each day's own settings</option>
              {(saved ?? []).filter((s) => !s.current && s.days > 0).map((s) => (
                <option key={s.hash} value={s.hash}>{s.label || `Settings of ${clock(s.firstSeen)}`} ({names.get(s.account) ?? `#${s.account}`})</option>
              ))}
            </select>
          </label>
          <div className="grid gap-1 text-[11.5px] text-muted-foreground">
            <span className="flex items-center gap-1.5 text-[12px] font-medium text-foreground"><span aria-hidden="true" className="flex h-[18px] w-[18px] items-center justify-center rounded-full bg-muted text-[10.5px] font-semibold text-muted-foreground">3</span>Add to the replay</span>
            <div className="flex flex-wrap gap-2">
              {([['Burst buys', burstOn, setBurstOn, "Add the burst buys (today's burst-buy settings) to the replay"], ['Burst sells', sellOn, setSellOn, "Add the burst sells (today's burst-sell setting, on or off on the desk) to the replay"]] as const).map(([name, on, set, title]) => (
                <label key={name} title={title} className={cn('inline-flex min-h-9 cursor-pointer items-center gap-2 rounded-full border px-3 text-[12.5px] max-[760px]:flex-1 max-[760px]:justify-center', on ? 'border-[var(--accent)] bg-[var(--accent)]/10 text-foreground' : 'border-border')}>
                  <input type="checkbox" role="switch" aria-label={name} checked={on} onChange={(e) => set(e.target.checked)} />
                  {name}
                </label>
              ))}
            </div>
          </div>
          <div className="flex flex-wrap gap-2 min-[761px]:ml-auto">
            <button type="button" onClick={() => void ask()} disabled={asking === 'Asking…' || button.disabled}
              title="Replays only the days missing or replayed with older settings; days already replayed with the current settings are reused (best practice)"
              className={cn('inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md px-3 text-[13px] font-semibold disabled:opacity-60 max-[760px]:w-full',
                button.disabled ? 'border border-[var(--up)] text-[var(--up)]' : 'bg-[var(--accent-fill)] text-[var(--accent-ink)] shadow-[0_6px_16px_-8px_var(--accent-fill)]')}>
              {button.disabled ? '✓' : <Play size={13} aria-hidden />} {button.text}
            </button>
            <button type="button" onClick={askFresh} disabled={asking === 'Asking…' || !allDays}
              title="Every day of this range replayed again from the start, the saved ones too"
              className="inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md border border-border px-2.5 text-[12.5px] hover:border-[var(--accent)] disabled:opacity-50 max-[760px]:w-full">
              <RotateCcw size={13} aria-hidden /> Replay all again{allDays ? ` (${allDays})` : ''}
            </button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted-foreground">
          {/* Where the chosen days stand, one chip each: what is ready, and what the button would run and why. */}
          {plan && (
            <span aria-label="Where these days stand" className="flex flex-wrap items-center gap-1.5">
              <span className="rounded-full bg-[var(--up-bg)] px-2.5 py-0.5 text-[var(--up)]">✓ <b>{plan.fresh}</b> ready (saved, reused)</span>
              {(plan.partial ?? 0) > 0 && <span className="rounded-full bg-[var(--accent-soft)] px-2.5 py-0.5 text-[var(--accent)]"><b>{plan.partial}</b> replayed before the day ended — to update</span>}
              {plan.old > 0 && <span className="rounded-full bg-[var(--down-bg)] px-2.5 py-0.5 text-[var(--down)]"><b>{plan.old}</b> with old settings — to update</span>}
              {plan.missing > 0 && <span className="rounded-full bg-muted px-2.5 py-0.5 text-foreground"><b>{plan.missing}</b> not replayed yet</span>}
            </span>
          )}
          {runs && !runs.worker.alive && <span className="text-[var(--down)]">· the replay worker is not running</span>}
          {asking && <span className="text-foreground">{asking}</span>}
        </div>
      </div>
      <nav aria-label="Parts of the Replay screen" className="flex flex-wrap items-center gap-2 text-[12.5px]">
        <span className={cn(segGroup('md'), 'max-w-full')}>
        {([['result', 'Result', 'result'], ['days', 'Day by day', 'Day by day'], ['signals', 'Signals', 'signals'], ...(burstOn ? [['buys', 'Burst buys list', 'burst-buys']] : []), ...(sellOn ? [['sells', 'Burst sells list', 'burst-sells']] : []),
          ['runs', busy ? 'Runs (running)' : 'Runs', 'Replay runs'], ['log', 'Saved replays', 'Replay log · saved by settings'], ['changes', 'Setting changes', 'changes']] as [string, string, string][]).map(([id, name, key]) => (
          <a key={id} href={`#replay-${id}`} aria-current={part === id ? 'true' : undefined} onClick={(e) => { e.preventDefault(); setPart(id); jump(id, key); }}
             className={cn(segItem(part === id), 'no-underline')}>{name}</a>
        ))}
        </span>
        <span className="min-[761px]:ml-auto"><FoldAll state={folds} onChange={setFolds} what="the Replay screen" /></span>
      </nav>
      <PanelFolds state={folds} onChange={setFolds}>

      {oldDays > 0 && w === 'now' && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--down)]/40 bg-[var(--down)]/5 p-2.5 text-[12.5px]">
          <b>{oldDays} day{oldDays === 1 ? ' was' : 's were'} replayed with older settings.</b>
          <span className="text-muted-foreground">Those results stay saved in the replay log below. Replay again to see them with the current settings.</span>
          <button type="button" className="rounded-md bg-[var(--accent-fill)] px-2.5 py-1 font-semibold text-[var(--accent-ink)]" onClick={() => void ask()}>Replay again</button>
        </div>
      )}

      <div id="replay-result" className="min-w-0 scroll-mt-2">
      <Panel foldKey="result" title={`${describeRange(range)} · real vs replay (${withText})`}>
        {error ? <Empty>Could not read the trades: {error}. Try a shorter range.</Empty> : !data || !t ? <Empty>Reading the trades…</Empty> : (
          <>
            {t.replayedDays === 0 && (
              <p className="m-0 mb-2 rounded bg-muted/60 px-2 py-1.5 text-[12.5px] text-muted-foreground">
                No day in this range is replayed with the {withText} yet, so only the real side shows.{w === 'now' ? <> Press <b>Replay</b> at the top to fill it in.</> : null}
              </p>
            )}
            <Figures real={t.replayedDays > 0 ? t.realOnReplayed : t.real} replay={t.replayedDays > 0 ? t.replay : null} onOpen={openRange} />
            {burstOn && <BurstSummary burst={burst} error={burstError} replayNet={t.replayedDays > 0 ? t.replay.net : null} realNet={t.replayedDays > 0 ? t.realOnReplayed.net : null} />}
            {sellOn && <SellSummary sell={sell} error={sellError} replayNet={t.replayedDays > 0 ? t.replay.net : null} realNet={t.replayedDays > 0 ? t.realOnReplayed.net : null} />}
            {burstOn && sellOn && burst && sell && t.replayedDays > 0 && (
              <p aria-label="Replay with both bursts" className="m-0 mt-2 text-[13px]">
                Replay + burst buys + burst sells: <b className={toneCls(t.replay.net + burst.totals.net + sell.totals.net)}>{signedInr(t.replay.net + burst.totals.net + sell.totals.net)}</b> <span className="text-muted-foreground">(real {signedInr(t.realOnReplayed.net)})</span>
              </p>
            )}
            {t.replayedAccountDays > 0 && t.replayedAccountDays < t.accountDays && (
              <p className="m-0 mt-2 text-[12px] text-muted-foreground">
                Like for like: both sides cover the <b className="text-foreground">{t.replayedAccountDays} of {t.accountDays}</b> account-days replayed. Real over the whole range: {signedInr(t.real.net)} on {count(t.real.trades)} trades.
              </p>
            )}
          </>
        )}
      </Panel>
      </div>

      {opened && <TradesOpened opened={opened} account={account} names={names} w={w} onClose={() => setOpened(null)}
        onKind={(by, title) => setOpened({ ...opened, by, title })} />}

      {data && (
        <div id="replay-days" className="min-w-0 scroll-mt-2">
        <Panel title="Day by day">
          <p className="m-0 mb-2 text-[12px] text-muted-foreground">Tap a day for its own figures and setting changes. The difference is against the real trades of the same accounts{adds ? `, with the ${adds} added to the replay` : ''}.</p>
          {narrow ? (
            <ul aria-label="Day by day" className="m-0 grid list-none gap-2 p-0">
              {[...data.days].reverse().map((d) => {
                const st = STATE_BADGE[dayState(d)];
                const b = burstOf(d.day), x = sellOf(d.day);
                return (
                  <li key={d.day}>
                    <button type="button" aria-expanded={day === d.day} onClick={() => { setDay(day === d.day ? null : d.day); setOpened(null); }}
                      className={cn('grid w-full gap-1.5 rounded-lg border px-3 py-2 text-left font-[inherit] text-foreground', day === d.day ? 'border-[var(--accent)] bg-[var(--accent)]/10' : 'border-border/60 bg-muted/25')}>
                      <span className="flex items-center justify-between gap-2 text-[13.5px] font-semibold"><When>{dayName(d.day)}</When><DiffBadge real={(d.realOnReplayed ?? d.real).net} replay={d.replay ? d.replay.net + addedOn(d.day) : null} /></span>
                      <span className="grid grid-cols-2 gap-x-3 gap-y-1 text-[12.5px] tabular-nums">
                        <span className="flex items-center justify-between gap-1"><span className="flex items-center gap-1.5 text-muted-foreground"><Dot c={REAL_C} />Real</span><span className={toneCls(d.real.net)}>{signedInr(d.real.net)}</span></span>
                        <span className="flex items-center justify-between gap-1"><span className="flex items-center gap-1.5 text-muted-foreground"><Dot c={REPLAY_C} />Replay</span>{d.replay ? <span className={toneCls(d.replay.net)}>{signedInr(d.replay.net)}</span> : <span className="text-muted-foreground">—</span>}</span>
                        {b && d.replay && b.buys > 0 && <span className="flex justify-between gap-1"><span className="text-muted-foreground">Burst buys</span><span className={toneCls(b.net)}>{signedInr(b.net)}</span></span>}
                        {x && d.replay && x.sales > 0 && <span className="flex justify-between gap-1"><span className="text-muted-foreground">Burst sells</span><span className={toneCls(x.net)}>{signedInr(x.net)}</span></span>}
                        <span className="flex justify-between gap-1"><span className="text-muted-foreground">Trades</span><span>{d.real.trades} / {d.replay?.trades ?? '—'}</span></span>
                        <span className="flex justify-between gap-1"><span className="text-muted-foreground">SL hits</span><span>{(d.realOnReplayed ?? d.real).byExit.sl.n} / {d.replay ? d.replay.byExit.sl.n : '—'}</span></span>
                      </span>
                      <span className="flex flex-wrap gap-1">
                        {partOf(d) ? <Badge tone="accent">{partOf(d)}</Badge> : (d.day < today || d.replay) && <Badge tone={st.tone}>{st.text}</Badge>}
                        {d.changes > 0 && <Badge tone="accent">{d.changes} setting change{d.changes === 1 ? '' : 's'}</Badge>}
                        {d.day === today && <Badge tone="dim">today, still trading</Badge>}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : <div className="overflow-x-auto rounded-xl border border-border">
            <table className="w-full min-w-[680px] border-collapse text-[13px] tabular-nums [&_td]:border [&_td]:border-border/70 [&_td]:px-2.5 [&_th]:border [&_th]:border-border/70 [&_th]:px-2.5" aria-label="Day by day">
              <thead className="bg-muted/50">
                <tr className="text-[10.5px] uppercase tracking-[0.5px] text-muted-foreground">
                  <th className="py-2 text-left font-semibold">Day</th>
                  <th className="py-2 text-right font-semibold"><span className="inline-flex items-center gap-1.5"><Dot c={REAL_C} />Real</span></th>
                  <th className="py-2 text-right font-semibold"><span className="inline-flex items-center gap-1.5"><Dot c={REPLAY_C} />Replay</span></th>
                  {burstOn && <th className="py-2 text-right font-semibold">Burst buys</th>}
                  {sellOn && <th className="py-2 text-right font-semibold">Burst sells</th>}
                  <th className="py-2 text-right font-semibold">Difference</th>
                  <th className="py-2 text-right font-semibold">SL real / replay</th>
                  <th className="py-2 text-left font-semibold">Notes</th>
                </tr>
              </thead>
              <tbody>
                {[...data.days].reverse().map((d) => {
                  const st = STATE_BADGE[dayState(d)];
                  return (
                    <tr key={d.day} className={cn('cursor-pointer odd:bg-muted/15 hover:bg-muted/40', day === d.day && '!bg-[var(--accent)]/10')}
                      onClick={() => { setDay(day === d.day ? null : d.day); setOpened(null); }}>
                      <td className="py-2 text-left"><When>{dayName(d.day)}</When></td>
                      <td className="py-2 text-right"><span className={toneCls(d.real.net)}>{signedInr(d.real.net)}</span> <span className="text-[11px] text-muted-foreground">{d.real.trades}</span></td>
                      <td className="py-2 text-right">{d.replay ? <><span className={toneCls(d.replay.net)}>{signedInr(d.replay.net)}</span> <span className="text-[11px] text-muted-foreground">{d.replay.trades}</span></> : <span className="text-muted-foreground">—</span>}</td>
                      {burstOn && <td className="py-2 text-right">{(() => {
                        const b = burstOf(d.day);
                        if (!b || !d.replay) return <span className="text-muted-foreground">—</span>;
                        return b.buys ? <><span className={toneCls(b.net)}>{signedInr(b.net)}</span> <span className="text-[11px] text-muted-foreground">{b.buys}</span></> : <span className="text-muted-foreground">0</span>;
                      })()}</td>}
                      {sellOn && <td className="py-2 text-right">{(() => {
                        const b = sellOf(d.day);
                        if (!b || !d.replay) return <span className="text-muted-foreground">—</span>;
                        return b.sales ? <><span className={toneCls(b.net)}>{signedInr(b.net)}</span> <span className="text-[11px] text-muted-foreground">{b.sales}</span></> : <span className="text-muted-foreground">0</span>;
                      })()}</td>}
                      <td className="py-2 text-right"><DiffBadge real={(d.realOnReplayed ?? d.real).net} replay={d.replay ? d.replay.net + addedOn(d.day) : null} /></td>
                      <td className="py-2 text-right">{(d.realOnReplayed ?? d.real).byExit.sl.n} / {d.replay ? d.replay.byExit.sl.n : '—'}</td>
                      <td className="py-2 text-left">
                        <span className="flex flex-wrap gap-1">
                          {partOf(d) ? <Badge tone="accent">{partOf(d)}</Badge> : (d.day < today || d.replay) && <Badge tone={st.tone}>{st.text}</Badge>}
                          {bookOf(d) && <Badge tone="dim">{bookOf(d)} book</Badge>}
                          {d.changes > 0 && <Badge tone="accent">{d.changes} setting change{d.changes === 1 ? '' : 's'}</Badge>}
                          {d.day === today && <Badge tone="dim">today, still trading</Badge>}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>}
        </Panel>
        </div>
      )}

      {dayRow && (
        <Panel foldKey="day" title={`${dayName(dayRow.day)} · real vs replay`} right={<button type="button" className="text-[12.5px] text-[var(--accent)]" onClick={() => setDay(null)}>Close</button>}>
          <Figures real={dayRow.realOnReplayed ?? dayRow.real} replay={dayRow.replay}
            onOpen={(by, title) => setOpened({ from: dayRow.day, to: dayRow.day, by, title })} />
          <p className="m-0 mt-1 text-[12px] text-muted-foreground">
            {dayRow.replayed.length
              ? `Replayed on the ${bookOf(dayRow)} book: ${dayRow.replayed.map((x) => `${names.get(x.account) ?? `account ${x.account}`} at ${clock(x.replayedAt)}`).join(', ')}.${dayRow.missing.length ? ` Not replayed: ${dayRow.missing.map((a) => names.get(a) ?? a).join(', ')}.` : ''}`
              : `This day is not replayed with the ${withText} yet.`}
          </p>
          {burstOn && (
            <div className="mt-3">
              <b className="mb-1.5 block text-[12.5px]">Burst buys{burstDay?.buys ? ` · ${signedInr(burstDay.net)}` : ''}</b>
              {burstError ? <p className="m-0 text-[12.5px]">Could not work out the burst buys: {burstError}</p>
                : !burst ? <p className="m-0 text-[12.5px] text-muted-foreground">Working out the burst buys…</p>
                : !burstDay?.counted.length ? <p className="m-0 text-[12.5px] text-muted-foreground">Not replayed yet: no burst buys to work out.</p>
                : <BurstRows rows={burstDay.rows} names={names} />}
            </div>
          )}
          {sellOn && (
            <div className="mt-3">
              <b className="mb-1.5 block text-[12.5px]">Burst sells{sellDay?.sales ? ` · ${signedInr(sellDay.net)}` : ''}</b>
              {sellError ? <p className="m-0 text-[12.5px]">Could not work out the burst sells: {sellError}</p>
                : !sell ? <p className="m-0 text-[12.5px] text-muted-foreground">Working out the burst sells…</p>
                : !sellDay?.counted.length ? <p className="m-0 text-[12.5px] text-muted-foreground">Not replayed yet: no burst sells to work out.</p>
                : <SellRows rows={sellDay.rows} names={names} />}
            </div>
          )}
          <div className="mt-3">
            <b className="mb-1.5 block text-[12.5px]">Signals · taken and not taken, by reason</b>
            <SignalsTable s={dayRow.signals} what={dayName(dayRow.day)} />
          </div>
        </Panel>
      )}

      {burstOn && burst && burst.totals.buys + burst.totals.skipped > 0 && (
        <div id="replay-buys" className="min-w-0 scroll-mt-2">
        <Panel foldKey="burst-buys" title={`Burst buys · ${describeRange(range)}`}>
          <BurstRows rows={burst.days.flatMap((d) => d.rows)} names={names} showDay />
        </Panel>
        </div>
      )}

      {sellOn && sell && sell.totals.sales + sell.totals.skipped > 0 && (
        <div id="replay-sells" className="min-w-0 scroll-mt-2">
        <Panel foldKey="burst-sells" title={`Burst sells · ${describeRange(range)}`}>
          <SellRows rows={sell.days.flatMap((d) => d.rows)} names={names} showDay />
        </Panel>
        </div>
      )}

      {data && (
        <div id="replay-signals" className="min-w-0 scroll-mt-2">
        <Panel foldKey="signals" title={`Signals · taken and not taken, by reason · ${describeRange(range)}`}>
          <SignalsTable s={data.signals} what={describeRange(range)} />
        </Panel>
        </div>
      )}

      <div id="replay-runs" className="min-w-0 scroll-mt-2">
      <Panel title="Replay runs">
        <Runs data={runs} onCancel={(id) => void stop(id)} names={names} />
      </Panel>
      </div>

      <div id="replay-log" className="min-w-0 scroll-mt-2">
      <Panel title="Replay log · saved by settings">
        <SavedLog saved={saved} names={names} shown={w} onShow={(x) => { setW(x); setOpened(null); }} onLabel={(h, l) => void label(h, l)} />
      </Panel>
      </div>

      <div id="replay-changes" className="min-w-0 scroll-mt-2">
      <Panel foldKey="changes" title={day ? `Setting changes · ${dayName(day)} session` : 'Setting changes'}>
        <Timeline changes={changes} names={names} day={day} />
      </Panel>
      </div>
      </PanelFolds>
    </div>
  );
}
