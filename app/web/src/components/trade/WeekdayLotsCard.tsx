import { useEffect, useState } from 'react';
import { getWeekdayLots, saveWeekdayLots, type LotDay, type WeekdayLotsReading, type WeekdayLotsSetting } from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';
import { Switch } from '@/components/ui/switch';
import { Chips } from '@/components/trade/MoveExitCard';

/**
 * The lots by the day of the week of the account shown (owner, 21 Dec 2026: "weekday delta maari week days lot venunum"):
 * each day's own lots for a new signal sale, in place of each strategy's own; "Own" keeps the strategy's. Off by default;
 * kept with Save. What more lots do to the margin and the loss is said on the card, beside the figures that set them.
 */
export const LOT_DAY_ROWS: readonly (readonly [LotDay, string])[] = [
  ['mon', 'Monday'], ['tue', 'Tuesday'], ['wed', 'Wednesday'], ['thu', 'Thursday'], ['fri', 'Friday'], ['sat', 'Saturday'], ['sun', 'Sunday'],
];
const LOTS: readonly (number | null)[] = [null, 1, 2, 3, 4, 5];
const choicesWith = (v: number | null) => (LOTS.includes(v) ? LOTS : [...LOTS, v]);
export const lotsWord = (n: number) => `${n} lot${n === 1 ? '' : 's'}`;
/** The strategies' own lots in words; an average of strategies that differ is not a lot size, so it is said as one. */
const ownWord = (own: number | null) => (own === null ? 'each strategy\'s own lots' : Number.isInteger(own) ? `each strategy's own lots (${own})` : `each strategy's own lots (${own.toFixed(1)} on average)`);
const same = (a: WeekdayLotsSetting, b: WeekdayLotsSetting) => a.on === b.on && LOT_DAY_ROWS.every(([d]) => a[d] === b[d]);
const nowWords = (r: WeekdayLotsReading) => `Now ${LOT_DAY_ROWS.find(([d]) => d === r.day)?.[1] ?? r.day}: ${r.lots === null ? ownWord(r.own) : lotsWord(r.lots)} a sale.`;
/** The most any day of the draft has against the strategies' own; null while none has more. */
export function mostTimes(s: WeekdayLotsSetting, own: number | null): number | null {
  const most = Math.max(0, ...LOT_DAY_ROWS.map(([d]) => s[d] ?? 0));
  return s.on && own !== null && own > 0 && most > own ? most / own : null;
}

export function WeekdayLotsCard({ several = false }: { several?: boolean }) {
  const { data, error, refresh } = usePoll(getWeekdayLots, 30_000, { enabled: !several });
  const kept = data?.setting ?? null;
  const [draft, setDraft] = useState<WeekdayLotsSetting | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => { if (kept && !draft) setDraft(kept); }, [kept]); // eslint-disable-line react-hooks/exhaustive-deps

  if (several) return <p className="m-0 text-[12px] text-muted-foreground">Weekday lots: set on each account&apos;s own tab.</p>;
  if (!data || !draft) return <p className="m-0 text-[12px] text-muted-foreground">{error ? `Weekday lots: ${error.message}` : 'Reading the weekday lots…'}</p>;

  const set = (patch: Partial<WeekdayLotsSetting>) => setDraft((d) => d && ({ ...d, ...patch }));
  const save = async () => {
    setBusy(true); setRefusal(null);
    try {
      const r = await saveWeekdayLots(draft);
      setDraft(r.setting);
      await refresh();
    } catch (e) {
      setRefusal((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const times = mostTimes(draft, data.reading?.own ?? null);

  return (
    <section aria-label="Weekday lots" className="grid min-w-0 gap-2">
      <Switch
        label="Weekday lots" checked={draft.on} onCheckedChange={(v) => set({ on: v })}
        description={draft.on ? 'A new signal sale takes the day\'s lots (IST) in place of each strategy\'s own. "Own" keeps the strategy\'s. Open trades and burst trades are not touched.' : 'Off: every day sells each strategy\'s own lots.'}
      />
      {draft.on && (
        <div className="grid gap-1.5">
          {LOT_DAY_ROWS.map(([d, name]) => (
            <Chips<number | null> key={d} label={name} value={draft[d]} choices={choicesWith(draft[d])} word={(c) => (c === null ? 'Own' : String(c))} onPick={(c) => set({ [d]: c })} />
          ))}
        </div>
      )}
      {times !== null && (
        <p aria-label="Weekday lots margin" className="m-0 text-[12px] text-[var(--warn)]">
          On its biggest day a sale takes about {Number(times.toFixed(1))}× the margin, and wins or loses about {Number(times.toFixed(1))}× as much. The caps count trades, not lots; a sale the wallet cannot cover is refused.
        </p>
      )}
      {data.reading && <p aria-label="Weekday lots now" className="m-0 text-[12px] text-muted-foreground">{nowWords(data.reading)}</p>}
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
