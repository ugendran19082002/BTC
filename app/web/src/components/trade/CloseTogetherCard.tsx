import { useEffect, useState } from 'react';
import { getCloseTogether, saveCloseTogether, type CloseTogetherSetting } from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';
import { Switch } from '@/components/ui/switch';

/**
 * Stops closed together, of the account shown (owner, 18 Dec 2026: "all fixes build panu"; server trading/close-together.ts):
 * when a price jump leaves the desk itself to close several trades of one contract, they go as one order instead of one
 * each. Off by default; from how many trades is typed in; kept with Save. Delta's own stops and the targets are as they were.
 */
type Draft = { on: boolean; min: string };
const toDraft = (s: CloseTogetherSetting): Draft => ({ on: s.on, min: String(s.min) });
/** The draft as a setting; null while the figure will not read (said in `why`). */
export function fromDraft(d: Draft): { setting: CloseTogetherSetting | null; why: string | null } {
  const min = d.min.trim() === '' ? NaN : Number(d.min);
  if (!Number.isInteger(min) || min < 2 || min > 50) return { setting: null, why: 'The number of trades is a whole number, 2 to 50.' };
  return { setting: { on: d.on, min }, why: null };
}

export function CloseTogetherCard({ several = false }: { several?: boolean }) {
  const { data, error, refresh } = usePoll(getCloseTogether, 60_000, { enabled: !several });
  const kept = data?.setting ?? null;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => { if (kept && !draft) setDraft(toDraft(kept)); }, [kept]); // eslint-disable-line react-hooks/exhaustive-deps

  if (several) return <p className="m-0 text-[12px] text-muted-foreground">Close stops together: set on each account&apos;s own tab.</p>;
  if (!data || !draft) return <p className="m-0 text-[12px] text-muted-foreground">{error ? `Close stops together: ${error.message}` : 'Reading the close-together setting…'}</p>;

  const built = fromDraft(draft);
  const changed = JSON.stringify(draft) !== JSON.stringify(toDraft(data.setting));
  const save = async () => {
    if (!built.setting) { setRefusal(built.why); return; }
    setBusy(true); setRefusal(null);
    try { const r = await saveCloseTogether(built.setting); setDraft(toDraft(r.setting)); await refresh(); } catch (e) { setRefusal((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <section aria-label="Close stops together" className="grid min-w-0 gap-2">
      <Switch
        label="Close stops together in a spike" checked={draft.on} onCheckedChange={(on) => setDraft((d) => d && ({ ...d, on }))}
        description={draft.on && built.setting
          ? `When the price jumps past Delta's stop orders and the desk has to close ${built.setting.min} or more trades of one contract, it sends one order for all of them.`
          : 'Off: the desk closes them one by one, an order each.'}
      />
      <label className="grid max-w-[180px] gap-0.5 text-[12px] text-muted-foreground">From how many trades
        <input
          type="number" inputMode="numeric" min={2} max={50} step={1} aria-label="Close together from" value={draft.min}
          onChange={(e) => setDraft((d) => d && ({ ...d, min: e.target.value }))}
          className="m-0 h-10 w-full min-w-0 rounded-md border border-solid border-border bg-[var(--bg)] px-1.5 font-[inherit] text-[14px] tabular-nums text-foreground"
        />
      </label>
      <p className="m-0 text-[12px] text-muted-foreground">Delta&apos;s own stops and the targets do not change.</p>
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
