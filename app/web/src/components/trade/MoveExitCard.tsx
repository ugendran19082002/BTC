import { useEffect, useState } from 'react';
import { getMoveExit, saveMoveExit, type MoveExitSetting, type MoveOiSkip, type MoveSession, type MoveSlow } from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

/**
 * The BTC-move exit of the account shown (owner, 22 Nov 2026: "build panu best practice"): a sale whose strike is near
 * BTC is bought back when BTC runs against it -- a call as BTC rises, a put as it falls -- before its option stop. Off by
 * default. The numbers are chosen in a tap each and kept with Save, as the session limit's are.
 *
 * The study behind the numbers offered (docs/research/2026-11-22-sl-jump-study.md): 0.8% in 10 minutes, strikes within
 * 1.5% of BTC -- +₹17.9k over 30 days, loss days 3 → 1; or 1.0% in 15 minutes for the more cautious, no day worse.
 */

const MOVES = [0.6, 0.8, 1.0];
const WINDOWS = [10, 15];
const NEARS = [1.0, 1.5, 2.0];
/**
 * The hours watched (22 Nov 2026, the 45-day study §12): from 09:00 earned the most with no day worse than now (+₹18.9k);
 * from 12:00 the cautious one (+₹14.9k, none worse); all day caught one more morning run and two false alarms.
 */
const FROMS: (string | null)[] = [null, '09:00', '12:00', '13:00'];
const TOS: (string | null)[] = [null, '16:30'];
/** The setting with its hours always said (null for none), so a kept setting from before them compares as unchanged. */
const norm = (x: MoveExitSetting): MoveExitSetting => ({
  on: x.on, pct: x.pct, minutes: x.minutes, nearPct: x.nearPct, from: x.from ?? null, to: x.to ?? null,
  ...(x.sessions && x.sessions.length ? { sessions: x.sessions.map((r) => ({ from: r.from, to: r.to ?? null, pct: r.pct, minutes: r.minutes, nearPct: r.nearPct })) } : {}),
  ...(x.oiSkip ? { oiSkip: { on: x.oiSkip.on, pct: x.oiSkip.pct, minutes: x.oiSkip.minutes } } : {}),
  ...(x.slow ? { slow: { on: x.slow.on, pct: x.slow.pct, minutes: x.slow.minutes, nearPct: x.slow.nearPct, from: x.slow.from ?? null, to: x.slow.to ?? null, minute: !!x.slow.minute } } : {}),
});
/*
 * The OI check and the slow exit (owner, 14 Dec 2026: "fake move ku exit adika kudathu"; the 13 Oct - 13 Dec replay):
 * the fast exit's hits let go while the perp's OI is rising into the move (+₹2.2k, ₹0.9k less loss); a slower test beside
 * it, 1.5% in 90 min, strikes within 1.7%, from 09:00 (+₹5.3k, ₹8.7k less loss, worst day −6.0k → −5.1k). Off until set.
 */
export const OI_SKIP_OFFER: MoveOiSkip = { on: true, pct: 0, minutes: 30 };
export const SLOW_OFFER: MoveSlow = { on: true, pct: 1.5, minutes: 90, nearPct: 1.7, from: '09:00', to: null, minute: true };
/**
 * What the slow exit judges BTC on (14 Dec 2026: one stray print fired it on Medium alone): the finished minute's average --
 * every account alike, as the replay reads it -- or the last print.
 */
const SLOW_PRICES = [true, false] as const;
const OI_PCTS = [0, 0.5, 1];
const OI_MINUTES = [30, 60];
const SLOW_MOVES = [1.2, 1.5, 2.0];
const SLOW_WINDOWS = [60, 90, 120];
const SLOW_NEARS = [1.5, 1.7, 2.0];
const SLOW_FROMS: (string | null)[] = [null, '09:00', '12:00'];
const SLOW_TOS: (string | null)[] = [null, '15:00'];
const same = (a: MoveExitSetting, b: MoveExitSetting) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));
/** "From 12:00 to the 17:30 expiry" / "All day": the hours watched, in words. */
const hoursWords = (x: MoveExitSetting) => (!x.from && !x.to ? 'All day' : `From ${x.from ?? 'the day\'s start'} to ${x.to ?? 'the 17:30 expiry'}`);

/**
 * Any number in the server's range, not only the chips (owner, 27 Nov 2026: "add custom, 0.7%"): a "Custom" chip opens a
 * small box; a figure in range is taken on Enter or leaving the box, one out of range is said and not taken. The limits
 * are the server's (`trading/move-exit.ts`), so nothing typed here is refused on Save.
 */
type Custom = { min: number; max: number; whole?: boolean; unit: string };
export const MOVE_CUSTOM = {
  pct: { min: 0.2, max: 5, unit: '%' },
  minutes: { min: 1, max: 60, whole: true, unit: 'min' },
  nearPct: { min: 0.2, max: 10, unit: '%' },
  oiPct: { min: 0, max: 10, unit: '%' },
  oiMinutes: { min: 5, max: 120, whole: true, unit: 'min' },
  slowMinutes: { min: 10, max: 180, whole: true, unit: 'min' },
} as const satisfies Record<string, Custom>;
/** Why a typed figure cannot be taken, or null with the number it reads as. */
export function customProblem(text: string, c: Custom): { why: string } | { n: number } {
  const t = text.trim();
  const n = t === '' ? Number.NaN : Number(t);
  const ok = Number.isFinite(n) && n >= c.min && n <= c.max && (!c.whole || Number.isInteger(n))
    && (c.whole || Math.round(n * 100) === n * 100);
  return ok ? { n } : { why: `${c.whole ? 'A whole number' : 'A number'} from ${c.min} to ${c.max} ${c.unit}${c.whole ? '' : ', up to two decimals'}.` };
}

export function Chips<T extends number | string | null>({ label, value, choices, word, onPick, custom }: {
  label: string; value: T; choices: readonly T[]; word: (c: T) => string; onPick: (c: T) => void;
  /** Numbers only: a "Custom" chip for any figure in this range. */
  custom?: Custom;
}) {
  const isCustom = custom !== undefined && !choices.includes(value);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(String(value ?? ''));
  const [why, setWhy] = useState<string | null>(null);
  useEffect(() => { setText(String(value ?? '')); }, [value]);
  const take = () => {
    if (!custom) return;
    const r = customProblem(text, custom);
    if ('why' in r) { setWhy(r.why); return; }
    setWhy(null); setOpen(false); onPick(r.n as T);
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="min-w-[96px] text-[13px]">{label}</span>
      <div role="group" aria-label={label} className="flex flex-wrap overflow-hidden rounded-md border border-solid border-border">
        {choices.map((c) => (
          <button
            key={String(c)} type="button" aria-pressed={value === c} onClick={() => { setOpen(false); setWhy(null); onPick(c); }}
            className={cn('h-9 min-w-[52px] border-0 px-2 font-[inherit] text-[13px]', value === c ? 'bg-[var(--accent-fill)] font-semibold text-[var(--accent-ink)]' : 'bg-transparent text-muted-foreground')}
          >
            {word(c)}
          </button>
        ))}
        {custom && (
          <button
            type="button" aria-pressed={isCustom} onClick={() => { setOpen(true); setWhy(null); }}
            className={cn('h-9 min-w-[64px] border-0 px-2 font-[inherit] text-[13px]', isCustom ? 'bg-[var(--accent-fill)] font-semibold text-[var(--accent-ink)]' : 'bg-transparent text-muted-foreground')}
          >
            {isCustom ? `Custom · ${word(value)}` : 'Custom'}
          </button>
        )}
      </div>
      {custom && open && (
        <span className="flex items-center gap-1.5">
          <input
            aria-label={`${label}, custom`} inputMode="decimal" value={text} autoFocus
            onChange={(e) => setText(e.target.value.replace(/[^0-9.]/g, '').slice(0, 5))}
            onBlur={take}
            onKeyDown={(e) => { if (e.key === 'Enter') take(); if (e.key === 'Escape') { setOpen(false); setWhy(null); setText(String(value ?? '')); } }}
            className="m-0 h-9 w-[4.5rem] rounded-md border border-solid border-border bg-[var(--bg)] px-2 text-center font-[inherit] text-[13px] tabular-nums text-foreground"
          />
          <span className="text-[12px] text-muted-foreground">{custom.unit}</span>
        </span>
      )}
      {why && <span role="alert" className="basis-full text-[12px] text-[var(--down)]">{why}</span>}
    </div>
  );
}

/*
 * Its numbers by time (owner, 30 Nov 2026: "1.3 morning until 12 pm, after 1.5 afternoon -- btc move exit %"): rows of
 * from / until / move / window / near, as the server keeps them (`trading/move-exit.ts` `sessions`). The desk's day runs
 * 17:30 to the 17:30 expiry; an empty until is the expiry.
 */
type RowText = { from: string; to: string; pct: string; minutes: string; nearPct: string };
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY_OPEN = 17 * 60 + 30;
const minOf = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const hhmmOf = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
/** Minutes into the desk's day (17:30 = 0); an empty until is the expiry, 1440. */
const inDay = (t: string) => (minOf(t) - DAY_OPEN + 1440) % 1440;
const endOf = (t: string) => (t ? inDay(t) || 1440 : 1440);
const rowsText = (rs: readonly MoveSession[]): RowText[] => rs.map((r) => ({ from: r.from, to: r.to ?? '', pct: String(r.pct), minutes: String(r.minutes), nearPct: String(r.nearPct) }));
/** Why the rows cannot be kept, in words; null when they can. The server checks the same and has the last word. */
export function moveRowsProblem(rows: readonly RowText[]): string | null {
  if (rows.length > 6) return 'At most 6 rows by time.';
  for (const [i, r] of rows.entries()) {
    const at = `Row ${i + 1}`;
    if (!HHMM.test(r.from)) return `${at}: give a from time.`;
    if (r.to && !HHMM.test(r.to)) return `${at}: until is a time, or empty for the 17:30 expiry.`;
    if (inDay(r.from) >= endOf(r.to)) return `${at}: from must come before until.`;
    for (const [k, c] of [['pct', MOVE_CUSTOM.pct], ['minutes', MOVE_CUSTOM.minutes], ['nearPct', MOVE_CUSTOM.nearPct]] as const) {
      const p = customProblem(r[k], c);
      if ('why' in p) return `${at}: ${k === 'pct' ? 'BTC move' : k === 'minutes' ? 'within' : 'strikes near'} -- ${p.why}`;
    }
  }
  const s = [...rows].sort((a, b) => inDay(a.from) - inDay(b.from));
  for (let i = 1; i < s.length; i++) {
    if (inDay(s[i]!.from) < endOf(s[i - 1]!.to)) return `${s[i - 1]!.from} – ${s[i - 1]!.to || '17:30'} and ${s[i]!.from} – ${s[i]!.to || '17:30'} overlap.`;
  }
  return null;
}
const rowsOf = (rows: readonly RowText[]): MoveSession[] => [...rows].sort((a, b) => inDay(a.from) - inDay(b.from))
  .map((r) => ({ from: r.from, to: r.to || null, pct: Number(r.pct), minutes: Number(r.minutes), nearPct: Number(r.nearPct) }));
/** "07:00–12:00 0.7% / 10 min / 1.3% · 12:00–17:30 0.7% / 10 min / 1.5%": the rows in words. */
const rowsWords = (rs: readonly MoveSession[]) => rs.map((r) => `${r.from}–${r.to ?? '17:30'} ${r.pct}% / ${r.minutes} min / ${r.nearPct}%`).join(' · ');

function MoveRows({ rows, onChange }: { rows: RowText[]; onChange: (rows: RowText[]) => void }) {
  const set = (i: number, k: keyof RowText, v: string) => onChange(rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const num = (v: string) => v.replace(/[^0-9.]/g, '').slice(0, 5);
  // A row added splits the last one at its middle, on the half hour: the day stays covered, each half with the same numbers.
  const add = () => {
    const s = [...rows].sort((a, b) => inDay(a.from) - inDay(b.from));
    const last = s[s.length - 1];
    if (!last || !HHMM.test(last.from) || (last.to && !HHMM.test(last.to))) { onChange([...s, { from: '', to: '', pct: '0.7', minutes: '10', nearPct: '1.5' }]); return; }
    const a = inDay(last.from), b = endOf(last.to);
    let mid = Math.round((a + b) / 2 / 30) * 30;
    if (mid <= a || mid >= b) mid = Math.floor((a + b) / 2);
    const at = hhmmOf(mid + DAY_OPEN);
    onChange([...s.slice(0, -1), { ...last, to: at }, { ...last, from: at }]);
  };
  const input = 'm-0 h-9 w-full min-w-0 rounded-md border border-solid border-border bg-[var(--bg)] px-1.5 font-[inherit] text-[13px] tabular-nums text-foreground';
  // A phone is too narrow for one line of six (9 Dec 2026, owner: the page ran off the side): there each row is two lines --
  // from, until and remove, then the three numbers -- and one line again from `sm` up. The time fields cannot shrink
  // under ~110 px on Android, so the columns are minmax(0, ...) and the fields fill them.
  const grid = 'grid grid-cols-[repeat(6,minmax(0,1fr))_2rem] gap-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_3.6rem_3.2rem_3.6rem_2rem]';
  const time = 'col-span-3 sm:col-span-1', figure = 'col-span-2 sm:col-span-1', last = 'col-start-7 row-start-1 sm:col-start-auto sm:row-start-auto';
  return (
    <div role="table" aria-label="BTC-move exit by time" className="grid min-w-0 gap-1">
      <div role="row" className={cn(grid, 'text-[11.5px] text-muted-foreground')}>
        <span role="columnheader" className={time}>From</span><span role="columnheader" className={time}>Until</span>
        <span role="columnheader" className={figure}>Move %</span>
        <span role="columnheader" className={figure}>Min</span><span role="columnheader" className={figure}>Near %</span><span className={last} />
      </div>
      {rows.map((r, i) => (
        <div role="row" key={i} className={cn(grid, 'items-center')}>
          <input type="time" step={60} aria-label={`Row ${i + 1} from`} value={r.from} onChange={(e) => set(i, 'from', e.target.value)} className={cn(input, time)} />
          <input type="time" step={60} aria-label={`Row ${i + 1} until`} value={r.to} onChange={(e) => set(i, 'to', e.target.value)} className={cn(input, time)} title="Empty: the 17:30 expiry" />
          <input aria-label={`Row ${i + 1} BTC move, per cent`} inputMode="decimal" value={r.pct} onChange={(e) => set(i, 'pct', num(e.target.value))} className={cn(input, figure, 'text-right')} />
          <input aria-label={`Row ${i + 1} within, minutes`} inputMode="numeric" value={r.minutes} onChange={(e) => set(i, 'minutes', e.target.value.replace(/[^0-9]/g, '').slice(0, 2))} className={cn(input, figure, 'text-right')} />
          <input aria-label={`Row ${i + 1} strikes near, per cent`} inputMode="decimal" value={r.nearPct} onChange={(e) => set(i, 'nearPct', num(e.target.value))} className={cn(input, figure, 'text-right')} />
          <button
            type="button" aria-label={`Remove row ${i + 1}`} disabled={rows.length <= 1} onClick={() => onChange(rows.filter((_, j) => j !== i))}
            className={cn('m-0 h-9 appearance-none rounded-md border border-solid border-border bg-transparent p-0 font-[inherit] text-[13px] text-muted-foreground disabled:opacity-40', last)}
          >
            ×
          </button>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={rows.length >= 6} onClick={add}
                className="m-0 h-8 appearance-none rounded-md border border-dashed border-border bg-transparent px-2.5 font-[inherit] text-[12.5px] text-foreground disabled:opacity-50">
          + Add row
        </button>
        <span className="text-[11.5px] text-muted-foreground">Until empty = the 17:30 expiry. A time no row covers is not watched.</span>
      </div>
    </div>
  );
}

/** The OI check and the slow exit (14 Dec 2026), under the move exit's own numbers: each a switch, its numbers a tap each. */
function MoveExtras({ draft, set }: { draft: MoveExitSetting; set: (patch: Partial<MoveExitSetting>) => void }) {
  const oi = draft.oiSkip ?? null, slow = draft.slow ?? null;
  const setOi = (patch: Partial<MoveOiSkip>) => set({ oiSkip: { ...(oi ?? OI_SKIP_OFFER), ...patch } });
  const setSlow = (patch: Partial<MoveSlow>) => set({ slow: { ...(slow ?? SLOW_OFFER), ...patch } });
  return (
    <div className="mt-1 grid gap-1.5 border-0 border-t border-solid border-border pt-2">
      <Switch
        label="Skip when OI is rising" checked={!!oi?.on} onCheckedChange={(v) => setOi({ on: v })}
        description={oi?.on
          ? `The move exit above is let go while the perp's open interest has risen more than ${oi.pct}% in ${oi.minutes} min -- new positions piling into the move, which mostly runs back. The sale keeps its own stop. The slow exit is not held back.`
          : 'Off: every move-exit hit buys back.'}
      />
      {oi?.on && (
        <>
          <Chips label="OI rise over" value={oi.pct} choices={OI_PCTS} word={(c) => `${c}%`} onPick={(c) => setOi({ pct: c })} custom={MOVE_CUSTOM.oiPct} />
          <Chips label="OI over" value={oi.minutes} choices={OI_MINUTES} word={(c) => `${c} min`} onPick={(c) => setOi({ minutes: c })} custom={MOVE_CUSTOM.oiMinutes} />
        </>
      )}
      <Switch
        label="Slow exit" checked={!!slow?.on} onCheckedChange={(v) => setSlow({ on: v })}
        description={slow?.on
          ? `${hoursWords({ ...draft, from: slow.from ?? null, to: slow.to ?? null })}: when BTC moves ${slow.pct}% against a sale within ${slow.minutes} min, the sales with a strike within ${slow.nearPct}% of BTC are bought back too -- the slow runs the fast exit misses. ${slow.minute ? 'BTC is read as each finished minute\'s average, so one stray trade cannot fire it.' : 'BTC is read as the last trade.'}`
          : 'Off: only the move exit above.'}
      />
      {slow?.on && (
        <>
          <Chips label="Slow: BTC move" value={slow.pct} choices={SLOW_MOVES} word={(c) => `${c}%`} onPick={(c) => setSlow({ pct: c })} custom={MOVE_CUSTOM.pct} />
          <Chips label="Slow: within" value={slow.minutes} choices={SLOW_WINDOWS} word={(c) => `${c} min`} onPick={(c) => setSlow({ minutes: c })} custom={MOVE_CUSTOM.slowMinutes} />
          <Chips label="Slow: strikes near" value={slow.nearPct} choices={SLOW_NEARS} word={(c) => `${c}%`} onPick={(c) => setSlow({ nearPct: c })} custom={MOVE_CUSTOM.nearPct} />
          <Chips label="Slow: from" value={slow.from ?? null} choices={SLOW_FROMS} word={(c) => c ?? 'All day'} onPick={(c) => setSlow({ from: c })} />
          <Chips label="Slow: until" value={slow.to ?? null} choices={SLOW_TOS} word={(c) => c ?? 'Expiry 17:30'} onPick={(c) => setSlow({ to: c })} />
          <Chips<string> label="Slow: BTC price" value={slow.minute ? 'minute' : 'print'} choices={SLOW_PRICES.map((m) => (m ? 'minute' : 'print'))} word={(c) => (c === 'minute' ? '1-min average' : 'Last trade')} onPick={(c) => setSlow({ minute: c === 'minute' })} />
        </>
      )}
    </div>
  );
}

export function MoveExitCard({ several = false }: { several?: boolean }) {
  const { data, error, refresh } = usePoll(getMoveExit, 30_000, { enabled: !several });
  const kept = data?.setting ?? null;
  const [draft, setDraft] = useState<MoveExitSetting | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  // The rows by time as typed (null: none -- the one set of numbers above).
  const [rows, setRows] = useState<RowText[] | null>(null);
  useEffect(() => {
    if (kept && !draft) { setDraft(kept); setRows(kept.sessions && kept.sessions.length ? rowsText(kept.sessions) : null); }
  }, [kept]); // eslint-disable-line react-hooks/exhaustive-deps

  if (several) return <p className="m-0 text-[12px] text-muted-foreground">BTC-move exit: set on each account&apos;s own tab.</p>;
  if (!data || !draft) return <p className="m-0 text-[12px] text-muted-foreground">{error ? `BTC-move exit: ${error.message}` : 'Reading the BTC-move exit…'}</p>;

  const rowsProblem = rows ? moveRowsProblem(rows) : null;
  const want: MoveExitSetting = rows && !rowsProblem ? { ...draft, sessions: rowsOf(rows) } : { ...draft, sessions: undefined };
  const changed = rows ? JSON.stringify(rows) !== JSON.stringify(rowsText(data.setting.sessions ?? [])) || !same({ ...draft, sessions: undefined }, { ...data.setting, sessions: undefined }) : !same(want, data.setting);
  const set = (patch: Partial<MoveExitSetting>) => setDraft((d) => d && ({ ...d, ...patch }));
  // By time switched on: two rows from the numbers in force, 07:00-12:00 and 12:00 to the expiry, to be changed from there.
  const byTime = (v: boolean) => setRows(v
    ? rowsText([{ from: '07:00', to: '12:00', pct: draft.pct, minutes: draft.minutes, nearPct: draft.nearPct }, { from: '12:00', to: null, pct: draft.pct, minutes: draft.minutes, nearPct: draft.nearPct }])
    : null);
  const save = async () => {
    if (rowsProblem) return;
    setBusy(true); setRefusal(null);
    try {
      const r = await saveMoveExit(want);
      setDraft(r.setting);
      setRows(r.setting.sessions && r.setting.sessions.length ? rowsText(r.setting.sessions) : null);
      await refresh();
    } catch (e) {
      setRefusal((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="BTC-move exit" className="grid min-w-0 gap-2">
      <Switch
        label="BTC-move exit" checked={draft.on} onCheckedChange={(v) => set({ on: v })}
        description={!draft.on
          ? 'Off: sales are left to their own stops and targets.'
          : rows && !rowsProblem
            ? `By time: ${rowsWords(rowsOf(rows))}. In each, when BTC moves that much against a sale within those minutes (a call as BTC rises, a put as it falls), the sales with a strike that near BTC are bought back at once, worst first. A time no row covers is not watched.`
            : `${hoursWords(draft)}: when BTC moves ${draft.pct}% against a sale within ${draft.minutes} min (a call as BTC rises, a put as it falls), the sales with a strike within ${draft.nearPct}% of BTC are bought back at once, worst first. Sales further out keep their own stops and targets.`}
      />
      {draft.on && (
        <div className="grid gap-1.5">
          <label className="flex items-center gap-2 text-[13px]">
            <input type="checkbox" checked={rows !== null} onChange={(e) => byTime(e.target.checked)} />
            Different numbers by time
          </label>
          {rows ? (
            <MoveRows rows={rows} onChange={setRows} />
          ) : (
            <>
              <Chips label="BTC move" value={draft.pct} choices={MOVES} word={(c) => `${c}%`} onPick={(c) => set({ pct: c })} custom={MOVE_CUSTOM.pct} />
              <Chips label="Within" value={draft.minutes} choices={WINDOWS} word={(c) => `${c} min`} onPick={(c) => set({ minutes: c })} custom={MOVE_CUSTOM.minutes} />
              <Chips label="Strikes near" value={draft.nearPct} choices={NEARS} word={(c) => `${c}%`} onPick={(c) => set({ nearPct: c })} custom={MOVE_CUSTOM.nearPct} />
              <Chips label="From" value={draft.from ?? null} choices={FROMS} word={(c) => c ?? 'All day'} onPick={(c) => set({ from: c })} />
              <Chips label="Until" value={draft.to ?? null} choices={TOS} word={(c) => c ?? 'Expiry 17:30'} onPick={(c) => set({ to: c })} />
            </>
          )}
          <MoveExtras draft={draft} set={set} />
        </div>
      )}
      {rowsProblem && <p role="alert" className="m-0 text-[12px] text-[var(--down)]">{rowsProblem}</p>}
      {refusal && <p role="alert" className="m-0 text-[12px] text-[var(--down)]">{refusal}</p>}
      {changed && (
        <div className="grid grid-cols-2 gap-2">
          <button type="button" disabled={busy || rowsProblem !== null} onClick={() => void save()} className="h-10 rounded-md border-0 bg-foreground font-[inherit] text-[14px] font-semibold text-background disabled:opacity-40">
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button type="button" onClick={() => { setDraft(data.setting); setRows(data.setting.sessions && data.setting.sessions.length ? rowsText(data.setting.sessions) : null); setRefusal(null); }} className="h-10 rounded-md border border-solid border-border bg-transparent font-[inherit] text-[14px] text-foreground">
            Cancel
          </button>
        </div>
      )}
    </section>
  );
}
