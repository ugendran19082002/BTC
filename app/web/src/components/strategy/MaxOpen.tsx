import { useEffect, useRef, useState } from 'react';
import { MAX_GLOBAL_OPEN } from '@/types/strategy';
import { globalMaxOpenProblem } from '@/lib/strategy-totals';
import { cn } from '@/lib/utils';

/**
 * The desk-wide "at most open at once" (4 Oct 2026).
 *
 * Each strategy has its own limit, and five strategies each allowed ten is
 * fifty positions on an account whose margin carries a handful: the order that
 * does not fit is refused by Delta, and that is a penalty. So one number over
 * all of them, counted against every open position and working order the desk
 * holds; a signal past it is skipped and the history says so. 0 is no limit.
 *
 * Typed, and saved when the field is left or Enter is pressed -- it sits in a
 * header, where a Save button of its own would be one more thing to miss.
 */
export function GlobalMaxOpen({ value, allowed, openNow, busy, onSave, onInvalid }: {
  value: number;
  /** What the strategies switched on allow between them: the sum of their own limits. */
  allowed: number;
  openNow: number; busy: boolean; onSave: (n: number) => Promise<boolean>; onInvalid: (message: string) => void;
}) {
  /*
   * With no limit set, the field shows what the strategies allow between them:
   * that is the limit in force, and the number a lower one is typed against.
   * Typing that sum back is "no extra limit" again (saved as 0), so it goes on
   * following the strategies as they change.
   */
  const shown = value > 0 ? value : allowed;
  const full = value > 0 && openNow >= value;
  return (
    <label
      className="desk-badge-pill inline-flex items-center gap-1.5"
      title="One limit over every strategy: a signal is not taken while the desk already holds this many open trades -- positions and working orders, whichever strategy opened them. Each strategy's own limit still applies. It starts at what the strategies allow between them, and cannot be set above that."
      style={full
        ? { background: 'color-mix(in_srgb,_var(--accent)_10%,_transparent)', color: 'var(--accent)', border: '1px solid color-mix(in_srgb,_var(--accent)_30%,_transparent)' }
        : { background: 'color-mix(in_srgb,_var(--text)_5%,_transparent)', color: 'var(--text)', border: '1px solid var(--line)' }}
    >
      <span>At most open</span>
      <NumberCommit
        label="At most open at once, all strategies"
        value={shown}
        busy={busy}
        problem={(n) => globalMaxOpenProblem(n, allowed, MAX_GLOBAL_OPEN)}
        onInvalid={onInvalid}
        onSave={(n) => { const next = allowed > 0 && n === allowed ? 0 : n; return next !== value ? onSave(next) : Promise.resolve(true); }}
        className="h-6 w-11"
      />
      <span aria-label="open now, of the limit">
        {value > 0 ? `${openNow} of ${value} open` : allowed > 0 ? `all the strategies allow · ${openNow} open` : `no limit · ${openNow} open`}
      </span>
    </label>
  );
}

/**
 * A whole number typed in place and saved when the field is left or Enter is
 * pressed -- for the numbers that sit on a card, where opening a form to change
 * one is a detour and a Save button of its own would be one more thing to miss.
 *
 * Digits only. A number the rule refuses is said (`onInvalid`, in the rule's own
 * words) and put back, never sent; an unchanged one is not sent either; one the
 * server refuses goes back to what is saved, so the field never shows a number
 * the desk is not using. It follows the server's number, but not while it is
 * being typed into.
 */
export function NumberCommit({ label, value, busy, problem, onSave, onInvalid, className }: {
  /** Read by screen readers, and what a test finds it by. */
  label: string;
  value: number;
  busy?: boolean;
  /** Why this number cannot be saved, or null. */
  problem: (n: number) => string | null;
  /** Saves it; answers whether it was taken. */
  onSave: (n: number) => Promise<boolean>;
  onInvalid: (message: string) => void;
  className?: string;
}) {
  const [text, setText] = useState(String(value));
  const typing = useRef(false);
  useEffect(() => { if (!typing.current) setText(String(value)); }, [value]);
  const commit = () => {
    typing.current = false;
    const n = text.trim() === '' ? NaN : Number(text);
    const bad = problem(n);
    if (bad) { onInvalid(bad); setText(String(value)); return; }
    if (n !== value) void onSave(n).then((taken) => { if (!taken) setText(String(value)); });
  };
  return (
    <input
      aria-label={label}
      inputMode="numeric"
      value={text}
      disabled={busy}
      onFocus={() => { typing.current = true; }}
      onChange={(e) => setText(e.target.value.replace(/[^0-9]/g, ''))}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
      className={cn('m-0 rounded border border-solid border-border bg-[var(--bg)] px-1 text-center font-[inherit] text-[12px] tabular-nums text-foreground disabled:opacity-50', className)}
    />
  );
}
