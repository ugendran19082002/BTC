import { useEffect, useMemo, useState } from 'react';
import { ArrowLeftRight, KeyRound, PlugZap, Trash2 } from 'lucide-react';
import {
  getTransfer, removeMainKey, saveMainKey, sendTransfer, testMainKey,
  type TransferAnswer, type TransferParty, type TransferRow,
} from '@/api/transfer';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CodeInput } from '@/components/auth/CodeInput';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { Input } from '@/components/ui/input';
import { usePoll } from '@/hooks/usePoll';
import { ago, inr, stamp, usd, usdToInr } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * Logs -> Account transfer (owner, 23 Dec 2026: "main account ethuku deva ila, 4 account kula amount transfer"): money from
 * one of the desk's accounts to another. Desktop only (the phone is view only).
 *
 * The server holds every rule (delta/transfer.ts): two desk accounts only (the main account's key signs, as Delta asks,
 * but the main account is never a side), both checked against the main account's own sub-account list, never more than
 * the free money, a fresh authenticator code for each transfer, one at a time, never resent. This screen makes the right
 * thing easy: From and To from the accounts, a swap button, the free money and a Max button, both wallets before and
 * after, and a warning when the giving account has open sales.
 */

const field = 'grid gap-1 text-[11.5px] text-muted-foreground';
const newRequestId = () =>
  (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);

const STATUS: Record<TransferRow['status'], { tone: 'ok' | 'warn' | 'danger' | 'neutral'; label: string }> = {
  done: { tone: 'ok', label: 'Done' },
  refused: { tone: 'danger', label: 'Refused' },
  unknown: { tone: 'warn', label: 'Check on Delta' },
  sending: { tone: 'neutral', label: 'Sending' },
};

/** The view, its refresh and one request at a time: shared by the transfer screen and the key card under Accounts. */
function useTransfer() {
  const { data, error } = usePoll(getTransfer, 30_000);
  const [view, setView] = useState<TransferAnswer | null>(null);
  useEffect(() => { if (data) setView(data); }, [data]);
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState<{ where: 'key' | 'move'; ok: boolean; text: string } | null>(null);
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
  return { view, error, busy, said, run };
}

/** Logs -> Account transfer: the accounts, Move money and the log. The main key is kept under Logs -> Accounts (owner: "deva ila account transfer la"). */
export function AccountTransferPanel() {
  const { view, error, busy, said, run } = useTransfer();
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
      {error && !view && <p role="alert" className="m-0 text-[12px] text-[var(--down)]">Could not read the transfer screen: {error.message}</p>}
      {view && <MoveCard view={view} busy={busy} said={said?.where === 'move' ? said : null} run={run} />}
      {view && <LogCard log={view.log} />}
    </div>
  );
}

/** Logs -> Accounts: the main account's key, which only signs transfers between the accounts. */
export function TransferKeyCard() {
  const { view, error, busy, said, run } = useTransfer();
  if (!view) return error ? <p role="alert" className="m-0 text-[12px] text-[var(--down)]">Could not read the transfer key: {error.message}</p> : null;
  return <MainKeyCard view={view} busy={busy} said={said?.where === 'key' ? said : null} run={run} />;
}

type Run = (where: 'key' | 'move', what: string, call: () => Promise<TransferAnswer>, done?: (a: TransferAnswer) => { ok: boolean; text: string } | null) => Promise<boolean>;
type Said = { ok: boolean; text: string } | null;
const SaidLine = ({ said }: { said: Said }) => (said
  ? <p role={said.ok ? 'status' : 'alert'} className={cn('m-0 mt-2 text-[12px]', said.ok ? 'text-[var(--up)]' : 'text-[var(--down)]')}>{said.text}</p>
  : null);

function MainKeyCard({ view, busy, said, run }: { view: TransferAnswer; busy: string | null; said: Said; run: Run }) {
  const k = view.key;
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [code, setCode] = useState('');
  const waiting = busy !== null;
  const close = () => { setEditing(false); setRemoving(false); setApiKey(''); setApiSecret(''); setCode(''); };

  return (
    <CollapsibleCard id="logs-transfer-key" title="Main account key (for Account transfer)" ariaLabel="main account key"
      right={<span className="text-[11px] text-muted-foreground">{k.set ? `key ending ${k.hint}` : 'not saved'}</span>}>
      <p className="m-0 mb-2 text-[12px] text-muted-foreground">
        Used only by Logs → Account transfer: Delta moves money between these accounts only when it is signed with the{' '}
        <b className="text-foreground">main (parent) account's</b> API key — the main account's own money is never touched. On Delta, sign in
        to the main account → API keys → create a key with <b className="text-foreground">Trading</b> permission and whitelist this server's IP.
        It is tested, encrypted on the server and never shown again.
      </p>
      {!view.canStore && <p role="alert" className="m-0 mb-2 text-[12px] text-[var(--warn)]">The server has no DESK_SESSION_SECRET, so it cannot keep a key.</p>}
      {k.set && (
        <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
          {k.readable ? <Badge tone="ok">Saved</Badge> : <Badge tone="danger">Key unreadable — save it again</Badge>}
          {k.lastTest && <Badge tone={k.lastTest.ok ? 'ok' : 'danger'}>{k.lastTest.ok ? 'Works' : 'Failed'} · tested {ago(k.lastTest.at)}</Badge>}
          {k.lastTest && <span className="text-muted-foreground">{k.lastTest.detail}</span>}
        </div>
      )}
      {editing ? (
        <form className="mt-2 grid max-w-[460px] gap-2" onSubmit={(e) => {
          e.preventDefault();
          void run('key', 'key:save', () => saveMainKey(apiKey, apiSecret, code), (a) => ({ ok: true, text: a.test?.detail ?? 'Saved.' })).then((ok) => { if (ok) close(); else setCode(''); });
        }}>
          <label className={field}>Main account API key
            <Input value={apiKey} autoComplete="off" spellCheck={false} autoCapitalize="none" onChange={(e) => setApiKey(e.target.value)} />
          </label>
          <label className={field}>API secret
            <Input type="password" value={apiSecret} autoComplete="new-password" spellCheck={false} onChange={(e) => setApiSecret(e.target.value)} />
          </label>
          <label className={field}>Authenticator code
            <CodeInput value={code} onChange={setCode} disabled={waiting} label="authenticator code to save the main key" />
          </label>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" disabled={waiting || !apiKey.trim() || !apiSecret.trim() || code.length !== 6}>{busy === 'key:save' ? 'Testing and saving…' : 'Test and save'}</Button>
            <Button type="button" size="sm" variant="ghost" onClick={close}>Cancel</Button>
          </div>
        </form>
      ) : removing ? (
        <form className="mt-2 grid max-w-[460px] gap-2" onSubmit={(e) => {
          e.preventDefault();
          void run('key', 'key:remove', () => removeMainKey(code), () => ({ ok: true, text: 'Removed. No transfer can be made until a key is saved again.' })).then((ok) => { if (ok) close(); else setCode(''); });
        }}>
          <p className="m-0 text-[12px]">Remove the main key? No money can move until one is saved again.</p>
          <CodeInput value={code} onChange={setCode} disabled={waiting} label="authenticator code to remove the main key" />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" className="bg-[var(--down)] text-white" disabled={waiting || code.length !== 6}>{busy === 'key:remove' ? 'Checking the code…' : 'Remove key'}</Button>
            <Button type="button" size="sm" variant="ghost" onClick={close}>Keep it</Button>
          </div>
        </form>
      ) : (
        <div className="mt-2 flex flex-wrap gap-1.5">
          <Button type="button" size="sm" variant="outline" disabled={waiting || !view.canStore} onClick={() => setEditing(true)}>
            <KeyRound size={13} aria-hidden /> {k.set ? 'Replace key' : 'Add main key'}
          </Button>
          {k.set && (
            <Button type="button" size="sm" variant="outline" disabled={waiting || !k.readable}
              onClick={() => void run('key', 'key:test', testMainKey, (a) => (a.test ? { ok: a.test.ok, text: a.test.detail } : null))}>
              <PlugZap size={13} aria-hidden /> {busy === 'key:test' ? 'Testing…' : 'Test'}
            </Button>
          )}
          {k.set && (
            <Button type="button" size="sm" variant="ghost" disabled={waiting} onClick={() => setRemoving(true)}>
              <Trash2 size={13} aria-hidden /> Remove
            </Button>
          )}
        </div>
      )}
      <SaidLine said={said} />
    </CollapsibleCard>
  );
}

function MoveCard({ view, busy, said, run }: { view: TransferAnswer; busy: string | null; said: Said; run: Run }) {
  const accounts = view.parties.filter((p): p is TransferParty & { party: number } => p.party !== 'main');
  const [fromId, setFromId] = useState<number | null>(null);
  const [toId, setToId] = useState<number | null>(null);
  const [amount, setAmount] = useState('');
  /** The confirm step: its request id is made once, so pressing again (or a resend) is the same transfer. */
  const [confirm, setConfirm] = useState<{ requestId: string } | null>(null);
  const [code, setCode] = useState('');
  // First open: from the first account to the second.
  useEffect(() => {
    if (fromId === null && accounts[0]) setFromId(accounts[0].party);
    if (toId === null && accounts[1]) setToId(accounts[1].party);
  }, [fromId, toId, accounts]);
  const from = accounts.find((a) => a.party === fromId) ?? null;
  const to = accounts.find((a) => a.party === toId) ?? null;

  const free = from?.wallet?.available ?? null;
  const cap = free === null ? null : Math.max(0, Math.min(free, view.maxUsd));
  const n = Number(amount);
  const typed = /^\d+(\.\d{1,2})?$/.test(amount.trim()) && n > 0;
  const problem = useMemo(() => {
    if (!view.key.set) return 'To move money, add the main account\'s key once under Logs → Accounts.';
    if (accounts.length < 2) return 'Money moves between two accounts: add another under Accounts.';
    if (!from || !to) return 'Choose From and To.';
    if (from.party === to.party) return 'From and To are the same account.';
    if (!from.wallet || !to.wallet) { const bad = !from.wallet ? from : to; return `${bad.name} could not be read: ${bad.note ?? ''}`; }
    if (amount.trim() === '') return null;
    if (!typed) return 'Type dollars, at most two decimals (for example 50 or 12.5).';
    if (n > view.maxUsd) return `At most ${usd(view.maxUsd)} in one transfer.`;
    if (free !== null && n > free + 1e-9) return `${from.name} has ${usd(free)} free: at most that can move now.`;
    return null;
  }, [view, accounts.length, from, to, amount, typed, n, free]);
  const ready = problem === null && typed;
  const warnOpen = from && (from.open ?? 0) > 0;
  const waiting = busy !== null;
  const reset = () => { setConfirm(null); setCode(''); };
  const swap = () => { setFromId(toId); setToId(fromId); reset(); };
  /** A tap on an account: it becomes To (or From when it was To: the two swap). */
  const choose = (id: number) => {
    reset();
    if (id === fromId) return;
    if (id === toId) { swap(); return; }
    setToId(id);
  };
  const pick = 'h-8 rounded-md border border-input bg-background px-2 text-[13px] text-foreground';

  return (
    <CollapsibleCard id="logs-transfer-move" title="Move money" ariaLabel="move money">
      <p className="m-0 mb-2 text-[12px] text-muted-foreground">
        Tap an account to move money <b className="text-foreground">from</b> it, then the one to move it <b className="text-foreground">to</b>.
        Only free money can move — what open sales hold as margin stays.
      </p>
      <div role="list" aria-label="accounts" className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-2">
        {accounts.map((p) => {
          const role = p === from ? 'from' : p === to ? 'to' : null;
          return (
            <button key={p.party} type="button" role="listitem" aria-label={`${p.name}${role ? ` (${role})` : ''}`} disabled={!!confirm}
              onClick={() => choose(p.party)}
              className={cn('grid gap-0.5 rounded-lg border p-2.5 text-left transition-colors',
                role === 'from' ? 'border-[var(--down)] bg-[color-mix(in_srgb,var(--down)_8%,transparent)]'
                  : role === 'to' ? 'border-[var(--up)] bg-[color-mix(in_srgb,var(--up)_8%,transparent)]'
                    : 'border-border hover:bg-muted/50')}>
              <span className="flex items-center justify-between gap-2 text-[13px] font-semibold">
                {p.name}
                {role && <Badge tone={role === 'from' ? 'danger' : 'ok'}>{role === 'from' ? 'From' : 'To'}</Badge>}
              </span>
              {p.wallet ? (
                <>
                  <span className="text-[15px] font-semibold tabular-nums">{usd(p.wallet.balance)}</span>
                  <span className="text-[11.5px] text-muted-foreground tabular-nums">{inr(usdToInr(p.wallet.balance))}</span>
                  <span className="text-[11.5px] tabular-nums">Free {usd(p.wallet.available)}</span>
                  <span className="text-[11px] text-muted-foreground">{p.open ?? '—'} open sale{p.open === 1 ? '' : 's'}{!p.active ? ' · off' : ''}</span>
                </>
              ) : <span className="text-[11.5px] text-[var(--warn)]">{p.note}</span>}
            </button>
          );
        })}
      </div>

      <form className="mt-3 grid max-w-[560px] gap-2.5" onSubmit={(e) => {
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
        <div className="flex flex-wrap items-end gap-2">
          <label className={field}>From
            <select aria-label="from account" className={pick} value={fromId ?? ''} disabled={!!confirm}
              onChange={(e) => { const v = Number(e.target.value); if (v === toId) setToId(fromId); setFromId(v); reset(); }}>
              {accounts.map((a) => <option key={a.party} value={a.party}>{a.name}</option>)}
            </select>
          </label>
          <Button type="button" size="sm" variant="ghost" aria-label="swap from and to" title="Swap From and To" disabled={!!confirm} onClick={swap}>
            <ArrowLeftRight size={14} aria-hidden />
          </Button>
          <label className={field}>To
            <select aria-label="to account" className={pick} value={toId ?? ''} disabled={!!confirm}
              onChange={(e) => { const v = Number(e.target.value); if (v === fromId) setFromId(toId); setToId(v); reset(); }}>
              {accounts.map((a) => <option key={a.party} value={a.party}>{a.name}</option>)}
            </select>
          </label>
          <label className={field}>Amount (USD)
            <Input aria-label="amount in dollars" inputMode="decimal" className="w-[140px]" value={amount} disabled={!!confirm} placeholder="0.00"
              onChange={(e) => setAmount(e.target.value)} />
          </label>
        </div>
        <div className="flex flex-wrap gap-1.5" aria-label="quick amounts">
          {[10, 25, 50, 100].map((q) => (
            <Button key={q} type="button" size="sm" variant="outline" disabled={!!confirm || cap === null || q > (cap ?? 0)} onClick={() => setAmount(String(q))}>${q}</Button>
          ))}
          <Button type="button" size="sm" variant="outline" disabled={!!confirm || cap === null || cap <= 0}
            onClick={() => setAmount((Math.floor((cap ?? 0) * 100) / 100).toFixed(2))}>Max {cap !== null ? usd(Math.floor(cap * 100) / 100) : ''}</Button>
        </div>
        {typed && <p className="m-0 text-[11.5px] text-muted-foreground">≈ {inr(usdToInr(n))}</p>}
        {ready && from?.wallet && to?.wallet && (
          <div aria-label="after the transfer" className="grid grid-cols-2 gap-2 rounded-md bg-muted/50 p-2 text-[12px]">
            <span><b>{from.name}</b><br />{usd(from.wallet.balance)} → <b className="text-[var(--down)]">{usd(from.wallet.balance - n)}</b></span>
            <span><b>{to.name}</b><br />{usd(to.wallet.balance)} → <b className="text-[var(--up)]">{usd(to.wallet.balance + n)}</b></span>
          </div>
        )}
        {warnOpen && (
          <p role="note" className="m-0 text-[12px] text-[var(--warn)]">
            {from.name} has {from.open} open sale{from.open === 1 ? '' : 's'}. Only free money can move, but less left over means less room for new sales and burst lots.
          </p>
        )}
        {problem && (amount.trim() !== '' || !view.key.set || accounts.length < 2 || from?.party === to?.party) && (
          <p role="alert" className="m-0 text-[12px] text-[var(--down)]">{problem}</p>
        )}
        {confirm ? (
          <div className="grid gap-2 rounded-md border border-border p-2.5">
            <p className="m-0 text-[12.5px]">Move <b>{usd(n)}</b> ({inr(usdToInr(n))}) from <b>{from?.name}</b> to <b>{to?.name}</b>? Enter your authenticator code to confirm.</p>
            <CodeInput value={code} onChange={setCode} disabled={waiting} label="authenticator code to confirm the transfer" />
            <div className="flex flex-wrap gap-2">
              <Button type="submit" size="sm" disabled={waiting || code.length !== 6}>{busy === 'move' ? 'Moving…' : `Move ${usd(n)}`}</Button>
              <Button type="button" size="sm" variant="ghost" disabled={waiting} onClick={reset}>Cancel</Button>
            </div>
          </div>
        ) : (
          <div><Button type="submit" size="sm" disabled={!ready || waiting}>Continue</Button></div>
        )}
      </form>
      <SaidLine said={said} />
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
                  <td className="py-1 pr-3 whitespace-nowrap tabular-nums">{usd(r.amount)}</td>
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
