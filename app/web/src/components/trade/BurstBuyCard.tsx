import { useEffect, useState } from 'react';
import { getBurstBuy, saveBurstBuy, type BurstBuyRow, type BurstBuySetting, type BurstBuyView } from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';
import { Switch } from '@/components/ui/switch';
import { clock, signedInr, strike as strikeWords } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * The burst buy of the account shown (owner, 15 Dec 2026: "Trigger 125 SL or move-exit hits on one side within 3 minutes
 * ... Strike 0.6 delta, 100 lots, sell all at +100%, at 120 minutes held, whichever comes first, stop −50% // ui backend
 * db"): when the desk's sales on one side are being stopped out in a burst, that side is bought. Paper only: each buy is
 * priced on the 10-second book and followed to its exit, no order is sent. Off by default; every figure typed in; Save.
 */
type Draft = Record<'hits' | 'windowMin' | 'rearmMin' | 'flowMax' | 'delta' | 'lots' | 'targetPct' | 'stopPct' | 'holdMin' | 'lastEntry', string> & { on: boolean };
const toDraft = (s: BurstBuySetting): Draft => ({
  on: s.on, hits: String(s.hits), windowMin: String(s.windowMin), rearmMin: String(s.rearmMin), flowMax: s.flowMax === null ? '' : String(s.flowMax),
  delta: String(s.delta), lots: String(s.lots), targetPct: String(s.targetPct), stopPct: String(s.stopPct), holdMin: s.holdMin === null ? '' : String(s.holdMin), lastEntry: s.lastEntry,
});
const sameDraft = (a: Draft, b: Draft) => (Object.keys(a) as (keyof Draft)[]).every((k) => a[k] === b[k]);

/** The draft as a setting; null while a figure will not read (said in `why`). Blank flow line: not checked; blank hold: to the session's end. */
export function fromDraft(d: Draft): { setting: BurstBuySetting | null; why: string | null } {
  const n = (v: string) => (v.trim() === '' ? NaN : Number(v));
  const whole = (v: string, lo: number, hi: number) => Number.isInteger(n(v)) && n(v) >= lo && n(v) <= hi;
  const within = (v: string, lo: number, hi: number) => Number.isFinite(n(v)) && n(v) >= lo && n(v) <= hi;
  if (!whole(d.hits, 10, 2_000)) return { setting: null, why: 'The hits are a whole number, 10 to 2,000.' };
  if (!whole(d.windowMin, 1, 30)) return { setting: null, why: 'The hits are counted over 1 to 30 whole minutes.' };
  if (!whole(d.rearmMin, 0, 600)) return { setting: null, why: 'Again on the same side after 0 to 600 whole minutes.' };
  if (d.flowMax.trim() !== '' && !within(d.flowMax, 0, 100)) return { setting: null, why: 'The flow line is 0 to 100, or blank (not checked).' };
  if (!within(d.delta, 0.1, 0.95)) return { setting: null, why: 'The delta is 0.10 to 0.95.' };
  if (!whole(d.lots, 1, 500)) return { setting: null, why: 'The lots are a whole number, 1 to 500.' };
  if (!within(d.targetPct, 5, 2_000)) return { setting: null, why: 'The target is 5% to 2,000% over the price bought.' };
  if (!within(d.stopPct, 5, 95)) return { setting: null, why: 'The stop is 5% to 95% under the price bought.' };
  if (d.holdMin.trim() !== '' && !whole(d.holdMin, 1, 1_440)) return { setting: null, why: 'Held 1 to 1,440 whole minutes, or blank (to the session\'s end).' };
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(d.lastEntry)) return { setting: null, why: 'The last buy is a time, HH:MM.' };
  return {
    setting: {
      on: d.on, mode: 'paper', hits: n(d.hits), windowMin: n(d.windowMin), rearmMin: n(d.rearmMin), flowMax: d.flowMax.trim() === '' ? null : n(d.flowMax),
      delta: n(d.delta), lots: n(d.lots), targetPct: n(d.targetPct), stopPct: n(d.stopPct), holdMin: d.holdMin.trim() === '' ? null : n(d.holdMin), lastEntry: d.lastEntry,
    },
    why: null,
  };
}
export const burstBuyWords = (s: BurstBuySetting) =>
  `When ${s.hits} of the desk's sales on one side are stopped out or BTC-move exited within ${s.windowMin} min${s.flowMax === null ? '' : ` and the flow is calm (under ${s.flowMax})`}, buy that side: ${s.lots} lots at delta ${s.delta}, at the offer. ` +
  `Sold at the first of +${s.targetPct}%, −${s.stopPct}%${s.holdMin === null ? '' : `, ${s.holdMin} min held`} or the session's end. Same side again after ${s.rearmMin} min; no buy from ${s.lastEntry}.`;

const EXIT_WORDS: Record<string, string> = { target: 'Target', stop: 'Stop', time: 'Time held', end: 'Session end' };
const DAYS = [[1, 'Today'], [7, '7 days'], [30, '30 days']] as const;

function Field({ label, hint, value, onChange, step, type = 'number' }: { label: string; hint?: string; value: string; onChange: (v: string) => void; step?: number; type?: 'number' | 'time' }) {
  return (
    <label className="grid min-w-0 gap-0.5 text-[11px] text-muted-foreground">
      <span>{label}</span>
      <input
        type={type} step={step ?? (type === 'time' ? 60 : 1)} inputMode={type === 'number' ? 'decimal' : undefined} aria-label={`Burst buy ${label.toLowerCase()}`}
        value={value} placeholder={hint} onChange={(e) => onChange(e.target.value)}
        className="m-0 h-9 w-full min-w-0 rounded-md border border-solid border-border bg-[var(--bg)] px-1.5 font-[inherit] text-[13px] tabular-nums text-foreground"
      />
    </label>
  );
}

function Now({ v }: { v: BurstBuyView }) {
  const s = v.setting, r = v.reading;
  const side = (k: 'CE' | 'PE') => `${k} ${r.hits[k]}/${s.hits}${r.lastTrigger[k] ? ` (last ${clock(r.lastTrigger[k])})` : ''}`;
  return (
    <p aria-label="Burst buy now" className="m-0 text-[12px] text-muted-foreground">
      {!r.watching ? 'Not watching on this process.' : `Hits in the last ${s.windowMin} min: ${side('CE')} · ${side('PE')}${s.on ? '' : ' · rule off'}`}
    </p>
  );
}

const money = (n: number | null | undefined) => <span className={cn('tabular-nums', n != null && n > 0 && 'text-[var(--up)]', n != null && n < 0 && 'text-[var(--down)]')}>{n == null ? '—' : signedInr(n)}</span>;

function Buys({ v }: { v: BurstBuyView }) {
  const t = v.totals;
  if (!v.buys.length) return <p className="m-0 text-[12px] text-muted-foreground">No trigger {v.days === 1 ? 'today' : `in the last ${v.days} days`}.</p>;
  const cell = 'px-1.5 py-1 text-left font-normal';
  return (
    <div className="grid gap-1">
      <p aria-label="Burst buy totals" className="m-0 text-[12px] tabular-nums">
        {t.bought} bought · {t.closed} closed ({t.wins} won) · {t.open} open · {t.skipped} skipped · net {signedInr(t.net)}{t.open ? ` · open ${signedInr(t.openNet)} at the bid` : ''}
      </p>
      <div className="overflow-x-auto">
        <table aria-label="Burst buys" className="w-full border-collapse text-[12px]">
          <thead>
            <tr className="border-b border-solid border-border text-[11px] text-muted-foreground">
              <th className={cell}>Trigger</th><th className={cell}>Side</th><th className={cell}>Hits</th><th className={cell}>Flow</th><th className={cell}>Strike</th>
              <th className={cell}>Bought</th><th className={cell}>Sold</th><th className={cell}>Out by</th><th className={cn(cell, 'text-right')}>Net ₹</th>
            </tr>
          </thead>
          <tbody>
            {v.buys.map((b: BurstBuyRow) => (
              <tr key={b.id} className="border-b border-solid border-[var(--line-soft)] tabular-nums">
                <td className={cell}>{clock(b.triggerAt)}{v.days > 1 && <span className="text-muted-foreground"> {new Date(b.triggerAt + 19_800_000).toISOString().slice(5, 10)}</span>}</td>
                <td className={cell}>{b.side}</td>
                <td className={cell}>{b.hits}</td>
                <td className={cell}>{b.flow === null ? '—' : b.flow.toFixed(2)}</td>
                {b.status === 'skipped' ? (
                  <td className={cn(cell, 'text-muted-foreground')} colSpan={5}>Skipped: {b.skipWhy ?? '—'}</td>
                ) : (
                  <>
                    <td className={cell}>{b.strike === null ? '—' : strikeWords(b.strike)}{b.delta !== null && <span className="text-muted-foreground"> Δ{Math.abs(b.delta).toFixed(2)}</span>}</td>
                    <td className={cell}>{b.entry?.toFixed(1) ?? '—'} <span className="text-muted-foreground">{clock(b.entryAt)}</span></td>
                    <td className={cell}>{b.status === 'open' ? <span className="text-muted-foreground">bid {b.bidNow?.toFixed(1) ?? '—'}</span> : <>{b.exit?.toFixed(1) ?? '—'} <span className="text-muted-foreground">{clock(b.exitAt)}</span></>}</td>
                    <td className={cell}>{b.status === 'open' ? 'Open' : EXIT_WORDS[b.exitWhy ?? ''] ?? b.exitWhy ?? '—'}</td>
                    <td className={cn(cell, 'text-right')}>{money(b.status === 'open' ? b.openNetInr : b.netInr)}</td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function BurstBuyCard({ several = false }: { several?: boolean }) {
  const [days, setDays] = useState<number>(1);
  const { data, error, refresh } = usePoll(() => getBurstBuy(days), 15_000, { enabled: !several, deps: [days] });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => { if (data && !draft) setDraft(toDraft(data.setting)); }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  if (several) return <p className="m-0 text-[12px] text-muted-foreground">Burst buy: set on each account&apos;s own tab.</p>;
  if (!data || !draft) return <p className="m-0 text-[12px] text-muted-foreground">{error ? `Burst buy: ${error.message}` : 'Reading the burst buy…'}</p>;

  const kept = toDraft(data.setting);
  const set = (patch: Partial<Draft>) => setDraft((d) => d && ({ ...d, ...patch }));
  const read = fromDraft(draft);
  const save = async () => {
    if (!read.setting) return;
    setBusy(true); setRefusal(null);
    try {
      const r = await saveBurstBuy(read.setting);
      setDraft(toDraft(r.setting));
      await refresh();
    } catch (e) {
      setRefusal((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Burst buy" className="grid min-w-0 gap-2">
      <Switch
        label="Burst buy (paper)" checked={draft.on} onCheckedChange={(v) => set({ on: v })}
        description={draft.on && read.setting ? burstBuyWords(read.setting) : draft.on ? 'On, once every figure reads.' : 'Off: nothing is bought or written down.'}
      />
      <p className="m-0 rounded-md bg-[var(--line-soft)] px-2 py-1 text-[11px] text-muted-foreground">Paper: each buy is priced on the 10-second book and followed to its exit. No order is sent to Delta.</p>
      {draft.on && (
        <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-5">
          <Field label="Hits" value={draft.hits} onChange={(v) => set({ hits: v })} />
          <Field label="Within min" value={draft.windowMin} onChange={(v) => set({ windowMin: v })} />
          <Field label="Again after min" value={draft.rearmMin} onChange={(v) => set({ rearmMin: v })} />
          <Field label="Flow under" hint="off" step={0.1} value={draft.flowMax} onChange={(v) => set({ flowMax: v })} />
          <Field label="Delta" step={0.05} value={draft.delta} onChange={(v) => set({ delta: v })} />
          <Field label="Lots" value={draft.lots} onChange={(v) => set({ lots: v })} />
          <Field label="Target %" step={5} value={draft.targetPct} onChange={(v) => set({ targetPct: v })} />
          <Field label="Stop %" step={5} value={draft.stopPct} onChange={(v) => set({ stopPct: v })} />
          <Field label="Hold min" hint="to end" value={draft.holdMin} onChange={(v) => set({ holdMin: v })} />
          <Field label="Last buy" type="time" value={draft.lastEntry} onChange={(v) => set({ lastEntry: v })} />
        </div>
      )}
      {read.why && <p role="alert" className="m-0 text-[12px] text-[var(--down)]">{read.why}</p>}
      {refusal && <p role="alert" className="m-0 text-[12px] text-[var(--down)]">{refusal}</p>}
      {!sameDraft(draft, kept) && (
        <div className="grid grid-cols-2 gap-2">
          <button type="button" disabled={busy || !read.setting} onClick={() => void save()} className="h-10 rounded-md border-0 bg-foreground font-[inherit] text-[14px] font-semibold text-background disabled:opacity-40">
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button type="button" onClick={() => { setDraft(kept); setRefusal(null); }} className="h-10 rounded-md border border-solid border-border bg-transparent font-[inherit] text-[14px] text-foreground">
            Cancel
          </button>
        </div>
      )}
      <Now v={data} />
      <div role="group" aria-label="Burst buys over" className="flex gap-1">
        {DAYS.map(([d, w]) => (
          <button
            key={d} type="button" aria-pressed={days === d} onClick={() => setDays(d)}
            className={cn('h-7 rounded-full border border-solid px-2.5 font-[inherit] text-[12px]', days === d ? 'border-foreground bg-foreground text-background' : 'border-border bg-transparent text-foreground')}
          >
            {w}
          </button>
        ))}
      </div>
      <Buys v={data} />
    </section>
  );
}
