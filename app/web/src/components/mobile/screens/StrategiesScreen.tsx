import { memo, useEffect, useState } from 'react';
import { getActivity, getDaySignals, getStats, methodNames } from '@/api/phone';
import type { EntryMethodInfo } from '@/api/entry';
import type { SignalEntry, SignalReason, SignalRun, SignalTrade, StrategyRun } from '@/types/strategy';
import { usePoll } from '@/hooks/usePoll';
import { usePersisted } from '@/hooks/usePersisted';
import { clock, pct } from '@/lib/format';
import { daysAgoIst, todayIst } from '@/lib/report';
import { cn } from '@/lib/utils';
import { accountTag, groupOwnWords, groupSections, onCount } from '@/lib/strategy-groups';
import { OpenLimits } from '@/components/mobile/OpenLimits';
import { usePhoneData } from '@/components/mobile/phone-context';
import { Chip, Empty, ListButton, Loading, Panel, Pill, Rupees, Stat, Stats, When } from '@/components/mobile/parts';
import { GroupTag } from '@/components/strategy/GroupTag';
import { LeveragePriceCard } from '@/components/strategy/LeveragePrice';

/**
 * Strategies (6 Oct 2026, Level 2): what the strategies did today and why. The clock strategies' runs -- placed,
 * refused, failed, and the reason; every signal a signal strategy saw and whether it took it; the entry methods
 * that paid best and worst over 30 days; each strategy's state now. All in the server's own words.
 */

const RUN_TONE: Record<StrategyRun['status'], 'up' | 'down' | 'warn' | 'dim'> = { placed: 'up', refused: 'warn', failed: 'down', skipped: 'dim' };
const SIGNAL_WORD: Record<SignalRun['status'], { word: string; tone: 'up' | 'down' | 'warn' | 'dim' | 'accent' }> = {
  placed: { word: 'TAKEN', tone: 'up' },
  'would-place': { word: 'PAPER', tone: 'accent' },
  claimed: { word: 'TAKING', tone: 'accent' },
  refused: { word: 'REFUSED', tone: 'warn' },
  skipped: { word: 'SKIPPED', tone: 'dim' },
  failed: { word: 'FAILED', tone: 'down' },
};
/** Taken: an order placed, or -- live orders off -- written down as the order it would be. The rest were not taken, with why. */
const taken = (r: Pick<SignalRun, 'status'>) => r.status === 'placed' || r.status === 'would-place' || r.status === 'claimed';

/**
 * The signals' three tabs (owner, 10 Oct 2026: "all count, taken count, not taken count, in tabs, user friendly"):
 * equal tiles, the count over the word, as Positions' -- over the whole IST day, so the counts are the day's.
 */
type Feed = 'all' | 'taken' | 'not';
const FEEDS: { key: Feed; label: string; tone: string; none: string }[] = [
  { key: 'all', label: 'All', tone: 'text-foreground', none: 'No signal today yet.' },
  { key: 'taken', label: 'Taken', tone: 'text-[var(--up)]', none: 'No signal taken today.' },
  { key: 'not', label: 'Not taken', tone: 'text-[var(--warn)]', none: 'Every signal today was taken.' },
];
/**
 * Not taken, by why (owner, 20 Oct 2026: "Not taken tapped: sub-tabs -- the perp SL min not met, the perp TGT min not
 * met, max open full, and so on, all of them"): each kind of reason the server read from the row's sentence, in words.
 */
export const REASON_WORDS: Record<SignalReason, string> = {
  'sl-min': 'Perp SL under min', 'sl-max': 'Perp SL over max', 'tgt-min': 'Perp TGT under min', 'tgt-max': 'Perp TGT over max', 'score-min': 'Score under min',
  'own-max': 'Strategy max open full', 'desk-max': 'Account max open full', 'side-max': 'CE / PE limit full', 'strike-max': 'Strike max open full', 'side-off': 'Side switched off',
  'no-entry': 'No-entry window', late: 'Fill too old', over: 'Over before entry', premium: 'Premium too low', spread: 'Spread too wide',
  'no-strike': 'No strike to sell', margin: 'Not enough margin', 'loss-limit': 'Daily loss limit', 'no-board': 'No option board',
  delta: 'Delta refused', 'stale-quote': 'Quote too old', momentum: 'Momentum guard',
  // The entry guards of 21 Nov 2026, each its own tab (owner: "phone strategy menu not taken new tab add").
  'iv-spike': 'IV spike guard', 'thin-bid': 'Thin-bid guard',
  // 7 Dec 2026: the distance skip (Account tab), its own tab too.
  'distance-skip': 'Distance skip', 'flow-skip': 'Flow skip', 'trend-guard': '4-hour guard', 'wipe-skip': 'Wipe-out skip', other: 'Other',
};
type Why = SignalReason | 'any';
/**
 * Taken, by how it entered (owner, 2 Nov 2026: "taken click pana signal entry, reentry SL, reentry tgt tab varunum"): on
 * its own signal, or a re-entry after an option SL or target. The server says it of each row and counts the day; one from
 * before says neither, and the row's own sentence is read here as the server reads it.
 */
type EntryPick = SignalEntry | 'any';
const ENTRIES: { key: SignalEntry; label: string; none: string }[] = [
  { key: 'signal', label: 'Signal entry', none: 'No signal entry taken today.' },
  // Sold by buying back an open sale that had kept enough (17 Nov 2026: "swap entry add tab and list"): at a full cap, or
  // with swap on every signal (21 Nov 2026: those were counted as signal entries).
  { key: 'swap', label: 'Swap entry', none: 'No swap entry today: no open sale had kept enough to be bought back for a new one.' },
  { key: 'sl', label: 'Re-entry after SL', none: 'No re-entry after an SL taken today.' },
  { key: 'tgt', label: 'Re-entry after target', none: 'No re-entry after a target taken today.' },
];
const entryOf = (r: SignalTrade): SignalEntry => {
  if (r.entry) return r.entry;
  const head = r.detail.includes(' | ') ? r.detail.slice(0, r.detail.indexOf(' | ')) : r.detail;
  return / · re-entry after SL\b/.test(head) ? 'sl' : / · re-entry after target\b/.test(head) ? 'tgt'
    : / · (?:made room|swapped): bought back /.test(r.detail) ? 'swap' : 'signal';
};
/** Rows a tab shows at first, and each "Show more" adds. */
const PAGE = 40;

export function StrategiesScreen() {
  const p = usePhoneData();
  const act = usePoll(() => getActivity(p.accountParam), 20_000, { deps: [p.accountParam] });
  const month = usePoll(() => getStats(daysAgoIst(29, p.now), todayIst(p.now), p.accountParam), 300_000, { deps: [p.accountParam] });
  // The day's whole signal journal: `getActivity` carries only the latest sixty, any day -- too few to count by.
  const day = todayIst(p.now);
  const daySignals = usePoll(() => getDaySignals(day, p.accountParam), 20_000, { deps: [day, p.accountParam] });
  const [names, setNames] = useState<Map<string, EntryMethodInfo> | null>(null);
  useEffect(() => { methodNames().then(setNames).catch(() => setNames(new Map())); }, []);
  const [feed, setFeed] = usePersisted<Feed>('m-strategies-feed', 'all');
  const [whyPick, setWhyPick] = usePersisted<Why>('m-strategies-why', 'any');
  const [entryPick, setEntryPick] = usePersisted<EntryPick>('m-strategies-entry', 'any');
  const [limit, setLimit] = useState(PAGE);
  useEffect(() => { setLimit(PAGE); }, [feed, whyPick, entryPick]);

  const a = act.data;
  const today = a?.today ?? day;
  const nameOf = (id: string) => a?.strategies.find((x) => x.id === id)?.name ?? id;
  const methodOf = (id: string) => { const m = names?.get(id); return m ? `#${m.n} ${m.name}` : id; };
  const runs = (a?.runs ?? []).filter((r) => r.runDate === today);
  const all = daySignals.data?.trades ?? null;
  /*
   * Every count is the server's over the whole day (29 Oct 2026, owner: "Not taken count wrong, cross every value"):
   * the rows are the newest 2,000, and counted here a busy day lost its morning -- High read Taken 28 for 286. A
   * server from before counts sends none, and the rows are counted as before.
   */
  const served = daySignals.data?.counts ?? null;
  const tab = FEEDS.some((f) => f.key === feed) ? feed : 'all';
  const notTaken = (all ?? []).filter((r) => !taken(r));
  const reasonsOf = (r: SignalTrade): SignalReason[] => (r.reasons?.length ? r.reasons : ['other']);
  const takenN = served ? served.taken : all ? all.filter(taken).length : 0;
  const notTakenN = served ? served.notTaken : notTaken.length;
  const count: Record<Feed, number> = { all: served ? served.all : all?.length ?? 0, taken: takenN, not: notTakenN };
  // Not taken by why: each kind and how many it holds, most first; a signal with two is under both.
  const byWhy = (served
    ? Object.entries(served.byReason).filter((e): e is [SignalReason, number] => (e[1] ?? 0) > 0)
    : [...notTaken.reduce((m, r) => { for (const k of reasonsOf(r)) m.set(k, (m.get(k) ?? 0) + 1); return m; }, new Map<SignalReason, number>())])
    .sort((x, y) => y[1] - x[1]);
  const why = whyPick !== 'any' && byWhy.some(([k]) => k === whyPick) ? whyPick : 'any';
  // Taken by how it entered: the server's day counts, else the rows'.
  const takenRows = (all ?? []).filter(taken);
  // A server from before the swap kind counts none of it: 0, not blank.
  const takenBy: Record<SignalEntry, number> = served?.takenBy ? { ...served.takenBy, swap: served.takenBy.swap ?? 0 }
    : takenRows.reduce((m, r) => ({ ...m, [entryOf(r)]: m[entryOf(r)] + 1 }), { signal: 0, swap: 0, sl: 0, tgt: 0 });
  const entry = ENTRIES.some((e) => e.key === entryPick) ? entryPick : 'any';
  const inTab = tab === 'not' ? notTaken.filter((r) => why === 'any' || reasonsOf(r).includes(why))
    : tab === 'taken' ? takenRows.filter((r) => entry === 'any' || entryOf(r) === entry)
      : all ?? [];
  const signals = inTab.slice(0, limit);
  // How many the tab holds over the day, against the rows here: more, and the screen says the list is the newest.
  const tabN = tab === 'not' ? (why === 'any' ? notTakenN : byWhy.find(([k]) => k === why)?.[1] ?? 0)
    : tab === 'taken' && entry !== 'any' ? takenBy[entry] : count[tab];
  const none = tab === 'taken' && entry !== 'any' ? ENTRIES.find((e) => e.key === entry)!.none : FEEDS.find((f) => f.key === tab)!.none;
  // Under Taken, how many were real orders; under Not taken, why -- each a count.
  const real = served ? served.placed : (all ?? []).filter((r) => r.status === 'placed').length;
  const tradesToday = runs.filter((r) => r.status === 'placed').length + real;
  const methods = month.data?.byMethod ?? [];

  if (!a) return <Panel><Loading error={act.error} what="the strategies" /></Panel>;
  return (
    <>
      <Stats cols={3}>
        <Stat label="Active">{a.strategies.filter((s) => s.enabled).length} of {a.strategies.length}</Stat>
        <Stat label="Signals">{all ? count.all : '…'}</Stat>
        <Stat label="Trades today">{tradesToday}</Stat>
      </Stats>
      {!a.schedulerOn && <p className="m-0 rounded-md bg-[var(--warn-bg)] px-3 py-2 text-[13.5px] text-[var(--warn)]">The scheduler is off: no strategy enters or exits on its own.</p>}
      {/* The limits on open trades -- the cap, and each side's own under it -- as bars (components/mobile/OpenLimits). */}
      <OpenLimits shown={p.accountParam === null ? null : a} />

      {/* The leverage each sale goes out at, by the option's price (17 Dec 2026): set here too, on an account's own view. */}
      <Panel title="Leverage by price">
        <LeveragePriceCard key={p.accountParam ?? 'all'} several={p.accountParam === null} accounts={p.trading ?? []} />
      </Panel>

      <Panel title="Today's runs">
        {runs.length === 0 ? <Empty>No scheduled run today yet.</Empty> : (
          <ul className="m-0 list-none divide-y divide-[var(--line-soft)] p-0">
            {runs.map((r) => (
              <li key={r.id} className="py-2">
                <span className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-[14.5px] font-medium">{nameOf(r.strategyId)}</span>
                    <GroupTag strategyId={r.strategyId} />
                  </span>
                  <Pill tone={RUN_TONE[r.status]}>{r.status.toUpperCase()}</Pill>
                </span>
                <span className="block text-[12.5px] leading-snug text-muted-foreground"><When>{clock(r.at)}</When> · {r.detail}</span>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel title="Signals today">
        <div role="group" aria-label="Which signals" className="grid grid-cols-3 gap-1.5">
          {FEEDS.map((f) => {
            const on = tab === f.key;
            const n = count[f.key];
            return (
              <button
                key={f.key} type="button" aria-pressed={on} aria-label={`${f.label} ${all ? n : 'reading'}`} onClick={() => setFeed(f.key)}
                className={cn('flex h-14 min-w-0 flex-col items-center justify-center rounded-lg border border-solid px-1 font-[inherit]',
                  on ? 'border-foreground/60 bg-muted' : 'border-border bg-transparent')}
              >
                <span className={cn('text-[17px] font-semibold leading-tight tabular-nums', !all || n === 0 ? 'text-muted-foreground' : f.tone)}>{all ? n : '…'}</span>
                <span className={cn('max-w-full truncate text-[12px]', on ? 'text-foreground' : 'text-muted-foreground')}>{f.label}</span>
              </button>
            );
          })}
        </div>
        {all && tab === 'taken' && (
          <div role="group" aria-label="Taken, how it entered" className="-mx-1 mt-2 flex gap-1.5 overflow-x-auto px-1 pb-1">
            <Chip on={entry === 'any'} onClick={() => setEntryPick('any')}>All taken {takenN}</Chip>
            {ENTRIES.map((e) => <Chip key={e.key} on={entry === e.key} onClick={() => setEntryPick(e.key)}>{e.label} {takenBy[e.key]}</Chip>)}
          </div>
        )}
        {all && tab === 'taken' && takenN > 0 && (
          <p className="m-0 mt-1 text-[12.5px] text-muted-foreground">{real} real order{real === 1 ? '' : 's'} · {takenN - real} paper (live orders off)</p>
        )}
        {all && tab === 'not' && byWhy.length > 0 && (
          <>
            <div role="group" aria-label="Not taken, why" className="-mx-1 mt-2 flex gap-1.5 overflow-x-auto px-1 pb-1">
              <Chip on={why === 'any'} onClick={() => setWhyPick('any')}>Any reason {notTakenN}</Chip>
              {byWhy.map(([k, n]) => <Chip key={k} on={why === k} onClick={() => setWhyPick(k)}>{REASON_WORDS[k]} {n}</Chip>)}
            </div>
            <p className="m-0 mt-1 text-[12px] text-muted-foreground">
              {why === 'any' ? 'Tap a reason for its signals alone.' : `${tabN} not taken for: ${REASON_WORDS[why]}.`}
              {byWhy.reduce((a, [, n]) => a + n, 0) > notTakenN ? ' A signal with two reasons is under both.' : ''} The full reason is on each row.
            </p>
          </>
        )}
        {!all ? <Loading error={daySignals.error} what="today's signals" /> : signals.length === 0 ? <Empty>{none}</Empty> : (
          <ul className="m-0 mt-1 list-none divide-y divide-[var(--line-soft)] p-0" aria-label="Signals">
            {signals.map((r) => (
              <SignalRow key={r.id} r={r} method={methodOf(r.method)} strategy={nameOf(r.strategyId)} openTrade={p.openTrade} />
            ))}
          </ul>
        )}
        {/* Said, not cut off: how many of the tab are showing, and the rest a tap away. */}
        {inTab.length > signals.length && (
          <button
            type="button" onClick={() => setLimit((l) => l + PAGE)}
            className="m-0 mt-2 flex h-11 w-full appearance-none items-center justify-center rounded-lg border border-solid border-border bg-transparent font-[inherit] text-[13.5px] text-foreground"
          >
            Show {Math.min(PAGE, inTab.length - signals.length)} more · {signals.length} of {inTab.length}
          </button>
        )}
        {/* The counts are the day's; the list is its newest 2,000 -- said where they part, never left to look wrong. */}
        {all && tabN > inTab.length && (
          <p className="m-0 mt-2 text-[12px] text-muted-foreground">
            The newest {inTab.length.toLocaleString('en-IN')} of {tabN.toLocaleString('en-IN')} are listed; the counts are the whole day&apos;s.
          </p>
        )}
      </Panel>

      {methods.length > 0 && (
        <Panel title="Methods, 30 days" right={<span className="whitespace-nowrap text-[11.5px] text-muted-foreground">after charges</span>}>
          <ul className="m-0 list-none divide-y divide-[var(--line-soft)] p-0">
            {[...methods.slice(0, 3), ...(methods.length > 3 ? methods.slice(-Math.min(3, methods.length - 3)) : [])].map((g, i) => (
              <li key={g.key} className="flex items-center justify-between gap-3 py-2">
                <span className="min-w-0">
                  <span className="block truncate text-[14px] font-medium">{i < 3 ? '▲' : '▼'} {g.name ?? methodOf(g.key)}</span>
                  <span className="block text-[12px] text-muted-foreground">{g.trades} trades · win {g.winRate !== null ? pct(g.winRate, 0) : '—'}</span>
                </span>
                <Rupees usd={g.netUsd} signed size="sm" />
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {/*
        Listed by group (owner, 10 Oct 2026), as on the desk: each group with how many are on, its strategies under
        it, then those in none. Read only here -- groups are made, switched and cloned on the desk. A server from
        before groups sends none, and the list is the one list it was.
      */}
      <Panel title="Each strategy now">
        {groupSections(a.strategies, a.groups ?? []).map((sec) => {
          const n = onCount(sec.strategies);
          return (
            <section key={sec.group?.id ?? 'no-group'} aria-label={sec.group ? `group ${sec.group.name}` : 'not in a group'}>
              {(a.groups?.length ?? 0) > 0 && (
                <h3 className="m-0 mt-2 flex items-center justify-between gap-2 border-b border-solid border-[var(--line)] pb-1 text-[13px] font-semibold first:mt-0">
                  <span className="min-w-0 truncate">
                    {sec.group ? sec.group.name : 'Not in a group'}
                    {sec.group && p.accountParam === null && accountTag(sec.group) && (
                      <span className="ml-1.5 text-[11.5px] font-normal text-muted-foreground">{accountTag(sec.group)}</span>
                    )}
                  </span>
                  <span className={cn('flex-none text-[12px] font-normal tabular-nums', n.on > 0 ? 'text-[var(--up)]' : 'text-muted-foreground')}>
                    {n.of === 0 ? 'empty' : `${n.on} of ${n.of} on`}
                  </span>
                </h3>
              )}
              {/* Its own limits, read only (8 Nov 2026): set on the desk; none of its own, nothing said -- the account's. */}
              {sec.group && groupOwnWords(sec.group.own).length > 0 && (
                <p aria-label={`own limits of ${sec.group.name}`} className="m-0 mt-1 text-[12px] leading-snug text-[var(--accent)]">
                  Own limits: {groupOwnWords(sec.group.own).join(' · ')}
                  {sec.group.own?.maxOpen != null && sec.group.openNow ? <span className="text-muted-foreground"> · {sec.group.openNow.all} of {sec.group.own.maxOpen} open</span> : null}
                </p>
              )}
              <ul className="m-0 list-none divide-y divide-[var(--line-soft)] p-0">
                {sec.strategies.map((s) => (
                  <li key={s.id} className="py-2">
                    <span className="flex items-center justify-between gap-2">
                      <span className="truncate text-[14.5px] font-medium">{s.name}</span>
                      {s.enabled ? <Pill tone="up">ON</Pill> : <Pill tone="dim">OFF</Pill>}
                    </span>
                    <span className="block text-[12.5px] leading-snug text-muted-foreground">
                      {s.config.trigger === 'signal' ? 'Signals' : `Clock ${s.config.entryTime}`}
                      {s.open ? ` · ${s.open.trades} open` : ''} · {s.status}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </Panel>
    </>
  );
}

/** One signal: what, when, which strategy, and what became of it. Memoised: the list redraws with the clock, unchanged. */
const SignalRow = memo(function SignalRow({ r, method, strategy, openTrade }: {
  r: SignalTrade; method: string; strategy: string; openTrade: (tradeId: string) => void;
}) {
  const w = SIGNAL_WORD[r.status];
  const body = (
    <>
      <span className="flex items-center justify-between gap-2">
        <span className="truncate text-[14px] font-medium">
          <span className={r.dir === 1 ? 'text-[var(--up)]' : 'text-[var(--down)]'}>{r.dir === 1 ? '▲ BUY' : '▼ SELL'}</span> {method}
        </span>
        <Pill tone={w.tone}>{w.word}</Pill>
      </span>
      <span className="block text-[12.5px] leading-snug text-muted-foreground"><When>{clock(r.at)}</When> · {r.tf} · {strategy} <GroupTag strategyId={r.strategyId} /> · {r.detail}</span>
    </>
  );
  return (
    <li>
      {r.tradeId
        ? <ListButton onClick={() => openTrade(r.tradeId!)} label={`Signal ${method}: open its trade`}>{body}</ListButton>
        : <div className="py-2.5">{body}</div>}
    </li>
  );
});
