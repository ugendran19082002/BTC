import { useEffect, useState } from 'react';
import { getWipeSkip, saveWipeSkip, type WipeSkipSetting } from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

/**
 * The wipe-out re-entry skip of the account shown (owner, 12 Dec 2026: "wipe-out re-entry skip ... build panu"): no new sale
 * while the account has the open count or fewer on that side (just stopped out) AND the market is dead quiet (15-minute
 * volume at the ratio or less of the 2-hour) or IV is still jumping (up the points or more over the window). Off by
 * default; every figure typed in; kept with Save. Open trades are not touched.
 *
 * Replayed 13 Oct – 11 Dec 2026 on the live setup: net +₹2,389, losses ₹6,070 fewer, stop hits −454.
 */
type Draft = { on: boolean; maxOpen: string; volRatio: string; ivPts: string; ivMinutes: string; from: string; to: string };
const toDraft = (s: WipeSkipSetting): Draft => ({
  on: s.on, maxOpen: String(s.maxOpen), volRatio: String(s.volRatio), ivPts: String(s.ivPts), ivMinutes: String(s.ivMinutes), from: s.from, to: s.to,
});
/** The draft as a setting; null while a figure will not read (said in `why`). */
export function fromDraft(d: Draft): { setting: WipeSkipSetting | null; why: string | null } {
  const n = (x: string) => (x.trim() === '' ? NaN : Number(x));
  const maxOpen = n(d.maxOpen), volRatio = n(d.volRatio), ivPts = n(d.ivPts), ivMinutes = n(d.ivMinutes);
  if (!Number.isInteger(maxOpen) || maxOpen < 0 || maxOpen > 500) return { setting: null, why: 'The open count is a whole number, 0 to 500.' };
  if (!Number.isFinite(volRatio) || volRatio < 0.05 || volRatio > 1) return { setting: null, why: 'The quiet volume ratio is 0.05 to 1 times.' };
  if (!Number.isFinite(ivPts) || ivPts < 0.5 || ivPts > 30) return { setting: null, why: 'The IV rise is 0.5 to 30 vol points.' };
  if (!Number.isInteger(ivMinutes) || ivMinutes < 5 || ivMinutes > 120) return { setting: null, why: 'The IV window is 5 to 120 whole minutes.' };
  if (!/^\d\d:\d\d$/.test(d.from) || !/^\d\d:\d\d$/.test(d.to) || d.from === d.to) return { setting: null, why: 'Give the hours, HH:MM, start and end different.' };
  return { setting: { on: d.on, maxOpen, volRatio, ivPts, ivMinutes, from: d.from, to: d.to }, why: null };
}

export function WipeSkipCard({ several = false }: { several?: boolean }) {
  const { data, error, refresh } = usePoll(getWipeSkip, 30_000, { enabled: !several });
  const kept = data?.setting ?? null;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => { if (kept && !draft) setDraft(toDraft(kept)); }, [kept]); // eslint-disable-line react-hooks/exhaustive-deps

  if (several) return <p className="m-0 text-[12px] text-muted-foreground">Wipe-out re-entry skip: set on each account&apos;s own tab.</p>;
  if (!data || !draft) return <p className="m-0 text-[12px] text-muted-foreground">{error ? `Wipe-out re-entry skip: ${error.message}` : 'Reading the wipe-out re-entry skip…'}</p>;

  const built = fromDraft(draft);
  const changed = JSON.stringify(draft) !== JSON.stringify(toDraft(data.setting));
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => d && ({ ...d, [k]: v }));
  const save = async () => {
    if (!built.setting) { setRefusal(built.why); return; }
    setBusy(true); setRefusal(null);
    try { const r = await saveWipeSkip(built.setting); setDraft(toDraft(r.setting)); await refresh(); } catch (e) { setRefusal((e as Error).message); } finally { setBusy(false); }
  };
  const input = 'm-0 h-9 w-full min-w-0 rounded-md border border-solid border-border bg-[var(--bg)] px-1.5 font-[inherit] text-[13px] tabular-nums text-foreground';
  const r = data.reading;
  const side = (s: 'CE' | 'PE', n: number, skip: boolean) => (
    <div data-side={s} className={cn('grid gap-0.5 rounded-md border border-solid px-2 py-1.5', skip && r?.inHours ? 'border-[var(--down)]' : 'border-border')}>
      <span className="text-[12px] text-muted-foreground">{s} open {n}</span>
      <span className={cn('text-[13px] font-semibold', skip && r?.inHours ? 'text-[var(--down)]' : 'text-foreground')}>{skip ? (r?.inHours ? 'Skip' : 'Would skip (outside hours)') : 'Sells'}</span>
    </div>
  );
  const field = (label: string, k: keyof Draft, step: number, aria: string) => (
    <label className="grid gap-0.5 text-[12px] text-muted-foreground">{label}<input type="number" inputMode="decimal" step={step} aria-label={aria} value={draft[k] as string} onChange={(e) => set(k, e.target.value as never)} className={input} /></label>
  );

  return (
    <section aria-label="Wipe-out re-entry skip" className="grid min-w-0 gap-2">
      <Switch
        label="Wipe-out re-entry skip (no sale into a just-stopped side)" checked={draft.on} onCheckedChange={(v) => set('on', v)}
        description={draft.on && built.setting ? `From ${built.setting.from} to ${built.setting.to}: no sale on a side with ${built.setting.maxOpen} or fewer open while 15-minute volume is ${built.setting.volRatio}× the 2-hour or less, or ATM IV is up ${built.setting.ivPts} pts or more over ${built.setting.ivMinutes} min. Open trades are not touched.` : 'Off: a side is sold into however empty it is.'}
      />
      {r && (
        <div aria-label="Wipe-out skip now" className="grid gap-1.5">
          <p className="m-0 text-[12px] text-muted-foreground">
            Now volume <b className="text-foreground tabular-nums">{r.volRatio === null ? 'no reading' : `${r.volRatio.toFixed(2)}×`}</b> · IV <b className="text-foreground tabular-nums">{r.ivUp === null ? 'no reading' : `${r.ivUp >= 0 ? '+' : ''}${r.ivUp.toFixed(1)} pts`}</b>{r.inHours ? '' : ' · outside the hours'}{data.setting.on ? '' : ' · rule off: shown as it would act'}
          </p>
          <div className="grid grid-cols-2 gap-2">{side('CE', r.ce, r.skipCe)}{side('PE', r.pe, r.skipPe)}</div>
        </div>
      )}
      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
        {field('Open on side ≤', 'maxOpen', 1, 'Wipe open count')}
        {field('Quiet volume ≤ ×', 'volRatio', 0.01, 'Wipe volume ratio')}
        {field('IV up ≥ pts', 'ivPts', 0.1, 'Wipe IV points')}
        {field('IV over min', 'ivMinutes', 5, 'Wipe IV minutes')}
      </div>
      <div className="grid grid-cols-[auto_1fr_1fr] items-center gap-1.5">
        <span className="text-[12px] text-muted-foreground">Hours</span>
        <input type="time" step={60} aria-label="Wipe from" value={draft.from} onChange={(e) => set('from', e.target.value)} className={input} />
        <input type="time" step={60} aria-label="Wipe until" value={draft.to} onChange={(e) => set('to', e.target.value)} className={input} />
      </div>
      <p className="m-0 text-[12px] text-muted-foreground">Replay 13 Oct – 11 Dec: net +₹2,389, loss ₹6,070 less, 454 fewer stops.</p>
      {(refusal || (changed && built.why)) && <p role="alert" className="m-0 text-[12px] text-[var(--down)]">{refusal ?? built.why}</p>}
      {changed && (
        <div className="grid grid-cols-2 gap-2">
          <button type="button" disabled={busy || !built.setting} onClick={() => void save()} className="h-10 rounded-md border-0 bg-foreground font-[inherit] text-[14px] font-semibold text-background disabled:opacity-40">{busy ? 'Saving…' : 'Save'}</button>
          <button type="button" onClick={() => { setDraft(toDraft(data.setting)); setRefusal(null); }} className="h-10 rounded-md border border-solid border-border bg-transparent font-[inherit] text-[14px] text-foreground">Cancel</button>
        </div>
      )}
    </section>
  );
}
