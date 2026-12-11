import { useEffect, useState } from 'react';
import { getFlowSkip, saveFlowSkip, type FlowSkipReading, type FlowSkipSetting } from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

/**
 * The afternoon flow skip of the account shown (owner, 11 Dec 2026: "From 13:00, funding or volume → skip ... account wise
 * build ui backend db ... default on"): within the hours (13:00–17:30), no call while the perp's funding (× 100) is at or
 * over the line, no put while it is at or under minus it, and nothing while the last 15 minutes' volume runs at the ratio
 * of the last 2 hours'. On by default; every figure typed in; kept with Save. Open trades are not touched.
 *
 * Replayed 13 Oct – 11 Dec 2026 on every live setting: net +₹4,999, losses ₹9,365 fewer, stop hits 7,513 → 6,498, worst day
 * −₹4,715 → −₹3,370, better in each month, +₹1,788 without the 5–9 Dec crash.
 */
type Draft = { on: boolean; from: string; to: string; fundingOn: boolean; line: string; volumeOn: boolean; ratio: string };
const toDraft = (s: FlowSkipSetting): Draft => ({
  on: s.on, from: s.from, to: s.to, fundingOn: s.funding.on, line: String(s.funding.line), volumeOn: s.volume.on, ratio: String(s.volume.ratio),
});
/** The draft as a setting; null while a figure will not read (said in `why`). */
export function fromDraft(d: Draft): { setting: FlowSkipSetting | null; why: string | null } {
  const line = Number(d.line), ratio = Number(d.ratio);
  if (!/^\d\d:\d\d$/.test(d.from) || !/^\d\d:\d\d$/.test(d.to)) return { setting: null, why: 'Give the hours, HH:MM.' };
  if (d.from === d.to) return { setting: null, why: 'The hours start and end at different times.' };
  if (d.line.trim() === '' || !Number.isFinite(line) || line < 0.05 || line > 5) return { setting: null, why: 'The funding line is 0.05 to 5.' };
  if (d.ratio.trim() === '' || !Number.isFinite(ratio) || ratio < 1.1 || ratio > 10) return { setting: null, why: 'The volume ratio is 1.1 to 10 times.' };
  return { setting: { on: d.on, from: d.from, to: d.to, funding: { on: d.fundingOn, line }, volume: { on: d.volumeOn, ratio } }, why: null };
}
export const flowSkipWords = (s: FlowSkipSetting) => {
  const parts = [
    s.funding.on ? `no call while funding is ${s.funding.line} or more, no put while it is −${s.funding.line} or less` : null,
    s.volume.on ? `nothing while the last 15 minutes' volume is ${s.volume.ratio}× the last 2 hours' or more` : null,
  ].filter(Boolean);
  return parts.length ? `From ${s.from} to ${s.to}: ${parts.join('; ')}. Open trades are not touched.` : 'Both checks are off: nothing is skipped.';
};

/** One side now: sells or skip. */
function Side({ side, skip, inHours }: { side: 'CE' | 'PE'; skip: boolean; inHours: boolean }) {
  return (
    <div data-side={side} className={cn('grid gap-0.5 rounded-md border border-solid px-2 py-1.5', skip && inHours ? 'border-[var(--down)] bg-[color-mix(in_srgb,var(--down)_10%,transparent)]' : 'border-border')}>
      <span className="text-[12px] text-muted-foreground">{side}</span>
      <span className={cn('text-[13px] font-semibold', skip && inHours ? 'text-[var(--down)]' : 'text-foreground')}>{skip ? (inHours ? 'Skip' : 'Would skip (outside hours)') : 'Sells'}</span>
    </div>
  );
}

/** What the rule would do this minute, said whether it is on or not. */
function Now({ r, on }: { r: FlowSkipReading; on: boolean }) {
  const f = r.funding === null ? 'no reading' : `${r.funding >= 0 ? '+' : ''}${r.funding.toFixed(2)}`;
  const v = r.volRatio === null ? 'no reading' : `${r.volRatio.toFixed(2)}×`;
  return (
    <div aria-label="Flow skip now" className="grid gap-1.5">
      <p className="m-0 text-[12px] text-muted-foreground">
        Now funding <b className="text-foreground tabular-nums">{f}</b> · volume <b className="text-foreground tabular-nums">{v}</b>
        {r.inHours ? '' : ' · outside the hours'}{on ? '' : ' · rule off: shown as it would act'}
      </p>
      <div className="grid grid-cols-2 gap-2">
        <Side side="CE" skip={r.skipCe} inHours={r.inHours} />
        <Side side="PE" skip={r.skipPe} inHours={r.inHours} />
      </div>
    </div>
  );
}

export function FlowSkipCard({ several = false }: { several?: boolean }) {
  const { data, error, refresh } = usePoll(getFlowSkip, 30_000, { enabled: !several });
  const kept = data?.setting ?? null;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => { if (kept && !draft) setDraft(toDraft(kept)); }, [kept]); // eslint-disable-line react-hooks/exhaustive-deps

  if (several) return <p className="m-0 text-[12px] text-muted-foreground">Afternoon flow skip: set on each account&apos;s own tab.</p>;
  if (!data || !draft) return <p className="m-0 text-[12px] text-muted-foreground">{error ? `Afternoon flow skip: ${error.message}` : 'Reading the afternoon flow skip…'}</p>;

  const built = fromDraft(draft);
  const changed = JSON.stringify(draft) !== JSON.stringify(toDraft(data.setting));
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => d && ({ ...d, [k]: v }));
  const save = async () => {
    if (!built.setting) { setRefusal(built.why); return; }
    setBusy(true); setRefusal(null);
    try {
      const r = await saveFlowSkip(built.setting);
      setDraft(toDraft(r.setting));
      await refresh();
    } catch (e) {
      setRefusal((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const input = 'm-0 h-9 w-full min-w-0 rounded-md border border-solid border-border bg-[var(--bg)] px-1.5 font-[inherit] text-[13px] tabular-nums text-foreground';

  return (
    <section aria-label="Afternoon flow skip" className="grid min-w-0 gap-2">
      <Switch
        label="Afternoon flow skip (funding or volume surge)" checked={draft.on} onCheckedChange={(v) => set('on', v)}
        description={draft.on ? (built.setting ? flowSkipWords(built.setting) : '') : 'Off: sales are made whatever funding and volume say.'}
      />
      {data.reading && <Now r={data.reading} on={data.setting.on} />}
      <div className="grid grid-cols-[auto_1fr_1fr] items-center gap-1.5">
        <span className="text-[12px] text-muted-foreground">Hours</span>
        <input type="time" step={60} aria-label="Flow skip from" value={draft.from} onChange={(e) => set('from', e.target.value)} className={input} />
        <input type="time" step={60} aria-label="Flow skip until" value={draft.to} onChange={(e) => set('to', e.target.value)} className={input} />
      </div>
      <div className="grid grid-cols-[1fr_96px] items-center gap-1.5">
        <Switch label="Funding check" checked={draft.fundingOn} onCheckedChange={(v) => set('fundingOn', v)}
          description="Call skipped at or over the line, put at or under minus it (funding × 100)." />
        <input type="number" inputMode="decimal" step={0.05} min={0.05} max={5} aria-label="Funding line" value={draft.line} onChange={(e) => set('line', e.target.value)} className={input} />
      </div>
      <div className="grid grid-cols-[1fr_96px] items-center gap-1.5">
        <Switch label="Volume surge check" checked={draft.volumeOn} onCheckedChange={(v) => set('volumeOn', v)}
          description="Both sides skipped when the last 15 minutes' volume is this many times the last 2 hours'." />
        <input type="number" inputMode="decimal" step={0.1} min={1.1} max={10} aria-label="Volume ratio" value={draft.ratio} onChange={(e) => set('ratio', e.target.value)} className={input} />
      </div>
      <p className="m-0 text-[12px] text-muted-foreground">Replay 13 Oct – 11 Dec: net +₹4,999, loss ₹9,365 less, worst day −₹4,715 → −₹3,370.</p>
      {(refusal || (changed && built.why)) && <p role="alert" className="m-0 text-[12px] text-[var(--down)]">{refusal ?? built.why}</p>}
      {changed && (
        <div className="grid grid-cols-2 gap-2">
          <button type="button" disabled={busy || !built.setting} onClick={() => void save()} className="h-10 rounded-md border-0 bg-foreground font-[inherit] text-[14px] font-semibold text-background disabled:opacity-40">
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button type="button" onClick={() => { setDraft(toDraft(data.setting)); setRefusal(null); }} className="h-10 rounded-md border border-solid border-border bg-transparent font-[inherit] text-[14px] text-foreground">
            Cancel
          </button>
        </div>
      )}
    </section>
  );
}
