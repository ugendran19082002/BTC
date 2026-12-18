import { PaperExchange } from '../../src/trading/exchange/paper.js';
import { MemoryTradeStore, TradeEngine, type EngineDeps, type TradePlan } from '../../src/trading/engine.js';
import { DEFAULT_LIMITS, dailyLossLimitFor, type RiskLimits } from '../../src/trading/precheck.js';
import type { ProductSpec, Quote, TradeEvent, TradeState } from '../../src/trading/types.js';

/**
 * One BTC daily option contract and an exchange that will do whatever a test
 * needs it to. Time is a variable, so a five-second timeout costs nothing.
 */

export const EXPIRY_TS = 1_700_040_000; // seconds
export const T0 = 1_700_000_000_000;    // ms, well before the expiry
/** BTC spot the margin model works from. */
export const SPOT = 80_000;

export const ceProduct = (over: Partial<ProductSpec> = {}): ProductSpec => ({
  symbol: 'C-BTC-80000-080926',
  productId: 111,
  underlying: 'BTC',
  optionSide: 'CE',
  strike: 80_000,
  expiryTs: EXPIRY_TS,
  tickSize: 0.1,
  lotSize: 1,
  contractValue: 0.001,
  state: 'live',
  ...over,
});

export const peProduct = (over: Partial<ProductSpec> = {}): ProductSpec => ({
  ...ceProduct(),
  symbol: 'P-BTC-77000-080926',
  productId: 222,
  optionSide: 'PE',
  strike: 77_000,
  ...over,
});

export const quote = (symbol: string, bid: number, ask: number, over: Partial<Quote> = {}): Quote => ({
  symbol, bid, ask, bidSize: 5_000, askSize: 5_000, mark: (bid + ask) / 2, ts: T0, ...over,
});

export function planFor(product: ProductSpec, over: Partial<TradePlan> = {}): TradePlan {
  return {
    tradeId: `t-${product.optionSide}-1`,
    symbol: product.symbol,
    optionSide: product.optionSide,
    lots: 100,
    leverage: 10,
    entry: { type: 'limit', limitPrice: 100.5, timeoutMs: 5_000, marketFallback: false },
    takeProfitPrice: 90,
    stopPrice: 110,
    expect: {
      underlying: product.underlying,
      optionSide: product.optionSide,
      strike: product.strike,
      expiryTs: product.expiryTs,
    },
    ...over,
  };
}

export type Rig = {
  ex: PaperExchange;
  store: MemoryTradeStore;
  engine: TradeEngine;
  /** Move the clock forward, in milliseconds. */
  advance(ms: number): void;
  now(): number;
  setFeed(healthy: boolean): void;
  setDayPnl(usd: number): void;
  setSpot(usd: number | null): void;
  alarms: { tradeId: string; message: string; kind?: string }[];
  /** Everything `onEvent` was told, in order. */
  events: { event: TradeEvent; before: TradeState; after: TradeState }[];
  /** Every failure the engine noted and carried on past -- what reaches the error log. */
  swallowed: { what: string; message: string }[];
};

export function rig(opts: {
  products?: ProductSpec[];
  quotes?: Quote[];
  balanceUsd?: number;
  limits?: Partial<RiskLimits>;
  tradingEnabled?: boolean;
  spot?: number | null;
  /** Called after the rig has recorded the event -- including when it throws. */
  onEvent?: EngineDeps['onEvent'];
  /** The option's own candles, for a stop watched on the close. */
  candles?: EngineDeps['candles'];
  /** The BTC perpetual's last trade, for exits on the underlying. */
  underlying?: EngineDeps['underlying'];
  /** The perp's extremes over a stretch, for a touch between two looks. */
  underlyingRange?: EngineDeps['underlyingRange'];
  /** How long a poll waits for its order lookups; the engine's own (3s) when not given. */
  lookupBudgetMs?: number;
  /** The board in memory's quote for a contract, as the live desk hands it over; none when not given. */
  boardQuote?: EngineDeps['boardQuote'];
  /** Where the stops are judged (`EngineDeps.stopAt`); the desk, as before, when not given. */
  stopAt?: EngineDeps['stopAt'];
  /** Delta's rate limit met with the exits left resting (`EngineDeps.quotaSafe`); off, as before, when not given. */
  quotaSafe?: boolean;
  /** The close guard (`EngineDeps.closeGuard`); off, as before, when not given. */
  closeGuard?: boolean;
  /** From how many trades the desk's stop closes of a contract go as one order (`EngineDeps.closeTogetherFrom`); never, when not given. */
  closeTogetherFrom?: EngineDeps['closeTogetherFrom'];
  /** The fills the private socket heard (`EngineDeps.heardFills`); none, when not given. */
  heardFills?: EngineDeps['heardFills'];
} = {}): Rig {
  const ex = new PaperExchange({ balanceUsd: opts.balanceUsd ?? 100_000 });
  for (const p of opts.products ?? [ceProduct()]) ex.addProduct(p);
  for (const q of opts.quotes ?? [quote('C-BTC-80000-080926', 100.5, 101)]) ex.setQuote(q);

  let clock = T0;
  let feed = true;
  let pnl = 0;
  let spot: number | null = opts.spot === undefined ? SPOT : opts.spot;
  const alarms: Rig['alarms'] = [];
  const events: Rig['events'] = [];
  const swallowed: Rig['swallowed'] = [];
  const store = new MemoryTradeStore();

  const engine = new TradeEngine({
    exchange: ex,
    store,
    now: () => clock,
    // The harness mirrors the service: the daily loss budget is set from the
    // balance, so a test that does not care about that gate does not trip it,
    // and one that does sets it explicitly.
    limits: {
      ...DEFAULT_LIMITS,
      maxDailyLossUsd: dailyLossLimitFor(opts.balanceUsd ?? 100_000),
      ...opts.limits,
    },
    tradingEnabled: opts.tradingEnabled !== false,
    feedHealthy: () => feed,
    dayPnlUsd: () => pnl,
    spot: () => spot,
    onAlarm: (t, message, _plan, kind) => alarms.push({ tradeId: t.tradeId, message, kind }),
    candles: opts.candles,
    underlying: opts.underlying,
    underlyingRange: opts.underlyingRange,
    lookupBudgetMs: opts.lookupBudgetMs,
    boardQuote: opts.boardQuote,
    stopAt: opts.stopAt,
    quotaSafe: opts.quotaSafe,
    closeGuard: opts.closeGuard,
    closeTogetherFrom: opts.closeTogetherFrom,
    heardFills: opts.heardFills,
    // A confirming read waits for real in the desk; not in a test.
    wait: async () => {},
    onSwallowed: (what, _order, error) => swallowed.push({ what, message: error.message }),
    onEvent: (event, before, after, plan) => {
      events.push({ event, before, after });
      opts.onEvent?.(event, before, after, plan);
    },
  });

  return {
    ex, store, engine, alarms, events, swallowed,
    advance: (ms) => { clock += ms; },
    now: () => clock,
    setFeed: (h) => { feed = h; },
    setDayPnl: (usd) => { pnl = usd; },
    setSpot: (usd) => { spot = usd; },
  };
}

/**
 * The desk's stop, as it now fires (29 Sep 2026): the offer at `bid` / `ask`
 * is shown, polled, held for STOP_CONFIRM_MS, shown again and polled. Returns
 * the state after the first poll (the count has only started) and after the
 * second (the stop has been held long enough).
 */
export async function holdOffer(
  r: ReturnType<typeof rig>, symbol: string, bid: number, ask: number, tradeId: string, over: Partial<Quote> = {},
) {
  const { STOP_CONFIRM_MS } = await import('../../src/trading/engine.js');
  r.ex.tick(quote(symbol, bid, ask, { ts: r.now(), ...over }));
  const first = await r.engine.poll(tradeId);
  r.advance(STOP_CONFIRM_MS);
  r.ex.tick(quote(symbol, bid, ask, { ts: r.now(), ...over }));
  const held = await r.engine.poll(tradeId);
  return { first, held };
}

/**
 * A reduce-only buy resting on the contract that no trade of the journal placed, taking `size` of the position's room
 * for targets (19 Oct 2026: Delta keeps the resting reduce-only targets within the position). Only in the book as
 * read -- the paper venue's matching never sees it. `free()` takes it away, `take()` puts it back.
 */
export function crowdRoom(r: Rig, product: ProductSpec, size: number) {
  const read = r.ex.getOpenOrders.bind(r.ex);
  let on = true;
  r.ex.getOpenOrders = async (symbol?: string) => {
    const book = await read(symbol);
    if (!on || (symbol !== undefined && symbol !== product.symbol)) return book;
    return [...book, {
      orderId: 'by-hand', clientOrderId: null, symbol: product.symbol, productId: product.productId, side: 'buy', type: 'limit',
      size, filledSize: 0, averageFillPrice: null, limitPrice: 0.5, stopPrice: null, status: 'open', reduceOnly: true,
      createdAt: r.now(), updatedAt: r.now(),
    }];
  };
  return { free: () => { on = false; }, take: () => { on = true; } };
}
