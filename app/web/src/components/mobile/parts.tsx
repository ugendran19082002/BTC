import { createContext, useContext, useId, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Card, CardTitle } from '@/components/ui/card';
import { contractExpiry, contractLabel, pnlTone, signedInr, signedUsd, inr, usd, usdToInr } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * The phone's building blocks (6 Oct 2026): one way to show a figure, a row, a filter and a list item, so every
 * screen reads the same. Sizes are for a thumb: 44px to tap, 13px and up to read, nothing that needs a zoom.
 */

/** Rupees large, dollars small; signed and coloured when the sign is the point. Never wraps between the two. */
export function Rupees({ usd: v, signed = false, size = 'md' }: { usd: number | null | undefined; signed?: boolean; size?: 'sm' | 'md' | 'lg' | 'xl' }) {
  const tone = signed ? pnlTone(v) : undefined;
  return (
    <span className="inline-flex items-baseline gap-1 whitespace-nowrap tabular-nums">
      <span className={cn(
        'font-semibold',
        size === 'sm' && 'text-[13px]', size === 'md' && 'text-[15px]', size === 'lg' && 'text-[20px]', size === 'xl' && 'text-[28px] leading-tight',
        tone === 'up' ? 'text-[var(--up)]' : tone === 'down' ? 'text-[var(--down)]' : 'text-foreground',
      )}>
        {signed ? signedInr(usdToInr(v)) : inr(usdToInr(v))}
      </span>
      {size !== 'sm' && <span className="text-[11px] text-muted-foreground">{signed ? signedUsd(v) : usd(v)}</span>}
    </span>
  );
}

/** A label and its value on one line; the value side wraps, the label never does. */
export function Row({ label, children, strong = false }: { label: ReactNode; children: ReactNode; strong?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-2">
      <dt className="shrink-0 whitespace-nowrap text-[13px] text-muted-foreground">{label}</dt>
      <dd className={cn('m-0 min-w-0 text-right text-[14px] tabular-nums', strong && 'font-semibold')}>{children}</dd>
    </div>
  );
}

export function Rows({ children }: { children: ReactNode }) {
  return <dl className="m-0 flex flex-col divide-y divide-[var(--line-soft)]">{children}</dl>;
}

/**
 * A small tile: a label over a figure. Given `onOpen`, the whole tile is one tap (a chevron by the label says so) --
 * laid over it, since a button may not hold a `dt` and its `dd`.
 */
export function Stat({ label, children, tone, onOpen, openLabel, sub }: {
  label: string; children: ReactNode; tone?: 'up' | 'down' | 'warn' | 'dim';
  /** A small second line under the figure, inside the same box (22 Nov 2026: "no extra card"). */
  sub?: ReactNode;
  onOpen?: () => void;
  /** What the tap does, for a screen reader: "Booked: show today's trades". */
  openLabel?: string;
}) {
  return (
    <div className={cn('m-stat min-w-0 rounded-md bg-muted px-2.5 py-2', onOpen && 'relative active:brightness-110')}>
      {onOpen ? (
        <dt className="flex min-w-0 items-center justify-between gap-1 text-[11.5px] text-muted-foreground">
          <span className="truncate">{label}</span>
          <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
        </dt>
      ) : <dt className="truncate text-[11.5px] text-muted-foreground">{label}</dt>}
      <dd className={cn(
        // 14px on the narrowest phones, so "+₹4,123" fits a third of 360px whole rather than as "+₹4,1…".
        'm-0 truncate text-[14px] font-semibold tabular-nums min-[390px]:text-[15px]',
        tone === 'up' && 'text-[var(--up)]', tone === 'down' && 'text-[var(--down)]',
        tone === 'warn' && 'text-[var(--warn)]', tone === 'dim' && 'text-muted-foreground',
      )}>
        {children}
      </dd>
      {sub != null && <dd className="m-0 truncate text-[11px] tabular-nums text-muted-foreground">{sub}</dd>}
      {onOpen && (
        <button type="button" onClick={onOpen} aria-label={openLabel ?? label} className="absolute inset-0 rounded-md border-0 bg-transparent p-0" />
      )}
    </div>
  );
}

/** `cols` 4 (20 Nov 2026): two across on a phone, four across from 460px -- a wide phone, a tablet -- so a card stays short. */
export function Stats({ children, cols = 2 }: { children: ReactNode; cols?: 2 | 3 | 4 }) {
  return <dl className={cn('m-0 grid gap-2', cols === 3 ? 'grid-cols-3' : cols === 4 ? 'grid-cols-2 min-[460px]:grid-cols-4' : 'grid-cols-2')}>{children}</dl>;
}

/** A status word in a coloured pill. */
export function Pill({ tone, children }: { tone: 'up' | 'down' | 'warn' | 'dim' | 'accent' | 'buy'; children: ReactNode }) {
  return (
    <span className={cn(
      'm-pill inline-block whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-semibold',
      tone === 'up' && 'bg-[var(--up-bg)] text-[var(--up)]',
      tone === 'down' && 'bg-[var(--down-bg)] text-[var(--down)]',
      tone === 'warn' && 'bg-[var(--warn-bg)] text-[var(--warn)]',
      tone === 'dim' && 'bg-muted text-muted-foreground',
      tone === 'accent' && 'bg-[var(--accent-soft)] text-[var(--accent)]',
      tone === 'buy' && 'bg-[color-mix(in_srgb,var(--buy)_15%,transparent)] text-[var(--buy)]',
    )}>
      {children}
    </span>
  );
}

/** SELL red, BUY blue: the side of a trade as a pill. */
export const SidePill = ({ long }: { long: boolean }) => <Pill tone={long ? 'buy' : 'down'}>{long ? 'BUY' : 'SELL'}</Pill>;

/** One choice of a few, as a single control: the chosen one filled. For ranges -- Today, 7 days, 30 days. */
export function Segmented<T extends string>({ label, value, options, onChange, dense = false }: {
  label: string; value: T; options: readonly { key: T; label: string; spoken?: string }[]; onChange: (v: T) => void;
  /** Smaller words and less room around them under 640px: for one that sits inside a panel's own box, where four words must fit about 290px. */
  dense?: boolean;
}) {
  return (
    // Each segment as wide as its word needs, the spare room shared out: five fit a 360px phone without one spilling.
    // Inside a narrower box -- a panel within a panel -- the last ones go to a second line instead of out of it.
    <div role="radiogroup" aria-label={label} className="m-seg flex min-w-0 flex-wrap rounded-lg bg-muted p-1">
      {options.map((o) => (
        <button
          key={o.key} type="button" role="radio" aria-checked={value === o.key} aria-label={o.spoken} onClick={() => onChange(o.key)}
          className={cn(
            'm-seg-item h-10 flex-auto whitespace-nowrap rounded-md border-0 px-2 font-[inherit] text-[13.5px] font-semibold',
            dense && 'max-sm:px-1 max-sm:text-[12.5px]',
            value === o.key ? 'bg-[var(--chosen)] text-[var(--chosen-ink)]' : 'bg-transparent text-muted-foreground',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/**
 * A line with the area under it shaded, green above nothing and red below: a day minute by minute, or a running
 * total day by day. An SVG of a few hundred points -- no chart library on the phone.
 */
export function AreaChart({ values, label, height = 96 }: { values: number[]; label: string; height?: number }) {
  const id = useId().replace(/:/g, '');
  if (values.length < 2) return null;
  const W = 320, H = height, PAD = 4;
  const lo = Math.min(0, ...values), hi = Math.max(0, ...values);
  const span = hi - lo || 1;
  const x = (i: number) => PAD + (i / (values.length - 1)) * (W - 2 * PAD);
  const y = (v: number) => PAD + (1 - (v - lo) / span) * (H - 2 * PAD);
  const line = values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
  const area = `${line}L${x(values.length - 1).toFixed(1)},${y(0).toFixed(1)}L${x(0).toFixed(1)},${y(0).toFixed(1)}Z`;
  const last = values[values.length - 1]!;
  const colour = last > 0 ? 'var(--up)' : last < 0 ? 'var(--down)' : 'var(--muted)';
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={label} className="block w-full" style={{ height: H }}>
      <defs>
        <linearGradient id={`g${id}`} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor={colour} stopOpacity={0.35} />
          <stop offset="100%" stopColor={colour} stopOpacity={0} />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#g${id})`} />
      <line x1={0} x2={W} y1={y(0)} y2={y(0)} stroke="var(--line)" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
      <path d={line} fill="none" stroke={colour} strokeWidth={2} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
    </svg>
  );
}

/** A thin bar, filled to `value` (0-1). */
export function Bar({ value, tone, label }: { value: number; tone: 'up' | 'down' | 'warn'; label: string }) {
  const v = Math.min(1, Math.max(0, value));
  return (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(v * 100)} className="h-1.5 overflow-hidden rounded-full bg-[var(--panel-3)]">
      <div className="h-full rounded-full" style={{ width: `${Math.max(2, v * 100)}%`, background: `var(--${tone})` }} />
    </div>
  );
}

/** How much of the day's loss limit is left -- the number the order gate stops at. */
export function LossMeter({ limitUsd, leftUsd, usedPct }: { limitUsd: number; leftUsd: number; usedPct: number }) {
  return (
    <div className="mt-3">
      <div className="mb-1.5 flex justify-between gap-2 text-[13px]">
        <span className="text-muted-foreground">Daily loss limit</span>
        <span className="whitespace-nowrap tabular-nums"><b>{inr(usdToInr(leftUsd))}</b> <span className="text-muted-foreground">left of {inr(usdToInr(limitUsd))}</span></span>
      </div>
      <Bar value={usedPct} tone={usedPct >= 0.8 ? 'down' : usedPct >= 0.5 ? 'warn' : 'up'} label="Daily loss limit used" />
      {usedPct >= 1 && <p className="m-0 mt-1.5 text-[13px] font-medium text-[var(--down)]">The limit is reached: the desk takes no new order today.</p>}
    </div>
  );
}

/** A row of filters that scrolls sideways rather than wrapping onto three lines. */
export function Chips({ label, children }: { label: string; children: ReactNode }) {
  return <div role="group" aria-label={label} className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1">{children}</div>;
}

export function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button" aria-pressed={on} onClick={onClick}
      className={cn(
        'm-chip h-10 shrink-0 whitespace-nowrap rounded-full border px-4 text-[14px] font-medium',
        on ? 'border-[var(--chosen-line)] bg-[var(--chosen-soft)] text-[var(--chosen-text)]' : 'border-border bg-transparent text-muted-foreground',
      )}
    >
      {children}
    </button>
  );
}

/** A tappable list item that opens something: the whole row is the target, with a chevron to say so. */
export function ListButton({ onClick, label, children }: { onClick: () => void; label: string; children: ReactNode }) {
  return (
    <button
      type="button" onClick={onClick} aria-label={label}
      className="flex w-full items-center gap-3 border-0 bg-transparent px-0 py-2.5 text-left font-[inherit] text-foreground active:bg-muted"
    >
      <span className="min-w-0 flex-1">{children}</span>
      <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
    </button>
  );
}

/**
 * Panels that fold (owner, 17 Oct 2026: "the backtest and portfolio run output -- every part expand and collapse"):
 * inside a `PanelFolds`, every Panel with a title is a heading that opens and shuts, its state kept by its title (or
 * `foldKey`); outside one, a Panel is as it always was.
 */
type Folds = { isOpen: (key: string) => boolean; toggle: (key: string) => void };
const FoldContext = createContext<Folds | null>(null);
/** What is open: all but the exceptions, or none but them -- so "collapse all" also shuts a panel not yet on the screen. */
export type FoldState = { mode: 'open' | 'shut'; except: string[] };
export const ALL_OPEN: FoldState = { mode: 'open', except: [] };
export function PanelFolds({ state, onChange, children }: { state: FoldState; onChange: (s: FoldState) => void; children: ReactNode }) {
  const st: FoldState = state && (state.mode === 'open' || state.mode === 'shut') && Array.isArray(state.except) ? state : ALL_OPEN;
  const folds: Folds = {
    isOpen: (k) => (st.mode === 'open') !== st.except.includes(k),
    toggle: (k) => onChange({ mode: st.mode, except: st.except.includes(k) ? st.except.filter((x) => x !== k) : [...st.except, k] }),
  };
  return <FoldContext.Provider value={folds}>{children}</FoldContext.Provider>;
}
/** Expand all / Collapse all, for a `PanelFolds`. */
export function FoldAll({ state, onChange, what }: { state: FoldState; onChange: (s: FoldState) => void; what: string }) {
  const btn = 'm-0 h-9 shrink-0 appearance-none rounded-full border border-solid border-border bg-transparent px-3 font-[inherit] text-[13px] font-medium text-foreground disabled:opacity-40';
  const allOpen = state?.mode === 'open' && state.except.length === 0, allShut = state?.mode === 'shut' && state.except.length === 0;
  return (
    <div role="group" aria-label={`Open or fold every part of ${what}`} className="flex flex-wrap gap-1.5">
      <button type="button" className={btn} disabled={allOpen} onClick={() => onChange(ALL_OPEN)}>Expand all</button>
      <button type="button" className={btn} disabled={allShut} onClick={() => onChange({ mode: 'shut', except: [] })}>Collapse all</button>
    </div>
  );
}

/** A card with a title, the usual block of a screen. */
/** A panel never widens the phone's page (9 Dec 2026: one too-wide row pushed the whole screen sideways); a wider part is clipped at its edge, not scrolled. */
const GUARD = 'min-w-0 max-w-full overflow-x-clip';
export function Panel({ title, right, children, className, foldKey }: {
  title?: ReactNode; right?: ReactNode; children: ReactNode; className?: string;
  /** What its fold is kept by inside a `PanelFolds`, where its title is not plain words. */
  foldKey?: string;
}) {
  const folds = useContext(FoldContext);
  const key = foldKey ?? (typeof title === 'string' ? title : null);
  const bodyId = useId();
  if (!folds || title === undefined || key === null) {
    return (
      <Card className={cn(GUARD, className)}>
        {title !== undefined && <CardTitle right={right}>{title}</CardTitle>}
        {children}
      </Card>
    );
  }
  const open = folds.isOpen(key);
  return (
    <Card className={cn(GUARD, className)}>
      <div className={cn('flex items-center justify-between gap-2', open ? 'mb-2.5' : 'mb-0')}>
        <h2 className="ui-fold-title m-0 min-w-0 flex-1 text-[10.5px] font-semibold uppercase tracking-[0.8px] text-muted-foreground">
          <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={() => folds.toggle(key)}
            className="ui-fold-title-btn m-0 -my-1 flex min-h-[36px] w-full appearance-none items-center gap-1.5 border-0 bg-transparent p-0 text-left font-[inherit] text-[10.5px] font-semibold uppercase tracking-[0.8px] text-muted-foreground hover:text-foreground">
            <ChevronDown size={14} aria-hidden className={cn('shrink-0 transition-transform', !open && '-rotate-90')} />
            <span className="min-w-0 [overflow-wrap:anywhere]">{title}</span>
          </button>
        </h2>
        {right}
      </div>
      <div id={bodyId} hidden={!open}>{open && children}</div>
    </Card>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="m-0 py-2 text-[14px] text-muted-foreground">{children}</p>;
}

/** Reading, failed, or the thing itself: a screen never shows blank while it waits. */
export function Loading({ error, what }: { error: Error | null; what: string }) {
  return <Empty>{error ? `Could not read ${what}: ${error.message}` : `Reading ${what}…`}</Empty>;
}

/** A time or a date, in the colour times have on the phone: told apart from money and from prices at a glance. */
export function When({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn('tabular-nums text-[var(--time)]', className)}>{children}</span>;
}

/**
 * A choice from a list, sized for a thumb: the phone's own picker opens, which is the one a hand already knows.
 * 16px text, because under that an iPhone zooms the whole page when the field is tapped.
 */
export function Select({ label, value, onChange, children }: { label: string; value: string; onChange: (v: string) => void; children: ReactNode }) {
  return (
    <label className="flex items-center gap-2.5 text-[13px] text-muted-foreground">
      <span className="shrink-0">{label}</span>
      <span className="relative min-w-0 flex-1">
        <select
          value={value} onChange={(e) => onChange(e.target.value)}
          className="h-11 w-full min-w-0 appearance-none truncate rounded-lg border border-border bg-muted pl-3 pr-9 text-[16px] text-foreground focus:outline-none focus:ring-1 focus:ring-[var(--up)]"
        >
          {children}
        </select>
        <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
      </span>
    </label>
  );
}

/**
 * A contract named whole, never cut (owner, 18 Dec 2026: "strike name full varala ... size increase"): "BTC 44,000 PE"
 * large, its expiry small beside it.
 */
export function ContractName({ symbol, className }: { symbol: string; className?: string }) {
  const under = symbol.split('-')[1];
  const exp = contractExpiry(symbol);
  return (
    <span className={cn('inline-flex flex-none items-baseline gap-1.5 whitespace-nowrap', className)} title={symbol}>
      <span className="text-[16.5px] font-semibold tracking-[-0.01em] text-foreground min-[380px]:text-[17px]">
        {under && <span className="text-muted-foreground">{under} </span>}{contractLabel(symbol)}
      </span>
      {exp && <span className="text-[12px] font-medium text-muted-foreground">{exp}</span>}
    </span>
  );
}
