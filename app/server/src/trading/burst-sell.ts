import { one, rows, query } from '../db/pool.js';
import { migrate, type Migration } from '../db/migrate.js';
import { deskLockOk } from '../db/desk-lock.js';
import { USDINR } from '../domain/score.js';
import { kindOfTrade } from '../replay/real.js';
import { BurstCounter, burstCheckFail, sessionEndOf, sizePctAt, sizedLots, type BookRow } from '../strategy/burst-buy.js';
import { keptBurstSell, pickSell, sellDeltaWords, sellExitAt, sellLimitFail, sellLiquidation, sellSideOf, sellStopAt, sellStopStart, SELL_STOP_ROOM, type BurstSell, type SellExitWhy } from '../strategy/burst-sell.js';
import { BURST_CHASE_END_MS, BURST_CHASE_MAX, BURST_CHASE_MS, BURST_CHASE_TRIES, BURST_SLIP, burstMoney, dbDeps, expiryOf, measureBurst, type BurstDeps } from './burst-buy.js';
import { initialMarginPerContract } from './margin.js';

/**
 * The burst sell's watcher (owner, 17 Dec 2026; the rule: strategy/burst-sell.ts). Every sale is written down in `burst_sells`.
 *
 *  - Paper: priced at the 10-second book's bid and followed on its offers; nothing sent.
 *  - Live (owner, 17 Dec 2026: "sell burst live now podu"): a real sale on each account's desk (`BurstSellDesk`), at the
 *    setting's leverage, a limit `BURST_SLIP` under the newest bid with the burst buy's 30 s to fill; not filled, sent again
 *    as the buy is, never under the first bid less `BURST_CHASE_MAX`. From its fill the stop rests at Delta, so it holds
 *    with this process down; here it is followed on the same offers as on paper: its stop moved down at Delta as it trails,
 *    and the sale bought back by the desk's close at whichever exit the offers reach first. One closed by anything else
 *    (Delta's stop, the session limit's square-off, by hand) is read off its trade. The desk's gates are over it as over any
 *    sale: refused -- margin short, the session limit reached, the contract already traded -- it is skipped, saying why.
 *
 * The desk's every sale that goes flat is told here as the burst buy's watcher is told (`noteClose`), and counted on its own,
 * by the sell's own hits and window (17 Dec 2026; before, the burst buy's rules'). At a trigger, a moment after the burst
 * buy's own buy, the burst is judged by the sell's own checks (`measureBurst`, `burstCheckFail`); passed, the other side's
 * deep option is sold on each account, one record each; failed, the trigger is written down once as skipped, with why. A
 * side sold is not sold again within `rearmMin`. An account at its limit (`maxOpen` held now, `maxPerDay` made this session,
 * counted here from its records of the same mode, an order still waiting for its fill with them) is skipped, saying so.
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
}, {
  // Live sales (17 Dec 2026): the trade on the account's desk, 'closing' while the desk's close is working, times sent again.
  id: 'burst-sell-002-live',
  up: `
    ALTER TABLE burst_sells ADD COLUMN IF NOT EXISTS trade_id TEXT;
    ALTER TABLE burst_sells ADD COLUMN IF NOT EXISTS closing_at BIGINT;
    ALTER TABLE burst_sells ADD COLUMN IF NOT EXISTS chases INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE burst_sells DROP CONSTRAINT IF EXISTS burst_sells_status_check;
    ALTER TABLE burst_sells ADD CONSTRAINT burst_sells_status_check CHECK (status IN ('open', 'closing', 'closed', 'skipped'));
    CREATE INDEX IF NOT EXISTS burst_sells_working ON burst_sells (status) WHERE status IN ('open', 'closing');
  `,
}, {
  // Its own trigger and checks (17 Dec 2026): `rule_no` 0 on a sale of its own trigger (1 or 2: the burst buy's rule it followed
  // before); the 15-minute move and the at-the-money IV at the sale minute, %; null: not measured.
  id: 'burst-sell-003-move15-iv',
  up: `
    ALTER TABLE burst_sells ADD COLUMN IF NOT EXISTS move15 DOUBLE PRECISION;
    ALTER TABLE burst_sells ADD COLUMN IF NOT EXISTS iv DOUBLE PRECISION;
  `,
}];
let ready: Promise<void> | null = null;
export function burstSellSchema(): Promise<void> {
  if (ready) return ready;
  ready = migrate(MIGRATIONS).then(() => {}, (e) => { ready = null; throw e; });
  return ready;
}

/** What a live sale needs of its account's desk. */
export type BurstSellDesk = {
  /** Sell: the trade's id, or why it was refused. `stopMaxPoints`: the furthest the stop may sit over the fill (inside the close-out). */
  place: (x: { symbol: string; side: 'CE' | 'PE'; strike: number; expiryTs: number; lots: number; leverage: number; limitPrice: number; stopPct: number; stopMaxPoints: number | null; targetPct: number | null; name: string }) =>
    Promise<{ ok: true; tradeId: string } | { ok: false; why: string }>;
  /** Buy the whole trade back at the market (the desk's close). */
  close: (tradeId: string, why: string) => Promise<unknown>;
  /** Move its stop at Delta to this price. */
  moveStop: (tradeId: string, price: number) => Promise<unknown>;
  /** The trade as the desk has it now; null when unknown. `position` is under zero while held. */
  trade: (tradeId: string) => Promise<{
    position: number; entrySize: number; entryAvgPrice: number | null; exitSize: number; exitAvgPrice: number | null; done: boolean; note: string | null;
    stopPrice: number | null; closing: boolean; winner: string | null;
  } | null>;
};
/** A live sale whose close has not finished in this long is asked to close again. */
const CLOSE_AGAIN_MS = 60_000;
/** The stop is moved at Delta only when it comes down by this share of the price sold, or more: not for every tick of a trail. */
export const STOP_MOVE_MIN = 0.002;

export type BurstSellDeps = Pick<BurstDeps, 'now' | 'flow' | 'book' | 'inCharge' | 'iv'> & {
  /** An account's desk, for its live sales (whether or not the rule is on now); null: none. */
  desk?: (account: number) => BurstSellDesk | null;
  /** The desk's one setting. */
  setting: () => BurstSell;
  /** The accounts the desk runs. */
  accounts: () => number[];
  /** A contract's offers since `after` (exclusive), oldest first. */
  offers: (symbol: string, after: number, upTo: number) => Promise<{ at: number; ask: number | null; spot: number | null }[]>;
};
export const sellDbDeps = (d: Pick<BurstSellDeps, 'setting' | 'accounts' | 'desk'>): BurstSellDeps => {
  const { now, flow, book, iv } = dbDeps(() => []);
  return {
    ...d, now, flow, book, iv, inCharge: deskLockOk,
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

type Working = {
  id: string; broker_account_id: string | null; mode: string; status: 'open' | 'closing'; symbol: string; side: 'CE' | 'PE'; strike: number; lots: number; leverage: number; margin_usd: number | null;
  entry_at: string; entry: number; spot_in: number | null; liq: number | null; end_at: string; checked_at: string; low: number; setting: BurstSell;
  trade_id: string | null; closing_at: string | null; chases: number; exit_why: string | null;
};
type Hit = { at: number; ask: number; spot: number | null; why: SellExitWhy };
/** The reason a live sale's close carries on the trade. */
const CLOSE_WORDS: Record<SellExitWhy, string> = {
  target: 'target reached', stop: 'stop reached', cost: 'stop at the price sold reached', trail: 'trailed stop reached', liquidation: 'past the close-out', end: 'session end',
};
const tenth = (n: number) => Math.round(n * 10) / 10;

export class BurstSellWatch {
  private readonly counter = new BurstCounter();
  private readonly pending = new Set<ReturnType<typeof setTimeout>>();
  /** Triggers judged one after another: one burst is never sold twice. */
  private turn: Promise<unknown> = Promise.resolve();
  private looking = false;
  constructor(private readonly d: BurstSellDeps) {}

  noteClose(at: number, side: 'CE' | 'PE', exitWinner: string | null, exitReason: string | null): void {
    if (!this.d.inCharge()) return;
    const kind = kindOfTrade(exitWinner, exitReason);
    if (kind !== 'sl' && kind !== 'btc-move' && kind !== 'slow-move') return;
    const s = this.d.setting();
    if (!s.on) return;
    const r = this.counter.note(at, side, { hits: s.hits, windowMin: s.windowMin, rearmMin: s.rearmMin, lastEntry: s.lastEntry, firstEntry: s.firstEntry ?? null });
    if (!r.trigger) return;
    // After the burst buy's own orders for the minute (15 s): they need the book first.
    const t = setTimeout(() => { this.pending.delete(t); void this.sell(side, at, r.hits, r.buyAt).catch(() => undefined); }, Math.max(0, r.buyAt - this.d.now()) + 21_000);
    t.unref?.();
    this.pending.add(t);
  }

  /** The hits now on each side, and each side's last trigger: what the screen shows. */
  reading(at: number): { need: number; windowMin: number; hits: { CE: number; PE: number }; lastTrigger: { CE: number | null; PE: number | null } } {
    const { hits, windowMin } = this.d.setting(), c = this.counter;
    return { need: hits, windowMin, hits: { CE: c.count('CE', at, windowMin), PE: c.count('PE', at, windowMin) }, lastTrigger: { CE: c.lastTrigger('CE'), PE: c.lastTrigger('PE') } };
  }

  /** A trigger judged, in its turn: the other side sold on each account, or written down once as skipped with why. */
  sell(burst: 'CE' | 'PE', triggerAt: number, hits: number, sellAt: number): Promise<void> {
    const mine = this.turn.then(() => this.sellInTurn(burst, triggerAt, hits, sellAt));
    this.turn = mine.catch(() => undefined);
    return mine;
  }
  private async sellInTurn(burst: 'CE' | 'PE', triggerAt: number, hits: number, sellAt: number): Promise<void> {
    await burstSellSchema();
    const s = keptBurstSell(this.d.setting());
    if (!s.on) return;
    // This burst sold already (within the re-arm) -- or, live, sent and refused or not filled on
    // its accounts (a skipped record with an account): nothing more, and no second record of it.
    const sold = await one<{ id: string }>(
      "SELECT id FROM burst_sells WHERE burst_side = $1 AND (status <> 'skipped' OR broker_account_id IS NOT NULL) AND trigger_at >= $2 AND trigger_at <= $3 LIMIT 1", [burst, triggerAt - s.rearmMin * 60_000, triggerAt]);
    if (sold) return;
    const m = await measureBurst(this.d, burst, sellAt);
    const side = sellSideOf(burst);
    const base = { mode: s.mode, burst, side, triggerAt, hits, flow: m.flow, blow: m.blow, move4h: m.move4h, vol: m.vol, move15: m.move15, iv: m.iv, setting: s };
    const skip = (skipWhy: string) => insert({ ...base, account: null, status: 'skipped', skipWhy });
    const failed = burstCheckFail(s, { side: burst, flow: m.flow, blown: m.blown, surged: m.surged, moved: m.moved, moved15: m.moved15, iv: m.iv });
    if (failed) return skip(failed);
    const k = pickSell(m.book, side, m.contract, s);
    if (!k) return skip(`no ${side} strike near ${sellDeltaWords(s)} with a bid on the book`);
    if (k.spot === null || !(k.spot > 0)) return skip('no BTC price with the book: the close-out cannot be worked out');
    const entry = k.bid!, liq = sellLiquidation(entry, k.spot, s.leverage), endAt = sessionEndOf(m.contract);
    if (k.ask! >= sellStopAt(s, entry, liq, entry)) return skip(`the offer ${k.ask} is already at the stop for a sale at ${entry}`);
    const pct = sizePctAt(s, sellAt, endAt), lots = sizedLots(s.lots, pct);
    if (lots <= 0) return skip(`lots by time: ${pct}% of ${s.lots} lots at this time is none`);
    const running = this.d.accounts().filter((id) => !s.accounts || s.accounts.includes(id));
    if (!running.length) return skip('no account to sell on is running');
    // The limits, account by account. The triggers are judged in turn, so the sale before this one is already on record; a count
    // that cannot be read throws, and nothing is sold.
    const full = await atLimit(s, running, endAt);
    if (full.size === running.length && new Set(full.values()).size === 1) return skip([...full.values()][0]!);
    for (const [account, skipWhy] of full) await insert({ ...base, account, status: 'skipped', skipWhy });
    const accounts = running.filter((id) => !full.has(id));
    if (!accounts.length) return;
    const row = {
      ...base, symbol: k.symbol, strike: Number(k.symbol.split('-')[2]), delta: k.delta, lots, leverage: s.leverage,
      marginUsd: initialMarginPerContract({ spot: k.spot, premium: entry, leverage: s.leverage }) * lots, entryAt: sellAt, entry, spotIn: k.spot, liq, endAt, checkedAt: sellAt + 10_000,
    };
    if (s.mode !== 'live') {
      for (const account of accounts) await insert({ ...row, account, status: 'open' });
      return;
    }
    // Live: every account at once, its price the newest bid (the look judged on is some seconds old by now).
    const bid = (await this.d.book(this.d.now()).catch(() => [] as BookRow[])).find((b) => b.symbol === k.symbol)?.bid ?? entry;
    const done = await Promise.allSettled(accounts.map(async (account) => {
      const desk = this.d.desk?.(account) ?? null;
      if (!desk) { await insert({ ...row, account, status: 'skipped', skipWhy: 'live, but this account\'s desk is not running here: nothing sent' }); return; }
      const r = await this.send(desk, { ...row, spot: k.spot!, bid, first: entry, s, again: 0 });
      if (r.ok) await insert({ ...row, account, status: 'open', tradeId: r.tradeId, checkedAt: this.d.now() });
      else await insert({ ...row, account, status: 'skipped', skipWhy: `Not sold: ${r.why}` });
    }));
    const rejected = done.find((x): x is PromiseRejectedResult => x.status === 'rejected');
    if (rejected) throw rejected.reason;
  }

  /** One sale sent to a desk: `BURST_SLIP` under the bid, never under the first bid less `BURST_CHASE_MAX`; its stop asked with it. */
  private send(desk: BurstSellDesk, x: { symbol: string; side: 'CE' | 'PE'; strike: number; lots: number; spot: number; bid: number; first: number; s: BurstSell; again: number }): Promise<{ ok: true; tradeId: string } | { ok: false; why: string }> {
    const floor = x.first * (1 - BURST_CHASE_MAX);
    if (x.bid < floor) return Promise.resolve({ ok: false, why: `the bid ran to ${x.bid}, under ${tenth(floor)} (the first bid ${x.first} less ${BURST_CHASE_MAX * 100}%)` });
    const liq = sellLiquidation(x.bid, x.spot, x.s.leverage);
    return desk.place({
      symbol: x.symbol, side: x.side, strike: x.strike, expiryTs: expiryOf(x.symbol.split('-')[3]!), lots: x.lots, leverage: x.s.leverage, limitPrice: Math.max(x.bid * (1 - BURST_SLIP), floor),
      stopPct: x.s.stopPct, stopMaxPoints: liq === null ? null : Math.floor((liq - x.bid) * SELL_STOP_ROOM * 10) / 10, targetPct: x.s.targetPct,
      name: `Burst sell ${x.side}${x.again ? ` (again ${x.again})` : ''}`,
    }).catch((e: Error): { ok: false; why: string } => ({ ok: false, why: e.message }));
  }

  /** Every open sale walked through the offers since its last look; bought back at the first exit. Never two looks at once; one sale's trouble never holds up another's. */
  async look(): Promise<number> {
    if (this.looking || !this.d.inCharge()) return 0;
    this.looking = true;
    let closed = 0;
    try {
      await burstSellSchema();
      const open = await rows<Working>(
        `SELECT id, broker_account_id, mode, status, symbol, side, strike, lots, leverage, margin_usd, entry_at, entry, spot_in, liq, end_at, checked_at, low, setting, trade_id, closing_at, chases, exit_why
           FROM burst_sells WHERE status IN ('open', 'closing')`);
      const done = await Promise.allSettled(open.map((o) => (o.trade_id ? this.followLive(o) : this.follow(o))));
      closed = done.filter((x) => x.status === 'fulfilled' && x.value).length;
      const bad = done.find((x): x is PromiseRejectedResult => x.status === 'rejected');
      if (bad) throw bad.reason;
    } finally {
      this.looking = false;
    }
    return closed;
  }
  /** The offers since the last look: the exit they reached first, if any, and the lowest so far. */
  private async walk(o: Working): Promise<{ hit: Hit | null; low: number; checkedAt: number | null }> {
    const endAt = Number(o.end_at), s = keptBurstSell(o.setting);
    const qs = await this.d.offers(o.symbol, Number(o.checked_at), this.d.now());
    let low = o.low;
    for (const q of qs) {
      if (q.ask === null || !(q.ask > 0)) continue;
      const why = sellExitAt(s, o.entry, o.liq, low, q.ask, q.at, endAt);
      low = Math.min(low, q.ask);
      if (why) return { hit: { at: q.at, ask: q.ask, spot: q.spot, why }, low, checkedAt: q.at };
    }
    return { hit: null, low, checkedAt: qs.length ? qs[qs.length - 1]!.at : null };
  }
  private async follow(o: Working): Promise<boolean> {
    const now = this.d.now(), endAt = Number(o.end_at);
    const { hit, low, checkedAt } = await this.walk(o);
    if (hit) { await this.close(o, hit, low); return true; }
    // Past the session's end with no offer after it (the contract has expired): bought back at its last offer.
    if (now >= endAt + 60_000) {
      const last = [...await this.d.offers(o.symbol, endAt - 30 * 60_000, endAt + 60_000)].reverse().find((q) => q.ask !== null && q.ask > 0);
      if (last) { await this.close(o, { at: last.at, ask: last.ask!, spot: last.spot, why: 'end' }, low); return true; }
    }
    if (checkedAt !== null) await query('UPDATE burst_sells SET checked_at = $2, low = $3 WHERE id = $1', [o.id, checkedAt, low]);
    return false;
  }

  /** A live sale: read off its trade -- not filled (sent again, bounded), filled, bought back -- its stop moved down at Delta as the rule has it, closed by the desk at an exit. */
  private async followLive(o: Working): Promise<boolean> {
    const desk = this.d.desk?.(Number(o.broker_account_id)) ?? null;
    const t = desk ? await desk.trade(o.trade_id!) : null;
    if (!desk || !t) return false;
    const now = this.d.now();
    if (t.entrySize === 0) {
      if (!t.done) return false;
      const why = await this.sendAgain(o, desk);
      if (why) await query("UPDATE burst_sells SET status = 'skipped', skip_why = $2 WHERE id = $1", [o.id, `Not filled on Delta${t.note ? `: ${t.note}` : ''}${o.chases ? ` (sent again ${o.chases}×)` : ''}${why === 'over' ? '' : ` — ${why}`}`]);
      return false;
    }
    // At its fill: what it was sold at, where Delta closes it out from there, and the lots that were sold.
    const entry = t.entryAvgPrice ?? o.entry, lots = t.entrySize;
    if (entry !== o.entry || lots !== o.lots) {
      const x = { entry, lots, liq: o.liq === null ? null : o.liq + entry - o.entry, low: o.low === o.entry ? entry : Math.min(o.low, entry), margin_usd: o.margin_usd === null ? null : o.margin_usd / o.lots * lots };
      await query('UPDATE burst_sells SET entry = $2, lots = $3, liq = $4, low = $5, margin_usd = $6 WHERE id = $1', [o.id, x.entry, x.lots, x.liq, x.low, x.margin_usd]);
      o = { ...o, ...x };
    }
    const s = keptBurstSell(o.setting);
    if (t.position === 0 && t.done) {
      // Flat: by the exit asked for here, by Delta's stop or target, or by anything else on the desk.
      const exit = t.exitAvgPrice ?? o.entry, spot = (await this.d.book(now).catch(() => [] as BookRow[])).find((b) => b.spot !== null)?.spot ?? o.spot_in;
      const m = burstSellMoney(o.entry, exit, o.lots, o.spot_in, spot);
      const why = o.exit_why ?? (t.winner === 'take_profit' ? 'target' : t.winner === 'stop_loss' ? stopNameOf(s, o.entry, o.liq, t.stopPrice) : 'desk');
      await query(
        `UPDATE burst_sells SET status = 'closed', exit_at = COALESCE(exit_at, $2), exit = $3, spot_out = COALESCE(spot_out, $4), exit_why = $5, gross_inr = $6, charges_inr = $7, net_inr = $8
          WHERE id = $1 AND status IN ('open', 'closing')`, [o.id, now, exit, spot, why, m.gross, m.charges, m.net]);
      return true;
    }
    if (o.status === 'closing') {
      if (t.position < 0 && o.closing_at !== null && now - Number(o.closing_at) >= CLOSE_AGAIN_MS) {
        await query('UPDATE burst_sells SET closing_at = $2 WHERE id = $1', [o.id, now]);
        await desk.close(o.trade_id!, `Burst sell: ${CLOSE_WORDS[o.exit_why as SellExitWhy] ?? 'exit'} (again)`).catch(() => undefined);
      }
      return false;
    }
    if (t.position >= 0) return false;
    const w = await this.walk(o);
    // The session's end whether or not an offer was written down for it: a real position is not left to a missing quote.
    const hit: Hit | null = w.hit ?? (now >= Number(o.end_at) ? { at: now, ask: o.entry, spot: null, why: 'end' } : null);
    if (hit) {
      await query("UPDATE burst_sells SET status = 'closing', exit_why = $2, exit_at = $3, spot_out = $4, checked_at = $3, low = $5, closing_at = $6 WHERE id = $1 AND status = 'open'", [o.id, hit.why, hit.at, hit.spot, w.low, now]);
      await desk.close(o.trade_id!, `Burst sell: ${CLOSE_WORDS[hit.why]}`).catch(() => undefined);
      return false;
    }
    if (w.checkedAt !== null) await query('UPDATE burst_sells SET checked_at = $2, low = $3 WHERE id = $1', [o.id, w.checkedAt, w.low]);
    // Its stop at Delta brought down to the rule's, so the profit made is kept with this process down too. Only ever down.
    const want = tenth(sellStopAt(s, o.entry, o.liq, w.low));
    if (!t.closing && (t.stopPrice === null || want <= t.stopPrice - Math.max(0.1, o.entry * STOP_MOVE_MIN))) await desk.moveStop(o.trade_id!, want);
    return false;
  }

  /** An unfilled live sale sent again at the bid now, as the burst buy's is (`BURST_CHASE_*`): null -- sent, or looked at again next time; else why it is over. */
  private async sendAgain(o: Working, desk: BurstSellDesk): Promise<string | null> {
    const now = this.d.now(), floor = o.entry * (1 - BURST_CHASE_MAX);
    if (o.chases >= BURST_CHASE_TRIES || now >= Number(o.end_at) - BURST_CHASE_END_MS) return 'over';
    const late = now - Number(o.entry_at) > BURST_CHASE_MS;
    const q = (await this.d.book(now).catch(() => [] as BookRow[])).find((b) => b.symbol === o.symbol);
    const under = !!q?.bid && q.bid < floor;
    if (late) return under ? `the bid stayed under ${tenth(floor)} (the first bid less ${BURST_CHASE_MAX * 100}%) for ${BURST_CHASE_MS / 60_000} min: not chased past it` : 'over';
    if (!q?.bid || under) return null;
    const r = await this.send(desk, { symbol: o.symbol, side: o.side, strike: Number(o.strike), lots: o.lots, spot: q.spot ?? o.spot_in ?? 0, bid: q.bid, first: o.entry, s: keptBurstSell(o.setting), again: o.chases + 1 });
    if (!r.ok) return r.why;
    await query('UPDATE burst_sells SET trade_id = $2, chases = chases + 1 WHERE id = $1', [o.id, r.tradeId]);
    return null;
  }

  private async close(o: Working, x: Hit, low: number): Promise<void> {
    const m = burstSellMoney(o.entry, x.ask, o.lots, o.spot_in, x.spot);
    await query(
      `UPDATE burst_sells SET status = 'closed', exit_at = $2, exit = $3, spot_out = $4, exit_why = $5, gross_inr = $6, charges_inr = $7, net_inr = $8, checked_at = $2, low = $9
        WHERE id = $1 AND status = 'open'`, [o.id, x.at, x.ask, x.spot, x.why, m.gross, m.charges, m.net, low]);
  }
  stop(): void { for (const t of this.pending) clearTimeout(t); this.pending.clear(); }
}

/** Which of the rule's stops Delta's stop was, by where it stood. */
const stopNameOf = (s: BurstSell, entry: number, liq: number | null, stop: number | null): SellExitWhy =>
  (stop === null || stop >= sellStopStart(s, entry, liq) - 0.2 ? 'stop' : Math.abs(stop - entry) < 0.2 ? 'cost' : 'trail');

/** The accounts that may not sell one more, and why: from the records of the setting's mode, held now and sold in the session ending `endAt`. */
async function atLimit(s: BurstSell, accounts: readonly number[], endAt: number): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (s.maxOpen == null && s.maxPerDay == null) return out;
  const has = new Map((await rows<{ account: string; open: string; today: string }>(
    `SELECT broker_account_id AS account, count(*) FILTER (WHERE status IN ('open', 'closing')) AS open, count(*) FILTER (WHERE end_at = $2) AS today
       FROM burst_sells WHERE mode = $1 AND status <> 'skipped' AND (status IN ('open', 'closing') OR end_at = $2) AND broker_account_id IS NOT NULL GROUP BY 1`,
    [s.mode, endAt])).map((r) => [Number(r.account), { open: Number(r.open), today: Number(r.today) }]));
  for (const id of accounts) {
    const why = sellLimitFail(s, has.get(id) ?? { open: 0, today: 0 });
    if (why) out.set(id, why);
  }
  return out;
}

async function insert(x: {
  mode: 'paper' | 'live'; tradeId?: string; account: number | null; burst: 'CE' | 'PE'; side: 'CE' | 'PE'; triggerAt: number; hits: number; flow: number; blow: number | null; move4h: number | null; vol: number | null;
  move15: number | null; iv: number | null;
  status: 'open' | 'skipped'; skipWhy?: string; setting: BurstSell; symbol?: string; strike?: number; delta?: number | null; lots?: number; leverage?: number; marginUsd?: number;
  entryAt?: number; entry?: number; spotIn?: number; liq?: number | null; endAt?: number; checkedAt?: number;
}): Promise<void> {
  await query(
    `INSERT INTO burst_sells (broker_account_id, rule_no, burst_side, side, trigger_at, hits, flow, blow, move4h, vol, status, skip_why, symbol, strike, delta, lots, leverage, margin_usd,
       entry_at, entry, spot_in, liq, end_at, checked_at, low, setting, mode, trade_id, move15, iv)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $20, $25, $26, $27, $28, $29)`,
    [x.account, 0, x.burst, x.side, x.triggerAt, x.hits, x.flow, x.blow, x.move4h, x.vol, x.status, x.skipWhy ?? null, x.symbol ?? null, x.strike ?? null, x.delta ?? null, x.lots ?? null,
      x.leverage ?? null, x.marginUsd ?? null, x.entryAt ?? null, x.entry ?? null, x.spotIn ?? null, x.liq ?? null, x.endAt ?? null, x.checkedAt ?? null, JSON.stringify(x.setting), x.mode, x.tradeId ?? null, x.move15, x.iv]);
}

/** One sale (an account's), or a skipped trigger (no account), as the screen reads it. */
export type BurstSellRow = {
  /** 0: the sell's own trigger (17 Dec 2026 on); 1 or 2: the burst buy's rule it followed before. */
  id: number; mode: 'paper' | 'live'; tradeId: string | null; account: number | null; ruleNo: number; burst: 'CE' | 'PE'; side: 'CE' | 'PE'; triggerAt: number; hits: number;
  flow: number | null; blow: number | null; move4h: number | null; vol: number | null; move15: number | null; iv: number | null;
  status: 'open' | 'closing' | 'closed' | 'skipped'; skipWhy: string | null; symbol: string | null; strike: number | null; delta: number | null; lots: number | null;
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
  for (const sym of new Set(r.filter((x) => x.status === 'open' || x.status === 'closing').map((x) => String(x.symbol)))) {
    now.set(sym, await one<{ ask: number | null; spot: number | null }>('SELECT ask, spot FROM option_quotes_10s WHERE symbol = $1 ORDER BY at DESC LIMIT 1', [sym]));
  }
  return r.map((x) => {
    const entry = n(x.entry), lots = n(x.lots), low = n(x.low), liq = n(x.liq), open = x.status === 'open' || x.status === 'closing';
    const q = open ? now.get(String(x.symbol)) ?? null : null;
    return {
      id: Number(x.id), mode: x.mode === 'live' ? 'live' as const : 'paper' as const, tradeId: t(x.trade_id), account: n(x.broker_account_id), ruleNo: Number(x.rule_no ?? 0), burst: x.burst_side as 'CE' | 'PE', side: x.side as 'CE' | 'PE',
      triggerAt: Number(x.trigger_at), hits: Number(x.hits), flow: n(x.flow), blow: n(x.blow), move4h: n(x.move4h), vol: n(x.vol), move15: n(x.move15), iv: n(x.iv),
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
  const made = xs.filter((x) => x.status !== 'skipped'), done = xs.filter((x) => x.status === 'closed'), open = xs.filter((x) => x.status === 'open' || x.status === 'closing');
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
