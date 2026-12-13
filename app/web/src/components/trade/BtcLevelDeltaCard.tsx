import { useEffect, useState } from 'react';
import { getBtcLevelDelta, saveBtcLevelDelta, type BtcLevelDeltaSetting, type BtcLevelReading, type BtcLevelSession } from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

/**
 * The BTC-level delta of the account shown (owner, 11 Dec 2026; rows by the fall from BTC's own high since 13 Dec 2026:
 * "btc level thookitu replace this"): a table of "% below the high of the last N days" rows by time sessions, every figure
 * typed in -- add or remove rows and sessions -- and the delta a new sale takes is the cell the fall and the clock are in.
 * Owner's limits: a session starting 13:00–17:30 takes 0.07–0.11, any other 0.08–0.13. A blank cell keeps the strategy's
 * own; "Lower only" never takes a cell above it; no high on record (under 5/6 of the window's days) keeps it too. The
 * distance rule, where it fires, still wins. Off by default; kept with Save; open trades are not touched.
 */
export const MAX_SESSIONS = 4;
export const MAX_LEVELS = 20;
export const WINDOW_MIN = 15;
export const WINDOW_MAX = 60;
type DraftLevel = { from: string; deltas: string[] };
type Draft = { on: boolean; lowerOnly: boolean; windowDays: string; sessions: BtcLevelSession[]; levels: DraftLevel[] };

const toDraft = (s: BtcLevelDeltaSetting): Draft => ({
  on: s.on, lowerOnly: s.lowerOnly, windowDays: String(s.windowDays), sessions: s.sessions.map((x) => ({ ...x })),
  levels: s.levels.map((l) => ({ from: String(l.from), deltas: l.deltas.map((d) => (d === null ? '' : String(d))) })),
});
const hm = (x: string) => Number(x.slice(0, 2)) * 60 + Number(x.slice(3, 5));
/** The owner's limits for a session's cells: a session starting 13:00 up to 17:30 is the afternoon's. */
export const sessionLimits = (x: BtcLevelSession): [number, number] => (hm(x.from) >= 13 * 60 && hm(x.from) < 17 * 60 + 30 ? [0.07, 0.11] : [0.08, 0.13]);
/** The draft as a setting, rows in order; null while a figure will not read (said in `why`). */
export function fromDraft(d: Draft): { setting: BtcLevelDeltaSetting | null; why: string | null } {
  const windowDays = Number(d.windowDays);
  if (!Number.isInteger(windowDays) || windowDays < WINDOW_MIN || windowDays > WINDOW_MAX) return { setting: null, why: `The high is over ${WINDOW_MIN} to ${WINDOW_MAX} days, a whole number.` };
  const levels: BtcLevelDeltaSetting['levels'] = [];
  for (const [i, l] of d.levels.entries()) {
    const from = Number(l.from.replace(/%/g, ''));
    if (l.from.trim() === '' || !Number.isFinite(from) || from < 0 || from > 100) return { setting: null, why: `Row ${i + 1}: give the % below the high it starts at, 0 to 100.` };
    const deltas: (number | null)[] = [];
    for (const [j, x] of l.deltas.entries()) {
      if (x.trim() === '') { deltas.push(null); continue; }
      const v = Number(x);
      const s = d.sessions[j];
      const [lo, hi] = s ? sessionLimits(s) : [0.08, 0.13];
      if (!Number.isFinite(v) || v < lo - 1e-9 || v > hi + 1e-9) return { setting: null, why: `Row ${i + 1}, session ${j + 1}${s ? ` (${sessionWords(s)})` : ''}: a delta is ${lo} to ${hi}, or blank for the strategy's own.` };
      deltas.push(v);
    }
    levels.push({ from, deltas });
  }
  levels.sort((a, b) => a.from - b.from);
  if (levels.length && levels[0]!.from !== 0) return { setting: null, why: 'The first row starts at 0%.' };
  return { setting: { on: d.on, lowerOnly: d.lowerOnly, windowDays, sessions: d.sessions.map((x) => ({ from: x.from, to: x.to })), levels }, why: null };
}
const money = (n: number) => Math.round(n).toLocaleString('en-IN');
const pct = (n: number) => `${Math.round(n * 10) / 10}%`;
export const sessionWords = (x: BtcLevelSession) => `${x.from}–${x.to}`;
export const btcLevelWords = (x: BtcLevelDeltaSetting) =>
  `A new sale takes the delta of the cell BTC's fall from its ${x.windowDays}-day high and the clock are in${x.lowerOnly ? ', only where it is under the strategy\'s own' : ''}; a blank cell, or no high on record, keeps the strategy's own. The distance rule, where it fires, still wins. Open trades are not touched.`;

/** What the table gives this minute, said whether it is on or not: "BTC 47,944 · 30-day high 70,304 · 31.8% below → row 25% → S1 0.11 / S2 0.09". */
function Now({ r, s, on }: { r: BtcLevelReading; s: BtcLevelDeltaSetting; on: boolean }) {
  const hd = `${s.windowDays}-day high`;
  const level = r.level !== null ? s.levels[r.level] : null;
  const cells = r.row ? r.row.map((d, i) => `S${i + 1} ${d === null ? 'own' : d}`).join(' / ') : null;
  return (
    <p aria-label="BTC-level delta now" className="m-0 text-[12px] text-muted-foreground">
      {r.btc === null ? 'No BTC price now.' : (
        <>
          BTC <b className="text-foreground tabular-nums">{money(r.btc)}</b>
          {r.high === null ? (
            <> · {hd} unavailable ({r.days} of {s.windowDays} days on record) → <b className="text-foreground">the strategy&apos;s own</b></>
          ) : (
            <>
              {` · ${hd} ${money(r.high)} · `}<b className="text-foreground tabular-nums">{pct(r.below ?? 0)} below</b>
              {level ? ` → row ${level.from}%` : ' → under the first row'}
              {cells ? <> → <b className="text-foreground">{cells}</b></> : ''}
              {r.session === null ? ' · no session now: the strategy\'s own' : ''}
            </>
          )}
          {on ? '' : ' · rule off: shown as it would act'}
        </>
      )}
    </p>
  );
}

export function BtcLevelDeltaCard({ several = false }: { several?: boolean }) {
  const { data, error, refresh } = usePoll(getBtcLevelDelta, 30_000, { enabled: !several });
  const kept = data?.setting ?? null;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => { if (kept && !draft) setDraft(toDraft(kept)); }, [kept]); // eslint-disable-line react-hooks/exhaustive-deps

  if (several) return <p className="m-0 text-[12px] text-muted-foreground">BTC-level delta: set on each account&apos;s own tab.</p>;
  if (!data || !draft) return <p className="m-0 text-[12px] text-muted-foreground">{error ? `BTC-level delta: ${error.message}` : 'Reading the BTC-level delta…'}</p>;

  const built = fromDraft(draft);
  const changed = built.setting === null || JSON.stringify(built.setting) !== JSON.stringify(data.setting) || JSON.stringify(draft) !== JSON.stringify(toDraft(data.setting));
  const edit = (f: (d: Draft) => Draft) => setDraft((d) => d && f(d));
  const setSession = (i: number, k: 'from' | 'to', v: string) => edit((d) => ({ ...d, sessions: d.sessions.map((x, j) => (j === i ? { ...x, [k]: v } : x)) }));
  const addSession = () => edit((d) => ({ ...d, sessions: [...d.sessions, { from: '13:00', to: '17:30' }], levels: d.levels.map((l) => ({ ...l, deltas: [...l.deltas, ''] })) }));
  const dropSession = (i: number) => edit((d) => ({ ...d, sessions: d.sessions.filter((_, j) => j !== i), levels: d.levels.map((l) => ({ ...l, deltas: l.deltas.filter((_, j) => j !== i) })) }));
  const setFrom = (i: number, v: string) => edit((d) => ({ ...d, levels: d.levels.map((l, j) => (j === i ? { ...l, from: v } : l)) }));
  const setCell = (i: number, k: number, v: string) => edit((d) => ({ ...d, levels: d.levels.map((l, j) => (j === i ? { ...l, deltas: l.deltas.map((x, m) => (m === k ? v : x)) } : l)) }));
  const addLevel = () => edit((d) => {
    const top = d.levels.reduce((a, l) => Math.max(a, Number(l.from) || 0), 0);
    return { ...d, levels: [...d.levels, { from: String(d.levels.length ? Math.min(100, top + 5) : 0), deltas: d.sessions.map(() => '') }] };
  });
  const dropLevel = (i: number) => edit((d) => ({ ...d, levels: d.levels.filter((_, j) => j !== i) }));
  const save = async () => {
    if (!built.setting) { setRefusal(built.why); return; }
    setBusy(true); setRefusal(null);
    try {
      const r = await saveBtcLevelDelta(built.setting);
      setDraft(toDraft(r.setting));
      await refresh();
    } catch (e) {
      setRefusal((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const input = 'm-0 h-9 w-full min-w-0 rounded-md border border-solid border-border bg-[var(--bg)] px-1.5 font-[inherit] text-[13px] tabular-nums text-foreground';
  const small = 'h-9 rounded-md border border-solid border-border bg-transparent px-2 font-[inherit] text-[13px] text-foreground disabled:opacity-40';
  const cols = { gridTemplateColumns: `minmax(84px,1.3fr) repeat(${draft.sessions.length}, minmax(64px,1fr)) 32px` };
  const r = data.reading;

  return (
    <section aria-label="BTC-level delta" className="grid min-w-0 gap-2">
      <Switch
        label="BTC-level delta (delta by % below the 30-day high and time)" checked={draft.on} onCheckedChange={(v) => edit((d) => ({ ...d, on: v }))}
        description={draft.on && built.setting ? btcLevelWords(built.setting) : "Off: every sale takes the strategy's own delta."}
      />
      {r && <Now r={r} s={data.setting} on={data.setting.on} />}
      <label className="grid grid-cols-[1fr_88px] items-center gap-2 text-[12px] text-muted-foreground">
        High over the last … days ({WINDOW_MIN}–{WINDOW_MAX}; 30 replayed best)
        <input type="number" inputMode="numeric" step={1} min={WINDOW_MIN} max={WINDOW_MAX} aria-label="High over days" value={draft.windowDays}
          onChange={(e) => edit((d) => ({ ...d, windowDays: e.target.value }))} className="m-0 h-9 w-full min-w-0 rounded-md border border-solid border-border bg-[var(--bg)] px-1.5 font-[inherit] text-[13px] tabular-nums text-foreground" />
      </label>
      <Switch
        label="Lower only" checked={draft.lowerOnly} onCheckedChange={(v) => edit((d) => ({ ...d, lowerOnly: v }))}
        description={draft.lowerOnly ? "A cell above the strategy's own delta is not taken." : "The cell is taken, above the strategy's own too."}
      />

      <div className="grid gap-1">
        <p className="m-0 text-[12px] text-muted-foreground">Time sessions (IST; one that ends before it starts runs over midnight):</p>
        {draft.sessions.map((x, i) => (
          <div key={i} className="grid grid-cols-[auto_1fr_1fr_32px] items-center gap-1.5">
            <span className="text-[12px] font-semibold text-muted-foreground">S{i + 1}</span>
            <input type="time" step={60} aria-label={`Session ${i + 1} from`} value={x.from} onChange={(e) => setSession(i, 'from', e.target.value)} className={input} />
            <input type="time" step={60} aria-label={`Session ${i + 1} until`} value={x.to} onChange={(e) => setSession(i, 'to', e.target.value)} className={input} />
            <button type="button" aria-label={`Remove session ${i + 1}`} disabled={draft.sessions.length <= 1} onClick={() => dropSession(i)} className={small}>✕</button>
          </div>
        ))}
        <button type="button" disabled={draft.sessions.length >= MAX_SESSIONS} onClick={addSession} className={cn(small, 'justify-self-start')}>+ Session</button>
      </div>

      <div className="grid gap-1 overflow-x-auto">
        <p className="m-0 text-[12px] text-muted-foreground">Delta by how far BTC is below its {data.setting.windowDays}-day high (at or over the %, until the next row; the first row is 0%; morning sessions 0.08–0.13, from 13:00 0.07–0.11; blank = the strategy&apos;s own):</p>
        <div role="table" aria-label="Delta by % below the high and session" className="grid min-w-0 gap-1">
          <div role="row" className="grid gap-1.5 text-[11.5px] text-muted-foreground" style={cols}>
            <span role="columnheader">% below {draft.windowDays || '…'}-day high, from</span>
            {draft.sessions.map((x, i) => <span role="columnheader" key={i}>S{i + 1} {sessionWords(x)}</span>)}
            <span />
          </div>
          {draft.levels.map((l, i) => (
            <div role="row" key={i} className="grid items-center gap-1.5" style={cols}>
              <input type="number" inputMode="decimal" step={0.5} min={0} max={100} aria-label={`Row ${i + 1} % below from`} value={l.from} onChange={(e) => setFrom(i, e.target.value)} className={input} />
              {l.deltas.map((x, k) => {
                const [lo, hi] = sessionLimits(draft.sessions[k] ?? { from: '07:00', to: '13:00' });
                const live = r && data.setting.on && r.level === i && r.session === k && JSON.stringify(draft.levels.map((z) => z.from)) === JSON.stringify(data.setting.levels.map((z) => String(z.from)));
                return (
                  <input key={k} type="number" inputMode="decimal" step={0.01} min={lo} max={hi} placeholder="own"
                    aria-label={`Row ${i + 1} session ${k + 1} delta`} value={x} onChange={(e) => setCell(i, k, e.target.value)}
                    className={cn(input, live && 'border-foreground font-semibold')} />
                );
              })}
              <button type="button" aria-label={`Remove row ${i + 1}`} disabled={draft.levels.length <= 1} onClick={() => dropLevel(i)} className={small}>✕</button>
            </div>
          ))}
        </div>
        <button type="button" disabled={draft.levels.length >= MAX_LEVELS} onClick={addLevel} className={cn(small, 'justify-self-start')}>+ Row</button>
        <p className="m-0 text-[12px] text-muted-foreground">Your 13 Dec table, replayed 13 Oct – 10 Dec with the afternoon flow skip: net ₹1,01,786, +₹2,191 on the BTC-price table; worst day −₹4,417 the same; losing days 11 → 12.</p>
      </div>

      {(refusal || (changed && built.why)) && <p role="alert" className="m-0 text-[12px] text-[var(--down)]">{refusal ?? built.why}</p>}
      {changed && (
        <div className="grid grid-cols-2 gap-2">
          <button type="button" disabled={busy || !built.setting} onClick={() => void save()} className="h-10 rounded-md border-0 bg-foreground font-[inherit] text-[14px] font-semibold text-background disabled:opacity-40">
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button type="button" onClick={() => { setDraft(toDraft(data.setting)); setRefusal(null); }} className="h-10 rounded-md border border-solid border-border bg-transparent font-[inherit] text-[14px] text-foreground">
            Cancel
          </button>
        </div>
      )}
    </section>
  );
}
