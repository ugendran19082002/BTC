import { useEffect, useState } from 'react';
import { getLeveragePrice, saveLeveragePrice, type LeveragePriceSetting, type LeveragePriceView } from '@/api/desk';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { usePoll } from '@/hooks/usePoll';
import { inr } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * Leverage by option price, of the account shown (owner, 17 Dec 2026: "150 above 25 leverage ... 20 above or below 200",
 * "account wise create, strategy screen"): rows of price → leverage, the dearest first, and one for everything cheaper.
 * Beside each, what it costs and what it gives at BTC's price now: the margin a lot locks, and the most the stop can sit
 * over the price sold at. Off by default (200x for every sale); kept with Save, used from the next sale. A contract
 * already sold on keeps the leverage it has: Delta holds one a contract.
 */
type Row = { from: string; leverage: string };
type Draft = { on: boolean; rows: Row[]; below: string };
export const LEVERAGE_ROWS_MAX = 10;
const toDraft = (s: LeveragePriceSetting): Draft => ({ on: s.on, rows: s.rows.map((r) => ({ from: String(r.from), leverage: String(r.leverage) })), below: String(s.below) });
const n = (x: string) => (x.trim() === '' ? NaN : Number(x));
const lever = (x: number) => Number.isInteger(x) && x >= 1 && x <= 200;

/** The draft as a setting; null while a figure will not read (said in `why`). */
export function fromLeverageDraft(d: Draft): { setting: LeveragePriceSetting | null; why: string | null } {
  const rows = d.rows.map((r) => ({ from: n(r.from), leverage: n(r.leverage) }));
  for (const [i, r] of rows.entries()) {
    if (!Number.isFinite(r.from) || r.from < 1 || r.from > 5_000) return { setting: null, why: `Row ${i + 1}: the option price is $1 to $5,000.` };
    if (!lever(r.leverage)) return { setting: null, why: `Row ${i + 1}: the leverage is a whole number, 1 to 200.` };
  }
  if (new Set(rows.map((r) => r.from)).size < rows.length) return { setting: null, why: 'Two rows start at the same price.' };
  if (!lever(n(d.below))) return { setting: null, why: 'The leverage for cheaper options is a whole number, 1 to 200.' };
  return { setting: { on: d.on, rows: rows.sort((a, b) => b.from - a.from), below: n(d.below) }, why: null };
}

/** The margin a lot locks, dollars, and the most a stop may sit over the price sold at: the server's own figures (margin.ts, order-plan.ts). */
export const marginPerLot = (spot: number, leverage: number) => (spot * 0.001) / leverage;
export const stopRoom = (spot: number, leverage: number) => Math.floor(((spot * 0.5) / leverage) * 0.9);

const held = (v: LeveragePriceView) => v.reading.held.map((h) => `${h.trades} at ${h.leverage}×`).join(', ');

type Names = readonly { id: number; name: string }[];
/** On every account at once: which have it on. Set on each account's own tab, as its strategies are. */
function Several({ v, accounts }: { v: LeveragePriceView; accounts: Names }) {
  return (
    <div className="grid gap-1.5">
      <ul aria-label="Leverage by price, each account" className="m-0 grid list-none gap-1 p-0">
        {v.accounts.map((a) => (
          <li key={a.id} className="flex items-center justify-between gap-2 text-[13px]">
            <span className="min-w-0 truncate">{accounts.find((x) => x.id === a.id)?.name ?? `Account ${a.id}`}</span>
            <span className={cn('flex-none', a.on ? 'font-semibold text-[var(--accent)]' : 'text-muted-foreground')}>{a.on ? 'On: by price' : 'Off: 200×'}</span>
          </li>
        ))}
      </ul>
      <p className="m-0 text-[12px] text-muted-foreground">Set on each account&apos;s own tab: choose an account above.</p>
    </div>
  );
}

export function LeveragePriceEditor({ data, error, refresh, several = false, accounts = [] }: {
  data: LeveragePriceView | null | undefined; error?: Error | null; refresh: () => Promise<unknown> | void; several?: boolean; accounts?: Names;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => { if (data?.setting && !draft) setDraft(toDraft(data.setting)); }, [data]); // eslint-disable-line react-hooks/exhaustive-deps
  if (data && !data.setting) return <p className="m-0 text-[12px] text-muted-foreground">Leverage by price: not on this server yet.</p>;
  if (!data || !draft) return <p className="m-0 text-[12px] text-muted-foreground">{error ? `Leverage by price: ${error.message}` : 'Reading the leverage by price…'}</p>;
  if (several) return <Several v={data} accounts={accounts} />;

  const built = fromLeverageDraft(draft);
  const changed = JSON.stringify(draft) !== JSON.stringify(toDraft(data.setting));
  const spot = data.reading.spot;
  const set = (patch: Partial<Draft>) => setDraft((d) => d && ({ ...d, ...patch }));
  const row = (i: number, patch: Partial<Row>) => set({ rows: draft.rows.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  const save = async () => {
    if (!built.setting) { setRefusal(built.why); return; }
    setBusy(true); setRefusal(null);
    try { const r = await saveLeveragePrice(built.setting); setDraft(toDraft(r.setting)); await refresh(); } catch (e) { setRefusal((e as Error).message); } finally { setBusy(false); }
  };
  const input = 'm-0 h-9 w-full min-w-0 rounded-md border border-solid border-border bg-[var(--bg)] px-1.5 text-right font-[inherit] text-[13px] tabular-nums text-foreground';
  const grid = 'grid grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_28px] items-center gap-1.5';
  const worth = (text: string) => {
    const x = n(text);
    const ok = spot !== null && lever(x);
    return (
      <>
        <span role="cell" className="text-right text-[12.5px] tabular-nums">{ok ? inr(marginPerLot(spot, x) * data.usdInr) : '—'}</span>
        <span role="cell" className="text-right text-[12.5px] tabular-nums text-muted-foreground">{ok ? `+$${stopRoom(spot, x).toLocaleString('en-IN')}` : '—'}</span>
      </>
    );
  };

  return (
    <section aria-label="Leverage by option price" className="grid min-w-0 gap-2.5">
      <Switch
        label="Leverage by option price" checked={draft.on} onCheckedChange={(on) => set({ on })} className="py-0"
        description={draft.on ? 'On: each new sale goes out at the leverage of its price below.' : 'Off: every sale goes out at 200×. The rows below are kept, not used.'}
      />
      <div role="table" aria-label="Leverage rows" className={cn('grid gap-1.5', !draft.on && 'opacity-70')}>
        <div role="row" className={cn(grid, 'text-[11.5px] leading-tight text-muted-foreground')}>
          <span role="columnheader">Price from $</span><span role="columnheader">Leverage ×</span>
          <span role="columnheader" className="text-right">Margin a lot</span><span role="columnheader" className="text-right">Stop at most</span><span />
        </div>
        {draft.rows.map((r, i) => (
          <div role="row" key={i} className={grid}>
            <input type="number" inputMode="decimal" min={1} aria-label={`Row ${i + 1} price from`} value={r.from} disabled={busy} onChange={(e) => row(i, { from: e.target.value })} className={input} />
            <input type="number" inputMode="numeric" min={1} max={200} aria-label={`Row ${i + 1} leverage`} value={r.leverage} disabled={busy} onChange={(e) => row(i, { leverage: e.target.value })} className={input} />
            {worth(r.leverage)}
            <button type="button" aria-label={`Remove row ${i + 1}`} disabled={busy || draft.rows.length <= 1} onClick={() => set({ rows: draft.rows.filter((_, j) => j !== i) })}
                    className="m-0 h-9 w-7 cursor-pointer appearance-none rounded-md border-0 bg-transparent p-0 font-[inherit] text-[15px] text-muted-foreground disabled:opacity-40">×</button>
          </div>
        ))}
        <div role="row" className={grid}>
          <span role="cell" className="text-[12.5px] text-muted-foreground">Cheaper</span>
          <input type="number" inputMode="numeric" min={1} max={200} aria-label="Cheaper leverage" value={draft.below} disabled={busy} onChange={(e) => set({ below: e.target.value })} className={input} />
          {worth(draft.below)}<span />
        </div>
      </div>
      <button type="button" disabled={busy || draft.rows.length >= LEVERAGE_ROWS_MAX} onClick={() => set({ rows: [...draft.rows, { from: '', leverage: '' }] })}
              className="m-0 h-9 cursor-pointer justify-self-start rounded-md border border-dashed border-border bg-transparent px-3 font-[inherit] text-[12.5px] text-foreground disabled:opacity-50">+ Add row</button>
      <p className="m-0 text-[12px] leading-snug text-muted-foreground">
        {spot !== null && <>At BTC ${Math.round(spot).toLocaleString('en-IN')}. </>}
        {data.reading.freeUsd !== null && <>Free balance <b className="text-foreground">{inr(data.reading.freeUsd * data.usdInr)}</b>. </>}
        {data.reading.held.length > 0 && <>Open now: {held(data)}. </>}
        A lower leverage locks more margin, so fewer sales fit. A contract already sold on keeps its leverage until it is closed.
      </p>
      <p className="m-0 text-[12px] leading-snug text-[var(--warn)]">
        Replay 13 Oct – 16 Dec, all 4 accounts, with the rows it starts with: the sales alone +₹12,121 against 200×, but ₹37,205 behind it with the wallets&apos; margin and the burst trades counted.
      </p>
      {(refusal || (changed && built.why)) && <p role="alert" className="m-0 text-[12px] text-[var(--down)]">{refusal ?? built.why}</p>}
      {changed && (
        <div className="grid grid-cols-2 gap-2">
          <button type="button" disabled={busy || !built.setting} onClick={() => void save()} className="m-0 h-10 cursor-pointer rounded-md border-0 bg-foreground font-[inherit] text-[14px] font-semibold text-background disabled:opacity-40">{busy ? 'Saving…' : 'Save'}</button>
          <button type="button" disabled={busy} onClick={() => { setDraft(toDraft(data.setting)); setRefusal(null); }} className="m-0 h-10 cursor-pointer rounded-md border border-solid border-border bg-transparent font-[inherit] text-[14px] text-foreground">Cancel</button>
        </div>
      )}
    </section>
  );
}

/** The editor on its own, read and kept fresh here; the phone shows the rows to read only (`mobile/SettingsView`, 18 Dec 2026). */
export function LeveragePriceCard({ several = false, accounts = [] }: { several?: boolean; accounts?: Names }) {
  const { data, error, refresh } = usePoll(getLeveragePrice, 60_000);
  return <LeveragePriceEditor data={data} error={error} refresh={refresh} several={several} accounts={accounts} />;
}

/** The pill on the Strategy screen's limits row: on or off at a glance, the rows on a tap. */
export function LeveragePrice({ several = false, accounts = [] }: { several?: boolean; accounts?: Names }) {
  const { data, error, refresh } = usePoll(getLeveragePrice, 60_000);
  if (!data?.setting) return null;   // a server from before it
  const onCount = data.accounts.filter((a) => a.on).length;
  const on = several ? onCount > 0 : data.setting.on;
  const words = several ? (onCount ? `on for ${onCount} of ${data.accounts.length}` : 'off · 200×')
    : on ? `on · ${[...data.setting.rows.map((r) => r.leverage), data.setting.below].reduce((a, b) => Math.min(a, b))}×–${Math.max(data.setting.below, ...data.setting.rows.map((r) => r.leverage))}×` : 'off · 200×';
  return (
    <Popover>
      <PopoverTrigger
        className="desk-badge-pill inline-flex cursor-pointer items-center gap-1.5" title="The leverage each sale goes out at, by the option's price: this account's"
        style={on
          ? { background: 'color-mix(in srgb, var(--accent) 12%, transparent)', color: 'var(--accent)', border: '1px solid color-mix(in srgb, var(--accent) 30%, transparent)' }
          : { background: 'color-mix(in srgb, var(--text) 5%, transparent)', color: 'var(--text)', border: '1px solid var(--line)' }}
      >
        <span>Leverage by price</span><span className={cn(!on && 'text-muted-foreground')}>{words}</span>
      </PopoverTrigger>
      <PopoverContent aria-label="Leverage by option price" collisionPadding={8} className="max-h-[var(--radix-popover-content-available-height)] w-[min(26rem,calc(100vw-16px))] overflow-y-auto">
        <LeveragePriceEditor data={data} error={error} refresh={refresh} several={several} accounts={accounts} />
      </PopoverContent>
    </Popover>
  );
}
