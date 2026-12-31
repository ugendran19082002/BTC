import { useMemo, useState } from 'react';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { Download, RefreshCw } from 'lucide-react';
import { daysCsvUrl, getDays, getDeltaDays, getMtm } from '@/api/report';
import { getOrderHistory, getShownStatus } from '@/api/trade';
import { usePoll } from '@/hooks/usePoll';
import { useSynced } from '@/hooks/useSynced';
import { Switch } from '@/components/ui/switch';
import { DateRangePicker } from '@/components/ui/date-range-picker';
import { DayPicker } from '@/components/ui/day-picker';
import { PnlCalendar } from '@/components/report/PnlCalendar';
import { CumulativeChart } from '@/components/report/CumulativeChart';
import { MtmChart } from '@/components/report/MtmChart';
import { PnlKpiCards } from '@/components/report/PnlKpiCards';
import { WinLossAnalysis } from '@/components/report/WinLossAnalysis';
import { DailyPnlChart } from '@/components/report/DailyPnlChart';
import { PnlCurveChart } from '@/components/report/PnlCurveChart';
import { segGroup, segItem } from '@/components/ui/segment';
import { daysAgoIst, netOf, todayIst } from '@/lib/report';
import { inr, signedInr, signedUsd, usdToInr } from '@/lib/format';
import './pnl-dashboard.css';

/**
 * How the trading has actually gone.
 *
 * Professional Institutional P&L Dashboard:
 *   - Top KPI Strip: Total P&L, Realized, Unrealized, Today's, Week, Month, Max Drawdown
 *   - Win / Loss: Donut analysis with Count vs P&L views
 *   - Daily P&L: Interactive gradient bars with net badge & period picker
 *   - P&L Curve: Multi-series equity curves with crosshair & tooltip
 *   - Calendar & MTM: Detailed daily calendar and minute-by-minute intraday line
 */
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function ReportPanel() {
  const [from, setFrom] = useSynced('report:from', daysAgoIst(90));
  const [to, setTo] = useSynced('report:to', todayIst());
  const [includeCharges, setIncludeCharges] = useSynced('report:charges', true);
  const [day, setDay] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const validRange = DAY_RE.test(from) && DAY_RE.test(to) && from <= to;
  const days = usePoll(() => getDays(from, to), 60_000, { enabled: validRange, deps: [from, to] });
  // Delta's own record of the same days, for the chart's Delta P&L tab. It changes once a night, so every 5 minutes is plenty.
  const deltaDays = usePoll(() => getDeltaDays(from, to).catch(() => null), 300_000, { enabled: validRange, deps: [from, to] });
  const mtm = usePoll(() => getMtm(day), 60_000, { deps: [day] });
  // The live figures of the account being shown -- every trading account's added on "All accounts". It asked for
  // the default account's whichever tab was chosen, so the BUY account's page showed the SELL account's open P&L.
  const tradeStatus = usePoll(() => getShownStatus().catch(() => null), 15_000);
  const history = usePoll(() => getOrderHistory({ from, to }).catch(() => null), 60_000, { enabled: validRange, deps: [from, to] });

  const rows = days.data?.days ?? [];
  // The calendar's own Desk P&L / Delta P&L tabs, as on the Daily P&L card (owner, 31 Dec 2026: "desk tab, delta tab
  // venum ui already vachu iruka athu maari"): Delta's wallet record of the same days, or the desk's trades as before.
  // The same two tabs on the Profit and loss card (owner, 31 Dec 2026: "inikum tab venum"): its cards and totals of
  // Delta's wallet record, or of the desk's trades as before. Open P&L and today stay the desk's live figures.
  const [ovSource, setOvSource] = useSynced<'desk' | 'delta'>('report:overview-source', 'desk');
  const ovDelta = ovSource === 'delta';
  const ovRows = ovDelta ? (deltaDays.data?.days ?? []) : rows;
  const [calSource, setCalSource] = useSynced<'desk' | 'delta'>('report:calendar-source', 'desk');
  const calDelta = calSource === 'delta';
  const calRows = calDelta ? (deltaDays.data?.days ?? []) : rows;
  const orders = history.data?.trades ?? [];

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      await Promise.allSettled([
        days.refresh(),
        deltaDays.refresh(),
        tradeStatus.refresh(),
        history.refresh(),
        mtm.refresh(),
      ]);
    } finally {
      setIsRefreshing(false);
    }
  };

  const totals = useMemo(() => {
    const net = ovRows.reduce((n, r) => n + netOf(r, includeCharges), 0);
    const wins = ovRows.filter((r) => netOf(r, includeCharges) > 0).length;
    const best = ovRows.reduce<typeof ovRows[number] | null>((a, r) => (a === null || netOf(r, includeCharges) > netOf(a, includeCharges) ? r : a), null);
    const worst = ovRows.reduce<typeof ovRows[number] | null>((a, r) => (a === null || netOf(r, includeCharges) < netOf(a, includeCharges) ? r : a), null);
    const charges = ovDelta ? ovRows.reduce((n, r) => n + Math.max(0, r.chargesUsd), 0) : (days.data?.totals.chargesUsd ?? 0);
    return { net, wins, best, worst, charges };
  }, [ovRows, ovDelta, includeCharges, days.data]);

  const tone = (n: number | null | undefined) => n == null || n === 0 ? undefined : n > 0 ? 'up' : 'down';

  return (
    <div className="flex flex-col gap-3">
      {/* 1. Primary Controls & Top KPI Cards */}
      <CollapsibleCard id="pnl-overview" title="Profit and loss" right={
            <div className="flex items-center gap-2">
              <SourceTabs label="Profit and loss source" value={ovSource} onChange={setOvSource} />
              <span className="pnl-live-badge" title="Dynamic live stream from Delta Exchange">
                <span className="pnl-live-dot" /> Live
              </span>
              <button
                type="button"
                className="chain-chip"
                onClick={handleRefresh}
                title="Refresh live metrics"
                disabled={isRefreshing}
              >
                <RefreshCw size={12} className={isRefreshing ? 'animate-spin' : ''} aria-hidden /> Refresh
              </button>
              {validRange && (
                <a className="chain-chip" href={daysCsvUrl(from, to)} download>
                  <Download size={12} aria-hidden /> CSV
                </a>
              )}
            </div>
          }>

        <div className="report-controls">
          <DateRangePicker
            value={{ from, to }}
            onChange={(r) => { setFrom(r.from); setTo(r.to); }}
          />
          <div className="report-quick" role="group" aria-label="quick ranges">
            {[['7d', 7], ['30d', 30], ['90d', 90], ['1y', 365]].map(([l, n]) => (
              <button
                key={l}
                type="button"
                className={`chain-chip${from === daysAgoIst(n as number) && to === todayIst() ? ' on' : ''}`}
                aria-pressed={from === daysAgoIst(n as number) && to === todayIst()}
                onClick={() => { setFrom(daysAgoIst(n as number)); setTo(todayIst()); }}
              >
                {l}
              </button>
            ))}
          </div>
          <Switch
            className="report-charges"
            label="Include charges"
            description={includeCharges ? "Delta's fees and GST are taken off every day." : 'Before charges — the gross figure.'}
            checked={includeCharges}
            onCheckedChange={setIncludeCharges}
          />
        </div>

        {!validRange && <p className="m-0 mt-2 text-[12px] text-[var(--down)]">The start date must not be after the end date.</p>}
        {days.error && <p className="m-0 mt-2 text-[12px] text-[var(--down)]">{days.error.message}</p>}
        {/* A range past what the server reads at once (4 Nov 2026): said, never shown as the whole of it. */}
        {days.data?.truncated && (
          <p role="alert" className="m-0 mt-2 text-[12px] text-[var(--warn)]">More than 100,000 trades in this range: these figures are of the newest. Pick a shorter range for all of them.</p>
        )}

        {days.data && rows.length === 0 && (
          <div className="pnl-info-banner mt-2">
            No trade history recorded for this date range. All cards and charts will update dynamically in real time when trades are placed.
          </div>
        )}

        {ovDelta && (
          <p className="m-0 mt-2 text-[11.5px] text-muted-foreground" aria-label="Profit and loss Delta source note">
            {deltaDays.data
              ? "From Delta's own wallet record (fills, fees, funding), not the desk's trades. Today shows after tonight's read; open P&L and today's figure are the desk's live ones."
              : 'Reading Delta’s record…'}
          </p>
        )}

        {/* Top 7 KPI Cards Strip */}
        <div className="mt-3">
          <PnlKpiCards
            rows={ovRows}
            totalsNetUsd={totals.net}
            includeCharges={includeCharges}
            status={tradeStatus.data}
            orders={ovDelta ? undefined : orders}
            source={ovSource}
          />
        </div>

        {/* Summary Totals Bar (Preserved for accessibility & unit test contracts) */}
        <div className="report-totals" aria-label="totals">
          <Total label={includeCharges ? 'Net' : 'Gross'} value={signedInr(usdToInr(totals.net))} sub={signedUsd(totals.net)} tone={tone(totals.net)} big />
          <Total label="Charges" value={`−${inr(usdToInr(totals.charges))}`} sub={`${signedUsd(-totals.charges)}`} />
          <Total label="Days" value={String(ovRows.length)} sub={`${totals.wins} up · ${ovRows.length - totals.wins} down`} />
          <Total label="Best day" value={totals.best ? signedInr(usdToInr(netOf(totals.best, includeCharges))) : '—'} sub={totals.best?.day} tone="up" />
          <Total label="Worst day" value={totals.worst ? signedInr(usdToInr(netOf(totals.worst, includeCharges))) : '—'} sub={totals.worst?.day} tone="down" />
        </div>
      </CollapsibleCard>

      {/* 2. The days, the width of the page: a bar each -- booked and charges -- under the running total (6 Oct 2026). */}
      <div className="pnl-chart-full">
        <DailyPnlChart rows={rows} includeCharges={includeCharges} delta={deltaDays.data ?? null} />
      </div>

      {/* 3. Performance stats removed (owner, 31 Dec 2026: "deva ila"). */}

      {/* 4. The P&L curve beside the win / loss split. */}
      <div className="pnl-charts-row">
        <PnlCurveChart rows={rows} status={tradeStatus.data} />
        <WinLossAnalysis rows={rows} orders={orders} />
      </div>

      {/* 4. Calendar & Cumulative Progress Card */}
      <CollapsibleCard id="pnl-calendar" title="Trading Calendar & Running Progress" right={
            <SourceTabs label="Calendar P&L source" value={calSource} onChange={setCalSource} />
          }>
        {calDelta && (
          <p className="m-0 mb-2 text-[11.5px] text-muted-foreground" aria-label="Calendar Delta source note">
            {deltaDays.data
              ? "From Delta's own wallet record (fills, fees, funding), not the desk's trades. Today shows after tonight's read."
              : 'Reading Delta’s record…'}
          </p>
        )}
        <div className="report-grid">
          <div className="report-cal-wrap">
            <PnlCalendar rows={calRows} from={from} to={to} includeCharges={includeCharges} selected={day} onSelect={setDay} />
            <div className="pnl-key">
              <span><i className="pnl-day down l2" /> loss</span>
              <span><i className="pnl-day flat" /> flat</span>
              <span><i className="pnl-day up l2" /> profit</span>
              <span className="dim">tap a day to see its line below · IST days</span>
            </div>
          </div>
          <div className="report-line-wrap">
            <div className="report-sub">Running total</div>
            <CumulativeChart rows={calRows} includeCharges={includeCharges} />
          </div>
        </div>
      </CollapsibleCard>

      {/* 5. Intraday Minute-by-Minute MTM Card */}
      <CollapsibleCard id="pnl-mtm" title="The day, minute by minute" right={mtm.data && (
            // A calendar of the days that have a line (owner, 2 Oct 2026: "a date picker"), arrows to step
            // through them. Today is held as null, so the line follows the day over midnight.
            <DayPicker
              value={day ?? mtm.data.day}
              available={mtm.data.days}
              onChange={(d) => setDay(d === todayIst() ? null : d)}
            />
          )}>
        {mtm.error && <p className="m-0 text-[12px] text-[var(--down)]">{mtm.error.message}</p>}
        {mtm.data ? <MtmChart report={mtm.data} /> : <div className="pnl-empty">Loading…</div>}
        <p className="m-0 mt-2 text-[11.5px] leading-snug text-muted-foreground">
          Booked, plus what is open at the mark, less Delta's charges — the same number as the header,
          written down once a minute while something is on. Kept for ninety days.
        </p>
      </CollapsibleCard>
    </div>
  );
}

/** Desk P&L / Delta P&L, as on the Daily P&L card. */
function SourceTabs({ label, value, onChange }: { label: string; value: 'desk' | 'delta'; onChange: (v: 'desk' | 'delta') => void }) {
  return (
    <div role="tablist" aria-label={label} className={segGroup('sm', 'seg-tabs w-fit')}>
      {([['desk', 'Desk P&L'], ['delta', 'Delta P&L']] as const).map(([id, text]) => (
        <button key={id} type="button" role="tab" aria-selected={value === id} onClick={() => onChange(id)} className={segItem(value === id)}>
          {text}
        </button>
      ))}
    </div>
  );
}

function Total({ label, value, sub, tone, big }: {
  label: string; value: string; sub?: string; tone?: 'up' | 'down'; big?: boolean;
}) {
  return (
    <div className="report-total">
      <span className="report-total-label">{label}</span>
      <b className={`report-total-value${big ? ' big' : ''}${tone ? ` ${tone}` : ''}`}>{value}</b>
      {sub && <small className="report-total-sub">{sub}</small>}
    </div>
  );
}

