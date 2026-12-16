import { useEffect, useState } from 'react';
import { getBurstBuy, saveBurstBuy, type BurstBuyRow, type BurstBuySetting, type BurstBuyView, type BurstLeg, type BurstTrail } from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';
import { Switch } from '@/components/ui/switch';
import { clock, signedInr, strike as strikeWords } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * The burst buy, one setting for the whole desk on its own menu (owner, 15 Dec 2026: "thaniya buy burst menu",
 * "acocunt wise vaikatha"; first asked: "Trigger 125 SL or move-exit hits on one side within 3 minutes
 * ... Strike 0.6 delta ... // ui backend db"; the exit rows: "1 row add ... total 12 split 3, 2 lot tgt 100%, 1 lot held
 * end no tgt"; the trail: "move point, trailing point, pt / %, every row"; live: "paper trade vena, live trade panunum").
 *
 * When the desk's sales on one side are being stopped out in a burst, that side is bought, split into exit rows: each its
 * own lots, target, stop, time held and trail -- a blank one is none. Paper: priced on the 10-second book and followed, no
 * order sent. Live: each row its own order on Delta. Off by default; every figure typed in; Save.
 * Every account the desk runs follows it, each buying the rows' lots; the buys of all of them are listed, by account.
 */
type Names = readonly { id: number; name: string }[];
type TrailUnit = BurstTrail['unit'];
/** `accounts`: the row's accounts; null: every account. */
type LegDraft = { lots: string; targetPct: string; stopPct: string; holdMin: string; move: string; by: string; unit: TrailUnit; accounts: number[] | null };
type Draft = Record<'hits' | 'windowMin' | 'rearmMin' | 'flowMax' | 'blowMax' | 'moveMax' | 'volMax' | 'delta' | 'lastEntry', string> & { on: boolean; mode: 'paper' | 'live'; alsoRule1?: boolean; legs: LegDraft[];
  /** The late trail: on, from (HH:MM), % under the best since then. Optional: a draft from before it reads as off. */
  late?: { on: boolean; at: string; pct: string };
  firstOnly?: boolean;
  /** Lots by time of day: on, and its bands (the last one's `until` blank: to the session's end). */
  size?: { on: boolean; bands: { until: string; pct: string }[] };
  /** The first buy, HH:MM; blank: from the session's start. Optional: a draft from before it reads as blank. */
  firstEntry?: string;
};
/** Lots by time as the replay found it (16 Dec 2026): 150% before 11:00, 100% to 14:00, 50% after. */
const SIZE_BANDS = [{ until: '11:00', pct: '150' }, { until: '14:00', pct: '100' }, { until: '', pct: '50' }];
const SIZE_BANDS_MAX = 4;
const str = (n: number | null) => (n === null ? '' : String(n));
const toLeg = (l: BurstLeg): LegDraft => ({
  lots: String(l.lots), targetPct: str(l.targetPct), stopPct: str(l.stopPct), holdMin: str(l.holdMin),
  move: str(l.trail?.move ?? null), by: str(l.trail?.by ?? null), unit: l.trail?.unit ?? 'pt', accounts: l.accounts?.length ? [...l.accounts] : null,
});
const toDraft = (s: BurstBuySetting): Draft => ({
  on: s.on, mode: s.mode, hits: String(s.hits), windowMin: String(s.windowMin), rearmMin: String(s.rearmMin), flowMax: str(s.flowMax), blowMax: str(s.blowMax ?? null), moveMax: str(s.moveMax ?? null), volMax: str(s.volMax ?? null),
  delta: String(s.delta), lastEntry: s.lastEntry, alsoRule1: s.alsoRule1 === true, legs: s.legs.map(toLeg),
  late: { on: !!s.lateTrail, at: s.lateTrail?.at ?? LATE_AT, pct: String(s.lateTrail?.pct ?? LATE_PCT) }, firstOnly: s.firstOnly === true,
  size: s.sizeByTime?.length ? { on: true, bands: s.sizeByTime.map((b) => ({ until: b.until ?? '', pct: String(b.pct) })) } : { on: false, bands: SIZE_BANDS },
  firstEntry: s.firstEntry ?? '',
});
/** The late trail as the replay found it best (16 Dec 2026): from 16:30, 30% under the best bid since. */
const LATE_AT = '16:30';
const LATE_PCT = 30;
const sameDraft = (a: Draft, b: Draft) => JSON.stringify(a) === JSON.stringify(b);
export const NEW_ROW: LegDraft = { lots: '4', targetPct: '100', stopPct: '50', holdMin: '', move: '', by: '', unit: 'pt', accounts: null };
const ROWS_MAX = 6;

/** The draft as a setting; null while a figure will not read (said in `why`). Blank: none (flow not checked, no target / stop / time / trail). */
export function fromDraft(d: Draft): { setting: BurstBuySetting | null; why: string | null } {
  const n = (v: string) => (v.trim() === '' ? NaN : Number(v));
  const whole = (v: string, lo: number, hi: number) => Number.isInteger(n(v)) && n(v) >= lo && n(v) <= hi;
  const within = (v: string, lo: number, hi: number) => Number.isFinite(n(v)) && n(v) >= lo && n(v) <= hi;
  const blank = (v: string) => v.trim() === '';
  if (!whole(d.hits, 10, 2_000)) return { setting: null, why: 'The hits are a whole number, 10 to 2,000.' };
  if (!whole(d.windowMin, 1, 30)) return { setting: null, why: 'The hits are counted over 1 to 30 whole minutes.' };
  if (!whole(d.rearmMin, 0, 600)) return { setting: null, why: 'Again on the same side after 0 to 600 whole minutes.' };
  if (!blank(d.flowMax) && !within(d.flowMax, 0, 100)) return { setting: null, why: 'The flow line is 0 to 100, or blank (not checked).' };
  if (!blank(d.blowMax) && !within(d.blowMax, 0, 10_000)) return { setting: null, why: 'The blown-up line is 0% to 10,000%, or blank (not checked).' };
  if (!blank(d.moveMax) && !within(d.moveMax, 0, 50)) return { setting: null, why: 'The 4-hour move line is 0% to 50%, or blank (not checked).' };
  if (!blank(d.volMax) && !within(d.volMax, 0.5, 100)) return { setting: null, why: 'The volume line is 0.5 to 100 times, or blank (not checked).' };
  if (!within(d.delta, 0.1, 0.95)) return { setting: null, why: 'The delta is 0.10 to 0.95.' };
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(d.lastEntry)) return { setting: null, why: 'The last buy is a time, HH:MM.' };
  const first = (d.firstEntry ?? '').trim();
  if (first) {
    // Counted from the session's start at 17:30, as the desk counts them.
    const rel = (hm: string) => (Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5)) - 1_050 + 1_440) % 1_440;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(first)) return { setting: null, why: 'The first buy is a time, HH:MM, or blank (from the session\'s start).' };
    if (rel(first) >= rel(d.lastEntry)) return { setting: null, why: 'The first buy comes before the last buy (the session runs 17:30 to 17:29).' };
  }
  if (d.late?.on) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(d.late.at) || d.late.at >= '17:29') return { setting: null, why: 'The late trail starts at a time before 17:29, HH:MM.' };
    if (!within(d.late.pct, 5, 95)) return { setting: null, why: 'The late trail is 5% to 95% under the best bid.' };
  }
  if (d.size?.on) {
    const b = d.size.bands;
    if (b.length < 1 || b.length > SIZE_BANDS_MAX) return { setting: null, why: `Lots by time: 1 to ${SIZE_BANDS_MAX} bands.` };
    for (const [i, x] of b.entries()) {
      if (!whole(x.pct, 0, 300)) return { setting: null, why: `Lots by time, band ${i + 1}: 0% to 300% of the rows' lots, whole.` };
      if (i < b.length - 1 && (!/^([01]\d|2[0-3]):[0-5]\d$/.test(x.until) || x.until >= '17:29' || (i > 0 && x.until <= b[i - 1]!.until))) {
        return { setting: null, why: `Lots by time, band ${i + 1}: a time before 17:29, after the band before it.` };
      }
    }
  }
  if (d.legs.length < 1 || d.legs.length > ROWS_MAX) return { setting: null, why: `1 to ${ROWS_MAX} exit rows.` };
  const legs: BurstLeg[] = [];
  for (const [i, l] of d.legs.entries()) {
    const row = `Row ${i + 1}: `;
    if (!whole(l.lots, 1, 500)) return { setting: null, why: `${row}the lots are a whole number, 1 to 500.` };
    if (!blank(l.targetPct) && !within(l.targetPct, 5, 2_000)) return { setting: null, why: `${row}the target is 5% to 2,000%, or blank (none).` };
    if (!blank(l.stopPct) && !within(l.stopPct, 5, 95)) return { setting: null, why: `${row}the stop is 5% to 95%, or blank (none).` };
    if (!blank(l.holdMin) && !whole(l.holdMin, 1, 1_440)) return { setting: null, why: `${row}held 1 to 1,440 whole minutes, or blank (to the end).` };
    const trailOn = !blank(l.move) || !blank(l.by);
    if (trailOn) {
      if (l.unit === 'peak') {
        // % from peak (16 Dec 2026): starts `move`% over the price bought, then `by`% under the best bid.
        if (!within(l.move, 1, 1_000) || !within(l.by, 1, 95)) return { setting: null, why: `${row}% from peak starts 1% to 1,000% over the price bought and stays 1% to 95% under the best bid, or both blank.` };
      } else {
      const [lo, hi] = l.unit === 'pct' ? [1, 1_000] : [0.1, 100_000];
      if (!within(l.move, lo, hi) || !within(l.by, lo, hi)) return { setting: null, why: `${row}the trail's move and step are ${l.unit === 'pct' ? '1% to 1,000%' : '0.1 to 100,000 points'}, or both blank.` };
      }
      if (blank(l.stopPct)) return { setting: null, why: `${row}a trail moves the stop: give the stop too.` };
    }
    legs.push({
      lots: n(l.lots), targetPct: blank(l.targetPct) ? null : n(l.targetPct), stopPct: blank(l.stopPct) ? null : n(l.stopPct),
      holdMin: blank(l.holdMin) ? null : n(l.holdMin), trail: trailOn ? { move: n(l.move), by: n(l.by), unit: l.unit } : null,
      ...(l.accounts?.length ? { accounts: [...l.accounts].sort((x, y) => x - y) } : {}),
    });
  }
  const total = legs.reduce((t, l) => t + l.lots, 0);
  if (total > 500) return { setting: null, why: `The rows' lots together are at most 500 (now ${total}).` };
  return {
    setting: {
      on: d.on, mode: d.mode, hits: n(d.hits), windowMin: n(d.windowMin), rearmMin: n(d.rearmMin), flowMax: blank(d.flowMax) ? null : n(d.flowMax),
      blowMax: blank(d.blowMax) ? null : n(d.blowMax), moveMax: blank(d.moveMax) ? null : n(d.moveMax), volMax: blank(d.volMax) ? null : n(d.volMax), ...(d.alsoRule1 ? { alsoRule1: true } : {}),
      ...(d.late?.on ? { lateTrail: { at: d.late.at, pct: n(d.late.pct) } } : {}), ...(d.firstOnly ? { firstOnly: true } : {}),
      ...(d.size?.on ? { sizeByTime: d.size.bands.map((b, i, all) => ({ until: i === all.length - 1 ? null : b.until, pct: n(b.pct) })) } : {}),
      delta: n(d.delta), legs, lastEntry: d.lastEntry, ...(first ? { firstEntry: first } : {}),
    },
    why: null,
  };
}

const unitWord = (u: TrailUnit, v: number) => (u === 'pt' ? `${v} pt` : `${v}%`);
/** A row's trail in words: a step trail, or % from peak. */
const trailWords = (t: BurstTrail) =>
  t.unit === 'peak' ? ` trailing ${t.by}% under the best from +${t.move}%` : ` trailing ${unitWord(t.unit, t.by)} per ${unitWord(t.unit, t.move)}`;
/** One row's exit in words; with the accounts' names, its accounts when it has its own. */
export const legWords = (l: BurstLeg, accounts: Names = []) => {
  const parts = [
    l.targetPct !== null ? `+${l.targetPct}%` : 'no target',
    l.stopPct !== null ? `−${l.stopPct}%${l.trail ? trailWords(l.trail) : ''}` : 'no stop',
    l.holdMin !== null ? `${l.holdMin} min` : 'to the end',
  ];
  const on = l.accounts?.length ? ` · on ${l.accounts.map((id) => accounts.find((a) => a.id === id)?.name ?? `#${id}`).join(', ')}` : '';
  return `${l.lots} lots: ${parts.join(', ')}${on}`;
};
export const burstBuyWords = (s: BurstBuySetting) => {
  const total = s.legs.reduce((t, l) => t + l.lots, 0);
  const own = s.legs.some((l) => l.accounts?.length);
  return `When ${s.hits} of the desk's sales on one side (all accounts together) are stopped out or BTC-move exited within ${s.windowMin} min${s.flowMax === null ? '' : ` and the flow is calm (under ${s.flowMax})`}${s.blowMax == null ? '' : ` and the side is not blown up (its 07:00 delta-0.14 strike up ${s.blowMax}% or less)`}${s.moveMax == null ? '' : ` and BTC has not already moved over ${s.moveMax}% toward the side in the last 4 hours`}${s.volMax == null ? '' : ` and the last 15 minutes' volume is not over ${s.volMax}× its 4-hour normal`}, ` +
    `buy that side on ${own ? 'each row\'s accounts' : 'every account'}: ${total} lots ${own ? 'in the rows' : 'each'} at delta ${s.delta}, at the offer${s.mode === 'live' ? ' — a real order on Delta' : ''}. ` +
    `Each row sold on its own at the first of its target, stop, time or the session's end. Same side again after ${s.rearmMin} min; ${s.firstEntry ? `no buy before ${s.firstEntry} or ` : 'no buy '}from ${s.lastEntry}.${s.alsoRule1 ? ' Also on bursts rule 1 has bought, on top of its buy.' : ''}` +
    `${s.lateTrail ? ` From ${s.lateTrail.at}, a row still held is sold ${s.lateTrail.pct}% under its best bid since then.` : ''}` +
    `${s.firstOnly ? ' Only the first burst a side in a session is bought.' : ''}` +
    `${s.sizeByTime?.length ? ` Lots by time: ${sizeWords(s.sizeByTime)}.` : ''}`;
};
/** Lots by time in words: "150% before 11:00, 100% before 14:00, 50% after". */
export const sizeWords = (b: { until: string | null; pct: number }[]) =>
  b.map((x, i) => (x.until === null ? `${x.pct}% ${i ? 'after' : 'always'}` : `${x.pct}% before ${x.until}`)).join(', ');

const EXIT_WORDS: Record<string, string> = { target: 'Target', stop: 'Stop', trail: 'Trailed stop', late: 'Late trail', time: 'Time held', end: 'Session end', desk: 'Closed on the desk' };
const DAYS = [[1, 'Today'], [7, '7 days'], [30, '30 days']] as const;
const input = 'm-0 h-9 w-full min-w-0 rounded-md border border-solid border-border bg-[var(--bg)] px-1.5 font-[inherit] text-[13px] tabular-nums text-foreground';

function Field({ label, name = label, hint, value, onChange, step, type = 'number', who = 'Burst buy' }: { label: string; name?: string; hint?: string; value: string; onChange: (v: string) => void; step?: number; type?: 'number' | 'time'; who?: string }) {
  return (
    <label className="grid min-w-0 gap-0.5 text-[11px] text-muted-foreground">
      <span>{label}</span>
      <input
        type={type} step={step ?? (type === 'time' ? 60 : 1)} inputMode={type === 'number' ? 'decimal' : undefined} aria-label={`${who} ${name.toLowerCase()}`}
        value={value} placeholder={hint} onChange={(e) => onChange(e.target.value)} className={input}
      />
    </label>
  );
}

/**
 * A row's accounts: All, or any of them (a click on a name adds or takes it off; none left is All again).
 */
function AccountPick({ row, value, accounts, onChange }: { row: number; value: number[] | null; accounts: Names; onChange: (v: number[] | null) => void }) {
  const chip = (on: boolean) => cn('h-7 rounded-full border border-solid px-2 font-[inherit] text-[11px] whitespace-nowrap', on ? 'border-foreground bg-foreground text-background' : 'border-border bg-transparent text-foreground');
  const flip = (id: number) => {
    const now = value ?? [];
    const next = now.includes(id) ? now.filter((x) => x !== id) : [...now, id].sort((x, y) => x - y);
    onChange(next.length ? next : null);
  };
  return (
    <div role="group" aria-label={`Row ${row} accounts`} className="flex flex-wrap gap-1">
      <button type="button" aria-pressed={value === null} onClick={() => onChange(null)} className={chip(value === null)}>All</button>
      {accounts.map((a) => (
        <button key={a.id} type="button" aria-pressed={value?.includes(a.id) ?? false} onClick={() => flip(a.id)} className={chip(value?.includes(a.id) ?? false)}>{a.name}</button>
      ))}
      {/* An account kept on the row that the desk no longer runs: shown, and can be taken off. */}
      {(value ?? []).filter((id) => !accounts.some((a) => a.id === id)).map((id) => (
        <button key={id} type="button" aria-pressed onClick={() => flip(id)} className={chip(true)}>#{id}</button>
      ))}
    </div>
  );
}

/** The exit rows: each its lots, target, stop, time held, trail (move and step, points or %) and accounts; a row added or taken off. */
function Rows({ legs, accounts, onChange }: { legs: LegDraft[]; accounts: Names; onChange: (legs: LegDraft[]) => void }) {
  const set = (i: number, patch: Partial<LegDraft>) => onChange(legs.map((l, k) => (k === i ? { ...l, ...patch } : l)));
  const total = legs.reduce((t, l) => t + (Number(l.lots) || 0), 0);
  // Each account's lots: the rows it is on (All, or chosen).
  const perAccount = accounts.map((a) => ({ name: a.name, lots: legs.filter((l) => !l.accounts || l.accounts.includes(a.id)).reduce((t, l) => t + (Number(l.lots) || 0), 0) }));
  const cell = 'px-1 py-1 text-left font-normal';
  const box = (i: number, k: Exclude<keyof LegDraft, 'unit' | 'accounts'>, label: string, hint: string, step = 1) => (
    <input
      type="number" inputMode="decimal" step={step} aria-label={`Row ${i + 1} ${label}`} placeholder={hint}
      value={legs[i]![k]} onChange={(e) => set(i, { [k]: e.target.value } as Partial<LegDraft>)} className={cn(input, 'h-8 min-w-[52px]')}
    />
  );
  return (
    <div className="grid gap-1">
      <div className="overflow-x-auto">
        <table aria-label="Burst buy exit rows" className="w-full border-collapse text-[12px]">
          <thead>
            <tr className="text-[11px] text-muted-foreground">
              <th className={cell}>Row</th><th className={cell}>Lots</th><th className={cell}>Target %</th><th className={cell}>Stop %</th><th className={cell}>Hold min</th>
              <th className={cell}>Trail in</th><th className={cell}>Move</th><th className={cell}>Trail SL by</th><th className={cell}>Accounts</th><th className={cell}><span className="sr-only">Remove</span></th>
            </tr>
          </thead>
          <tbody>
            {legs.map((l, i) => (
              <tr key={i}>
                <td className={cn(cell, 'tabular-nums text-muted-foreground')}>{i + 1}</td>
                <td className={cell}>{box(i, 'lots', 'lots', '')}</td>
                <td className={cell}>{box(i, 'targetPct', 'target %', 'none', 5)}</td>
                <td className={cell}>{box(i, 'stopPct', 'stop %', 'none', 5)}</td>
                <td className={cell}>{box(i, 'holdMin', 'hold min', 'to end')}</td>
                <td className={cell}>
                  <select aria-label={`Row ${i + 1} trail in`} value={l.unit} onChange={(e) => set(i, { unit: e.target.value as TrailUnit })} className={cn(input, 'h-8 w-auto')}>
                    <option value="pt">pt</option>
                    <option value="pct">%</option>
                    <option value="peak">% from peak</option>
                  </select>
                </td>
                <td className={cell}>{box(i, 'move', 'trail move', 'off', l.unit === 'pt' ? 1 : 5)}</td>
                <td className={cell}>{box(i, 'by', 'trail by', 'off', l.unit === 'pt' ? 1 : 5)}</td>
                <td className={cell}><AccountPick row={i + 1} value={l.accounts} accounts={accounts} onChange={(v) => set(i, { accounts: v })} /></td>
                <td className={cell}>
                  <button
                    type="button" aria-label={`Remove row ${i + 1}`} disabled={legs.length <= 1} onClick={() => onChange(legs.filter((_, k) => k !== i))}
                    className="h-8 w-8 rounded-md border border-solid border-border bg-transparent font-[inherit] text-[14px] text-foreground disabled:opacity-30"
                  >
                    ×
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex items-center gap-2 text-[12px]">
        <button
          type="button" disabled={legs.length >= ROWS_MAX} onClick={() => onChange([...legs, { ...NEW_ROW }])}
          className="h-8 rounded-md border border-solid border-border bg-transparent px-2.5 font-[inherit] text-[12px] text-foreground disabled:opacity-30"
        >
          + Add row
        </button>
        <span aria-label="Burst buy total lots" className="tabular-nums text-muted-foreground">
          Total {total} lots in {legs.length} row{legs.length === 1 ? '' : 's'}
          {perAccount.length > 0 && <> · each trigger: {perAccount.map((a) => `${a.name} ${a.lots}`).join(', ')}</>}
        </span>
      </div>
      <p className="m-0 text-[11px] text-muted-foreground">Blank: none. Trail: for every “move” the price goes up from the buy, the stop goes up by “trail SL by” (both in points or both in %). Accounts: All, or the ones chosen buy that row.</p>
    </div>
  );
}

function Now({ v }: { v: BurstBuyView }) {
  const s = v.setting, r = v.reading;
  const side = (k: 'CE' | 'PE') => `${k} ${r.hits[k]}/${s.hits}${r.lastTrigger[k] ? ` (last ${clock(r.lastTrigger[k])})` : ''}`;
  return (
    <p aria-label="Burst buy now" className="m-0 text-[12px] text-muted-foreground">
      {!r.watching ? 'Not watching on this process.' : `Hits in the last ${s.windowMin} min, all accounts together: ${side('CE')} · ${side('PE')}${s.on ? '' : ' · rule off'}`}
    </p>
  );
}

const money = (n: number | null | undefined) => <span className={cn('tabular-nums', n != null && n > 0 && 'text-[var(--up)]', n != null && n < 0 && 'text-[var(--down)]')}>{n == null ? '—' : signedInr(n)}</span>;

function Buys({ v, accounts }: { v: BurstBuyView; accounts: Names }) {
  const nameOf = (id: number) => accounts.find((a) => a.id === id)?.name ?? `#${id}`;
  const t = v.totals;
  if (!v.buys.length) return <p className="m-0 text-[12px] text-muted-foreground">No trigger {v.days === 1 ? 'today' : `in the last ${v.days} days`}.</p>;
  const cell = 'px-1.5 py-1 text-left font-normal';
  return (
    <div className="grid gap-1">
      <p aria-label="Burst buy totals" className="m-0 text-[12px] tabular-nums">
        {t.bought} bought ({t.rows} rows) · {t.closed} closed ({t.wins} won) · {t.open} open · {t.skipped} skipped · net {signedInr(t.net)}{t.open ? ` · open ${signedInr(t.openNet)} at the bid` : ''}
      </p>
      <div className="overflow-x-auto">
        <table aria-label="Burst buys" className="w-full border-collapse text-[12px]">
          <thead>
            <tr className="border-b border-solid border-border text-[11px] text-muted-foreground">
              <th className={cell}>Trigger</th><th className={cell}>Account</th><th className={cell}>Side</th><th className={cell}>Row</th><th className={cell}>Hits</th><th className={cell}>Flow</th><th className={cell} title="The side's 07:00 delta-0.14 strike, up since 07:00">07:00 Δ0.14</th><th className={cell} title="BTC's move toward the side over the 4 hours before the buy">BTC 4h</th><th className={cell} title="The last 15 minutes' volume per minute against the 4 hours before">Vol ×</th><th className={cell}>Strike</th>
              <th className={cell}>Lots</th><th className={cell}>Bought</th><th className={cell}>Stop now</th><th className={cell}>Sold</th><th className={cell}>Out by</th><th className={cn(cell, 'text-right')}>Net ₹</th>
            </tr>
          </thead>
          <tbody>
            {v.buys.map((b: BurstBuyRow) => (
              <tr key={b.id} className="border-b border-solid border-[var(--line-soft)] tabular-nums">
                <td className={cell}>
                  {clock(b.triggerAt)}
                  {v.days > 1 && <span className="text-muted-foreground"> {new Date(b.triggerAt + 19_800_000).toISOString().slice(5, 10)}</span>}
                  {b.mode === 'live' && <span className="ml-1 rounded bg-[var(--down)] px-1 text-[10px] font-semibold text-background">LIVE</span>}
                  {b.ruleNo === 2 && <span title="The second rule" className="ml-1 rounded border border-solid border-border px-1 text-[10px] font-semibold">R2</span>}
                </td>
                <td className={cell}>{nameOf(b.account)}</td>
                <td className={cell}>{b.side}</td>
                <td className={cell} title={b.rule ? legWords(b.rule, accounts) : undefined}>{b.leg !== null ? `${b.leg}/${b.legs ?? b.leg}` : '—'}</td>
                <td className={cell}>{b.hits}</td>
                <td className={cell}>{b.flow === null ? '—' : b.flow.toFixed(2)}</td>
                <td className={cell}>{b.blow == null ? '—' : `${b.blow > 0 ? '+' : ''}${b.blow.toFixed(0)}%`}</td>
                <td className={cell}>{b.move4h == null ? '—' : `${b.move4h > 0 ? '+' : ''}${b.move4h.toFixed(2)}%`}</td>
                <td className={cell}>{b.vol == null ? '—' : b.vol.toFixed(2)}</td>
                {b.status === 'skipped' ? (
                  <td className={cn(cell, 'text-muted-foreground')} colSpan={7}>Skipped: {b.skipWhy ?? '—'}</td>
                ) : (
                  <>
                    <td className={cell}>{b.strike === null ? '—' : strikeWords(b.strike)}{b.delta !== null && <span className="text-muted-foreground"> Δ{Math.abs(b.delta).toFixed(2)}</span>}</td>
                    <td className={cell}>{b.lots ?? '—'}</td>
                    <td className={cell}>{b.entry?.toFixed(1) ?? '—'} <span className="text-muted-foreground">{clock(b.entryAt)}</span></td>
                    <td className={cell}>{b.status === 'closed' || b.stopNow === null ? '—' : b.stopNow.toFixed(1)}</td>
                    <td className={cell}>{b.status === 'open' ? <span className="text-muted-foreground">bid {b.bidNow?.toFixed(1) ?? '—'}</span> : <>{b.exit?.toFixed(1) ?? '—'} <span className="text-muted-foreground">{clock(b.exitAt)}</span></>}</td>
                    <td className={cell}>{b.status === 'open' ? 'Open' : b.status === 'closing' ? `Closing (${EXIT_WORDS[b.exitWhy ?? ''] ?? b.exitWhy ?? '—'})` : EXIT_WORDS[b.exitWhy ?? ''] ?? b.exitWhy ?? '—'}</td>
                    <td className={cn(cell, 'text-right')}>{money(b.status === 'closed' ? b.netInr : b.openNetInr)}</td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Today / 7 days / 30 days. */
function DayPick({ days, onDays }: { days: number; onDays: (d: number) => void }) {
  return (
    <div role="group" aria-label="Burst buys over" className="flex gap-1">
      {DAYS.map(([d, w]) => (
        <button
          key={d} type="button" aria-pressed={days === d} onClick={() => onDays(d)}
          className={cn('h-7 rounded-full border border-solid px-2.5 font-[inherit] text-[12px]', days === d ? 'border-foreground bg-foreground text-background' : 'border-border bg-transparent text-foreground')}
        >
          {w}
        </button>
      ))}
    </div>
  );
}

/**
 * The burst buy at a glance, for the phone's Home (owner, 15 Dec 2026: "mobile app side show this"): on or off, paper or
 * live, the hits now (all accounts together), and the buys of today / 7 / 30 days by account. Nothing to set here.
 */
export function BurstBuyStatus({ accounts = [] }: { accounts?: Names }) {
  const [days, setDays] = useState<number>(1);
  const { data, error } = usePoll(() => getBurstBuy(days), 15_000, { deps: [days] });
  if (!data) return <p className="m-0 text-[12px] text-muted-foreground">{error ? `Burst buy: ${error.message}` : 'Reading the burst buy…'}</p>;
  // An answer without the setting (a server from before it): said, never a broken Home.
  if (!data.setting || !Array.isArray(data.buys) || !data.reading) return <p className="m-0 text-[12px] text-muted-foreground">Burst buy: not on this server yet.</p>;
  const s = data.setting;
  return (
    <section aria-label="Burst buy status" className="grid min-w-0 gap-2">
      <p className="m-0 text-[12px]">
        {!s.on ? <span className="text-muted-foreground">Off</span> : s.mode === 'live'
          ? <span className="rounded bg-[var(--down)] px-1 text-[11px] font-semibold text-background">LIVE</span>
          : <span className="font-semibold">Paper</span>}
        {s.on && <span className="text-muted-foreground"> · {s.hits} hits in {s.windowMin} min · {s.legs.map((l) => legWords(l, accounts)).join(' | ')}</span>}
      </p>
      <Now v={data} />
      <DayPick days={days} onDays={setDays} />
      <Buys v={data} accounts={accounts} />
    </section>
  );
}

/**
 * The burst buy's setting card; `rule` 2: the second rule (15 Dec 2026, owner: Wide + Mid), its own setting and hits, which
 * buys a side only where rule 1 has not bought it within rule 1's re-arm. The buys of both rules are listed on rule 1's card.
 */
export function BurstBuyCard({ accounts = [], rule = 1 }: { accounts?: Names; rule?: 1 | 2 }) {
  const [days, setDays] = useState<number>(1);
  const { data, error, refresh } = usePoll(() => getBurstBuy(days, rule), 15_000, { deps: [days, rule] });
  const who = rule === 2 ? 'Burst buy rule 2' : 'Burst buy';
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => { if (data && !draft) setDraft(toDraft(data.setting)); }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!data || !draft) return <p className="m-0 text-[12px] text-muted-foreground">{error ? `Burst buy: ${error.message}` : 'Reading the burst buy…'}</p>;

  const kept = toDraft(data.setting);
  const set = (patch: Partial<Draft>) => setDraft((d) => d && ({ ...d, ...patch }));
  const read = fromDraft(draft);
  const goingLive = draft.on && draft.mode === 'live' && !(kept.on && kept.mode === 'live');
  const save = async () => {
    if (!read.setting) return;
    setBusy(true); setRefusal(null);
    try {
      const r = await saveBurstBuy(read.setting, rule);
      setDraft(toDraft(r.setting));
      await refresh();
    } catch (e) {
      setRefusal((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const live = draft.mode === 'live';

  return (
    <section aria-label={who} className="grid min-w-0 gap-2">
      <Switch
        label={`${rule === 2 ? 'Burst buy — rule 2' : 'Burst buy'} (${live ? 'LIVE' : 'paper'})`} checked={draft.on} onCheckedChange={(v) => set({ on: v })}
        description={draft.on && read.setting ? burstBuyWords(read.setting) : draft.on ? 'On, once every figure reads.' : 'Off: nothing is bought or written down.'}
      />
      <div role="radiogroup" aria-label="Burst buy mode" className="flex gap-1">
        {(['paper', 'live'] as const).map((m) => (
          <button
            key={m} type="button" role="radio" aria-checked={draft.mode === m} onClick={() => set({ mode: m })}
            className={cn(
              'h-8 rounded-md border border-solid px-3 font-[inherit] text-[12px] font-semibold',
              draft.mode === m ? (m === 'live' ? 'border-[var(--down)] bg-[var(--down)] text-background' : 'border-foreground bg-foreground text-background') : 'border-border bg-transparent text-foreground',
            )}
          >
            {m === 'paper' ? 'Paper' : 'Live'}
          </button>
        ))}
      </div>
      <p aria-label="Burst buy accounts" className="m-0 text-[12px] text-muted-foreground">
        One setting for the whole desk: {accounts.length ? `every account (${accounts.map((a) => a.name).join(', ')})` : 'every account'} buys the rows&apos; lots.
      </p>
      <p className={cn('m-0 rounded-md px-2 py-1 text-[11px]', live ? 'bg-[var(--down)]/15 text-[var(--down)]' : 'bg-[var(--line-soft)] text-muted-foreground')}>
        {live
          ? 'Live: each row is a real buy order on Delta at the offer (+2%, 30 s to fill), sold at the market at its exit. Real money.'
          : 'Paper: each buy is priced on the 10-second book and followed to its exit. No order is sent to Delta.'}
      </p>
      {draft.on && rule === 2 && (
        <Switch
          label="Also buy on rule 1's bursts" checked={draft.alsoRule1 === true} onCheckedChange={(v) => set({ alsoRule1: v })}
          description={draft.alsoRule1
            ? 'On: when rule 1 has bought a side, rule 2 buys it too (its own checks still apply). More lots on those bursts.'
            : 'Off: rule 2 skips a side rule 1 has bought within its “again after” minutes.'}
        />
      )}
      {draft.on && (
        <>
          <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-10">
            <Field who={who} label="Hits (all accounts)" name="Hits" value={draft.hits} onChange={(v) => set({ hits: v })} />
            <Field who={who} label="Within min" value={draft.windowMin} onChange={(v) => set({ windowMin: v })} />
            <Field who={who} label="Again after min" value={draft.rearmMin} onChange={(v) => set({ rearmMin: v })} />
            <Field who={who} label="Flow under" hint="off" step={0.1} value={draft.flowMax} onChange={(v) => set({ flowMax: v })} />
            <Field who={who} label="Blown up over %" name="Blown up" hint="off" step={5} value={draft.blowMax} onChange={(v) => set({ blowMax: v })} />
            <Field who={who} label="BTC 4h move over %" name="4h move" hint="off" step={0.1} value={draft.moveMax} onChange={(v) => set({ moveMax: v })} />
            <Field who={who} label="Volume over ×" name="Volume" hint="off" step={0.1} value={draft.volMax} onChange={(v) => set({ volMax: v })} />
            <Field who={who} label="Delta" step={0.05} value={draft.delta} onChange={(v) => set({ delta: v })} />
            <Field who={who} label="First buy" type="time" value={draft.firstEntry ?? ''} onChange={(v) => set({ firstEntry: v })} />
            <Field who={who} label="Last buy" type="time" value={draft.lastEntry} onChange={(v) => set({ lastEntry: v })} />
          </div>
          <Rows legs={draft.legs} accounts={accounts} onChange={(legs) => set({ legs })} />
          <Switch
            label="Late trail (before expiry)" checked={draft.late?.on === true}
            onCheckedChange={(v) => set({ late: { at: draft.late?.at ?? LATE_AT, pct: draft.late?.pct ?? String(LATE_PCT), on: v } })}
            description={draft.late?.on
              ? `On: from ${draft.late.at}, every row still held is sold once its bid falls ${draft.late.pct || '…'}% under its best bid since then. Reaches rows already bought.`
              : 'Off: rows with no target are held to 17:29. (Replay 13 Oct – 16 Dec, 16:30 / 30%: −₹267 net, ₹1.3k less loss.)'}
          />
          {draft.late?.on && (
            <div className="grid grid-cols-2 gap-1.5 sm:w-1/2">
              <Field who={who} label="Late trail from" name="Late trail from" type="time" value={draft.late.at} onChange={(v) => set({ late: { ...draft.late!, at: v } })} />
              <Field who={who} label="% under the best" name="Late trail %" step={5} value={draft.late.pct} onChange={(v) => set({ late: { ...draft.late!, pct: v } })} />
            </div>
          )}
          <SizeBands who={who} size={draft.size ?? { on: false, bands: SIZE_BANDS }} lots={draft.legs.reduce((t, l) => t + (Number(l.lots) || 0), 0)} onChange={(size) => set({ size })} />
          <Switch
            label="First burst a side only" checked={draft.firstOnly === true} onCheckedChange={(v) => set({ firstOnly: v })}
            description={draft.firstOnly
              ? `On: a side's second ${rule === 2 ? 'rule 2' : 'rule 1'} burst in the same session is skipped (like 16 Dec 12:37).`
              : rule === 2
                ? 'Off: every burst bought. (Replay, rule 2: on = −₹280 net, ₹2.0k less loss; only 2 such bursts so far.)'
                : 'Off: every burst bought. (Replay, rule 1: on = −₹7.5k: 4 Nov\'s second burst made +₹9.5k.)'}
          />
        </>
      )}
      {read.why && <p role="alert" className="m-0 text-[12px] text-[var(--down)]">{read.why}</p>}
      {refusal && <p role="alert" className="m-0 text-[12px] text-[var(--down)]">{refusal}</p>}
      {!sameDraft(draft, kept) && (
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button" disabled={busy || !read.setting} onClick={() => void save()}
            className={cn('h-10 rounded-md border-0 font-[inherit] text-[14px] font-semibold text-background disabled:opacity-40', goingLive ? 'bg-[var(--down)]' : 'bg-foreground')}
          >
            {busy ? 'Saving…' : goingLive ? 'Save — live orders' : 'Save'}
          </button>
          <button type="button" onClick={() => { setDraft(kept); setRefusal(null); }} className="h-10 rounded-md border border-solid border-border bg-transparent font-[inherit] text-[14px] text-foreground">
            Cancel
          </button>
        </div>
      )}
      <Now v={data} />
      {rule === 2 ? (
        <p className="m-0 text-[11px] text-muted-foreground">
          {kept.alsoRule1
            ? 'Rule 2 also buys on bursts rule 1 has bought, on top of rule 1\'s buy (its own checks still apply).'
            : 'Rule 2 buys a side only where rule 1 has not bought that side within rule 1\'s “again after” minutes.'} Its buys are listed under rule 1, marked R2.
        </p>
      ) : (
        <>
          <DayPick days={days} onDays={setDays} />
          <Buys v={data} accounts={accounts} />
        </>
      )}
    </section>
  );
}

/**
 * Lots by time of day (16 Dec 2026): a switch, and its bands -- until a time, the rows' lots at a % -- the last one to the
 * session's end; up to four. Each band says what the rows' lots come to.
 */
function SizeBands({ who, size, lots, onChange }: { who: string; size: NonNullable<Draft['size']>; lots: number; onChange: (s: NonNullable<Draft['size']>) => void }) {
  const band = (i: number, b: Partial<{ until: string; pct: string }>) => onChange({ ...size, bands: size.bands.map((x, j) => (j === i ? { ...x, ...b } : x)) });
  return (
    <div className="grid gap-1.5">
      <Switch
        label="Lots by time of day" checked={size.on} onCheckedChange={(on) => onChange({ ...size, on })}
        description={size.on
          ? 'On: each row\'s lots × its time band\'s % at the buy (a morning burst has more time to run before expiry).'
          : 'Off: the rows\' lots at any time. (Replay 13 Oct – 16 Dec, 150% before 11:00, 100% to 14:00, 50% after: +₹31.4k, ₹1.3k less loss; 8 morning buys.)'}
      />
      {size.on && size.bands.map((b, i) => {
        const last = i === size.bands.length - 1;
        const pct = Number(b.pct);
        return (
          <div key={i} aria-label={`${who} lots band ${i + 1}`} className="grid grid-cols-[1fr_1fr_auto] items-end gap-1.5 sm:w-2/3">
            {last
              ? <span className="pb-2 text-[12px] text-muted-foreground">{i ? `after ${size.bands[i - 1]!.until || '…'}` : 'all day'}</span>
              : <Field who={who} label="Before" name={`Lots band ${i + 1} before`} type="time" value={b.until} onChange={(v) => band(i, { until: v })} />}
            <Field who={who} label="% of the lots" name={`Lots band ${i + 1} %`} step={10} value={b.pct} onChange={(v) => band(i, { pct: v })} />
            <span className="flex items-center gap-1 pb-2 text-[12px] tabular-nums text-muted-foreground">
              {Number.isFinite(pct) ? `${Math.floor(lots * pct / 100 + 0.5)} lots` : '…'}
              {size.bands.length > 1 && (
                <button type="button" aria-label={`Remove lots band ${i + 1}`} onClick={() => onChange({ ...size, bands: size.bands.filter((_, j) => j !== i) })}
                  className="rounded border-0 bg-transparent px-1 font-[inherit] text-[12px] text-muted-foreground">✕</button>
              )}
            </span>
          </div>
        );
      })}
      {size.on && size.bands.length < SIZE_BANDS_MAX && (
        <button type="button" onClick={() => onChange({ ...size, bands: [...size.bands.slice(0, -1), { until: '', pct: '100' }, size.bands[size.bands.length - 1]!] })}
          className="h-8 w-fit rounded-md border border-solid border-border bg-transparent px-2 font-[inherit] text-[12px] text-foreground">
          + Band
        </button>
      )}
    </div>
  );
}
