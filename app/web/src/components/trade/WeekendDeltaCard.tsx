import { useEffect, useState } from 'react';
import { getWeekendDelta, saveWeekendDelta, type WeekendDeltaReading, type WeekendDeltaSetting } from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';
import { Switch } from '@/components/ui/switch';
import { Chips } from '@/components/trade/MoveExitCard';

/**
 * The weekend delta of the account shown (owner, 14 Dec 2026: "Position menu la weekend delta, enable / disable, morning,
 * afternoon, update 0.09"): on Saturday and Sunday (IST) a new sale takes the morning's delta, and the afternoon's from
 * 13:00, in place of each strategy's own. The distance rule, where it fires, still wins. Off by default; kept with Save.
 */
const DELTAS = [0.06, 0.07, 0.08, 0.09, 0.10, 0.11];
const choicesWith = (v: number) => (DELTAS.includes(v) ? DELTAS : [...DELTAS, v].sort((a, b) => a - b));
export const weekendDeltaWords = (x: WeekendDeltaSetting) =>
  `Saturday and Sunday: new sales take delta ${x.am.toFixed(2)} until 13:00 and ${x.pm.toFixed(2)} from 13:00, in place of each strategy's own. Monday to Friday as before. The distance rule, where it fires, still wins. Open trades are not touched.`;
const same = (a: WeekendDeltaSetting, b: WeekendDeltaSetting) => a.on === b.on && a.am === b.am && a.pm === b.pm;
const nowWords = (s: WeekendDeltaSetting, r: WeekendDeltaReading) =>
  (!r.weekend ? 'Now a weekday: each strategy\'s own delta.' : r.delta !== null ? `Now: weekend ${r.part === 'pm' ? 'afternoon' : 'morning'}, delta ${r.delta.toFixed(2)}.` : s.on ? 'Now: each strategy\'s own delta.' : 'Now a weekend, but the rule is off: each strategy\'s own delta.');

export function WeekendDeltaCard({ several = false }: { several?: boolean }) {
  const { data, error, refresh } = usePoll(getWeekendDelta, 30_000, { enabled: !several });
  const kept = data?.setting ?? null;
  const [draft, setDraft] = useState<WeekendDeltaSetting | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => { if (kept && !draft) setDraft(kept); }, [kept]); // eslint-disable-line react-hooks/exhaustive-deps

  if (several) return <p className="m-0 text-[12px] text-muted-foreground">Weekend delta: set on each account&apos;s own tab.</p>;
  if (!data || !draft) return <p className="m-0 text-[12px] text-muted-foreground">{error ? `Weekend delta: ${error.message}` : 'Reading the weekend delta…'}</p>;

  const set = (patch: Partial<WeekendDeltaSetting>) => setDraft((d) => d && ({ ...d, ...patch }));
  const save = async () => {
    setBusy(true); setRefusal(null);
    try {
      const r = await saveWeekendDelta(draft);
      setDraft(r.setting);
      await refresh();
    } catch (e) {
      setRefusal((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Weekend delta" className="grid min-w-0 gap-2">
      <Switch
        label="Weekend delta (Saturday and Sunday)" checked={draft.on} onCheckedChange={(v) => set({ on: v })}
        description={draft.on ? weekendDeltaWords(draft) : 'Off: weekends sell each strategy\'s own delta, as weekdays do.'}
      />
      {draft.on && (
        <div className="grid gap-1.5">
          <Chips label="Morning (to 13:00)" value={draft.am} choices={choicesWith(draft.am)} word={(c) => c.toFixed(2)} onPick={(c) => set({ am: c })} />
          <Chips label="Afternoon (13:00 on)" value={draft.pm} choices={choicesWith(draft.pm)} word={(c) => c.toFixed(2)} onPick={(c) => set({ pm: c })} />
        </div>
      )}
      {data.reading && <p aria-label="Weekend delta now" className="m-0 text-[12px] text-muted-foreground">{nowWords(data.setting, data.reading)}</p>}
      {refusal && <p role="alert" className="m-0 text-[12px] text-[var(--down)]">{refusal}</p>}
      {!same(draft, data.setting) && (
        <div className="grid grid-cols-2 gap-2">
          <button type="button" disabled={busy} onClick={() => void save()} className="h-10 rounded-md border-0 bg-foreground font-[inherit] text-[14px] font-semibold text-background disabled:opacity-40">
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button type="button" onClick={() => { setDraft(data.setting); setRefusal(null); }} className="h-10 rounded-md border border-solid border-border bg-transparent font-[inherit] text-[14px] text-foreground">
            Cancel
          </button>
        </div>
      )}
    </section>
  );
}
