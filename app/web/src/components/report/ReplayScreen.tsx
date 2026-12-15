import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { History, Play, Square } from 'lucide-react';
import {
  EXIT_KINDS, EXIT_LABEL, askRun, cancelRun, getCompare, getRuns, getTimeline, getTrades,
  type Compare, type CompareDay, type DaySummary, type ExitKind, type Range, type ReplayRun, type ReplayTrade, type SettingChange,
} from '@/api/replay';
import { DateRangePicker, describeRange, istToday } from '@/components/ui/date-range-picker';
import { Empty, Panel, When } from '@/components/mobile/parts';
import { clock, inr, signedInr } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * The Replay menu (owner, 15 Dec 2026): "real trades left, replay right, net / profit / loss / trades / SL hits / BTC
 * move exits / slow move exits counted and valued, a count clicked opens its trades with their in and out; same or
 * different; every day's setting changes as a timeline; a custom date filter; the 10-second book where it is kept,
 * else the 1-minute" -- and the same day "more user friendly": the totals as tiles, each kind of exit a card that opens
 * its trades, the two sides' trades matched (in both / real only / replay only), the setting changes grouped and in
 * words, and the replay button always on top.
 *
 * The replay side is worked out by the replay worker -- each night after the session, by the button here, or the
 * backfill -- with the settings that were live on that day, and read here from what it stored. Rupees after charges.
 */

const shift = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const toneCls = (n: number) => (n > 0.5 ? 'text-[var(--up)]' : n < -0.5 ? 'text-[var(--down)]' : 'text-muted-foreground');
/** Under a rupee apart reads as the same. */
export const sameOrDiff = (real: number, replay: number | null): 'same' | 'better' | 'worse' | null =>
  replay === null ? null : Math.abs(replay - real) < 1 ? 'same' : replay > real ? 'better' : 'worse';
/** Win % as the server sends it: already a per cent (69.9), not a fraction. */
const pctText = (x: number) => `${x.toFixed(1)}%`;
const count = (n: number) => n.toLocaleString('en-IN');
const DAY_FMT = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
/** "Mon 14 Dec". */
export const dayName = (d: string) => DAY_FMT.format(new Date(`${d}T12:00:00Z`));

export type Opened = { from: string; to: string; by: ExitKind | null; title: string };

// ---------------------------------------------------------------- the figures

type Line = { label: string; real: number; replay: number | null; money: boolean; open?: ExitKind | 'all' };

/** The figures in rows: real, replay, the difference. A count is a button onto its trades. */
export function linesOf(real: DaySummary, replay: DaySummary | null): Line[] {
  const out: Line[] = [
    { label: 'Net', real: real.net, replay: replay?.net ?? null, money: true },
    { label: 'Profit', real: real.profit, replay: replay?.profit ?? null, money: true },
    { label: 'Loss', real: real.loss, replay: replay?.loss ?? null, money: true },
    { label: 'Charges', real: -real.charges, replay: replay ? -replay.charges : null, money: true },
    { label: 'Trades', real: real.trades, replay: replay?.trades ?? null, money: false, open: 'all' },
    { label: 'Win %', real: real.winPct, replay: replay?.winPct ?? null, money: false },
  ];
  for (const k of EXIT_KINDS) {
    const a = real.byExit[k], b = replay?.byExit[k];
    if (a.n === 0 && (!b || b.n === 0)) continue;
    out.push({ label: EXIT_LABEL[k], real: a.n, replay: b?.n ?? null, money: false, open: k });
    out.push({ label: `${EXIT_LABEL[k]} ₹`, real: a.inr, replay: b?.inr ?? null, money: true });
  }
  return out;
}

function Badge({ tone, children }: { tone: 'up' | 'down' | 'dim' | 'accent'; children: ReactNode }) {
  const cls = { up: 'bg-[var(--up)]/15 text-[var(--up)]', down: 'bg-[var(--down)]/15 text-[var(--down)]', dim: 'bg-muted text-muted-foreground', accent: 'bg-[var(--accent)]/15 text-[var(--accent)]' }[tone];
  return <span className={cn('inline-block whitespace-nowrap rounded px-1.5 py-[1px] text-[11px] font-medium', cls)}>{children}</span>;
}
const DiffBadge = ({ real, replay }: { real: number; replay: number | null }) => {
  const s = sameOrDiff(real, replay);
  if (s === null) return <Badge tone="dim">not replayed</Badge>;
  if (s === 'same') return <Badge tone="dim">same</Badge>;
  return <Badge tone={s === 'better' ? 'up' : 'down'}>{signedInr(replay! - real)}</Badge>;
};

/** One big figure: real, and under it the replay and the difference. */
function Tile({ label, real, replay, money = true, fmt, onOpen }: {
  label: string; real: number; replay: number | null; money?: boolean; fmt?: (n: number) => string; onOpen?: () => void;
}) {
  const f = fmt ?? (money ? signedInr : count);
  const body = (
    <>
      <div className="text-[10.5px] font-semibold uppercase tracking-[0.7px] text-muted-foreground">{label}</div>
      <div className="mt-1 flex items-baseline justify-between gap-2">
        <span className="text-[11px] text-muted-foreground">Real</span>
        <b className={cn('text-[19px] tabular-nums', money && toneCls(real))}>{f(real)}</b>
      </div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11px] text-muted-foreground">Replay</span>
        <span className={cn('text-[15px] tabular-nums', money && replay !== null && toneCls(replay))}>{replay === null ? '—' : f(replay)}</span>
      </div>
      {replay !== null && (
        <div className="mt-0.5 text-right text-[11.5px] tabular-nums text-muted-foreground">
          {money ? <DiffBadge real={real} replay={replay} /> : `${replay - real > 0 ? '+' : ''}${fmt ? fmt(replay - real) : count(replay - real)} vs real`}
        </div>
      )}
    </>
  );
  const cls = 'min-w-0 rounded-lg border border-border bg-[var(--card)] p-2.5 text-left';
  return onOpen
    ? <button type="button" className={cn(cls, 'cursor-pointer hover:border-[var(--accent)]')} onClick={onOpen} aria-label={`Open ${label}`}>{body}</button>
    : <div className={cls}>{body}</div>;
}

function Tiles({ real, replay, onOpen }: { real: DaySummary; replay: DaySummary | null; onOpen: (by: ExitKind | null, title: string) => void }) {
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
      <Tile label="Net" real={real.net} replay={replay?.net ?? null} />
      <Tile label="Profit" real={real.profit} replay={replay?.profit ?? null} />
      <Tile label="Loss" real={real.loss} replay={replay?.loss ?? null} />
      <Tile label="Trades" real={real.trades} replay={replay?.trades ?? null} money={false} onOpen={() => onOpen(null, 'All trades')} />
      <Tile label="Win %" real={real.winPct} replay={replay?.winPct ?? null} money={false} fmt={pctText} />
    </div>
  );
}

/** Each kind of exit a card: how many, and what they made, on both sides. A card opens its trades. */
function ExitCards({ real, replay, onOpen }: { real: DaySummary; replay: DaySummary | null; onOpen: (by: ExitKind, title: string) => void }) {
  const kinds = EXIT_KINDS.filter((k) => real.byExit[k].n > 0 || (replay?.byExit[k].n ?? 0) > 0);
  if (kinds.length === 0) return null;
  return (
    <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
      {kinds.map((k) => {
        const a = real.byExit[k], b = replay?.byExit[k] ?? null;
        return (
          <button key={k} type="button" onClick={() => onOpen(k, EXIT_LABEL[k])} aria-label={`Open ${EXIT_LABEL[k]}`}
            className="min-w-0 cursor-pointer rounded-lg border border-border bg-[var(--card)] p-2 text-left text-[12.5px] tabular-nums hover:border-[var(--accent)]">
            <div className="mb-1 font-semibold">{EXIT_LABEL[k]}</div>
            <div className="flex justify-between gap-1"><span className="text-muted-foreground">Real</span><span>{count(a.n)} · <span className={toneCls(a.inr)}>{signedInr(a.inr)}</span></span></div>
            <div className="flex justify-between gap-1"><span className="text-muted-foreground">Replay</span><span>{b ? <>{count(b.n)} · <span className={toneCls(b.inr)}>{signedInr(b.inr)}</span></> : '—'}</span></div>
          </button>
        );
      })}
    </div>
  );
}

/** Every figure in rows, for reading across: real, replay, the difference. */
function CompareTable({ real, replay, onOpen }: { real: DaySummary; replay: DaySummary | null; onOpen: (by: ExitKind | null, label: string) => void }) {
  const lines = linesOf(real, replay);
  const fmt = (l: Line, v: number | null) => v === null ? '—' : l.money ? inr(v) : l.label === 'Win %' ? pctText(v) : count(v);
  const diff = (l: Line) => {
    if (l.replay === null) return '—';
    const d = l.replay - l.real;
    if (l.label === 'Win %') return `${d >= 0 ? '+' : ''}${d.toFixed(1)} pts`;
    return l.money ? signedInr(d) : `${d > 0 ? '+' : ''}${count(d)}`;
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
                  onClick={() => onOpen(open === 'all' ? null : open, l.label)}>{fmt(l, v)}</button>
              : fmt(l, v);
            const d = l.replay === null ? 0 : l.replay - l.real;
            return (
              <tr key={l.label} className={cn('border-t border-border/50', l.label === 'Net' && 'font-semibold')}>
                <td className="py-1 pr-2 text-left text-muted-foreground">{l.label}</td>
                <td className={cn('py-1 text-right', l.money && toneCls(l.real))}>{cell(l.real)}</td>
                <td className={cn('py-1 text-right', l.money && l.replay !== null && toneCls(l.replay))}>{l.replay === null ? <span className="text-muted-foreground">not replayed</span> : cell(l.replay)}</td>
                <td className={cn('py-1 text-right', l.money && toneCls(d))}>{diff(l)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** The figures of a range or a day: tiles, exit cards, and every row behind a fold. */
function Figures({ real, replay, onOpen }: { real: DaySummary; replay: DaySummary | null; onOpen: (by: ExitKind | null, title: string) => void }) {
  const [rows, setRows] = useState(false);
  return (
    <>
      <Tiles real={real} replay={replay} onOpen={onOpen} />
      <ExitCards real={real} replay={replay} onOpen={onOpen} />
      <button type="button" className="mt-2 text-[12.5px] text-[var(--accent)]" onClick={() => setRows(!rows)} aria-expanded={rows}>
        {rows ? 'Hide every figure' : 'Every figure in a table'}
      </button>
      {rows && <div className="mt-1"><CompareTable real={real} replay={replay} onOpen={onOpen} /></div>}
    </>
  );
}

// ---------------------------------------------------------------- the trades

export type Pair = { real: ReplayTrade | null; replay: ReplayTrade | null };
const MATCH_MS = 3 * 60_000;
/**
 * The two sides' trades matched: the same account, side and strike, entered within three minutes of each other, the
 * nearest first. What is left over is real only (the replay did not take it) or replay only (the desk did not).
 */
export function pairTrades(real: readonly ReplayTrade[], replay: readonly ReplayTrade[]): Pair[] {
  const free = new Map<string, ReplayTrade[]>();
  const keyOf = (t: ReplayTrade) => `${t.account}|${t.side}|${t.strike}`;
  for (const t of replay) { const k = keyOf(t); (free.get(k) ?? free.set(k, []).get(k)!).push(t); }
  const out: Pair[] = [];
  for (const r of real) {
    const list = free.get(keyOf(r)) ?? [];
    let best = -1, bestGap = MATCH_MS + 1;
    list.forEach((t, i) => { const g = Math.abs(t.entryAt - r.entryAt); if (g < bestGap) { best = i; bestGap = g; } });
    if (best >= 0 && bestGap <= MATCH_MS) out.push({ real: r, replay: list.splice(best, 1)[0]! });
    else out.push({ real: r, replay: null });
  }
  for (const list of free.values()) for (const t of list) out.push({ real: null, replay: t });
  return out.sort((a, b) => (a.real ?? a.replay)!.entryAt - (b.real ?? b.replay)!.entryAt);
}

const held = (t: ReplayTrade) => {
  const m = Math.max(0, Math.round((t.exitAt - t.entryAt) / 60_000));
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
};
const shortWhy = (k: ExitKind) => EXIT_LABEL[k].replace(/ (hits|exits)$/, '').replace(/s$/, '').replace('Swaps', 'Swap');

function SideCells({ t }: { t: ReplayTrade | null }) {
  if (!t) return <td colSpan={4} className="py-1 text-center text-muted-foreground">not taken</td>;
  return (
    <>
      <td className="py-1 pr-1 whitespace-nowrap"><When>{clock(t.entryAt)}</When>→<When>{clock(t.exitAt)}</When> <span className="text-muted-foreground">{held(t)}</span></td>
      <td className="py-1 pr-1 text-right whitespace-nowrap">{t.entry.toFixed(1)}→{t.exit === null ? '—' : t.exit.toFixed(1)}</td>
      <td className="py-1 pr-1 whitespace-nowrap" title={t.reason}>{shortWhy(t.by)}</td>
      <td className={cn('py-1 pr-2 text-right whitespace-nowrap font-medium', toneCls(t.netInr))}>{signedInr(t.netInr)}</td>
    </>
  );
}

type Show = 'all' | 'both' | 'real' | 'replay' | 'differ';
const SHOW_LABEL: Record<Show, string> = { all: 'All', both: 'In both', differ: 'Different result', real: 'Real only', replay: 'Replay only' };

/** A count opened: every trade in it, real on the left and the replay on the right, matched line by line. */
function TradesOpened({ opened, account, names, onClose, onKind }: {
  opened: Opened; account: number | null; names: Map<number, string>; onClose: () => void; onKind: (by: ExitKind | null, title: string) => void;
}) {
  const [real, setReal] = useState<ReplayTrade[] | null>(null);
  const [rep, setRep] = useState<ReplayTrade[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [show, setShow] = useState<Show>('all');
  const [cut, setCut] = useState(false);
  const [limit, setLimit] = useState(300);
  useEffect(() => {
    let live = true;
    setReal(null); setRep(null); setError(null); setLimit(300); setCut(false);
    const r = { from: opened.from, to: opened.to };
    // Both sides whole for the range, the kind picked here: a trade the replay closed another way is still matched.
    getTrades(r, account, 'real', null).then((x) => { if (live) { setReal(x.trades); if (x.total > x.trades.length) setCut(true); } }, (e: Error) => { if (live) setError(e.message); });
    getTrades(r, account, 'replay', null).then((x) => { if (live) { setRep(x.trades); if (x.total > x.trades.length) setCut(true); } }, (e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [opened.from, opened.to, account]);

  const pairs = useMemo(() => (real && rep ? pairTrades(real, rep) : null), [real, rep]);
  const ofKind = useMemo(() => pairs?.filter((p) => opened.by === null || p.real?.by === opened.by || p.replay?.by === opened.by) ?? null, [pairs, opened.by]);
  const shown = useMemo(() => ofKind?.filter((p) => {
    if (show === 'both') return p.real && p.replay;
    if (show === 'real') return p.real && !p.replay;
    if (show === 'replay') return !p.real && p.replay;
    if (show === 'differ') return p.real && p.replay && Math.abs(p.real.netInr - p.replay.netInr) >= 1;
    return true;
  }) ?? null, [ofKind, show]);
  const tally = (f: (p: Pair) => boolean) => ofKind?.filter(f).length ?? 0;
  const sum = (side: 'real' | 'replay') => (shown ?? []).reduce((s, p) => s + (p[side]?.netInr ?? 0), 0);
  const many = account === null;

  return (
    <Panel title={`${opened.title} · ${opened.from === opened.to ? dayName(opened.from) : `${dayName(opened.from)} – ${dayName(opened.to)}`}`}
      right={<button type="button" className="text-[12.5px] text-[var(--accent)]" onClick={onClose}>Close</button>}>
      <div className="mb-2 flex flex-wrap gap-1.5 text-[12px]">
        {([null, ...EXIT_KINDS] as (ExitKind | null)[]).map((k) => (
          <button key={k ?? 'all'} type="button" onClick={() => onKind(k, k ? EXIT_LABEL[k] : 'All trades')}
            className={cn('rounded-full border px-2 py-0.5', opened.by === k ? 'border-[var(--accent)] text-[var(--accent)]' : 'border-border text-muted-foreground')}>
            {k ? EXIT_LABEL[k] : 'All exits'}
          </button>
        ))}
      </div>
      {cut && <p className="m-0 mb-1 text-[12px] text-[var(--down)]">Too many trades for one list: only the first 20,000 of a side are here. Pick fewer days or one account.</p>}
      {error ? <Empty>Could not read the trades: {error}</Empty> : !shown ? <Empty>Reading the trades…</Empty> : (
        <>
          <div className="mb-2 flex flex-wrap gap-1.5 text-[12px]">
            {(['all', 'both', 'differ', 'real', 'replay'] as Show[]).map((s) => {
              const n = s === 'all' ? ofKind!.length : s === 'both' ? tally((p) => !!(p.real && p.replay)) : s === 'real' ? tally((p) => !!p.real && !p.replay)
                : s === 'replay' ? tally((p) => !p.real && !!p.replay) : tally((p) => !!(p.real && p.replay) && Math.abs(p.real!.netInr - p.replay!.netInr) >= 1);
              return (
                <button key={s} type="button" onClick={() => setShow(s)}
                  className={cn('rounded-full border px-2 py-0.5', show === s ? 'border-[var(--accent)] bg-[var(--accent)]/10 text-[var(--accent)]' : 'border-border text-muted-foreground')}>
                  {SHOW_LABEL[s]} {count(n)}
                </button>
              );
            })}
          </div>
          {shown.length === 0 ? <Empty>No trades here.</Empty> : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[820px] text-[12.5px] tabular-nums" aria-label="Trades, real and replay">
                <thead>
                  <tr className="text-[10.5px] uppercase tracking-[0.5px] text-muted-foreground">
                    <th className="py-1 text-left font-medium">Option</th>
                    <th colSpan={4} className="border-l border-border py-1 pl-2 text-left font-medium">Real · in → out · price · why · net</th>
                    <th colSpan={4} className="border-l border-border py-1 pl-2 text-left font-medium">Replay · in → out · price · why · net</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.slice(0, limit).map((p, i) => {
                    const t = (p.real ?? p.replay)!;
                    return (
                      <tr key={i} className="border-t border-border/40 [&>td:nth-child(2)]:border-l [&>td:nth-child(2)]:pl-2 [&>td:nth-child(6)]:border-l [&>td:nth-child(6)]:pl-2 [&>td]:border-border">
                        <td className="py-1 pr-2 whitespace-nowrap">
                          <b>{t.strike.toLocaleString('en-US')} {t.side}</b>{t.lots !== 1 ? ` ×${t.lots}` : ''}
                          <div className="text-[11px] text-muted-foreground">{opened.from !== opened.to ? `${dayName(t.day)} · ` : ''}{many ? `${names.get(t.account) ?? `#${t.account}`} · ` : ''}{t.method ?? ''}{t.tf ? ` ${t.tf}` : ''}</div>
                        </td>
                        <SideCells t={p.real} />
                        <SideCells t={p.replay} />
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr className="border-t border-border font-semibold">
                    <td className="py-1">{count(shown.length)} lines</td>
                    <td colSpan={3} className="border-l border-border py-1 pl-2 text-right text-muted-foreground">real net</td>
                    <td className={cn('py-1 pr-2 text-right', toneCls(sum('real')))}>{signedInr(sum('real'))}</td>
                    <td colSpan={3} className="border-l border-border py-1 pl-2 text-right text-muted-foreground">replay net</td>
                    <td className={cn('py-1 pr-2 text-right', toneCls(sum('replay')))}>{signedInr(sum('replay'))}</td>
                  </tr>
                </tfoot>
              </table>
              {shown.length > limit && (
                <button type="button" className="mt-1 text-[12.5px] text-[var(--accent)]" onClick={() => setLimit(shown.length)}>Show all {count(shown.length)}</button>
              )}
            </div>
          )}
        </>
      )}
    </Panel>
  );
}

// ---------------------------------------------------------------- the setting changes

/** What a setting or a strategy field is called on the screens, where it is known. */
const FIELD_WORDS: Record<string, string> = {
  'config.takeProfitPct': 'Target', 'config.targetSteps': 'Target steps', 'config.stopLossPct': 'Stop loss', 'config.stopSteps': 'Stop steps',
  'config.signal.methods': 'Methods', 'config.delta.max': 'Max delta', 'config.minPremiumUsd': 'Min premium $', 'config.maxCrossSpreadPct': 'Max spread',
  'config.signal.maxOpen': 'Max open', 'config.noEntry.windows': 'No-entry windows', 'config.signal.sides': 'Sides', 'config.signal.maxSlPts': 'Max SL points',
  'config.signal.minTgtPts': 'Min TGT points', 'config.strikeStep': 'Strike step', 'config.strikeBlocks': 'Strike blocks', enabled: 'On / off', name: 'Name',
  'config.signal.deltaByVol.low': 'Delta (low vol)', 'config.signal.deltaByVol.medium': 'Delta (medium vol)', 'config.premium.usd': 'Premium $',
};
const SETTING_WORDS: Record<string, string> = {
  signal_move_exit: 'BTC move exit', signal_distance_delta: 'Distance rule', signal_distance_skip: 'Distance skip', signal_flow_skip: 'Flow skip',
  signal_trend_guard: 'Trend guard', signal_wipe_skip: 'Wipe-out skip', signal_every_swap: 'Every swap', signal_cap_swap: 'Cap swap',
  signal_momentum_guard: 'Momentum guard', signal_reentry: 'Re-entry', signal_zone_fresh_s: 'Zone fresh', signal_max_open: 'Max open',
  signal_strike_max_pct: 'Strike max %', signal_strike_max_fixed: 'Strike max (fixed)', session_loss_limit: 'Session loss limit',
  daily_loss_limit_on: 'Daily loss limit', signal_weekend_delta: 'Weekend delta', signal_btc_level_delta: 'BTC-level delta',
};
const words = (s: string) => s.replace(/^config\./, '').replace(/[._]/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^\w/, (c) => c.toUpperCase());
export function whatChanged(c: SettingChange): string {
  if (c.kind === 'setting') {
    const base = c.key.replace(/@\d+$/, '');
    const name = SETTING_WORDS[base] ?? words(base);
    return c.field ? `${name}: ${FIELD_WORDS[c.field] ?? words(c.field)}` : name;
  }
  return FIELD_WORDS[c.field] ?? (c.field ? words(c.field) : 'Strategy');
}
/**
 * A value in words: a fraction on a field named for a per cent (takeProfitPct, stopLossPct) as a per cent; a field
 * called plain `pct` (the move exit's BTC move) is a per cent already and is left as it is. Lists by length.
 */
export function valueText(field: string, v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'boolean') return v ? 'on' : 'off';
  if (typeof v === 'number') return /Pct$|takeProfit|stopLoss/.test(field) && Math.abs(v) <= 10 ? `${+(v * 100).toFixed(2)}%` : String(+v.toFixed(4));
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.length <= 4 ? v.join(', ') : `${v.length} items`;
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 70 ? `${s.slice(0, 67)}…` : s;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const same = (a: unknown, b: unknown): boolean => {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (isObj(a) && isObj(b)) { const ks = new Set([...Object.keys(a), ...Object.keys(b)]); return [...ks].every((k) => same(a[k], b[k])); }
  return a === b || (a == null && b == null);
};
/** A row of a list named by what it is: its hours ("13:00–14:00") where it has them, else its place ("row 2"). */
const rowName = (r: unknown, i: number) => isObj(r) && typeof r.from === 'string' && typeof r.to === 'string' ? `${r.from}–${r.to}` : `row ${i + 1}`;
/**
 * What differs inside a value, in words: a list of rows compared row by row ("13:00–14:00: pct 0.8 → 0.9"; "row 3
 * added"), an object key by key. Null where the value is plain (a number, a word) and says itself.
 */
export function insideDiff(field: string, a: unknown, b: unknown): string[] | null {
  const out: string[] = [];
  const walk = (x: unknown, y: unknown, at: string) => {
    if (same(x, y)) return;
    if (Array.isArray(x) && Array.isArray(y) && [...x, ...y].some(isObj)) {
      for (let i = 0; i < Math.max(x.length, y.length); i++) {
        if (i >= x.length) out.push(`${at}${rowName(y[i], i)} added: ${valueText(field, y[i])}`);
        else if (i >= y.length) out.push(`${at}${rowName(x[i], i)} removed`);
        else walk(x[i], y[i], `${at}${rowName(y[i], i)}: `);
      }
      return;
    }
    if (isObj(x) && isObj(y)) {
      for (const k of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) {
        if (!same(x[k], y[k])) {
          if ((Array.isArray(x[k]) || isObj(x[k])) && (Array.isArray(y[k]) || isObj(y[k]))) walk(x[k], y[k], `${at}${k} `);
          else out.push(`${at}${k} ${valueText(k, x[k])} → ${valueText(k, y[k])}`);
        }
      }
      return;
    }
    out.push(`${at}${valueText(field, x)} → ${valueText(field, y)}`);
  };
  if (!(Array.isArray(a) || isObj(a)) || !(Array.isArray(b) || isObj(b))) return null;
  walk(a, b, '');
  return out;
}

type Group = { at: number; what: string; before: unknown; after: unknown; note: string; field: string; where: string[]; source: SettingChange['source'] };
/** The same change made to many strategies in the same minute is one line: "Target 92% → 94%, 36 strategies". */
export function groupChanges(xs: readonly SettingChange[], names: Map<number, string>): Group[] {
  const out = new Map<string, Group>();
  for (const c of xs) {
    const what = whatChanged(c);
    const k = `${Math.floor(c.at / 60_000)}|${what}|${JSON.stringify(c.before)}|${JSON.stringify(c.after)}|${c.note}`;
    const where = `${c.accountId === null ? 'Desk' : names.get(c.accountId) ?? `#${c.accountId}`}${c.kind === 'strategy' ? ` ${c.name ?? c.key}` : ''}`;
    const g = out.get(k);
    if (g) g.where.push(where);
    else out.set(k, { at: c.at, what, before: c.before, after: c.after, note: c.note, field: c.field, where: [where], source: c.source });
  }
  return [...out.values()];
}
/** The session day a moment belongs to: 17:30 IST onward is the next day's session. */
export function sessionDayOf(ms: number): string {
  const ist = new Date(ms + 5.5 * 3_600_000);
  const d = ist.toISOString().slice(0, 10);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes() >= 17 * 60 + 30 ? shift(d, 1) : d;
}

function whereText(where: string[]): string {
  if (where.length === 1) return where[0]!;
  const by = new Map<string, number>();
  for (const w of where) { const a = w.split(' ')[0]!; by.set(a, (by.get(a) ?? 0) + 1); }
  return `${where.length} places: ${[...by].map(([a, n]) => `${a} ${n}`).join(', ')}`;
}

function Timeline({ changes, names, day }: { changes: SettingChange[] | null; names: Map<number, string>; day: string | null }) {
  const [open, setOpen] = useState<string | null>(null);
  if (changes === null) return <Empty>Reading the setting changes…</Empty>;
  const mine = day === null ? changes : changes.filter((c) => sessionDayOf(c.at) === day);
  if (mine.length === 0) {
    return <Empty>No setting changes{day ? ` in the ${dayName(day)} session` : ' in these days'}. Changes are recorded from 15 Dec 11:57 onward; older ones come in with the backfill.</Empty>;
  }
  const groups = groupChanges(mine, names).reverse();
  const byDay = new Map<string, Group[]>();
  for (const g of groups) { const d = sessionDayOf(g.at); (byDay.get(d) ?? byDay.set(d, []).get(d)!).push(g); }
  return (
    <div className="grid gap-2">
      {[...byDay].map(([d, gs]) => (
        <div key={d}>
          <div className="mb-1 text-[12px] font-semibold">{dayName(d)} session <span className="font-normal text-muted-foreground">· {gs.length} change{gs.length === 1 ? '' : 's'}</span></div>
          <ol className="m-0 list-none border-l-2 border-border p-0 pl-3 text-[12.5px]">
            {gs.map((g, i) => {
              const id = `${d}-${i}`;
              return (
                <li key={id} className="relative py-1 before:absolute before:-left-[17px] before:top-[10px] before:h-[8px] before:w-[8px] before:rounded-full before:bg-[var(--accent)]">
                  <When>{clock(g.at)}</When>{' '}<b>{g.what}</b>{' '}
                  {g.note && !/^(new|removed)/.test(g.note) && g.field.endsWith('methods')
                    ? <span>{g.note}</span>
                    : g.before === null ? <span className="text-[var(--up)]">{g.note.split(',')[0] || 'new'}</span>
                    : g.after === null ? <span className="text-[var(--down)]">removed</span>
                    : (() => {
                        const inside = insideDiff(g.field, g.before, g.after);
                        if (inside === null) return <span><span className="text-muted-foreground line-through">{valueText(g.field, g.before)}</span> → <b>{valueText(g.field, g.after)}</b></span>;
                        if (inside.length === 0) return <span className="text-muted-foreground">no real difference (only the order it is stored in)</span>;
                        return <span>{inside.slice(0, 6).join('; ')}{inside.length > 6 ? `; and ${inside.length - 6} more` : ''}</span>;
                      })()}
                  {' '}
                  <button type="button" className="text-[11.5px] text-muted-foreground underline decoration-dotted" onClick={() => setOpen(open === id ? null : id)}>{whereText(g.where)}</button>
                  {g.source === 'backfill' && <span className="ml-1"><Badge tone="dim">from the evening snapshot</Badge></span>}
                  {open === id && <div className="mt-0.5 text-[11.5px] text-muted-foreground">{g.where.join(' · ')}</div>}
                </li>
              );
            })}
          </ol>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- the runs

const RUN_WORDS: Record<ReplayRun['status'], string> = { queued: 'Waiting', running: 'Running', done: 'Done', failed: 'Failed', cancelled: 'Stopped' };
const RUN_TONE: Record<ReplayRun['status'], 'up' | 'down' | 'dim' | 'accent'> = { queued: 'dim', running: 'accent', done: 'up', failed: 'down', cancelled: 'dim' };

function Runs({ runs, onCancel }: { runs: ReplayRun[] | null; onCancel: (id: number) => void }) {
  if (runs === null) return <Empty>Reading…</Empty>;
  if (runs.length === 0) return <Empty>No replay asked for yet. Pick the days at the top and press "Replay these days".</Empty>;
  return (
    <ul className="m-0 grid list-none gap-1 p-0 text-[12.5px]">
      {runs.slice(0, 10).map((r) => (
        <li key={r.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/40 pt-1">
          <Badge tone={RUN_TONE[r.status]}>{RUN_WORDS[r.status]}</Badge>
          <span className="font-medium">{r.from === r.to ? dayName(r.from) : `${dayName(r.from)} – ${dayName(r.to)}`}</span>
          <span className="text-muted-foreground">{r.kind === 'button' ? 'asked here' : r.kind}</span>
          {(r.status === 'running' || r.status === 'done') && r.totalDays > 0 && (
            <span className="flex items-center gap-1">
              <span className="inline-block h-[6px] w-[80px] overflow-hidden rounded bg-muted"><span className="block h-full bg-[var(--accent)]" style={{ width: `${Math.round((r.doneDays / r.totalDays) * 100)}%` }} /></span>
              {r.doneDays}/{r.totalDays} days{r.currentDay ? ` · now ${dayName(r.currentDay)}` : ''}
            </span>
          )}
          <When className="text-[11.5px]">{clock(r.finishedAt ?? r.startedAt ?? r.requestedAt)}</When>
          {r.error && <span className="text-[var(--down)]">{r.error}</span>}
          {(r.status === 'queued' || r.status === 'running') && (
            <button type="button" className="inline-flex items-center gap-1 text-[var(--accent)]" onClick={() => onCancel(r.id)}><Square size={11} aria-hidden /> Stop</button>
          )}
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------- the screen

function bookOf(d: CompareDay): string {
  if (d.replayed.length === 0) return '';
  const b = new Set(d.replayed.map((x) => x.book));
  return b.size > 1 ? '10-s / 1-min' : b.has('10s') ? '10-s' : '1-min';
}

export function ReplayScreen({ account, accounts = [] }: { account: number | null; accounts?: { id: number; name: string }[] }) {
  const today = istToday();
  const [range, setRange] = useState<Range>({ from: shift(today, -6), to: today });
  const [data, setData] = useState<Compare | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [changes, setChanges] = useState<SettingChange[] | null>(null);
  const [runs, setRuns] = useState<ReplayRun[] | null>(null);
  const [day, setDay] = useState<string | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const names = useMemo(() => new Map(accounts.map((a) => [a.id, a.name])), [accounts]);

  const load = useCallback(() => {
    let live = true;
    setError(null); setData(null);
    getCompare(range, account).then((x) => { if (live) setData(x); }, (e: Error) => { if (live) setError(e.message); });
    getTimeline(range, account).then((x) => { if (live) setChanges(x.changes); }, () => { if (live) setChanges([]); });
    return () => { live = false; };
  }, [range.from, range.to, account]);
  useEffect(() => load(), [load]);

  const busy = runs?.some((r) => r.status === 'queued' || r.status === 'running') ?? false;
  useEffect(() => {
    let live = true;
    const read = () => getRuns().then((x) => { if (live) setRuns(x.runs); }, () => { if (live) setRuns((r) => r ?? []); });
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
      setAsking(r.created ? 'Queued — the replay worker will run it.' : 'These days are already waiting or running.');
      setRuns((await getRuns()).runs);
    } catch (e) { setAsking((e as Error).message); }
  };
  const stop = async (id: number) => { try { await cancelRun(id); setRuns((await getRuns()).runs); } catch (e) { setAsking((e as Error).message); } };

  const dayRow = day ? data?.days.find((d) => d.day === day) ?? null : null;
  const t = data?.totals;
  const missing = data ? data.days.filter((d) => d.missing.length > 0 && d.day < today).length : 0;
  const who = account === null ? 'All accounts' : names.get(account) ?? `Account ${account}`;
  const openRange = (by: ExitKind | null, title: string) => setOpened({ from: range.from, to: range.to, by, title });

  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
      {/* Always on top, whatever has loaded: the days, and the button that has them replayed. */}
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-[var(--card)] p-2.5">
        <History size={16} aria-hidden className="text-[var(--accent)]" />
        <b className="text-[14px]">Replay · {who}</b>
        <DateRangePicker value={range} onChange={(v) => { setRange(v); setDay(null); setOpened(null); }} />
        <button type="button" onClick={() => void ask()} disabled={asking === 'Asking…'}
          className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent)] px-3 py-1.5 text-[13px] font-semibold text-black disabled:opacity-60">
          <Play size={13} aria-hidden /> Replay these days
        </button>
        <span className="text-[12px] text-muted-foreground">
          {asking ?? (missing > 0 ? `${missing} past day${missing === 1 ? '' : 's'} of ${describeRange(range)} not replayed yet` : 'Replays use the settings that were live each day; the 10-second book where it is kept, else 1-minute.')}
        </span>
      </div>

      <Panel title={`${describeRange(range)} · real vs replay`}>
        {error ? <Empty>Could not read the trades: {error}. Try a shorter range.</Empty> : !data || !t ? <Empty>Reading the trades…</Empty> : (
          <>
            {t.replayedDays === 0 && (
              <p className="m-0 mb-2 rounded bg-muted/60 px-2 py-1.5 text-[12.5px] text-muted-foreground">
                No day in this range is replayed yet, so only the real side shows. Press <b>Replay these days</b> to fill in the replay.
              </p>
            )}
            <Figures real={t.replayedDays > 0 ? t.realOnReplayed : t.real} replay={t.replayedDays > 0 ? t.replay : null} onOpen={openRange} />
            {t.replayedDays > 0 && t.replayedDays < data.days.length && (
              <p className="m-0 mt-1 text-[12px] text-muted-foreground">
                Both sides cover the {t.replayedDays} replayed day{t.replayedDays === 1 ? '' : 's'} only. Real over every day: {signedInr(t.real.net)} on {count(t.real.trades)} trades.
              </p>
            )}
          </>
        )}
      </Panel>

      {opened && <TradesOpened opened={opened} account={account} names={names} onClose={() => setOpened(null)}
        onKind={(by, title) => setOpened({ ...opened, by, title })} />}

      {data && (
        <Panel title="Day by day">
          <p className="m-0 mb-1 text-[12px] text-muted-foreground">Tap a day for its own figures and setting changes.</p>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[620px] text-[13px] tabular-nums" aria-label="Day by day">
              <thead>
                <tr className="text-[10.5px] uppercase tracking-[0.5px] text-muted-foreground">
                  <th className="py-1 text-left font-medium">Day</th>
                  <th className="py-1 text-right font-medium">Real</th>
                  <th className="py-1 text-right font-medium">Replay</th>
                  <th className="py-1 text-right font-medium">Difference</th>
                  <th className="py-1 text-right font-medium">SL real / replay</th>
                  <th className="py-1 pl-2 text-left font-medium">Notes</th>
                </tr>
              </thead>
              <tbody>
                {[...data.days].reverse().map((d) => (
                  <tr key={d.day} className={cn('cursor-pointer border-t border-border/40 hover:bg-muted/40', day === d.day && 'bg-muted/60')}
                    onClick={() => { setDay(day === d.day ? null : d.day); setOpened(null); }}>
                    <td className="py-1.5"><When>{dayName(d.day)}</When></td>
                    <td className="py-1.5 text-right"><span className={toneCls(d.real.net)}>{signedInr(d.real.net)}</span> <span className="text-[11px] text-muted-foreground">{d.real.trades}</span></td>
                    <td className="py-1.5 text-right">{d.replay ? <><span className={toneCls(d.replay.net)}>{signedInr(d.replay.net)}</span> <span className="text-[11px] text-muted-foreground">{d.replay.trades}</span></> : <span className="text-muted-foreground">—</span>}</td>
                    <td className="py-1.5 text-right"><DiffBadge real={d.real.net} replay={d.replay?.net ?? null} /></td>
                    <td className="py-1.5 text-right">{d.real.byExit.sl.n} / {d.replay ? d.replay.byExit.sl.n : '—'}</td>
                    <td className="py-1.5 pl-2">
                      <span className="flex flex-wrap gap-1">
                        {bookOf(d) && <Badge tone="dim">{bookOf(d)} book</Badge>}
                        {d.changes > 0 && <Badge tone="accent">{d.changes} setting change{d.changes === 1 ? '' : 's'}</Badge>}
                        {d.day === today && <Badge tone="dim">today, still trading</Badge>}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      {dayRow && (
        <Panel title={`${dayName(dayRow.day)} · real vs replay`} right={<button type="button" className="text-[12.5px] text-[var(--accent)]" onClick={() => setDay(null)}>Close</button>}>
          <Figures real={dayRow.real} replay={dayRow.replay}
            onOpen={(by, title) => setOpened({ from: dayRow.day, to: dayRow.day, by, title })} />
          <p className="m-0 mt-1 text-[12px] text-muted-foreground">
            {dayRow.replayed.length
              ? `Replayed on the ${bookOf(dayRow)} book: ${dayRow.replayed.map((x) => `${names.get(x.account) ?? `account ${x.account}`} at ${clock(x.replayedAt)}`).join(', ')}.${dayRow.missing.length ? ` Not replayed: ${dayRow.missing.map((a) => names.get(a) ?? a).join(', ')}.` : ''}`
              : 'This day is not replayed yet.'}
          </p>
        </Panel>
      )}

      <Panel title={day ? `Setting changes · ${dayName(day)} session` : 'Setting changes'}>
        <Timeline changes={changes} names={names} day={day} />
      </Panel>

      <Panel title="Replay runs">
        <Runs runs={runs} onCancel={(id) => void stop(id)} />
      </Panel>
    </div>
  );
}
