import { useEffect, useState } from 'react';
import { getBurstBuy, saveBurstBuy, type BurstBuyRow, type BurstBuySetting, type BurstBuyView, type BurstLeg, type BurstTrail } from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';
import { Switch } from '@/components/ui/switch';
import { AccountPick, Field, HM, HitsNow, InWords, ListHead, ModeBadge, SaveBar, Section, Segments, SizeBands, Tiles, TradeCard, fromSessionStart, inputClass, money, nameIn, readSize, sizeDraftOf, sizeWords, useNarrow, type Names, type SizeDraft } from '@/components/trade/burst-parts';
import { clock, strike as strikeWords } from '@/lib/format';
import { cn } from '@/lib/utils';
export { sizeWords };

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
 *
 * Since 17 Dec 2026 (owner: "burst buy and sell menu screen upgrade, responsive, user friendly") the figures and the hits
 * are at the top, the setting is in groups, and on a narrow screen the exit rows and the buys are cards; its shared
 * parts are in burst-parts.tsx (the burst sell that also used them was removed 24 Dec 2026).
 */
type TrailUnit = BurstTrail['unit'];
/** `accounts`: the row's accounts; null: every account. */
/**
 * `move2` / `by2` (24 Dec 2026): stop to entry's second step; `move3` / `by3` and `move4` / `by4` (26 Dec 2026, owner: "3rd step
 * ... build panu"): its third and fourth; `rest`: any further steps the setting has, kept as they are.
 */
type LegDraft = {
  lots: string; targetPct: string; stopPct: string; holdMin: string; move: string; by: string; unit: TrailUnit; accounts: number[] | null;
  move2?: string; by2?: string; move3?: string; by3?: string; move4?: string; by4?: string; rest?: { move: number; by: number }[];
};
type Draft = Record<'hits' | 'windowMin' | 'rearmMin' | 'flowMax' | 'blowMax' | 'moveMax' | 'volMax' | 'delta' | 'lastEntry', string> & { on: boolean; mode: 'paper' | 'live'; legs: LegDraft[];
  /** The 15-minute move and IV lines (17 Dec 2026); blank: not checked. Optional: a draft from before them reads as blank. */
  move15Max?: string; ivMax?: string;
  /** The late trail: on, from (HH:MM), % under the best since then. Optional: a draft from before it reads as off. */
  late?: { on: boolean; at: string; pct: string };
  firstOnly?: boolean;
  /** Buy at once (22 Dec 2026). Optional: a draft from before it reads as off. */
  fast?: boolean;
  /** Lots by time of day: on, and its bands (the last one's `until` blank: to the session's end). */
  size?: SizeDraft;
  /** The first buy, HH:MM; blank: from the session's start. Optional: a draft from before it reads as blank. */
  firstEntry?: string;
};
/** Lots by time as the replay found it (16 Dec 2026): 150% before 11:00, 100% to 14:00, 50% after. */
const SIZE_BANDS = [{ until: '11:00', pct: '150' }, { until: '14:00', pct: '100' }, { until: '', pct: '50' }];
const str = (n: number | null) => (n === null ? '' : String(n));
const toLeg = (l: BurstLeg): LegDraft => ({
  lots: String(l.lots), targetPct: str(l.targetPct), stopPct: str(l.stopPct), holdMin: str(l.holdMin),
  move: str(l.trail?.move ?? null), by: str(l.trail?.by ?? null), unit: l.trail?.unit ?? 'pt', accounts: l.accounts?.length ? [...l.accounts] : null,
  move2: str(l.trail?.more?.[0]?.move ?? null), by2: str(l.trail?.more?.[0]?.by ?? null),
  move3: str(l.trail?.more?.[1]?.move ?? null), by3: str(l.trail?.more?.[1]?.by ?? null),
  move4: str(l.trail?.more?.[2]?.move ?? null), by4: str(l.trail?.more?.[2]?.by ?? null),
  ...(l.trail?.more && l.trail.more.length > 3 ? { rest: l.trail.more.slice(3) } : {}),
});
const toDraft = (s: BurstBuySetting): Draft => ({
  on: s.on, mode: s.mode, hits: String(s.hits), windowMin: String(s.windowMin), rearmMin: String(s.rearmMin), flowMax: str(s.flowMax), blowMax: str(s.blowMax ?? null), moveMax: str(s.moveMax ?? null), volMax: str(s.volMax ?? null),
  move15Max: str(s.move15Max ?? null), ivMax: str(s.ivMax ?? null),
  delta: String(s.delta), lastEntry: s.lastEntry, legs: s.legs.map(toLeg),
  late: { on: !!s.lateTrail, at: s.lateTrail?.at ?? LATE_AT, pct: String(s.lateTrail?.pct ?? LATE_PCT) }, firstOnly: s.firstOnly === true, fast: s.fast === true,
  size: sizeDraftOf(s.sizeByTime, SIZE_BANDS),
  firstEntry: s.firstEntry ?? '',
});
/** The late trail as the replay found it best (16 Dec 2026): from 16:30, 30% under the best bid since. */
const LATE_AT = '16:30';
const LATE_PCT = 30;
const sameDraft = (a: Draft, b: Draft) => JSON.stringify(a) === JSON.stringify(b);
export const NEW_ROW: LegDraft = { lots: '4', targetPct: '100', stopPct: '50', holdMin: '', move: '', by: '', unit: 'pt', accounts: null, move2: '', by2: '', move3: '', by3: '', move4: '', by4: '' };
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
  const move15 = d.move15Max ?? '', iv = d.ivMax ?? '';
  if (!blank(move15) && !within(move15, 0, 20)) return { setting: null, why: 'The 15-minute move line is 0% to 20%, or blank (not checked).' };
  if (!blank(iv) && !within(iv, 1, 500)) return { setting: null, why: 'The IV line is 1% to 500%, or blank (not checked).' };
  if (!within(d.delta, 0.1, 0.95)) return { setting: null, why: 'The delta is 0.10 to 0.95.' };
  if (!HM.test(d.lastEntry)) return { setting: null, why: 'The last buy is a time, HH:MM.' };
  const first = (d.firstEntry ?? '').trim();
  if (first) {
    if (!HM.test(first)) return { setting: null, why: 'The first buy is a time, HH:MM, or blank (from the session\'s start).' };
    if (fromSessionStart(first) >= fromSessionStart(d.lastEntry)) return { setting: null, why: 'The first buy comes before the last buy (the session runs 17:30 to 17:29).' };
  }
  if (d.late?.on) {
    if (!HM.test(d.late.at) || d.late.at >= '17:29') return { setting: null, why: 'The late trail starts at a time before 17:29, HH:MM.' };
    if (!within(d.late.pct, 5, 95)) return { setting: null, why: 'The late trail is 5% to 95% under the best bid.' };
  }
  const size = d.size?.on ? readSize(d.size) : null;
  if (size?.why) return { setting: null, why: size.why };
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
      if (l.unit === 'entry') {
        // Stop to entry (22 Dec 2026): from `move`% over the price bought, the stop to that price + `by`% (blank: 0).
        const by = blank(l.by) ? 0 : n(l.by);
        if (!within(l.move, 1, 1_000) || !Number.isFinite(by) || by < 0 || by >= n(l.move)) return { setting: null, why: `${row}stop to entry starts 1% to 1,000% over the price bought and locks 0% or more over it, less than the start (blank: 0), or both blank.` };
        // Its second, third and fourth steps (24 / 26 Dec 2026): each from a higher `move`%, the stop to the price bought + its
        // `by`% (blank: 0); the highest lock reached holds. A step needs the one before it.
        let prev = n(l.move), gap = false;
        for (const [k, word, before] of [[2, 'second', 'first'], [3, 'third', 'second'], [4, 'fourth', 'third']] as const) {
          const mv = (l[`move${k}`] ?? '') as string, bv = (l[`by${k}`] ?? '') as string;
          if (blank(mv) && blank(bv)) { gap = true; continue; }
          if (gap) return { setting: null, why: `${row}the ${word} step needs the ${before} step first.` };
          const b = blank(bv) ? 0 : n(bv);
          if (!within(mv, 1, 1_000) || n(mv) <= prev || !Number.isFinite(b) || b < 0 || b >= n(mv)) return { setting: null, why: `${row}the ${word} step starts higher than the ${before} (1% to 1,000%) and locks 0% or more, less than its start (blank: 0), or both blank.` };
          prev = n(mv);
        }
      } else if (l.unit === 'peak') {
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
      holdMin: blank(l.holdMin) ? null : n(l.holdMin), trail: trailOn ? { move: n(l.move), by: l.unit === 'entry' && blank(l.by) ? 0 : n(l.by), unit: l.unit, ...moreOf(l) } : null,
      ...(l.accounts?.length ? { accounts: [...l.accounts].sort((x, y) => x - y) } : {}),
    });
  }
  const total = legs.reduce((t, l) => t + l.lots, 0);
  if (total > 500) return { setting: null, why: `The rows' lots together are at most 500 (now ${total}).` };
  return {
    setting: {
      on: d.on, mode: d.mode, hits: n(d.hits), windowMin: n(d.windowMin), rearmMin: n(d.rearmMin), flowMax: blank(d.flowMax) ? null : n(d.flowMax),
      blowMax: blank(d.blowMax) ? null : n(d.blowMax), moveMax: blank(d.moveMax) ? null : n(d.moveMax), volMax: blank(d.volMax) ? null : n(d.volMax),
      move15Max: blank(move15) ? null : n(move15), ivMax: blank(iv) ? null : n(iv),
      ...(d.late?.on ? { lateTrail: { at: d.late.at, pct: n(d.late.pct) } } : {}), ...(d.firstOnly ? { firstOnly: true } : {}), ...(d.fast ? { fast: true } : {}),
      ...(size?.bands ? { sizeByTime: size.bands } : {}),
      delta: n(d.delta), legs, lastEntry: d.lastEntry, ...(first ? { firstEntry: first } : {}),
    },
    why: null,
  };
}

/** Stop to entry's further steps from a row's draft: the second, third and fourth steps, then any it had already; none for another kind of trail. */
const moreOf = (l: LegDraft): { more?: { move: number; by: number }[] } => {
  if (l.unit !== 'entry') return {};
  const blank = (v: string) => v.trim() === '', n = (v: string) => Number(v);
  const more: { move: number; by: number }[] = [];
  for (const [mv, bv] of [[l.move2, l.by2], [l.move3, l.by3], [l.move4, l.by4]]) {
    if (blank(mv ?? '') && blank(bv ?? '')) break;
    more.push({ move: n(mv!), by: blank(bv ?? '') ? 0 : n(bv!) });
  }
  if (more.length === 3) more.push(...(l.rest ?? []));
  return more.length ? { more } : {};
};
const unitWord = (u: TrailUnit, v: number) => (u === 'pt' ? `${v} pt` : `${v}%`);
/** A row's trail in words: a step trail, or % from peak. */
const trailWords = (t: BurstTrail) =>
  t.unit === 'entry' ? ` stop to entry${t.by ? ` +${t.by}%` : ''} from +${t.move}%${(t.more ?? []).map((s) => `, to entry${s.by ? ` +${s.by}%` : ''} from +${s.move}%`).join('')}` :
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
  return `When ${s.hits} of the desk's sales on one side (all accounts together) are stopped out or BTC-move exited within ${s.windowMin} min${s.flowMax === null ? '' : ` and the flow is calm (under ${s.flowMax})`}${s.blowMax == null ? '' : ` and the side is not blown up (its 07:00 delta-0.14 strike up ${s.blowMax}% or less)`}${s.moveMax == null ? '' : ` and BTC has not already moved over ${s.moveMax}% toward the side in the last 4 hours`}${s.volMax == null ? '' : ` and the last 15 minutes' volume is not over ${s.volMax}× its 4-hour normal`}${s.move15Max == null ? '' : ` and BTC has not already moved over ${s.move15Max}% toward the side in the last 15 minutes`}${s.ivMax == null ? '' : ` and the at-the-money IV is not over ${s.ivMax}%`}, ` +
    `buy that side on ${own ? 'each row\'s accounts' : 'every account'}: ${total} lots ${own ? 'in the rows' : 'each'} at delta ${s.delta}, ${s.fast ? 'at once, at the offer + 5% (chased to + 15%)' : 'at the next minute, at the offer + 2% (chased to + 10%)'}${s.mode === 'live' ? ' — a real order on Delta' : ''}. ` +
    `Each row sold on its own at the first of its target, stop, time or the session's end. Same side again after ${s.rearmMin} min; ${s.firstEntry ? `no buy before ${s.firstEntry} or ` : 'no buy '}from ${s.lastEntry}.` +
    `${s.lateTrail ? ` From ${s.lateTrail.at}, a row still held is sold ${s.lateTrail.pct}% under its best bid since then.` : ''}` +
    `${s.firstOnly ? ' Only the first burst a side in a session is bought.' : ''}` +
    `${s.sizeByTime?.length ? ` Lots by time: ${sizeWords(s.sizeByTime)}.` : ''}`;
};
const EXIT_WORDS: Record<string, string> = { target: 'Target', stop: 'Stop', trail: 'Trailed stop', late: 'Late trail', time: 'Time held', end: 'Session end', desk: 'Closed on the desk' };

/** The exit rows: each its lots, target, stop, time held, trail (move and step, points or %) and accounts; a row added or taken off. */
function Rows({ legs, accounts, onChange }: { legs: LegDraft[]; accounts: Names; onChange: (legs: LegDraft[]) => void }) {
  const narrow = useNarrow();
  const set = (i: number, patch: Partial<LegDraft>) => onChange(legs.map((l, k) => (k === i ? { ...l, ...patch } : l)));
  const total = legs.reduce((t, l) => t + (Number(l.lots) || 0), 0);
  // Each account's lots: the rows it is on (All, or chosen).
  const perAccount = accounts.map((a) => ({ name: a.name, lots: legs.filter((l) => !l.accounts || l.accounts.includes(a.id)).reduce((t, l) => t + (Number(l.lots) || 0), 0) }));
  const cell = 'px-1 py-1 text-left font-normal align-top';
  const box = (i: number, k: Exclude<keyof LegDraft, 'unit' | 'accounts' | 'rest'>, label: string, hint: string, step = 1, disabled = false) => (
    <input
      type="number" inputMode="decimal" step={step} aria-label={`Row ${i + 1} ${label}`} placeholder={hint} disabled={disabled}
      value={legs[i]![k] ?? ''} onChange={(e) => set(i, { [k]: e.target.value } as Partial<LegDraft>)} className={cn(inputClass, 'min-w-[60px] disabled:opacity-40')}
    />
  );
  const trailIn = (i: number) => (
    <select aria-label={`Row ${i + 1} trail in`} value={legs[i]!.unit} onChange={(e) => set(i, { unit: e.target.value as TrailUnit })} className={cn(inputClass, !narrow && 'w-auto')}>
      <option value="pt">pt</option>
      <option value="pct">%</option>
      <option value="peak">% from peak</option>
      <option value="entry">Stop to entry</option>
    </select>
  );
  const fields = (i: number) => {
    const step = legs[i]!.unit === 'pt' ? 1 : 5;
    return [
      ['Lots', box(i, 'lots', 'lots', '')], ['Target %', box(i, 'targetPct', 'target %', 'none', 5)], ['Stop %', box(i, 'stopPct', 'stop %', 'none', 5)], ['Hold min', box(i, 'holdMin', 'hold min', 'to end')],
      ['Trail in', trailIn(i)], ['Move', box(i, 'move', 'trail move', 'off', step)], ['Trail SL by', box(i, 'by', 'trail by', 'off', step)],
      // Stop to entry's second step (24 Dec 2026); only for that kind of trail.
      ['Then at %', box(i, 'move2', 'second step at', 'off', 5, legs[i]!.unit !== 'entry')], ['Then SL to +%', box(i, 'by2', 'second step lock', '0', 5, legs[i]!.unit !== 'entry')],
      // Its third and fourth steps (26 Dec 2026).
      ['3rd at %', box(i, 'move3', 'third step at', 'off', 5, legs[i]!.unit !== 'entry')], ['3rd SL to +%', box(i, 'by3', 'third step lock', '0', 5, legs[i]!.unit !== 'entry')],
      ['4th at %', box(i, 'move4', 'fourth step at', 'off', 5, legs[i]!.unit !== 'entry')], ['4th SL to +%', box(i, 'by4', 'fourth step lock', '0', 5, legs[i]!.unit !== 'entry')],
    ] as const;
  };
  const remove = (i: number) => (
    <button
      type="button" aria-label={`Remove row ${i + 1}`} disabled={legs.length <= 1} onClick={() => onChange(legs.filter((_, k) => k !== i))}
      className="h-9 w-9 rounded-md border border-solid border-border bg-transparent font-[inherit] text-[14px] text-foreground disabled:opacity-30"
    >
      ×
    </button>
  );
  const pick = (i: number) => <AccountPick label={`Row ${i + 1} accounts`} value={legs[i]!.accounts} accounts={accounts} onChange={(v) => set(i, { accounts: v })} />;
  return (
    <div className="grid min-w-0 gap-2">
      {narrow ? (
        <ul aria-label="Burst buy exit rows" className="m-0 grid list-none gap-2 p-0">
          {legs.map((_, i) => (
            <li key={i} className="grid gap-2 rounded-lg border border-solid border-border p-2">
              <div className="flex items-center justify-between text-[12.5px] font-semibold"><span>Row {i + 1}</span>{remove(i)}</div>
              <div className="grid grid-cols-2 gap-2 min-[480px]:grid-cols-4">
                {fields(i).map(([k, f]) => <div key={k} className="flex min-w-0 flex-col gap-1 text-[11.5px] text-muted-foreground"><span aria-hidden="true">{k}</span>{f}</div>)}
              </div>
              {pick(i)}
            </li>
          ))}
        </ul>
      ) : (
        <div className="overflow-x-auto">
          <table aria-label="Burst buy exit rows" className="w-full border-collapse text-[12px]">
            <thead>
              <tr className="text-[11.5px] text-muted-foreground">
                <th className={cell}>Row</th>{fields(0).map(([k]) => <th key={k} className={cell}>{k}</th>)}<th className={cell}>Accounts</th><th className={cell}><span className="sr-only">Remove</span></th>
              </tr>
            </thead>
            <tbody>
              {legs.map((_, i) => (
                <tr key={i}>
                  <td className={cn(cell, 'pt-3 tabular-nums text-muted-foreground')}>{i + 1}</td>
                  {fields(i).map(([k, f]) => <td key={k} className={cell}>{f}</td>)}
                  <td className={cell}>{pick(i)}</td>
                  <td className={cell}>{remove(i)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 text-[12px]">
        <button
          type="button" disabled={legs.length >= ROWS_MAX} onClick={() => onChange([...legs, { ...NEW_ROW }])}
          className="h-9 rounded-md border border-solid border-border bg-transparent px-3 font-[inherit] text-[12.5px] text-foreground disabled:opacity-30"
        >
          + Add row
        </button>
        <span aria-label="Burst buy total lots" className="tabular-nums text-muted-foreground">
          Total {total} lots in {legs.length} row{legs.length === 1 ? '' : 's'}
          {perAccount.length > 0 && <> · each trigger: {perAccount.map((a) => `${a.name} ${a.lots}`).join(', ')}</>}
        </span>
      </div>
    </div>
  );
}

function Now({ v }: { v: BurstBuyView }) {
  const s = v.setting, r = v.reading;
  return <HitsNow label="Burst buy now" need={s.hits} windowMin={s.windowMin} hits={r.hits} last={r.lastTrigger} watching={r.watching} note={s.on ? undefined : 'rule off'} />;
}

/** What the buys came to: the net, what is open, how many won, how many bursts were not bought. */
function Totals({ v }: { v: BurstBuyView }) {
  const t = v.totals;
  return (
    <Tiles label="Burst buy totals" items={[
      { name: v.days === 1 ? 'Net today' : `Net, ${v.days} days`, value: money(t.net), note: `${t.closed} closed (${t.wins} won)` },
      { name: 'Open now', value: t.open, note: t.open ? <>{money(t.openNet)} at the bid</> : 'none held' },
      { name: 'Bought', value: t.bought, note: `${t.rows} row${t.rows === 1 ? '' : 's'}` },
      { name: 'Skipped', value: t.skipped, note: 'a check said no' },
    ]} />
  );
}

const pctOr = (n: number | null | undefined, d: number) => (n == null ? '—' : `${n > 0 ? '+' : ''}${n.toFixed(d)}%`);
const outWords = (b: BurstBuyRow) =>
  b.status === 'open' ? 'Open' : b.status === 'closing' ? `Closing (${EXIT_WORDS[b.exitWhy ?? ''] ?? b.exitWhy ?? '—'})` : EXIT_WORDS[b.exitWhy ?? ''] ?? b.exitWhy ?? '—';

function Buys({ v, accounts }: { v: BurstBuyView; accounts: Names }) {
  const narrow = useNarrow();
  const nameOf = nameIn(accounts);
  if (!v.buys.length) return <p className="m-0 text-[12px] text-muted-foreground">No trigger {v.days === 1 ? 'today' : `in the last ${v.days} days`}.</p>;
  const cell = 'px-1.5 py-1.5 text-left font-normal';
  const badges = (b: BurstBuyRow) => (
    <>
      {b.mode === 'live' && <span className="ml-1 rounded bg-[var(--down)] px-1 text-[11px] font-semibold text-background">LIVE</span>}
      {b.ruleNo === 2 && <span title="The second rule (15–17 Dec 2026, since removed)" className="ml-1 rounded border border-solid border-border px-1 text-[11px] font-semibold">R2</span>}
    </>
  );
  const when = (b: BurstBuyRow) => <>{clock(b.triggerAt)}{v.days > 1 && <span className="text-muted-foreground"> {new Date(b.triggerAt + 19_800_000).toISOString().slice(5, 10)}</span>}</>;
  if (narrow) {
    return (
      <ul aria-label="Burst buys" className="m-0 grid list-none gap-2 p-0">
        {v.buys.map((b) => {
          const head = <>{when(b)} · {nameOf(b.account)} · {b.side}{badges(b)}</>;
          const checks = `Hits ${b.hits} · flow ${b.flow === null ? '—' : b.flow.toFixed(2)} · 07:00 Δ0.14 ${pctOr(b.blow, 0)} · BTC 4h ${pctOr(b.move4h, 2)} · BTC 15m ${pctOr(b.move15, 2)} · vol × ${b.vol == null ? '—' : b.vol.toFixed(2)} · IV ${b.iv == null ? '—' : `${b.iv.toFixed(1)}%`}`;
          if (b.status === 'skipped') return <TradeCard key={b.id} head={head} right={<span className="text-muted-foreground">Skipped</span>} pairs={[]} foot={<>{b.skipWhy ?? '—'}<br />{checks}</>} />;
          return (
            <TradeCard
              key={b.id} head={head} right={money(b.status === 'closed' ? b.netInr : b.openNetInr)} foot={checks}
              pairs={[
                ['Strike', <>{b.strike === null ? '—' : strikeWords(b.strike)}{b.delta !== null && ` Δ${Math.abs(b.delta).toFixed(2)}`}</>],
                ['Lots', <>{b.lots ?? '—'}{b.leg !== null && ` (row ${b.leg}/${b.legs ?? b.leg})`}</>],
                ['Bought', `${b.entry?.toFixed(1) ?? '—'} at ${clock(b.entryAt)}`],
                b.status === 'open' ? ['Bid now', b.bidNow?.toFixed(1) ?? '—'] : ['Sold', `${b.exit?.toFixed(1) ?? '—'} at ${clock(b.exitAt)}`],
                ['Out by', outWords(b)],
                ...(b.status !== 'closed' && b.stopNow !== null ? [['Stop now', b.stopNow.toFixed(1)] as const] : []),
              ]}
            />
          );
        })}
      </ul>
    );
  }
  return (
    <div className="overflow-x-auto">
      <table aria-label="Burst buys" className="w-full border-collapse text-[12px]">
        <thead>
          <tr className="border-b border-solid border-border text-[11px] text-muted-foreground">
            <th className={cell}>Trigger</th><th className={cell}>Account</th><th className={cell}>Side</th><th className={cell}>Row</th><th className={cell}>Hits</th><th className={cell}>Flow</th><th className={cell} title="The side's 07:00 delta-0.14 strike, up since 07:00">07:00 Δ0.14</th><th className={cell} title="BTC's move toward the side over the 4 hours before the buy">BTC 4h</th><th className={cell} title="BTC's move toward the side over the 15 minutes before the buy">BTC 15m</th><th className={cell} title="The last 15 minutes' volume per minute against the 4 hours before">Vol ×</th><th className={cell} title="The at-the-money IV at the buy">IV</th><th className={cell}>Strike</th>
            <th className={cell}>Lots</th><th className={cell}>Bought</th><th className={cell}>Stop now</th><th className={cell}>Sold</th><th className={cell}>Out by</th><th className={cn(cell, 'text-right')}>Net ₹</th>
          </tr>
        </thead>
        <tbody>
          {v.buys.map((b: BurstBuyRow) => (
            <tr key={b.id} className="border-b border-solid border-[var(--line-soft)] tabular-nums">
              <td className={cn(cell, 'whitespace-nowrap')}>{when(b)}{badges(b)}</td>
              <td className={cell}>{nameOf(b.account)}</td>
              <td className={cell}>{b.side}</td>
              <td className={cell} title={b.rule ? legWords(b.rule, accounts) : undefined}>{b.leg !== null ? `${b.leg}/${b.legs ?? b.leg}` : '—'}</td>
              <td className={cell}>{b.hits}</td>
              <td className={cell}>{b.flow === null ? '—' : b.flow.toFixed(2)}</td>
              <td className={cell}>{pctOr(b.blow, 0)}</td>
              <td className={cell}>{pctOr(b.move4h, 2)}</td>
              <td className={cell}>{pctOr(b.move15, 2)}</td>
              <td className={cell}>{b.vol == null ? '—' : b.vol.toFixed(2)}</td>
              <td className={cell}>{b.iv == null ? '—' : `${b.iv.toFixed(1)}%`}</td>
              {b.status === 'skipped' ? (
                <td className={cn(cell, 'text-muted-foreground')} colSpan={7}>Skipped: {b.skipWhy ?? '—'}</td>
              ) : (
                <>
                  <td className={cell}>{b.strike === null ? '—' : strikeWords(b.strike)}{b.delta !== null && <span className="text-muted-foreground"> Δ{Math.abs(b.delta).toFixed(2)}</span>}</td>
                  <td className={cell}>{b.lots ?? '—'}</td>
                  <td className={cell}>{b.entry?.toFixed(1) ?? '—'} <span className="text-muted-foreground">{clock(b.entryAt)}</span></td>
                  <td className={cell}>{b.status === 'closed' || b.stopNow === null ? '—' : b.stopNow.toFixed(1)}</td>
                  <td className={cell}>{b.status === 'open' ? <span className="text-muted-foreground">bid {b.bidNow?.toFixed(1) ?? '—'}</span> : <>{b.exit?.toFixed(1) ?? '—'} <span className="text-muted-foreground">{clock(b.exitAt)}</span></>}</td>
                  <td className={cell}>{outWords(b)}</td>
                  <td className={cn(cell, 'text-right')}>{money(b.status === 'closed' ? b.netInr : b.openNetInr)}</td>
                </>
              )}
            </tr>
          ))}
        </tbody>
      </table>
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
    <section aria-label="Burst buy status" className="grid min-w-0 gap-2.5">
      <p className="m-0 text-[12.5px] leading-relaxed">
        <ModeBadge on={s.on} mode={s.mode} />
        {s.on && <span className="text-muted-foreground"> · {s.hits} hits in {s.windowMin} min · {s.legs.map((l) => legWords(l, accounts)).join(' | ')}</span>}
      </p>
      <Now v={data} />
      <Totals v={data} />
      <ListHead title="Buys" label="Burst buys over" days={days} onDays={setDays} />
      <Buys v={data} accounts={accounts} />
    </section>
  );
}

/**
 * The burst buy's setting card: one rule for the whole desk (17 Dec 2026, owner: "rule 1 rul2 remove keep build alone buy
 * burst"; the second rule's buys, 15–17 Dec, are still listed, marked R2).
 */
export function BurstBuyCard({ accounts = [] }: { accounts?: Names }) {
  const [days, setDays] = useState<number>(1);
  const { data, error, refresh } = usePoll(() => getBurstBuy(days), 15_000, { deps: [days] });
  const who = 'Burst buy';
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  // What the last save did to the buys still open (24 Dec 2026): they take the new exits at once.
  const [appliedNote, setAppliedNote] = useState<string | null>(null);
  useEffect(() => { if (data && !draft) setDraft(toDraft(data.setting)); }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!data || !draft) return <p className="m-0 text-[12px] text-muted-foreground">{error ? `Burst buy: ${error.message}` : 'Reading the burst buy…'}</p>;

  const kept = toDraft(data.setting);
  const set = (patch: Partial<Draft>) => setDraft((d) => d && ({ ...d, ...patch }));
  const read = fromDraft(draft);
  const goingLive = draft.on && draft.mode === 'live' && !(kept.on && kept.mode === 'live');
  const save = async () => {
    if (!read.setting) return;
    setBusy(true); setRefusal(null); setAppliedNote(null);
    try {
      const r = await saveBurstBuy(read.setting);
      setDraft(toDraft(r.setting));
      setAppliedNote(r.applied === undefined ? null
        : r.applied > 0 ? `Saved. ${r.applied} open burst buy${r.applied === 1 ? '' : 's'} took the new SL, target and trail now.`
          : 'Saved. No open burst buy to change: the next buy uses it.');
      await refresh();
    } catch (e) {
      setRefusal((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const live = draft.mode === 'live';

  return (
    <section aria-label={who} className="grid min-w-0 gap-2.5">
      <Switch
        label={`Burst buy (${live ? 'LIVE' : 'paper'})`} checked={draft.on} onCheckedChange={(v) => set({ on: v })} className="py-0"
        description={!draft.on ? 'Off: nothing is bought or written down.' : 'On: when the desk\'s sales on one side are stopped out together, that side is bought.'}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Segments label="Burst buy mode" value={draft.mode} options={[['paper', 'Paper'], ['live', 'Live', true]]} onChange={(m) => set({ mode: m })} />
        <p className={cn('m-0 min-w-[220px] flex-1 rounded-md px-2.5 py-1.5 text-[11.5px] leading-snug', live ? 'bg-[var(--down-bg)] text-[var(--down)]' : 'bg-[var(--line-soft)] text-muted-foreground')}>
          {live
            ? 'Live: each row is a real buy order on Delta at the offer (+2%, or +5% with Buy at once; 30 s to fill), sold at the market at its exit. Real money.'
            : 'Paper: each buy is priced on the 10-second book and followed to its exit. No order is sent to Delta.'}
        </p>
      </div>
      <Now v={data} />
      <Totals v={data} />
      {draft.on && (
        <>
          <div className="grid gap-2.5 lg:grid-cols-2">
            <Section title="When to buy" hint="How many of the desk's stops on one side make a burst, and between which times it is bought.">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                <Field who={who} label="Hits (all accounts)" name="Hits" value={draft.hits} onChange={(v) => set({ hits: v })} />
                <Field who={who} label="Within min" unit="min" value={draft.windowMin} onChange={(v) => set({ windowMin: v })} />
                <Field who={who} label="Again after min" unit="min" value={draft.rearmMin} onChange={(v) => set({ rearmMin: v })} />
                <Field who={who} label="First buy" type="time" value={draft.firstEntry ?? ''} onChange={(v) => set({ firstEntry: v })} />
                <Field who={who} label="Last buy" type="time" value={draft.lastEntry} onChange={(v) => set({ lastEntry: v })} />
                <Field who={who} label="Delta bought" name="Delta" step={0.05} value={draft.delta} onChange={(v) => set({ delta: v })} />
              </div>
            </Section>
            <Section title="Skip the burst when" hint="The move is already too far gone. Blank: not checked.">
              <div className="grid grid-cols-2 gap-2">
                <Field who={who} label="Flow at or over" name="Flow under" hint="off" step={0.1} value={draft.flowMax} onChange={(v) => set({ flowMax: v })} />
                <Field who={who} label="Blown up over" name="Blown up" hint="off" step={5} unit="%" value={draft.blowMax} onChange={(v) => set({ blowMax: v })} />
                <Field who={who} label="BTC 4h move over" name="4h move" hint="off" step={0.1} unit="%" value={draft.moveMax} onChange={(v) => set({ moveMax: v })} />
                <Field who={who} label="Volume over" name="Volume" hint="off" step={0.1} unit="×" value={draft.volMax} onChange={(v) => set({ volMax: v })} />
                <Field who={who} label="BTC 15-min move over" name="15-min move" hint="off" step={0.1} unit="%" value={draft.move15Max ?? ''} onChange={(v) => set({ move15Max: v })} />
                <Field who={who} label="IV over" name="IV" hint="off" step={1} unit="%" value={draft.ivMax ?? ''} onChange={(v) => set({ ivMax: v })} />
              </div>
            </Section>
          </div>
          <Section title="Exit rows" hint="Each row is sold on its own. Blank: none. Trail: for every “move” the price goes up from the buy, the stop goes up by “trail SL by”. Stop to entry: from “move” % up, the stop goes to the price bought + “trail SL by” % (blank: 0). Accounts: the ones chosen buy that row.">
            <Rows legs={draft.legs} accounts={accounts} onChange={(legs) => set({ legs })} />
          </Section>
          <div className="grid gap-2.5 lg:grid-cols-3">
            <Section title="Lots">
              <SizeBands
                who={who} size={draft.size ?? { on: false, bands: SIZE_BANDS }} lots={draft.legs.reduce((t, l) => t + (Number(l.lots) || 0), 0)} onChange={(size) => set({ size })}
                on={'On: each row\'s lots × its time band\'s % at the buy (a morning burst has more time to run before expiry).'}
                off="Off: the rows' lots at any time. (Replay 13 Oct – 16 Dec, 150% before 11:00, 100% to 14:00, 50% after: +₹31.4k, ₹1.3k less loss; 8 morning buys.)"
              />
            </Section>
            <Section title="Before expiry">
              <Switch
                label="Late trail (before expiry)" checked={draft.late?.on === true} className="py-0"
                onCheckedChange={(v) => set({ late: { at: draft.late?.at ?? LATE_AT, pct: draft.late?.pct ?? String(LATE_PCT), on: v } })}
                description={draft.late?.on
                  ? `On: from ${draft.late.at}, every row still held is sold once its bid falls ${draft.late.pct || '…'}% under its best bid since then. Reaches rows already bought.`
                  : 'Off: rows with no target are held to 17:29. (Replay 13 Oct – 16 Dec, 16:30 / 30%: −₹267 net, ₹1.3k less loss.)'}
              />
              {draft.late?.on && (
                <div className="grid grid-cols-2 gap-2">
                  <Field who={who} label="From" name="Late trail from" type="time" value={draft.late.at} onChange={(v) => set({ late: { ...draft.late!, at: v } })} />
                  <Field who={who} label="Under the best" name="Late trail %" step={5} unit="%" value={draft.late.pct} onChange={(v) => set({ late: { ...draft.late!, pct: v } })} />
                </div>
              )}
            </Section>
            <Section title="Buying">
              <Switch
                label="Buy at once" checked={draft.fast === true} onCheckedChange={(v) => set({ fast: v })} className="py-0"
                description={draft.fast
                  ? 'On: sent the moment the burst is counted, at the offer + 5%, chased to + 15% -- the price has no time to run.'
                  : 'Off: sent at the next minute, at the offer + 2%, chased to + 10%. (22 Dec 10:56: 48 s late, paid + 10%. 10-second book, 27 bursts: at once 27 of 27 bought, worst + 7.4%; next minute 26 of 27, worst + 13.4%.)'}
              />
            </Section>
            <Section title="Repeats">
              <Switch
                label="First burst a side only" checked={draft.firstOnly === true} onCheckedChange={(v) => set({ firstOnly: v })} className="py-0"
                description={draft.firstOnly
                  ? 'On: a side\'s second burst in the same session is skipped (like 16 Dec 12:37).'
                  : 'Off: every burst bought. (Replay, rule 1: on = −₹7.5k: 4 Nov\'s second burst made +₹9.5k.)'}
              />
            </Section>
          </div>
          {read.setting && <InWords>{burstBuyWords(read.setting)}</InWords>}
        </>
      )}
      <p aria-label="Burst buy accounts" className="m-0 text-[11.5px] text-muted-foreground">
        One setting for the whole desk: {accounts.length ? `every account (${accounts.map((a) => a.name).join(', ')})` : 'every account'} buys the rows&apos; lots.
      </p>
      <SaveBar
        why={read.why} refusal={refusal} dirty={!sameDraft(draft, kept)} busy={busy} can={read.setting !== null} danger={goingLive} saveLabel={goingLive ? 'Save — live orders' : 'Save'}
        onSave={() => void save()} onCancel={() => { setDraft(kept); setRefusal(null); }}
      />
      {(data.totals.open > 0 || appliedNote) && (
        <p role="status" aria-label="Open burst buys and this save" className="m-0 rounded-md bg-[var(--line-soft)] px-2.5 py-1.5 text-[11.5px] text-muted-foreground">
          {appliedNote ?? `${data.totals.open} burst buy${data.totals.open === 1 ? ' is' : 's are'} open: Save changes ${data.totals.open === 1 ? 'its' : 'their'} SL, target and trail at once (lots stay as bought).`}
        </p>
      )}
      <ListHead title="Buys, every account" label="Burst buys over" days={days} onDays={setDays} />
      <Buys v={data} accounts={accounts} />
    </section>
  );
}
