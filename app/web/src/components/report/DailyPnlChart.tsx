import { useEffect, useMemo, useRef, useState } from 'react';
import { FoldButton, useFold } from '@/components/ui/fold';
import { useSynced } from '@/hooks/useSynced';
import type { DayRow, DeltaDaysReport } from '@/types/report';
import { segGroup, segItem } from '@/components/ui/segment';
import { inr, signedInr, usdToInr } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * The days and the running total they add up to, as one chart (owner, 6 Oct 2026).
 *
 * Each day is three bars side by side -- what was booked in profit (green, up), what was booked in loss (red,
 * down) and Delta's charges (a milder red, down) -- and over the same days runs the cumulative line. One plot and
 * one scale: the bars and the line are the same rupees, so a tall green bar and the step it puts in the line can
 * be read off the same axis. (They were two stacked panels for a few hours; the owner wanted them together, and
 * with one shared scale that is honest -- it is a second axis that would not be.)
 *
 * The bar it replaced rounded its scale up to the next ₹50,000, so a ₹5,000 day was a sliver; the scale here is
 * the data's own, to a round step.
 *
 * Colour says profit, loss and charge, and so does the place: profit is above the line and first in its group, a
 * loss below it and second, the charge below it and last -- for a reader who cannot tell the two reds apart.
 */
type Period = 'Daily' | 'Weekly' | 'Monthly';
export type PnlBucket = {
  key: string;
  /** Under the axis: "6 Oct", "W40", "Oct '26". */
  label: string;
  /** In the readout: "Tue, 6 Oct 2026", "Week to 2026-10-06", "October 2026". */
  title: string;
  /** Booked in gains and booked in losses, ₹, each a positive number; a day can have both. */
  profit: number;
  loss: number;
  /** Booked before charges, ₹: profit − loss. */
  booked: number;
  /** Delta's fee and GST, ₹, as a positive number. */
  charges: number;
  net: number;
  /** The running total up to and including this bucket: of the net, or of the booked when charges are left out. */
  cumulative: number;
  trades: number;
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dateOf = (day: string) => new Date(`${day}T00:00:00Z`);
const dayLabel = (day: string) => { const d = dateOf(day); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; };
const dayTitle = (day: string) => dateOf(day).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
/** ISO week, so a week that crosses a year's end is one week. */
function isoWeek(day: string): { year: number; week: number } {
  const d = dateOf(day);
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  return { year: d.getUTCFullYear(), week: Math.ceil(((d.getTime() - yearStart) / 86_400_000 + 1) / 7) };
}

/** The rows as bars: a day each, or added into weeks or months; the running total with or without charges. */
export function bucketsOf(rows: readonly DayRow[], period: Period, includeCharges = true): PnlBucket[] {
  const groups = new Map<string, { label: string; title: string; profit: number; loss: number; charges: number; trades: number }>();
  for (const r of rows) {
    let key = r.day, label = dayLabel(r.day), title = dayTitle(r.day);
    if (period === 'Weekly') {
      const w = isoWeek(r.day);
      key = `${w.year}-W${String(w.week).padStart(2, '0')}`; label = `W${String(w.week).padStart(2, '0')}`; title = `Week to ${r.day}`;
    } else if (period === 'Monthly') {
      const d = dateOf(r.day);
      key = r.day.slice(0, 7); label = `${MONTHS[d.getUTCMonth()]} '${String(d.getUTCFullYear()).slice(-2)}`;
      title = d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    }
    const g = groups.get(key) ?? { label, title, profit: 0, loss: 0, charges: 0, trades: 0 };
    // A server from before the split sends the day's booked figure only: all of it is then the one or the other.
    const split = r.profitUsd !== undefined && r.lossUsd !== undefined;
    g.profit += usdToInr(split ? r.profitUsd : Math.max(0, r.realisedUsd)) ?? 0;
    g.loss += usdToInr(split ? r.lossUsd : Math.max(0, -r.realisedUsd)) ?? 0;
    g.charges += Math.max(0, usdToInr(r.chargesUsd) ?? 0);
    g.trades += r.trades || 0;
    g.title = title;                       // a week's title ends on its last day in the range
    groups.set(key, g);
  }
  let running = 0;
  return [...groups.entries()].map(([key, g]) => {
    const booked = g.profit - g.loss;
    const net = booked - g.charges;
    running += includeCharges ? net : booked;
    return { key, label: g.label, title: g.title, profit: g.profit, loss: g.loss, booked, charges: g.charges, net, cumulative: running, trades: g.trades };
  });
}

/** Round steps from at or under `lo` to at or over `hi`, zero among them: 1, 2, 2.5 or 5 times a power of ten apart. */
export function niceTicks(lo: number, hi: number, about = 4): number[] {
  const min = Math.min(0, lo), max = Math.max(0, hi);
  const span = max - min || 1;
  const raw = span / about;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? 10 * pow;
  const out: number[] = [];
  for (let v = Math.floor(min / step) * step; v <= Math.ceil(max / step) * step + step / 2; v += step) out.push(Math.round(v * 1e6) / 1e6);
  return out;
}

/** An axis figure: ₹950, ₹1.5K, ₹12K, ₹1.2L -- short, because the bars and the readout carry the exact ones. */
export function compactInr(v: number): string {
  const a = Math.abs(v), sign = v < 0 ? '−' : '';
  const trim = (n: number) => String(Math.round(n * 10) / 10);
  if (a >= 100_000) return `${sign}₹${trim(a / 100_000)}L`;
  if (a >= 1_000) return `${sign}₹${trim(a / 1_000)}K`;
  return `${sign}₹${Math.round(a)}`;
}

/** A bar grown from `base` to `end`, its data end rounded and its base square. */
function barPath(x: number, w: number, base: number, end: number, round = true): string {
  const h = Math.abs(end - base);
  const r = round ? Math.min(4, w / 2, h) : 0;
  const s = end < base ? 1 : -1;            // +1: grows up the screen
  return `M${x},${base} V${end + s * r} Q${x},${end} ${x + r},${end} H${x + w - r} Q${x + w},${end} ${x + w},${end + s * r} V${base} Z`;
}

const PROFIT = 'var(--up)';
const LOSS = 'var(--down)';
const CHARGE = 'var(--charge)';
const LINE = 'var(--accent)';
/** The card's own ground, for the gap between stacked parts and the ring round the line's end. */
const SURFACE = 'var(--bg)';

export interface DailyPnlChartProps {
  rows: DayRow[];
  /** The running total after charges (the default), or before them -- the page's own switch. */
  includeCharges?: boolean;
  /**
   * Delta's own record of the same days (owner, 23 Dec 2026: "desk pnl delta pnl rendu tab venum"). Given, the card
   * shows two tabs: Desk P&L (the desk's trades, as before) and Delta P&L (Delta's wallet). Left out, no tabs.
   */
  delta?: Pick<DeltaDaysReport, 'days' | 'syncedAt' | 'partial'> | null;
}

type Source = 'desk' | 'delta';
const SOURCES: { id: Source; label: string }[] = [{ id: 'desk', label: 'Desk P&L' }, { id: 'delta', label: 'Delta P&L' }];

const hhmm = (ms: number) => new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });

export function DailyPnlChart({ rows: deskRows, includeCharges = true, delta }: DailyPnlChartProps) {
  const [open, setOpen] = useFold('pnl-daily');
  const [savedSource, setSource] = useSynced<Source>('report:daily-source', 'desk');
  const tabs = delta !== undefined;
  const source: Source = tabs && savedSource === 'delta' ? 'delta' : 'desk';
  const rows = source === 'delta' ? (delta?.days ?? []) : deskRows;
  const count = source === 'delta' ? 'Fills' : 'Trades';
  const [period, setPeriod] = useSynced<Period>('report:daily-period', 'Daily');
  const [asTable, setAsTable] = useSynced<boolean>('report:daily-table', false);
  const [at, setAt] = useState<number | null>(null);

  // Drawn in real pixels at the card's width, so a bar is never wider than 24px and text is never scaled.
  const wrap = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(720);
  const data = useMemo(() => bucketsOf(rows ?? [], period, includeCharges), [rows, period, includeCharges]);
  const n = data.length;
  // Measured once the plot is on the page -- it is not while the rows are still being read, or the table is shown.
  const plotted = open && !asTable && n > 0;
  useEffect(() => {
    const el = wrap.current;
    if (!plotted || !el) return undefined;
    const measure = () => { const w = Math.round(el.clientWidth); if (w > 0) setWidth(w); };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [plotted]);
  const total = data.reduce((s, d) => s + (includeCharges ? d.net : d.booked), 0);
  useEffect(() => { if (at !== null && at >= n) setAt(null); }, [at, n]);

  const narrow = width < 520;
  const padL = narrow ? 40 : 54;
  const padR = narrow ? 70 : 78;                       // room for the line's end label, to "+₹1,00,000"
  const top = 14;
  const plotH = narrow ? 230 : 300;
  const H = top + plotH + 24;
  const plotW = Math.max(40, width - padL - padR);
  const band = n ? plotW / n : plotW;
  // Three bars to a day with a 2px gap between them, never wider than 24px each, and air left in the band.
  const slot = Math.max(2, Math.min(24, (band * 0.86 - 4) / 3));
  const groupW = slot * 3 + 4;
  const cx = (i: number) => padL + band * (i + 0.5);
  const barX = (i: number, k: 0 | 1 | 2) => cx(i) - groupW / 2 + k * (slot + 2);

  // One scale for all of it: the tallest bar, the deepest, and the line's own high and low, with a little headroom.
  const hi = Math.max(...data.map((d) => Math.max(d.profit, d.cumulative)), 0);
  const lo = Math.min(...data.map((d) => Math.min(-d.loss, -d.charges, d.cumulative)), 0);
  const ticks = niceTicks(lo * 1.06, hi * 1.06, narrow ? 5 : 6);
  const yLo = ticks[0] ?? -1, yHi = ticks[ticks.length - 1] ?? 1;
  const y = (v: number) => top + plotH * (1 - (v - yLo) / (yHi - yLo || 1));
  const zero = y(0);
  /** A bar's far end: where its value is, and never less than 1.5px from the zero line so a small day still shows. */
  const upTo = (v: number) => Math.min(zero - 1.5, y(v));
  const downTo = (v: number) => Math.max(zero + 1.5, y(-v));

  const line = data.map((d, i) => `${i ? 'L' : 'M'}${cx(i).toFixed(1)},${y(d.cumulative).toFixed(1)}`).join(' ');
  const last = data[n - 1];
  // A date under every group would collide: one about every 56px, and always the last.
  const every = Math.max(1, Math.ceil(56 / band));
  const labelled = (i: number) => i === n - 1 || (i % every === 0 && n - 1 - i >= every * 0.6);
  // A dot on every day while there is room for one; always on the last, and on the day being read.
  const dotted = band >= 20;
  const hovered = at !== null ? data[at] ?? null : null;

  const onKey = (e: React.KeyboardEvent) => {
    if (!n) return;
    const go = (i: number) => { e.preventDefault(); setAt(Math.max(0, Math.min(n - 1, i))); };
    if (e.key === 'ArrowRight') go((at ?? -1) + 1);
    else if (e.key === 'ArrowLeft') go((at ?? n) - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(n - 1);
    else if (e.key === 'Escape') setAt(null);
  };

  return (
    <div className="pnl-panel-card fold-host" data-folded={!open} role="region" aria-label="Daily P&L Chart">
      <div className="pnl-panel-header fold-head">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1"><FoldButton open={open} onToggle={() => setOpen(!open)} label="Daily P&L Chart" /><h2 className="pnl-panel-title m-0">Daily P&L</h2></span>
          <span className={cn('pnl-daily-badge', total < 0 && 'text-[var(--down)] bg-[var(--down-tint)] border-[var(--down-line)]')}>
            {includeCharges ? 'Net' : 'Gross'} {signedInr(total)}
          </span>
          {tabs && (
            <div role="tablist" aria-label="P&L source" className={segGroup('sm', 'seg-tabs w-fit')}>
              {SOURCES.map(({ id, label }) => (
                <button key={id} type="button" role="tab" aria-selected={source === id} onClick={() => setSource(id)} className={segItem(source === id)}>
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button type="button" aria-pressed={asTable} onClick={() => setAsTable(!asTable)}
                  className="m-0 h-[30px] appearance-none rounded-md border border-solid border-border bg-transparent px-2.5 font-[inherit] text-[12px] text-muted-foreground hover:bg-muted hover:text-foreground">
            {asTable ? 'Chart' : 'Table'}
          </button>
          <select className="pnl-select" aria-label="Period selector" value={period} onChange={(e) => setPeriod(e.target.value as Period)}>
            <option value="Daily">Daily</option>
            <option value="Weekly">Weekly</option>
            <option value="Monthly">Monthly</option>
          </select>
        </div>
      </div>

      {source === 'delta' && (
        <p className="m-0 mb-2 text-[11.5px] text-muted-foreground" aria-label="Delta source note">
          From Delta's own wallet record (fills, fees, funding), not the desk's trades. Read every night at 23:59 and by Logs → Ledger sync
          {delta?.syncedAt ? `; last read ${hhmm(delta.syncedAt)}` : ''}. Today shows after tonight's read.
          {delta && delta.partial.length > 0 ? ` Not complete for ${delta.partial.length} day${delta.partial.length > 1 ? 's' : ''}: ${delta.partial.slice(-5).join(', ')}${delta.partial.length > 5 ? ' …' : ''}.` : ''}
        </p>
      )}
      {n === 0 ? (
        <div className="pnl-empty">{source === 'delta' && !delta ? 'Reading Delta’s record…' : 'No trading days in selected date range.'}</div>
      ) : (
        <>
          {/* What each mark is. Text in the page's own ink; the mark beside it carries the colour. */}
          <ul aria-label="legend" className="m-0 mb-2 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-[11.5px] text-muted-foreground">
            <li className="inline-flex items-center gap-1.5"><i aria-hidden className="inline-block h-2.5 w-2.5 rounded-[2px]" style={{ background: PROFIT }} />Booked profit</li>
            <li className="inline-flex items-center gap-1.5"><i aria-hidden className="inline-block h-2.5 w-2.5 rounded-[2px]" style={{ background: LOSS }} />Booked loss</li>
            <li className="inline-flex items-center gap-1.5"><i aria-hidden className="inline-block h-2.5 w-2.5 rounded-[2px]" style={{ background: CHARGE }} />Charges</li>
            <li className="inline-flex items-center gap-1.5"><i aria-hidden className="inline-block h-0.5 w-4 rounded" style={{ background: LINE }} />Cumulative {includeCharges ? 'net' : 'gross'}</li>
          </ul>

          {asTable ? (
            <div className="max-h-[320px] overflow-auto rounded-md border border-solid border-border">
              <table aria-label="Daily P&L table" className="w-full border-collapse text-[12px] tabular-nums">
                <thead className="sticky top-0 bg-[var(--panel)] text-[11px] text-muted-foreground">
                  <tr>
                    {[period === 'Daily' ? 'Day' : period === 'Weekly' ? 'Week' : 'Month', 'Profit', 'Loss', 'Charges', 'Net', 'Cumulative', count].map((h, i) => (
                      <th key={h} scope="col" className={cn('px-2 py-1.5 font-semibold', i === 0 ? 'text-left' : 'text-right')}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {[...data].reverse().map((d) => (
                    <tr key={d.key} className="border-0 border-t border-solid border-border">
                      <td className="whitespace-nowrap px-2 py-1 text-left font-[inherit]">{d.title}</td>
                      <td className={cn('px-2 py-1 text-right', d.profit > 0 && 'text-[var(--up)]')}>{d.profit > 0 ? `+${inr(d.profit)}` : inr(0)}</td>
                      <td className={cn('px-2 py-1 text-right', d.loss > 0 && 'text-[var(--down)]')}>{d.loss > 0 ? `−${inr(d.loss)}` : inr(0)}</td>
                      <td className="px-2 py-1 text-right text-muted-foreground">{d.charges > 0 ? `−${inr(d.charges)}` : inr(0)}</td>
                      <td className={cn('px-2 py-1 text-right font-semibold', d.net > 0 ? 'text-[var(--up)]' : d.net < 0 ? 'text-[var(--down)]' : '')}>{signedInr(d.net)}</td>
                      <td className="px-2 py-1 text-right">{signedInr(d.cumulative)}</td>
                      <td className="px-2 py-1 text-right text-muted-foreground">{d.trades}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div
              ref={wrap} className="relative w-full select-none outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent)]"
              tabIndex={0} role="group" aria-label={`Daily P&L, ${n} ${period === 'Daily' ? 'days' : period === 'Weekly' ? 'weeks' : 'months'}. Left and right arrows read each one.`}
              onKeyDown={onKey} onPointerLeave={(e) => { if (e.pointerType === 'mouse') setAt(null); }} onBlur={() => setAt(null)}
            >
              <svg width={width} height={H} viewBox={`0 0 ${width} ${H}`} role="img" aria-label="Daily profit, loss and charges as bars, with the cumulative line over them" className="block">
                {ticks.map((t) => (
                  <g key={t}>
                    <line x1={padL} x2={width - padR} y1={y(t)} y2={y(t)} stroke={t === 0 ? 'var(--panel-3)' : 'var(--line-soft)'} strokeWidth={1} />
                    <text x={padL - 6} y={y(t) + 3.5} fontSize={10} textAnchor="end" fill="var(--dim)" className="tabular-nums">{compactInr(t)}</text>
                  </g>
                ))}

                {/* The day being read: a soft column behind its three bars. */}
                {at !== null && <rect x={padL + band * at} y={top} width={band} height={plotH} fill="var(--panel-2)" opacity={0.7} />}

                {/* The bars, side by side from the zero line: profit up, then loss and charges down. */}
                {data.map((d, i) => (
                  <g key={d.key} opacity={at !== null && at !== i ? 0.5 : 1}>
                    {d.profit > 0 && <path d={barPath(barX(i, 0), slot, zero, upTo(d.profit))} fill={PROFIT} />}
                    {d.loss > 0 && <path d={barPath(barX(i, 1), slot, zero, downTo(d.loss))} fill={LOSS} />}
                    {d.charges > 0 && <path d={barPath(barX(i, 2), slot, zero, downTo(d.charges))} fill={CHARGE} />}
                  </g>
                ))}

                {/* The running total, over the bars it is made of. */}
                <path d={line} fill="none" stroke={SURFACE} strokeWidth={5} strokeLinejoin="round" strokeLinecap="round" opacity={0.9} />
                <path d={line} fill="none" stroke={LINE} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
                {data.map((d, i) => ((dotted || i === at) && i !== n - 1 ? (
                  <circle key={`p${d.key}`} cx={cx(i)} cy={y(d.cumulative)} r={i === at ? 4.5 : 3} fill={LINE} stroke={SURFACE} strokeWidth={2} />
                ) : null))}
                {last && (
                  <>
                    <circle cx={cx(n - 1)} cy={y(last.cumulative)} r={4.5} fill={LINE} stroke={SURFACE} strokeWidth={2} />
                    <text x={cx(n - 1) + 10} y={y(last.cumulative) + 4} fontSize={11.5} fontWeight={600} fill="var(--text)" className="tabular-nums">{signedInr(last.cumulative)}</text>
                  </>
                )}

                {data.map((d, i) => (labelled(i) ? (
                  <text key={`x${d.key}`} x={cx(i)} y={H - 6} fontSize={10} textAnchor="middle" fill="var(--dim)">{d.label}</text>
                ) : null))}

                {/* A day's whole column answers the pointer -- not the few pixels of a bar. */}
                {data.map((d, i) => (
                  <rect key={`h${d.key}`} x={padL + band * i} y={top} width={band} height={plotH} fill="transparent"
                        onPointerEnter={() => setAt(i)} onPointerMove={() => setAt(i)} onPointerDown={() => setAt(i)} />
                ))}
              </svg>

              {/*
                The day's figures. Beside its line where there is room; on a phone, in a place of its own under the
                chart -- a box over a 300px plot hides the bars it is about, and ran off the edge.
              */}
              {narrow ? (
                <div role="status" aria-live="polite" className="mt-1 min-h-[122px] rounded-md border border-solid border-border bg-[var(--panel)] px-2.5 py-2">
                  {hovered ? <Readout d={hovered} count={count} /> : <p className="m-0 py-7 text-center text-[11.5px] text-muted-foreground">Tap a bar to read that {period === 'Daily' ? 'day' : period === 'Weekly' ? 'week' : 'month'}.</p>}
                </div>
              ) : hovered && at !== null ? (
                <div role="status" aria-live="polite" className="pnl-tooltip-box absolute top-1 z-10 w-[190px]"
                     style={{ left: cx(at) + 12 + 190 <= width ? cx(at) + 12 : Math.max(0, cx(at) - 12 - 190) }}>
                  <Readout d={hovered} count={count} />
                </div>
              ) : null}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** A bucket read out: what was booked, the charges, the net of the two, the running total, the trades. */
function Readout({ d, count = 'Trades' }: { d: PnlBucket; count?: string }) {
  const key = (c: string) => <i className="inline-block h-0.5 w-3 rounded" style={{ background: c }} />;
  return (
    <>
      <div className="mb-1 text-[11.5px] font-semibold text-foreground">{d.title}</div>
      <Row k={key(PROFIT)} label="Booked profit" value={d.profit > 0 ? `+${inr(d.profit)}` : inr(0)} />
      <Row k={key(LOSS)} label="Booked loss" value={d.loss > 0 ? `−${inr(d.loss)}` : inr(0)} />
      <Row k={key(CHARGE)} label="Charges" value={d.charges > 0 ? `−${inr(d.charges)}` : inr(0)} />
      <Row k={<i className="inline-block w-3" />} label="Net" value={signedInr(d.net)} strong />
      <div className="my-1 h-px bg-border" />
      <Row k={key(LINE)} label="Cumulative" value={signedInr(d.cumulative)} />
      <Row k={<i className="inline-block w-3" />} label={count} value={String(d.trades)} />
    </>
  );
}

/** One line of the readout: a short stroke of the mark's colour, what it is, and the figure -- the figure the loud part. */
function Row({ k, label, value, strong = false }: { k: React.ReactNode; label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-4 text-[11.5px] leading-[1.55]">
      <span className="inline-flex items-center gap-1.5 text-muted-foreground">{k}{label}</span>
      <span className={cn('tabular-nums text-foreground', strong ? 'font-bold' : 'font-semibold')}>{value}</span>
    </div>
  );
}
