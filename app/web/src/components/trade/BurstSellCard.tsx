import { useEffect, useState } from 'react';
import { getBurstSell, saveBurstSell, type BurstSellRow, type BurstSellSetting, type BurstSellView } from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';
import { Switch } from '@/components/ui/switch';
import { AccountPick, Field, HM, HitsNow, InWords, ListHead, ModeBadge, SaveBar, Section, Segments, SizeBands, Tiles, TradeCard, bandLots, fromSessionStart, money, nameIn, readSize, sizeDraftOf, sizeWords, useNarrow, type Names, type SizeDraft } from '@/components/trade/burst-parts';
import { clock, inr, strike as strikeWords } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * The burst sell (owner, 17 Dec 2026: "burst buy maari burst Sell menu vachu build panu, add Leverage 20×"; "sell burst la
 * margin amount needs account wise mention panu"): at a burst -- its own trigger and checks since 17 Dec 2026 -- the OTHER side's deep option is sold. One
 * setting for the whole desk. Paper: each sale is priced and followed on the 10-second book, nothing is sent. Live ("sell
 * burst live now podu ... add paper tab live"): a real sale on Delta on each account, its stop resting there.
 *
 * The margin is worked out from what is typed, before it is saved: BTC ÷ leverage for each lot, at each time band's lots,
 * for each account, beside the account's free balance.
 */
type Text = Record<'hits' | 'windowMin' | 'flowMax' | 'blowMax' | 'volMax' | 'moveMax' | 'move15Max' | 'ivMax' | 'rearmMin' | 'delta' | 'deltaElse' | 'deltaElse2' | 'leverage' | 'lots' | 'maxOpen' | 'maxPerDay' | 'stopPct' | 'costAfterPct' | 'trailAfter' | 'trailOver' | 'targetPct' | 'firstEntry' | 'lastEntry', string>;
type Draft = Text & { on: boolean; mode: BurstSellSetting['mode']; accounts: number[] | null; size: SizeDraft };
/** Lots by time as the replay found it: 150% before 11:00, then 100%. */
const SIZE_BANDS = [{ until: '11:00', pct: '150' }, { until: '', pct: '100' }];
/** BTC in a contract, and how far the option may rise before Delta closes the sale: half of BTC ÷ leverage (server trading/margin.ts). */
const CONTRACT_BTC = 0.001;
const ROOM_SHARE = 0.5;
/** The stop is held within this share of the way to the close-out (server strategy/burst-sell.ts, `SELL_STOP_ROOM`). */
const STOP_ROOM = 0.9;
/** The dearest deep option the replay sold, as a share of BTC: over it, a stop pulled in is no longer rare. */
const DEEP_PRICE = 0.046;

const str = (n: number | null | undefined) => (n == null ? '' : String(n));
const toDraft = (s: BurstSellSetting): Draft => ({
  on: s.on, mode: s.mode, hits: String(s.hits), windowMin: String(s.windowMin), rearmMin: String(s.rearmMin),
  flowMax: str(s.flowMax), blowMax: str(s.blowMax), volMax: str(s.volMax), moveMax: str(s.moveMax), move15Max: str(s.move15Max), ivMax: str(s.ivMax), delta: String(s.delta), deltaElse: str(s.deltaElse), deltaElse2: str(s.deltaElse2), leverage: String(s.leverage), lots: String(s.lots), accounts: s.accounts?.length ? [...s.accounts] : null,
  maxOpen: str(s.maxOpen), maxPerDay: str(s.maxPerDay),
  stopPct: String(s.stopPct), costAfterPct: str(s.costAfterPct), trailAfter: str(s.trail?.afterPct), trailOver: str(s.trail?.overLowPct), targetPct: str(s.targetPct),
  size: sizeDraftOf(s.sizeByTime, SIZE_BANDS), firstEntry: s.firstEntry ?? '', lastEntry: s.lastEntry,
});

/** The draft as a setting; null while a figure will not read (said in `why`). Blank: none. */
export function fromSellDraft(d: Draft): { setting: BurstSellSetting | null; why: string | null } {
  const n = (v: string) => (v.trim() === '' ? NaN : Number(v));
  const within = (v: string, lo: number, hi: number) => Number.isFinite(n(v)) && n(v) >= lo && n(v) <= hi;
  const whole = (v: string, lo: number, hi: number) => within(v, lo, hi) && Number.isInteger(n(v));
  const blank = (v: string) => v.trim() === '';
  const no = (why: string) => ({ setting: null, why });
  if (!whole(d.hits, 10, 2_000)) return no('The hits are a whole number, 10 to 2,000.');
  if (!whole(d.windowMin, 1, 30)) return no('The hits are counted over 1 to 30 whole minutes.');
  if (!whole(d.rearmMin, 0, 600)) return no('Again on the same side after 0 to 600 whole minutes.');
  if (!blank(d.flowMax) && !within(d.flowMax, 0, 100)) return no('The flow line is 0 to 100, or blank (not checked).');
  if (!blank(d.blowMax) && !within(d.blowMax, 0, 10_000)) return no('The blown-up line is 0% to 10,000%, or blank (not checked).');
  if (!blank(d.volMax) && !within(d.volMax, 0.5, 100)) return no('The volume line is 0.5 to 100 times, or blank (not checked).');
  if (!blank(d.moveMax) && !within(d.moveMax, 0, 50)) return no('The 4-hour move line is 0% to 50%, or blank (not checked).');
  if (!blank(d.move15Max) && !within(d.move15Max, 0, 20)) return no('The 15-minute move line is 0% to 20%, or blank (not checked).');
  if (!blank(d.ivMax) && !within(d.ivMax, 1, 500)) return no('The IV line is 1% to 500%, or blank (not checked).');
  if (!HM.test(d.lastEntry)) return no('The last sale is a time, HH:MM.');
  if (!blank(d.firstEntry)) {
    if (!HM.test(d.firstEntry)) return no('The first sale is a time, HH:MM, or blank (from the session\'s start).');
    if (fromSessionStart(d.firstEntry) >= fromSessionStart(d.lastEntry)) return no('The first sale comes before the last sale (the session runs 17:30 to 17:29).');
  }
  if (!within(d.delta, 0.5, 0.99)) return no('The delta is 0.50 to 0.99.');
  if (!blank(d.deltaElse) && !(within(d.deltaElse, 0.5, 0.99) && n(d.deltaElse) < n(d.delta))) return no('The delta to take instead is 0.50 or more and under the delta, or blank (skip).');
  if (!blank(d.deltaElse2) && !(within(d.deltaElse2, 0.5, 0.99) && n(d.deltaElse2) < n(d.deltaElse))) return no('The last delta to take is 0.50 or more and under the one before it, or blank (skip).');
  if (!whole(d.leverage, 1, 200)) return no('The leverage is a whole number, 1 to 200.');
  if (!whole(d.lots, 1, 500)) return no('The lots are a whole number, 1 to 500.');
  if (!blank(d.maxOpen) && !whole(d.maxOpen, 1, 100)) return no('The most open at once is a whole number, 1 to 100, or blank (no limit).');
  if (!blank(d.maxPerDay) && !whole(d.maxPerDay, 1, 100)) return no('The most sales a day is a whole number, 1 to 100, or blank (no limit).');
  if (!within(d.stopPct, 5, 300)) return no('The stop is 5% to 300% over the price sold.');
  if (!blank(d.costAfterPct) && !within(d.costAfterPct, 1, 95)) return no('The stop goes to the price sold after the offer is 1% to 95% under it, or blank (never).');
  const trail = !blank(d.trailAfter) || !blank(d.trailOver);
  if (trail && (!within(d.trailAfter, 1, 95) || !within(d.trailOver, 1, 500))) return no('The trail starts 1% to 95% under the price sold and stays 1% to 500% over the lowest offer, or both blank.');
  if (!blank(d.targetPct) && !within(d.targetPct, 1, 99)) return no('The target is 1% to 99% under the price sold, or blank (none).');
  const size = d.size.on ? readSize(d.size) : null;
  if (size?.why) return no(size.why);
  return {
    setting: {
      on: d.on, mode: d.mode, hits: n(d.hits), windowMin: n(d.windowMin), rearmMin: n(d.rearmMin),
      flowMax: blank(d.flowMax) ? null : n(d.flowMax), blowMax: blank(d.blowMax) ? null : n(d.blowMax), volMax: blank(d.volMax) ? null : n(d.volMax),
      moveMax: blank(d.moveMax) ? null : n(d.moveMax), move15Max: blank(d.move15Max) ? null : n(d.move15Max), ivMax: blank(d.ivMax) ? null : n(d.ivMax), delta: n(d.delta), ...(blank(d.deltaElse) ? {} : { deltaElse: n(d.deltaElse) }), ...(blank(d.deltaElse2) ? {} : { deltaElse2: n(d.deltaElse2) }), leverage: n(d.leverage), lots: n(d.lots), ...(d.accounts?.length ? { accounts: [...d.accounts].sort((x, y) => x - y) } : {}),
      ...(blank(d.maxOpen) ? {} : { maxOpen: n(d.maxOpen) }), ...(blank(d.maxPerDay) ? {} : { maxPerDay: n(d.maxPerDay) }),
      stopPct: n(d.stopPct), costAfterPct: blank(d.costAfterPct) ? null : n(d.costAfterPct), trail: trail ? { afterPct: n(d.trailAfter), overLowPct: n(d.trailOver) } : null, targetPct: blank(d.targetPct) ? null : n(d.targetPct),
      ...(size?.bands ? { sizeByTime: size.bands } : {}), ...(blank(d.firstEntry) ? {} : { firstEntry: d.firstEntry }), lastEntry: d.lastEntry,
    },
    why: null,
  };
}

const exitWords = (s: BurstSellSetting) => [
  s.targetPct === null ? 'no target' : `target −${s.targetPct}%`,
  `stop +${s.stopPct}%`,
  ...(s.costAfterPct === null ? [] : [`at the price sold once ${s.costAfterPct}% under it`]),
  ...(s.trail === null ? [] : [`then ${s.trail.overLowPct}% over the lowest from −${s.trail.afterPct}%`]),
].join(', ');
/** The limits in words; none set: ''. */
const limitWords = (s: BurstSellSetting) => [
  s.maxOpen == null ? '' : `${s.maxOpen} open at once`,
  s.maxPerDay == null ? '' : `${s.maxPerDay} a day`,
].filter(Boolean).join(' and ');
/** Its own checks in words; none set: ''. */
const sellChecks = (s: BurstSellSetting) => [
  s.flowMax === null ? '' : `the flow is calm (under ${s.flowMax})`,
  s.blowMax === null ? '' : `the side is not blown up (its 07:00 delta-0.14 strike up ${s.blowMax}% or less)`,
  s.volMax === null ? '' : `the last 15 minutes' volume is not over ${s.volMax}× its 4-hour normal`,
  s.moveMax === null ? '' : `BTC has not already moved over ${s.moveMax}% that way in the last 4 hours`,
  s.move15Max === null ? '' : `BTC has not already moved over ${s.move15Max}% that way in the last 15 minutes`,
  s.ivMax === null ? '' : `the at-the-money IV is not over ${s.ivMax}%`,
].filter(Boolean).map((x) => ` and ${x}`).join('');
export const burstSellWords = (s: BurstSellSetting) =>
  `When ${s.hits} of the desk's sales on one side (all accounts together) are stopped out or BTC-move exited within ${s.windowMin} min${sellChecks(s)}, the OTHER side's option nearest delta ${s.delta} is sold${s.deltaElse == null ? '' : ` (none within 0.10 of it: the one nearest ${s.deltaElse}${s.deltaElse2 == null ? '' : `, else ${s.deltaElse2}`})`}: puts stopped, a call; calls stopped, a put. ` +
  `${s.lots} lots on ${s.accounts?.length ? 'each account chosen' : 'every account'} at ${s.leverage}×, at the bid${s.sizeByTime?.length ? ` (lots by time: ${sizeWords(s.sizeByTime)})` : ''}. ` +
  `Bought back at the stop, ${s.stopPct}% over the price sold${s.costAfterPct === null ? '' : `; once the offer is ${s.costAfterPct}% under it, the stop goes to the price sold`}${s.trail === null ? '' : `; from ${s.trail.afterPct}% under it, the stop stays ${s.trail.overLowPct}% over the lowest offer`}${s.targetPct === null ? '' : `; or at ${s.targetPct}% under the price sold`}; else at the session's end. ` +
  `The stop is always kept inside the price where Delta would close the sale. One sale a burst; the same side again after ${s.rearmMin} min; ${s.firstEntry ? `no sale before ${s.firstEntry} or ` : 'no sale '}from ${s.lastEntry}. ` +
  (limitWords(s) ? `At most ${limitWords(s)} on each account; a burst over that is skipped. ` : '') +
  (s.mode === 'live'
    ? 'Live: a real sale on Delta on each account, 2% under the bid with 30 s to fill (sent again up to twice, never more than 10% under the first bid), its stop resting at Delta from the fill. It counts in the session loss limit, as every sale does.'
    : 'Paper: nothing is sent to Delta.');

/** The margin of `lots` at a leverage, in dollars: BTC ÷ leverage for each lot. */
export const marginUsd = (spot: number, leverage: number, lots: number) => spot / leverage * CONTRACT_BTC * lots;

/** What each account needs to hold the sale: at each time band's lots, beside its free balance now. */
function Margin({ v, setting: s, accounts }: { v: BurstSellView; setting: BurstSellSetting; accounts: Names }) {
  const narrow = useNarrow();
  const { spot } = v.reading;
  const on = v.accounts.filter((a) => !s.accounts?.length || s.accounts.includes(a.id));
  const nameOf = nameIn(accounts);
  if (spot === null || !(spot > 0)) return <p className="m-0 text-[12px] text-muted-foreground">No BTC price right now: the margin cannot be worked out.</p>;
  if (!on.length) return <p className="m-0 text-[12px] text-muted-foreground">None of the accounts chosen is running.</p>;
  const bands = (s.sizeByTime?.length ? s.sizeByTime : [{ until: null, pct: 100 }]).map((b, i, all) => {
    const lots = bandLots(s.lots, b.pct);
    return { title: all.length === 1 ? 'Margin needed' : b.until === null ? `From ${all[i - 1]!.until}` : `Before ${b.until}`, lots, usd: marginUsd(spot, s.leverage, lots) };
  });
  const most = Math.max(...bands.map((b) => b.usd));
  const rupees = (usd: number) => inr(usd * v.usdInr);
  const need = (b: (typeof bands)[number], times = 1) => (
    <span className="tabular-nums"><b className="font-semibold">{rupees(b.usd * times)}</b> <span className="text-muted-foreground">${(b.usd * times).toFixed(2)} · {b.lots * times} lots</span></span>
  );
  const free = (usd: number | null) => (usd === null ? <span className="text-muted-foreground">not read yet</span> : <span className="tabular-nums">{rupees(usd)} <span className="text-muted-foreground">${usd.toFixed(2)}</span></span>);
  const enough = (usd: number | null) => (usd === null ? '—' : usd >= most
    ? <span className="text-[var(--up)]">Enough, uses {Math.max(1, Math.round(most / usd * 100))}%</span>
    : <span className="font-semibold text-[var(--down)]">Short by {rupees(most - usd)}</span>);
  const per = (
    <p className="m-0 text-[11.5px] leading-snug text-muted-foreground">
      One lot at {s.leverage}×: {rupees(marginUsd(spot, s.leverage, 1))} (${marginUsd(spot, s.leverage, 1).toFixed(2)}), with BTC at ${strikeWords(Math.round(spot))}. Free balance is what is left after the desk&apos;s open sales.
    </p>
  );
  if (narrow) {
    return (
      <>
        <ul aria-label="Burst sell margin" className="m-0 grid list-none gap-2 p-0">
          {on.map((a) => <TradeCard key={a.id} head={nameOf(a.id)} right={<span className="text-[12px] font-normal">{enough(a.freeUsd)}</span>} pairs={[]} foot={<span className="grid gap-1 text-foreground">{bands.map((b) => <span key={b.title} className="flex justify-between gap-2"><span className="text-muted-foreground">{b.title}</span>{need(b)}</span>)}<span className="flex justify-between gap-2"><span className="text-muted-foreground">Free now</span>{free(a.freeUsd)}</span></span>} />)}
        </ul>
        <p className="m-0 text-[12px]">All {on.length}: {bands.map((b, i) => <span key={b.title}>{i ? ' · ' : ''}{b.title.toLowerCase()} {rupees(b.usd * on.length)}</span>)}</p>
        {per}
      </>
    );
  }
  const cell = 'px-1.5 py-1.5 text-left font-normal';
  return (
    <>
      <div className="overflow-x-auto">
        <table aria-label="Burst sell margin" className="w-full border-collapse text-[12.5px]">
          <thead>
            <tr className="border-b border-solid border-border text-[11.5px] text-muted-foreground">
              <th className={cell}>Account</th>{bands.map((b) => <th key={b.title} className={cell}>{b.title}</th>)}<th className={cell}>Free now</th><th className={cell}>Enough?</th>
            </tr>
          </thead>
          <tbody>
            {on.map((a) => (
              <tr key={a.id} className="border-b border-solid border-[var(--line-soft)]">
                <td className={cn(cell, 'font-medium')}>{nameOf(a.id)}</td>{bands.map((b) => <td key={b.title} className={cell}>{need(b)}</td>)}<td className={cell}>{free(a.freeUsd)}</td><td className={cell}>{enough(a.freeUsd)}</td>
              </tr>
            ))}
            {on.length > 1 && <tr className="font-medium"><td className={cell}>All {on.length}</td>{bands.map((b) => <td key={b.title} className={cell}>{need(b, on.length)}</td>)}<td className={cell} colSpan={2} /></tr>}
          </tbody>
        </table>
      </div>
      {per}
    </>
  );
}

/** Where Delta would close the sale at the leverage, and whether the stop fits inside it. */
function CloseOut({ spot, setting: s }: { spot: number | null; setting: BurstSellSetting }) {
  if (spot === null || !(spot > 0)) return null;
  const room = spot * ROOM_SHARE / s.leverage;
  const fits = room * STOP_ROOM / (s.stopPct / 100);
  const tight = fits < spot * DEEP_PRICE;
  return (
    <p aria-label="Burst sell close-out" role={tight ? 'alert' : undefined} className={cn('m-0 rounded-md px-2.5 py-1.5 text-[11.5px] leading-snug', tight ? 'bg-[var(--warn-bg)] text-[var(--warn)]' : 'bg-[var(--line-soft)] text-muted-foreground')}>
      At {s.leverage}×, Delta would close the sale once the option is {strikeWords(Math.round(room))} points over the price sold (BTC about {(ROOM_SHARE / s.leverage * 100).toFixed(1)}% against it).{' '}
      {tight
        ? `The ${s.stopPct}% stop only fits on options sold under ${strikeWords(Math.round(fits))}; on dearer ones it is pulled in and is hit much sooner. Use a lower leverage.`
        : `The ${s.stopPct}% stop comes first on options sold up to ${strikeWords(Math.round(fits))}.`}
    </p>
  );
}

function Now({ v }: { v: BurstSellView }) {
  // A server from before its own trigger sends `rules` instead: read as not watching, never a broken screen.
  const r = v.reading.trigger ?? null;
  return (
    <div aria-label="Burst sell now" role="group" className="grid gap-2">
      {r
        ? <HitsNow label="Burst sell hits now" need={r.need} windowMin={r.windowMin} hits={r.hits} last={r.lastTrigger} watching={v.reading.watching} note={v.setting.on ? undefined : 'off'} />
        : <p className="m-0 text-[12px] text-muted-foreground">Not watching on this process.</p>}
    </div>
  );
}

function Totals({ v }: { v: BurstSellView }) {
  const t = v.totals, mode = v.setting.mode === 'live' ? 'live' : 'paper';
  return (
    <Tiles label="Burst sell totals" items={[
      { name: v.days === 1 ? `Net today (${mode})` : `Net, ${v.days} days (${mode})`, value: money(t.net), note: `${t.closed} closed (${t.wins} won)` },
      { name: 'Open now', value: t.open, note: t.open ? <>{money(t.openNet)} at the offer</> : 'none held' },
      { name: 'Bursts sold', value: t.bursts, note: `${t.sales} sale${t.sales === 1 ? '' : 's'} · ${t.skipped} skipped` },
      { name: 'Margin held', value: inr(t.marginInr), note: 'by the open sales' },
    ]} />
  );
}

const EXIT_WORDS: Record<string, string> = { target: 'Target', stop: 'Stop', cost: 'Stop at cost', trail: 'Trailed stop', liquidation: 'Liquidation', end: 'Session end', desk: 'Closed by the desk' };
const held = (b: BurstSellRow) => b.status === 'open' || b.status === 'closing';
const LiveTag = ({ b }: { b: BurstSellRow }) => (b.mode === 'live' ? <span className="ml-1 rounded bg-[var(--down)] px-1 text-[10px] font-semibold text-background">LIVE</span> : null);
const pct = (n: number | null, d: number) => (n === null ? '—' : `${n > 0 ? '+' : ''}${n.toFixed(d)}%`);

function Sales({ v, accounts }: { v: BurstSellView; accounts: Names }) {
  const narrow = useNarrow();
  const nameOf = nameIn(accounts);
  if (!v.sales.length) return <p className="m-0 text-[12px] text-muted-foreground">No burst {v.days === 1 ? 'today' : `in the last ${v.days} days`}.</p>;
  const when = (b: BurstSellRow) => <>{clock(b.triggerAt)}{v.days > 1 && <span className="text-muted-foreground"> {new Date(b.triggerAt + 19_800_000).toISOString().slice(5, 10)}</span>}</>;
  const checks = (b: BurstSellRow) => `Hits ${b.hits} · flow ${b.flow === null ? '—' : b.flow.toFixed(2)} · 07:00 Δ0.14 ${pct(b.blow, 0)} · BTC 4h ${pct(b.move4h, 2)} · BTC 15m ${pct(b.move15 ?? null, 2)} · vol × ${b.vol === null ? '—' : b.vol.toFixed(2)} · IV ${b.iv == null ? '—' : `${b.iv.toFixed(1)}%`}`;
  /** The burst buy's rule a sale followed, on a record from before its own trigger (17 Dec 2026). */
  const followed = (b: BurstSellRow) => (b.ruleNo === 1 || b.ruleNo === 2 ? ` · R${b.ruleNo}` : '');
  const out = (b: BurstSellRow) => (b.status === 'open' ? 'Open' : b.status === 'closing' ? 'Closing…' : EXIT_WORDS[b.exitWhy ?? ''] ?? b.exitWhy ?? '—');
  if (narrow) {
    return (
      <ul aria-label="Burst sales" className="m-0 grid list-none gap-2 p-0">
        {v.sales.map((b) => (b.status === 'skipped'
          ? <TradeCard key={b.id} head={<>{when(b)}{b.account === null ? '' : ` · ${nameOf(b.account)}`} · {b.burst} burst{followed(b)}<LiveTag b={b} /></>} right={<span className="text-muted-foreground">Skipped</span>} pairs={[]} foot={<>{b.skipWhy ?? '—'}<br />{checks(b)}</>} />
          : (
            <TradeCard
              key={b.id} head={<>{when(b)} · {b.account === null ? '—' : nameOf(b.account)} · {b.side} sold<LiveTag b={b} /></>} right={money(b.status === 'closed' ? b.netInr : b.openNetInr)} foot={`${b.burst} burst${followed(b)} · ${checks(b)}`}
              pairs={[
                ['Strike', <>{b.strike === null ? '—' : strikeWords(b.strike)}{b.delta !== null && ` Δ${Math.abs(b.delta).toFixed(2)}`}</>],
                ['Lots', b.lots ?? '—'],
                ['Sold', `${b.entry?.toFixed(1) ?? '—'} at ${clock(b.entryAt)}`],
                held(b) ? ['Offer now', b.askNow?.toFixed(1) ?? '—'] : ['Back', `${b.exit?.toFixed(1) ?? '—'} at ${clock(b.exitAt)}`],
                [b.status === 'open' ? 'Stop now' : 'Out by', b.status === 'open' ? b.stopNow?.toFixed(1) ?? '—' : out(b)],
                ['Margin', `${inr(b.marginInr)} at ${b.leverage ?? '—'}×`],
              ]}
            />
          )))}
      </ul>
    );
  }
  const cell = 'px-1.5 py-1.5 text-left font-normal';
  return (
    <div className="overflow-x-auto">
      <table aria-label="Burst sales" className="w-full border-collapse text-[12px]">
        <thead>
          <tr className="border-b border-solid border-border text-[11px] text-muted-foreground">
            <th className={cell}>Trigger</th><th className={cell}>Account</th><th className={cell}>Burst</th><th className={cell}>Hits</th><th className={cell}>Sold</th><th className={cell}>Lots</th><th className={cell}>Margin</th>
            <th className={cell}>Price sold</th><th className={cell}>Stop now</th><th className={cell}>Bought back</th><th className={cell}>Out by</th><th className={cn(cell, 'text-right')}>Net ₹</th>
          </tr>
        </thead>
        <tbody>
          {v.sales.map((b) => (
            <tr key={b.id} className="border-b border-solid border-[var(--line-soft)] tabular-nums">
              <td className={cn(cell, 'whitespace-nowrap')}>{when(b)}</td>
              <td className={cell}>{b.account === null ? 'All' : nameOf(b.account)}<LiveTag b={b} /></td>
              <td className={cell} title={checks(b)}>{b.burst}{followed(b) && <span className="text-muted-foreground">{followed(b)}</span>}</td>
              <td className={cell}>{b.hits}</td>
              {b.status === 'skipped' ? (
                <td className={cn(cell, 'text-muted-foreground')} colSpan={8}>Skipped: {b.skipWhy ?? '—'}</td>
              ) : (
                <>
                  <td className={cell}>{b.side} {b.strike === null ? '—' : strikeWords(b.strike)}{b.delta !== null && <span className="text-muted-foreground"> Δ{Math.abs(b.delta).toFixed(2)}</span>}</td>
                  <td className={cell}>{b.lots ?? '—'}</td>
                  <td className={cell}>{inr(b.marginInr)} <span className="text-muted-foreground">{b.leverage ?? '—'}×</span></td>
                  <td className={cell}>{b.entry?.toFixed(1) ?? '—'} <span className="text-muted-foreground">{clock(b.entryAt)}</span></td>
                  <td className={cell}>{b.stopNow?.toFixed(1) ?? '—'}</td>
                  <td className={cell}>{held(b) ? <span className="text-muted-foreground">offer {b.askNow?.toFixed(1) ?? '—'}</span> : <>{b.exit?.toFixed(1) ?? '—'} <span className="text-muted-foreground">{clock(b.exitAt)}</span></>}</td>
                  <td className={cell}>{out(b)}</td>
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

const reading = (error: Error | null | undefined) => <p className="m-0 text-[12px] text-muted-foreground">{error ? `Burst sell: ${error.message}` : 'Reading the burst sell…'}</p>;
const readable = (v: BurstSellView) => !!v.setting && Array.isArray(v.sales) && !!v.reading && Array.isArray(v.accounts);

/** The burst sell at a glance, for the phone: to read only. */
export function BurstSellStatus({ accounts = [] }: { accounts?: Names }) {
  const [days, setDays] = useState<number>(1);
  const { data, error } = usePoll(() => getBurstSell(days), 15_000, { deps: [days] });
  if (!data) return reading(error);
  if (!readable(data)) return <p className="m-0 text-[12px] text-muted-foreground">Burst sell: not on this server yet.</p>;
  const s = data.setting;
  return (
    <section aria-label="Burst sell status" className="grid min-w-0 gap-2.5">
      <p className="m-0 text-[12.5px] leading-relaxed">
        <ModeBadge on={s.on} mode={s.mode} /> <span className="text-muted-foreground">Δ{s.delta}{s.deltaElse != null && ` (else ${s.deltaElse}${s.deltaElse2 == null ? '' : `, else ${s.deltaElse2}`})`} · {s.leverage}× · {s.lots} lots an account · {exitWords(s)}{limitWords(s) && ` · at most ${limitWords(s)}`}</span>
      </p>
      <Now v={data} />
      <Totals v={data} />
      <h3 className="m-0 mt-1 text-[13.5px] font-semibold">Margin each account needs</h3>
      <Margin v={data} setting={s} accounts={accounts} />
      <ListHead title="Sales" label="Burst sales over" days={days} onDays={setDays} />
      <Sales v={data} accounts={accounts} />
    </section>
  );
}

/** The burst sell's screen: on or off, the hits now, what it made, the margin each account needs, the setting, the sales. */
export function BurstSellCard({ accounts = [] }: { accounts?: Names }) {
  const who = 'Burst sell';
  const [days, setDays] = useState<number>(1);
  const { data, error, refresh } = usePoll(() => getBurstSell(days), 15_000, { deps: [days] });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => { if (data && readable(data) && !draft) setDraft(toDraft(data.setting)); }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  if (data && !readable(data)) return <p className="m-0 text-[12px] text-muted-foreground">Burst sell: not on this server yet.</p>;
  if (!data || !draft) return reading(error);

  const kept = toDraft(data.setting);
  const set = (patch: Partial<Draft>) => setDraft((d) => d && ({ ...d, ...patch }));
  const text = (k: keyof Text) => ({ who, value: draft[k], onChange: (v: string) => set({ [k]: v } as Partial<Draft>) });
  const read = fromSellDraft(draft);
  const live = draft.mode === 'live';
  const goingLive = draft.on && live && !(kept.on && kept.mode === 'live');
  const shown = read.setting ?? data.setting;
  const save = async () => {
    if (!read.setting) return;
    setBusy(true); setRefusal(null);
    try {
      const r = await saveBurstSell(read.setting);
      setDraft(toDraft(r.setting));
      await refresh();
    } catch (e) {
      setRefusal((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label={who} className="grid min-w-0 gap-2.5">
      <Switch
        label={`Burst sell (${live ? 'LIVE' : 'paper'})`} checked={draft.on} onCheckedChange={(v) => set({ on: v })} className="py-0"
        description={draft.on ? 'On: when the desk\'s sales on one side are stopped out together, the other side\'s deep option is sold.' : 'Off: nothing is sold or written down.'}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Segments label="Burst sell mode" value={draft.mode} options={[['paper', 'Paper'], ['live', 'Live', true]]} onChange={(m) => set({ mode: m })} />
        <p className={cn('m-0 min-w-[220px] flex-1 rounded-md px-2.5 py-1.5 text-[11.5px] leading-snug', live ? 'bg-[var(--down-bg)] text-[var(--down)]' : 'bg-[var(--line-soft)] text-muted-foreground')}>
          {live
            ? 'Live: a real sale on Delta on each account, at the leverage below, its stop resting at Delta from the fill. An account short of margin is skipped. Real money; a loss counts in the session loss limit.'
            : 'Paper: each sale is priced on the 10-second book and followed to its exit. No order is sent to Delta and no margin is used.'}
        </p>
      </div>
      <Now v={data} />
      <Totals v={data} />
      <Section title="Margin each account needs" hint={live ? 'Held by Delta while the sale is open, at the lots and leverage below.' : 'If the sale were real, at the lots and leverage below.'}>
        <Margin v={data} setting={shown} accounts={accounts} />
        <CloseOut spot={data.reading.spot} setting={shown} />
      </Section>
      <div className="grid gap-2.5 lg:grid-cols-2">
        <Section title="What is sold" hint="The other side of the burst, at the bid.">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <Field {...text('leverage')} label="Leverage" unit="×" />
            <Field {...text('lots')} label="Lots an account" name="Lots" step={5} />
            <Field {...text('delta')} label="Delta" step={0.01} />
            <Field {...text('deltaElse')} label="If none, delta" name="Delta else" hint="skip" step={0.01} />
            <Field {...text('deltaElse2')} label="If none again" name="Delta else 2" hint="skip" step={0.01} />
          </div>
          <AccountPick label="Burst sell accounts" value={draft.accounts} accounts={accounts} onChange={(v) => set({ accounts: v })} />
          <SizeBands
            who={who} size={draft.size} lots={Number(draft.lots) || 0} onChange={(size) => set({ size })}
            on="On: the lots × the time band's % at the sale." off="Off: the same lots at any time."
          />
        </Section>
        <Section title="When to sell" hint="Its own trigger: how many of the desk's stops on one side make a burst, and between which times it is sold. The two limits are for each account.">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <Field {...text('hits')} label="Hits (all accounts)" name="Hits" />
            <Field {...text('windowMin')} label="Within min" unit="min" />
            <Field {...text('rearmMin')} label="Again after" unit="min" />
            <Field {...text('firstEntry')} label="First sale" type="time" />
            <Field {...text('lastEntry')} label="Last sale" type="time" />
            <Field {...text('maxPerDay')} label="Most sales a day" name="Max a day" hint="no limit" />
            <Field {...text('maxOpen')} label="Most open at once" name="Max open" hint="no limit" />
          </div>
        </Section>
      </div>
      <Section title="Skip the burst when" hint="Its own checks, judged on the side whose sales were stopped. Blank: not checked.">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
          <Field {...text('flowMax')} label="Flow at or over" name="Flow under" hint="off" step={0.1} />
          <Field {...text('blowMax')} label="Blown up over" name="Blown up" hint="off" step={5} unit="%" />
          <Field {...text('volMax')} label="Volume over" name="Volume" hint="off" step={0.1} unit="×" />
          <Field {...text('moveMax')} label="BTC 4h move over" name="4h move" hint="off" step={0.1} unit="%" />
          <Field {...text('move15Max')} label="BTC 15-min move over" name="15-min move" hint="off" step={0.1} unit="%" />
          <Field {...text('ivMax')} label="IV over" name="IV" hint="off" step={1} unit="%" />
        </div>
      </Section>
      <Section title="When it is bought back" hint="The stop only ever comes down. Blank: none. With no target, the sale runs to its stop or the session's end (17:29).">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
          <Field {...text('stopPct')} label="Stop over the sale" name="Stop" step={5} unit="%" />
          <Field {...text('costAfterPct')} label="Stop to cost once down" name="Cost after" hint="never" step={5} unit="%" />
          <Field {...text('trailAfter')} label="Trail once down" name="Trail after" hint="off" step={5} unit="%" />
          <Field {...text('trailOver')} label="Trail over the lowest" name="Trail over low" hint="off" step={5} unit="%" />
          <Field {...text('targetPct')} label="Target under the sale" name="Target" hint="none" step={5} unit="%" />
        </div>
      </Section>
      <InWords>{burstSellWords(shown)}</InWords>
      <SaveBar why={read.why} refusal={refusal} dirty={JSON.stringify(draft) !== JSON.stringify(kept)} busy={busy} can={read.setting !== null} danger={goingLive} saveLabel={goingLive ? 'Save — live orders' : 'Save'} onSave={() => void save()} onCancel={() => { setDraft(kept); setRefusal(null); }} />
      <ListHead title="Sales, every account" label="Burst sales over" days={days} onDays={setDays} />
      <Sales v={data} accounts={accounts} />
    </section>
  );
}
