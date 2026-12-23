import { useEffect, useMemo, useState } from 'react';
import { ArrowLeftRight, PlugZap } from 'lucide-react';
import {
  chooseMainAccount, getTransfer, sendTransfer, testMainAccount,
  type TransferAnswer, type TransferRow,
} from '@/api/transfer';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CodeInput } from '@/components/auth/CodeInput';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { Input } from '@/components/ui/input';
import { segGroup, segItem } from '@/components/ui/segment';
import { usePersisted } from '@/hooks/usePersisted';
import { usePoll } from '@/hooks/usePoll';
import { ago, inr, stamp, usdToInr } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * Logs -> Account transfer (owner, 23 Dec 2026): money from one of the desk's accounts to another. Desktop only (the
 * phone is view only).
 *
 * One of the four accounts is the main (parent) account on Delta ("main account 4 account la etho oru account ... default
 * high"): its saved key signs every transfer, as Delta asks, so no key of its own is added. It is chosen here, High until
 * another is, and kept only when Delta shows it has sub-accounts.
 *
 * Amounts in rupees by default, or dollars ("USD, INR rendu ma venum ... default on INR"); Delta is sent dollars, at the
 * desk's one rate (₹85). The server holds every rule (delta/transfer.ts): two desk accounts in the main account's family,
 * never more than the free money, a fresh authenticator code for each transfer, one at a time, never resent.
 */

type Cur = 'inr' | 'usd';
const RATE = usdToInr(1) ?? 85;
const field = 'grid gap-1 text-[11.5px] text-muted-foreground';
/** Dollars to the cent, always two places ("$0.11", never "$0.110"). */
const cents = (n: number) => `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** Rupees with the paise kept when there are any ("₹2,000.05", "₹2,125"): what a cent comes to is never hidden. */
const rupees = (v: number) => {
  const whole = Math.abs(v - Math.round(v)) < 0.005;
  return `${v < 0 ? '−' : ''}₹${Math.abs(v).toLocaleString('en-IN', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 2 })}`;
};
/** Dollars and rupees together, the way the screen says every figure. */
const both = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `${cents(n)} · ${rupees(n * RATE)}`);
/**
 * A typed amount as dollars to the nearest cent: Delta moves whole cents ($0.01 = ₹0.85), so ₹10 is $0.12 (₹10.20), the
 * closest it can be (owner: "10 kudatha 9.35 move aakuthu yen"). The free-money check still refuses anything over.
 */
const toUsd = (typed: number, cur: Cur) => Math.round((cur === 'inr' ? typed / RATE : typed) * 100 + 1e-9) / 100;
const newRequestId = () =>
  (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);

const STATUS: Record<TransferRow['status'], { tone: 'ok' | 'warn' | 'danger' | 'neutral'; label: string }> = {
  done: { tone: 'ok', label: 'Done' },
  refused: { tone: 'danger', label: 'Refused' },
  unknown: { tone: 'warn', label: 'Check on Delta' },
  sending: { tone: 'neutral', label: 'Sending' },
};

type Where = 'main' | 'move';
type Said = { ok: boolean; text: string } | null;
type Run = (where: Where, what: string, call: () => Promise<TransferAnswer>, done?: (a: TransferAnswer) => { ok: boolean; text: string } | null) => Promise<boolean>;
const SaidLine = ({ said }: { said: Said }) => (said
  ? <p role={said.ok ? 'status' : 'alert'} className={cn('m-0 mt-2 text-[12px]', said.ok ? 'text-[var(--up)]' : 'text-[var(--down)]')}>{said.text}</p>
  : null);

export function AccountTransferPanel() {
  const { data, error } = usePoll(getTransfer, 30_000);
  const [view, setView] = useState<TransferAnswer | null>(null);
  useEffect(() => { if (data) setView(data); }, [data]);
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState<({ where: Where } & NonNullable<Said>) | null>(null);
  const run: Run = async (where, what, call, done) => {
    setBusy(what);
    setSaid(null);
    try {
      const a = await call();
      setView(a);
      const r = done?.(a) ?? null;
      if (r) setSaid({ where, ...r });
      return true;
    } catch (e) {
      setSaid({ where, ok: false, text: (e as Error).message });
      void getTransfer().then(setView).catch(() => {});
      return false;
    } finally { setBusy(null); }
  };
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
      {error && !view && <p role="alert" className="m-0 text-[12px] text-[var(--down)]">Could not read the transfer screen: {error.message}</p>}
      {view && <MoveCard view={view} busy={busy} said={said} run={run} />}
      {view && <LogCard log={view.log} />}
    </div>
  );
}

function MainRow({ view, busy, said, run }: { view: TransferAnswer; busy: string | null; said: Said; run: Run }) {
  const m = view.main;
  return (
    <div className="mb-3 grid gap-1.5 rounded-md border border-border p-2.5">
      <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
        <label className="flex items-center gap-2">Main (parent) account on Delta
          <select aria-label="main account" className="h-8 rounded-md border border-input bg-background px-2 text-[13px]"
            value={m.accountId ?? ''} disabled={busy !== null}
            onChange={(e) => void run('main', 'main:choose', () => chooseMainAccount(Number(e.target.value)), (a) => (a.test ? { ok: a.test.ok, text: a.test.detail } : null))}>
            {m.accountId === null && <option value="">Choose…</option>}
            {view.parties.map((p) => <option key={p.party} value={p.party}>{p.name}</option>)}
          </select>
        </label>
        <Button type="button" size="sm" variant="outline" disabled={busy !== null || m.accountId === null}
          onClick={() => void run('main', 'main:test', testMainAccount, (a) => (a.test ? { ok: a.test.ok, text: a.test.detail } : null))}>
          <PlugZap size={13} aria-hidden /> {busy === 'main:test' ? 'Testing…' : 'Test'}
        </Button>
        {m.lastTest ? <Badge tone={m.lastTest.ok ? 'ok' : 'danger'}>{m.lastTest.ok ? 'Works' : 'Not the main account'} · tested {ago(m.lastTest.at)}</Badge>
          : <Badge>{m.chosen ? 'Not tested yet' : 'Default · not tested yet'}</Badge>}
        {!m.readable && m.accountId !== null && <Badge tone="danger">Its key cannot be read</Badge>}
      </div>
      <p className="m-0 text-[11.5px] text-muted-foreground">
        Delta moves money between your accounts only when the main account's key signs it; that account's saved key is used — no new key.
      </p>
      <SaidLine said={said} />
    </div>
  );
}

function MoveCard({ view, busy, said, run }: { view: TransferAnswer; busy: string | null; said: ({ where: Where } & NonNullable<Said>) | null; run: Run }) {
  const accounts = view.parties;
  const [fromId, setFromId] = useState<number | null>(null);
  const [toId, setToId] = useState<number | null>(null);
  const [savedCur, setCur] = usePersisted<Cur>('transfer:currency', 'inr');
  const cur: Cur = savedCur === 'usd' ? 'usd' : 'inr';
  const [amount, setAmount] = useState('');
  /** The confirm step: its request id is made once, so pressing again (or a resend) is the same transfer. */
  const [confirm, setConfirm] = useState<{ requestId: string } | null>(null);
  const [code, setCode] = useState('');
  useEffect(() => {
    if (fromId === null && accounts[0]) setFromId(accounts[0].party);
    if (toId === null && accounts[1]) setToId(accounts[1].party);
  }, [fromId, toId, accounts]);
  const from = accounts.find((a) => a.party === fromId) ?? null;
  const to = accounts.find((a) => a.party === toId) ?? null;

  const free = from?.wallet?.available ?? null;
  const cap = free === null ? null : Math.max(0, Math.floor(Math.min(free, view.maxUsd) * 100) / 100);
  const typed = Number(amount);
  const shaped = /^\d+(\.\d{1,2})?$/.test(amount.trim()) && typed > 0;
  const n = shaped ? toUsd(typed, cur) : 0;
  const problem = useMemo(() => {
    if (view.main.accountId === null) return 'Choose the main account above.';
    if (accounts.length < 2) return 'Money moves between two accounts: add another under Accounts.';
    if (!from || !to) return 'Choose From and To.';
    if (from.party === to.party) return 'From and To are the same account.';
    if (!from.wallet || !to.wallet) { const bad = !from.wallet ? from : to; return `${bad.name} could not be read: ${bad.note ?? ''}`; }
    if (amount.trim() === '') return null;
    if (!shaped) return cur === 'inr' ? 'Type rupees, for example 2000 or 1500.50.' : 'Type dollars, at most two decimals (for example 50 or 12.5).';
    if (n < 0.01) return 'That is less than one cent.';
    if (n > view.maxUsd) return `At most ${both(view.maxUsd)} in one transfer.`;
    if (free !== null && n > free + 1e-9) return `${from.name} has ${both(free)} free: at most that can move now.`;
    return null;
  }, [view, accounts.length, from, to, amount, shaped, n, free, cur]);
  const ready = problem === null && shaped && n >= 0.01;
  const warnOpen = from && (from.open ?? 0) > 0;
  const waiting = busy !== null;
  const reset = () => { setConfirm(null); setCode(''); };
  const swap = () => { setFromId(toId); setToId(fromId); reset(); };
  /** A tap on an account: it becomes To (or, when it was To, the two swap). */
  const choose = (id: number) => { reset(); if (id === fromId) return; if (id === toId) { swap(); return; } setToId(id); };
  const switchCur = (c: Cur) => {
    if (c === cur) return;
    // The amount typed carries over, in the other money.
    if (shaped) setAmount(c === 'inr' ? String(Math.floor(typed * RATE)) : toUsd(typed, 'inr').toFixed(2));
    setCur(c); reset();
  };
  const quick = cur === 'inr' ? [500, 1000, 2000, 5000] : [10, 25, 50, 100];
  const fill = (usdAmount: number) => setAmount(cur === 'inr' ? String(Math.floor(usdAmount * RATE)) : usdAmount.toFixed(2));
  const pick = 'h-8 rounded-md border border-input bg-background px-2 text-[13px] text-foreground';

  return (
    <CollapsibleCard id="logs-transfer-move" title="Move money" ariaLabel="move money">
      <MainRow view={view} busy={busy} said={said?.where === 'main' ? said : null} run={run} />
      <p className="m-0 mb-2 text-[12px] text-muted-foreground">
        Tap an account to move money <b className="text-foreground">to</b> it from the one marked From. Only free money can move — what open
        sales hold as margin stays.
      </p>
      <div role="list" aria-label="accounts" className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {accounts.map((p) => {
          const role = p === from ? 'from' : p === to ? 'to' : null;
          return (
            <button key={p.party} type="button" role="listitem" aria-label={`${p.name}${role ? ` (${role})` : ''}`} disabled={!!confirm}
              onClick={() => choose(p.party)}
              className={cn('grid min-w-0 gap-0.5 rounded-xl border p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2',
                role === 'from' ? 'border-[var(--down)] bg-[color-mix(in_srgb,var(--down)_8%,transparent)]'
                  : role === 'to' ? 'border-[var(--up)] bg-[color-mix(in_srgb,var(--up)_8%,transparent)]'
                    : 'border-border hover:bg-muted/50')}>
              <span className="flex items-center justify-between gap-2 text-[13px] font-semibold">
                {p.name}
                <span className="flex gap-1">
                  {p.party === view.main.accountId && <Badge>Main</Badge>}
                  {role && <Badge tone={role === 'from' ? 'danger' : 'ok'}>{role === 'from' ? 'From' : 'To'}</Badge>}
                </span>
              </span>
              {p.wallet ? (
                <>
                  <span className="text-[18px] font-semibold tabular-nums">{inr(usdToInr(p.wallet.balance))}</span>
                  <span className="text-[11.5px] text-muted-foreground tabular-nums">{cents(p.wallet.balance)}</span>
                  <span className="text-[11.5px] tabular-nums">Free {both(p.wallet.available)}</span>
                  <span className="text-[11px] text-muted-foreground">{p.open ?? '—'} open sale{p.open === 1 ? '' : 's'}{!p.active ? ' · off' : ''}</span>
                </>
              ) : <span className="text-[11.5px] text-[var(--warn)]">{p.note}</span>}
            </button>
          );
        })}
      </div>

      <form className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(320px,440px)] lg:items-start" onSubmit={(e) => {
        e.preventDefault();
        if (!ready || !from || !to) return;
        if (!confirm) { setConfirm({ requestId: newRequestId() }); return; }
        const t = { from: from.party, to: to.party, amount: n.toFixed(2), requestId: confirm.requestId, code };
        void run('move', 'move', () => sendTransfer(t), (a) => {
          const r = a.transfer;
          if (!r) return { ok: true, text: 'Sent.' };
          return { ok: r.status === 'done', text: r.detail || STATUS[r.status].label };
        }).then((ok) => { if (ok) { setAmount(''); reset(); } else setCode(''); });
      }}>
        <div className="grid min-w-0 content-start gap-4">
          <fieldset className="grid gap-2 border-0 p-0">
            <legend className="mb-1 text-[12.5px] font-semibold">1 · From and To</legend>
            <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-end gap-2">
              <label className={field}>From
                <select aria-label="from account" className={cn(pick, 'w-full')} value={fromId ?? ''} disabled={!!confirm}
                  onChange={(e) => { const v = Number(e.target.value); if (v === toId) setToId(fromId); setFromId(v); reset(); }}>
                  {accounts.map((a) => <option key={a.party} value={a.party}>{a.name}</option>)}
                </select>
              </label>
              <Button type="button" size="sm" variant="ghost" aria-label="swap from and to" title="Swap From and To" disabled={!!confirm} onClick={swap}>
                <ArrowLeftRight size={14} aria-hidden />
              </Button>
              <label className={field}>To
                <select aria-label="to account" className={cn(pick, 'w-full')} value={toId ?? ''} disabled={!!confirm}
                  onChange={(e) => { const v = Number(e.target.value); if (v === fromId) setFromId(toId); setToId(v); reset(); }}>
                  {accounts.map((a) => <option key={a.party} value={a.party}>{a.name}</option>)}
                </select>
              </label>
            </div>
          </fieldset>
          <fieldset className="grid gap-2 border-0 p-0">
            <legend className="mb-1 text-[12.5px] font-semibold">2 · How much</legend>
            <div className="flex flex-wrap items-center gap-2">
              <div role="radiogroup" aria-label="currency" className={segGroup('sm')}>
                <button type="button" role="radio" aria-checked={cur === 'inr'} className={segItem(cur === 'inr')} disabled={!!confirm} onClick={() => switchCur('inr')}>₹ INR</button>
                <button type="button" role="radio" aria-checked={cur === 'usd'} className={segItem(cur === 'usd')} disabled={!!confirm} onClick={() => switchCur('usd')}>$ USD</button>
              </div>
              <Input aria-label={cur === 'inr' ? 'amount in rupees' : 'amount in dollars'} inputMode="decimal" className="h-9 min-w-[140px] flex-1 text-[15px] tabular-nums" value={amount}
                disabled={!!confirm} placeholder={cur === 'inr' ? '₹0' : '$0.00'} onChange={(e) => setAmount(e.target.value)} />
            </div>
            <div className="flex flex-wrap gap-1.5" aria-label="quick amounts">
              {quick.map((q) => (
                <Button key={q} type="button" size="sm" variant="outline" disabled={!!confirm || cap === null || toUsd(q, cur) > cap} onClick={() => setAmount(String(q))}>
                  {cur === 'inr' ? inr(q) : `$${q}`}
                </Button>
              ))}
              <Button type="button" size="sm" variant="outline" disabled={!!confirm || cap === null || cap <= 0} onClick={() => fill(cap ?? 0)}>
                Max {cap !== null ? (cur === 'inr' ? inr(Math.floor(cap * RATE)) : cents(cap)) : ''}
              </Button>
            </div>
          </fieldset>
          {warnOpen && (
            <p role="note" className="m-0 text-[12px] text-[var(--warn)]">
              {from.name} has {from.open} open sale{from.open === 1 ? '' : 's'}. Only free money can move, but less left over means less room for new sales and burst lots.
            </p>
          )}
        </div>

        <aside aria-label="summary" className="grid min-w-0 content-start gap-2.5 rounded-xl border border-border bg-muted/30 p-3 lg:sticky lg:top-3">
          <h3 className="m-0 text-[12.5px] font-semibold">3 · Check and confirm</h3>
          {shaped && n >= 0.01 ? (
            <p aria-label="amount in both" className="m-0 text-[12px] tabular-nums">
              <span className="block text-[20px] font-semibold">{cur === 'inr' ? rupees(n * RATE) : cents(n)}</span>
              = <b>{both(n)}</b>{' '}
              <span className="text-muted-foreground">
                {cur === 'inr' && Math.abs(n * RATE - typed) > 0.004
                  ? `(Delta moves whole cents — $0.01 is ₹0.85 — so ${rupees(typed)} becomes the nearest, ${rupees(n * RATE)})`
                  : `(Delta is sent dollars, at ₹${RATE} a dollar)`}
              </span>
            </p>
          ) : <p className="m-0 text-[12px] text-muted-foreground">Choose From, To and an amount: what moves, and both wallets after, show here.</p>}
          {ready && from?.wallet && to?.wallet && (
            <div aria-label="after the transfer" className="grid gap-1.5 text-[12px] tabular-nums">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 rounded-md bg-background p-2">
                <b>{from.name}</b>
                <span>{both(from.wallet.balance)} → <b className="text-[var(--down)]">{both(from.wallet.balance - n)}</b></span>
              </div>
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 rounded-md bg-background p-2">
                <b>{to.name}</b>
                <span>{both(to.wallet.balance)} → <b className="text-[var(--up)]">{both(to.wallet.balance + n)}</b></span>
              </div>
            </div>
          )}
          {problem && (amount.trim() !== '' || view.main.accountId === null || accounts.length < 2 || from?.party === to?.party) && (
            <p role="alert" className="m-0 text-[12px] text-[var(--down)]">{problem}</p>
          )}
          {confirm ? (
            <div className="grid gap-2">
              <p className="m-0 text-[12.5px]">Move <b>{both(n)}</b> from <b>{from?.name}</b> to <b>{to?.name}</b>? Enter your authenticator code to confirm.</p>
              <CodeInput value={code} onChange={setCode} disabled={waiting} label="authenticator code to confirm the transfer" />
              <div className="flex flex-wrap gap-2">
                <Button type="submit" className="flex-1" disabled={waiting || code.length !== 6}>{busy === 'move' ? 'Moving…' : `Move ${cur === 'inr' ? rupees(n * RATE) : cents(n)}`}</Button>
                <Button type="button" variant="ghost" disabled={waiting} onClick={reset}>Cancel</Button>
              </div>
            </div>
          ) : (
            <Button type="submit" className="w-full" disabled={!ready || waiting}>Continue</Button>
          )}
          <SaidLine said={said?.where === 'move' ? said : null} />
        </aside>
      </form>
    </CollapsibleCard>
  );
}

function LogCard({ log }: { log: TransferRow[] }) {
  return (
    <CollapsibleCard id="logs-transfer-log" title="Transfers" ariaLabel="transfers"
      right={<span className="text-[11px] text-muted-foreground">last {log.length}</span>}>
      {log.length === 0 ? <p className="m-0 text-[12px] text-muted-foreground">No transfers yet.</p> : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[620px] text-[12px]">
            <thead><tr className="text-left text-muted-foreground">
              <th className="py-1 pr-3 font-medium">When</th><th className="py-1 pr-3 font-medium">From → To</th>
              <th className="py-1 pr-3 font-medium">Amount</th><th className="py-1 pr-3 font-medium">Status</th><th className="py-1 font-medium">Detail</th>
            </tr></thead>
            <tbody>
              {log.map((r) => (
                <tr key={r.id} className="border-t border-border align-top">
                  <td className="py-1 pr-3 whitespace-nowrap tabular-nums">{stamp(r.at)}</td>
                  <td className="py-1 pr-3 whitespace-nowrap">{r.fromName} → {r.toName}</td>
                  <td className="py-1 pr-3 whitespace-nowrap tabular-nums">{both(r.amount)}</td>
                  <td className="py-1 pr-3"><Badge tone={STATUS[r.status].tone}>{STATUS[r.status].label}</Badge></td>
                  <td className="py-1 text-muted-foreground">{r.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </CollapsibleCard>
  );
}
