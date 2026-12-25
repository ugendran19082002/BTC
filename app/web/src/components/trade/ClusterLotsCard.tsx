import { useEffect, useState } from 'react';
import { getClusterLots, saveClusterLots, type ClusterLotsSetting } from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';
import { Switch } from '@/components/ui/switch';
import { Chips } from '@/components/trade/MoveExitCard';
import { LOT_DAY_ROWS, lotsWord } from '@/components/trade/WeekdayLotsCard';
import { segGroup, segItem } from '@/components/ui/segment';
import type { LotDay } from '@/api/desk';

/**
 * The sell burst lots of the account shown (owner, 21 Dec 2026: "A: 11+ sales in 2 min, before 13:00 -- sell burst build"):
 * a sale that comes in a burst of the account's same-side sales takes more lots, where the free margin holds them. Off by
 * default; kept with Save. The tested rule and its result are said on the card. `days` ("days select"): the weekdays it
 * works on, any of the seven but never none.
 */
const COUNTS = [5, 8, 11, 15, 20] as const;
const MINUTES = [1, 2, 3, 5] as const;
const LOTS = [2, 3] as const;
const UNTIL = ['11:00', '12:00', '13:00', '14:00'] as const;
/**
 * The afternoon window (owner, 22 Dec 2026: "afternoon ku high and medium venum"): tested 14:00 to 16:15 at the morning's
 * count. Its own count, minutes and lots ("morning vera afternoon vera"): switched on, it starts at the morning's.
 */
const PM_FROM = ['13:00', '14:00', '15:00'] as const;
const PM_UNTIL = ['15:00', '16:00', '16:15'] as const;
const PM_TESTED = { from: '14:00', until: '16:15' } as const;
/**
 * The strong burst (owner, 25 Dec 2026: "yes build version A"): a morning burst sale gets more lots again when the side
 * also had this many sales in these minutes -- big and fast at once. Switched on, it starts at the tested 11 in 2 min at
 * one lot more than the morning's.
 */
const STRONG_LOTS = [3, 4, 5] as const;
const STRONG_TESTED = { count: 11, minutes: 2 } as const;
/** "Custom" (owner, 22 Dec 2026: "custom add"): any figure the server keeps (strategy/cluster-lots.ts limits). */
export const BURST_CUSTOM = {
  count: { min: 2, max: 200, whole: true, unit: 'sales' },
  minutes: { min: 1, max: 30, whole: true, unit: 'min' },
  lots: { min: 2, max: 10, whole: true, unit: 'lots' },
} as const;
const withOwn = <T,>(xs: readonly T[], v: T) => (xs.includes(v) ? xs : [...xs, v]);
const WEEK: readonly LotDay[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const WEEKDAYS: readonly LotDay[] = ['mon', 'tue', 'wed', 'thu', 'fri'];
const inWeekOrder = (days: readonly LotDay[]) => WEEK.filter((d) => days.includes(d));
const sameDays = (a: readonly LotDay[], b: readonly LotDay[]) => a.length === b.length && a.every((d) => b.includes(d));
/** The days in words: "every day", "Monday to Friday", "Saturday and Sunday", or the short names. */
export function daysWord(days: readonly LotDay[]): string {
  if (sameDays(days, WEEK)) return 'every day';
  if (sameDays(days, WEEKDAYS)) return 'Monday to Friday';
  if (sameDays(days, ['sat', 'sun'])) return 'Saturday and Sunday';
  const names = LOT_DAY_ROWS.filter(([d]) => days.includes(d)).map(([, n]) => n);
  return names.length === 1 ? `${names[0]} only` : names.map((n) => n.slice(0, 3)).join(', ');
}
const same = (a: ClusterLotsSetting, b: ClusterLotsSetting) => a.on === b.on && a.count === b.count && a.minutes === b.minutes && a.lots === b.lots && a.until === b.until && sameDays(a.days, b.days) && JSON.stringify(a.pm ?? null) === JSON.stringify(b.pm ?? null) && JSON.stringify(a.strong ?? null) === JSON.stringify(b.strong ?? null);
const TESTED = { count: 11, minutes: 2, lots: 2, until: '13:00' };
const isTested = (s: ClusterLotsSetting) => s.count === TESTED.count && s.minutes === TESTED.minutes && s.lots === TESTED.lots && s.until === TESTED.until && sameDays(s.days, WEEK);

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
  /** A day on or off; the last day left cannot be taken off. */
  const flip = (day: LotDay) => {
    const has = draft.days.includes(day);
    if (has && draft.days.length === 1) return;
    set({ days: inWeekOrder(has ? draft.days.filter((d) => d !== day) : [...draft.days, day]) });
  };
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
          ? `A sale that comes as the ${draft.count}th or later on the same side (CE or PE) within ${draft.minutes} min, before ${draft.until}, on ${daysWord(draft.days)}, is sold at ${lotsWord(draft.lots)}${draft.strong ? ` (at ${lotsWord(draft.strong.lots)} when ${draft.strong.count}+ of them came within ${draft.strong.minutes} min)` : ''}${draft.pm ? `; from ${draft.pm.from} to ${draft.pm.until}, the ${draft.pm.count}th or later within ${draft.pm.minutes} min at ${lotsWord(draft.pm.lots)}` : ''} -- only where the free margin holds the extra lots; else at its own. Strike, exits and caps stay the same.`
          : 'Off: every sale at its own lots, burst or not.'}
      />
      {draft.on && (
        <div className="grid gap-1.5">
          <Chips<number> label="Sales in a burst" value={draft.count} choices={COUNTS} word={(c) => `${c}+`} onPick={(count) => set({ count })} custom={BURST_CUSTOM.count} />
          <Chips<number> label="Within" value={draft.minutes} choices={MINUTES} word={(c) => `${c} min`} onPick={(minutes) => set({ minutes })} custom={BURST_CUSTOM.minutes} />
          <Chips<number> label="Lots in a burst" value={draft.lots} choices={LOTS} word={(c) => String(c)} onPick={(lots) => set({ lots })} custom={BURST_CUSTOM.lots} />
          <Chips<string> label="Until" value={draft.until} choices={withOwn(UNTIL, draft.until)} word={(c) => c} onPick={(until) => set({ until })} />
          <Switch
            label="Strong burst (morning)" checked={!!draft.strong} onCheckedChange={(v) => set({ strong: v ? { ...STRONG_TESTED, lots: Math.min(draft.lots + 1, BURST_CUSTOM.lots.max) } : null })}
            description={draft.strong ? `A morning burst sale with ${draft.strong.count}+ same-side sales within ${draft.strong.minutes} min as well goes at ${lotsWord(draft.strong.lots)}.` : `Off: every morning burst sale at ${lotsWord(draft.lots)}.`}
          />
          {draft.strong && (
            <>
              <Chips<number> label="Strong sales" value={draft.strong.count} choices={COUNTS} word={(c) => `${c}+`} onPick={(count) => set({ strong: { ...draft.strong!, count } })} custom={BURST_CUSTOM.count} />
              <Chips<number> label="Strong within" value={draft.strong.minutes} choices={MINUTES} word={(c) => `${c} min`} onPick={(minutes) => set({ strong: { ...draft.strong!, minutes } })} custom={BURST_CUSTOM.minutes} />
              <Chips<number> label="Strong lots" value={draft.strong.lots} choices={STRONG_LOTS} word={(c) => String(c)} onPick={(lots) => set({ strong: { ...draft.strong!, lots } })} custom={BURST_CUSTOM.lots} />
            </>
          )}
          <Switch
            label="Afternoon window" checked={!!draft.pm} onCheckedChange={(v) => set({ pm: v ? { ...PM_TESTED, count: draft.count, minutes: draft.minutes, lots: draft.lots } : null })}
            description={draft.pm ? `Also from ${draft.pm.from} to ${draft.pm.until}: ${draft.pm.count}+ sales within ${draft.pm.minutes} min at ${lotsWord(draft.pm.lots)}, apart from the morning's.` : `Off: no burst lots after ${draft.until}.`}
          />
          {draft.pm && (
            <>
              <Chips<string> label="From" value={draft.pm.from} choices={withOwn(PM_FROM, draft.pm.from)} word={(c) => c} onPick={(from) => set({ pm: { ...draft.pm!, from } })} />
              <Chips<string> label="To" value={draft.pm.until} choices={withOwn(PM_UNTIL, draft.pm.until)} word={(c) => c} onPick={(until) => set({ pm: { ...draft.pm!, until } })} />
              <Chips<number> label="Afternoon sales" value={draft.pm.count} choices={COUNTS} word={(c) => `${c}+`} onPick={(count) => set({ pm: { ...draft.pm!, count } })} custom={BURST_CUSTOM.count} />
              <Chips<number> label="Afternoon within" value={draft.pm.minutes} choices={MINUTES} word={(c) => `${c} min`} onPick={(minutes) => set({ pm: { ...draft.pm!, minutes } })} custom={BURST_CUSTOM.minutes} />
              <Chips<number> label="Afternoon lots" value={draft.pm.lots} choices={LOTS} word={(c) => String(c)} onPick={(lots) => set({ pm: { ...draft.pm!, lots } })} custom={BURST_CUSTOM.lots} />
            </>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-[96px] text-[13px]">Days</span>
            <div role="group" aria-label="Days" className={segGroup('md', 'flex-wrap')}>
              {LOT_DAY_ROWS.map(([d, name]) => (
                <button key={d} type="button" aria-label={name} aria-pressed={draft.days.includes(d)} onClick={() => flip(d)} className={segItem(draft.days.includes(d))}>
                  {name.slice(0, 3)}
                </button>
              ))}
            </div>
            <div role="group" aria-label="Quick days" className="flex gap-1.5">
              {([['Every day', WEEK], ['Mon–Fri', WEEKDAYS], ['Sat–Sun', ['sat', 'sun']]] as const).map(([word, days]) => (
                <button key={word} type="button" onClick={() => set({ days: inWeekOrder(days) })} className="h-7 rounded-md border border-solid border-border bg-transparent px-2 font-[inherit] text-[12px] text-foreground">
                  {word}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
      <p aria-label="Sell burst lots tested" className="m-0 text-[12px] text-muted-foreground">
        Tested (11+ in 2 min, 2 lots, until 13:00), 8–20 Dec, all accounts: +₹8,872 net, ₹3,636 more loss, worst day −₹3,341 → −₹2,994.
        {draft.on && !isTested(draft) && <b className="font-semibold text-[var(--warn)]"> These figures are not the tested ones.</b>}
        {' '}Strong burst 11+ in 2 min at 4 lots on top of 25+ in 15 min at 3 (13 Oct–24 Dec, all 4 accounts): +₹36,065 net, ₹2,558 more loss, worst day −₹2,532 → −₹2,496, 68 days better, none worse.
        {' '}Afternoon 14:00–16:15, same count (slow exit off, 13 Oct–22 Dec): High +₹887, Medium +₹911, no day worse; 13:00–14:00 lost on both.
      </p>
      {draft.on && (
        <p aria-label="Sell burst lots margin" className="m-0 text-[12px] text-[var(--warn)]">
          At its busiest moment an account holds about 25% more margin. Check the Calculator first.
        </p>
      )}
      {data.reading && data.setting.on && <p aria-label="Sell burst lots now" className="m-0 text-[12px] text-muted-foreground">Now: {data.reading.dayOn === false ? 'not one of its days' : data.reading.inHours ? 'within its hours' : 'outside its hours'}.</p>}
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
