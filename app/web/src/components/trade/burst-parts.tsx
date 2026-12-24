import type { ReactNode } from 'react';
import { Switch } from '@/components/ui/switch';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { clock, signedInr } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * The burst buy screen's parts (built 17 Dec 2026 for the buy and the sell; the sell was removed 24 Dec 2026; owner: "burst buy and sell menu screen upgrade,
 * responsive, user friendly"): a section with its heading, the figures at the top, the hits as bars, a figure's box, the
 * accounts, lots by time, the days and the save bar. On a narrow screen the wide tables are cards (`useNarrow`).
 */
export type Names = readonly { id: number; name: string }[];
export const nameIn = (accounts: Names) => (id: number) => accounts.find((a) => a.id === id)?.name ?? `#${id}`;
/** A screen too narrow for the wide tables: their rows are cards. */
export const useNarrow = () => useMediaQuery('(max-width: 760px)');

export const inputClass = 'm-0 h-9 w-full min-w-0 rounded-md border border-solid border-border bg-[var(--bg)] px-2 font-[inherit] text-[13px] tabular-nums text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring';

export function Field({ label, name = label, hint, value, onChange, step, type = 'number', who, unit }: { label: string; name?: string; hint?: string; value: string; onChange: (v: string) => void; step?: number; type?: 'number' | 'time'; who: string; unit?: string }) {
  return (
    <label className="flex min-w-0 flex-col justify-end gap-1 text-[11.5px] text-muted-foreground">
      <span>{label}</span>
      <span className="relative block">
        <input
          type={type} step={step ?? (type === 'time' ? 60 : 1)} inputMode={type === 'number' ? 'decimal' : undefined} aria-label={`${who} ${name.toLowerCase()}`}
          value={value} placeholder={hint} onChange={(e) => onChange(e.target.value)} className={cn(inputClass, unit && 'pr-9')}
        />
        {unit && <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-2 flex items-center text-[11px] text-muted-foreground">{unit}</span>}
      </span>
    </label>
  );
}

/** A group of settings under its heading. */
export function Section({ title, hint, children, className }: { title: string; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={cn('grid min-w-0 content-start gap-2 rounded-lg border border-solid border-[var(--line-soft)] bg-[var(--panel-2)] p-3', className)}>
      <div>
        <h3 className="m-0 text-[12.5px] font-semibold text-foreground">{title}</h3>
        {hint && <p className="m-0 mt-0.5 text-[11.5px] leading-snug text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </div>
  );
}

/** LIVE, Paper or Off, as a badge. */
export function ModeBadge({ on, mode }: { on: boolean; mode: 'paper' | 'live' }) {
  return (
    <span className={cn('inline-block rounded px-1.5 py-0.5 text-[11px] font-semibold',
      !on ? 'bg-[var(--panel-3)] text-muted-foreground' : mode === 'live' ? 'bg-[var(--down)] text-background' : 'bg-[var(--accent-soft)] text-[var(--accent)]')}
    >
      {!on ? 'Off' : mode === 'live' ? 'LIVE' : 'Paper'}
    </span>
  );
}

export const money = (n: number | null | undefined) => <span className={cn('tabular-nums', n != null && n > 0 && 'text-[var(--up)]', n != null && n < 0 && 'text-[var(--down)]')}>{n == null ? '—' : signedInr(n)}</span>;

/** The figures at the top: each a label, its value and a word under it. */
export function Tiles({ label, items }: { label: string; items: { name: string; value: ReactNode; note?: ReactNode }[] }) {
  return (
    <dl aria-label={label} className="m-0 grid grid-cols-2 gap-2 sm:grid-cols-4">
      {items.map((t) => (
        <div key={t.name} className="min-w-0 rounded-lg border border-solid border-[var(--line-soft)] bg-[var(--panel-2)] px-3 py-2">
          <dt className="text-[11px] text-muted-foreground">{t.name}</dt>
          <dd className="m-0 text-[17px] font-semibold leading-tight tabular-nums">{t.value}</dd>
          {t.note && <dd className="m-0 mt-0.5 text-[11px] leading-snug text-muted-foreground">{t.note}</dd>}
        </div>
      ))}
    </dl>
  );
}

/** The hits now on each side against the trigger, as bars; `title`: whose ("Rule 1"). */
export function HitsNow({ label, title, need, windowMin, hits, last, watching, note }: {
  label: string; title?: string; need: number; windowMin: number; hits: { CE: number; PE: number }; last: { CE: number | null; PE: number | null }; watching: boolean; note?: string;
}) {
  return (
    <div aria-label={label} role="group" className="grid min-w-0 gap-1.5 rounded-lg border border-solid border-[var(--line-soft)] bg-[var(--panel-2)] px-3 py-2">
      <p className="m-0 text-[11.5px] text-muted-foreground">
        {title && <b className="font-semibold text-foreground">{title} · </b>}
        {watching ? <>Stops hit in the last {windowMin} min, all accounts together{note && <> · {note}</>}</> : 'Not watching on this process.'}
      </p>
      {watching && (
        <div className="grid gap-x-4 gap-y-1.5 sm:grid-cols-2">
          {(['CE', 'PE'] as const).map((k) => {
            const part = Math.min(1, hits[k] / Math.max(1, need));
            return (
              <div key={k} className="min-w-0">
                <div className="flex items-baseline justify-between gap-2 text-[12px] tabular-nums">
                  <span>{k} <b className="font-semibold">{hits[k]}/{need}</b></span>
                  <span className="text-[11px] text-muted-foreground">{last[k] ? `last burst ${clock(last[k])}` : 'no burst yet'}</span>
                </div>
                <div role="meter" aria-label={`${title ? `${title} ` : ''}${k} hits`} aria-valuemin={0} aria-valuemax={need} aria-valuenow={Math.min(need, hits[k])} className="mt-1 h-1.5 overflow-hidden rounded-full bg-[var(--panel-3)]">
                  <div className="h-full rounded-full" style={{ width: `${part * 100}%`, background: part >= 0.75 ? 'var(--warn)' : 'var(--chosen)' }} />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

const chip = (on: boolean) => cn('min-h-8 rounded-full border border-solid px-2.5 font-[inherit] text-[12px] whitespace-nowrap', on ? 'border-foreground bg-foreground text-background' : 'border-border bg-transparent text-foreground');

/** Accounts: All, or any of them (a click on a name adds or takes it off; none left is All again). */
export function AccountPick({ label, value, accounts, onChange }: { label: string; value: number[] | null; accounts: Names; onChange: (v: number[] | null) => void }) {
  const flip = (id: number) => {
    const now = value ?? [];
    const next = now.includes(id) ? now.filter((x) => x !== id) : [...now, id].sort((x, y) => x - y);
    onChange(next.length ? next : null);
  };
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1">
      <button type="button" aria-pressed={value === null} onClick={() => onChange(null)} className={chip(value === null)}>All</button>
      {accounts.map((a) => (
        <button key={a.id} type="button" aria-pressed={value?.includes(a.id) ?? false} onClick={() => flip(a.id)} className={chip(value?.includes(a.id) ?? false)}>{a.name}</button>
      ))}
      {/* An account kept that the desk no longer runs: shown, and can be taken off. */}
      {(value ?? []).filter((id) => !accounts.some((a) => a.id === id)).map((id) => (
        <button key={id} type="button" aria-pressed onClick={() => flip(id)} className={chip(true)}>#{id}</button>
      ))}
    </div>
  );
}

/** One of a few, as a row of buttons. */
export function Segments<T extends string | number>({ label, value, options, onChange }: { label: string; value: T; options: readonly (readonly [T, string, boolean?])[]; onChange: (v: T) => void }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1">
      {options.map(([v, w, danger]) => (
        <button
          key={String(v)} type="button" role="radio" aria-checked={value === v} onClick={() => onChange(v)}
          className={cn('min-h-9 rounded-md border border-solid px-3 font-[inherit] text-[12.5px] font-semibold',
            value === v ? (danger ? 'border-[var(--down)] bg-[var(--down)] text-background' : 'border-foreground bg-foreground text-background') : 'border-border bg-transparent text-foreground')}
        >
          {w}
        </button>
      ))}
    </div>
  );
}

const DAYS = [[1, 'Today'], [7, '7 days'], [30, '30 days']] as const;
/** Today / 7 days / 30 days. */
export function DayPick({ label, days, onDays }: { label: string; days: number; onDays: (d: number) => void }) {
  return (
    <div role="group" aria-label={label} className="flex gap-1">
      {DAYS.map(([d, w]) => <button key={d} type="button" aria-pressed={days === d} onClick={() => onDays(d)} className={chip(days === d)}>{w}</button>)}
    </div>
  );
}

/** A list's heading with the days it covers. */
export function ListHead({ title, label, days, onDays }: { title: string; label: string; days: number; onDays: (d: number) => void }) {
  return (
    <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
      <h3 className="m-0 text-[13.5px] font-semibold text-foreground">{title}</h3>
      <DayPick label={label} days={days} onDays={onDays} />
    </div>
  );
}

/** A trade as a card, for a narrow screen: its heading, its money, and its figures in pairs. */
export function TradeCard({ head, right, pairs, foot }: { head: ReactNode; right?: ReactNode; pairs: (readonly [string, ReactNode])[]; foot?: ReactNode }) {
  return (
    <li className="grid gap-1.5 rounded-lg border border-solid border-[var(--line-soft)] bg-[var(--panel-2)] px-3 py-2">
      <div className="flex items-baseline justify-between gap-2 text-[13px] font-semibold"><span className="min-w-0">{head}</span><span className="shrink-0">{right}</span></div>
      {pairs.length > 0 && (
        <dl className="m-0 grid grid-cols-2 gap-x-3 gap-y-1 text-[12px] tabular-nums">
          {pairs.map(([k, v]) => <div key={k} className="flex min-w-0 items-baseline justify-between gap-2"><dt className="text-muted-foreground">{k}</dt><dd className="m-0 min-w-0 text-right">{v}</dd></div>)}
        </dl>
      )}
      {foot && <p className="m-0 text-[11.5px] leading-snug text-muted-foreground">{foot}</p>}
    </li>
  );
}

/** Text kept behind a tap: the whole rule in words. */
export function InWords({ children }: { children: ReactNode }) {
  return (
    <details className="rounded-lg border border-solid border-[var(--line-soft)] px-3 py-2 text-[12px] leading-relaxed text-muted-foreground">
      <summary className="cursor-pointer text-[12px] font-medium text-foreground">The whole rule in words</summary>
      <p className="m-0 mt-1.5">{children}</p>
    </details>
  );
}

/** What is wrong, and Save / Cancel while something is changed: kept in sight at the bottom of a long form. */
export function SaveBar({ why, refusal, dirty, busy, can, danger, saveLabel = 'Save', onSave, onCancel }: {
  why: string | null; refusal: string | null; dirty: boolean; busy: boolean; can: boolean; danger?: boolean; saveLabel?: string; onSave: () => void; onCancel: () => void;
}) {
  if (!dirty && !why && !refusal) return null;
  return (
    <div className="sticky bottom-2 z-10 grid gap-2 rounded-lg border border-solid border-border bg-[var(--panel-3)] p-2 shadow-lg">
      {why && <p role="alert" className="m-0 text-[12px] text-[var(--down)]">{why}</p>}
      {refusal && <p role="alert" className="m-0 text-[12px] text-[var(--down)]">{refusal}</p>}
      {dirty && (
        <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center sm:justify-end">
          <span className="col-span-2 text-[12px] text-muted-foreground sm:mr-auto">Changed, not saved yet.</span>
          <button type="button" onClick={onCancel} className="h-10 rounded-md border border-solid border-border bg-transparent px-5 font-[inherit] text-[14px] text-foreground">Cancel</button>
          <button
            type="button" disabled={busy || !can} onClick={onSave}
            className={cn('h-10 rounded-md border-0 px-6 font-[inherit] text-[14px] font-semibold disabled:opacity-40', danger ? 'bg-[var(--down)] text-background' : 'bg-foreground text-background')}
          >
            {busy ? 'Saving…' : saveLabel}
          </button>
        </div>
      )}
    </div>
  );
}

/** Lots by time as typed: on, and its bands (the last one's `until` blank: to the session's end). */
export type SizeDraft = { on: boolean; bands: { until: string; pct: string }[] };
type Band = { until: string | null; pct: number };
export const SIZE_BANDS_MAX = 4;
/** Lots by time in words: "150% before 11:00, 100% before 14:00, 50% after". */
export const sizeWords = (b: Band[]) => b.map((x, i) => (x.until === null ? `${x.pct}% ${i ? 'after' : 'always'}` : `${x.pct}% before ${x.until}`)).join(', ');
export const sizeDraftOf = (b: Band[] | null | undefined, studied: SizeDraft['bands']): SizeDraft =>
  (b?.length ? { on: true, bands: b.map((x) => ({ until: x.until ?? '', pct: String(x.pct) })) } : { on: false, bands: studied });
export const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Minutes from the session's start at 17:30, as the desk counts them. */
export const fromSessionStart = (hm: string) => (Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5)) - 1_050 + 1_440) % 1_440;
/** The bands as kept, or what is wrong with them. */
export function readSize(size: SizeDraft): { bands: Band[] | null; why: string | null } {
  const b = size.bands;
  if (b.length < 1 || b.length > SIZE_BANDS_MAX) return { bands: null, why: `Lots by time: 1 to ${SIZE_BANDS_MAX} bands.` };
  for (const [i, x] of b.entries()) {
    const p = x.pct.trim() === '' ? NaN : Number(x.pct);
    if (!Number.isInteger(p) || p < 0 || p > 300) return { bands: null, why: `Lots by time, band ${i + 1}: 0% to 300% of the lots, whole.` };
    if (i < b.length - 1 && (!HM.test(x.until) || x.until >= '17:29' || (i > 0 && x.until <= b[i - 1]!.until))) return { bands: null, why: `Lots by time, band ${i + 1}: a time before 17:29, after the band before it.` };
  }
  return { bands: b.map((x, i, all) => ({ until: i === all.length - 1 ? null : x.until, pct: Number(x.pct) })), why: null };
}
/** A band's lots: its % of the lots, to the nearest whole one, as the desk rounds them. */
export const bandLots = (lots: number, pct: number) => Math.floor(lots * pct / 100 + 0.5);

/**
 * Lots by time of day (16 Dec 2026): a switch, and its bands -- until a time, the lots at a % -- the last one to the
 * session's end; up to four. Each band says what the lots come to.
 */
export function SizeBands({ who, size, lots, on, off, onChange }: { who: string; size: SizeDraft; lots: number; on: string; off: string; onChange: (s: SizeDraft) => void }) {
  const band = (i: number, b: Partial<{ until: string; pct: string }>) => onChange({ ...size, bands: size.bands.map((x, j) => (j === i ? { ...x, ...b } : x)) });
  return (
    <div className="grid gap-1.5">
      <Switch label="Lots by time of day" checked={size.on} onCheckedChange={(v) => onChange({ ...size, on: v })} description={size.on ? on : off} className="py-0" />
      {size.on && size.bands.map((b, i) => {
        const last = i === size.bands.length - 1;
        const pct = Number(b.pct);
        return (
          <div key={i} aria-label={`${who} lots band ${i + 1}`} role="group" className="grid grid-cols-[1fr_1fr_5.5rem] items-end gap-2">
            {last
              ? <span className="pb-2 text-[12px] text-muted-foreground">{i ? `after ${size.bands[i - 1]!.until || '…'}` : 'all day'}</span>
              : <Field who={who} label="Before" name={`Lots band ${i + 1} before`} type="time" value={b.until} onChange={(v) => band(i, { until: v })} />}
            <Field who={who} label="% of the lots" name={`Lots band ${i + 1} %`} step={10} unit="%" value={b.pct} onChange={(v) => band(i, { pct: v })} />
            <span className="flex items-center justify-between gap-1 pb-1 text-[12px] tabular-nums text-foreground">
              {Number.isFinite(pct) ? `${bandLots(lots, pct)} lots` : '…'}
              {size.bands.length > 1 && (
                <button type="button" aria-label={`Remove lots band ${i + 1}`} onClick={() => onChange({ ...size, bands: size.bands.filter((_, j) => j !== i) })}
                  className="h-8 w-8 rounded border-0 bg-transparent font-[inherit] text-[12px] text-muted-foreground">✕</button>
              )}
            </span>
          </div>
        );
      })}
      {size.on && size.bands.length < SIZE_BANDS_MAX && (
        <button type="button" onClick={() => onChange({ ...size, bands: [...size.bands.slice(0, -1), { until: '', pct: '100' }, size.bands[size.bands.length - 1]!] })}
          className="h-8 w-fit rounded-md border border-solid border-border bg-transparent px-2.5 font-[inherit] text-[12px] text-foreground">
          + Band
        </button>
      )}
    </div>
  );
}
