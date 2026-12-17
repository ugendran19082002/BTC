import { one, rows, query } from '../db/pool.js';
import { migrate, type Migration } from '../db/migrate.js';
import { deskLockOk } from '../db/desk-lock.js';
import { USDINR } from '../domain/score.js';
import { kindOfTrade } from '../replay/real.js';
import { BurstCounter, burstCheckFail, sessionEndOf, sizePctAt, sizedLots, type BurstBuy, type BurstRuleNo } from '../strategy/burst-buy.js';
import { keptBurstSell, pickSellStrike, sellExitAt, sellLiquidation, sellSideOf, sellStopAt, type BurstSell, type SellExitWhy } from '../strategy/burst-sell.js';
import { burstMoney, dbDeps, measureBurst, type BurstDeps } from './burst-buy.js';
import { initialMarginPerContract } from './margin.js';

/**
 * The burst sell's watcher (owner, 17 Dec 2026; the rule: strategy/burst-sell.ts). PAPER ONLY: it has no way to send an
 * order -- each sale is priced at the 10-second book's bid, followed on its offers, and written down in `burst_sells`.
 *
 * The desk's every sale that goes flat is told here as the burst buy's watcher is told (`noteClose`), and counted on its own,
 * by the burst buy's rules' hits and windows. At a trigger, a moment after the rules' own buys, the burst is judged by that
 * rule's checks (`measureBurst`, `burstCheckFail`); passed, the other side's deep option is sold on each account, one record
 * each; failed, the trigger is written down once as skipped, with why. A side sold is not sold again within `rearmMin`.
 *
 * Every 10 seconds each open sale is walked through the offers since its last look, its lowest kept for the stop, and bought
 * back at the first of its stop, its target, the session's end -- or the close-out, where a jump went past the stop. An
 * open one is carried on after a restart. Only the process holding the desk lock counts and writes.
 */
const MIGRATIONS: Migration[] = [{
  id: 'burst-sell-001',
  up: `
    CREATE TABLE IF NOT EXISTS burst_sells (
      id                BIGINT  GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      broker_account_id BIGINT,
      mode              TEXT    NOT NULL DEFAULT 'paper',
      rule_no           INTEGER NOT NULL,
      burst_side        TEXT    NOT NULL CHECK (burst_side IN ('CE', 'PE')),
      side              TEXT    NOT NULL CHECK (side IN ('CE', 'PE')),
      trigger_at        BIGINT  NOT NULL,
      hits              INTEGER NOT NULL,
      flow              DOUBLE PRECISION,
      blow              DOUBLE PRECISION,
      move4h            DOUBLE PRECISION,
      vol               DOUBLE PRECISION,
      status            TEXT    NOT NULL CHECK (status IN ('open', 'closed', 'skipped')),
      skip_why          TEXT,
      symbol            TEXT,
      strike            DOUBLE PRECISION,
      delta             DOUBLE PRECISION,
      lots              INTEGER,
      leverage          INTEGER,
      margin_usd        DOUBLE PRECISION,
      entry_at          BIGINT,
      entry             DOUBLE PRECISION,
      spot_in           DOUBLE PRECISION,
      liq               DOUBLE PRECISION,
      end_at            BIGINT,
      checked_at        BIGINT,
      low               DOUBLE PRECISION,
      exit_at           BIGINT,
      exit              DOUBLE PRECISION,
      spot_out          DOUBLE PRECISION,
      exit_why          TEXT,
      gross_inr         DOUBLE PRECISION,
      charges_inr       DOUBLE PRECISION,
      net_inr           DOUBLE PRECISION,
      setting           JSONB   NOT NULL DEFAULT '{}'::jsonb
    );
    CREATE INDEX IF NOT EXISTS burst_sells_by_time ON burst_sells (trigger_at DESC);
    CREATE INDEX IF NOT EXISTS burst_sells_open ON burst_sells (status) WHERE status = 'open';
  `,
}];
let ready: Promise<void> | null = null;
export function burstSellSchema(): Promise<void> {
  if (ready) return ready;
  ready = migrate(MIGRATIONS).then(() => {}, (e) => { ready = null; throw e; });
  return ready;
}

export type BurstSellDeps = Pick<BurstDeps, 'now' | 'flow' | 'book' | 'inCharge'> & {
  /** The desk's one setting. */
  setting: () => BurstSell;
  /** The burst buy's two rules: whose hits, window and checks the bursts are read by (switched on to buy or not). */
  rules: () => Record<BurstRuleNo, BurstBuy>;
  /** The accounts the desk runs. */
  accounts: () => number[];
  /** A contract's offers since `after` (exclusive), oldest first. */
  offers: (symbol: string, after: number, upTo: number) => Promise<{ at: number; ask: number | null; spot: number | null }[]>;
};
export const sellDbDeps = (d: Pick<BurstSellDeps, 'setting' | 'rules' | 'accounts'>): BurstSellDeps => {
  const { now, flow, book } = dbDeps(() => []);
  return {
    ...d, now, flow, book, inCharge: deskLockOk,
    offers: async (symbol, after, upTo) => (await rows<{ at: string; ask: number | null; spot: number | null }>(
      'SELECT at, ask, spot FROM option_quotes_10s WHERE symbol = $1 AND at > $2 AND at <= $3 ORDER BY at', [symbol, after, upTo]))
      .map((x) => ({ at: Number(x.at), ask: x.ask, spot: x.spot })),
  };
};
/** A sale's money in rupees, sold at `entry` and bought back at `exit`: the burst buy's the other way round, the same charges. */
export const burstSellMoney = (entry: number, exit: number, lots: number, spotIn: number | null, spotOut: number | null) => {
  const m = burstMoney(entry, exit, lots, spotIn, spotOut);
  return { gross: -m.gross, charges: m.charges, net: -m.gross - m.charges };
};

type Working = { id: string; symbol: string; lots: number; entry: number; spot_in: number | null; liq: number | null; end_at: string; checked_at: string; low: number; setting: BurstSell };

export class BurstSellWatch {
  private readonly counters: Record<BurstRuleNo, BurstCounter> = { 1: new BurstCounter(), 2: new BurstCounter() };
  private readonly pending = new Set<ReturnType<typeof setTimeout>>();
  /** Triggers judged one after another: two rules' on one burst never both sell it. */
  private turn: Promise<unknown> = Promise.resolve();
  private looking = false;
  constructor(private readonly d: BurstSellDeps) {}

  private following(s: BurstSell): BurstRuleNo[] { return s.bursts === 'both' ? [1, 2] : [s.bursts]; }

  noteClose(at: number, side: 'CE' | 'PE', exitWinner: string | null, exitReason: string | null): void {
    if (!this.d.inCharge()) return;
    const kind = kindOfTrade(exitWinner, exitReason);
    if (kind !== 'sl' && kind !== 'btc-move' && kind !== 'slow-move') return;
    const s = this.d.setting();
    if (!s.on) return;
    const rules = this.d.rules();
    for (const no of this.following(s)) {
      const { hits, windowMin, rearmMin } = rules[no];
      const r = this.counters[no].note(at, side, { hits, windowMin, rearmMin, lastEntry: s.lastEntry, firstEntry: s.firstEntry ?? null });
      if (!r.trigger) continue;
      // After the burst buy's own orders for the minute (15 and 17 s): they need the book first.
      const t = setTimeout(() => { this.pending.delete(t); void this.sell(side, at, r.hits, r.buyAt, no).catch(() => undefined); }, Math.max(0, r.buyAt - this.d.now()) + 20_000 + no * 1_000);
      t.unref?.();
      this.pending.add(t);
    }
  }

  /** The hits now on each side for each rule followed, and each side's last trigger: what the screen shows. */
  reading(at: number): { rule: BurstRuleNo; need: number; windowMin: number; hits: { CE: number; PE: number }; lastTrigger: { CE: number | null; PE: number | null } }[] {
    const rules = this.d.rules();
    return this.following(this.d.setting()).map((no) => {
      const c = this.counters[no], { hits, windowMin } = rules[no];
      return { rule: no, need: hits, windowMin, hits: { CE: c.count('CE', at, windowMin), PE: c.count('PE', at, windowMin) }, lastTrigger: { CE: c.lastTrigger('CE'), PE: c.lastTrigger('PE') } };
    });
  }

  /** A trigger judged, in its turn: the other side sold on each account, or written down once as skipped with why. */
  sell(burst: 'CE' | 'PE', triggerAt: number, hits: number, sellAt: number, ruleNo: BurstRuleNo): Promise<void> {
    const mine = this.turn.then(() => this.sellInTurn(burst, triggerAt, hits, sellAt, ruleNo));
    this.turn = mine.catch(() => undefined);
    return mine;
  }
  private async sellInTurn(burst: 'CE' | 'PE', triggerAt: number, hits: number, sellAt: number, ruleNo: BurstRuleNo): Promise<void> {
    await burstSellSchema();
    const s = keptBurstSell(this.d.setting());
    if (!s.on) return;
    // This burst sold already (the other rule's trigger, or within the re-arm): nothing more, and no second record of it.
    const sold = await one<{ id: string }>(
      "SELECT id FROM burst_sells WHERE burst_side = $1 AND status <> 'skipped' AND trigger_at >= $2 AND trigger_at <= $3 LIMIT 1", [burst, triggerAt - s.rearmMin * 60_000, triggerAt]);
    if (sold) return;
    const m = await measureBurst(this.d, burst, sellAt);
    const side = sellSideOf(burst);
    const base = { ruleNo, burst, side, triggerAt, hits, flow: m.flow, blow: m.blow, move4h: m.move4h, vol: m.vol, setting: s };
    const skip = (skipWhy: string) => insert({ ...base, account: null, status: 'skipped', skipWhy });
    const failed = burstCheckFail(this.d.rules()[ruleNo], { side: burst, flow: m.flow, blown: m.blown, surged: m.surged, moved: m.moved });
    if (failed) return skip(failed);
    const k = pickSellStrike(m.book, side, m.contract, s.delta);
    if (!k) return skip(`no ${side} strike near delta ${s.delta} with a bid on the book`);
    if (k.spot === null || !(k.spot > 0)) return skip('no BTC price with the book: the close-out cannot be worked out');
    const entry = k.bid!, liq = sellLiquidation(entry, k.spot, s.leverage), endAt = sessionEndOf(m.contract);
    if (k.ask! >= sellStopAt(s, entry, liq, entry)) return skip(`the offer ${k.ask} is already at the stop for a sale at ${entry}`);
    const pct = sizePctAt(s, sellAt, endAt), lots = sizedLots(s.lots, pct);
    if (lots <= 0) return skip(`lots by time: ${pct}% of ${s.lots} lots at this time is none`);
    const accounts = this.d.accounts().filter((id) => !s.accounts || s.accounts.includes(id));
    if (!accounts.length) return skip('no account to sell on is running');
    for (const account of accounts) {
      await insert({
        ...base, account, status: 'open', symbol: k.symbol, strike: Number(k.symbol.split('-')[2]), delta: k.delta, lots, leverage: s.leverage,
        marginUsd: initialMarginPerContract({ spot: k.spot, premium: entry, leverage: s.leverage }) * lots,
        entryAt: sellAt, entry, spotIn: k.spot, liq, endAt, checkedAt: sellAt + 10_000,
      });
    }
  }

  /** Every open sale walked through the offers since its last look; bought back at the first exit. Never two looks at once. */
  async look(): Promise<number> {
    if (this.looking || !this.d.inCharge()) return 0;
    this.looking = true;
    let closed = 0;
    try {
      await burstSellSchema();
      const open = await rows<Working>("SELECT id, symbol, lots, entry, spot_in, liq, end_at, checked_at, low, setting FROM burst_sells WHERE status = 'open'");
      for (const o of open) if (await this.follow(o)) closed++;
    } finally {
      this.looking = false;
    }
    return closed;
  }
  private async follow(o: Working): Promise<boolean> {
    const now = this.d.now(), endAt = Number(o.end_at), s = keptBurstSell(o.setting);
    const qs = await this.d.offers(o.symbol, Number(o.checked_at), now);
    let low = o.low;
    for (const q of qs) {
      if (q.ask === null || !(q.ask > 0)) continue;
      const why = sellExitAt(s, o.entry, o.liq, low, q.ask, q.at, endAt);
      low = Math.min(low, q.ask);
      if (why) { await this.close(o, { at: q.at, ask: q.ask, spot: q.spot, why }, low); return true; }
    }
    // Past the session's end with no offer after it (the contract has expired): bought back at its last offer.
    if (now >= endAt + 60_000) {
      const last = [...await this.d.offers(o.symbol, endAt - 30 * 60_000, endAt + 60_000)].reverse().find((q) => q.ask !== null && q.ask > 0);
      if (last) { await this.close(o, { at: last.at, ask: last.ask!, spot: last.spot, why: 'end' }, low); return true; }
    }
    if (qs.length) await query('UPDATE burst_sells SET checked_at = $2, low = $3 WHERE id = $1', [o.id, qs[qs.length - 1]!.at, low]);
    return false;
  }
  private async close(o: Working, x: { at: number; ask: number; spot: number | null; why: SellExitWhy }, low: number): Promise<void> {
    const m = burstSellMoney(o.entry, x.ask, o.lots, o.spot_in, x.spot);
    await query(
      `UPDATE burst_sells SET status = 'closed', exit_at = $2, exit = $3, spot_out = $4, exit_why = $5, gross_inr = $6, charges_inr = $7, net_inr = $8, checked_at = $2, low = $9
        WHERE id = $1 AND status = 'open'`, [o.id, x.at, x.ask, x.spot, x.why, m.gross, m.charges, m.net, low]);
  }
  stop(): void { for (const t of this.pending) clearTimeout(t); this.pending.clear(); }
}

async function insert(x: {
  account: number | null; ruleNo: BurstRuleNo; burst: 'CE' | 'PE'; side: 'CE' | 'PE'; triggerAt: number; hits: number; flow: number; blow: number | null; move4h: number | null; vol: number | null;
  status: 'open' | 'skipped'; skipWhy?: string; setting: BurstSell; symbol?: string; strike?: number; delta?: number | null; lots?: number; leverage?: number; marginUsd?: number;
  entryAt?: number; entry?: number; spotIn?: number; liq?: number | null; endAt?: number; checkedAt?: number;
}): Promise<void> {
  await query(
    `INSERT INTO burst_sells (broker_account_id, rule_no, burst_side, side, trigger_at, hits, flow, blow, move4h, vol, status, skip_why, symbol, strike, delta, lots, leverage, margin_usd,
       entry_at, entry, spot_in, liq, end_at, checked_at, low, setting)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $20, $25)`,
    [x.account, x.ruleNo, x.burst, x.side, x.triggerAt, x.hits, x.flow, x.blow, x.move4h, x.vol, x.status, x.skipWhy ?? null, x.symbol ?? null, x.strike ?? null, x.delta ?? null, x.lots ?? null,
      x.leverage ?? null, x.marginUsd ?? null, x.entryAt ?? null, x.entry ?? null, x.spotIn ?? null, x.liq ?? null, x.endAt ?? null, x.checkedAt ?? null, JSON.stringify(x.setting)]);
}

/** One sale (an account's), or a skipped trigger (no account), as the screen reads it. */
export type BurstSellRow = {
  id: number; account: number | null; ruleNo: BurstRuleNo; burst: 'CE' | 'PE'; side: 'CE' | 'PE'; triggerAt: number; hits: number;
  flow: number | null; blow: number | null; move4h: number | null; vol: number | null;
  status: 'open' | 'closed' | 'skipped'; skipWhy: string | null; symbol: string | null; strike: number | null; delta: number | null; lots: number | null;
  leverage: number | null; marginInr: number | null; entryAt: number | null; entry: number | null; liq: number | null; low: number | null; stopNow: number | null;
  exitAt: number | null; exit: number | null; exitWhy: string | null; grossInr: number | null; chargesInr: number | null; netInr: number | null;
  /** An open sale's offer now, and its money bought back there (after both fills' charges). */
  askNow: number | null; openNetInr: number | null;
};
/** The sales of a range (epoch ms of the trigger), newest first. */
export async function burstSellRows(from: number, to: number): Promise<BurstSellRow[]> {
  await burstSellSchema();
  const r = await rows<Record<string, unknown>>('SELECT * FROM burst_sells WHERE trigger_at >= $1 AND trigger_at < $2 ORDER BY trigger_at DESC, broker_account_id NULLS FIRST, id LIMIT 500', [from, to]);
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  const t = (v: unknown) => (v === null || v === undefined ? null : String(v));
  const now = new Map<string, { ask: number | null; spot: number | null } | null>();
  for (const sym of new Set(r.filter((x) => x.status === 'open').map((x) => String(x.symbol)))) {
    now.set(sym, await one<{ ask: number | null; spot: number | null }>('SELECT ask, spot FROM option_quotes_10s WHERE symbol = $1 ORDER BY at DESC LIMIT 1', [sym]));
  }
  return r.map((x) => {
    const entry = n(x.entry), lots = n(x.lots), low = n(x.low), liq = n(x.liq), open = x.status === 'open';
    const q = open ? now.get(String(x.symbol)) ?? null : null;
    return {
      id: Number(x.id), account: n(x.broker_account_id), ruleNo: (Number(x.rule_no) === 2 ? 2 : 1) as BurstRuleNo, burst: x.burst_side as 'CE' | 'PE', side: x.side as 'CE' | 'PE',
      triggerAt: Number(x.trigger_at), hits: Number(x.hits), flow: n(x.flow), blow: n(x.blow), move4h: n(x.move4h), vol: n(x.vol),
      status: x.status as BurstSellRow['status'], skipWhy: t(x.skip_why), symbol: t(x.symbol), strike: n(x.strike), delta: n(x.delta), lots, leverage: n(x.leverage),
      marginInr: x.margin_usd === null ? null : Number(x.margin_usd) * USDINR, entryAt: n(x.entry_at), entry, liq, low,
      stopNow: open && entry !== null && low !== null ? sellStopAt(keptBurstSell(x.setting as BurstSell), entry, liq, low) : null,
      exitAt: n(x.exit_at), exit: n(x.exit), exitWhy: t(x.exit_why), grossInr: n(x.gross_inr), chargesInr: n(x.charges_inr), netInr: n(x.net_inr),
      askNow: q?.ask ?? null, openNetInr: q?.ask != null && entry !== null && lots !== null ? burstSellMoney(entry, q.ask, lots, n(x.spot_in), q.spot).net : null,
    };
  });
}
/** A list's totals: bursts sold and sales (one an account), open, skipped bursts, closed and won, net, the open ones' net at the offer, margin held. */
export function burstSellTotals(xs: readonly BurstSellRow[]) {
  const made = xs.filter((x) => x.status !== 'skipped'), done = xs.filter((x) => x.status === 'closed'), open = xs.filter((x) => x.status === 'open');
  const sum = (ys: readonly BurstSellRow[], f: (x: BurstSellRow) => number | null) => ys.reduce((t, y) => t + (f(y) ?? 0), 0);
  return {
    bursts: new Set(made.map((x) => `${x.burst}|${x.triggerAt}`)).size, sales: made.length, open: open.length, skipped: xs.length - made.length,
    closed: done.length, wins: done.filter((x) => (x.netInr ?? 0) > 0).length, net: sum(done, (x) => x.netInr), openNet: sum(open, (x) => x.openNetInr), marginInr: sum(open, (x) => x.marginInr),
  };
}
/** BTC's spot on the newest look of the 10-second book; null with none in the last minute (or a book that cannot be read: the margin is then not shown, never a broken screen). */
export async function spotNow(at: number): Promise<number | null> {
  const r = await one<{ spot: number | null }>('SELECT spot FROM option_quotes_10s WHERE at > $1 AND at <= $2 AND spot IS NOT NULL ORDER BY at DESC LIMIT 1', [at - 60_000, at]).catch(() => null);
  return r?.spot ?? null;
}

let watch: BurstSellWatch | null = null;
/** The one watcher of this process: started at boot (index.ts); null before. */
export const burstSellWatch = (): BurstSellWatch | null => watch;
export function startBurstSellWatch(d: BurstSellDeps): BurstSellWatch { watch?.stop(); watch = new BurstSellWatch(d); return watch; }
/** For the tests: no watcher. */
export function stopBurstSellWatch(): void { watch?.stop(); watch = null; }
