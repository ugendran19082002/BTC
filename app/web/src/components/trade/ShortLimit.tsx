import { useEffect, useState } from 'react';
import { getSettings, setShortCap, type ShortCap } from '@/api/desk';
import { cn } from '@/lib/utils';

/**
 * The short limit -- the most contracts held short at once, across all strikes. Editable, but the server decides: it
 * refuses one above what margin can carry, and this shows the answer it gave rather than the number typed.
 */
export function ShortLimit({ held, inForce, readOnly = false }: { held: number; inForce: number; readOnly?: boolean }) {
  const [shortCap, setShortCapState] = useState<ShortCap | null>(null);
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  useEffect(() => {
    // Read-only (several accounts): the limit is the sum handed in, not one account's setting.
    if (readOnly) return;
    let live = true;
    getSettings()
      .then((r) => { if (live) setShortCapState(r.shortCap); })
      // Still worth showing without it; the limit in force comes from the status poll.
      .catch(() => {});
    return () => { live = false; };
  }, [readOnly]);

  const limit = readOnly ? inForce : shortCap?.inForce ?? inForce;
  const ceiling = shortCap?.ceiling ?? null;
  const used = limit > 0 ? held / limit : 0;
  const name = 'Short limit';

  const save = async () => {
    const n = Number(draft);
    if (!Number.isInteger(n) || n < 1) {
      setRefusal('Enter a whole number of contracts, 1 or more.');
      return;
    }
    setSaving(true);
    setRefusal(null);
    try {
      setShortCapState((await setShortCap(n)).shortCap);
      setEditing(false);
    } catch (e) {
      setRefusal((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    // The Edit button sits over the list's corner, not inside it: a <dl> holds names and values only.
    <div className="relative">
      <dl className="m-0">
        <dt
          className="m-0 w-fit cursor-help text-[12px] text-muted-foreground underline decoration-dotted underline-offset-2"
          title="The most contracts this account will be short across all strikes. New sells stop here."
        >
          {name}
        </dt>
        <dd className="m-0 mt-0.5 tabular-nums" aria-label="short cap">
          <span className="text-[13px] text-foreground">
            {held} <span className="text-[11.5px] text-[var(--dim)]">of {limit} contracts</span>
          </span>
        </dd>
      </dl>
      {!editing && !readOnly && (
        <button
          type="button" aria-label={`Edit the ${name.toLowerCase()}`}
          className="absolute right-0 top-0 m-0 inline-flex min-h-7 -translate-y-1.5 appearance-none items-center border-0 bg-transparent p-0 font-[inherit] text-[11.5px] text-muted-foreground underline underline-offset-2"
          onClick={() => { setDraft(String(limit)); setRefusal(null); setEditing(true); }}
        >
          Edit
        </button>
      )}

      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-[var(--line)]">
        <div
          className={cn('h-full rounded-full', used > 0.75 ? 'bg-[var(--down)]' : 'bg-[var(--warn)]')}
          style={{ width: `${Math.min(100, used * 100)}%` }}
        />
      </div>

      {editing && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <input
            type="number"
            min={1}
            step={1}
            inputMode="numeric"
            value={draft}
            aria-label="most contracts short"
            className="h-9 w-24 rounded border border-[var(--line)] bg-transparent px-2 text-[14px] tabular-nums text-foreground"
            onChange={(e) => setDraft(e.target.value)}
          />
          <button
            type="button"
            disabled={saving}
            className="h-9 rounded border border-[var(--line)] px-3 text-[13px] text-foreground disabled:opacity-50"
            onClick={save}
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
          <button
            type="button"
            className="h-9 px-2 text-[12px] text-muted-foreground underline underline-offset-2"
            onClick={() => { setEditing(false); setRefusal(null); }}
          >
            Cancel
          </button>
          {ceiling !== null && (
            <span className="text-[11px] text-[var(--dim)]">Margin allows {ceiling} at 200x</span>
          )}
        </div>
      )}

      {refusal && <p className="m-0 mt-1 text-[11px] font-medium text-[var(--down)]">{refusal}</p>}
    </div>
  );
}
