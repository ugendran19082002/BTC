/**
 * Saved strategies and their run journal.
 *
 * The `strategy` schema, in the same database as the trade journal, because a
 * strategy run is a trading fact and splitting the two across databases means
 * a restart can recover one and not the other.
 *
 * The `strategy_runs` table is what stops a strategy entering twice. It is
 * written **before** the orders go out, not after: if the process dies between
 * the write and the fill, the day is marked spent and a human looks at it,
 * which is the safe direction. Marked-and-not-traded loses an opportunity;
 * traded-and-not-marked doubles a position.
 */
import { migrate, moveToPublic, type Migration } from '../db/migrate.js';
import { perpAtMinutes } from '../market/perp-minute.js';
import { one, query, rows, tx, type Param } from '../db/pool.js';
import { DEFAULT_CONFIG, type MethodUpdate, type MethodUpdateSource, type Strategy, type StrategyConfig, type StrategyGroup, type StrategyRun } from './types.js';

/**
 * Settings a strategy no longer has (retired 22 Sep 2026): the safety gate,
 * doubling, the sell-score bar, the sudden-move limit, adding to the other leg
 * and the rebalance. Stripped from every saved config by `strategy-004`, and
 * from anything read back before that has run.
 */
export const RETIRED_KEYS = [
  'probGate', 'doubleWhenOneSided', 'minSellScore', 'maxShockScore', 'addToOpposite', 'rebalance',
] as const;

/** How long the strategy runner may reuse its read of the strategies (`StrategyStore.recent`): writes forget it at once. */
export const STRATEGIES_RECENT_MS = 5_000;

const MIGRATIONS: Migration[] = [
  {
    id: 'strategy-001-tables',
    up: `
      CREATE SCHEMA IF NOT EXISTS strategy;
      CREATE TABLE IF NOT EXISTS strategy.strategies (
        id         TEXT    PRIMARY KEY,
        name       TEXT    NOT NULL,
        enabled    BOOLEAN NOT NULL DEFAULT FALSE,
        config     JSONB   NOT NULL,
        created_at BIGINT  NOT NULL,
        updated_at BIGINT  NOT NULL
      );
      -- What stops a strategy entering twice: written BEFORE the orders go out.
      CREATE TABLE IF NOT EXISTS strategy.runs (
        id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        strategy_id TEXT   NOT NULL,
        run_date    TEXT   NOT NULL,
        status      TEXT   NOT NULL,
        detail      TEXT   NOT NULL,
        at          BIGINT NOT NULL,
        UNIQUE (strategy_id, run_date)
      );
      CREATE INDEX IF NOT EXISTS strategy_runs_by_time ON strategy.runs (at DESC);
      -- Every decision to add to the other leg, including the ones that did not.
      -- One row per piece of a target that was looked at: "contracts" is how many
      -- bought-back contracts the row decided about. Their sum per source trade
      -- is what has been dealt with, so a target that fills 200 and then 3 is two
      -- rows, and a restart re-reads the sum instead of adding the 200 again.
      CREATE TABLE IF NOT EXISTS strategy.adds (
        id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        strategy_id       TEXT    NOT NULL,
        run_date          TEXT    NOT NULL,
        source_trade_id   TEXT    NOT NULL,
        source_side       TEXT    NOT NULL,
        symbol            TEXT,
        contracts         INTEGER NOT NULL,
        status            TEXT    NOT NULL,
        detail            TEXT    NOT NULL,
        added_to_trade_id TEXT,
        at                BIGINT  NOT NULL
      );
      CREATE INDEX IF NOT EXISTS strategy_adds_by_source ON strategy.adds (source_trade_id);
      CREATE INDEX IF NOT EXISTS strategy_adds_by_time   ON strategy.adds (at DESC);
      -- Every rebalance stage, written down before it is acted on.
      -- UNIQUE (strategy_id, run_date, stage) is the rule that a stage can never
      -- fire twice, enforced by the database rather than by a variable.
      CREATE TABLE IF NOT EXISTS strategy.rebalances (
        id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        strategy_id     TEXT    NOT NULL,
        run_date        TEXT    NOT NULL,
        stage           INTEGER NOT NULL,
        up_side         TEXT    NOT NULL,
        down_side       TEXT    NOT NULL,
        up_pct          DOUBLE PRECISION,
        down_pct        DOUBLE PRECISION,
        lots            INTEGER NOT NULL,
        status          TEXT    NOT NULL,
        detail          TEXT    NOT NULL,
        bought_trade_id TEXT,
        sold_trade_id   TEXT,
        at              BIGINT  NOT NULL,
        UNIQUE (strategy_id, run_date, stage)
      );
      CREATE INDEX IF NOT EXISTS strategy_rebalances_by_time ON strategy.rebalances (at DESC);
    `,
  },
  {
    /*
     * The three strategies the research ended on, seeded so the screen is not
     * empty on a fresh desk. Only the one the record favours is armed; the
     * other two are there to be read and compared, not to trade.
     *
     * ON CONFLICT DO NOTHING, so a desk that already has them keeps whatever
     * the person has since changed.
     */
    id: 'strategy-002-seed',
    up: async (c) => {
      const now = Date.now();
      // Shipped: the rows it writes must not change, so the retired keys are
      // still written here and `strategy-004` removes them after.
      const seed = (id: string, name: string, enabled: boolean, cfg: Record<string, unknown>) =>
        c.query(
          `INSERT INTO strategy.strategies (id, name, enabled, config, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $5) ON CONFLICT (id) DO NOTHING`,
          [id, name, enabled, JSON.stringify(cfg), now],
        );
      await seed('baseline', 'Baseline', false, { ...DEFAULT_CONFIG, probGate: null, doubleWhenOneSided: false });
      await seed('locked', 'Locked (95% gate)', false, { ...DEFAULT_CONFIG, probGate: 0.95, doubleWhenOneSided: false });
      await seed('double', 'Double one-sided', true, { ...DEFAULT_CONFIG, probGate: 0.95, doubleWhenOneSided: true });
    },
  },  {
    /*
     * Every table in one schema, public, on the owner's request (19 Sep 2026):
     * one list in a console instead of seven. Names carry their area as a
     * prefix where a bare name would be ambiguous in one namespace.
     */
    id: 'strategy-003-to-public',
    up: moveToPublic([
      ['strategy.strategies', 'strategies'],
      ['strategy.runs', 'strategy_runs'],
      ['strategy.adds', 'strategy_adds'],
      ['strategy.rebalances', 'strategy_rebalances'],
    ], ['strategy']),
  },
  {
    /*
     * The strategy form's Extras retired, on the owner's request (22 Sep 2026):
     * the safety gate, doubling, the sell-score bar, the sudden-move limit,
     * adding to the other leg and the rebalance.
     *
     * Their keys go from every saved config, so a strategy reads back as what
     * it now does. Their history does NOT go: `strategy_adds` and
     * `strategy_rebalances` stay, unread and unwritten, marked as retired. A
     * drop is irreversible and can be its own migration once nobody needs to
     * look back at them -- remove first, delete later.
     */
    id: 'strategy-004-retire-extras',
    up: `
      UPDATE strategies SET config = config - 'probGate' - 'doubleWhenOneSided' - 'minSellScore' - 'maxShockScore' - 'addToOpposite' - 'rebalance';
      DO $$ BEGIN
        IF to_regclass('public.settings') IS NOT NULL THEN
          DELETE FROM settings WHERE key IN ('rebalance_limits', 'rebalance_defaults');
        END IF;
      END $$;
      COMMENT ON TABLE strategy_adds IS 'Retired 22 Sep 2026 with add-to-the-other-leg. History only: nothing reads or writes it.';
      COMMENT ON TABLE strategy_rebalances IS 'Retired 22 Sep 2026 with the rebalance. History only: nothing reads or writes it.';
    `,
  },
  {
    /*
     * "Delete later" is now (23 Sep 2026): the desk keeps no table nothing
     * reads. `strategy-004` retired the two features and deliberately left
     * their tables standing, because a drop is irreversible and belongs in a
     * step of its own that somebody chooses to run. This is that step, and it
     * takes 25 columns of retired history with it.
     *
     * There is no other copy of those rows. `deploy/backup-db.sh` before the
     * deploy that runs this is the whole of the safety net.
     */
    id: 'strategy-005-drop-retired-tables',
    up: `
      DROP TABLE IF EXISTS strategy_adds;
      DROP TABLE IF EXISTS strategy_rebalances;
    `,
  },
  {
    /*
     * Signal strategies (2 Oct 2026): a strategy that trades the desk's entry
     * signals takes many a day, so a day is not its unit -- a signal is. One row
     * per strategy per signal, claimed before anything is sent: the UNIQUE key is
     * what stops a signal seen on two minutes, or by two processes, being traded
     * twice. The status says how it went, in words in `detail`.
     */
    id: 'strategy-006-signal-runs',
    up: `
      CREATE TABLE IF NOT EXISTS strategy_signal_runs (
        id          BIGINT   GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        strategy_id TEXT     NOT NULL,
        signal_key  TEXT     NOT NULL,
        method      TEXT     NOT NULL,
        mode        TEXT     NOT NULL,
        tf          TEXT     NOT NULL,
        dir         SMALLINT NOT NULL,
        status      TEXT     NOT NULL,
        detail      TEXT     NOT NULL DEFAULT '',
        trade_id    TEXT,
        at          BIGINT   NOT NULL,
        UNIQUE (strategy_id, signal_key)
      );
      CREATE INDEX IF NOT EXISTS strategy_signal_runs_by_time ON strategy_signal_runs (at DESC);
    `,
  },
  {
    /*
     * The trend plan's paper log goes (4 Oct 2026). `trend-001` and
     * `trend-002` made `trend_paper` for a breakout plan replayed on 1H / 4H
     * candles every five minutes; no screen read it any more and it has
     * nothing to do with the signal strategies, so the recorder, its route
     * and its module went, and the table with them. Its 31 rows were exported
     * first (cache/reports). On a fresh database, where the `trend-` steps
     * never run, this drops nothing.
     */
    id: 'strategy-007-drop-trend-paper',
    up: 'DROP TABLE IF EXISTS public.trend_paper;',
  },
  {
    /*
     * A strategy belongs to a broker account (owner, 5 Oct 2026). Every strategy the desk already has was made
     * for the one account it had, so each is given that account where there is one; with none, it stays null
     * and runs on whichever account the desk is on, as before. No foreign key, for the reason the journal's
     * column has none (trading/store.ts, trading-007).
     */
    id: 'strategy-008-broker-account',
    up: async (c) => {
      await c.query('ALTER TABLE strategies ADD COLUMN IF NOT EXISTS broker_account_id BIGINT;');
      const accounts = await c.query<{ there: string | null }>("SELECT to_regclass('public.broker_accounts')::text AS there");
      if (!accounts.rows[0]?.there) return;
      await c.query(`
        WITH first AS (SELECT id FROM broker_accounts ORDER BY is_default DESC, id LIMIT 1)
        UPDATE strategies SET broker_account_id = (SELECT id FROM first) WHERE broker_account_id IS NULL;
      `);
    },
  },
  {
    /*
     * Whether a signal strategy sells its option or buys it (owner, 5 Oct 2026: "the existing strategies are
     * saved as SELL"). Every one there was sold -- there was nothing else -- so each is written down as that,
     * in its own config, rather than left to be read as it.
     */
    id: 'strategy-009-signal-action',
    up: `
      UPDATE strategies
         SET config = jsonb_set(config, '{signal,action}', '"sell"')
       WHERE config->>'trigger' = 'signal' AND jsonb_typeof(config->'signal') = 'object' AND NOT (config->'signal' ? 'action');
    `,
  },
  {
    /*
     * Groups of strategies (owner, 10 Oct 2026: "account 1's in one group, account 2's in another"). A group is one
     * account's, its name its own within that account. Every account that has strategies gets a group named after it,
     * holding them all; a strategy with no account stays out of any. Additive only: nothing a strategy is or does
     * changes, and a strategy's group is a nullable column with no foreign key, for the reason the account's has none
     * (strategy-008). Removing a group ungroups its strategies in code (`removeGroup`).
     */
    id: 'strategy-010-groups',
    up: async (c) => {
      await c.query(`
        CREATE TABLE IF NOT EXISTS strategy_groups (
          id                TEXT   PRIMARY KEY,
          name              TEXT   NOT NULL,
          broker_account_id BIGINT,
          created_at        BIGINT NOT NULL,
          updated_at        BIGINT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS strategy_groups_name_per_account ON strategy_groups (COALESCE(broker_account_id, 0), lower(name));
        ALTER TABLE strategies ADD COLUMN IF NOT EXISTS group_id TEXT;
        CREATE INDEX IF NOT EXISTS strategies_by_group ON strategies (group_id);
      `);
      const accounts = await c.query<{ there: string | null }>("SELECT to_regclass('public.broker_accounts')::text AS there");
      const named = Boolean(accounts.rows[0]?.there);
      const now = Date.now();
      const held = await c.query<{ id: string }>('SELECT DISTINCT broker_account_id::text AS id FROM strategies WHERE broker_account_id IS NOT NULL ORDER BY 1');
      for (const { id } of held.rows) {
        const name = named ? (await c.query<{ name: string }>('SELECT name FROM broker_accounts WHERE id = $1', [id])).rows[0]?.name : undefined;
        const gid = `group-${id}`;
        await c.query(
          `INSERT INTO strategy_groups (id, name, broker_account_id, created_at, updated_at) VALUES ($1, $2, $3, $4, $4) ON CONFLICT DO NOTHING`,
          [gid, (name ?? `Account ${id}`).slice(0, 40), id, now],
        );
        await c.query(
          'UPDATE strategies SET group_id = $1 WHERE broker_account_id = $2 AND group_id IS NULL AND EXISTS (SELECT 1 FROM strategy_groups WHERE id = $1)',
          [gid, id],
        );
      }
    },
  },
  {
    /*
     * The order the screens list strategies and groups in, set by hand (owner, 10 Oct 2026: "change the strategy
     * list's display order, user friendly"). A display order and nothing more: the scheduler and the runner read the
     * strategies as before (`all()`, oldest first), so which one takes a signal first does not change. Null is "where
     * it was made": every row starts so, which is the order shown until now; one moved into a group goes to its end.
     */
    id: 'strategy-011-display-order',
    up: `
      ALTER TABLE strategies ADD COLUMN IF NOT EXISTS position INTEGER;
      ALTER TABLE strategy_groups ADD COLUMN IF NOT EXISTS position INTEGER;
    `,
  },
  {
    /*
     * Every change to a signal strategy's methods, kept (owner, 16 Oct 2026: "the daily methods changes, logged,
     * saved in the db, shown in a logs menu and on the phone's More"). A row per change: the desk's daily update
     * (`daily`, with the rule it picked by, the days it looked at and each method's record) or a save from the
     * form that changed the list (`manual`). The lists before and after, and what came and went. A daily update
     * that kept the list (nothing passed, or no record) is a row too, with its note: the day it did nothing is
     * part of the story. The name and account are copied in, so a strategy deleted later still reads.
     */
    id: 'strategy-012-method-updates',
    up: `
      CREATE TABLE IF NOT EXISTS strategy_method_updates (
        id            BIGINT  GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        at            BIGINT  NOT NULL,
        strategy_id   TEXT    NOT NULL,
        strategy_name TEXT    NOT NULL,
        account_id    BIGINT,
        source        TEXT    NOT NULL CHECK (source IN ('daily', 'manual')),
        win_pct       REAL,
        min_trades    INTEGER,
        days          INTEGER,
        from_day      TEXT,
        to_day        TEXT,
        before        JSONB   NOT NULL DEFAULT '[]',
        after         JSONB   NOT NULL DEFAULT '[]',
        added         JSONB   NOT NULL DEFAULT '[]',
        dropped       JSONB   NOT NULL DEFAULT '[]',
        records       JSONB   NOT NULL DEFAULT '[]',
        note          TEXT
      );
      CREATE INDEX IF NOT EXISTS strategy_method_updates_by_time ON strategy_method_updates (at DESC);
      CREATE INDEX IF NOT EXISTS strategy_method_updates_by_strategy ON strategy_method_updates (strategy_id, at DESC);
    `,
  },
  {
    /*
     * Each method change with the time frame its strategy read signals on (owner, 16 Oct 2026: "the report by time
     * frame, its methods in and out, day by day"). Copied in, not looked up: a strategy moved to another time frame
     * later still reads where it was. The rows already written are given their strategy's time frame as it stands.
     */
    id: 'strategy-013-method-updates-tf',
    up: `
      ALTER TABLE strategy_method_updates ADD COLUMN IF NOT EXISTS tf TEXT;
      UPDATE strategy_method_updates u SET tf = CASE
          WHEN s.config->'signal'->>'mode' = 'mtf' THEN 'chain'
          WHEN jsonb_typeof(s.config->'signal'->'tfs') = 'array' AND jsonb_array_length(s.config->'signal'->'tfs') > 0
            THEN (SELECT string_agg(x.v, '+' ORDER BY x.i) FROM jsonb_array_elements_text(s.config->'signal'->'tfs') WITH ORDINALITY AS x(v, i))
          ELSE s.config->'signal'->>'tf'
        END
        FROM strategies s
       WHERE s.id = u.strategy_id AND u.tf IS NULL;
    `,
  },
  {
    /*
     * Each signal strategy's day so far, on its card (17 Oct 2026: "the strategy card -- useful, user-friendly details"):
     * read every five seconds by the screen, so by time, not by a scan of every signal ever written.
     */
    id: 'strategy-014-signal-runs-at',
    up: 'CREATE INDEX IF NOT EXISTS strategy_signal_runs_at ON strategy_signal_runs (at)',
  },
  {
    /*
     * strategy-014's index again, by another name (19 Nov 2026): `strategy_signal_runs_by_time` (strategy-006) is
     * already on `at`, descending, and a b-tree reads either way. On the live desk the planner used that one 3,011
     * times and this one never, while every signal written kept both up to date. 014 stays as shipped; this undoes it.
     * A plain DROP, in the migration's transaction: 4 MB, gone at once, at a deploy (no signal is written then).
     */
    id: 'strategy-015-drop-duplicate-signal-runs-at',
    up: 'DROP INDEX IF EXISTS strategy_signal_runs_at',
  },
  {
    /*
     * The methods' daily update is gone (owner, 19 Dec 2026): its settings leave each strategy, and the days its picks
     * skipped leave the settings. Off on every strategy when it went. The lists of methods are not touched, and neither
     * is `strategy_method_updates`: the changes made by hand are in it too, and the backtest reads both.
     */
    id: 'strategy-016-auto-methods-removed',
    up: `
      UPDATE strategies SET config = config #- '{signal,autoMethods}' WHERE config->'signal' ? 'autoMethods';
      DO $$ BEGIN
        IF to_regclass('settings') IS NOT NULL THEN DELETE FROM settings WHERE key = 'auto_methods_skip_days'; END IF;
      END $$;
    `,
  },
  {
    /*
     * A signal's row found by the trade it placed (23 Dec 2026, speed audit): `noteSignalTrade` writes what became of the
     * trade on its signal's row when it closes, and with no index every close read all ~430,000 rows (85 ms each).
     */
    id: 'strategy-017-signal-runs-by-trade',
    up: 'CREATE INDEX IF NOT EXISTS strategy_signal_runs_by_trade ON strategy_signal_runs (trade_id) WHERE trade_id IS NOT NULL;',
  },
];

/** A config without the settings the desk no longer has. */
function withoutRetired(cfg: StrategyConfig): StrategyConfig {
  const out = { ...cfg } as Record<string, unknown>;
  for (const k of RETIRED_KEYS) delete out[k];
  // The methods' daily update (removed 19 Dec 2026), should a copy saved before it went come back.
  const signal = out.signal as Record<string, unknown> | null | undefined;
  if (signal && 'autoMethods' in signal) { const { autoMethods: _gone, ...rest } = signal; out.signal = rest; }
  return out as StrategyConfig;
}

type StrategyRow = { id: string; name: string; enabled: boolean; config: StrategyConfig; created_at: number; updated_at: number; broker_account_id: string | number | null; group_id?: string | null; position?: number | null };
type GroupRow = { id: string; name: string; broker_account_id: string | number | null; created_at: string | number; updated_at: string | number; position?: number | null };
const groupFrom = (r: GroupRow): StrategyGroup => ({
  id: r.id, name: r.name, accountId: r.broker_account_id === null ? null : Number(r.broker_account_id),
  createdAt: Number(r.created_at), updatedAt: Number(r.updated_at), position: r.position ?? null,
});
type RunRow = { id: number; strategy_id: string; run_date: string; status: StrategyRun['status']; detail: string; at: number };

/** What became of one signal for one signal strategy. */
export type SignalRunStatus = 'claimed' | 'placed' | 'would-place' | 'refused' | 'skipped' | 'failed';
/** A signal strategy's day so far, as its card says it. */
export type SignalDay = { placed: number; wouldPlace: number; skipped: number; refused: number; failed: number; lastAt: number; lastStatus: string | null };
/** Why the last signal not taken was not, by kind (19 Oct 2026, the card): its time and the run's own words. */
export type SignalWhyNot = Partial<Record<'skipped' | 'refused' | 'failed', { at: number; why: string }>>;
export type SignalRun = {
  id: number; strategyId: string; signalKey: string; method: string; mode: string; tf: string; dir: 1 | -1;
  status: SignalRunStatus; detail: string; tradeId: string | null; at: number;
};
type SignalRunRow = {
  id: number; strategy_id: string; signal_key: string; method: string; mode: string; tf: string; dir: number;
  status: SignalRunStatus; detail: string; trade_id: string | null; at: string | number;
};
/**
 * One signal strategy trade, for the Live screen's history.
 *
 *   levels   the signal's own plan on the BTC perp: the entry zone, SL, TGT1-3
 *   perp     what the paper log saw on the perp: waiting, filled, out at the
 *            stop or TGT1, timed out or expired -- the only record a "would
 *            sell" has
 *   option   a real order's option: contract, fill, exit, why it closed, P&L
 */
export type SignalTrade = {
  id: number; strategyId: string; at: number; method: string; mode: string; tf: string; dir: 1 | -1;
  /** placed / would-place are trades; skipped, refused and failed are signals not taken, with the reason in `detail`. */
  status: Exclude<SignalRunStatus, 'claimed'>; detail: string; tradeId: string | null;
  levels: { entryLo: number; entryHi: number; stop: number; tp1: number; tp2: number | null; tp3: number | null } | null;
  perp: { status: string; fillPrice: number | null; filledAt: number | null; exitPrice: number | null; exitAt: number | null } | null;
  option: {
    side: string; strike: number | null; size: number; open: boolean;
    entry: number | null; exit: number | null; pnlUsd: number; exitReason: string | null;
    perpStop: number | null; perpTarget: number | null;
    /** The perp's price when it was entered: the zone fill, or the last trade at the signal. */
    perpEntry: number | null;
    /** `perpEntry` is the perp's price over the minute the option filled: a trade placed before the exact price was kept. */
    perpEntryApprox?: boolean;
    /**
     * The perp's price when it came out: exact when the desk closed it on the perp's own SL or TGT (the
     * price is in its reason), else the perp over the minute of the last exit fill (`perpExitApprox`).
     */
    perpExit: number | null;
    perpExitApprox?: boolean;
    /** The option's own target and stop, as placed (the backstop at Delta); null when off. */
    optionTarget: number | null; optionStop: number | null;
    /**
     * Which exit closed it -- the perp first, then the option (engine.ts `pollInner`):
     *   perp-sl / perp-tgt      the signal's levels on the BTC perp, judged by the desk
     *   option-tgt / option-sl  the option's own target or stop: at Delta, or the desk's stop watch
     *   window-end              the strategy's exit time
     *   swap-cap / swap-every   bought back by a swap: room made at the cap, or swap on every signal (22 Nov 2026)
     *   session                 the session loss limit's square-off (22 Nov 2026)
     *   square-off              "Close all" by hand
     *   manual                  a close by hand
     * Null while open.
     */
    exitBy: ExitBy | null;
    /** When the option filled in, and when it was last bought back (epoch ms). */
    entryAt: number | null; exitAt: number | null;
  } | null;
};
type SignalTradeRow = SignalRunRow & {
  t_reason: string | null;
  t_position: number | null; t_plan: Record<string, any> | null; t_state: Record<string, any> | null;
  p_status: string | null; entry_lo: number | null; entry_hi: number | null; stop: number | null;
  tp1: number | null; tp2: number | null; tp3: number | null;
  fill_price: number | null; filled_at: string | number | null; exit_price: number | null; exit_at: string | number | null;
};
export type ExitBy = 'perp-sl' | 'perp-tgt' | 'option-tgt' | 'option-sl' | 'window-end' | 'swap-cap' | 'swap-every' | 'session' | 'btc-move' | 'square-off' | 'manual';

/** Which exit closed a trade, from the desk's close reason and which order filled the close. */
export function exitByOf(reason: string | null, winner: string | null): ExitBy {
  if (reason && /perp at .*stop/i.test(reason)) return 'perp-sl';
  if (reason && /perp at .*target/i.test(reason)) return 'perp-tgt';
  if (winner === 'take_profit') return 'option-tgt';
  if (winner === 'stop_loss') return 'option-sl';
  if (reason && /^stop/i.test(reason)) return 'option-sl';                // the desk's own option stop watch
  if (reason && /exit time|end of its window/i.test(reason)) return 'window-end';
  // Owner, 22 Nov 2026: "By hand" was showing swaps and square-offs -- each now its own kind. The desk's words: a swap
  // says "bought back at 84% kept to make room at the cap" or "... (swap on every signal)"; the session guard
  // "session limit square off"; "Close all" plain "square off" (and the session guard too, before 22 Nov -- the
  // history route tells those apart by the session hits, `sessionSquareOffs`).
  if (reason && /^bought back at .*make room at the cap/i.test(reason)) return 'swap-cap';
  if (reason && /^bought back at .*swap on every signal/i.test(reason)) return 'swap-every';
  if (reason && /^session limit square off/i.test(reason)) return 'session';
  // The BTC-move exit (22 Nov 2026, trading/move-exit.ts): "btc move exit: BTC +0.84% in 10 min against the 60400 CE, …".
  if (reason && /^btc move exit/i.test(reason)) return 'btc-move';
  if (reason && /^square off$/i.test(reason)) return 'square-off';
  return 'manual';
}

/** The perp's price in the desk's own close reason: "BTC perp at 84590 reached the signal's stop 84600". */
export function perpInReason(reason: string | null): number | null {
  const m = reason ? /perp at ([\d,.]+)/i.exec(reason) : null;
  const p = m ? Number(m[1]!.replace(/,/g, '')) : NaN;
  return Number.isFinite(p) && p > 0 ? p : null;
}

/** The first entry fill and the last exit fill, from a trade's fills. */
function fillTimes(fills: unknown): { entryAt: number | null; exitAt: number | null } {
  const fs = Array.isArray(fills) ? (fills as { role?: string; ts?: number }[]) : [];
  const entries = fs.filter((f) => f.role === 'entry' && Number(f.ts) > 0).map((f) => Number(f.ts));
  const exits = fs.filter((f) => f.role && f.role !== 'entry' && Number(f.ts) > 0).map((f) => Number(f.ts));
  return { entryAt: entries.length ? Math.min(...entries) : null, exitAt: exits.length ? Math.max(...exits) : null };
}
const n = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const signalTradeFrom = (r: SignalTradeRow): SignalTrade => ({
  id: Number(r.id), strategyId: r.strategy_id, at: Number(r.at), method: r.method, mode: r.mode, tf: r.tf,
  dir: Number(r.dir) === 1 ? 1 : -1, status: r.status as SignalTrade['status'], detail: r.detail, tradeId: r.trade_id,
  levels: r.p_status === null ? null : {
    entryLo: Number(r.entry_lo), entryHi: Number(r.entry_hi), stop: Number(r.stop), tp1: Number(r.tp1), tp2: n(r.tp2), tp3: n(r.tp3),
  },
  perp: r.p_status === null ? null : {
    // the paper log's times are epoch seconds; the screen's are ms
    status: r.p_status, fillPrice: n(r.fill_price), filledAt: r.filled_at === null ? null : Number(r.filled_at) * 1_000,
    exitPrice: n(r.exit_price), exitAt: r.exit_at === null ? null : Number(r.exit_at) * 1_000,
  },
  option: !r.t_plan || !r.t_state ? null : {
    side: String(r.t_plan.optionSide), strike: n(r.t_plan.expect?.strike),
    size: Number(r.t_state.entrySize ?? 0), open: Number(r.t_position ?? 0) !== 0,
    entry: n(r.t_state.entryAvgPrice), exit: n(r.t_state.exitAvgPrice), pnlUsd: Number(r.t_state.realisedPnl ?? 0),
    exitReason: r.t_state.exitReason ?? r.t_reason ?? null,
    optionTarget: n(r.t_plan.takeProfitPrice), optionStop: n(r.t_plan.stopPrice),
    exitBy: Number(r.t_position ?? 0) !== 0 || !Number(r.t_state.exitSize ?? 0) ? null : exitByOf(r.t_state.exitReason ?? r.t_reason ?? null, r.t_state.exitWinner ?? null),
    // Exact first: the perp as the option's exit filled; else the price in the desk's close reason.
    perpExit: n(r.t_state.perpExit) ?? perpInReason(r.t_state.exitReason ?? r.t_reason ?? null),
    perpStop: n(r.t_plan.underlying?.stop), perpTarget: n(r.t_plan.underlying?.target), perpEntry: n(r.t_state.perpEntry) ?? n(r.t_plan.underlying?.entry),
    ...fillTimes(r.t_state.fills),
  },
});

const signalRunFrom = (r: SignalRunRow): SignalRun => ({
  id: Number(r.id), strategyId: r.strategy_id, signalKey: r.signal_key, method: r.method, mode: r.mode, tf: r.tf,
  dir: Number(r.dir) === 1 ? 1 : -1, status: r.status, detail: r.detail, tradeId: r.trade_id, at: Number(r.at),
});

const runFrom = (r: RunRow): StrategyRun => ({
  id: r.id, strategyId: r.strategy_id, runDate: r.run_date, status: r.status, detail: r.detail, at: r.at,
});

export class StrategyStore {
  /** Ids applied when the store was opened. For the boot log. */
  applied: string[] = [];

  /** The runner's copy of the strategies (`recent`), as JSON, and when it was read. Null: read them again. */
  private held: { at: number; json: string } | null = null;
  /** Bumped by every write (`changing`): a read that began before a write finished is never kept. */
  private generation = 0;

  private constructor() {}

  /** The store, migrated. */
  static async open(): Promise<StrategyStore> {
    const store = new StrategyStore();
    store.applied = await migrate(MIGRATIONS);
    return store;
  }

  private hydrate = (r: StrategyRow): Strategy => ({
    id: r.id,
    name: r.name,
    enabled: r.enabled,
    // A config written by an older version may lack a field this one reads;
    // the defaults fill it rather than the screen showing undefined.
    config: withoutRetired({ ...DEFAULT_CONFIG, ...r.config }),
    accountId: r.broker_account_id === null || r.broker_account_id === undefined ? null : Number(r.broker_account_id),
    groupId: r.group_id ?? null,
    position: r.position ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });

  async all(): Promise<Strategy[]> {
    return (await rows<StrategyRow>('SELECT * FROM strategies ORDER BY created_at, id')).map(this.hydrate);
  }

  /**
   * The strategies, as `all()` gives them, read again at most every `STRATEGIES_RECENT_MS` (19 Nov 2026): for the
   * strategy runner. It reads them for each signal -- once to pick the accounts, then again at each account's turn --
   * and every 20 s besides: about five reads a second in a busy session, 129,600 between midnight and 7:30 AM that day,
   * the largest share of the database's time (2.3 ms each, the whole table with its configs). The screens keep `all()`.
   *
   * Every write through this store forgets the copy, before and after (`changing`), so a strategy switched off on the
   * screen is off for the very next signal -- the second read in `inTurn` keeps its meaning. Only an edit made outside
   * the desk (SQL by hand) waits, at most `STRATEGIES_RECENT_MS`. Each call gets its own copy: nothing one caller
   * changes reaches another, as with a fresh read. Kept as JSON -- a strategy is plain JSON, its config straight from a
   * jsonb column -- because parsing it again is the cheapest copy: 0.5 ms for the live 32 (236 KB), structuredClone 0.9.
   * Timed by the wall clock, never the runner's (a test's is frozen).
   */
  async recent(): Promise<Strategy[]> {
    const now = Date.now();
    const h = this.held;
    if (h && now >= h.at && now - h.at < STRATEGIES_RECENT_MS) return JSON.parse(h.json) as Strategy[];
    const generation = this.generation;
    const list = await this.all();
    if (generation === this.generation) this.held = { at: now, json: JSON.stringify(list) };
    return list;
  }

  /** A write to the strategies table: the runner's copy is forgotten as it starts and again once it is done (`recent`). */
  private async changing<T>(write: () => Promise<T>): Promise<T> {
    this.held = null; this.generation += 1;
    try {
      return await write();
    } finally {
      this.held = null; this.generation += 1;
    }
  }

  async get(id: string): Promise<Strategy | null> {
    const r = await one<StrategyRow>('SELECT * FROM strategies WHERE id = $1', [id]);
    return r ? this.hydrate(r) : null;
  }

  /**
   * Whether an id is anyone's: a strategy now, or one deleted whose record is still kept -- its runs, its signals, its
   * method updates, its trades (22 Oct 2026: a strategy made under the name of a deleted one took its id, and the
   * deleted one's 30 days of signals and updates read as the new one's). A new strategy never takes an id with a past.
   */
  async idTaken(id: string): Promise<boolean> {
    const r = await one<{ taken: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM strategies WHERE id = $1)
           OR EXISTS (SELECT 1 FROM strategy_signal_runs WHERE strategy_id = $1)
           OR EXISTS (SELECT 1 FROM strategy_runs WHERE strategy_id = $1)
           OR EXISTS (SELECT 1 FROM strategy_method_updates WHERE strategy_id = $1)
           OR EXISTS (SELECT 1 FROM trades WHERE plan->>'strategyId' = $1) AS taken`,
      [id],
    );
    return r?.taken === true;
  }

  /**
   * `accountId`: the broker account a new strategy belongs to. Written when it is made; a saved one keeps its own.
   * `groupId` likewise: the group a new one is made in. A saved one keeps its group -- it is moved by `setGroup`.
   */
  async save(s: { id: string; name: string; enabled: boolean; config: StrategyConfig; accountId?: number | null; groupId?: string | null }): Promise<Strategy> {
    return this.changing(async () => {
      const now = Date.now();
      await query(
        `INSERT INTO strategies (id, name, enabled, config, created_at, updated_at, broker_account_id, group_id)
         VALUES ($1, $2, $3, $4, $5, $5, $6, $7)
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name, enabled = EXCLUDED.enabled,
           config = EXCLUDED.config, updated_at = EXCLUDED.updated_at`,
        [s.id, s.name, s.enabled, JSON.stringify(s.config), now, s.accountId ?? null, s.groupId ?? null],
      );
      return (await this.get(s.id))!;
    });
  }

  // ------------------------------------------------------------ groups (10 Oct 2026)

  async groups(): Promise<StrategyGroup[]> {
    return (await rows<GroupRow>('SELECT * FROM strategy_groups ORDER BY broker_account_id NULLS FIRST, created_at, id')).map(groupFrom);
  }

  async group(id: string): Promise<StrategyGroup | null> {
    const r = await one<GroupRow>('SELECT * FROM strategy_groups WHERE id = $1', [id]);
    return r ? groupFrom(r) : null;
  }

  /** Another group of the same account already has this name (case aside)? `except`: the group being renamed. */
  async groupNameTaken(name: string, accountId: number | null, except: string | null = null): Promise<boolean> {
    const r = await one<{ n: string }>(
      `SELECT count(*) AS n FROM strategy_groups
        WHERE COALESCE(broker_account_id, 0) = COALESCE($2::bigint, 0) AND lower(name) = lower($1) AND ($3::text IS NULL OR id <> $3)`,
      [name.trim(), accountId, except],
    );
    return Number(r?.n ?? 0) > 0;
  }

  /** A new group, or a group renamed: its account is given when it is made and never changes. */
  async saveGroup(g: { id: string; name: string; accountId: number | null }): Promise<StrategyGroup> {
    const now = Date.now();
    await query(
      `INSERT INTO strategy_groups (id, name, broker_account_id, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, updated_at = EXCLUDED.updated_at`,
      [g.id, g.name.trim(), g.accountId, now],
    );
    return (await this.group(g.id))!;
  }

  /** The group goes; its strategies stay, as they are, in no group. One transaction: never a strategy pointing at nothing. */
  async removeGroup(id: string): Promise<number> {
    return this.changing(() => tx(async (c) => {
      const moved = await c.query('UPDATE strategies SET group_id = NULL WHERE group_id = $1', [id]);
      await c.query('DELETE FROM strategy_groups WHERE id = $1', [id]);
      return moved.rowCount ?? 0;
    }));
  }

  /**
   * Copies made into a group -- a new one (`newGroup`, made here) or one that exists -- in one transaction: a copy that
   * cannot be written leaves no group and no copy behind. Each is made as given (switched off, by the caller).
   */
  async copyIn(o: {
    newGroup: { id: string; name: string; accountId: number | null } | null;
    groupId: string; accountId: number | null;
    copies: { id: string; name: string; config: StrategyConfig }[];
  }): Promise<string[]> {
    const now = Date.now();
    await this.changing(() => tx(async (c) => {
      if (o.newGroup) {
        await c.query('INSERT INTO strategy_groups (id, name, broker_account_id, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)',
          [o.newGroup.id, o.newGroup.name.trim(), o.newGroup.accountId, now]);
      }
      for (const x of o.copies) {
        await c.query(
          `INSERT INTO strategies (id, name, enabled, config, created_at, updated_at, broker_account_id, group_id)
           VALUES ($1, $2, false, $3, $4, $4, $5, $6)`,
          [x.id, x.name, JSON.stringify(x.config), now, o.accountId, o.groupId],
        );
      }
    }));
    return o.copies.map((x) => x.id);
  }

  /**
   * Strategies removed together, and with them -- when `groupId` is given -- the group they were in: one transaction,
   * so a group is never left half-emptied. Their runs and trades stay, as for one removed alone (`remove`).
   */
  async removeMany(ids: string[], groupId: string | null = null): Promise<number> {
    return this.changing(() => tx(async (c) => {
      const gone = ids.length ? await c.query('DELETE FROM strategies WHERE id = ANY($1::text[])', [ids]) : { rowCount: 0 };
      if (groupId) {
        await c.query('UPDATE strategies SET group_id = NULL WHERE group_id = $1', [groupId]);
        await c.query('DELETE FROM strategy_groups WHERE id = $1', [groupId]);
      }
      return gone.rowCount ?? 0;
    }));
  }

  /** Several strategies put in one group, at its end, together. The caller has checked they are its account's. */
  async setGroupMany(ids: string[], groupId: string): Promise<number> {
    if (ids.length === 0) return 0;
    const r = await this.changing(() => query('UPDATE strategies SET group_id = $1, position = NULL, updated_at = $2 WHERE id = ANY($3::text[])', [groupId, Date.now(), ids]));
    return r.rowCount ?? 0;
  }

  /**
   * The display order of a group's strategies, or of an account's groups: each given its place in one transaction.
   * The caller has checked the list is the whole of them.
   */
  async setOrder(table: 'strategies' | 'strategy_groups', ids: string[]): Promise<void> {
    const write = () => tx(async (c) => {
      for (const [i, id] of ids.entries()) await c.query(`UPDATE ${table} SET position = $1 WHERE id = $2`, [i, id]);
    });
    await (table === 'strategies' ? this.changing(write) : write());
  }

  /** Put a strategy in a group, or in none -- at its end. Its switch, settings and account are not touched. */
  async setGroup(strategyId: string, groupId: string | null): Promise<Strategy | null> {
    const r = await this.changing(() => query('UPDATE strategies SET group_id = $1, position = NULL, updated_at = $2 WHERE id = $3', [groupId, Date.now(), strategyId]));
    return (r.rowCount ?? 0) > 0 ? this.get(strategyId) : null;
  }

  /** How many strategies belong to one broker account: an account with any is kept, not removed. */
  async countFor(accountId: number): Promise<number> {
    return Number((await one<{ n: string }>('SELECT count(*) AS n FROM strategies WHERE broker_account_id = $1', [accountId]))?.n ?? 0);
  }

  async remove(id: string): Promise<void> {
    // The runs stay. A deleted strategy's history is still what happened, and
    // the orders it placed are in the trade journal under their own ids.
    await this.changing(() => query('DELETE FROM strategies WHERE id = $1', [id]));
  }

  async setEnabled(id: string, on: boolean): Promise<Strategy | null> {
    const r = await this.changing(() => query('UPDATE strategies SET enabled = $1, updated_at = $2 WHERE id = $3', [on, Date.now(), id]));
    return (r.rowCount ?? 0) > 0 ? this.get(id) : null;
  }

  /** The IST day this strategy last ran, or null. What stops a second entry. */
  async lastRunDate(id: string): Promise<string | null> {
    const r = await one<{ run_date: string }>(
      'SELECT run_date FROM strategy_runs WHERE strategy_id = $1 ORDER BY run_date DESC LIMIT 1',
      [id],
    );
    return r?.run_date ?? null;
  }

  /**
   * Claim a day for a strategy.
   *
   * Returns false when the day is already claimed, and the UNIQUE constraint is
   * what makes that true rather than a check-then-write that two callers could
   * both pass. Claim first, trade second.
   */
  async claim(strategyId: string, runDate: string, at = Date.now()): Promise<boolean> {
    const r = await query(
      `INSERT INTO strategy_runs (strategy_id, run_date, status, detail, at)
       VALUES ($1, $2, 'skipped', 'claimed, not yet run', $3)
       ON CONFLICT (strategy_id, run_date) DO NOTHING`,
      [strategyId, runDate, at],
    );
    return (r.rowCount ?? 0) > 0;
  }

  /** Say how the claimed day actually went. */
  async finish(strategyId: string, runDate: string, status: StrategyRun['status'], detail: string): Promise<void> {
    await query(
      'UPDATE strategy_runs SET status = $1, detail = $2, at = $3 WHERE strategy_id = $4 AND run_date = $5',
      [status, detail.slice(0, 500), Date.now(), strategyId, runDate],
    );
  }

  /** One strategy's row for one day, when there is one. */
  async runFor(strategyId: string, runDate: string): Promise<StrategyRun | null> {
    const r = await one<RunRow>('SELECT * FROM strategy_runs WHERE strategy_id = $1 AND run_date = $2', [strategyId, runDate]);
    return r ? runFrom(r) : null;
  }

  /** The run a position opened under: the latest claim at or before it. */
  async runDateAtOrBefore(strategyId: string, atMs: number): Promise<string | null> {
    const r = await one<{ run_date: string }>(
      'SELECT run_date FROM strategy_runs WHERE strategy_id = $1 AND at <= $2 ORDER BY at DESC LIMIT 1',
      [strategyId, atMs],
    );
    return r?.run_date ?? null;
  }

  async runs(limit = 60): Promise<StrategyRun[]> {
    return (await rows<RunRow>('SELECT * FROM strategy_runs ORDER BY at DESC LIMIT $1', [limit])).map(runFrom);
  }

  /**
   * Claim a signal for a signal strategy, before anything is sent: false when it
   * is already claimed -- the UNIQUE key decides, not a check-then-write.
   */
  async claimSignal(strategyId: string, key: string, s: { method: string; mode: string; tf: string; dir: 1 | -1 }, at = Date.now()): Promise<boolean> {
    const r = await query(
      `INSERT INTO strategy_signal_runs (strategy_id, signal_key, method, mode, tf, dir, status, detail, at)
       VALUES ($1, $2, $3, $4, $5, $6, 'claimed', 'claimed, not yet run', $7)
       ON CONFLICT (strategy_id, signal_key) DO NOTHING`,
      [strategyId, key, s.method, s.mode, s.tf, s.dir, at],
    );
    return (r.rowCount ?? 0) > 0;
  }

  /**
   * The re-entries these strategies sold (or, with live orders off, would have) since `since`, epoch ms: after an SL and
   * after a target (runner.ts `onOptionExit`; the sixth part of the key, `sl1` / `tg1`). For the card.
   */
  async reentriesSince(strategyIds: readonly string[], since: number): Promise<{ sl: number; tgt: number }> {
    if (!strategyIds.length) return { sl: 0, tgt: 0 };
    const r = await one<{ sl: number; tgt: number }>(
      `SELECT COUNT(*) FILTER (WHERE split_part(signal_key, '|', 6) ~ '^sl[0-9]+$')::int AS sl,
              COUNT(*) FILTER (WHERE split_part(signal_key, '|', 6) ~ '^tg[0-9]+$')::int AS tgt
         FROM strategy_signal_runs
        WHERE strategy_id = ANY($1) AND at >= $2 AND status IN ('placed', 'would-place')`,
      [[...strategyIds], since],
    );
    return { sl: r?.sl ?? 0, tgt: r?.tgt ?? 0 };
  }

  /** Say how a claimed signal went. */
  async finishSignal(strategyId: string, key: string, status: SignalRunStatus, detail: string, tradeId: string | null = null): Promise<void> {
    await query(
      'UPDATE strategy_signal_runs SET status = $1, detail = $2, trade_id = $3, at = $4 WHERE strategy_id = $5 AND signal_key = $6',
      [status, detail.slice(0, 500), tradeId, Date.now(), strategyId, key],
    );
  }

  /**
   * How many of this strategy's "would sell" signals are still in play: their
   * signal, in the paper log, waiting at its zone or filled and not yet out.
   *
   * With live orders off nothing is placed, so counting open trades found none,
   * and "at most 2 open" let seven signals through (2 Oct 2026). The paper log
   * grades every signal on the live tape (entry/live-grade.ts), so it knows
   * when the trade that would have been is over.
   */
  async wouldBeOpen(strategyId: string): Promise<number> {
    const r = await one<{ n: number }>(
      `SELECT COUNT(*)::int AS n
         FROM strategy_signal_runs r
         JOIN entry_setups e
           ON e.method = r.method AND e.mode = r.mode AND e.tf = r.tf AND e.dir = r.dir
          AND e.trigger_at = split_part(r.signal_key, '|', 5)::bigint
        WHERE r.strategy_id = $1 AND r.status = 'would-place' AND e.status IN ('open', 'filled')`,
      [strategyId],
    );
    return r?.n ?? 0;
  }

  /**
   * The signal strategies' trades, newest first: every signal sold (or, with
   * live orders off, that would have been) -- and every one not taken, with
   * why (skipped, refused, failed) -- with the signal's levels on the
   * perp, what the paper log saw happen on the perp, and -- for a real order --
   * the option's fill, exit, why it closed and the money.
   */
  /**
   * `range`: signals from `from` up to (not incl.) `to`, epoch ms -- the history's date picker. `strategyIds`: those
   * strategies' alone, asked of the database, so `limit` is of theirs and not of every account's.
   */
  async signalTrades(limit = 100, strategyId?: string, range?: { from: number; to: number }, strategyIds?: readonly string[]): Promise<SignalTrade[]> {
    const xs = await rows<SignalTradeRow>(
      `SELECT r.id, r.strategy_id, r.signal_key, r.method, r.mode, r.tf, r.dir, r.status, r.detail, r.trade_id, r.at,
              t.position AS t_position, t.plan AS t_plan, t.state AS t_state,
              -- the journal's last close reason, for a trade closed before the state kept it
              (SELECT ev.event->>'reason' FROM trade_events ev
                WHERE ev.trade_id = r.trade_id AND ev.event->>'t' = 'exit_submitted' AND ev.event->>'reason' IS NOT NULL
                ORDER BY ev.seq DESC LIMIT 1) AS t_reason,
              e.status AS p_status, e.entry_lo, e.entry_hi, e.stop, e.tp1, e.tp2, e.tp3,
              e.fill_price, e.filled_at, e.exit_price, e.exit_at
         FROM strategy_signal_runs r
         LEFT JOIN trades t ON t.trade_id = r.trade_id
         LEFT JOIN entry_setups e
           ON e.method = r.method AND e.mode = r.mode AND e.tf = r.tf AND e.dir = r.dir
          AND e.trigger_at = split_part(r.signal_key, '|', 5)::bigint
        WHERE r.status <> 'claimed' AND ($2::text IS NULL OR r.strategy_id = $2)
          AND ($3::bigint IS NULL OR r.at >= $3) AND ($4::bigint IS NULL OR r.at < $4)
          AND ($5::text[] IS NULL OR r.strategy_id = ANY($5))
        ORDER BY r.at DESC LIMIT $1`,
      [limit, strategyId ?? null, range?.from ?? null, range?.to ?? null, strategyIds ? [...strategyIds] : null],
    );
    const out = xs.map(signalTradeFrom);
    // A real order's perp entry where it was not kept on the trade: the perp that minute, marked approximate.
    // ...and its perp exit where the close did not say it: the perp over the minute of the last exit fill.
    const needIn = out.filter((t) => t.option && t.option.perpEntry === null && t.option.entryAt !== null);
    const needOut = out.filter((t) => t.option && !t.option.open && t.option.perpExit === null && t.option.exitAt !== null);
    if (needIn.length || needOut.length) {
      const price = await perpAtMinutes([...needIn.map((t) => t.option!.entryAt!), ...needOut.map((t) => t.option!.exitAt!)])
        .catch(() => new Map<number, number>());
      const at = (ms: number) => price.get(Math.floor(ms / 60_000) * 60_000);
      for (const t of needIn) {
        const p = at(t.option!.entryAt!);
        if (p !== undefined) t.option = { ...t.option!, perpEntry: p, perpEntryApprox: true };
      }
      for (const t of needOut) {
        const p = at(t.option!.exitAt!);
        if (p !== undefined) t.option = { ...t.option!, perpExit: p, perpExitApprox: true };
      }
    }
    return out;
  }

  /** Every signal's status and sentence in a range, and nothing else: what the range is counted by (`signalCounts`). */
  async signalStatuses(range: { from: number; to: number }, strategyIds?: readonly string[]): Promise<{ status: string; detail: string }[]> {
    return rows<{ status: string; detail: string }>(
      `SELECT status, detail FROM strategy_signal_runs
        WHERE status <> 'claimed' AND at >= $1 AND at < $2 AND ($3::text[] IS NULL OR strategy_id = ANY($3))`,
      [range.from, range.to, strategyIds ? [...strategyIds] : null],
    );
  }

  /** Add to the signal's row what became of the trade it placed: "closed at 5:29 PM". */
  async noteSignalTrade(tradeId: string, note: string): Promise<void> {
    await query(
      "UPDATE strategy_signal_runs SET detail = LEFT(detail || ' | ' || $1, 500) WHERE trade_id = $2",
      [note, tradeId],
    );
  }

  /** The signal journal, newest first; one strategy's when `strategyId` is given. */
  /**
   * Each signal strategy's day so far (17 Oct 2026): how many signals it placed, wrote down (live orders off), skipped,
   * refused or failed since `from`, and its last decision. Strategies with none are absent.
   */
  async signalDay(from: number): Promise<Map<string, SignalDay>> {
    const xs = await rows<{ strategy_id: string; status: string; n: string; last_at: string }>(
      `SELECT strategy_id, status, count(*) AS n, max(at) AS last_at FROM strategy_signal_runs
        WHERE at >= $1 AND status <> 'claimed' GROUP BY strategy_id, status`, [from]);
    const out = new Map<string, SignalDay>();
    for (const x of xs) {
      const d = out.get(x.strategy_id) ?? { placed: 0, wouldPlace: 0, skipped: 0, refused: 0, failed: 0, lastAt: 0, lastStatus: null };
      const n = Number(x.n), at = Number(x.last_at);
      if (x.status === 'placed') d.placed += n; else if (x.status === 'would-place') d.wouldPlace += n;
      else if (x.status === 'skipped') d.skipped += n; else if (x.status === 'refused') d.refused += n; else d.failed += n;
      if (at > d.lastAt) { d.lastAt = at; d.lastStatus = x.status; }
      out.set(x.strategy_id, d);
    }
    return out;
  }

  /** Each strategy's last skip, refusal and failure since `from`, in its own words (the run's detail past the signal). */
  async signalWhyNot(from: number): Promise<Map<string, SignalWhyNot>> {
    const xs = await rows<{ strategy_id: string; status: 'skipped' | 'refused' | 'failed'; detail: string; at: string }>(
      `SELECT DISTINCT ON (strategy_id, status) strategy_id, status, detail, at FROM strategy_signal_runs
        WHERE at >= $1 AND status IN ('skipped', 'refused', 'failed') ORDER BY strategy_id, status, at DESC`, [from]);
    const out = new Map<string, SignalWhyNot>();
    for (const x of xs) {
      // "#55 Pulled wall BUY | the perp is at ..." -- the why is past the signal's own words.
      const why = (x.detail.includes(' | ') ? x.detail.slice(x.detail.indexOf(' | ') + 3) : x.detail).slice(0, 220);
      out.set(x.strategy_id, { ...(out.get(x.strategy_id) ?? {}), [x.status]: { at: Number(x.at), why } });
    }
    return out;
  }

  async signalRuns(limit = 60, strategyId?: string): Promise<SignalRun[]> {
    const xs = strategyId
      ? await rows<SignalRunRow>('SELECT * FROM strategy_signal_runs WHERE strategy_id = $1 ORDER BY at DESC LIMIT $2', [strategyId, limit])
      : await rows<SignalRunRow>('SELECT * FROM strategy_signal_runs ORDER BY at DESC LIMIT $1', [limit]);
    return xs.map(signalRunFrom);
  }

  // ------------------------------------------------------------ method updates (16 Oct 2026)

  /** One change to a strategy's methods, written down. `added` and `dropped` are worked out here, from the two lists. */
  async logMethodUpdate(u: Omit<MethodUpdate, 'id' | 'added' | 'dropped'>): Promise<MethodUpdate> {
    const added = u.after.filter((m) => !u.before.includes(m)), dropped = u.before.filter((m) => !u.after.includes(m));
    const r = await one<{ id: string }>(
      `INSERT INTO strategy_method_updates (at, strategy_id, strategy_name, account_id, source, win_pct, min_trades, days, from_day, to_day, before, after, added, dropped, records, note, tf)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id`,
      [u.at, u.strategyId, u.strategyName, u.accountId, u.source, u.rule?.winPct ?? null, u.rule?.minTrades ?? null, u.rule?.days ?? null,
        u.from, u.to, JSON.stringify(u.before), JSON.stringify(u.after), JSON.stringify(added), JSON.stringify(dropped), JSON.stringify(u.records), u.note, u.tf],
    );
    return { ...u, id: Number(r!.id), added, dropped };
  }

  /**
   * Each strategy's method lists over time, oldest first (18 Oct 2026): the list before and after every change, for a
   * backtest to trade each signal on the list the desk had then (`methodsAt` in report/signal-backtest.ts).
   */
  async methodLists(strategyIds: readonly string[]): Promise<Map<string, { at: number; before: string[]; after: string[] }[]>> {
    const out = new Map<string, { at: number; before: string[]; after: string[] }[]>();
    if (!strategyIds.length) return out;
    const xs = await rows<{ strategy_id: string; at: string; before: string[]; after: string[] }>(
      'SELECT strategy_id, at, before, after FROM strategy_method_updates WHERE strategy_id = ANY($1) ORDER BY at ASC, id ASC', [strategyIds as string[]]);
    for (const x of xs) {
      const list = out.get(x.strategy_id) ?? [];
      list.push({ at: Number(x.at), before: x.before, after: x.after });
      out.set(x.strategy_id, list);
    }
    return out;
  }

  /** The changes, newest first: one account's (null: every account), one strategy's, or one way only. */
  async methodUpdates(o: { limit?: number; accountId?: number | null; strategyId?: string | null; source?: MethodUpdateSource | null; since?: number | null; until?: number | null } = {}): Promise<MethodUpdate[]> {
    const where: string[] = [];
    const args: Param[] = [];
    if (o.accountId != null) { args.push(o.accountId); where.push(`account_id = $${args.length}`); }
    if (o.strategyId) { args.push(o.strategyId); where.push(`strategy_id = $${args.length}`); }
    if (o.source) { args.push(o.source); where.push(`source = $${args.length}`); }
    if (o.since != null) { args.push(o.since); where.push(`at >= $${args.length}`); }
    if (o.until != null) { args.push(o.until); where.push(`at < $${args.length}`); }
    args.push(Math.min(Math.max(1, o.limit ?? 200), 1_000));
    const xs = await rows<MethodUpdateRow>(
      `SELECT * FROM strategy_method_updates ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY at DESC, id DESC LIMIT $${args.length}`, args);
    return xs.map((x) => ({
      id: Number(x.id), at: Number(x.at), strategyId: x.strategy_id, strategyName: x.strategy_name,
      accountId: x.account_id === null ? null : Number(x.account_id), source: x.source, tf: x.tf,
      rule: x.win_pct === null ? null : { winPct: Number(x.win_pct), minTrades: Number(x.min_trades), days: Number(x.days) },
      from: x.from_day, to: x.to_day, before: x.before, after: x.after, added: x.added, dropped: x.dropped, records: x.records, note: x.note,
    }));
  }
}

type MethodUpdateRow = {
  id: string; at: string; strategy_id: string; strategy_name: string; account_id: string | null; source: MethodUpdateSource;
  win_pct: number | null; min_trades: number | null; days: number | null; from_day: string | null; to_day: string | null;
  before: string[]; after: string[]; added: string[]; dropped: string[]; records: MethodUpdate['records']; note: string | null; tf: string | null;
};
