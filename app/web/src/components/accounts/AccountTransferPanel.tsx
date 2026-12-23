import { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, KeyRound, PlugZap, Trash2 } from 'lucide-react';
import {
  getTransfer, removeMainKey, saveMainKey, sendTransfer, testMainKey,
  type TransferAnswer, type TransferParty, type TransferRow,
} from '@/api/transfer';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CodeInput } from '@/components/auth/CodeInput';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { Input } from '@/components/ui/input';
import { segGroup, segItem } from '@/components/ui/segment';
import { usePoll } from '@/hooks/usePoll';
import { ago, inr, stamp, usd, usdToInr } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * Logs -> Account transfer (owner, 23 Dec 2026): money between the main Delta account and one of the desk's accounts,
 * either way. Desktop only (the phone is view only).
 *
 * The server holds every rule (delta/transfer.ts): main <-> one account only, the account checked against the main
 * account's own sub-account list, never more than the free money, a fresh authenticator code for each transfer, one at
 * a time, never resent. This screen makes the right thing easy: a direction and an account rather than two free
 * choices, the free money and a Max button, the wallets before and after, and a warning when the account has open
 * sales.
 */

type Dir = 'down' | 'up';
const field = 'grid gap-1 text-[11.5px] text-muted-foreground';
const money = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `${usd(n)} · ${inr(usdToInr(n))}`);
const newRequestId = () =>
  (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);

const STATUS: Record<TransferRow['status'], { tone: 'ok' | 'warn' | 'danger' | 'neutral'; label: string }> = {
  done: { tone: 'ok', label: 'Done' },
  refused: { tone: 'danger', label: 'Refused' },
  unknown: { tone: 'warn', label: 'Check on Delta' },
  sending: { tone: 'neutral', label: 'Sending' },
};

export function AccountTransferPanel() {
  const { data, error } = usePoll(getTransfer, 30_000);
  const [view, setView] = useState<TransferAnswer | null>(null);
  useEffect(() => { if (data) setView(data); }, [data]);
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState<{ where: 'key' | 'move'; ok: boolean; text: string } | null>(null);

  const run = async (where: 'key' | 'move', what: string, call: () => Promise<TransferAnswer>, done?: (a: TransferAnswer) => { ok: boolean; text: string } | null) => {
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
      {view && <MainKeyCard view={view} busy={busy} said={said?.where === 'key' ? said : null} run={run} />}
      {view && <MoveCard view={view} busy={busy} said={said?.where === 'move' ? said : null} run={run} />}
      {view && <LogCard log={view.log} />}
    </div>
  );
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
    <CollapsibleCard id="logs-transfer-key" title="Main account key" ariaLabel="main account key"
      right={<span className="text-[11px] text-muted-foreground">{k.set ? `key ending ${k.hint}` : 'not saved'}</span>}>
      <p className="m-0 mb-2 text-[12px] text-muted-foreground">
        Delta moves money between accounts only with the <b className="text-foreground">main (parent) account's</b> API key. On Delta, sign in to
        the main account → API keys → create a key with <b className="text-foreground">Trading</b> permission and whitelist this server's IP.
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
  const main = view.parties.find((p) => p.party === 'main');
  const accounts = view.parties.filter((p): p is TransferParty & { party: number } => p.party !== 'main');
  const [dir, setDir] = useState<Dir>('down');
  const [account, setAccount] = useState<number | null>(null);
  const [amount, setAmount] = useState('');
  /** The confirm step: its request id is made once, so pressing again (or a resend) is the same transfer. */
  const [confirm, setConfirm] = useState<{ requestId: string } | null>(null);
  const [code, setCode] = useState('');
  const acc = accounts.find((a) => a.party === account) ?? null;
  useEffect(() => { if (account === null && accounts[0]) setAccount(accounts[0].party); }, [account, accounts]);

  const from = dir === 'down' ? main : acc, to = dir === 'down' ? acc : main;
  const free = from?.wallet?.available ?? null;
  const cap = free === null ? null : Math.max(0, Math.min(free, view.maxUsd));
  const n = Number(amount);
  const typed = /^\d+(\.\d{1,2})?$/.test(amount.trim()) && n > 0;
  const problem = useMemo(() => {
    if (!view.key.set) return 'Save the main account\'s key first (above).';
    if (!acc) return 'Choose an account.';
    if (!from?.wallet || !to?.wallet) return `${(!from?.wallet ? from : to)?.name ?? 'A wallet'} could not be read: ${(!from?.wallet ? from : to)?.note ?? ''}`;
    if (amount.trim() === '') return null;
    if (!typed) return 'Type dollars, at most two decimals (for example 50 or 12.5).';
    if (n > view.maxUsd) return `At most ${usd(view.maxUsd)} in one transfer.`;
    if (free !== null && n > free + 1e-9) return `${from.name} has ${usd(free)} free: at most that can move now.`;
    return null;
  }, [view, acc, from, to, amount, typed, n, free]);
  const ready = problem === null && typed && amount.trim() !== '';
  const warnOpen = dir === 'up' && acc && (acc.open ?? 0) > 0;
  const waiting = busy !== null;
  const reset = () => { setConfirm(null); setCode(''); };
  const pick = (d: Dir) => { setDir(d); reset(); };

  return (
    <CollapsibleCard id="logs-transfer-move" title="Move money" ariaLabel="move money">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[520px] text-[12px]">
          <thead><tr className="text-left text-muted-foreground">
            <th className="py-1 pr-3 font-medium">Account</th><th className="py-1 pr-3 font-medium">Wallet</th>
            <th className="py-1 pr-3 font-medium">Free to move</th><th className="py-1 font-medium">Open sales</th>
          </tr></thead>
          <tbody>
            {view.parties.map((p) => (
              <tr key={String(p.party)} className={cn('border-t border-border', (p === from || p === to) && 'bg-muted/40')}>
                <td className="py-1 pr-3">{p.name}{p.party !== 'main' && !p.active && <span className="text-muted-foreground"> · off</span>}</td>
                <td className="py-1 pr-3 tabular-nums">{p.wallet ? money(p.wallet.balance) : <span className="text-[var(--warn)]">{p.note}</span>}</td>
                <td className="py-1 pr-3 tabular-nums">{p.wallet ? money(p.wallet.available) : '—'}</td>
                <td className="py-1 tabular-nums">{p.party === 'main' ? '—' : p.open ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <form className="mt-3 grid max-w-[520px] gap-2.5" onSubmit={(e) => {
        e.preventDefault();
        if (!ready || !acc) return;
        if (!confirm) { setConfirm({ requestId: newRequestId() }); return; }
        const t = { from: dir === 'down' ? 'main' as const : acc.party, to: dir === 'down' ? acc.party : 'main' as const, amount: n.toFixed(2), requestId: confirm.requestId, code };
        void run('move', 'move', () => sendTransfer(t), (a) => {
          const r = a.transfer;
          if (!r) return { ok: true, text: 'Sent.' };
          return { ok: r.status === 'done', text: r.detail || STATUS[r.status].label };
        }).then((ok) => { if (ok) { setAmount(''); reset(); } else setCode(''); });
      }}>
        <div role="radiogroup" aria-label="direction" className={segGroup('md', 'w-fit')}>
          <button type="button" role="radio" aria-checked={dir === 'down'} className={segItem(dir === 'down')} onClick={() => pick('down')}>
            <ArrowDown size={13} aria-hidden /> Main → account
          </button>
          <button type="button" role="radio" aria-checked={dir === 'up'} className={segItem(dir === 'up')} onClick={() => pick('up')}>
            <ArrowUp size={13} aria-hidden /> Account → main
          </button>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <label className={field}>Account
            <select aria-label="account" className="h-8 rounded-md border border-input bg-background px-2 text-[13px] text-foreground"
              value={account ?? ''} disabled={!!confirm} onChange={(e) => { setAccount(Number(e.target.value)); reset(); }}>
              {accounts.map((a) => <option key={a.party} value={a.party}>{a.name}</option>)}
            </select>
          </label>
          <label className={field}>Amount (USD)
            <Input aria-label="amount in dollars" inputMode="decimal" className="w-[140px]" value={amount} disabled={!!confirm} placeholder="0.00"
              onChange={(e) => setAmount(e.target.value)} />
          </label>
          <Button type="button" size="sm" variant="ghost" disabled={!!confirm || cap === null || cap <= 0}
            onClick={() => setAmount((Math.floor((cap ?? 0) * 100) / 100).toFixed(2))}>Max {cap !== null ? usd(Math.floor(cap * 100) / 100) : ''}</Button>
        </div>
        {typed && <p className="m-0 text-[11.5px] text-muted-foreground">≈ {inr(usdToInr(n))}</p>}
        {ready && from?.wallet && to?.wallet && (
          <p className="m-0 text-[12px]">
            <b>{from.name}</b> {usd(from.wallet.balance)} → {usd(from.wallet.balance - n)} · <b>{to.name}</b> {usd(to.wallet.balance)} → {usd(to.wallet.balance + n)}
          </p>
        )}
        {warnOpen && (
          <p role="note" className="m-0 text-[12px] text-[var(--warn)]">
            {acc.name} has {acc.open} open sale{acc.open === 1 ? '' : 's'}. Only free money can move, but less left over means less room for new sales and burst lots.
          </p>
        )}
        {problem && amount.trim() !== '' && <p role="alert" className="m-0 text-[12px] text-[var(--down)]">{problem}</p>}
        {!view.key.set && <p className="m-0 text-[12px] text-muted-foreground">{problem}</p>}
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
