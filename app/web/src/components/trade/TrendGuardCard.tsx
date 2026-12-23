import { useEffect, useState } from 'react';
import { getTrendGuard, saveTrendGuard, type TrendGuardSetting } from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { Chips } from '@/components/trade/MoveExitCard';

/**
 * The 4-hour trend guard of the account shown (owner, 12 Dec 2026: "4-hour guard ... build panu"): no call sold while the
 * perp has risen the per cent or more over the window (4 h), no put while it has fallen as much. Off by default; every
 * figure typed in; kept with Save. Open trades are not touched.
 *
 * Replayed 13 Oct – 11 Dec 2026 on the desk of 12 Dec noon: net +₹2,364, losses ₹4,247 fewer, losing days 6 → 5.
 *
 * From (owner, 23 Dec 2026: "3% from 11:00"): the guard only from that time; the morning's premiums are sold. '' = all day.
 */
type Draft = { on: boolean; pct: string; hours: string; from: string };
const toDraft = (s: TrendGuardSetting): Draft => ({ on: s.on, pct: String(s.pct), hours: String(s.minutes / 60), from: s.from ?? '' });
const FROM = ['', '10:00', '11:00', '12:00'] as const;
const withOwn = (xs: readonly string[], v: string) => (xs.includes(v) ? xs : [...xs, v]);
/** The draft as a setting; null while a figure will not read (said in `why`). */
export function fromDraft(d: Draft): { setting: TrendGuardSetting | null; why: string | null } {
  const pct = Number(d.pct), hours = Number(d.hours);
  if (d.pct.trim() === '' || !Number.isFinite(pct) || pct < 0.5 || pct > 20) return { setting: null, why: 'The move is 0.5% to 20%.' };
  const minutes = Math.round(hours * 60);
  if (d.hours.trim() === '' || !Number.isFinite(hours) || minutes < 60 || minutes > 720) return { setting: null, why: 'The window is 1 to 12 hours.' };
  return { setting: { on: d.on, pct, minutes, ...(d.from ? { from: d.from } : {}) }, why: null };
}

export function TrendGuardCard({ several = false }: { several?: boolean }) {
  const { data, error, refresh } = usePoll(getTrendGuard, 30_000, { enabled: !several });
  const kept = data?.setting ?? null;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => { if (kept && !draft) setDraft(toDraft(kept)); }, [kept]); // eslint-disable-line react-hooks/exhaustive-deps

  if (several) return <p className="m-0 text-[12px] text-muted-foreground">4-hour trend guard: set on each account&apos;s own tab.</p>;
  if (!data || !draft) return <p className="m-0 text-[12px] text-muted-foreground">{error ? `4-hour trend guard: ${error.message}` : 'Reading the 4-hour trend guard…'}</p>;

  const built = fromDraft(draft);
  const changed = JSON.stringify(draft) !== JSON.stringify(toDraft(data.setting));
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => d && ({ ...d, [k]: v }));
  const save = async () => {
    if (!built.setting) { setRefusal(built.why); return; }
    setBusy(true); setRefusal(null);
    try { const r = await saveTrendGuard(built.setting); setDraft(toDraft(r.setting)); await refresh(); } catch (e) { setRefusal((e as Error).message); } finally { setBusy(false); }
  };
  const input = 'm-0 h-9 w-full min-w-0 rounded-md border border-solid border-border bg-[var(--bg)] px-1.5 font-[inherit] text-[13px] tabular-nums text-foreground';
  const r = data.reading;
  const mv = r?.movePct ?? null;

  return (
    <section aria-label="4-hour trend guard" className="grid min-w-0 gap-2">
      <Switch
        label="4-hour trend guard (no sale into a big trend)" checked={draft.on} onCheckedChange={(v) => set('on', v)}
        description={draft.on && built.setting ? `${built.setting.from ? `From ${built.setting.from}: no` : 'No'} call while the perp is up ${built.setting.pct}% or more over ${built.setting.minutes / 60} h, no put while it is down as much.${built.setting.from ? ` Before ${built.setting.from} every sale goes through.` : ''} Open trades are not touched.` : 'Off: no sale is held back for a long trend.'}
      />
      {r && (
        <p aria-label="Trend guard now" className="m-0 text-[12px] text-muted-foreground">
          {mv === null ? 'No perp reading now.' : <>Now the perp is <b className={cn('tabular-nums', (r.skipCe || r.skipPe) ? 'text-[var(--down)]' : 'text-foreground')}>{mv >= 0 ? '+' : ''}{mv.toFixed(2)}%</b> over {data.setting.minutes / 60} h → {r.skipCe ? 'no call' : r.skipPe ? 'no put' : 'both sides sell'}{r.inHours === false ? ` · before ${data.setting.from}: not held back yet` : ''}{data.setting.on ? '' : ' · rule off: shown as it would act'}</>}
        </p>
      )}
      <div className="grid grid-cols-2 gap-1.5">
        <label className="grid gap-0.5 text-[12px] text-muted-foreground">Move %<input type="number" inputMode="decimal" step={0.5} min={0.5} max={20} aria-label="Trend move %" value={draft.pct} onChange={(e) => set('pct', e.target.value)} className={input} /></label>
        <label className="grid gap-0.5 text-[12px] text-muted-foreground">Over hours<input type="number" inputMode="decimal" step={1} min={1} max={12} aria-label="Trend window hours" value={draft.hours} onChange={(e) => set('hours', e.target.value)} className={input} /></label>
      </div>
      <Chips<string> label="From" value={draft.from} choices={withOwn(FROM, draft.from)} word={(c) => (c === '' ? 'All day' : c)} onPick={(from) => set('from', from)} />
      <p className="m-0 text-[12px] text-muted-foreground">From 11:00 (replay 13 Oct – 23 Dec, live settings): +₹273, same loss; from 13:00 loses the 3 Dec crash saving.</p>
      <p className="m-0 text-[12px] text-muted-foreground">Replay 13 Oct – 11 Dec: net +₹2,364, loss ₹4,247 less; it acted on 7 big-trend days.</p>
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
