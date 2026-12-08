import { useEffect, useState } from 'react';
import { getDistanceSkip, saveDistanceSkip, type DistanceSkipReading, type DistanceSkipRow, type DistanceSkipSetting } from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';
import { Switch } from '@/components/ui/switch';
import { Chips } from '@/components/trade/MoveExitCard';
import { cn } from '@/lib/utils';

/**
 * The distance skip of the account shown (owner, 7 Dec 2026: "csc ... ui backend db, user-friendly ui, build"): no new sale
 * while the side it sells -- the call's own 0.14-delta strike for a call, the put's for a put -- is at or over the line of
 * the session the clock is in. The lines tighten through the day as distances shrink toward expiry: 07:00–10:00 4.3% (4% until 8 Dec 2026),
 * 10:00–13:00 3.5%, 13:00–15:00 3%, 15:00–close 2.5%. Off by default; kept with Save. Open trades are not touched.
 *
 * Replayed 13 Oct – 6 Dec 2026 on every live setting: net +₹2,644, losses ₹5,836 fewer, profit ₹3,192 less, losing days'
 * sum −₹7,249 → −₹5,073; it fired on 4 days (4–5 Dec crash +₹3,301, 21 Nov +₹206, 6 Dec −₹862).
 */
const LINES = [2, 2.5, 3, 3.5, 4, 4.3, 5];
const LINE_CUSTOM = { min: 0.5, max: 10, unit: '%' };
const span = (r: DistanceSkipRow) => `${r.from}–${r.to ?? 'close'}`;
export const distanceSkipWords = (x: DistanceSkipSetting) =>
  `Every minute each side's ${x.ref} delta strike is measured from BTC. A new call is not sold while the call's is at or over the line, nor a put while the put's is: ${x.rows.map((r) => `${span(r)} ${r.atLeast}%`).join(', ')}. Open trades are not touched.`;
const same = (a: DistanceSkipSetting, b: DistanceSkipSetting) => JSON.stringify(a) === JSON.stringify(b);

/** One side now: its distance, and sells or skip at the session's line. */
function Side({ side, d, skip, line }: { side: 'CE' | 'PE'; d: number | null; skip: boolean; line: number | null }) {
  const words = d === null ? 'no reading' : `${d.toFixed(2)}%`;
  const state = line === null || d === null ? '—' : skip ? 'skip' : 'sells';
  return (
    <div data-side={side} className={cn('grid gap-0.5 rounded-md border border-solid px-2 py-1.5', skip ? 'border-[var(--down)] bg-[color-mix(in_srgb,var(--down)_10%,transparent)]' : 'border-border')}>
      <span className="text-[12px] text-muted-foreground">{side} distance</span>
      <span className="text-[15px] font-semibold tabular-nums">{words}</span>
      <span className={cn('text-[12px] font-semibold', skip ? 'text-[var(--down)]' : 'text-muted-foreground')}>{state === 'skip' ? `Skip (≥ ${line}%)` : state === 'sells' ? `Sells (< ${line}%)` : '—'}</span>
    </div>
  );
}

/** What the rule would do this minute, said whether it is on or not. */
function Now({ r, on }: { r: DistanceSkipReading; on: boolean }) {
  const line = r.row?.atLeast ?? null;
  return (
    <div aria-label="Distance skip now" className="grid gap-1.5">
      <p className="m-0 text-[12px] text-muted-foreground">
        {r.row ? `Now ${span(r.row)} · line ${r.row.atLeast}%${on ? '' : ' · rule off: shown as it would act'}` : 'No session now: nothing is skipped.'}
      </p>
      <div className="grid grid-cols-2 gap-2">
        <Side side="CE" d={r.ce} skip={r.skipCe} line={line} />
        <Side side="PE" d={r.pe} skip={r.skipPe} line={line} />
      </div>
    </div>
  );
}

export function DistanceSkipCard({ several = false }: { several?: boolean }) {
  const { data, error, refresh } = usePoll(getDistanceSkip, 30_000, { enabled: !several });
  const kept = data?.setting ?? null;
  const [draft, setDraft] = useState<DistanceSkipSetting | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => { if (kept && !draft) setDraft(kept); }, [kept]); // eslint-disable-line react-hooks/exhaustive-deps

  if (several) return <p className="m-0 text-[12px] text-muted-foreground">Distance skip: set on each account&apos;s own tab.</p>;
  if (!data || !draft) return <p className="m-0 text-[12px] text-muted-foreground">{error ? `Distance skip: ${error.message}` : 'Reading the distance skip…'}</p>;

  const changed = !same(draft, data.setting);
  const setLine = (i: number, atLeast: number) => setDraft((d) => d && ({ ...d, rows: d.rows.map((r, j) => (j === i ? { ...r, atLeast } : r)) }));
  const save = async () => {
    setBusy(true); setRefusal(null);
    try {
      const r = await saveDistanceSkip(draft);
      setDraft(r.setting);
      await refresh();
    } catch (e) {
      setRefusal((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Distance skip" className="grid min-w-0 gap-2">
      <Switch
        label="Distance skip (no sale too far from BTC)" checked={draft.on} onCheckedChange={(v) => setDraft((d) => d && ({ ...d, on: v }))}
        description={draft.on ? distanceSkipWords(draft) : 'Off: a sale is made however far its strike sits from BTC.'}
      />
      {data.reading && <Now r={data.reading} on={data.setting.on} />}
      {draft.on && (
        <div className="grid gap-1.5">
          <p className="m-0 text-[12px] text-muted-foreground">Skip a side at or over (its own {draft.ref} delta strike from BTC):</p>
          {draft.rows.map((r, i) => (
            <Chips key={`${r.from}-${r.to}`} label={span(r)} value={r.atLeast} choices={LINES} word={(c) => `≥ ${c}%`} onPick={(c) => setLine(i, c)} custom={LINE_CUSTOM} />
          ))}
          <p className="m-0 text-[12px] text-muted-foreground">Replay 13 Oct – 6 Dec: net +₹2,644, loss ₹5,836 less; it acted on 4 days, mostly the 4–5 Dec crash.</p>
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
