import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { History, Maximize2, Minimize2, Play, Square } from 'lucide-react';
import {
  EXIT_KINDS, EXIT_LABEL, askRun, cancelRun, getCompare, getRuns, getSaved, getTimeline, getTrades, labelSaved,
  type Compare, type CompareDay, type DayState, type DaySummary, type ExitKind, type Range, type ReplayRun, type ReplayTrade, type Runs as RunsAnswer,
  type SavedReplay, type SettingChange, type SettingDiff, type With,
} from '@/api/replay';
import { DateRangePicker, describeRange, istToday } from '@/components/ui/date-range-picker';
import { Empty, Panel, When } from '@/components/mobile/parts';
import { clock, inr, signedInr } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * The Replay menu (owner, 15 Dec 2026): "real trades left, replay right, net / profit / loss / trades / SL hits / BTC
 * move exits / slow move exits counted and valued, a count clicked opens its trades with their in and out; same or
 * different; every day's setting changes as a timeline; a custom date filter; the 10-second book where it is kept,
 * else the 1-minute" -- and the same day "more user friendly": the totals as tiles, each kind of exit a card that opens
 * its trades, the two sides' trades matched (in both / real only / replay only), the setting changes grouped and in
 * words, and the replay button always on top.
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

/** Round only the data end of a bar (4 px), flat on the zero line. */
function barPath(x: number, w: number, y0: number, y1: number, r = 4): string {
  const up = y1 < y0, h = Math.abs(y1 - y0), rr = Math.min(r, w / 2, h);
  if (h < 0.5) return `M${x},${y0}h${w}`;
  return up
    ? `M${x},${y0}V${y1 + rr}Q${x},${y1} ${x + rr},${y1}H${x + w - rr}Q${x + w},${y1} ${x + w},${y1 + rr}V${y0}Z`
    : `M${x},${y0}V${y1 - rr}Q${x},${y1} ${x + rr},${y1}H${x + w - rr}Q${x + w},${y1} ${x + w},${y1 - rr}V${y0}Z`;
}

/**
 * Net a day, real beside replay, as bars from zero (a loss below the line). Where a day is replayed for only some
 * accounts, the real bar is those accounts' own, so the pair is like for like. Hover a day for its numbers; the day
 * table below is the same in words.
 */
export function DayChart({ days, onPick, picked }: { days: CompareDay[]; onPick: (d: string) => void; picked: string | null }) {
  const [hover, setHover] = useState<number | null>(null);
  const pts = days.map((d) => ({ day: d.day, real: (d.realOnReplayed ?? d.real).net, replay: d.replay?.net ?? null, partial: !!d.replay && d.missing.length > 0 }));
  const W = Math.max(320, pts.length * 46), H = 190, top = 14, bottom = 28;
  const vals = pts.flatMap((p) => [p.real, p.replay ?? 0]);
  const hi = Math.max(0, ...vals), lo = Math.min(0, ...vals);
  const span0 = hi - lo || 1;
  const y = (v: number) => top + ((hi - v) / span0) * (H - top - bottom);
  const slot = W / Math.max(1, pts.length), bw = Math.min(16, (slot - 12) / 2);
  const h = hover === null ? null : pts[hover]!;
  return (
    <div className="relative">
      <div className="mb-1 flex flex-wrap items-center gap-3 text-[12px] text-muted-foreground">
        <span className="flex items-center gap-1.5"><Dot c={REAL_C} />Real</span>
        <span className="flex items-center gap-1.5"><Dot c={REPLAY_C} />Replay</span>
        <span>Net a day · tap a day to open it</span>
      </div>
      <div className="overflow-x-auto">
        <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} className="block min-w-full" role="img" aria-label="Net a day, real and replay">
          <line x1={0} x2={W} y1={y(0)} y2={y(0)} stroke="var(--muted)" strokeOpacity={0.5} strokeWidth={1} />
          <text x={2} y={top - 3} fontSize={10} fill="var(--dim)">{signedInr(hi)}</text>
          {lo < 0 && <text x={2} y={H - bottom + 11} fontSize={10} fill="var(--dim)">{signedInr(lo)}</text>}
          {pts.map((p, i) => {
            const cx = i * slot + slot / 2;
            return (
              <g key={p.day}>
                {(hover === i || picked === p.day) && <rect x={i * slot + 2} y={top - 6} width={slot - 4} height={H - top - bottom + 12} rx={6} fill="var(--accent)" fillOpacity={picked === p.day ? 0.1 : 0.06} />}
                <path d={barPath(cx - bw - 1, bw, y(0), y(p.real))} fill={REAL_C} />
                {p.replay !== null
                  ? <path d={barPath(cx + 1, bw, y(0), y(p.replay))} fill={REPLAY_C} />
                  : <text x={cx + 1 + bw / 2} y={y(0) - 4} fontSize={9} textAnchor="middle" fill="var(--dim)">—</text>}
                <text x={cx} y={H - 10} fontSize={10.5} textAnchor="middle" fill="var(--muted)">{p.day.slice(8)}{p.partial ? '*' : ''}</text>
                <rect x={i * slot} y={0} width={slot} height={H} fill="transparent" className="cursor-pointer"
                  onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} onClick={() => onPick(p.day)} />
              </g>
            );
          })}
        </svg>
      </div>
      {h && (
        <div className="pointer-events-none absolute top-6 z-10 min-w-[170px] rounded-lg border border-border bg-[var(--card)] p-2 text-[12px] tabular-nums shadow-lg"
          style={{ left: Math.min(Math.max(0, hover! * slot + slot / 2 - 85), Math.max(0, W - 180)) }}>
          <b>{dayName(h.day)}</b>
          <div className="mt-1 flex justify-between gap-3"><span className="flex items-center gap-1.5"><Dot c={REAL_C} />Real{h.partial ? ' (same accounts)' : ''}</span><span className={toneCls(h.real)}>{signedInr(h.real)}</span></div>
          <div className="flex justify-between gap-3"><span className="flex items-center gap-1.5"><Dot c={REPLAY_C} />Replay</span><span className={h.replay === null ? 'text-muted-foreground' : toneCls(h.replay)}>{h.replay === null ? 'not replayed' : signedInr(h.replay)}</span></div>
          {h.replay !== null && <div className="mt-0.5 flex justify-between gap-3 border-t border-border/60 pt-0.5"><span>Replay − real</span><span className={toneCls(h.replay - h.real)}>{signedInr(h.replay - h.real)}</span></div>}
        </div>
      )}
      {pts.some((p) => p.partial) && <p className="m-0 mt-1 text-[11.5px] text-muted-foreground">* replayed for some accounts only: its real bar is those accounts' alone.</p>}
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
      <td className="py-1 pr-1 whitespace-nowrap"><When>{clock(t.entryAt)}</When>→<When>{clock(t.exitAt)}</When> <span className="text-muted-foreground">{held(t)}</span></td>
      <td className="py-1 pr-1 text-right whitespace-nowrap">{t.entry.toFixed(1)}→{t.exit === null ? '—' : t.exit.toFixed(1)}</td>
      <td className="py-1 pr-1 whitespace-nowrap" title={t.reason}>{shortWhy(t.by)}</td>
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
    <Panel title={`${opened.title} · ${opened.from === opened.to ? dayName(opened.from) : `${dayName(opened.from)} – ${dayName(opened.to)}`}`}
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
          {shown.length === 0 ? <Empty>No trades here.</Empty> : (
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
                        <td className="py-1 pr-2 whitespace-nowrap">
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
                    <td className="py-1">{count(shown.length)} lines</td>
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
};
const SETTING_WORDS: Record<string, string> = {
  signal_move_exit: 'BTC move exit', signal_distance_delta: 'Distance rule', signal_distance_skip: 'Distance skip', signal_flow_skip: 'Flow skip',
  signal_trend_guard: 'Trend guard', signal_wipe_skip: 'Wipe-out skip', signal_every_swap: 'Every swap', signal_cap_swap: 'Cap swap',
  signal_momentum_guard: 'Momentum guard', signal_reentry: 'Re-entry', signal_zone_fresh_s: 'Zone fresh', signal_max_open: 'Max open',
  signal_strike_max_pct: 'Strike max %', signal_strike_max_fixed: 'Strike max (fixed)', session_loss_limit: 'Session loss limit',
  daily_loss_limit_on: 'Daily loss limit', signal_weekend_delta: 'Weekend delta', signal_btc_level_delta: 'BTC-level delta',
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
  if (typeof v === 'number') return /Pct$|takeProfit|stopLoss/.test(field) && Math.abs(v) <= 10 ? `${+(v * 100).toFixed(2)}%` : String(+v.toFixed(4));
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

function whereText(where: string[]): string {
  if (where.length === 1) return where[0]!;
  const by = new Map<string, number>();
  for (const w of where) { const a = w.split(' ')[0]!; by.set(a, (by.get(a) ?? 0) + 1); }
  return `${where.length} places: ${[...by].map(([a, n]) => `${a} ${n}`).join(', ')}`;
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
    <div className="grid gap-2">
      {[...byDay].map(([d, gs]) => (
        <div key={d}>
          <div className="mb-1 text-[12px] font-semibold">{dayName(d)} session <span className="font-normal text-muted-foreground">· {gs.length} change{gs.length === 1 ? '' : 's'}</span></div>
          <ol className="m-0 list-none border-l-2 border-border p-0 pl-3 text-[12.5px]">
            {gs.map((g, i) => {
              const id = `${d}-${i}`;
              return (
                <li key={id} className="relative py-1 before:absolute before:-left-[17px] before:top-[10px] before:h-[8px] before:w-[8px] before:rounded-full before:bg-[var(--accent)]">
                  <When>{clock(g.at)}</When>{' '}<b>{g.what}</b>{' '}
                  {g.note && !/^(new|removed)/.test(g.note) && g.field.endsWith('methods')
                    ? <span>{g.note}</span>
                    : g.before === null ? <span className="text-[var(--up)]">{g.note.split(',')[0] || 'new'}</span>
                    : g.after === null ? <span className="text-[var(--down)]">removed</span>
                    : (() => {
                        const inside = insideDiff(g.field, g.before, g.after);
                        if (inside === null) return <span><span className="text-muted-foreground line-through">{valueText(g.field, g.before)}</span> → <b>{valueText(g.field, g.after)}</b></span>;
                        if (inside.length === 0) return <span className="text-muted-foreground">no real difference (only the order it is stored in)</span>;
                        return <span>{inside.slice(0, 6).join('; ')}{inside.length > 6 ? `; and ${inside.length - 6} more` : ''}</span>;
                      })()}
                  {' '}
                  <button type="button" className="text-[11.5px] text-muted-foreground underline decoration-dotted" onClick={() => setOpen(open === id ? null : id)}>{whereText(g.where)}</button>
                  {g.source === 'backfill' && <span className="ml-1"><Badge tone="dim">from the evening snapshot</Badge></span>}
                  {open === id && <div className="mt-0.5 text-[11.5px] text-muted-foreground">{g.where.join(' · ')}</div>}
                </li>
              );
            })}
          </ol>
        </div>
      ))}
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

function Runs({ data, onCancel, names }: { data: RunsAnswer | null; onCancel: (id: number) => void; names: Map<number, string> }) {
  const active = data?.runs.some((r) => r.status === 'running' || r.status === 'queued') ?? false;
  const now = useNow(active);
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
      {runs.length === 0 ? <Empty>No replay asked for yet. Pick the days at the top and press the replay button.</Empty> : (
        <ul className="m-0 grid list-none gap-1 p-0 text-[12.5px]">
          {runs.slice(0, 12).map((r) => {
            const pct = r.totalDays ? Math.round((r.doneDays / r.totalDays) * 100) : 0;
            const who = r.accounts.length > 1 ? `${r.accounts.length} accounts` : names.get(r.accounts[0]!) ?? `#${r.accounts[0]}`;
            return (
              <li key={r.id} className="grid gap-0.5 border-t border-border/40 pt-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <Badge tone={RUN_TONE[r.status]}>{RUN_WORDS[r.status]}</Badge>
                  <span className="font-medium">{r.from === r.to ? dayName(r.from) : `${dayName(r.from)} – ${dayName(r.to)}`}</span>
                  <span className="text-muted-foreground">{who} · {r.mode === 'then' ? "each day's own settings" : 'settings at the time asked'} · {r.totalDays} to run{r.reused ? `, ${r.reused} reused` : ''}</span>
                  {(r.status === 'queued' || r.status === 'running') && (
                    <button type="button" className="inline-flex items-center gap-1 text-[var(--accent)]" onClick={() => onCancel(r.id)}><Square size={11} aria-hidden /> Stop</button>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-x-3 text-muted-foreground tabular-nums">
                  {r.status === 'running' && (
                    <>
                      <span className="flex items-center gap-1">
                        <span className="inline-block h-[6px] w-[120px] overflow-hidden rounded bg-muted"><span className="block h-full bg-[var(--accent)]" style={{ width: `${pct}%` }} /></span>
                        {r.doneDays}/{r.totalDays}{r.currentDay ? ` · now ${dayName(r.currentDay)}` : ''}
                      </span>
                      <span>running <b className="text-foreground">{clockOf(now - (r.startedAt ?? now))}</b></span>
                      <span>about <b className="text-foreground">{span(timeLeft(r, now, secondsPerDay))}</b> left · done by <When>{clock(now + timeLeft(r, now, secondsPerDay) * 1000)}</When></span>
                    </>
                  )}
                  {r.status === 'queued' && (
                    <span>asked <When>{clock(r.requestedAt)}</When> · {worker.alive ? <>starts in about <b className="text-foreground">{span(startsIn.get(r.id) ?? 0)}</b>, takes about <b className="text-foreground">{span(timeLeft(r, now, secondsPerDay))}</b></> : <>takes about <b className="text-foreground">{span(timeLeft(r, now, secondsPerDay))}</b> once the worker runs</>}</span>
                  )}
                  {(r.status === 'done' || r.status === 'failed' || r.status === 'cancelled') && r.finishedAt && (
                    <span>{r.startedAt ? <>took <b className="text-foreground">{span((r.finishedAt - r.startedAt) / 1000)}</b> · </> : null}{r.doneDays}/{r.totalDays} done · ended <When>{clock(r.finishedAt)}</When></span>
                  )}
                  {r.error && <span className="text-[var(--down)]">{r.error}</span>}
                </div>
              </li>
            );
          })}
        </ul>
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

function SavedLog({ saved, names, shown, onShow, onLabel }: {
  saved: SavedReplay[] | null; names: Map<number, string>; shown: With; onShow: (w: With) => void; onLabel: (hash: string, label: string) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ hash: string; text: string } | null>(null);
  if (saved === null) return <Empty>Reading the saved replays…</Empty>;
  const used = saved.filter((s) => s.days > 0 || s.current);
  if (used.length === 0) return <Empty>Nothing saved yet. Each replay is kept here under the settings it used, so old settings' results stay to compare.</Empty>;
  return (
    <ul className="m-0 grid list-none gap-1.5 p-0 text-[12.5px]">
      {used.map((s) => {
        const g = groupDiffs(s.changesToNow);
        return (
          <li key={s.hash} className={cn('rounded-lg border p-2', shown === s.hash ? 'border-[var(--accent)]' : 'border-border')}>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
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
              <span className="text-muted-foreground">{names.get(s.account) ?? `#${s.account}`} · first seen <When>{clock(s.firstSeen)}</When></span>
              <span className="ml-auto flex items-center gap-2 tabular-nums">
                {s.days > 0 ? <>{s.days} day{s.days === 1 ? '' : 's'} · <b className={toneCls(s.net)}>{signedInr(s.net)}</b> · {count(s.trades)} trades</> : <span className="text-muted-foreground">no day in this range</span>}
                {!s.current && s.days > 0 && (
                  <button type="button" className={cn('rounded border px-2 py-0.5', shown === s.hash ? 'border-[var(--accent)] text-[var(--accent)]' : 'border-border')}
                    onClick={() => onShow(shown === s.hash ? 'now' : s.hash)}>{shown === s.hash ? 'Showing' : 'Show this'}</button>
                )}
              </span>
            </div>
            {!s.current && s.changesToNowCount > 0 && (
              <div className="mt-1">
                <button type="button" className="text-[12px] text-muted-foreground underline decoration-dotted" onClick={() => setOpen(open === s.hash ? null : s.hash)}>
                  {s.changesToNowCount} difference{s.changesToNowCount === 1 ? '' : 's'} from now
                </button>
                {open === s.hash && (
                  <ul className="m-0 mt-1 list-disc pl-5 text-[12px]">
                    {g.map((x, i) => <li key={i}><b>{x.what}</b> {x.how}{x.n > 1 ? <span className="text-muted-foreground"> · {x.n} strategies</span> : null}</li>)}
                    {s.changesToNowCount > s.changesToNow.length && <li className="text-muted-foreground">and {s.changesToNowCount - s.changesToNow.length} more</li>}
                  </ul>
                )}
              </div>
            )}
          </li>
        );
      })}
    </ul>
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
};
/** A day's state across its accounts: the worst one says it. */
/** "2 of 4 accounts" when a day is replayed for some of its accounts only; null when all or none. */
export function partOf(d: CompareDay): string | null {
  const all = d.replayed.length + d.missing.length;
  return d.replayed.length > 0 && d.missing.length > 0 ? `${d.replayed.length} of ${all} accounts replayed` : null;
}
export function dayState(d: CompareDay): DayState {
  const s = new Set(d.states.map((x) => x.state));
  return s.has('old-settings') ? 'old-settings' : s.has('old-engine') ? 'old-engine' : s.has('missing') ? 'missing' : 'fresh';
}

export function ReplayScreen({ account, accounts = [] }: { account: number | null; accounts?: { id: number; name: string }[] }) {
  const today = istToday();
  const [range, setRange] = useState<Range>({ from: shift(today, -6), to: today });
  const [w, setW] = useState<With>('now');
  const [data, setData] = useState<Compare | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [changes, setChanges] = useState<SettingChange[] | null>(null);
  const [runs, setRuns] = useState<RunsAnswer | null>(null);
  const [saved, setSaved] = useState<SavedReplay[] | null>(null);
  const [day, setDay] = useState<string | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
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
    return () => { live = false; };
  }, [range.from, range.to, account, w]);
  useEffect(() => load(), [load]);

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

  const ask = async () => {
    setAsking('Asking…');
    try {
      const r = await askRun({ from: range.from, to: range.to > today ? today : range.to }, account);
      setAsking(r.upToDate ? `Already up to date: all ${r.reused} account-days are saved with the current settings.`
        : r.created ? `Queued ${r.run?.totalDays ?? 0} account-days (about ${span(r.estimateSeconds)})${r.reused ? `; ${r.reused} reused` : ''}.`
        : 'These days are already waiting or running.');
      setRuns(await getRuns());
      if (r.upToDate) load();
    } catch (e) { setAsking((e as Error).message); }
  };
  const stop = async (id: number) => { try { await cancelRun(id); setRuns(await getRuns()); } catch (e) { setAsking((e as Error).message); } };
  const label = async (hash: string, text: string) => { try { await labelSaved(hash, text); setSaved((await getSaved(range, account)).saved); } catch (e) { setAsking((e as Error).message); } };

  const dayRow = day ? data?.days.find((d) => d.day === day) ?? null : null;
  const t = data?.totals;
  const plan = data?.plan;
  const who = account === null ? 'All accounts' : names.get(account) ?? `Account ${account}`;
  const openRange = (by: ExitKind | null, title: string) => setOpened({ from: range.from, to: range.to, by, title });
  const oldDays = data ? data.days.filter((d) => dayState(d) === 'old-settings').length : 0;
  const shownSaved = w !== 'now' && w !== 'own' ? saved?.find((s) => s.hash === w) ?? null : null;
  const withText = w === 'now' ? 'current settings' : w === 'own' ? "each day's own settings" : shownSaved?.label || (shownSaved ? `settings of ${clock(shownSaved.firstSeen)}` : 'saved settings');

  const button = !plan ? { text: 'Replay these days', disabled: false }
    : plan.toRun === 0 ? { text: 'Up to date', disabled: true }
    : { text: `${plan.old && !plan.missing ? 'Replay again' : 'Replay'} ${plan.toRun} account-day${plan.toRun === 1 ? '' : 's'} · about ${span(plan.estimateSeconds)}`, disabled: false };

  return (
    <div ref={root} className={cn('grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3', full && 'h-screen overflow-y-auto bg-background p-4')}>
      {/* Always on top, whatever has loaded: the days, what is shown, and the button that has them replayed. */}
      <div className="grid gap-2 rounded-lg border border-border bg-[var(--card)] p-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <History size={16} aria-hidden className="text-[var(--accent)]" />
          <b className="text-[14px]">Replay · {who}</b>
          <DateRangePicker value={range} onChange={(v) => { setRange(v); setDay(null); setOpened(null); }} />
          <label className="flex items-center gap-1 text-[12.5px] text-muted-foreground">
            Compare with
            <select aria-label="Compare with" className="rounded border border-border bg-transparent px-1 py-1 text-[12.5px] text-foreground" value={w}
              onChange={(e) => { setW(e.target.value); setOpened(null); }}>
              <option value="now">Current settings</option>
              <option value="own">Each day's own settings</option>
              {(saved ?? []).filter((s) => !s.current && s.days > 0).map((s) => (
                <option key={s.hash} value={s.hash}>{s.label || `Settings of ${clock(s.firstSeen)}`} ({names.get(s.account) ?? `#${s.account}`})</option>
              ))}
            </select>
          </label>
          <button type="button" onClick={() => void ask()} disabled={asking === 'Asking…' || button.disabled}
            className={cn('inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[13px] font-semibold disabled:opacity-60',
              button.disabled ? 'border border-[var(--up)] text-[var(--up)]' : 'bg-[var(--accent)] text-black')}>
            {button.disabled ? '✓' : <Play size={13} aria-hidden />} {button.text}
          </button>
          <button type="button" onClick={toggleFull} aria-label={full ? 'Leave full screen' : 'Full screen'} title={full ? 'Leave full screen' : 'Full screen'}
            className="ml-auto inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-[12.5px] hover:border-[var(--accent)]">
            {full ? <Minimize2 size={14} aria-hidden /> : <Maximize2 size={14} aria-hidden />} {full ? 'Exit full screen' : 'Full screen'}
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted-foreground">
          {plan && <span>Against the current settings: <b className="text-[var(--up)]">{plan.fresh}</b> saved and reused · <b className={plan.old ? 'text-[var(--down)]' : ''}>{plan.old}</b> with old settings · <b>{plan.missing}</b> not replayed</span>}
          {runs && !runs.worker.alive && <span className="text-[var(--down)]">· the replay worker is not running</span>}
          {asking && <span className="text-foreground">{asking}</span>}
        </div>
      </div>

      {oldDays > 0 && w === 'now' && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--down)]/40 bg-[var(--down)]/5 p-2.5 text-[12.5px]">
          <b>{oldDays} day{oldDays === 1 ? ' was' : 's were'} replayed with older settings.</b>
          <span className="text-muted-foreground">Those results stay saved in the replay log below. Replay again to see them with the current settings.</span>
          <button type="button" className="rounded-md bg-[var(--accent)] px-2.5 py-1 font-semibold text-black" onClick={() => void ask()}>Replay again</button>
        </div>
      )}

      <Panel title={`${describeRange(range)} · real vs replay (${withText})`}>
        {error ? <Empty>Could not read the trades: {error}. Try a shorter range.</Empty> : !data || !t ? <Empty>Reading the trades…</Empty> : (
          <>
            {t.replayedDays === 0 && (
              <p className="m-0 mb-2 rounded bg-muted/60 px-2 py-1.5 text-[12.5px] text-muted-foreground">
                No day in this range is replayed with the {withText} yet, so only the real side shows.{w === 'now' ? <> Press <b>Replay</b> at the top to fill it in.</> : null}
              </p>
            )}
            <Figures real={t.replayedDays > 0 ? t.realOnReplayed : t.real} replay={t.replayedDays > 0 ? t.replay : null} onOpen={openRange} />
            {t.replayedAccountDays > 0 && t.replayedAccountDays < t.accountDays && (
              <p className="m-0 mt-2 text-[12px] text-muted-foreground">
                Like for like: both sides cover the <b className="text-foreground">{t.replayedAccountDays} of {t.accountDays}</b> account-days replayed. Real over the whole range: {signedInr(t.real.net)} on {count(t.real.trades)} trades.
              </p>
            )}
          </>
        )}
      </Panel>

      {opened && <TradesOpened opened={opened} account={account} names={names} w={w} onClose={() => setOpened(null)}
        onKind={(by, title) => setOpened({ ...opened, by, title })} />}

      {data && (
        <Panel title="Day by day">
          <DayChart days={data.days} picked={day} onPick={(d) => { setDay(day === d ? null : d); setOpened(null); }} />
          <p className="m-0 mb-1 mt-3 text-[12px] text-muted-foreground">Tap a day for its own figures and setting changes. The difference is against the real trades of the same accounts.</p>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] text-[13px] tabular-nums" aria-label="Day by day">
              <thead>
                <tr className="text-[10.5px] uppercase tracking-[0.5px] text-muted-foreground">
                  <th className="py-1 text-left font-medium">Day</th>
                  <th className="py-1 text-right font-medium">Real</th>
                  <th className="py-1 text-right font-medium">Replay</th>
                  <th className="py-1 text-right font-medium">Difference</th>
                  <th className="py-1 text-right font-medium">SL real / replay</th>
                  <th className="py-1 pl-2 text-left font-medium">Notes</th>
                </tr>
              </thead>
              <tbody>
                {[...data.days].reverse().map((d) => {
                  const st = STATE_BADGE[dayState(d)];
                  return (
                    <tr key={d.day} className={cn('cursor-pointer border-t border-border/40 hover:bg-muted/40', day === d.day && 'bg-muted/60')}
                      onClick={() => { setDay(day === d.day ? null : d.day); setOpened(null); }}>
                      <td className="py-1.5"><When>{dayName(d.day)}</When></td>
                      <td className="py-1.5 text-right"><span className={toneCls(d.real.net)}>{signedInr(d.real.net)}</span> <span className="text-[11px] text-muted-foreground">{d.real.trades}</span></td>
                      <td className="py-1.5 text-right">{d.replay ? <><span className={toneCls(d.replay.net)}>{signedInr(d.replay.net)}</span> <span className="text-[11px] text-muted-foreground">{d.replay.trades}</span></> : <span className="text-muted-foreground">—</span>}</td>
                      <td className="py-1.5 text-right"><DiffBadge real={(d.realOnReplayed ?? d.real).net} replay={d.replay?.net ?? null} /></td>
                      <td className="py-1.5 text-right">{(d.realOnReplayed ?? d.real).byExit.sl.n} / {d.replay ? d.replay.byExit.sl.n : '—'}</td>
                      <td className="py-1.5 pl-2">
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
          </div>
        </Panel>
      )}

      {dayRow && (
        <Panel title={`${dayName(dayRow.day)} · real vs replay`} right={<button type="button" className="text-[12.5px] text-[var(--accent)]" onClick={() => setDay(null)}>Close</button>}>
          <Figures real={dayRow.realOnReplayed ?? dayRow.real} replay={dayRow.replay}
            onOpen={(by, title) => setOpened({ from: dayRow.day, to: dayRow.day, by, title })} />
          <p className="m-0 mt-1 text-[12px] text-muted-foreground">
            {dayRow.replayed.length
              ? `Replayed on the ${bookOf(dayRow)} book: ${dayRow.replayed.map((x) => `${names.get(x.account) ?? `account ${x.account}`} at ${clock(x.replayedAt)}`).join(', ')}.${dayRow.missing.length ? ` Not replayed: ${dayRow.missing.map((a) => names.get(a) ?? a).join(', ')}.` : ''}`
              : `This day is not replayed with the ${withText} yet.`}
          </p>
        </Panel>
      )}

      <Panel title="Replay runs">
        <Runs data={runs} onCancel={(id) => void stop(id)} names={names} />
      </Panel>

      <Panel title="Replay log · saved by settings">
        <SavedLog saved={saved} names={names} shown={w} onShow={(x) => { setW(x); setOpened(null); }} onLabel={(h, l) => void label(h, l)} />
      </Panel>

      <Panel title={day ? `Setting changes · ${dayName(day)} session` : 'Setting changes'}>
        <Timeline changes={changes} names={names} day={day} />
      </Panel>
    </div>
  );
}
