import type { ReactNode } from 'react';
import {
  getBtcLevelDelta, getCloseTogether, getDistanceDelta, getDistanceSkip, getFlowSkip, getLeveragePrice, getMoveExit, getSessionLoss,
  getClusterLots, getTrendGuard, getWeekdayLots, getWeekendDelta, getWipeSkip,
  type BtcLevelDeltaSetting, type ClusterLotsReading, type ClusterLotsSetting, type CloseTogetherSetting, type DistanceDeltaSetting, type DistanceSkipSetting, type FlowSkipSetting,
  type LeveragePriceSetting, type MoveExitSetting, type SessionLossSetting, type TrendGuardSetting, type WeekdayLotsSetting, type WeekendDeltaSetting, type WipeSkipSetting,
  type BtcLevelReading, type DistanceReading, type DistanceSkipReading, type FlowSkipReading, type TrendGuardReading, type WeekdayLotsReading, type WeekendDeltaReading, type WipeSkipReading,
} from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';
import { cn } from '@/lib/utils';
import { usePhoneData } from '@/components/mobile/phone-context';
import { Empty, Panel, Pill } from '@/components/mobile/parts';
import { LOT_DAY_ROWS, lotsWord } from '@/components/trade/WeekdayLotsCard';
import { daysWord } from '@/components/trade/ClusterLotsCard';

/**
 * The account's settings on the phone, to read only (owner, 18 Dec 2026: "mobile view only ... option on pandra maari
 * vena"): each rule on or off and its figures, a line each. Nothing here is pressed or typed into, and nothing on this
 * screen can save: the same settings are changed on the desktop, in its Settings menu.
 */
export type Line = [label: string, value: string];
const n2 = (x: number) => x.toFixed(2);
const until = (to: string | null | undefined) => to ?? '17:30';
const hours = (from: string | null | undefined, to: string | null | undefined) => (!from && !to ? 'All day' : `${from ?? 'Start'}–${until(to)}`);
const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

export function sessionLines(s: SessionLossSetting): Line[] {
  return [
    ...s.sessions.map((r): Line => [`${r.from}–${r.to}`, r.unit === 'inr' ? rupees(r.limit) : `${r.limit}% of the "At most open" margin`]),
    ['New entries pause', s.pauseAt ? `at ${s.pauseAt}% of the limit` : 'Off'],
    ['Early square-off', s.soft ? `at ${s.soft.at}%: worst ${s.soft.share}% of positions` : 'Off'],
  ];
}
const moveWords = (r: { pct: number; minutes: number; nearPct: number }) => `${r.pct}% in ${r.minutes} min · strikes within ${r.nearPct}%`;
export function moveLines(s: MoveExitSetting): Line[] {
  const rows = s.sessions?.length ? s.sessions.map((r): Line => [hours(r.from, r.to), moveWords(r)]) : [[hours(s.from, s.to), moveWords(s)] as Line];
  return [
    ...rows,
    ['Skip when OI rises', s.oiSkip?.on ? `over ${s.oiSkip.pct}% in ${s.oiSkip.minutes} min` : 'Off'],
    ['Slow exit', s.slow?.on ? `${hours(s.slow.from, s.slow.to)} · ${moveWords(s.slow)}` : 'Off'],
  ];
}
export const weekendLines = (s: WeekendDeltaSetting): Line[] => [['Sat, Sun to 13:00', `delta ${n2(s.am)}`], ['Sat, Sun from 13:00', `delta ${n2(s.pm)}`]];
export const weekdayLotsLines = (s: WeekdayLotsSetting): Line[] => LOT_DAY_ROWS.map(([d, name]) => [name, s[d] === null ? "strategy's own" : lotsWord(s[d])]);
export const distanceLines = (s: DistanceDeltaSetting): Line[] => [
  [`${n2(s.zoneLo)}–${n2(s.zoneHi)}% from BTC`, `delta ${n2(s.zoneDelta)}`],
  [`Under ${n2(s.near)}% and ${n2(s.fall)} closer in 1 h`, `delta ${n2(s.fallDelta)}`],
];
export const distanceSkipLines = (s: DistanceSkipSetting): Line[] =>
  s.rows.map((r) => [`${r.from}–${until(r.to)}`, `no sale at ${r.atLeast}% or more${r.under !== null ? `, or under ${r.under}%` : ''}`]);
export const flowLines = (s: FlowSkipSetting): Line[] => [
  ['Hours', `${s.from}–${s.to}`],
  ['Funding line', s.funding.on ? `±${n2(s.funding.line)}` : 'Off'],
  ['Volume surge', s.volume.on ? `${s.volume.ratio}× or more` : 'Off'],
];
export const trendLines = (s: TrendGuardSetting): Line[] => [['BTC move', `${s.pct}% or more in ${s.minutes / 60} h`], ['From', s.from ?? 'all day']];
export const wipeLines = (s: WipeSkipSetting): Line[] => [
  ['Hours', `${s.from}–${s.to}`],
  ['Side nearly empty', `${s.maxOpen} or fewer open`],
  ['And volume', `${s.volRatio}× or less`],
  ['Or ATM IV up', `${s.ivPts} pts or more in ${s.ivMinutes} min`],
];
export const togetherLines = (s: CloseTogetherSetting): Line[] => [['One order from', `${s.min} trades`]];
export const levelLines = (s: BtcLevelDeltaSetting): Line[] => [
  ['High of the last', `${s.windowDays} days`],
  ...s.levels.map((l): Line => [`${l.from}% below or more`, s.sessions.map((x, i) => `${x.from}–${x.to} ${l.deltas[i] ?? 'own'}`).join(' · ')]),
];
export const leverageLines = (s: LeveragePriceSetting): Line[] => [
  ...[...s.rows].sort((a, b) => b.from - a.from).map((r): Line => [`Price $${r.from} or more`, `${r.leverage}×`]),
  ['Cheaper', `${s.below}×`],
  ['Each sale at its own price', s.follow ? 'On: the contract follows up' : 'Off'],
];

/** What each rule reads this minute and what it does with it, as the desktop's cards say it. */
const signed = (x: number, d = 2) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(d)}`;
const sides = (r: { skipCe: boolean; skipPe: boolean }) => (r.skipCe && r.skipPe ? 'CE and PE skipped' : r.skipCe ? 'CE skipped' : r.skipPe ? 'PE skipped' : 'both sides sell');
const pctOr = (x: number | null) => (x === null ? 'no reading' : `${n2(x)}%`);
export const distanceNow = (r: DistanceReading) => `${pctOr(r.now)} from BTC · ${r.by && r.delta !== null ? `delta ${n2(r.delta)}` : "strategy's own delta"}`;
export const distanceSkipNow = (r: DistanceSkipReading) => (r.row ? `CE ${pctOr(r.ce)}, PE ${pctOr(r.pe)} · ${sides(r)}` : 'no session now: nothing is skipped');
export const flowNow = (r: FlowSkipReading) =>
  `funding ${r.funding === null ? 'no reading' : signed(r.funding)}, volume ${r.volRatio === null ? 'no reading' : `${n2(r.volRatio)}×`} · ${r.inHours ? sides(r) : 'outside the hours'}`;
export const trendNow = (r: TrendGuardReading) => (r.movePct === null ? 'no BTC reading' : `BTC ${signed(r.movePct)}% · ${sides(r)}`);
export const wipeNow = (r: WipeSkipReading) => `open CE ${r.ce}, PE ${r.pe} · ${r.inHours ? sides(r) : 'outside the hours'}`;
export const weekendNow = (r: WeekendDeltaReading) => (!r.weekend ? 'a weekday' : r.delta !== null ? `delta ${n2(r.delta)}` : "strategy's own delta");
export const clusterLotsLines = (s: ClusterLotsSetting): Line[] => [['A burst', `${s.count}+ sales on one side in ${s.minutes} min`], ['Until', s.until], ['Strong burst', s.strong ? `${s.strong.count}+ in ${s.strong.minutes} min, ${lotsWord(s.strong.lots)}` : 'off'], ['Afternoon', s.pm ? `${s.pm.from} to ${s.pm.until}, ${s.pm.count ?? s.count}+ in ${s.pm.minutes ?? s.minutes} min, ${lotsWord(s.pm.lots ?? s.lots)}` : 'off'], ['Lots in a burst', lotsWord(s.lots)], ['Days', daysWord(s.days ?? [])]];
export const clusterLotsNow = (r: ClusterLotsReading) => (r.dayOn === false ? 'not one of its days' : r.inHours ? 'within its hours' : 'outside its hours');
export const weekdayLotsNow = (r: WeekdayLotsReading) => (r.lots === null ? `strategy's own${r.own === null ? '' : ` (${Number(r.own.toFixed(1))})`}` : lotsWord(r.lots));
export const levelNow = (r: BtcLevelReading) => `${r.below === null ? 'no high on record' : `BTC ${r.below.toFixed(1)}% below the high`} · ${r.delta === null ? "strategy's own delta" : `delta ${n2(r.delta)}`}`;

/** One rule: its name, ON or OFF, and -- while on -- its figures. */
function Rule({ name, on, off, lines }: { name: string; on: boolean; off: string; lines: Line[] }) {
  return (
    <section aria-label={name} className="grid min-w-0 gap-1">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="min-w-0 text-[14px] font-medium">{name}</span>
        <Pill tone={on ? 'up' : 'dim'}>{on ? 'ON' : 'OFF'}</Pill>
      </div>
      {on ? (
        <dl className="m-0 grid gap-1">
          {lines.map(([k, v], i) => (
            <div key={i} className="flex min-w-0 items-baseline justify-between gap-3 text-[12.5px] leading-snug">
              <dt className={cn('min-w-0 text-muted-foreground', k.length <= 18 && 'flex-none')}>{k}</dt>
              <dd className="m-0 min-w-0 text-right tabular-nums">{v}</dd>
            </div>
          ))}
        </dl>
      ) : <p className="m-0 text-[12.5px] leading-snug text-muted-foreground">{off}</p>}
    </section>
  );
}

/** One rule read from the desk; a failed read is said, never an empty or stale line. */
function Read<S extends { on: boolean }, R = never>({ name, get, off, lines, now }: {
  name: string; get: () => Promise<{ setting: S; reading?: R }>; off: string; lines: (s: S) => Line[]; now?: (r: R) => string;
}): ReactNode {
  const { data, error } = usePoll(get, 30_000);
  const s = data?.setting;
  // An answer of another shape (a server from before the rule) is no reading: said, never a throw that takes the screen down.
  if (!s || typeof s.on !== 'boolean') return <p className="m-0 text-[12.5px] text-muted-foreground">{name}: {error || data ? 'could not read' : 'reading…'}</p>;
  return <Rule name={name} on={s.on} off={off} lines={s.on ? [...lines(s), ...(now && data.reading ? [['Now', now(data.reading)] as Line] : [])] : []} />;
}

/** The Account screen's rules, of the one account shown. */
export function AccountSettingsView() {
  const p = usePhoneData();
  if (p.shown === 'all') return <Panel title="Settings"><Empty>Choose one account above to see its settings.</Empty></Panel>;
  return (
    <Panel title="Settings" right={<span className="text-[11.5px] text-muted-foreground">view only</span>}>
      {/* Keyed by the account: another account's figures are never shown under this one's name while its own are read. */}
      <div key={p.shown} className="grid gap-3 divide-y divide-[var(--line-soft)] [&>*+*]:pt-3">
        <Read name="Session loss limit" get={getSessionLoss} off="No session limit." lines={sessionLines} />
        <Read name="BTC-move exit" get={getMoveExit} off="Sales keep their own stops and targets." lines={moveLines} />
        <Read name="Weekend delta" get={getWeekendDelta} off="Weekends use each strategy's own delta." lines={weekendLines} now={weekendNow} />
        <Read name="Weekday lots" get={getWeekdayLots} off="Every day sells each strategy's own lots." lines={weekdayLotsLines} now={weekdayLotsNow} />
        <Read name="Sell burst lots" get={getClusterLots} off="Every sale at its own lots, burst or not." lines={clusterLotsLines} now={clusterLotsNow} />
        <Read name="Distance rule" get={getDistanceDelta} off="Each strategy's own delta at all distances." lines={distanceLines} now={distanceNow} />
        <Read name="Distance skip" get={getDistanceSkip} off="Sales are made at any distance." lines={distanceSkipLines} now={distanceSkipNow} />
        <Read name="Afternoon flow skip" get={getFlowSkip} off="Funding and volume are not checked." lines={flowLines} now={flowNow} />
        <Read name="4-hour trend guard" get={getTrendGuard} off="Long trends are not checked." lines={trendLines} now={trendNow} />
        <Read name="Wipe-out re-entry skip" get={getWipeSkip} off="A just-stopped side is sold again as usual." lines={wipeLines} now={wipeNow} />
        <Read name="Close stops together" get={getCloseTogether} off="The desk closes them one by one." lines={togetherLines} />
        <Read name="BTC-level delta" get={() => getBtcLevelDelta()} off="Each strategy's own delta at every BTC level." lines={levelLines} now={levelNow} />
      </div>
      <p className="m-0 mt-3 text-[12px] text-muted-foreground">Change these on the desktop, in the Settings menu.</p>
    </Panel>
  );
}

/** The leverage by option price, on the Strategies screen: one account's rows, or each account on or off. */
export function LeverageView() {
  const p = usePhoneData();
  const { data, error } = usePoll(getLeveragePrice, 60_000);
  const body = !data?.setting ? <p className="m-0 text-[12.5px] text-muted-foreground">Leverage by price: {error || data ? 'could not read' : 'reading…'}</p>
    : p.accountParam !== null ? <Rule name="Leverage by price" on={data.setting.on} off="Every sale goes out at 200×." lines={leverageLines(data.setting)} />
      : (
        <ul aria-label="Leverage by price, each account" className="m-0 grid list-none gap-1.5 p-0">
          {data.accounts.map((a) => (
            <li key={a.id} className="flex items-center justify-between gap-2 text-[14px]">
              <span className="min-w-0 truncate">{(p.trading ?? []).find((x) => x.id === a.id)?.name ?? `Account ${a.id}`}</span>
              <Pill tone={a.on ? 'up' : 'dim'}>{a.on ? 'ON' : 'OFF'}</Pill>
            </li>
          ))}
        </ul>
      );
  return (
    <Panel title="Leverage" right={<span className="text-[11.5px] text-muted-foreground">view only</span>}>
      {body}
      <p className="m-0 mt-2 text-[12px] text-muted-foreground">Change it on the desktop, in the Settings menu.</p>
    </Panel>
  );
}
