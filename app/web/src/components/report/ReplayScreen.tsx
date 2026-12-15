import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  EXIT_KINDS, EXIT_LABEL, askRun, cancelRun, getCompare, getRuns, getTimeline, getTrades,
  type Compare, type CompareDay, type DaySummary, type ExitKind, type Range, type ReplayRun, type ReplayTrade, type SettingChange, type Side,
} from '@/api/replay';
import { DateRangePicker, istToday } from '@/components/ui/date-range-picker';
import { Empty, Loading, Panel, When } from '@/components/mobile/parts';
import { clock, inr, signedInr, stamp } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * The Replay menu (owner, 15 Dec 2026): "real trades left, replay right, net / profit / loss / trades / SL hits / BTC
 * move exits / slow move exits counted and valued, a count clicked opens its trades with their in and out; same or
 * different; every day's setting changes as a timeline; a custom date filter; the 10-second book where it is kept,
 * else the 1-minute."
 *
 * The replay side is worked out by the replay worker -- each night after the session, by the button here, or the
 * backfill -- with the settings that were live on that day, and read here from what it stored. Rupees after charges.
 */

const shift = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const tone = (n: number) => (n > 0.5 ? 'text-[var(--up)]' : n < -0.5 ? 'text-[var(--down)]' : 'text-muted-foreground');
/** Under a rupee apart reads as the same. */
export const sameOrDiff = (real: number, replay: number | null): 'same' | 'better' | 'worse' | null =>
  replay === null ? null : Math.abs(replay - real) < 1 ? 'same' : replay > real ? 'better' : 'worse';
const DIFF_LABEL = { same: 'same', better: 'replay better', worse: 'replay worse' } as const;
const pctText = (x: number) => `${(x * 100).toFixed(1)}%`;

export type Opened = { from: string; to: string; by: ExitKind | null; title: string };

type Line = { label: string; real: number; replay: number | null; money: boolean; open?: ExitKind | 'all'; better?: 'up' | 'down' };

/** The figures in rows: real, replay, the difference. A count is a button onto its trades. */
export function linesOf(real: DaySummary, replay: DaySummary | null): Line[] {
  const out: Line[] = [
    { label: 'Net', real: real.net, replay: replay?.net ?? null, money: true, better: 'up' },
    { label: 'Profit', real: real.profit, replay: replay?.profit ?? null, money: true, better: 'up' },
    { label: 'Loss', real: real.loss, replay: replay?.loss ?? null, money: true, better: 'up' },
    { label: 'Charges', real: -real.charges, replay: replay ? -replay.charges : null, money: true, better: 'up' },
    { label: 'Trades', real: real.trades, replay: replay?.trades ?? null, money: false, open: 'all' },
    { label: 'Win %', real: real.winPct, replay: replay?.winPct ?? null, money: false },
  ];
  for (const k of EXIT_KINDS) {
    const a = real.byExit[k], b = replay?.byExit[k];
    if (a.n === 0 && (!b || b.n === 0)) continue;
    out.push({ label: EXIT_LABEL[k], real: a.n, replay: b?.n ?? null, money: false, open: k });
    out.push({ label: `${EXIT_LABEL[k]} ₹`, real: a.inr, replay: b?.inr ?? null, money: true, better: 'up' });
  }
  return out;
}

function CompareTable({ real, replay, onOpen, note }: {
  real: DaySummary; replay: DaySummary | null; onOpen: (by: ExitKind | null, label: string) => void; note?: string;
}) {
  const lines = linesOf(real, replay);
  const fmt = (l: Line, v: number | null) => v === null ? '—' : l.money ? inr(v) : l.label === 'Win %' ? pctText(v) : v.toLocaleString('en-IN');
  const diff = (l: Line) => {
    if (l.replay === null) return '—';
    const d = l.replay - l.real;
    if (l.label === 'Win %') return `${d >= 0 ? '+' : ''}${(d * 100).toFixed(1)}`;
    return l.money ? signedInr(d) : `${d > 0 ? '+' : ''}${d.toLocaleString('en-IN')}`;
  };
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[420px] text-[13px] tabular-nums" aria-label="Real and replay">
        <thead>
          <tr className="text-[11px] uppercase tracking-[0.6px] text-muted-foreground">
            <th className="py-1 text-left font-medium" />
            <th className="py-1 text-right font-medium">Real</th>
            <th className="py-1 text-right font-medium">Replay</th>
            <th className="py-1 text-right font-medium">Replay − real</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => {
            const open = l.open;
            const cell = (v: number | null) => open && v !== null && v > 0
              ? <button type="button" className="cursor-pointer border-0 bg-transparent p-0 text-right font-[inherit] text-[var(--accent)] underline decoration-dotted"
                  onClick={() => onOpen(open === 'all' ? null : open, l.label)} aria-label={`Open ${l.label}`}>{fmt(l, v)}</button>
              : fmt(l, v);
            const d = l.replay === null ? 0 : l.replay - l.real;
            return (
              <tr key={l.label} className={cn('border-t border-border/50', l.label === 'Net' && 'font-semibold')}>
                <td className="py-1 pr-2 text-left text-muted-foreground">{l.label}</td>
                <td className={cn('py-1 text-right', l.money && tone(l.real))}>{cell(l.real)}</td>
                <td className={cn('py-1 text-right', l.money && l.replay !== null && tone(l.replay))}>{l.replay === null ? <span className="text-muted-foreground">not replayed</span> : cell(l.replay)}</td>
                <td className={cn('py-1 text-right', l.better && tone(d))}>{diff(l)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {note && <p className="m-0 mt-1 text-[12px] text-muted-foreground">{note}</p>}
    </div>
  );
}

function TradeTable({ side, trades, total }: { side: Side; trades: ReplayTrade[] | null; total: number }) {
  const [all, setAll] = useState(false);
  if (trades === null) return <Empty>Reading…</Empty>;
  if (trades.length === 0) return <Empty>No {side === 'real' ? 'real' : 'replayed'} trades.</Empty>;
  const shown = all ? trades : trades.slice(0, 300);
  const net = trades.reduce((s, t) => s + t.netInr, 0);
  return (
    <div className="overflow-x-auto">
      <p className="m-0 mb-1 text-[12.5px] text-muted-foreground">
        {total.toLocaleString('en-IN')} trades · net <b className={tone(net)}>{signedInr(net)}</b>
        {total > trades.length && ` · first ${trades.length.toLocaleString('en-IN')} listed`}
      </p>
      <table className="w-full min-w-[640px] text-[12.5px] tabular-nums" aria-label={side === 'real' ? 'Real trades' : 'Replay trades'}>
        <thead>
          <tr className="text-[10.5px] uppercase tracking-[0.5px] text-muted-foreground">
            <th className="py-1 text-left font-medium">In</th>
            <th className="py-1 text-left font-medium">Out</th>
            <th className="py-1 text-left font-medium">Option</th>
            <th className="py-1 text-right font-medium">Entry</th>
            <th className="py-1 text-right font-medium">Exit</th>
            <th className="py-1 text-right font-medium">Net ₹</th>
            <th className="py-1 text-left font-medium pl-2">Why out</th>
            <th className="py-1 text-left font-medium">Method</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((t) => (
            <tr key={`${t.account}-${t.id}`} className="border-t border-border/40">
              <td className="py-0.5 pr-1"><When>{stamp(t.entryAt)}</When></td>
              <td className="py-0.5 pr-1"><When>{clock(t.exitAt)}</When></td>
              <td className="py-0.5 pr-1 whitespace-nowrap">{t.strike.toLocaleString('en-US')} {t.side}{t.lots !== 1 ? ` ×${t.lots}` : ''}</td>
              <td className="py-0.5 text-right">{t.entry.toFixed(1)}</td>
              <td className="py-0.5 text-right">{t.exit === null ? '—' : t.exit.toFixed(1)}</td>
              <td className={cn('py-0.5 text-right', tone(t.netInr))}>{signedInr(t.netInr)}</td>
              <td className="py-0.5 pl-2 max-w-[220px] truncate" title={t.reason}>{EXIT_LABEL[t.by].replace(/ (hits|exits)$/, '')}</td>
              <td className="py-0.5 whitespace-nowrap text-muted-foreground">{t.method ?? '—'}{t.tf ? ` · ${t.tf}` : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {!all && trades.length > shown.length && (
        <button type="button" className="mt-1 text-[12.5px] text-[var(--accent)]" onClick={() => setAll(true)}>Show all {trades.length.toLocaleString('en-IN')}</button>
      )}
    </div>
  );
}

/** A count opened: its real trades on the left, the replay's on the right. */
function TradesOpened({ opened, account, onClose }: { opened: Opened; account: number | null; onClose: () => void }) {
  const [real, setReal] = useState<{ trades: ReplayTrade[]; total: number } | null>(null);
  const [rep, setRep] = useState<{ trades: ReplayTrade[]; total: number } | null>(null);
  const [error, setError] = useState<Error | null>(null);
  useEffect(() => {
    let live = true;
    setReal(null); setRep(null); setError(null);
    const r = { from: opened.from, to: opened.to };
    getTrades(r, account, 'real', opened.by).then((x) => { if (live) setReal(x); }, (e: Error) => { if (live) setError(e); });
    getTrades(r, account, 'replay', opened.by).then((x) => { if (live) setRep(x); }, (e: Error) => { if (live) setError(e); });
    return () => { live = false; };
  }, [opened.from, opened.to, opened.by, account]);
  return (
    <Panel title={`${opened.title} · ${opened.from === opened.to ? opened.from : `${opened.from} → ${opened.to}`}`}
      right={<button type="button" className="text-[12.5px] text-[var(--accent)]" onClick={onClose}>Close</button>}>
      {error && <Loading error={error} what="the trades" />}
      <div className="grid gap-3 lg:grid-cols-2">
        <div className="min-w-0"><h3 className="m-0 mb-1 text-[12px] font-semibold">Real</h3><TradeTable side="real" trades={real?.trades ?? null} total={real?.total ?? 0} /></div>
        <div className="min-w-0"><h3 className="m-0 mb-1 text-[12px] font-semibold">Replay</h3><TradeTable side="replay" trades={rep?.trades ?? null} total={rep?.total ?? 0} /></div>
      </div>
    </Panel>
  );
}

const short = (v: unknown) => {
  if (v === null || v === undefined) return '—';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 90 ? `${s.slice(0, 87)}…` : s;
};

function Timeline({ changes, names, day }: { changes: SettingChange[] | null; names: Map<number, string>; day: string | null }) {
  if (changes === null) return <Empty>Reading…</Empty>;
  const shown = day === null ? changes : changes.filter((c) => sessionDayOf(c.at) === day);
  if (shown.length === 0) return <Empty>No setting changes{day ? ` in the ${day} session` : ' in these days'}.</Empty>;
  return (
    <ol className="m-0 list-none p-0 text-[12.5px]">
      {[...shown].reverse().map((c) => (
        <li key={c.id} className="border-t border-border/40 py-1">
          <When>{stamp(c.at)}</When>{' '}
          <span className="text-muted-foreground">{c.accountId === null ? 'Desk' : names.get(c.accountId) ?? `Account ${c.accountId}`} · {c.key}</span>{' '}
          <b>{c.field || 'whole'}</b>{' '}
          {c.note ? <span>{c.note}</span> : <span><span className="text-muted-foreground">{short(c.before)}</span> → {short(c.after)}</span>}
          {c.source === 'backfill' && <span className="ml-1 text-[11px] text-muted-foreground">(from the change files)</span>}
        </li>
      ))}
    </ol>
  );
}

/** The session day a moment belongs to: 17:30 IST onward is the next day's session. */
export function sessionDayOf(ms: number): string {
  const ist = new Date(ms + 5.5 * 3_600_000);
  const d = ist.toISOString().slice(0, 10);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes() >= 17 * 60 + 30 ? shift(d, 1) : d;
}

const RUN_WORDS: Record<ReplayRun['status'], string> = { queued: 'waiting', running: 'running', done: 'done', failed: 'failed', cancelled: 'stopped' };

function Runs({ runs, onCancel }: { runs: ReplayRun[] | null; onCancel: (id: number) => void }) {
  if (runs === null) return <Empty>Reading…</Empty>;
  if (runs.length === 0) return <Empty>No replay has been asked for yet.</Empty>;
  return (
    <ul className="m-0 list-none p-0 text-[12.5px]">
      {runs.slice(0, 10).map((r) => (
        <li key={r.id} className="flex flex-wrap items-baseline gap-x-2 border-t border-border/40 py-1">
          <span className="font-medium">{r.from === r.to ? r.from : `${r.from} → ${r.to}`}</span>
          <span className="text-muted-foreground">{r.kind}</span>
          <span className={cn(r.status === 'failed' && 'text-[var(--down)]', r.status === 'running' && 'text-[var(--accent)]')}>
            {RUN_WORDS[r.status]}{r.status === 'running' || r.status === 'done' ? ` ${r.doneDays}/${r.totalDays} days` : ''}{r.currentDay ? ` · on ${r.currentDay}` : ''}
          </span>
          <When className="text-[11.5px]">{stamp(r.finishedAt ?? r.startedAt ?? r.requestedAt)}</When>
          {r.error && <span className="text-[var(--down)]">{r.error}</span>}
          {(r.status === 'queued' || r.status === 'running') && (
            <button type="button" className="text-[var(--accent)]" onClick={() => onCancel(r.id)}>Stop</button>
          )}
        </li>
      ))}
    </ul>
  );
}

function bookOf(d: CompareDay): string {
  if (d.replayed.length === 0) return '—';
  const b = new Set(d.replayed.map((x) => x.book));
  return b.size > 1 ? '10-s / 1-min' : b.has('10s') ? '10-s' : '1-min';
}

export function ReplayScreen({ account, accounts = [] }: { account: number | null; accounts?: { id: number; name: string }[] }) {
  const today = istToday();
  const [range, setRange] = useState<Range>({ from: shift(today, -6), to: today });
  const [data, setData] = useState<Compare | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [changes, setChanges] = useState<SettingChange[] | null>(null);
  const [runs, setRuns] = useState<ReplayRun[] | null>(null);
  const [day, setDay] = useState<string | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const names = useMemo(() => new Map(accounts.map((a) => [a.id, a.name])), [accounts]);

  const load = useCallback(() => {
    let live = true;
    setError(null);
    getCompare(range, account).then((x) => { if (live) setData(x); }, (e: Error) => { if (live) setError(e); });
    getTimeline(range, account).then((x) => { if (live) setChanges(x.changes); }, () => { if (live) setChanges([]); });
    return () => { live = false; };
  }, [range.from, range.to, account]);
  useEffect(() => load(), [load]);

  const busy = runs?.some((r) => r.status === 'queued' || r.status === 'running') ?? false;
  useEffect(() => {
    let live = true;
    const read = () => getRuns().then((x) => { if (live) setRuns(x.runs); }, () => undefined);
    void read();
    // While a replay is waiting or running its progress is read every ten seconds, and the days again when it ends.
    const id = busy ? setInterval(read, 10_000) : null;
    return () => { live = false; if (id) clearInterval(id); };
  }, [busy]);
  const [wasBusy, setWasBusy] = useState(false);
  useEffect(() => { if (wasBusy && !busy) load(); setWasBusy(busy); }, [busy]);

  const ask = async () => {
    setAsking('Asking…');
    try {
      const r = await askRun({ from: range.from, to: range.to > today ? today : range.to }, account);
      setAsking(r.created ? 'Asked: the replay worker will run it.' : 'Already waiting or running.');
      setRuns((await getRuns()).runs);
    } catch (e) { setAsking((e as Error).message); }
  };
  const stop = async (id: number) => { try { await cancelRun(id); setRuns((await getRuns()).runs); } catch (e) { setAsking((e as Error).message); } };

  const dayRow = day ? data?.days.find((d) => d.day === day) ?? null : null;
  const t = data?.totals;
  const missingDays = data ? data.days.filter((d) => d.missing.length > 0 && d.day < today).length : 0;

  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
      <Panel title="Replay vs real" right={<DateRangePicker value={range} onChange={(v) => { setRange(v); setDay(null); setOpened(null); }} />}>
        {!data || !t ? <Loading error={error} what="the replay" /> : (
          <>
            <CompareTable real={t.replayedDays > 0 ? t.realOnReplayed : t.real} replay={t.replayedDays > 0 ? t.replay : null}
              onOpen={(by, label) => setOpened({ from: range.from, to: range.to, by, title: label })}
              note={t.replayedDays > 0
                ? `Real is over the ${t.replayedDays} replayed day${t.replayedDays === 1 ? '' : 's'} only, so both sides cover the same days. Real over every day: ${signedInr(t.real.net)} on ${t.real.trades.toLocaleString('en-IN')} trades.`
                : 'No day in this range is replayed yet.'} />
            <div className="mt-2 flex flex-wrap items-center gap-2 text-[12.5px]">
              <button type="button" className="rounded border border-border px-2 py-1" onClick={() => void ask()} disabled={asking === 'Asking…'}>
                Replay these days
              </button>
              {missingDays > 0 && <span className="text-muted-foreground">{missingDays} past day{missingDays === 1 ? '' : 's'} not replayed</span>}
              {asking && <span className="text-muted-foreground">{asking}</span>}
            </div>
          </>
        )}
      </Panel>

      {opened && <TradesOpened opened={opened} account={account} onClose={() => setOpened(null)} />}

      {data && (
        <Panel title="Day by day">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-[13px] tabular-nums" aria-label="Day by day">
              <thead>
                <tr className="text-[10.5px] uppercase tracking-[0.5px] text-muted-foreground">
                  <th className="py-1 text-left font-medium">Day</th>
                  <th className="py-1 text-right font-medium">Real net</th>
                  <th className="py-1 text-right font-medium">Trades</th>
                  <th className="py-1 text-right font-medium">Replay net</th>
                  <th className="py-1 text-right font-medium">Trades</th>
                  <th className="py-1 text-right font-medium">Replay − real</th>
                  <th className="py-1 text-left font-medium pl-2">Book</th>
                  <th className="py-1 text-right font-medium">Changes</th>
                </tr>
              </thead>
              <tbody>
                {[...data.days].reverse().map((d) => {
                  const s = sameOrDiff(d.real.net, d.replay?.net ?? null);
                  return (
                    <tr key={d.day} className={cn('cursor-pointer border-t border-border/40 hover:bg-muted/40', day === d.day && 'bg-muted/60')}
                      onClick={() => { setDay(day === d.day ? null : d.day); setOpened(null); }}>
                      <td className="py-1"><When>{d.day}</When></td>
                      <td className={cn('py-1 text-right', tone(d.real.net))}>{signedInr(d.real.net)}</td>
                      <td className="py-1 text-right">{d.real.trades}</td>
                      <td className={cn('py-1 text-right', d.replay && tone(d.replay.net))}>{d.replay ? signedInr(d.replay.net) : '—'}</td>
                      <td className="py-1 text-right">{d.replay ? d.replay.trades : '—'}</td>
                      <td className={cn('py-1 text-right', d.replay && tone(d.replay.net - d.real.net))} title={s ? DIFF_LABEL[s] : undefined}>
                        {d.replay ? (s === 'same' ? 'same' : signedInr(d.replay.net - d.real.net)) : '—'}
                      </td>
                      <td className="py-1 pl-2 text-muted-foreground">{bookOf(d)}</td>
                      <td className="py-1 text-right">{d.changes > 0 ? d.changes : ''}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      {dayRow && (
        <Panel title={`${dayRow.day}: real vs replay`} right={<button type="button" className="text-[12.5px] text-[var(--accent)]" onClick={() => setDay(null)}>Close</button>}>
          <CompareTable real={dayRow.real} replay={dayRow.replay}
            onOpen={(by, label) => setOpened({ from: dayRow.day, to: dayRow.day, by, title: label })}
            note={dayRow.replayed.length
              ? `Replayed on the ${bookOf(dayRow)} book, ${dayRow.replayed.map((x) => `${names.get(x.account) ?? `account ${x.account}`} at ${stamp(x.replayedAt)}`).join(', ')}.${dayRow.missing.length ? ` Not replayed: ${dayRow.missing.map((a) => names.get(a) ?? a).join(', ')}.` : ''}`
              : 'This day is not replayed yet.'} />
        </Panel>
      )}

      <Panel title={day ? `Setting changes · ${day} session` : 'Setting changes'}>
        <Timeline changes={changes} names={names} day={day} />
      </Panel>

      <Panel title="Replay runs">
        <Runs runs={runs} onCancel={(id) => void stop(id)} />
      </Panel>
    </div>
  );
}
