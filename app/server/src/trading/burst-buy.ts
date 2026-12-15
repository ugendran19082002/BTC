import { one, rows, query } from '../db/pool.js';
import { migrate, type Migration } from '../db/migrate.js';
import { deskLockOk } from '../db/desk-lock.js';
import { USDINR } from '../domain/score.js';
import { fillChargesUsd } from './charges.js';
import { kindOfTrade } from '../replay/real.js';
import {
  BurstCounter, burstExitAt, flowRising, pickBurstStrike, sessionContract, sessionEndOf,
  type BookRow, type BurstBuy,
} from '../strategy/burst-buy.js';

/**
 * The burst buy's watcher (owner, 15 Dec 2026; the rule: strategy/burst-buy.ts). Paper: nothing is sent to Delta.
 *
 * The desk's every sale that goes flat is told here (`noteBurstClose`, from each account's `onEvent`): a stop or a BTC
 * move exit is a hit on its side, counted desk-wide. At a trigger, each account with the rule on has, at the next
 * minute, a buy written down -- or the trigger written down as skipped, with why (flow not calm, no strike) -- priced
 * at the 10-second book's offer. Every 10 seconds each open buy is walked through the book's bids since its last look,
 * and sold at the first of its target, its stop, its time held and the session's end. Kept in `burst_buys`; an open one
 * is carried on after a restart (a trigger waiting for its minute is not).
 *
 * Only the process holding the desk lock (the live desk) counts and writes, as the settings watcher does.
 */

const MIGRATIONS: Migration[] = [{
  id: 'burst-001-buys',
  up: `
    CREATE TABLE IF NOT EXISTS burst_buys (
      id                BIGINT  GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      broker_account_id BIGINT  NOT NULL,
      mode              TEXT    NOT NULL DEFAULT 'paper',
      side              TEXT    NOT NULL CHECK (side IN ('CE', 'PE')),
      trigger_at        BIGINT  NOT NULL,
      hits              INTEGER NOT NULL,
      flow              DOUBLE PRECISION,
      status            TEXT    NOT NULL CHECK (status IN ('open', 'closed', 'skipped')),
      skip_why          TEXT,
      symbol            TEXT,
      strike            DOUBLE PRECISION,
      delta             DOUBLE PRECISION,
      lots              INTEGER,
      entry_at          BIGINT,
      entry             DOUBLE PRECISION,
      spot_in           DOUBLE PRECISION,
      end_at            BIGINT,
      checked_at        BIGINT,
      exit_at           BIGINT,
      exit              DOUBLE PRECISION,
      spot_out          DOUBLE PRECISION,
      exit_why          TEXT,
      gross_inr         DOUBLE PRECISION,
      charges_inr       DOUBLE PRECISION,
      net_inr           DOUBLE PRECISION,
      setting           JSONB   NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS burst_buys_by_time ON burst_buys (trigger_at DESC);
    CREATE INDEX IF NOT EXISTS burst_buys_open ON burst_buys (status) WHERE status = 'open';
  `,
}];
let ready: Promise<void> | null = null;
export function burstSchema(): Promise<void> {
  if (ready) return ready;
  ready = migrate(MIGRATIONS).then(() => {}, (e) => { ready = null; throw e; });
  return ready;
}

/** One buy (or skipped trigger) as the screen reads it. */
export type BurstRow = {
  id: number; account: number; mode: string; side: 'CE' | 'PE'; triggerAt: number; hits: number; flow: number | null;
  status: 'open' | 'closed' | 'skipped'; skipWhy: string | null; symbol: string | null; strike: number | null; delta: number | null; lots: number | null;
  entryAt: number | null; entry: number | null; exitAt: number | null; exit: number | null; exitWhy: string | null;
  grossInr: number | null; chargesInr: number | null; netInr: number | null;
  /** An open buy's bid now and its money at it (after both fills' charges); null when closed or no quote. */
  bidNow?: number | null; openNetInr?: number | null;
};

/** What the watcher reads, as functions: the tests give their own. */
export type BurstDeps = {
  now: () => number;
  /** Each account the desk runs and its rule. */
  accounts: () => { id: number; rule: BurstBuy }[];
  /** The perp's minutes from `from` (inclusive) to `to` (exclusive). */
  flow: (from: number, to: number) => Promise<{ at: number; buy: number; sell: number }[]>;
  /** The 10-second book's newest look at or before `at` (no older than 60 s). */
  book: (at: number) => Promise<BookRow[]>;
  /** A contract's book since `after` (exclusive), oldest first. */
  quotes: (symbol: string, after: number, upTo: number) => Promise<{ at: number; bid: number | null; spot: number | null }[]>;
  /** Whether this process is the live desk (holds the lock). */
  inCharge: () => boolean;
};

const CV = 0.001;
const chargesInr = (price: number, lots: number, spot: number | null) => fillChargesUsd({ price, contracts: lots, contractValue: CV, spot }).totalUsd * USDINR;
const money = (entry: number, exit: number, lots: number, spotIn: number | null, spotOut: number | null) => {
  const gross = (exit - entry) * lots * CV * USDINR, ch = chargesInr(entry, lots, spotIn) + chargesInr(exit, lots, spotOut);
  return { gross, charges: ch, net: gross - ch };
};

export const dbDeps = (accounts: BurstDeps['accounts']): BurstDeps => ({
  now: () => Date.now(),
  accounts,
  flow: async (from, to) => (await rows<{ at: string; b: number | null; s: number | null }>(
    'SELECT at, buy_volume AS b, sell_volume AS s FROM trade_flow_1m WHERE at >= $1 AND at < $2 ORDER BY at', [from, to]))
    .map((r) => ({ at: Number(r.at), buy: Number(r.b ?? 0), sell: Number(r.s ?? 0) })),
  book: async (at) => {
    const r = await rows<BookRow & { at: string }>(
      `SELECT at, symbol, bid, ask, delta, spot FROM option_quotes_10s
        WHERE at = (SELECT max(at) FROM option_quotes_10s WHERE at <= $1 AND at > $1 - 60000)`, [at]);
    return r.map((x) => ({ symbol: x.symbol, bid: x.bid, ask: x.ask, delta: x.delta, spot: x.spot }));
  },
  quotes: async (symbol, after, upTo) => (await rows<{ at: string; bid: number | null; spot: number | null }>(
    'SELECT at, bid, spot FROM option_quotes_10s WHERE symbol = $1 AND at > $2 AND at <= $3 ORDER BY at', [symbol, after, upTo]))
    .map((x) => ({ at: Number(x.at), bid: x.bid, spot: x.spot })),
  inCharge: deskLockOk,
});

export class BurstWatch {
  readonly counter = new BurstCounter();
  private readonly pending = new Set<ReturnType<typeof setTimeout>>();
  private looking = false;
  constructor(private readonly d: BurstDeps) {}

  /** A sale gone flat (any account): counted when its stop or a BTC move exit closed it. */
  noteClose(at: number, side: 'CE' | 'PE', exitWinner: string | null, exitReason: string | null): void {
    if (!this.d.inCharge()) return;
    const kind = kindOfTrade(exitWinner, exitReason);
    if (kind !== 'sl' && kind !== 'btc-move' && kind !== 'slow-move') return;
    const on = this.d.accounts().filter((a) => a.rule.on);
    if (!on.length) return;
    // One count for the desk: the trigger numbers are the first account's with the rule on (the same for all as set).
    const r = this.counter.note(at, side, on[0]!.rule);
    if (!r.trigger) return;
    const wait = Math.max(0, r.buyAt - this.d.now()) + 15_000;   // the minute's first 10-second look is on the record by then
    const t = setTimeout(() => { this.pending.delete(t); void this.buy(side, at, r.hits, r.buyAt).catch(() => undefined); }, wait);
    t.unref?.();
    this.pending.add(t);
  }

  /** The trigger's buy, written down for each account with the rule on: open, or skipped with why. */
  async buy(side: 'CE' | 'PE', triggerAt: number, hits: number, buyAt: number): Promise<void> {
    await burstSchema();
    const flow = flowRising(await this.d.flow(buyAt - 15 * 60_000, buyAt), buyAt, side);
    const book = await this.d.book(buyAt + 10_000);
    const contract = sessionContract(buyAt);
    for (const a of this.d.accounts().filter((x) => x.rule.on)) {
      const s = a.rule;
      const base = { account: a.id, side, triggerAt, hits, flow, setting: s };
      if (s.flowMax !== null && !(flow < s.flowMax)) { await insert({ ...base, status: 'skipped', skipWhy: `flow rising ${flow.toFixed(2)}, not under ${s.flowMax}` }); continue; }
      const k = pickBurstStrike(book, side, contract, s.delta);
      if (!k) { await insert({ ...base, status: 'skipped', skipWhy: `no ${side} strike near delta ${s.delta} with an offer on the book` }); continue; }
      const strike = Number(k.symbol.split('-')[2]);
      await insert({
        ...base, status: 'open', symbol: k.symbol, strike, delta: k.delta, lots: s.lots, entryAt: buyAt, entry: k.ask!, spotIn: k.spot,
        endAt: sessionEndOf(contract), checkedAt: buyAt,
      });
    }
  }

  /** Every open buy walked through its book since its last look; sold at the first exit. Never two looks at once. */
  async look(): Promise<number> {
    if (this.looking || !this.d.inCharge()) return 0;
    this.looking = true;
    let closed = 0;
    try {
      await burstSchema();
      const open = await rows<{ id: string; symbol: string; lots: number; entry_at: string; entry: number; spot_in: number | null; end_at: string; checked_at: string; setting: BurstBuy }>(
        "SELECT id, symbol, lots, entry_at, entry, spot_in, end_at, checked_at, setting FROM burst_buys WHERE status = 'open'");
      const now = this.d.now();
      for (const o of open) {
        const entryAt = Number(o.entry_at), endAt = Number(o.end_at);
        const qs = await this.d.quotes(o.symbol, Number(o.checked_at), now);
        let done: { at: number; bid: number; spot: number | null; why: string } | null = null;
        for (const q of qs) {
          if (q.bid === null) continue;
          const why = burstExitAt(o.setting, o.entry, entryAt, endAt, q.at, q.bid);
          if (why) { done = { at: q.at, bid: q.bid, spot: q.spot, why }; break; }
        }
        // Past the session's end with no quote after it (the contract has expired): sold at its last bid.
        if (!done && now >= endAt + 60_000) {
          const last = [...qs].reverse().find((q) => q.bid !== null) ?? (await this.d.quotes(o.symbol, entryAt - 1, endAt + 60_000)).filter((q) => q.bid !== null).pop();
          if (last) done = { at: last.at, bid: last.bid!, spot: last.spot, why: 'end' };
        }
        if (done) {
          const m = money(o.entry, done.bid, o.lots, o.spot_in, done.spot);
          await query(
            `UPDATE burst_buys SET status = 'closed', exit_at = $2, exit = $3, spot_out = $4, exit_why = $5, gross_inr = $6, charges_inr = $7, net_inr = $8, checked_at = $2
              WHERE id = $1 AND status = 'open'`, [o.id, done.at, done.bid, done.spot, done.why, m.gross, m.charges, m.net]);
          closed++;
        } else if (qs.length) {
          await query('UPDATE burst_buys SET checked_at = $2 WHERE id = $1', [o.id, qs[qs.length - 1]!.at]);
        }
      }
    } finally {
      this.looking = false;
    }
    return closed;
  }

  stop(): void { for (const t of this.pending) clearTimeout(t); this.pending.clear(); }
}

async function insert(x: {
  account: number; side: 'CE' | 'PE'; triggerAt: number; hits: number; flow: number; status: 'open' | 'skipped'; skipWhy?: string; setting: BurstBuy;
  symbol?: string; strike?: number; delta?: number | null; lots?: number; entryAt?: number; entry?: number; spotIn?: number | null; endAt?: number; checkedAt?: number;
}): Promise<void> {
  await query(
    `INSERT INTO burst_buys (broker_account_id, mode, side, trigger_at, hits, flow, status, skip_why, symbol, strike, delta, lots, entry_at, entry, spot_in, end_at, checked_at, setting)
     VALUES ($1, 'paper', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
    [x.account, x.side, x.triggerAt, x.hits, x.flow, x.status, x.skipWhy ?? null, x.symbol ?? null, x.strike ?? null, x.delta ?? null, x.lots ?? null,
      x.entryAt ?? null, x.entry ?? null, x.spotIn ?? null, x.endAt ?? null, x.checkedAt ?? null, JSON.stringify(x.setting)]);
}

/** The buys of a range (epoch ms of the trigger), newest first; an open one with its bid now and its money at it. */
export async function burstRows(account: number | null, from: number, to: number): Promise<BurstRow[]> {
  await burstSchema();
  const r = await rows<Record<string, string | number | null>>(
    `SELECT * FROM burst_buys WHERE trigger_at >= $1 AND trigger_at < $2 AND ($3::bigint IS NULL OR broker_account_id = $3) ORDER BY trigger_at DESC, id DESC LIMIT 500`,
    [from, to, account]);
  const n = (v: string | number | null | undefined) => (v === null || v === undefined ? null : Number(v));
  const out: BurstRow[] = r.map((x) => ({
    id: Number(x.id), account: Number(x.broker_account_id), mode: String(x.mode), side: x.side as 'CE' | 'PE', triggerAt: Number(x.trigger_at), hits: Number(x.hits),
    flow: n(x.flow), status: x.status as BurstRow['status'], skipWhy: (x.skip_why as string | null) ?? null, symbol: (x.symbol as string | null) ?? null,
    strike: n(x.strike), delta: n(x.delta), lots: n(x.lots), entryAt: n(x.entry_at), entry: n(x.entry), exitAt: n(x.exit_at), exit: n(x.exit),
    exitWhy: (x.exit_why as string | null) ?? null, grossInr: n(x.gross_inr), chargesInr: n(x.charges_inr), netInr: n(x.net_inr),
  }));
  for (const o of out.filter((x) => x.status === 'open' && x.symbol)) {
    const q = await one<{ bid: number | null; spot: number | null }>('SELECT bid, spot FROM option_quotes_10s WHERE symbol = $1 ORDER BY at DESC LIMIT 1', [o.symbol]);
    o.bidNow = q?.bid ?? null;
    o.openNetInr = q?.bid != null && o.entry !== null && o.lots !== null ? money(o.entry, q.bid, o.lots, null, q.spot ?? null).net : null;
  }
  return out;
}

/** A list's totals: buys made (open or closed), open, skipped, closed, closed with money made, closed net, open net at the bid. */
export function burstTotals(buys: readonly BurstRow[]): { bought: number; open: number; skipped: number; closed: number; wins: number; net: number; openNet: number } {
  const done = buys.filter((b) => b.status === 'closed');
  return {
    bought: buys.filter((b) => b.status !== 'skipped').length, open: buys.filter((b) => b.status === 'open').length, skipped: buys.filter((b) => b.status === 'skipped').length,
    closed: done.length, wins: done.filter((b) => (b.netInr ?? 0) > 0).length,
    net: done.reduce((n, b) => n + (b.netInr ?? 0), 0), openNet: buys.reduce((n, b) => n + (b.openNetInr ?? 0), 0),
  };
}

let watch: BurstWatch | null = null;
/** The one watcher of this process: started at boot (index.ts); null before. */
export const burstWatch = (): BurstWatch | null => watch;
export function startBurstWatch(d: BurstDeps): BurstWatch {
  watch?.stop();
  watch = new BurstWatch(d);
  return watch;
}
/** For the tests: no watcher. */
export function stopBurstWatch(): void { watch?.stop(); watch = null; }
