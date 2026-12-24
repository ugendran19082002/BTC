import { one, rows, query } from '../db/pool.js';
import { migrate, type Migration } from '../db/migrate.js';
import { deskLockOk } from '../db/desk-lock.js';
import { USDINR } from '../domain/score.js';
import { fillChargesUsd } from './charges.js';
import { kindOfTrade } from '../replay/real.js';
import {
  BurstCounter, burstCheckFail, burstExitAt, burstStopAt, flowRising, keptBurstBuy, lateAt, lateFromOf, pickBurstStrike, sessionContract, sessionEndOf, sizePctAt, sizedLots,
  type BookRow, type BurstBuy, type BurstLeg, type BurstLateTrail,
  legOnAccount, blowFromOf, blowUpPct, BURST_MOVE_MIN, BURST_MOVE15_MIN, moveTowardPct, spotOf, BURST_VOL_BASE_MIN, volumeSurge,
  type BurstRuleNo,
} from '../strategy/burst-buy.js';

/**
 * The burst buy's watcher (owner, 15 Dec 2026; the rule: strategy/burst-buy.ts).
 *
 * The desk's every sale that goes flat is told here (`noteClose`, from each account's `onEvent`): a stop or a BTC move exit
 * is a hit on its side, counted desk-wide. At a trigger, each account with the rule on has, at the next minute, its buy --
 * one record per exit row -- or the trigger written down as skipped, with why (flow not calm, no strike, refused).
 *
 *  - Paper: priced at the 10-second book's offer, nothing sent.
 *  - Live: each row its own order on Delta (`BurstDesk.place`: a limit at the offer plus `BURST_SLIP`, 30 s to fill, the
 *    engine's `origin: 'burst'`), and its fill is what it was bought at. While it rests it is moved up in place with the
 *    offer (+ `BURST_SLIP`), never over the first offer + `BURST_CHASE_MAX` (the engine's `entry.follow`); not filled in
 *    its 30 s, it is sent again (the bounded chase below).
 *
 * Every 10 seconds each open row is walked through the book's bids since its last look -- its best bid kept for the trail --
 * and sold at the first of its time held, its target, its stop (trailed), the session's end: on paper at that bid; live by
 * the desk's close, at its fill. A live row closed by anything else (a square off, by hand) is read off its trade as closed
 * by the desk. Kept in `burst_buys`; an open one is carried on after a restart (a trigger waiting for its minute is not).
 *
 * Only the process holding the desk lock (the live desk) counts and writes, as the settings watcher does.
 */

/** A live row's buy: a limit this much over the offer seen, so a book moving with the burst still fills. */
export const BURST_SLIP = 0.02;
/** A live row's buy is given this long to fill; what is left is cancelled (the engine's entry timeout). */
export const BURST_FILL_MS = 30_000;
/**
 * A live row's buy not filled (the price ran past its limit; owner, 16 Dec 2026 12:01: rule 2's 44,800 PE at 505 + 2% went
 * 520 → 541 in 30 s, "best pratice apply"): a bounded chase. Sent again at the offer then + `BURST_SLIP`, up to
 * `BURST_CHASE_TRIES` times, only within `BURST_CHASE_MS` of its buy minute, and never over the first offer +
 * `BURST_CHASE_MAX` (5% at first; 10% from 16 Dec 12:5x: at 12:37 both rules' puts ran 10% in a minute and 5% caught none). An offer over that line is waited out (it may come back) until the time is up; then skipped, as before.
 */
export const BURST_CHASE_TRIES = 2;
export const BURST_CHASE_MS = 120_000;
export const BURST_CHASE_MAX = 0.10;
/** Buy at once (`BurstBuy.fast`, 22 Dec 2026): the limit over the offer, and the most over the first offer it is chased to. */
export const BURST_FAST_SLIP = 0.05;
export const BURST_FAST_CHASE_MAX = 0.15;
/** A rule's limit over the offer and its chase line over the first offer. */
export const burstPricing = (s: Pick<BurstBuy, 'fast'> | null | undefined) =>
  s?.fast === true ? { slip: BURST_FAST_SLIP, chaseMax: BURST_FAST_CHASE_MAX } : { slip: BURST_SLIP, chaseMax: BURST_CHASE_MAX };
/** No buy sent again in the session's last minutes. */
export const BURST_CHASE_END_MS = 5 * 60_000;
/** A live row whose close has not finished in this long is asked to close again. */
const CLOSE_AGAIN_MS = 60_000;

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
}, {
  // The exit rows, the trail and live orders (15 Dec 2026): a buy is a record per row, each with its own exit (`rule`, null on a
  // record from before: its setting's one row), its best bid so far, and live, its trade on the desk; 'closing' while the
  // desk's close is working.
  id: 'burst-002-legs',
  up: `
    ALTER TABLE burst_buys ADD COLUMN IF NOT EXISTS leg INTEGER;
    ALTER TABLE burst_buys ADD COLUMN IF NOT EXISTS legs INTEGER;
    ALTER TABLE burst_buys ADD COLUMN IF NOT EXISTS rule JSONB;
    ALTER TABLE burst_buys ADD COLUMN IF NOT EXISTS peak DOUBLE PRECISION;
    ALTER TABLE burst_buys ADD COLUMN IF NOT EXISTS trade_id TEXT;
    ALTER TABLE burst_buys ADD COLUMN IF NOT EXISTS closing_at BIGINT;
    ALTER TABLE burst_buys DROP CONSTRAINT IF EXISTS burst_buys_status_check;
    ALTER TABLE burst_buys ADD CONSTRAINT burst_buys_status_check CHECK (status IN ('open', 'closing', 'closed', 'skipped'));
    CREATE INDEX IF NOT EXISTS burst_buys_working ON burst_buys (status) WHERE status IN ('open', 'closing');
  `,
}, {
  // The blown-up check (15 Dec 2026): how far the side's 07:00 delta-0.14 strike was up at the buy minute, in %; null: not measured.
  id: 'burst-003-blow',
  up: `ALTER TABLE burst_buys ADD COLUMN IF NOT EXISTS blow DOUBLE PRECISION;`,
}, {
  // The "not late" check (15 Dec 2026): BTC's move toward the side over the 4 hours before the buy minute, in %; null: not measured.
  id: 'burst-004-move',
  up: `ALTER TABLE burst_buys ADD COLUMN IF NOT EXISTS move4h DOUBLE PRECISION;`,
}, {
  // The second rule and the volume check (15 Dec 2026): which rule bought (1 or 2; a record from before: 1), and the perp's
  // volume per minute over the last 15 minutes against the 4 hours before, as a multiple; null: not measured.
  id: 'burst-005-rule-vol',
  up: `
    ALTER TABLE burst_buys ADD COLUMN IF NOT EXISTS rule_no INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE burst_buys ADD COLUMN IF NOT EXISTS vol DOUBLE PRECISION;
  `,
}, {
  // The bounded chase (16 Dec 2026): how many times a live row's unfilled buy was sent again.
  id: 'burst-006-chases',
  up: `ALTER TABLE burst_buys ADD COLUMN IF NOT EXISTS chases INTEGER NOT NULL DEFAULT 0;`,
}, {
  // The late trail (16 Dec 2026, `BurstBuy.lateTrail`): a row's best bid since the trail's start.
  id: 'burst-007-late-peak',
  up: `ALTER TABLE burst_buys ADD COLUMN IF NOT EXISTS late_peak DOUBLE PRECISION;`,
}, {
  // The 15-minute move and IV checks (17 Dec 2026): BTC's move toward the side over the 15 minutes before the buy minute, %,
  // and the at-the-money IV then, %; null: not measured.
  id: 'burst-008-move15-iv',
  up: `
    ALTER TABLE burst_buys ADD COLUMN IF NOT EXISTS move15 DOUBLE PRECISION;
    ALTER TABLE burst_buys ADD COLUMN IF NOT EXISTS iv DOUBLE PRECISION;
  `,
}];
let ready: Promise<void> | null = null;
export function burstSchema(): Promise<void> {
  if (ready) return ready;
  ready = migrate(MIGRATIONS).then(() => {}, (e) => { ready = null; throw e; });
  return ready;
}

/** One exit row of a buy (or a skipped trigger) as the screen reads it. */
export type BurstRow = {
  id: number; account: number; mode: string; side: 'CE' | 'PE'; triggerAt: number; hits: number; flow: number | null;
  /** How far the side's 07:00 delta-0.14 strike was up at the buy minute, %; null: not measured (before 07:00, or a record from before). */
  blow: number | null;
  /** How far BTC had moved toward the side over the 4 hours before the buy minute, %; null: not measured (no spot, or a record from before). */
  move4h: number | null;
  /** Which rule bought it (1; 2 on a record of the second rule, 15–17 Dec 2026), and the volume check's figure (× the 4-hour normal); null: not measured. */
  ruleNo: BurstRuleNo; vol: number | null;
  /** BTC's move toward the side over the 15 minutes before the buy minute, %, and the at-the-money IV then, %; null: not measured. */
  move15: number | null; iv: number | null;
  /** The row (from 1) of `legs`; null on a skipped trigger. Its exit as kept (`rule`): target / stop (%), minutes held, trail. */
  leg: number | null; legs: number | null; rule: BurstLeg | null;
  status: 'open' | 'closing' | 'closed' | 'skipped'; skipWhy: string | null; symbol: string | null; strike: number | null; delta: number | null; lots: number | null;
  entryAt: number | null; entry: number | null; exitAt: number | null; exit: number | null; exitWhy: string | null;
  grossInr: number | null; chargesInr: number | null; netInr: number | null;
  /** Live: the trade on the desk. */
  tradeId: string | null;
  /** Its best bid since bought, and its stop now (trailed); null when none. */
  peak: number | null; stopNow: number | null;
  /** An open row's bid now and its money at it (after both fills' charges); null when closed or no quote. */
  bidNow?: number | null; openNetInr?: number | null;
  /** An open row's money if sold at its stop now (after both fills' charges); null when closed, no stop, or no quote. */
  stopNetInr?: number | null;
  /**
   * An open row's late trail (24 Dec 2026, owner: "position buy card la SL and trailing etc elam theriyanum"): when it
   * starts (epoch ms), its % under the best bid since then, that best bid (null: not started or not seen yet), and the
   * stop it makes now (null: not started). Null: no late trail, or not open.
   */
  late?: { from: number; pct: number; peak: number | null; stop: number | null } | null;
  /** When the row is sold at the latest (the session's end, epoch ms); null on a skipped trigger. */
  endAt?: number | null;
};

/** What the watcher needs of an account's desk for a live row. */
export type BurstDesk = {
  /** Buy one row: the trade's id, or why it was refused. */
  place: (x: { symbol: string; side: 'CE' | 'PE'; strike: number; expiryTs: number; lots: number; limitPrice: number; name: string; capPrice?: number; slip?: number }) => Promise<{ ok: true; tradeId: string } | { ok: false; why: string }>;
  /** Sell the row's whole trade at the market (the desk's close). */
  close: (tradeId: string, why: string) => Promise<unknown>;
  /** The trade as the desk has it now; null when unknown. */
  trade: (tradeId: string) => Promise<{ position: number; entrySize: number; entryAvgPrice: number | null; exitSize: number; exitAvgPrice: number | null; done: boolean; note: string | null } | null>;
};

/** What the watcher reads, as functions: the tests give their own. */
export type BurstDeps = {
  now: () => number;
  /** Each account the desk runs and the desk's rule. */
  accounts: () => { id: number; rule: BurstBuy }[];
  /** An account's desk, for its live rows (whether or not its rule is on now); null: none. */
  desk?: (account: number) => BurstDesk | null;
  /** The perp's minutes from `from` (inclusive) to `to` (exclusive). */
  flow: (from: number, to: number) => Promise<{ at: number; buy: number; sell: number }[]>;
  /** The 10-second book's newest look at or before `at` (no older than 60 s). */
  book: (at: number) => Promise<BookRow[]>;
  /** A contract's book since `after` (exclusive), oldest first. */
  quotes: (symbol: string, after: number, upTo: number) => Promise<{ at: number; bid: number | null; spot: number | null }[]>;
  /** Whether this process is the live desk (holds the lock). */
  inCharge: () => boolean;
  /** The at-the-money IV (%) at `at`: `atmIvAt`. Missing: not measured, so not checked. */
  iv?: (at: number) => Promise<number | null>;
};

/**
 * The at-the-money IV at a minute, %, as the sweep measured it (17 Dec 2026): on the newest 1-minute board at or before `at`
 * (no older than 5 minutes), the call nearest delta 0.5 (0.35 to 0.65) with a mark IV, its mark IV. null: none.
 */
export async function atmIvAt(at: number): Promise<number | null> {
  const r = await one<{ iv: number | null }>(
    `SELECT mark_iv AS iv FROM option_snapshots_1m
      WHERE at = (SELECT max(at) FROM option_snapshots_1m WHERE at <= $1 AND at > $1 - 300000)
        AND cp = 'C' AND mark_iv > 0 AND delta BETWEEN 0.35 AND 0.65
      ORDER BY abs(delta - 0.5) LIMIT 1`, [at]);
  return r?.iv == null ? null : Number(r.iv) * 100;
}

const CV = 0.001;
const chargesInr = (price: number, lots: number, spot: number | null) => fillChargesUsd({ price, contracts: lots, contractValue: CV, spot }).totalUsd * USDINR;
/** A row's money in rupees, bought at `entry` and sold at `exit` (the replay's burst buys count it the same way). */
export const burstMoney = (entry: number, exit: number, lots: number, spotIn: number | null, spotOut: number | null) => {
  const gross = (exit - entry) * lots * CV * USDINR, ch = chargesInr(entry, lots, spotIn) + chargesInr(exit, lots, spotOut);
  return { gross, charges: ch, net: gross - ch };
};
const money = burstMoney;

export const dbDeps = (accounts: BurstDeps['accounts'], desk?: BurstDeps['desk']): BurstDeps => ({
  now: () => Date.now(),
  accounts,
  ...(desk ? { desk } : {}),
  flow: async (from, to) => (await rows<{ at: string; b: number | null; s: number | null }>(
    'SELECT at, buy_volume AS b, sell_volume AS s FROM trade_flow_1m WHERE at >= $1 AND at < $2 ORDER BY at', [from, to]))
    .map((r) => ({ at: Number(r.at), buy: Number(r.b ?? 0), sell: Number(r.s ?? 0) })),
  book: async (at) => {
    const r = await rows<BookRow & { at: string }>(
      `SELECT at, symbol, bid, ask, delta, spot, mark FROM option_quotes_10s
        WHERE at = (SELECT max(at) FROM option_quotes_10s WHERE at <= $1 AND at > $1 - 60000)`, [at]);
    return r.map((x) => ({ symbol: x.symbol, bid: x.bid, ask: x.ask, delta: x.delta, spot: x.spot, mark: x.mark ?? null }));
  },
  quotes: async (symbol, after, upTo) => (await rows<{ at: string; bid: number | null; spot: number | null }>(
    'SELECT at, bid, spot FROM option_quotes_10s WHERE symbol = $1 AND at > $2 AND at <= $3 ORDER BY at', [symbol, after, upTo]))
    .map((x) => ({ at: Number(x.at), bid: x.bid, spot: x.spot })),
  inCharge: deskLockOk,
  iv: atmIvAt,
});

/**
 * What a burst's checks are judged on, measured once for a trigger and kept on every record: the flow, the volume against
 * its 4 hours, the side blown up since 07:00 (before 07:00: not measured), BTC's move toward the side over 4 hours and over
 * 15 minutes, the at-the-money IV -- and the book and contract of its minute. The burst buy's and the burst sell's, live and
 * in the replay (17 Dec 2026), so all judge the same figures.
 */
export async function measureBurst(d: Pick<BurstDeps, 'flow' | 'book' | 'iv'>, side: 'CE' | 'PE', buyAt: number) {
  const minutes = await d.flow(buyAt - BURST_VOL_BASE_MIN * 60_000, buyAt);
  const flow = flowRising(minutes, buyAt, side);
  const surged = volumeSurge(minutes, buyAt);
  const vol = surged === null ? null : Math.round(surged * 100) / 100;
  const book = await d.book(buyAt + 10_000);
  const contract = sessionContract(buyAt);
  const from = blowFromOf(contract);
  const blown = buyAt > from ? blowUpPct(await d.book(from + 10_000), book, side, contract) : null;
  const blow = blown === null ? null : Math.round(blown.pct * 10) / 10;
  const moved = moveTowardPct(spotOf(await d.book(buyAt - BURST_MOVE_MIN * 60_000 + 10_000)), spotOf(book), side);
  const move4h = moved === null ? null : Math.round(moved * 100) / 100;
  const moved15 = moveTowardPct(spotOf(await d.book(buyAt - BURST_MOVE15_MIN * 60_000 + 10_000)), spotOf(book), side);
  const move15 = moved15 === null ? null : Math.round(moved15 * 100) / 100;
  const ivRaw = d.iv ? await d.iv(buyAt).catch(() => null) : null;
  const iv = ivRaw === null ? null : Math.round(ivRaw * 10) / 10;
  return { flow, surged, vol, book, contract, blown, blow, moved, move4h, moved15, move15, iv };
}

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
    // One count for the desk, on the desk's one setting (every account reads the same).
    const on = this.d.accounts().map((a) => a.rule).find((x) => x.on);
    if (!on) return;
    const r = this.counter.note(at, side, on);
    if (!r.trigger) return;
    // Buy at once (`BurstBuy.fast`): now, on the book's newest look.
    if (on.fast === true) { void this.buy(side, at, r.hits, this.d.now()).catch(() => undefined); return; }
    // The minute's first 10-second look is on the record by then.
    const t = setTimeout(() => {
      this.pending.delete(t);
      void this.buy(side, at, r.hits, r.buyAt).catch(() => undefined);
    }, Math.max(0, r.buyAt - this.d.now()) + 15_000);
    t.unref?.();
    this.pending.add(t);
  }

  /** The trigger's buy for each account with the rule on: a record per exit row (live: each row's order sent), or skipped with why. */
  async buy(side: 'CE' | 'PE', triggerAt: number, hits: number, buyAt: number): Promise<void> {
    await burstSchema();
    const { flow, surged, vol, book, contract, blown, blow, moved, move4h, moved15, move15, iv } = await measureBurst(this.d, side, buyAt);
    // Every account at once (16 Dec 2026: sent one after another, 12 orders went out over 8 s of a running book); each
    // account's rows in turn.
    const forAccount = async (a: ReturnType<BurstDeps['accounts']>[number]): Promise<void> => {
      if (!a.rule.on) return;
      const s = keptBurstBuy(a.rule);
      if (!s.legs.some((l) => legOnAccount(l, a.id))) return;   // no row buys on this account: nothing written
      const base = { account: a.id, mode: s.mode, side, triggerAt, hits, flow, blow, move4h, vol, move15, iv, setting: s };
      // The first burst a side only (`BurstBuy.firstOnly`): the rule's earlier trigger on the side this session, bought or not.
      if (s.firstOnly) {
        const earlier = await one<{ trigger_at: string }>(
          `SELECT trigger_at FROM burst_buys WHERE broker_account_id = $1 AND rule_no = 1 AND side = $2 AND trigger_at >= $3 AND trigger_at < $4
            ORDER BY trigger_at LIMIT 1`, [a.id, side, sessionEndOf(contract) - 86_400_000, triggerAt]);
        if (earlier) {
          const hm = new Date(Number(earlier.trigger_at) + 19_800_000).toISOString().slice(11, 16);
          await insert({ ...base, status: 'skipped', skipWhy: `first burst a side only: already a ${side} burst this session (trigger ${hm})` });
          return;
        }
      }
      const failed = burstCheckFail(s, { side, flow, blown, surged, moved, moved15, iv });
      if (failed) { await insert({ ...base, status: 'skipped', skipWhy: failed }); return; }
      const k = pickBurstStrike(book, side, contract, s.delta);
      if (!k) { await insert({ ...base, status: 'skipped', skipWhy: `no ${side} strike near delta ${s.delta} with an offer on the book` }); return; }
      const strike = Number(k.symbol.split('-')[2]);
      const desk = s.mode === 'live' ? this.d.desk?.(a.id) ?? null : null;
      if (s.mode === 'live' && !desk) { await insert({ ...base, status: 'skipped', skipWhy: 'live, but this account\'s desk is not running here: nothing sent' }); return; }
      const row = { ...base, symbol: k.symbol, strike, delta: k.delta, entryAt: buyAt, entry: k.ask!, spotIn: k.spot, endAt: sessionEndOf(contract), checkedAt: buyAt };
      // Lots by time of day (`BurstBuy.sizeByTime`): each row's lots at its band's %.
      const pct = sizePctAt(s, buyAt, sessionEndOf(contract));
      for (const [i, l] of s.legs.entries()) {
        if (!legOnAccount(l, a.id)) continue;   // the row is for other accounts
        const leg = { n: i + 1, of: s.legs.length, rule: l };
        const lots = sizedLots(l.lots, pct);
        if (lots <= 0) { await insert({ ...row, status: 'skipped', lots: 0, leg, skipWhy: `lots by time: ${pct}% of ${l.lots} lots at this time is none` }); continue; }
        if (!desk) { await insert({ ...row, status: 'open', lots, leg }); continue; }
        const px = burstPricing(s);
        const r = await desk.place({
          symbol: k.symbol, side, strike, expiryTs: expiryOf(contract), lots, limitPrice: k.ask! * (1 + px.slip), capPrice: k.ask! * (1 + px.chaseMax), slip: px.slip,
          name: `Burst buy ${side} row ${i + 1}/${s.legs.length}`,
        }).catch((e: Error): { ok: false; why: string } => ({ ok: false, why: e.message }));
        if (r.ok) await insert({ ...row, status: 'open', lots, leg, tradeId: r.tradeId });
        else await insert({ ...row, status: 'skipped', lots, leg, skipWhy: `Delta refused the buy: ${r.why}` });
      }
    };
    const done = await Promise.allSettled(this.d.accounts().map((a) => forAccount(a)));
    const failed = done.find((x): x is PromiseRejectedResult => x.status === 'rejected');
    if (failed) throw failed.reason;
  }

  /** Every working row walked through its book since its last look; sold at the first exit. Never two looks at once. */
  async look(): Promise<number> {
    if (this.looking || !this.d.inCharge()) return 0;
    this.looking = true;
    let closed = 0;
    try {
      await burstSchema();
      const open = await rows<Working>(
        `SELECT id, broker_account_id, mode, status, symbol, lots, entry_at, entry, spot_in, end_at, checked_at, setting, leg, rule, peak, trade_id, exit_why, exit_at, closing_at,
                side, strike, rule_no, legs, chases, late_peak, spot_out
           FROM burst_buys WHERE status IN ('open', 'closing')`);
      for (const o of open) closed += o.trade_id ? await this.lookLive(o) : await this.lookPaper(o);
    } finally {
      this.looking = false;
    }
    return closed;
  }

  /** Its exit reached in the book's bids since its last look, or null; its best bid kept either way. */
  private async reached(o: Working, entry: number): Promise<{ hit: { at: number; bid: number; spot: number | null; why: string } | null; peak: number; checkedAt: number | null; latePeak: number | null }> {
    const entryAt = Number(o.entry_at), endAt = Number(o.end_at), now = this.d.now();
    // Its own exit; a record from before the rows: its setting's one row.
    const exit: BurstLeg = o.rule ?? keptBurstBuy(o.setting).legs[0]!;
    const qs = await this.d.quotes(o.symbol, Number(o.checked_at), now);
    let peak = Math.max(o.peak ?? entry, entry);
    // The late trail: the rule's setting now (switched on, it reaches rows already bought), its best bid since its start.
    const lt = this.lateTrailOf(o);
    let latePeak = lt ? o.late_peak ?? null : null;
    if (lt && latePeak === null) {
      // Switched on after its start, or its start passed between looks: its best bid since the start, read once.
      const from = lateFromOf(lt.at, endAt, entryAt);
      if (Number(o.checked_at) >= from) {
        for (const q of await this.d.quotes(o.symbol, from - 1, Number(o.checked_at))) if (q.bid !== null) latePeak = Math.max(latePeak ?? q.bid, q.bid);
      }
    }
    for (const q of qs) {
      if (q.bid === null) continue;
      peak = Math.max(peak, q.bid);
      const late = lateAt(lt, endAt, entryAt, q.at, q.bid, latePeak);
      if (late) latePeak = late.peak;
      const why = burstExitAt(exit, entry, entryAt, endAt, q.at, q.bid, peak, late);
      if (why) return { hit: { at: q.at, bid: q.bid, spot: q.spot, why }, peak, checkedAt: q.at, latePeak };
    }
    // Past the session's end with no quote after it (the contract has expired): sold at its last bid.
    if (now >= endAt + 60_000) {
      const last = [...qs].reverse().find((q) => q.bid !== null) ?? (await this.d.quotes(o.symbol, entryAt - 1, endAt + 60_000)).filter((q) => q.bid !== null).pop();
      if (last) return { hit: { at: last.at, bid: last.bid!, spot: last.spot, why: 'end' }, peak, checkedAt: last.at, latePeak };
    }
    return { hit: null, peak, checkedAt: qs.length ? qs[qs.length - 1]!.at : null, latePeak };
  }

  /** The row's late trail now (`BurstBuy.lateTrail`): the desk's setting; a second rule's record (before 17 Dec 2026) or no account: the row's own. */
  private lateTrailOf(o: Working) {
    const a = Number(o.rule_no ?? 1) === 2 ? null : this.d.accounts().find((x) => x.id === Number(o.broker_account_id));
    return keptBurstBuy(a ? a.rule : o.setting).lateTrail ?? null;
  }

  /** The late trail's best bid kept for the next look, when it moved. */
  private async keepLatePeak(o: Working, latePeak: number | null): Promise<void> {
    if (latePeak !== null && latePeak !== (o.late_peak ?? null)) await query('UPDATE burst_buys SET late_peak = $2 WHERE id = $1', [o.id, latePeak]);
  }

  private async lookPaper(o: Working): Promise<number> {
    const r = await this.reached(o, o.entry);
    await this.keepLatePeak(o, r.latePeak);
    if (r.hit) {
      const m = money(o.entry, r.hit.bid, o.lots, o.spot_in, r.hit.spot);
      await query(
        `UPDATE burst_buys SET status = 'closed', exit_at = $2, exit = $3, spot_out = $4, exit_why = $5, gross_inr = $6, charges_inr = $7, net_inr = $8, checked_at = $2, peak = $9
          WHERE id = $1 AND status = 'open'`, [o.id, r.hit.at, r.hit.bid, r.hit.spot, r.hit.why, m.gross, m.charges, m.net, r.peak]);
      return 1;
    }
    if (r.checkedAt !== null) await query('UPDATE burst_buys SET checked_at = $2, peak = $3 WHERE id = $1', [o.id, r.checkedAt, r.peak]);
    return 0;
  }

  /** BTC on the row's contract's latest quote in the last 2 minutes, or null. */
  private async spotNow(symbol: string, at: number): Promise<number | null> {
    const qs = await this.d.quotes(symbol, at - 120_000, at).catch(() => []);
    for (let i = qs.length - 1; i >= 0; i--) if (qs[i]!.spot !== null) return qs[i]!.spot;
    return null;
  }

  /** A live row: read off its trade -- not filled, filled (its price), closed (its price) -- and closed by the desk at its exit. */
  private async lookLive(o: Working): Promise<number> {
    const desk = this.d.desk?.(Number(o.broker_account_id)) ?? null;
    const t = desk ? await desk.trade(o.trade_id!).catch(() => null) : null;
    if (!desk || !t) return 0;
    if (t.entrySize === 0) {
      if (!t.done) return 0;
      const chase = await this.chase(o, desk);
      if (chase === 'over' || chase === 'capped') {
        const tries = Number(o.chases ?? 0);
        const line = burstPricing(o.setting).chaseMax;
        const capped = chase === 'capped' ? ` — the offer stayed over ${+(o.entry * (1 + line)).toFixed(2)} (first offer + ${Math.round(line * 100)}%) for ${BURST_CHASE_MS / 60_000} min: not chased past it` : '';
        await query("UPDATE burst_buys SET status = 'skipped', skip_why = $2 WHERE id = $1",
          [o.id, `not filled on Delta${t.note ? `: ${t.note}` : ''}${tries ? ` (sent again ${tries}×)` : ''}${capped}`]);
      }
      return 0;
    }
    const entry = t.entryAvgPrice ?? o.entry, lots = t.entrySize;
    if (entry !== o.entry || lots !== o.lots) await query('UPDATE burst_buys SET entry = $2, lots = $3 WHERE id = $1', [o.id, entry, lots]);
    // Flat: closed -- by its own exit, or by anything else on the desk (a square off, by hand).
    if (t.position === 0 && t.done) {
      const exit = t.exitAvgPrice ?? o.entry, at = this.d.now();
      // The sale's charge is priced on BTC at the sale (24 Dec 2026): with no BTC price Delta's fee falls back to its cap
      // (3.5% of the premium), which booked ~3x the real charge (₹62 for ₹19 a row) and showed less than History.
      // BTC saved when the exit was reached, else the book's BTC now (a sale by the desk or by hand), else BTC at the buy.
      const spotOut = o.spot_out ?? (await this.spotNow(o.symbol, at)) ?? o.spot_in;
      const m = money(entry, exit, lots, o.spot_in, spotOut);
      await query(
        `UPDATE burst_buys SET status = 'closed', exit_at = COALESCE(exit_at, $2), exit = $3, exit_why = COALESCE(exit_why, 'desk'), gross_inr = $4, charges_inr = $5, net_inr = $6,
                spot_out = COALESCE(spot_out, $7)
          WHERE id = $1`, [o.id, at, exit, m.gross, m.charges, m.net, spotOut]);
      return 1;
    }
    if (o.status === 'closing') {
      if (t.position > 0 && o.closing_at !== null && this.d.now() - Number(o.closing_at) >= CLOSE_AGAIN_MS) {
        await desk.close(o.trade_id!, `Burst buy: ${o.exit_why ?? 'exit'} (again)`).catch(() => undefined);
        await query('UPDATE burst_buys SET closing_at = $2 WHERE id = $1', [o.id, this.d.now()]);
      }
      return 0;
    }
    if (t.position <= 0) return 0;   // not bought yet
    const r = await this.reached({ ...o, entry, lots }, entry);
    await this.keepLatePeak(o, r.latePeak);
    if (r.hit) {
      await query(
        `UPDATE burst_buys SET status = 'closing', exit_why = $2, exit_at = $3, spot_out = $4, checked_at = $3, peak = $5, closing_at = $6 WHERE id = $1 AND status = 'open'`,
        [o.id, r.hit.why, r.hit.at, r.hit.spot, r.peak, this.d.now()]);
      await desk.close(o.trade_id!, `Burst buy: ${EXIT_WORDS[r.hit.why] ?? r.hit.why}`).catch(() => undefined);
      return 0;
    }
    if (r.checkedAt !== null) await query('UPDATE burst_buys SET checked_at = $2, peak = $3 WHERE id = $1', [o.id, r.checkedAt, r.peak]);
    return 0;
  }

  /**
   * An unfilled live buy chased (`BURST_CHASE_*`): 'sent' -- a new order at the offer now + `BURST_SLIP` (not over the
   * first offer + `BURST_CHASE_MAX`), the row now following it; 'wait' -- the offer over that line or not seen, looked at
   * again next time; 'over' -- tries used, time up, or the desk refused: the row is skipped; 'capped' -- time up with the
   * offer still over the line: skipped, said so.
   */
  private async chase(o: Working, desk: BurstDesk): Promise<'sent' | 'wait' | 'over' | 'capped'> {
    const now = this.d.now(), tries = Number(o.chases ?? 0);
    if (tries >= BURST_CHASE_TRIES || !o.side || o.strike === null) return 'over';
    // Not this close to the session's end: a buy then has no time left to work.
    if (now >= Number(o.end_at) - BURST_CHASE_END_MS) return 'over';
    const late = now - Number(o.entry_at) > BURST_CHASE_MS;
    const q = (await this.d.book(now).catch(() => [] as BookRow[])).find((b) => b.symbol === o.symbol);
    const px = burstPricing(o.setting);
    const cap = o.entry * (1 + px.chaseMax);
    if (!q || q.ask === null || q.ask === undefined) return late ? 'over' : 'wait';
    if (q.ask > cap) return late ? 'capped' : 'wait';
    if (late) return 'over';
    const contract = o.symbol.split('-')[3]!;
    const r = await desk.place({
      symbol: o.symbol, side: o.side, strike: Number(o.strike), expiryTs: expiryOf(contract), lots: o.lots,
      limitPrice: Math.min(q.ask * (1 + px.slip), cap), capPrice: cap, slip: px.slip,
      name: `Burst buy ${o.side} row ${o.leg ?? 1}/${o.legs ?? 1} (again ${tries + 1})`,
    }).catch((e: Error): { ok: false; why: string } => ({ ok: false, why: e.message }));
    if (!r.ok) return 'over';
    await query('UPDATE burst_buys SET trade_id = $2, chases = chases + 1 WHERE id = $1', [o.id, r.tradeId]);
    return 'sent';
  }

  stop(): void { for (const t of this.pending) clearTimeout(t); this.pending.clear(); }
}

type Working = {
  id: string; broker_account_id: string; mode: string; status: 'open' | 'closing'; symbol: string; lots: number; entry_at: string; entry: number;
  spot_in: number | null; end_at: string; checked_at: string; setting: BurstBuy; leg: number | null; rule: BurstLeg | null; peak: number | null;
  trade_id: string | null; exit_why: string | null; exit_at: string | null; closing_at: string | null;
  side?: 'CE' | 'PE' | null; strike?: number | null; rule_no?: number | null; legs?: number | null; chases?: number | null;
  late_peak?: number | null; spot_out?: number | null;
};
const EXIT_WORDS: Record<string, string> = { target: 'target reached', stop: 'stop reached', trail: 'trailed stop reached', late: 'late trail reached', time: 'time held', end: 'session end' };
/**
 * A daily contract's expiry (17:30 IST, 12:00 UTC on its day), from its `ddmmyy`, in SECONDS, as an order's `expiryTs` and
 * Delta's own contract are. In milliseconds until 18 Dec 2026, when the first live burst sale was refused on all four accounts:
 * "Contract expiry does not match the signal." (A burst buy has a gate of its own, which does not look at it.)
 */
export const expiryOf = (contract: string): number => Date.parse(`20${contract.slice(4, 6)}-${contract.slice(2, 4)}-${contract.slice(0, 2)}T12:00:00Z`) / 1_000;

async function insert(x: {
  account: number; mode: 'paper' | 'live'; side: 'CE' | 'PE'; triggerAt: number; hits: number; flow: number; blow?: number | null; move4h?: number | null; vol?: number | null;
  move15?: number | null; iv?: number | null; status: 'open' | 'skipped'; skipWhy?: string; setting: BurstBuy;
  symbol?: string; strike?: number; delta?: number | null; lots?: number; entryAt?: number; entry?: number; spotIn?: number | null; endAt?: number; checkedAt?: number;
  leg?: { n: number; of: number; rule: BurstLeg }; tradeId?: string;
}): Promise<void> {
  await query(
    `INSERT INTO burst_buys (broker_account_id, mode, side, trigger_at, hits, flow, status, skip_why, symbol, strike, delta, lots, entry_at, entry, spot_in, end_at, checked_at, setting,
       leg, legs, rule, trade_id, peak, blow, move4h, rule_no, vol, move15, iv)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $14, $23, $24, 1, $25, $26, $27)`,
    [x.account, x.mode, x.side, x.triggerAt, x.hits, x.flow, x.status, x.skipWhy ?? null, x.symbol ?? null, x.strike ?? null, x.delta ?? null, x.lots ?? null,
      x.entryAt ?? null, x.entry ?? null, x.spotIn ?? null, x.endAt ?? null, x.checkedAt ?? null, JSON.stringify(x.setting),
      x.leg?.n ?? null, x.leg?.of ?? null, x.leg ? JSON.stringify(x.leg.rule) : null, x.tradeId ?? null, x.blow ?? null, x.move4h ?? null, x.vol ?? null, x.move15 ?? null, x.iv ?? null]);
}

/** The buys of a range (epoch ms of the trigger), newest first; an open one with its bid now and its money at it. */
export async function burstRows(account: number | null, from: number, to: number, lateTrail?: BurstLateTrail | null, now = Date.now()): Promise<BurstRow[]> {
  await burstSchema();
  const r = await rows<Record<string, string | number | null>>(
    `SELECT * FROM burst_buys WHERE trigger_at >= $1 AND trigger_at < $2 AND ($3::bigint IS NULL OR broker_account_id = $3) ORDER BY trigger_at DESC, broker_account_id, leg NULLS FIRST, id LIMIT 500`,
    [from, to, account]);
  const n = (v: string | number | null | undefined) => (v === null || v === undefined ? null : Number(v));
  const out: BurstRow[] = r.map((x) => ({
    id: Number(x.id), account: Number(x.broker_account_id), mode: String(x.mode), side: x.side as 'CE' | 'PE', triggerAt: Number(x.trigger_at), hits: Number(x.hits),
    flow: n(x.flow), blow: n(x.blow), move4h: n(x.move4h), ruleNo: (Number(x.rule_no ?? 1) === 2 ? 2 : 1) as BurstRuleNo, vol: n(x.vol), move15: n(x.move15), iv: n(x.iv), leg: n(x.leg), legs: n(x.legs), rule: (x.rule as unknown as BurstLeg | null) ?? null, tradeId: (x.trade_id as string | null) ?? null, peak: n(x.peak), stopNow: null, status: x.status as BurstRow['status'], skipWhy: (x.skip_why as string | null) ?? null, symbol: (x.symbol as string | null) ?? null,
    strike: n(x.strike), delta: n(x.delta), lots: n(x.lots), entryAt: n(x.entry_at), entry: n(x.entry), exitAt: n(x.exit_at), exit: n(x.exit),
    exitWhy: (x.exit_why as string | null) ?? null, grossInr: n(x.gross_inr), chargesInr: n(x.charges_inr), netInr: n(x.net_inr),
    endAt: n(x.end_at),
    late: lateView(x, lateTrail, now),
  }));
  for (const o of out) {
    if (o.rule && o.entry !== null && o.status !== 'skipped') o.stopNow = burstStopAt(o.rule, o.entry, Math.max(o.peak ?? o.entry, o.entry));
  }
  for (const o of out.filter((x) => (x.status === 'open' || x.status === 'closing') && x.symbol)) {
    const q = await one<{ bid: number | null; spot: number | null }>('SELECT bid, spot FROM option_quotes_10s WHERE symbol = $1 ORDER BY at DESC LIMIT 1', [o.symbol]);
    o.bidNow = q?.bid ?? null;
    o.openNetInr = q?.bid != null && o.entry !== null && o.lots !== null ? money(o.entry, q.bid, o.lots, null, q.spot ?? null).net : null;
    // What selling at the stop now would leave, after both fills' charges (BTC now for both: what the screen can know). The
    // stop that sells is the higher of the row's own (trailed) and its late trail's, as `burstExitAt` reads both.
    const sl = o.stopNow == null ? null : Math.max(o.stopNow, o.late?.stop ?? o.stopNow);
    o.stopNetInr = sl !== null && o.entry !== null && o.lots !== null ? money(o.entry, sl, o.lots, q?.spot ?? null, q?.spot ?? null).net : null;
  }
  return out;
}

/**
 * A new setting's exits onto the buys still open (24 Dec 2026, owner: "burst buy setting update pana live trading of buy
 * burst oda trades reflect aakunum udana instant"): each open row of rule 1 takes its row's (`leg`) stop, target, time held
 * and trail from `s`, keeping its own lots and accounts (what was bought stays bought). The watcher reads `rule` off the
 * table at its next look (10 s); the late trail is read off the setting already. A row being sold ('closing') is left
 * alone; a row whose row number the new setting no longer has keeps its own. Returns the rows changed.
 */
const sorted = (v: unknown): unknown => Array.isArray(v) ? v.map(sorted)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
export async function applyExitsToOpen(s: BurstBuy): Promise<number> {
  await burstSchema();
  const open = await rows<{ id: string; leg: number | null; rule: BurstLeg | null; rule_no: number | null }>(
    "SELECT id, leg, rule, rule_no FROM burst_buys WHERE status = 'open'");
  let n = 0;
  for (const o of open) {
    if (Number(o.rule_no ?? 1) === 2 || o.leg === null || !o.rule) continue;
    const want = s.legs[Number(o.leg) - 1];
    if (!want) continue;
    const next: BurstLeg = { ...o.rule, stopPct: want.stopPct, targetPct: want.targetPct, holdMin: want.holdMin, trail: want.trail };
    // The table keeps JSON in its own key order: compared field by field, the trail with its keys sorted.
    const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
    if (same(next, o.rule)) continue;
    await query("UPDATE burst_buys SET rule = $2 WHERE id = $1 AND status = 'open'", [o.id, JSON.stringify(next)]);
    n++;
  }
  return n;
}

/** An open row's late trail as the watcher reads it (`lateTrailOf`: the desk's setting; a rule-2 record has none). */
function lateView(x: Record<string, string | number | null>, lt: BurstLateTrail | null | undefined, now: number): BurstRow['late'] {
  if (!lt || (x.status !== 'open' && x.status !== 'closing') || x.end_at == null || x.entry_at == null || Number(x.rule_no ?? 1) === 2) return null;
  const from = lateFromOf(lt.at, Number(x.end_at), Number(x.entry_at));
  const peak = now >= from && x.late_peak != null ? Number(x.late_peak) : null;
  return { from, pct: lt.pct, peak, stop: peak === null ? null : peak * (1 - lt.pct / 100) };
}

/**
 * A list's totals: buys made (each trigger bought, its rows together), exit rows of them, rows open, triggers skipped, rows
 * closed and closed with money made, closed rows' net, open rows' net at the bid.
 */
export function burstTotals(buys: readonly BurstRow[]): { bought: number; rows: number; open: number; skipped: number; closed: number; wins: number; net: number; openNet: number } {
  const done = buys.filter((b) => b.status === 'closed'), made = buys.filter((b) => b.status !== 'skipped');
  return {
    bought: new Set(made.map((b) => `${b.account}|${b.triggerAt}`)).size, rows: made.length,
    open: buys.filter((b) => b.status === 'open' || b.status === 'closing').length, skipped: buys.filter((b) => b.status === 'skipped').length,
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
