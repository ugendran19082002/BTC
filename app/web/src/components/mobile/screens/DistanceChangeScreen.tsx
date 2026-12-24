import { ArrowDown, ArrowRight, ArrowUp, Minus } from 'lucide-react';
import { getDistanceChange, type DistanceChangeRow, type DistanceSide } from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';
import { clock } from '@/lib/format';
import { points, signedPoints } from '@/lib/price-change';
import { cn } from '@/lib/utils';
import { usePhoneData } from '@/components/mobile/phone-context';
import { nextSettlement } from '@/components/mobile/settlement';
import { Empty, Loading, Panel } from '@/components/mobile/parts';
import { useDistanceRef } from '@/components/mobile/distance-ref';

/**
 * Distance changes (owner, 23 Dec 2026: "price changes mobile side irukalaa, athu maari 0.14 delta changes CE side PE side
 * time wise ... mobile side only"): the Price changes screen's shape for the 0.14-delta strike's distance from BTC. Now,
 * each side on its own; then the desk's marks and each window back, every line from → now in points, and the change.
 *
 * A distance that shrinks is the strike coming closer to BTC -- the side's sales in more danger -- so it reads red; one
 * that grows reads green. Read-only, from `/api/distance-change`; asked again every thirty seconds.
 */
const TONE = { closer: 'text-[var(--down)]', further: 'text-[var(--up)]', flat: 'text-muted-foreground' } as const;
const ICON = { closer: ArrowDown, further: ArrowUp, flat: Minus } as const;
const SAID = { closer: 'closer', further: 'further', flat: 'no change' } as const;
const pct = (n: number | null) => (n === null ? '—' : `${n.toFixed(2)}%`);
const wayOf = (d: number | null) => (d === null || Math.round(d) === 0 ? 'flat' : d < 0 ? 'closer' : 'further') as keyof typeof TONE;
export const rowLabel = (r: Pick<DistanceChangeRow, 'minutes' | 'mark'>) =>
  r.mark === 'entry' ? 'Since entry' : r.mark === 'dayStart' ? 'Last settlement' : r.minutes === null ? '—' : r.minutes >= 60 ? `${r.minutes / 60}h` : `${r.minutes}m`;

export function DistanceChangeScreen() {
  const p = usePhoneData();
  const fills = (p.status?.open ?? []).filter((t) => t.position !== 0).flatMap((t) => t.fills.map((f) => f.ts)).filter((v) => v > 0);
  const entryMs = fills.length ? Math.min(...fills) : null;
  const expiryTs = Math.round(nextSettlement(p.now) / 1000);
  // The delta chosen on Home's distance card (24 Dec 2026), 0.14 unless changed there.
  const [ref] = useDistanceRef();
  const res = usePoll(() => getDistanceChange(entryMs, expiryTs, ref), 30_000, { deps: [entryMs, expiryTs, ref] });
  const d = res.data && Array.isArray(res.data.rows) ? res.data : null;
  const marks = d?.rows.filter((r) => r.mark !== null) ?? [];
  const windows = d?.rows.filter((r) => r.mark === null) ?? [];

  return (
    <>
      <Panel>
        <span className="flex items-baseline justify-between gap-2 text-[13px] text-muted-foreground">
          <span>{d ? d.ref : ref} delta strike from BTC now</span>
          {d?.now.at != null && <span className="tabular-nums text-[var(--time)]">{clock(d.now.at)}</span>}
        </span>
        {!d ? <Loading error={res.error} what="the distances" /> : (
          <div className="mt-1 grid grid-cols-2 gap-3" aria-label="Distance now">
            <NowSide name="CE" pts={d.now.cePts} pc={d.now.ce} />
            <NowSide name="PE" pts={d.now.pePts} pc={d.now.pe} />
          </div>
        )}
        {d?.now.spot != null && <div className="mt-1 text-[12.5px] text-muted-foreground">BTC <span className="tabular-nums text-foreground">{points(d.now.spot)}</span>{d.expiry && <> · contract {d.expiry}</>}</div>}
      </Panel>

      {d && (
        <>
          {marks.length > 0 && (
            <Panel title="Since the desk's marks" right={<span className="text-[11.5px] text-muted-foreground">from → now</span>}>
              <ul className="m-0 list-none divide-y divide-[var(--line-soft)] p-0">{marks.map((r) => <Row key={r.mark!} r={r} now={d.now} expiry={d.expiry} />)}</ul>
            </Panel>
          )}
          <Panel title="Each window back" right={<span className="text-[11.5px] text-muted-foreground">from → now</span>}>
            {windows.length === 0 ? <Empty>No record yet.</Empty> : (
              <ul className="m-0 list-none divide-y divide-[var(--line-soft)] p-0" aria-label="Distance change by window">
                {windows.map((r) => <Row key={r.minutes!} r={r} now={d.now} expiry={d.expiry} />)}
              </ul>
            )}
          </Panel>
          <p className="m-0 px-1 text-[12px] text-muted-foreground">
            How far the {d.ref} delta strike sits from BTC, each side on its own, in points of BTC at that minute (the per cent beside).
            Red: the strike came closer to BTC; green: it moved away. A line marked "day before" read the contract that ended at the last 17:30.
          </p>
        </>
      )}
    </>
  );
}

function NowSide({ name, pts, pc }: { name: string; pts: number | null; pc: number | null }) {
  return (
    <div aria-label={`${name} ${pts === null ? 'no reading' : `${points(pts)} points, ${pct(pc)}`}`}>
      <div className="text-[12px] font-semibold text-muted-foreground">{name}</div>
      <div className="text-[26px] font-semibold leading-tight tabular-nums">{points(pts)}<span className="ml-1 text-[12px] font-medium text-muted-foreground">pts</span></div>
      <div className="text-[12.5px] tabular-nums text-muted-foreground">{pct(pc)}</div>
    </div>
  );
}

/** One window or mark: its name and time, then a line for each side -- from → now in points and the change. */
function Row({ r, now, expiry }: { r: DistanceChangeRow; now: DistanceSide; expiry: string | null }) {
  const other = r.expiry !== null && expiry !== null && r.expiry !== expiry;
  return (
    <li className="py-2.5" aria-label={rowLabel(r)}>
      <div className="flex items-baseline justify-between gap-3">
        <span className="min-w-0 truncate">
          <span className="text-[15px] font-semibold">{rowLabel(r)}</span>
          <span className="ml-2 text-[12px] tabular-nums text-[var(--time)]">{clock(r.at ?? r.asked)}</span>
          {other && <span className="ml-2 rounded bg-[var(--panel-3)] px-1 text-[11px] text-muted-foreground">day before</span>}
        </span>
      </div>
      <Side name="CE" from={r.cePts} to={now.cePts} fromPc={r.ce} toPc={now.ce} />
      <Side name="PE" from={r.pePts} to={now.pePts} fromPc={r.pe} toPc={now.pe} />
    </li>
  );
}

function Side({ name, from, to, fromPc, toPc }: { name: string; from: number | null; to: number | null; fromPc: number | null; toPc: number | null }) {
  const change = from === null || to === null ? null : to - from;
  const way = wayOf(change);
  const Icon = ICON[way];
  return (
    <div className="mt-1 flex items-center justify-between gap-3 text-[13px] tabular-nums" aria-label={`${name}: ${change === null ? 'no record' : `${SAID[way]} ${signedPoints(change)} points, from ${points(from)} to ${points(to)}`}`}>
      <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
        <span className="w-6 text-[12px] font-semibold">{name}</span>
        <span>{points(from)}</span>
        <ArrowRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
        <span className="font-medium text-foreground">{points(to)}</span>
        <span className="text-[11.5px]">({pct(fromPc)} → {pct(toPc)})</span>
      </span>
      <span className={cn('flex shrink-0 items-center gap-1 whitespace-nowrap font-semibold', TONE[way])}>
        {change !== null && <Icon aria-hidden="true" className="h-3.5 w-3.5" />}{signedPoints(change)}
      </span>
    </div>
  );
}
