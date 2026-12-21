import { useEffect, useState } from 'react';
import { getClusterLots, saveClusterLots, type ClusterLotsSetting } from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';
import { Switch } from '@/components/ui/switch';
import { Chips } from '@/components/trade/MoveExitCard';
import { lotsWord } from '@/components/trade/WeekdayLotsCard';

/**
 * The sell burst lots of the account shown (owner, 21 Dec 2026: "A: 11+ sales in 2 min, before 13:00 -- sell burst build"):
 * a sale that comes in a burst of the account's same-side sales takes more lots, where the free margin holds them. Off by
 * default; kept with Save. The tested rule and its result are said on the card.
 */
const COUNTS = [5, 8, 11, 15, 20] as const;
const MINUTES = [1, 2, 3, 5] as const;
const LOTS = [2, 3] as const;
const UNTIL = ['11:00', '12:00', '13:00', '14:00'] as const;
const withOwn = <T,>(xs: readonly T[], v: T) => (xs.includes(v) ? xs : [...xs, v]);
const same = (a: ClusterLotsSetting, b: ClusterLotsSetting) => a.on === b.on && a.count === b.count && a.minutes === b.minutes && a.lots === b.lots && a.until === b.until;
const TESTED = { count: 11, minutes: 2, lots: 2, until: '13:00' };
const isTested = (s: ClusterLotsSetting) => s.count === TESTED.count && s.minutes === TESTED.minutes && s.lots === TESTED.lots && s.until === TESTED.until;

export function ClusterLotsCard({ several = false }: { several?: boolean }) {
  const { data, error, refresh } = usePoll(getClusterLots, 30_000, { enabled: !several });
  const kept = data?.setting ?? null;
  const [draft, setDraft] = useState<ClusterLotsSetting | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => { if (kept && !draft) setDraft(kept); }, [kept]); // eslint-disable-line react-hooks/exhaustive-deps

  if (several) return <p className="m-0 text-[12px] text-muted-foreground">Sell burst lots: set on each account&apos;s own tab.</p>;
  if (!data || !draft) return <p className="m-0 text-[12px] text-muted-foreground">{error ? `Sell burst lots: ${error.message}` : 'Reading the sell burst lots…'}</p>;

  const set = (patch: Partial<ClusterLotsSetting>) => setDraft((d) => d && ({ ...d, ...patch }));
  const save = async () => {
    setBusy(true); setRefusal(null);
    try {
      const r = await saveClusterLots(draft);
      setDraft(r.setting);
      await refresh();
    } catch (e) {
      setRefusal((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Sell burst lots" className="grid min-w-0 gap-2">
      <Switch
        label="Sell burst lots" checked={draft.on} onCheckedChange={(v) => set({ on: v })}
        description={draft.on
          ? `A sale that comes as the ${draft.count}th or later on the same side (CE or PE) within ${draft.minutes} min, before ${draft.until}, is sold at ${lotsWord(draft.lots)} -- only where the free margin holds the extra lots; else at its own. Strike, exits and caps stay the same.`
          : 'Off: every sale at its own lots, burst or not.'}
      />
      {draft.on && (
        <div className="grid gap-1.5">
          <Chips<number> label="Sales in a burst" value={draft.count} choices={withOwn(COUNTS, draft.count)} word={(c) => `${c}+`} onPick={(count) => set({ count })} />
          <Chips<number> label="Within" value={draft.minutes} choices={withOwn(MINUTES, draft.minutes)} word={(c) => `${c} min`} onPick={(minutes) => set({ minutes })} />
          <Chips<number> label="Lots in a burst" value={draft.lots} choices={withOwn(LOTS, draft.lots)} word={(c) => String(c)} onPick={(lots) => set({ lots })} />
          <Chips<string> label="Until" value={draft.until} choices={withOwn(UNTIL, draft.until)} word={(c) => c} onPick={(until) => set({ until })} />
        </div>
      )}
      <p aria-label="Sell burst lots tested" className="m-0 text-[12px] text-muted-foreground">
        Tested (11+ in 2 min, 2 lots, until 13:00), 8–20 Dec, all accounts: +₹8,872 net, ₹3,636 more loss, worst day −₹3,341 → −₹2,994.
        {draft.on && !isTested(draft) && <b className="font-semibold text-[var(--warn)]"> These figures are not the tested ones.</b>}
      </p>
      {draft.on && (
        <p aria-label="Sell burst lots margin" className="m-0 text-[12px] text-[var(--warn)]">
          At its busiest moment an account holds about 25% more margin. Check the Calculator first.
        </p>
      )}
      {data.reading && data.setting.on && <p aria-label="Sell burst lots now" className="m-0 text-[12px] text-muted-foreground">Now: {data.reading.inHours ? 'within its hours' : 'outside its hours'}.</p>}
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
