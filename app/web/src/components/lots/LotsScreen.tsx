import { type ReactNode } from 'react';
import { usePersisted } from '@/hooks/usePersisted';
import { getLots, type LotsAccount, type LotsView } from '@/api/lots';
import { usePoll } from '@/hooks/usePoll';
import { clock, inr, signedInr } from '@/lib/format';
import { accountAt, burstCounted, fitOf, lossDays, mostAt, mostLots, statsOf, sumOf, type AccountAt, type BurstMode, type DayNet, type Fit, type LossKind } from '@/lib/lots';
import { cn } from '@/lib/utils';
import { NumberField } from '@/components/ui/number-field';
import { Section, Segments, TradeCard, nameIn, useNarrow, type Names } from '@/components/trade/burst-parts';

/**
 * The Lots menu (owner, 21 Dec 2026: "lot calculation menu ... one lot's margin, how much there is now, how many are
 * eligible, the buffer ... 10 loss days' sum, the margin after a lot increase ... easy to understand"): for the lots being
 * thought of, what each account needs and whether its wallet holds it. A calculator: nothing here is saved or sent.
 */
const LOTS = [1, 2, 3, 4, 5] as const;
const TIMES = [30, 60, 90] as const;
const LOSS_COUNTS = [3, 5, 10, 15] as const;
/** The count typed by hand: any whole number of days up to the longest range. */
const COUNT_MAX = 90;
const countOk = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= COUNT_MAX;
const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const dayWord = (day: string) => `${WEEKDAY[new Date(`${day}T12:00:00Z`).getUTCDay()]} ${Number(day.slice(8, 10))} ${MONTH[Number(day.slice(5, 7)) - 1]}`;
const lotWord = (n: number) => `${n} lot${n === 1 ? '' : 's'}`;
const pct = (part: number, whole: number) => (whole > 0 ? `${Math.round(part / whole * 100)}%` : '—');
const up = 'text-[var(--up)]', down = 'text-[var(--down)]', warn = 'text-[var(--warn)]', dim = 'text-muted-foreground';

/** `wide`: only in the table -- a card says it beside its heading already. */
type Col<R> = { title: string; hint?: string; wide?: boolean; cell: (r: R) => ReactNode };
/** A table; on a narrow screen, a card for each row with the same figures under the same names. */
function Rows<R>({ label, first, rows, cols, foot }: { label: string; first: string; rows: { key: string | number; head: ReactNode; right?: ReactNode; row: R }[]; cols: readonly Col<R>[]; foot?: { head: string; cells: readonly ReactNode[] } }) {
  const narrow = useNarrow();
  if (narrow) {
    return (
      <ul aria-label={label} className="m-0 grid list-none gap-2 p-0">
        {rows.map((r) => <TradeCard key={r.key} head={r.head} right={r.right} pairs={cols.filter((c) => !c.wide).map((c) => [c.title, c.cell(r.row)] as const)} />)}
        {foot && <TradeCard head={foot.head} pairs={cols.flatMap((c, i) => (foot.cells[i] == null ? [] : [[c.title, foot.cells[i]] as const]))} />}
      </ul>
    );
  }
  const cell = 'px-2 py-1.5 text-left align-top font-normal';
  return (
    <div className="overflow-x-auto">
      <table aria-label={label} className="w-full border-collapse text-[12.5px] tabular-nums">
        <thead>
          <tr className="text-[11.5px] text-muted-foreground">
            <th scope="col" className={cell}>{first}</th>
            {cols.map((c) => <th key={c.title} scope="col" title={c.hint} className={cell}>{c.title}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className="border-0 border-t border-solid border-[var(--line-soft)]">
              <td role="rowheader" className={cn(cell, 'font-semibold')}>{r.head}</td>
              {cols.map((c) => <td key={c.title} className={cell}>{c.cell(r.row)}</td>)}
            </tr>
          ))}
          {foot && (
            <tr className="border-0 border-t border-solid border-border font-semibold">
              <td role="rowheader" className={cn(cell, 'font-semibold')}>{foot.head}</td>
              {foot.cells.map((x, i) => <td key={i} className={cn(cell, 'font-semibold')}>{x}</td>)}
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

/** A figure with a smaller word under it. */
const Two = ({ a, b, tone }: { a: ReactNode; b?: ReactNode; tone?: string | undefined }) => (
  <span className="block"><b className={cn('whitespace-nowrap font-semibold', tone)}>{a}</b>{b != null && <span className={cn('block text-[11.5px]', dim)}>{b}</span>}</span>
);
const VERDICT: Record<Fit['verdict'], { word: string; tone: string }> = {
  fits: { word: 'Fits', tone: up }, tight: { word: 'Tight', tone: warn }, no: { word: 'Does not fit', tone: down },
};

/**
 * One account made ready: its wallet, whether its days count the sell burst lots, and its days at the lots chosen (`now`),
 * at 1 lot (`one`) and at any of 1-5 (`at`) -- each from the server as it is, the burst lots not being N times one.
 */
type Ready = { a: LotsAccount; name: string; wallet: number | null; burst: boolean; now: AccountAt; one: AccountAt; at: (n: number) => AccountAt };
const BURST_MODES: readonly (readonly [BurstMode, string])[] = [['set', 'As set'], ['on', 'On for all'], ['off', 'Off for all']];

/** The choices above the sums, kept in this browser (owner, 21 Dec 2026): the same after a refresh or another menu. */
type CalcPicks = { days: number; lots: number; count: number; kind: LossKind; who: number | 'all'; burst: BurstMode };
const PICKS_FIRST: CalcPicks = { days: 30, lots: 2, count: 10, kind: 'worst', who: 'all', burst: 'set' };
/** What was kept, each choice only if it is still one offered; else its first. */
function keptPicks(x: unknown): CalcPicks {
  const v = (x && typeof x === 'object' ? x : {}) as Partial<CalcPicks>, d = PICKS_FIRST;
  const one = <T,>(value: unknown, offered: readonly T[], first: T): T => (offered.includes(value as T) ? (value as T) : first);
  return {
    days: one<number>(v.days, TIMES, d.days), lots: one<number>(v.lots, LOTS, d.lots), count: countOk(v.count) ? v.count : d.count,
    kind: one<LossKind>(v.kind, ['worst', 'latest'], d.kind), who: typeof v.who === 'number' ? v.who : 'all',
    burst: one<BurstMode>(v.burst, BURST_MODES.map(([m]) => m), d.burst),
  };
}

export function LotsScreen({ accounts = [] }: { accounts?: Names }) {
  const [kept, setKept] = usePersisted<CalcPicks>('calculator', PICKS_FIRST);
  const { days, lots, count, kind, who, burst } = keptPicks(kept);
  const pick = (x: Partial<CalcPicks>) => setKept((was) => ({ ...keptPicks(was), ...x }));
  return (
    <section aria-label="Calculator" className="grid min-w-0 gap-3">
      <header>
        <h2 className="m-0 text-[16px] font-bold">Calculator</h2>
        <p className={cn('m-0 mt-0.5 text-[12.5px]', dim)}>Will my wallet hold more lots? Nothing here changes the desk.</p>
        <ol aria-label="How to use" className="m-0 mt-2 flex list-none flex-wrap gap-x-5 gap-y-1 p-0 text-[12.5px]">
          <li><b>1.</b> Pick the lots a sale.</li>
          <li><b>2.</b> Pick how many bad days the wallet must survive.</li>
          <li><b>3.</b> Read each account&apos;s card: <b className={up}>green</b> safe, <b className={warn}>yellow</b> add money first, <b className={down}>red</b> too small.</li>
        </ol>
      </header>
      <div className="flex flex-wrap gap-x-6 gap-y-2.5 rounded-lg border border-solid border-[var(--line-soft)] bg-[var(--panel-2)] p-3">
        <Pick label="Lots a sale"><Segments label="Lots a sale" value={lots} options={LOTS.map((n) => [n, String(n)] as const)} onChange={(lots) => pick({ lots })} /></Pick>
        <Pick label="Loss days to survive">
          <div className="flex flex-wrap items-center gap-1.5">
            <Segments label="Loss days to survive" value={count} options={LOSS_COUNTS.map((n) => [n, String(n)] as const)} onChange={(count) => pick({ count })} />
            <span className={cn('text-[12px]', dim)}>or</span>
            {/* Shows a number only where it is not one of the buttons'; one that cannot be used goes back when left. */}
            <NumberField
              label={`Your own number of loss days, 1 to ${COUNT_MAX}`} unit="days" decimals={0} className="w-[84px]"
              value={(LOSS_COUNTS as readonly number[]).includes(count) ? Number.NaN : count} onChange={(n) => { if (countOk(n)) pick({ count: n }); }}
            />
          </div>
        </Pick>
        <Pick label="Which loss days"><Segments<LossKind> label="Which loss days" value={kind} options={[['worst', 'Biggest'], ['latest', 'Latest']]} onChange={(kind) => pick({ kind })} /></Pick>
        <Pick label="Over the last"><Segments label="Over the last" value={days} options={TIMES.map((n) => [n, `${n} days`] as const)} onChange={(days) => pick({ days })} /></Pick>
        <Pick label="Sell burst lots"><Segments<BurstMode> label="Sell burst lots" value={burst} options={BURST_MODES} onChange={(burst) => pick({ burst })} /></Pick>
      </div>
      {/* Other days are another answer: the one on screen goes (the key), never read as the new one's. */}
      <Read key={days} days={days}>
        {(v) => <Sums v={v} accounts={accounts} lots={lots} count={count} kind={kind} who={who} burst={burst} onWho={(who) => pick({ who })} />}
      </Read>
    </section>
  );
}

function Read({ days, children }: { days: number; children: (v: LotsView) => ReactNode }) {
  const { data, error } = usePoll(() => getLots(days), 30_000);
  const say = (words: string) => <p className={cn('m-0 text-[12.5px]', dim)}>{words}</p>;
  if (!data) return say(error ? `Lots: ${error.message}` : 'Reading the wallets and the days… the first time takes a few seconds.');
  if (!Array.isArray(data.accounts)) return say('Lots: not on this server yet.');
  return data.accounts.length ? <>{children(data)}</> : say('No account is running.');
}
const Pick = ({ label, children }: { label: string; children: ReactNode }) => <div className="grid min-w-0 content-start gap-1"><span className={cn('text-[11.5px]', dim)}>{label}</span>{children}</div>;

function Sums({ v, accounts, lots, count, kind, who, burst, onWho }: { v: LotsView; accounts: Names; lots: number; count: number; kind: LossKind; who: number | 'all'; burst: BurstMode; onWho: (w: number | 'all') => void }) {
  const nameOf = nameIn(accounts);
  const rs = (usd: number) => inr(usd * v.usdInr), signed = (usd: number) => signedInr(usd * v.usdInr);
  const ready: Ready[] = v.accounts.map((a) => {
    const b = burstCounted(a, burst), memo = new Map<number, AccountAt>();
    const at = (n: number) => { if (!memo.has(n)) memo.set(n, accountAt(a.days, n, b, kind, count)); return memo.get(n)!; };
    return { a, name: nameOf(a.id), wallet: a.wallet?.totalUsd ?? null, burst: b, now: at(lots), one: at(1), at };
  });
  const fit = (r: Ready, n: number): Fit | null => { const x = r.at(n); return r.wallet === null || !x.peak ? null : { ...fitOf(r.wallet, x.peak.usd, x.loss, 1), lots: n }; };
  const most = (r: Ready, marginOnly = false) => mostAt(r.wallet, r.a.days, r.burst, kind, count, marginOnly);
  const counted = Math.max(0, ...ready.map((r) => r.now.nets.length));
  const bursting = ready.filter((r) => r.burst);
  const older = v.accounts.reduce((n, a) => n + a.days.filter((d) => d.old).length, 0);
  const unread = <span className={dim}>not read yet</span>;
  const lossWords = `${kind === 'worst' ? 'biggest' : 'latest'} loss day${count === 1 ? '' : 's'}`;
  const total = (f: (r: Ready) => number | null) => ready.reduce<number | null>((t, r) => { const x = f(r); return t === null || x === null ? null : t + x; }, 0);
  const chosen = who === 'all' || !ready.some((r) => r.a.id === who) ? null : ready.find((r) => r.a.id === who)!;
  const together = (pickOf: (r: Ready) => DayNet[]) => { const by = new Map<string, number>(); for (const r of ready) for (const d of pickOf(r)) by.set(d.day, (by.get(d.day) ?? 0) + d.net); return [...by].map(([day, net]) => ({ day, net })).sort((a, b) => a.day.localeCompare(b.day)); };
  const chosenDays = chosen ? chosen.now.lost : lossDays(together((r) => r.now.nets), kind, count);
  const oneLot = new Map((chosen ? chosen.one.nets : together((r) => r.one.nets)).map((d) => [d.day, d.net]));
  const chosenWallet = chosen ? chosen.wallet : total((r) => r.wallet);

  return (
    <>
      <Answer rows={ready.map((r) => ({ name: r.name, f: fit(r, lots) }))} lots={lots} count={count} words={lossWords} rs={rs} />
      {bursting.length > 0 && (
        <p aria-label="Sell burst lots counted" className={cn('m-0 text-[12.5px]', dim)}>
          Sell burst lots counted for {bursting.map((r) => r.name).join(', ')}: a sale that is the {bursting[0]!.a.burst!.count}th or later on its side in {bursting[0]!.a.burst!.minutes} min, before {bursting[0]!.a.burst!.until}, at {lotWord(bursting[0]!.a.burst!.lots)}.
          {burst === 'on' && ready.some((r) => r.burst && !r.a.burst?.on) && ' Accounts with it off are worked out as if it were on.'}
        </p>
      )}
      <Cards ready={ready} fit={fit} most={most} lots={lots} count={count} words={lossWords} rs={rs} />
      <h3 className="m-0 mt-1 text-[13.5px] font-semibold">The details</h3>

      <Section title="Now" hint="From Delta, as it stands. In use is held by the open sales; free is what new sales can take.">
        <Rows
          label="Now" first="Account" rows={ready.map((r) => ({ key: r.a.id, head: r.name, row: r }))}
          cols={[
            { title: 'Wallet', cell: (r) => (r.a.wallet ? rs(r.a.wallet.totalUsd) : unread) },
            { title: 'Margin in use', cell: (r) => (r.a.wallet ? <Two a={rs(r.a.wallet.usedUsd)} b={pct(r.a.wallet.usedUsd, r.a.wallet.totalUsd)} /> : unread) },
            { title: 'Free now', cell: (r) => (r.a.wallet ? <Two a={rs(r.a.wallet.freeUsd)} b={pct(r.a.wallet.freeUsd, r.a.wallet.totalUsd)} /> : unread) },
            { title: 'Open now', cell: (r) => <Two a={`${r.a.open.sales} sales`} b={lotWord(r.a.open.lots)} /> },
            { title: 'Margin of 1 open lot', cell: (r) => (r.a.wallet && r.a.open.lots > 0 ? rs(r.a.wallet.usedUsd / r.a.open.lots) : '—') },
            { title: 'Room for more', hint: 'Free now, divided by the margin of 1 open lot', cell: (r) => { const n = r.a.wallet && r.a.open.lots > 0 ? mostLots(r.a.wallet.freeUsd, r.a.wallet.usedUsd / r.a.open.lots) : null; return n === null ? '—' : `about ${lotWord(n)}`; } },
            { title: 'Lots a sale now', cell: (r) => (r.a.lotsNow === null ? '—' : Number(r.a.lotsNow.toFixed(1))) },
          ]}
        />
      </Section>

      <Section
        title={`If every sale is ${lotWord(lots)}`}
        hint={<>Most margin at once = the most margin the open sales held at one moment in these {v.days} days. Total needed = that + the {count} {lossWords} added up.</>}
      >
        <Rows
          label="At the lots chosen" first="Account"
          rows={ready.map((r) => { const f = fit(r, lots); return { key: r.a.id, head: r.name, right: f && <Result f={f} rs={rs} />, row: { r, f } }; })}
          cols={[
            { title: 'Wallet', cell: ({ r }) => (r.wallet === null ? unread : rs(r.wallet)) },
            { title: 'Most margin at once', hint: 'The most margin the open sales held at one moment in these days', cell: ({ r, f }) => (r.now.peak ? <Two a={rs(r.now.peak.usd)} b={`${dayWord(r.now.peak.day)}${r.now.peak.at ? ` ${clock(r.now.peak.at)}` : ''}`} tone={f && f.spare < 0 ? down : undefined} /> : '—') },
            { title: 'Free at that moment', cell: ({ r, f }) => (f && r.wallet ? <Two a={f.spare < 0 ? `short ${rs(-f.spare)}` : rs(f.spare)} b={f.spare < 0 ? undefined : `${pct(f.spare, r.wallet)} buffer`} tone={f.spare < 0 ? down : undefined} /> : '—') },
            { title: `${count} loss day${count === 1 ? '' : 's'}`, cell: ({ r }) => (r.now.lost.length ? <Two a={signed(-r.now.loss)} b={r.now.lost.length < count ? `only ${r.now.lost.length} in these days` : undefined} tone={down} /> : 'none') },
            { title: 'Wallet after the loss days', cell: ({ f }) => (f ? <span className={f.after < 0 ? down : undefined}>{f.after < 0 ? 'nothing left' : rs(f.after)}</span> : '—') },
            { title: 'Total needed', hint: 'Most margin at once + the loss days', cell: ({ f }) => (f ? rs(f.need) : '—') },
            { title: 'Result', wide: true, cell: ({ f }) => (f ? <Result f={f} rs={rs} /> : '—') },
          ]}
          foot={ready.length > 1 ? (() => {
            const t = { w: total((r) => r.wallet), l: total((r) => r.now.loss), n: total((r) => fit(r, lots)?.need ?? null), a: total((r) => fit(r, lots)?.add ?? null) };
            return { head: `All ${ready.length}`, cells: [t.w === null ? '—' : rs(t.w), null, null, t.l === null ? '—' : signed(-t.l), null, t.n === null ? '—' : rs(t.n), t.a === null ? '—' : t.a > 0 ? `Add ${rs(t.a)}` : 'Nothing to add'] };
          })() : undefined}
        />
      </Section>

      <Section title="1 to 5 lots, side by side" hint={<><b className={up}>Fits</b>: the wallet holds the most margin at once, even after the loss days. <b className={warn}>Tight</b>: it holds it, but not after the loss days. <b className={down}>Does not fit</b>: on a busy day sales would be refused for margin.</>}>
        <Rows
          label="1 to 5 lots" first="Account" rows={ready.map((r) => ({ key: r.a.id, head: r.name, row: r }))}
          cols={[
            ...LOTS.map((n) => ({ title: lotWord(n), cell: (r: Ready) => { const f = fit(r, n); return f ? <Two a={VERDICT[f.verdict].word} b={f.add > 0 ? `add ${rs(f.add)}` : `spare ${rs(f.after - f.margin)}`} tone={VERDICT[f.verdict].tone} /> : '—'; } })),
            { title: 'Most that fit', cell: (r: Ready) => (r.wallet === null || !r.now.peak ? '—' : <Two a={most(r) ?? '—'} b={`${most(r, true) ?? '—'} by margin alone`} />) },
          ]}
        />
      </Section>

      <Section title={`Profit days and loss days at ${lotWord(lots)}`} hint="Replayed days, after charges, with the sell burst lots where they are counted. The burst buy and sell are left out: their lots are their own.">
        <Rows
          label="Profit and loss days" first="Account" rows={ready.map((r) => ({ key: r.a.id, head: r.name, row: statsOf(r.now.nets) }))}
          cols={[
            { title: 'Days', cell: (s) => <Two a={s.days} b={`${s.profitDays} profit, ${s.lossDays} loss`} /> },
            { title: 'Average profit day', cell: (s) => (s.avgProfit === null ? '—' : <span className={cn('whitespace-nowrap', up)}>{signed(s.avgProfit)}</span>) },
            { title: 'Average loss day', cell: (s) => (s.avgLoss === null ? '—' : <span className={cn('whitespace-nowrap', down)}>{signed(s.avgLoss)}</span>) },
            { title: 'Best day', cell: (s) => (s.best && s.best.net > 0 ? <Two a={signed(s.best.net)} b={dayWord(s.best.day)} tone={up} /> : '—') },
            { title: 'Worst day', cell: (s) => (s.worst && s.worst.net < 0 ? <Two a={signed(s.worst.net)} b={dayWord(s.worst.day)} tone={down} /> : '—') },
            { title: 'Biggest fall', hint: 'The most the total dropped from its highest', cell: (s) => (s.fall > 0 ? <Two a={signed(-s.fall)} b={`${s.longestRun} loss day${s.longestRun === 1 ? '' : 's'} in a row at most`} tone={down} /> : '—') },
            { title: 'Total', cell: (s) => <span className={s.net < 0 ? down : up}>{signed(s.net)}</span> },
          ]}
        />
      </Section>

      <Section title={`The ${chosenDays.length < count ? chosenDays.length : count} ${lossWords} at ${lotWord(lots)}`} hint="Added up one by one, with what the wallet would be if they came one after another from today.">
        {ready.length > 1 && <Segments<number | 'all'> label="Whose loss days" value={chosen ? chosen.a.id : 'all'} options={[['all', 'All together'], ...ready.map((r) => [r.a.id, r.name] as const)]} onChange={onWho} />}
        {!chosenDays.length ? <p className={cn('m-0 text-[12.5px]', dim)}>No loss day in these {v.days} days.</p> : (
          <Rows
            label="Loss days" first="Day"
            rows={chosenDays.map((d, i) => ({ key: d.day, head: `${i + 1}. ${dayWord(d.day)}`, row: { d, sum: sumOf(chosenDays.slice(0, i + 1)) } }))}
            cols={[
              { title: 'At 1 lot', cell: ({ d }) => { const one = oneLot.get(d.day); return one === undefined ? '—' : signed(one); } },
              { title: `At ${lotWord(lots)}`, cell: ({ d }) => <span className={cn('whitespace-nowrap', down)}>{signed(d.net)}</span> },
              { title: 'Added up', cell: ({ sum }) => <b className={cn('font-semibold', down)}>{signed(sum)}</b> },
              { title: 'Wallet left', cell: ({ sum }) => (chosenWallet === null ? '—' : chosenWallet + sum < 0 ? <span className={down}>nothing left</span> : rs(chosenWallet + sum)) },
            ]}
          />
        )}
      </Section>

      <PerLot ready={chosen ? [chosen] : ready} lots={lots} rs={rs} spot={v.spot} />

      <Section title="How this is worked out">
        <ul className={cn('m-0 grid gap-1 pl-4 text-[12.5px] leading-snug', dim)}>
          <li>Every day is worked out at 1 to 5 lots a sale. {counted} replayed day{counted === 1 ? '' : 's'} counted; today is not, until it is over and replayed tonight.</li>
          <li>Every sale&apos;s margin is worked out at BTC as it is now{v.spot ? ` ($${Math.round(v.spot).toLocaleString('en-US')})` : ''}, not at that day&apos;s price: a lot holds less margin when BTC is lower.</li>
          <li>More lots on the same sales: twice the lots, twice the margin, twice the profit and twice the loss. The caps count trades, so they do not hold the lots down.</li>
          <li>Sell burst lots: a sale in a burst goes at the rule&apos;s lots (or the lots chosen, if more), so at 1 lot a burst day holds more than one lot&apos;s margin, and at the rule&apos;s lots or more it adds nothing.</li>
          <li>Real fills at more lots can be a little worse, and a sale the wallet cannot cover is refused, so a real day would not double exactly.</li>
          <li>{older > 0 ? `${older} of the account days are replayed with older settings than now: run them again on the Replay menu for today's.` : 'Every day is replayed with the settings as they are now.'} A replay&apos;s margin is worked out with the leverage by price as it is now.</li>
          <li>To change the lots: Settings, Limits, Weekday lots.</li>
        </ul>
      </Section>
    </>
  );
}

const Result = ({ f, rs }: { f: Fit; rs: (usd: number) => string }) => <Two a={VERDICT[f.verdict].word} b={f.add > 0 ? `add ${rs(f.add)}` : `spare ${rs(f.after - f.margin)}`} tone={VERDICT[f.verdict].tone} />;

/** A share of the bar, as a width. */
const share = (part: number, whole: number) => `${Math.max(0, Math.min(100, whole > 0 ? (part / whole) * 100 : 0))}%`;
const dot = (cls: string) => <span aria-hidden="true" className={cn('mr-1 inline-block h-2 w-2 rounded-full', cls)} />;

/**
 * Each account in plain words (owner, 21 Dec 2026: "the calculator screen, make it easy to understand"): its verdict, the
 * most lots that are safe, a bar of the wallet, and the sum written out -- the wallet, less the margin, less the loss days.
 */
function Cards({ ready, fit, most, lots, count, words, rs }: { ready: Ready[]; fit: (r: Ready, n: number) => Fit | null; most: (r: Ready) => number | null; lots: number; count: number; words: string; rs: (usd: number) => string }) {
  return (
    <ul aria-label="Each account" className="m-0 grid list-none gap-2 p-0 [grid-template-columns:repeat(auto-fill,minmax(230px,1fr))]">
      {ready.map((r) => {
        const f = fit(r, lots);
        const safe = most(r);
        const tone = f ? VERDICT[f.verdict].tone : dim;
        const line = (k: ReactNode, v: ReactNode, cls?: string) => <div className={cn('flex items-baseline justify-between gap-2', cls)}><dt className={dim}>{k}</dt><dd className="m-0 text-right font-semibold">{v}</dd></div>;
        // The bar is the wallet, or what is needed where that is more; the wallet's end is marked.
        const whole = f && r.wallet !== null ? Math.max(r.wallet, f.need) : 0;
        return (
          <li key={r.a.id} aria-label={`${r.name} at ${lotWord(lots)}`} className="grid content-start gap-2 rounded-lg border border-solid border-[var(--line-soft)] bg-[var(--panel-2)] p-3">
            <div className="flex items-baseline justify-between gap-2">
              <b className="text-[14px] font-semibold">{r.name}</b>
              <b className={cn('text-[13px] font-semibold', tone)}>{f ? VERDICT[f.verdict].word : 'Not known yet'}</b>
            </div>
            <p className="m-0 text-[13px]">Safe up to <b className="text-[15px] font-bold">{safe === null ? '—' : lotWord(safe)}</b> a sale</p>
            {r.burst && <p className={cn('m-0 text-[11.5px]', dim)}>With sell burst lots{r.a.burst?.on ? '' : ' (if switched on)'}</p>}
            {f && r.wallet !== null && (
              <>
                <div aria-hidden="true" className="relative flex h-2.5 overflow-hidden rounded-full bg-[var(--line-soft)]">
                  <span className="h-full bg-foreground/70" style={{ width: share(f.margin, whole) }} />
                  <span className="h-full bg-[var(--down)]" style={{ width: share(f.loss, whole) }} />
                  <span className="h-full bg-[var(--up)]" style={{ width: share(Math.max(0, r.wallet - f.need), whole) }} />
                  {f.need > r.wallet && <span className="absolute inset-y-0 w-0.5 bg-background" style={{ left: share(r.wallet, whole) }} />}
                </div>
                <dl className="m-0 grid gap-0.5 text-[12.5px] tabular-nums">
                  {line('Wallet', rs(r.wallet))}
                  {line(<>{dot('bg-foreground/70')}Most margin at once</>, `− ${rs(f.margin)}`)}
                  {line(<>{dot('bg-[var(--down)]')}{count} {words}</>, `− ${rs(f.loss)}`)}
                  {f.add > 0
                    ? line(<b className={tone}>Short by</b>, <span className={tone}>{rs(f.add)}</span>, 'border-0 border-t border-solid border-[var(--line-soft)] pt-1')
                    : line(<>{dot('bg-[var(--up)]')}<b className={up}>Left over</b></>, <span className={up}>{rs(r.wallet - f.need)}</span>, 'border-0 border-t border-solid border-[var(--line-soft)] pt-1')}
                </dl>
                <p className={cn('m-0 text-[11.5px] leading-snug', dim)}>
                  {f.verdict === 'fits' ? `At ${lotWord(lots)} the wallet holds the busiest day and still covers the ${count} ${words}.`
                    : f.verdict === 'tight' ? `The margin is there, but the ${count} ${words} would leave too little. Add ${rs(f.add)} first.`
                    : `On its busiest day it would need ${rs(f.margin)} of margin; the wallet has ${rs(r.wallet)}. Sales would be refused.`}
                </p>
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** The answer in a sentence, over the tables. */
function Answer({ rows, lots, count, words, rs }: { rows: { name: string; f: Fit | null }[]; lots: number; count: number; words: string; rs: (usd: number) => string }) {
  const of = (v: Fit['verdict']) => rows.filter((r) => r.f?.verdict === v);
  const names = (xs: typeof rows) => xs.map((x) => x.name).join(', ');
  const no = of('no'), tight = of('tight'), fits = of('fits'), blank = rows.filter((r) => !r.f);
  const add = rows.reduce((t, r) => t + (r.f?.add ?? 0), 0);
  const tone = no.length ? 'bg-[var(--down-bg)]' : tight.length ? 'bg-[var(--warn-bg)]' : 'bg-[var(--line-soft)]';
  return (
    <div role="status" aria-label="The answer" className={cn('grid gap-0.5 rounded-lg px-3 py-2.5 text-[13.5px] leading-snug', tone)}>
      <b className="text-[14.5px] font-semibold">At {lotWord(lots)} a sale:</b>
      {no.length > 0 && <span><b className={down}>Does not fit</b>: {names(no)}. On its busiest day it needs more margin than the wallet has.</span>}
      {tight.length > 0 && <span><b className={warn}>Tight</b>: {names(tight)}. The margin is there, but not after the {count} {words}.</span>}
      {fits.length > 0 && <span><b className={up}>Fits</b>: {names(fits)}, even after the {count} {words}.</span>}
      {blank.length > 0 && <span className={dim}>Not known yet: {names(blank)} (no wallet read, or no days).</span>}
      {add > 0 && <span>To be safe, add {rs(add)} in all.</span>}
    </div>
  );
}

/** One lot's margin at each option price, by the account's own leverage steps; accounts with the same steps share a table. */
function PerLot({ ready, lots, rs, spot }: { ready: Ready[]; lots: number; rs: (usd: number) => string; spot: number | null }) {
  const same = new Map<string, Ready[]>();
  for (const r of ready) { const k = JSON.stringify(r.a.perLot.map((s) => [s.from, s.leverage])); same.set(k, [...(same.get(k) ?? []), r]); }
  return (
    <Section title="One lot's margin by option price" hint={`By the leverage steps in Settings${spot ? `, with BTC at $${Math.round(spot).toLocaleString('en-US')}` : ''}. A dearer option is sold at a lower leverage, so it holds more.`}>
      {[...same.values()].map((group) => {
        const steps = group[0]!.a.perLot;
        return (
          <div key={group[0]!.a.id} className="grid gap-1">
            {same.size > 1 && <p className="m-0 text-[12px] font-semibold">{group.map((r) => r.name).join(', ')}</p>}
            <Rows
              label={`Margin by option price${same.size > 1 ? `, ${group.map((r) => r.name).join(', ')}` : ''}`} first="Option price"
              rows={steps.map((s, i) => ({ key: s.from ?? 0, head: s.from === null ? (steps[1] ? `Under $${steps[1].from}` : 'Any price') : steps[i + 1] ? `$${s.from} to $${steps[i + 1]!.from}` : `$${s.from} or more`, row: s }))}
              cols={[
                { title: 'Leverage', cell: (s) => `${s.leverage}×` },
                { title: '1 lot', cell: (s) => (s.usd === null ? '—' : rs(s.usd)) },
                ...(lots > 1 ? [{ title: lotWord(lots), cell: (s: (typeof steps)[number]) => (s.usd === null ? '—' : rs(s.usd * lots)) }] : []),
              ]}
            />
          </div>
        );
      })}
    </Section>
  );
}
