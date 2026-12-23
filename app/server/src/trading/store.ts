import { createHash } from 'node:crypto';
import type { TradeRecord, TradeStore } from './engine.js';
import type { MtmSample } from './pnl-history.js';
import { migrate, moveToPublic, type Migration } from '../db/migrate.js';
import { query, rows, tx } from '../db/pool.js';
import { tradeCharges } from './charges.js';
import { isLong, recompute, realisedBreakdownSinceOf } from './machine.js';
import type { TradeEvent, TradeState } from './types.js';
import type { SessionHit } from './session-loss.js';

/**
 * The trade journal.
 *
 * Two tables and one rule: events are appended and never edited, and the state
 * row is a cache of replaying them. Market data is disposable and lives in the
 * `market` schema; an order history is not, so it has the `trading` schema.
 *
 * The journal is what makes a restart safe. The process can die between the
 * fill and the stop going on, and what comes back knows a position exists
 * before it talks to the exchange at all.
 */

/** Every phase a trade is still open in: every phase but `flat` and `aborted` (types.ts). */
export const OPEN_PHASES = "('precheck','entry_pending','entry_unknown','position_open','unprotected','protected','exit_pending')";

/**
 * The journal's schema, as migrations.
 *
 * The `trading` schema and its `settings` table are `db/settings.ts`'s; this
 * list assumes they exist, which the boot order guarantees and `open()` checks.
 * `trading-003` is the shape the tables had when the desk moved to PostgreSQL;
 * anything that changes it afterwards is a new entry -- never an edit to this
 * one, which has already run on every database that exists.
 */
const MIGRATIONS: Migration[] = [
  {
    id: 'trading-003-trades',
    up: `
      CREATE TABLE IF NOT EXISTS trading.trades (
        trade_id   TEXT    PRIMARY KEY,
        symbol     TEXT    NOT NULL,
        phase      TEXT    NOT NULL,
        position   INTEGER NOT NULL,
        plan       JSONB   NOT NULL,
        state      JSONB   NOT NULL,
        updated_at BIGINT  NOT NULL
      );
      CREATE TABLE IF NOT EXISTS trading.trade_events (
        id       BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        trade_id TEXT    NOT NULL REFERENCES trading.trades (trade_id) ON DELETE CASCADE,
        seq      INTEGER NOT NULL,
        at       BIGINT  NOT NULL,
        kind     TEXT    NOT NULL,
        event    JSONB   NOT NULL,
        UNIQUE (trade_id, seq)
      );
      CREATE INDEX IF NOT EXISTS trades_by_phase      ON trading.trades (phase);
      -- The orders screen filters on when a trade last changed.
      CREATE INDEX IF NOT EXISTS trades_by_updated_at ON trading.trades (updated_at DESC);
    `,
  },
  {
    /*
     * The day's P&L, once a minute, so the day can be drawn as a line.
     *
     * In the journal's schema rather than in `market` because it is about
     * money that was made and lost, and clearing a market table should not
     * take a month of P&L lines with it. Pruned at ninety days.
     */
    id: 'trading-004-mtm-samples',
    up: `
      CREATE TABLE IF NOT EXISTS trading.mtm_samples (
        at         BIGINT           PRIMARY KEY,
        day        TEXT             NOT NULL,
        realised   DOUBLE PRECISION NOT NULL,
        unrealised DOUBLE PRECISION NOT NULL,
        charges    DOUBLE PRECISION NOT NULL,
        net        DOUBLE PRECISION NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mtm_samples_by_day ON trading.mtm_samples (day, at);
    `,
  },  {
    /*
     * Every table in one schema, public, on the owner's request (19 Sep 2026):
     * one list in a console instead of seven. Names carry their area as a
     * prefix where a bare name would be ambiguous in one namespace.
     */
    id: 'trading-006-journal-to-public',
    up: moveToPublic([
      ['trading.trades', 'trades'],
      ['trading.trade_events', 'trade_events'],
      ['trading.mtm_samples', 'mtm_samples'],
    ], ['trading']),
  },
  {
    /*
     * Which broker account a trade was placed as, and a P&L reading taken as (owner, 5 Oct 2026: orders,
     * positions and P&L by account). Stamped once, when the row is first written; never changed after.
     *
     * Everything already in the journal was traded on the one account the desk had -- the one imported from
     * `.env` -- so it is given that account's id here, where there is one. No foreign key: the journal is
     * migrated on its own in places the accounts table is not (a test's store), and an account with history
     * is never removed (http/routes/accounts.routes.ts), which is the property a key would have held.
     */
    id: 'trading-007-broker-account',
    up: async (c) => {
      await c.query(`
        ALTER TABLE trades      ADD COLUMN IF NOT EXISTS broker_account_id BIGINT;
        ALTER TABLE mtm_samples ADD COLUMN IF NOT EXISTS broker_account_id BIGINT;
        CREATE INDEX IF NOT EXISTS trades_by_account ON trades (broker_account_id, updated_at DESC);
      `);
      const accounts = await c.query<{ there: string | null }>("SELECT to_regclass('public.broker_accounts')::text AS there");
      if (!accounts.rows[0]?.there) return;
      await c.query(`
        WITH first AS (SELECT id FROM broker_accounts ORDER BY is_default DESC, id LIMIT 1)
        UPDATE trades SET broker_account_id = (SELECT id FROM first) WHERE broker_account_id IS NULL;
      `);
      await c.query(`
        WITH first AS (SELECT id FROM broker_accounts ORDER BY is_default DESC, id LIMIT 1)
        UPDATE mtm_samples SET broker_account_id = (SELECT id FROM first) WHERE broker_account_id IS NULL;
      `);
    },
  },
  {
    /*
     * Every active account trades at once (owner, 5 Oct 2026), so each takes its own reading of the day -- and
     * two readings can fall in the same millisecond. The line's key was the moment alone; it is the moment and
     * the account. The old key is found by what it is, not by a name that has moved with the table.
     */
    id: 'trading-008-mtm-by-account',
    up: async (c) => {
      const pk = await c.query<{ conname: string }>(
        "SELECT conname FROM pg_constraint WHERE conrelid = 'public.mtm_samples'::regclass AND contype = 'p'");
      for (const r of pk.rows) await c.query(`ALTER TABLE mtm_samples DROP CONSTRAINT "${r.conname}"`);
      await c.query('CREATE UNIQUE INDEX IF NOT EXISTS mtm_samples_at_account ON mtm_samples (at, COALESCE(broker_account_id, 0));');
    },
  },
  {
    /*
     * Each time an account's session loss limit squared it off (4 Nov 2026, session-loss.ts): which session, its limit
     * and what it had lost, and how the square-off went -- for the card that shows them and for the review.
     */
    id: 'trading-009-session-loss-hits',
    up: `
      CREATE TABLE IF NOT EXISTS session_loss_hits (
        id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        broker_account_id BIGINT,
        day               TEXT             NOT NULL,
        session_from      TEXT             NOT NULL,
        session_to        TEXT             NOT NULL,
        limit_inr         DOUBLE PRECISION NOT NULL,
        loss_inr          DOUBLE PRECISION NOT NULL,
        at                BIGINT           NOT NULL,
        closed            INTEGER          NOT NULL,
        cancelled         INTEGER          NOT NULL,
        failed            INTEGER          NOT NULL,
        detail            TEXT             NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS session_loss_hits_by_account ON session_loss_hits (broker_account_id, at DESC);
    `,
  },
  {
    /*
     * The day's net without its buys, beside the net (16 Dec 2026, owner: "session loss limit la not include buy trades"):
     * the session loss limit counts the sales only, and a restart in a session reads its start off this line. Null on
     * the samples before it: those read the net, which held no buys before the burst buys began (15 Dec 2026).
     */
    id: 'trading-010-mtm-sales-net',
    up: 'ALTER TABLE mtm_samples ADD COLUMN IF NOT EXISTS sales_net DOUBLE PRECISION;',
  },
  {
    /*
     * The open trades of one account, newest first (23 Dec 2026, speed audit): what every engine reads several times a
     * second. The phase index found the ~1,300 open rows of every account and threw three in four away; this one holds
     * the open rows only, by account, in the order they are read. Small: a trade leaves it when it closes.
     */
    id: 'trading-011-open-by-account',
    up: `CREATE INDEX IF NOT EXISTS trades_open_by_account ON trades (broker_account_id, updated_at DESC) WHERE phase IN ${OPEN_PHASES};`,
  },
];

/** How long a day's line is kept. */
export const MTM_KEEP_DAYS = 90;

type Row = { trade_id: string; plan: TradeRecord['plan']; state: TradeState };

/** A trade row as text, with its version: what `open` keeps. */
type TextRow = { trade_id: string; plan: string; state: string; x: string };

/** The versions of a read's rows, as the database writes them in `open`: md5 of `id:xmin`, by id in byte order. */
function versionOf(found: readonly TextRow[]): string {
  if (!found.length) return '';
  const ids = found.map((r) => `${r.trade_id}:${r.x}`).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash('md5').update(ids.join(',')).digest('hex');
}

/** Text rows to records, exactly as `PgTradeStore.query` builds them from parsed rows: new objects on every call. */
function built(found: readonly TextRow[], events: readonly { trade_id: string; event: string }[]): TradeRecord[] {
  const byTrade = new Map<string, TradeEvent[]>();
  for (const e of events) {
    const list = byTrade.get(e.trade_id);
    const ev = JSON.parse(e.event) as TradeEvent;
    if (list) list.push(ev); else byTrade.set(e.trade_id, [ev]);
  }
  return found.map((r) => ({
    state: recompute(JSON.parse(r.state) as TradeState),
    plan: JSON.parse(r.plan) as TradeRecord['plan'],
    events: byTrade.get(r.trade_id) ?? [],
  }));
}

export class PgTradeStore implements TradeStore {
  /** Ids applied when the store was opened. For the health endpoint. */
  applied: string[] = [];

  /**
   * The broker account whose trades this store is, or null for every trade (a desk with no account).
   *
   * Every active account has a trading engine of its own (trading/service.ts), and each engine is handed the
   * journal through a store that can see, and write, only its own account's trades. That is the wall between
   * them: an engine that could read another account's open trade would ask its own exchange about a position
   * that is not there, find nothing, and write the trade down as closed. So the wall is here, in every read
   * the engine makes, and not in the engine remembering to look.
   */
  private scope: number | null = null;

  /** The same journal, seen as one broker account. */
  scoped(accountId: number): PgTradeStore {
    if (!Number.isInteger(accountId) || accountId <= 0) throw new Error(`not a broker account id: ${accountId}`);
    const view = new PgTradeStore();
    view.applied = this.applied;
    view.scope = accountId;
    return view;
  }
  /** ` AND broker_account_id = <scope>`, or nothing when this store is every account's. The id is a checked integer. */
  private get mine(): string { return this.scope === null ? '' : ` AND broker_account_id = ${this.scope}`; }

  /** The journal, migrated. Everything else assumes this has been awaited once. */
  static async open(): Promise<PgTradeStore> {
    const store = new PgTradeStore();
    store.applied = await migrate(MIGRATIONS);
    return store;
  }

  /**
   * The row and every event not yet written, in one transaction.
   *
   * Only what is new. An event already written is never rewritten, which is
   * what lets the journal be trusted as an audit trail; `UNIQUE (trade_id, seq)`
   * makes a double write impossible rather than merely unlikely.
   */
  async save(rec: TradeRecord): Promise<void> {
    try {
      await this.write(rec);
    } finally {
      // After the write, whether or not it held: anything read before this is no longer known to be current.
      this.writes++;
    }
  }

  /** How many times the journal has been written by this process: what a held answer is held against. */
  private writes = 0;
  private realisedHeld: { fromMs: number; accountId: number | null; writes: number; value: { realisedUsd: number; profitUsd: number; lossUsd: number } } | null = null;

  private async write(rec: TradeRecord): Promise<void> {
    const { state } = rec;
    // An account's store writes that account's trades and no other's. A plan that names another account is refused.
    if (this.scope !== null && rec.plan.accountId != null && rec.plan.accountId !== this.scope) {
      throw new Error(`trade ${state.tradeId} belongs to account ${rec.plan.accountId}, not ${this.scope}: not written`);
    }
    await tx(async (c) => {
      /*
       * A plan with no account id is a trade from before 5 Oct 2026: its account is the row's own
       * `broker_account_id` (back-filled by trading-007), not the plan. It was refused here for that -- every
       * event of the open trades placed before the change, their targets and closes included (5 Oct 2026,
       * 13:43: "belongs to account none, not 1"). Now the row decides: this account's, or not yet written.
       */
      if (this.scope !== null && rec.plan.accountId == null) {
        const row = await c.query<{ broker_account_id: string | null }>('SELECT broker_account_id FROM trades WHERE trade_id = $1', [state.tradeId]);
        const owner = row.rows[0]?.broker_account_id;
        if (owner != null && Number(owner) !== this.scope) {
          throw new Error(`trade ${state.tradeId} belongs to account ${owner}, not ${this.scope}: not written`);
        }
      }
      await c.query(
        // broker_account_id is written with the row and left alone after: a trade does not change accounts.
        `INSERT INTO trades (trade_id, symbol, phase, position, plan, state, updated_at, broker_account_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (trade_id) DO UPDATE SET
           phase = EXCLUDED.phase, position = EXCLUDED.position,
           -- The plan changes: a stop moved, a target moved, an entry that fell
           -- back. Leaving it out of the update meant it was written once on
           -- insert and never again, so every later change was lost on the next
           -- read -- the exits moved on the exchange and reverted on the screen.
           plan = EXCLUDED.plan,
           state = EXCLUDED.state, updated_at = EXCLUDED.updated_at`,
        [state.tradeId, state.symbol, state.phase, state.position, JSON.stringify(rec.plan), JSON.stringify(state), state.updatedAt,
          rec.plan.accountId ?? this.scope],
      );
      const written = await c.query<{ n: number }>('SELECT COUNT(*) AS n FROM trade_events WHERE trade_id = $1', [state.tradeId]);
      for (let i = written.rows[0]!.n; i < rec.events.length; i++) {
        const e = rec.events[i]!;
        await c.query(
          `INSERT INTO trade_events (trade_id, seq, at, kind, event) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (trade_id, seq) DO NOTHING`,
          [state.tradeId, i, e.at, e.t, JSON.stringify(e)],
        );
      }
    });
  }

  async get(tradeId: string): Promise<TradeRecord | null> {
    const found = await this.query(`SELECT trade_id, plan, state FROM trades WHERE trade_id = $1${this.mine}`, [tradeId]);
    return found[0] ?? null;
  }

  all(): Promise<TradeRecord[]> {
    return this.query(`SELECT trade_id, plan, state FROM trades WHERE true${this.mine} ORDER BY updated_at DESC`);
  }

  /**
   * The open trades, newest first.
   *
   * Read several times a second by every engine, and each read was every open trade's plan, state and journal: ~330
   * trades, ~570 KB and 35 ms an account on 23 Dec 2026, mostly unchanged since the read before. So the last read is
   * kept, with the version of every row it read (Postgres's `xmin`, new on every write of a row, by any process), and
   * each read first asks only for those versions. The same rows at the same versions: the kept read is answered, parsed
   * afresh from its text -- each caller gets objects of its own to change, as a read from the database gives. Any row
   * written, opened or closed since, by this process or another: read in full, as before.
   *
   * A trade's journal is written in the same transaction as its row (`write`), so a new event is a new row version too.
   */
  async open(): Promise<TradeRecord[]> {
    const held = this.openHeld;
    if (held) {
      const now = await rows<{ v: string | null }>(
        `SELECT md5(string_agg(trade_id || ':' || xmin::text, ',' ORDER BY trade_id COLLATE "C")) AS v
           FROM trades WHERE phase IN ${OPEN_PHASES}${this.mine}`);
      if ((now[0]?.v ?? '') === held.v) return built(held.rows, held.events);
    }
    const found = await rows<TextRow>(
      `SELECT trade_id, plan::text AS plan, state::text AS state, xmin::text AS x FROM trades
        WHERE phase IN ${OPEN_PHASES}${this.mine} ORDER BY updated_at DESC`);
    const events = found.length ? await rows<{ trade_id: string; event: string }>(
      'SELECT trade_id, event::text AS event FROM trade_events WHERE trade_id = ANY($1) ORDER BY trade_id, seq',
      [found.map((r) => r.trade_id)],
    ) : [];
    this.openHeld = { v: versionOf(found), rows: found, events };
    return built(found, events);
  }

  /** The last full read of the open trades, as text, and the versions of the rows it read (`open`). */
  private openHeld: { v: string; rows: TextRow[]; events: { trade_id: string; event: string }[] } | null = null;

  /** Newest first, for the screen. */
  recent(limit = 50): Promise<TradeRecord[]> {
    return this.query(`SELECT trade_id, plan, state FROM trades WHERE true${this.mine} ORDER BY updated_at DESC LIMIT $1`, [limit]);
  }

  /**
   * Every trade touched inside a window, newest first.
   *
   * Filtered on `updated_at` rather than on when it was opened, because a trade
   * opened last night and closed this morning is one you did today -- and it is
   * the closing that a day's list is about.
   */
  /**
   * The broker account each trade was placed as, off its row. A trade from before accounts has it there
   * (back-filled by trading-007) and not in its plan, so a screen showing several accounts' trades together
   * reads it here. One query; a trade with none is left out.
   */
  async accountsOf(tradeIds: readonly string[]): Promise<Map<string, number>> {
    if (tradeIds.length === 0) return new Map();
    const found = await rows<{ trade_id: string; broker_account_id: string | null }>(
      'SELECT trade_id, broker_account_id FROM trades WHERE trade_id = ANY($1)', [tradeIds]);
    return new Map(found.filter((r) => r.broker_account_id !== null).map((r) => [r.trade_id, Number(r.broker_account_id)] as const));
  }

  between(fromMs: number, toMs: number, limit = 500, accountId: number | null = null, opts: { events?: boolean } = {}): Promise<TradeRecord[]> {
    // `accountId`: only the trades placed as that broker account; null, every trade.
    return this.query(
      `SELECT trade_id, plan, state FROM trades
        WHERE updated_at >= $1 AND updated_at < $2 AND ($4::bigint IS NULL OR broker_account_id = $4)
        ORDER BY updated_at DESC LIMIT $3`,
      // An account's store reads its own, whatever it is asked.
      [fromMs, toMs, limit, this.scope ?? accountId],
      opts.events ?? true,
    );
  }

  /** How many trades the journal holds for one broker account: an account with any is kept, not removed. */
  async countFor(accountId: number): Promise<number> {
    return Number((await rows<{ n: string }>('SELECT count(*) AS n FROM trades WHERE broker_account_id = $1', [accountId]))[0]?.n ?? 0);
  }

  async events(tradeId: string): Promise<TradeEvent[]> {
    return (await rows<{ event: TradeEvent }>('SELECT event FROM trade_events WHERE trade_id = $1 ORDER BY seq', [tradeId]))
      .map((r) => r.event);
  }

  /**
   * Realised P&L booked today, in USD. Feeds the daily loss gate.
   *
   * Recomputed from the fills rather than summed from the stored field, for the
   * same reason hydrate does: a row written under a wrong calculation would
   * otherwise keep feeding the gate a wrong number.
   */
  /** Booked from `fromMs` on: breakdown of profit, loss and net realised P&L in USD. */
  async realisedBreakdownSince(fromMs: number, accountId: number | null = null): Promise<{ realisedUsd: number; profitUsd: number; lossUsd: number }> {
    // `accountId`: only what was booked on that broker account; null, every account's (a desk with none).
    /*
     * Held until the journal is next written. The status is refreshed every
     * second and the day's figures with it; on 4 Oct 2026 that was every
     * trade of the day -- 124 of them, 84 kB of state -- read and added up again
     * each second, and more with every signal taken. Booked P&L only moves
     * when a trade is saved, and every save goes through `save` above.
     */
    const held = this.realisedHeld;
    if (held && held.fromMs === fromMs && held.accountId === accountId && held.writes === this.writes) return { ...held.value };
    const writes = this.writes;
    const value = await this.realisedRead(fromMs, this.scope ?? accountId);
    this.realisedHeld = { fromMs, accountId, writes, value };
    return { ...value };
  }

  /**
   * The state of every trade touched from `fromMs` on, held until the journal is next written.
   *
   * One read behind both of the day's sums -- what was booked, and what Delta charged. The charges were not held:
   * they came from `between`, which reads each trade's plan and every one of its events as well, and they were
   * asked for with every status -- once a second for each desk and each screen's stream. On 13 Oct 2026 that was
   * 324 trades and 2,000 events read and parsed twice a second: 706,000 rows in two and a half minutes, and the
   * largest single thing the process did. A day's trades only change when one is saved.
   */
  private async statesSince(fromMs: number, accountId: number | null): Promise<readonly TradeState[]> {
    const held = this.dayHeld;
    if (held && held.fromMs === fromMs && held.accountId === accountId && held.writes === this.writes) return held.states;
    const writes = this.writes;
    const found = await rows<{ state: TradeState }>(
      'SELECT state FROM trades WHERE updated_at >= $1 AND ($2::bigint IS NULL OR broker_account_id = $2)', [fromMs, accountId]);
    const states = found.map((r) => r.state);
    this.dayHeld = { fromMs, accountId, writes, states };
    return states;
  }
  private dayHeld: { fromMs: number; accountId: number | null; writes: number; states: readonly TradeState[] } | null = null;

  /**
   * Delta's charges on every fill from `fromMs` on, in USD, at `spot` -- the day's fees, for "Net today".
   *
   * Every trade of the day, where `between` stopped at its newest 500: a day of more trades than that would have
   * shown less than it paid.
   */
  async chargesSince(fromMs: number, accountId: number | null, spot: number | null): Promise<number> {
    const states = await this.statesSince(fromMs, this.scope ?? accountId);
    let usd = 0;
    for (const s of states) usd += tradeCharges(s, { spot, since: fromMs }).totalUsd;
    return usd;
  }

  /**
   * The day's buys alone (bought to open -- the burst buys, `isLong`) from `fromMs` on: booked and Delta's charges, in
   * USD, off the same held states as the day's sums. Taken off them, what is left is the sales' own day: what the
   * session loss limit counts (16 Dec 2026).
   */
  async buysSince(fromMs: number, accountId: number | null, spot: number | null): Promise<{ realisedUsd: number; chargesUsd: number; n: number }> {
    const states = await this.statesSince(fromMs, this.scope ?? accountId);
    let realisedUsd = 0, chargesUsd = 0, n = 0;
    for (const s of states) {
      if (!isLong(s)) continue;
      n++;
      realisedUsd += realisedBreakdownSinceOf(s, fromMs).realisedUsd;
      chargesUsd += tradeCharges(s, { spot, since: fromMs }).totalUsd;
    }
    return { realisedUsd, chargesUsd, n };
  }

  private async realisedRead(fromMs: number, accountId: number | null): Promise<{ realisedUsd: number; profitUsd: number; lossUsd: number }> {
    const found = (await this.statesSince(fromMs, accountId)).map((state) => ({ state }));
    return found.reduce(
      (acc, r) => {
        const b = realisedBreakdownSinceOf(r.state, fromMs);
        return {
          realisedUsd: acc.realisedUsd + b.realisedUsd,
          profitUsd: acc.profitUsd + b.profitUsd,
          lossUsd: acc.lossUsd + b.lossUsd,
        };
      },
      { realisedUsd: 0, profitUsd: 0, lossUsd: 0 },
    );
  }

  /** Booked from `fromMs` on: only the exit fills since then (`realisedSinceOf`); a trade with one was updated since. */
  async realisedSince(fromMs: number, accountId: number | null = null): Promise<number> {
    const b = await this.realisedBreakdownSince(fromMs, accountId);
    return b.realisedUsd;
  }

  /** One reading of the day. Ignored if a reading already sits at that millisecond. */
  async sampleMtm(m: MtmSample, accountId: number | null = null): Promise<void> {
    await query(
      `INSERT INTO mtm_samples (at, day, realised, unrealised, charges, net, broker_account_id, sales_net)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
      [m.at, m.day, m.realisedUsd, m.unrealisedUsd, m.chargesUsd, m.netUsd, this.scope ?? accountId, m.salesNetUsd ?? null],
    );
  }

  /**
   * The day's net as the line had it at or before `atMs` (the last reading then), in USD; null with none that day yet.
   * `salesOnly`: without the day's buys (`sales_net`, 16 Dec 2026) -- the session loss limit's own figure; a sample from
   * before that column reads its net.
   */
  async mtmNetAt(day: string, atMs: number, accountId: number | null = null, salesOnly = false): Promise<number | null> {
    const found = await rows<{ net: number }>(
      `SELECT ${salesOnly ? 'COALESCE(sales_net, net)' : 'net'} AS net FROM mtm_samples
        WHERE day = $1 AND at <= $2 AND ($3::bigint IS NULL OR broker_account_id = $3)
        ORDER BY at DESC LIMIT 1`,
      [day, atMs, accountId ?? this.scope],
    );
    return found[0]?.net ?? null;
  }

  /** A session loss limit's square-off, written down (session-loss.ts). */
  async addSessionLossHit(h: SessionHit, accountId: number | null = null): Promise<void> {
    await query(
      `INSERT INTO session_loss_hits (broker_account_id, day, session_from, session_to, limit_inr, loss_inr, at, closed, cancelled, failed, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [this.scope ?? accountId, h.day, h.from, h.to, h.limitInr, h.lossInr, h.at, h.closed, h.cancelled, h.failed, h.detail],
    );
  }

  /**
   * The contracts an account's last signal trades were filled with, on average -- the lots its strategies trade, in the
   * unit margin is priced by; 1 with none yet (session-loss.ts's margin model). A trade not filled is not counted.
   */
  /**
   * The lots the account's enabled signal strategies are set to, on average; null with none (7 Nov 2026). What the session
   * limit prices a position by: a move from 1 lot to 2 counts from its first morning, not after 100 trades at 2.
   */
  async configuredLots(accountId: number | null = null): Promise<number | null> {
    const r = await rows<{ avg: number | null }>(
      `SELECT avg((config->>'lots')::float) AS avg FROM strategies
        WHERE enabled AND config->>'trigger' = 'signal' AND (config->>'lots')::float > 0 AND ($1::bigint IS NULL OR broker_account_id = $1)`,
      [accountId ?? this.scope],
    );
    const a = Number(r[0]?.avg);
    return Number.isFinite(a) && a > 0 ? a : null;
  }

  async recentAvgLots(accountId: number | null = null, last = 100): Promise<number> {
    const r = await rows<{ avg: number | null }>(
      `SELECT avg(n) AS avg FROM (SELECT abs((state->>'entrySize')::float) AS n FROM trades
        WHERE plan ? 'signal' AND (state->>'entrySize')::float <> 0 AND ($1::bigint IS NULL OR broker_account_id = $1)
        ORDER BY updated_at DESC LIMIT $2) t`,
      [accountId ?? this.scope, last],
    );
    const a = Number(r[0]?.avg);
    return Number.isFinite(a) && a > 0 ? a : 1;
  }

  /** An account's square-offs by its session loss limit on one IST day, oldest first. */
  async sessionLossHitsOn(day: string, accountId: number | null = null): Promise<SessionHit[]> {
    return (await this.sessionLossHits(accountId, 50)).filter((h) => h.day === day).reverse();
  }

  /** An account's last square-offs by its session loss limit, newest first. */
  async sessionLossHits(accountId: number | null = null, limit = 20): Promise<SessionHit[]> {
    const found = await rows<{ day: string; session_from: string; session_to: string; limit_inr: number; loss_inr: number; at: string; closed: number; cancelled: number; failed: number; detail: string }>(
      `SELECT day, session_from, session_to, limit_inr, loss_inr, at, closed, cancelled, failed, detail FROM session_loss_hits
        WHERE ($1::bigint IS NULL OR broker_account_id = $1) ORDER BY at DESC LIMIT $2`,
      [accountId ?? this.scope, limit],
    );
    return found.map((r) => ({
      day: r.day, from: r.session_from, to: r.session_to, limitInr: r.limit_inr, lossInr: r.loss_inr, at: Number(r.at),
      closed: r.closed, cancelled: r.cancelled, failed: r.failed, detail: r.detail,
    }));
  }

  /** The day's line, oldest first. */
  async mtmSamples(day: string, accountId: number | null = null): Promise<MtmSample[]> {
    const found = await rows<{ at: number; day: string; realised: number; unrealised: number; charges: number; net: number }>(
      `SELECT at, day, realised, unrealised, charges, net FROM mtm_samples
        WHERE day = $1 AND ($2::bigint IS NULL OR broker_account_id = $2) ORDER BY at`,
      [day, accountId ?? this.scope],
    );
    return found.map((r) => ({
      at: r.at, day: r.day, realisedUsd: r.realised, unrealisedUsd: r.unrealised, chargesUsd: r.charges, netUsd: r.net,
    }));
  }

  /** The day's line of each account apart, oldest first -- for `combineMtm` to add up. */
  async mtmSamplesEach(day: string): Promise<MtmSample[][]> {
    const found = await rows<{ acct: number; at: number; day: string; realised: number; unrealised: number; charges: number; net: number }>(
      `SELECT COALESCE(broker_account_id, 0) AS acct, at, day, realised, unrealised, charges, net FROM mtm_samples
        WHERE day = $1 AND ($2::bigint IS NULL OR broker_account_id = $2) ORDER BY acct, at`,
      [day, this.scope ?? null],
    );
    const each = new Map<number, MtmSample[]>();
    for (const r of found) {
      const line = each.get(Number(r.acct)) ?? [];
      line.push({ at: r.at, day: r.day, realisedUsd: r.realised, unrealisedUsd: r.unrealised, chargesUsd: r.charges, netUsd: r.net });
      each.set(Number(r.acct), line);
    }
    return [...each.values()];
  }

  /** The days that have a line at all, newest first. */
  async mtmDays(limit = 120, accountId: number | null = null): Promise<string[]> {
    return (await rows<{ day: string }>(
      'SELECT DISTINCT day FROM mtm_samples WHERE ($2::bigint IS NULL OR broker_account_id = $2) ORDER BY day DESC LIMIT $1',
      [limit, accountId ?? this.scope],
    )).map((r) => r.day);
  }

  /** Drop lines older than `keepDays`. Returns how many readings went. */
  async pruneMtm(nowMs: number, keepDays = MTM_KEEP_DAYS): Promise<number> {
    const r = await query('DELETE FROM mtm_samples WHERE at < $1', [nowMs - keepDays * 86_400_000]);
    return r.rowCount ?? 0;
  }

  /**
   * Rows to records, with every trade's events fetched in one query rather than one per trade -- or, `events`
   * false, none: the P&L reports read the state and the plan alone, and the journal was more than half of a
   * 30-day report's time (10 Oct 2026: 9,215 events, ~120 ms of ~200).
   */
  private async query(sql: string, params: readonly (string | number | null)[] = [], withEvents = true): Promise<TradeRecord[]> {
    const found = await rows<Row>(sql, params);
    if (!found.length) return [];
    const events = withEvents ? await rows<{ trade_id: string; event: TradeEvent }>(
      'SELECT trade_id, event FROM trade_events WHERE trade_id = ANY($1) ORDER BY trade_id, seq',
      [found.map((r) => r.trade_id)],
    ) : [];
    const byTrade = new Map<string, TradeEvent[]>();
    for (const e of events) {
      const list = byTrade.get(e.trade_id);
      if (list) list.push(e.event); else byTrade.set(e.trade_id, [e.event]);
    }
    // The stored figures are a cache of the fills. Recomputing on the way out
    // means a corrected calculation fixes history rather than only the future.
    return found.map((r) => ({
      state: recompute(r.state),
      plan: r.plan,
      events: byTrade.get(r.trade_id) ?? [],
    }));
  }
}
