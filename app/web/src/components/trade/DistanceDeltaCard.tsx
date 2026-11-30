import { useEffect, useState } from 'react';
import { getDistanceDelta, saveDistanceDelta, type DistanceDeltaSetting } from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';
import { Switch } from '@/components/ui/switch';
import { Chips } from '@/components/trade/MoveExitCard';

/**
 * The distance rule of the account shown (owner, 30 Nov 2026: "enable", "build", after the 29 Nov strike-distance R&D):
 * every minute the reference delta's strike (0.14) is measured from BTC; while it sits in the danger zone (0.5–0.8%) a new
 * sale takes the zone's delta (0.08), and while it is under 1.1% and an hour has brought it 0.10 closer, the fall's (0.10)
 * -- a strike further out. At every other minute the strategy's own delta. Off by default; kept with Save.
 *
 * Replayed over 50 days on every live setting (30 Nov 2026 grid, first of 24): +₹4,630, losses ₹23,754 fewer, stops 419
 * fewer, 600%+ stops 326 → 124, win 92.43%, worst day −₹9,141 → −₹3,820.
 */
const ZONE_DELTAS = [0.07, 0.08, 0.09, 0.10];
const FALL_DELTAS = [0.09, 0.10, 0.11];
const NEARS = [1.0, 1.1, 1.2];
const FALLS = [0.08, 0.10, 0.12];
const pctWords = (x: number) => `${x.toFixed(2)}%`;
export const distanceDeltaWords = (x: DistanceDeltaSetting) =>
  `Every minute the ${x.ref} delta strike is measured from BTC. While it is ${pctWords(x.zoneLo)}–${pctWords(x.zoneHi)} away, new sales take delta ${x.zoneDelta.toFixed(2)}; while it is under ${pctWords(x.near)} and ${x.fall.toFixed(2)} closer than an hour ago, delta ${x.fallDelta.toFixed(2)} (a strike further out). Otherwise each strategy's own delta. Open trades are not touched.`;
const same = (a: DistanceDeltaSetting, b: DistanceDeltaSetting) => JSON.stringify(a) === JSON.stringify(b);

export function DistanceDeltaCard({ several = false }: { several?: boolean }) {
  const { data, error, refresh } = usePoll(getDistanceDelta, 30_000, { enabled: !several });
  const kept = data?.setting ?? null;
  const [draft, setDraft] = useState<DistanceDeltaSetting | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => { if (kept && !draft) setDraft(kept); }, [kept]); // eslint-disable-line react-hooks/exhaustive-deps

  if (several) return <p className="m-0 text-[12px] text-muted-foreground">Distance rule: set on each account&apos;s own tab.</p>;
  if (!data || !draft) return <p className="m-0 text-[12px] text-muted-foreground">{error ? `Distance rule: ${error.message}` : 'Reading the distance rule…'}</p>;

  const changed = !same(draft, data.setting);
  const set = (patch: Partial<DistanceDeltaSetting>) => setDraft((d) => d && ({ ...d, ...patch }));
  const save = async () => {
    setBusy(true); setRefusal(null);
    try {
      const r = await saveDistanceDelta(draft);
      setDraft(r.setting);
      await refresh();
    } catch (e) {
      setRefusal((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Distance rule" className="grid min-w-0 gap-2">
      <Switch
        label="Distance rule (strike further out near BTC)" checked={draft.on} onCheckedChange={(v) => set({ on: v })}
        description={draft.on ? distanceDeltaWords(draft) : 'Off: each strategy sells its own delta at every minute.'}
      />
      {draft.on && (
        <div className="grid gap-1.5">
          <Chips label="Zone delta" value={draft.zoneDelta} choices={ZONE_DELTAS} word={(c) => c.toFixed(2)} onPick={(c) => set({ zoneDelta: c })} />
          <Chips label="Fall delta" value={draft.fallDelta} choices={FALL_DELTAS} word={(c) => c.toFixed(2)} onPick={(c) => set({ fallDelta: c })} />
          <Chips label="Near (with fall)" value={draft.near} choices={NEARS} word={(c) => `< ${c}%`} onPick={(c) => set({ near: c })} />
          <Chips label="Fall in 1 hour" value={draft.fall} choices={FALLS} word={(c) => c.toFixed(2)} onPick={(c) => set({ fall: c })} />
          <p className="m-0 text-[12px] text-muted-foreground">Danger zone {pctWords(draft.zoneLo)}–{pctWords(draft.zoneHi)} · reference delta {draft.ref}</p>
        </div>
      )}
      {refusal && <p role="alert" className="m-0 text-[12px] text-[var(--down)]">{refusal}</p>}
      {changed && (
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
