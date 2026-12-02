import type {
  ExchangeOrder, ExchangePosition, OrderStatus, PlaceOrderRequest, ProductSpec, Quote,
} from '../types.js';
import { ExchangeUnavailable, OrderGone, OrderRejected, SubmitTimeout, VenueRestricted, type ExchangePort } from './port.js';

/**
 * An exchange you can lie to.
 *
 * This is the simulator the whole test matrix runs against, and it is also the
 * paper-trading mode the desk ships with switched on. It fills against a quote
 * you set, and every awkward thing a real venue does -- a partial fill, a
 * rejection, a request that never comes back, a position that moved while you
 * were not looking -- is something a test can ask for by name.
 */

/** Delta's words for its rate limit, as the live exchange passes them on (`signed.ts` `RateLimited`). */
export const PAPER_RATE_LIMITED = 'Delta rate limit reached; 5s until it resets.';

export type PaperFault =
  /** The request leaves and no answer arrives. The order may still exist. */
  | { kind: 'submit_timeout'; landed: boolean }
  | { kind: 'reject'; reason: string }
  | { kind: 'unavailable' }
  /** Delta's rate limit (25 Nov 2026), as the live exchange reports it: an answer, nothing placed, with its wait. */
  | { kind: 'rate_limited' };

export type PaperConfig = {
  /** Contracts that fill on a marketable limit before the rest rests. */
  partialFillSize?: number;
  /** Price levels a market order eats through, in order. */
  slippageLadder?: { price: number; size: number }[];
  /** Applied to the next placeOrder only, then cleared. */
  nextFault?: PaperFault;
  /** This many cancels refused by Delta's rate limit before they go through again (25 Nov 2026): the order stays on. */
  rateLimitCancels?: number;
  /** This many edits refused by Delta's rate limit (2 Dec 2026, the 12:30 step): the order stays where it rests. */
  rateLimitEdits?: number;
  /** With `nextFault`: only the next order of this role takes it (a stop, a target), the others go through. */
  nextFaultOn?: PlaceOrderRequest['role'];
  /**
   * Delta's cancel-only mode, as it was on 18 Oct 2026: cancels are taken, nothing new is -- no order, no edit -- and
   * the venue says so (`restriction`). `until` is the moment the desk is told it holds to.
   */
  cancelOnly?: { until: number; /** False: the venue refuses, and the desk has not been told yet (`restriction` is null). */ told?: boolean };
  /**
   * Delta's sweep: when a fill shrinks a position, resting reduce-only orders that now add up to more than it are
   * cancelled, newest first -- the "Reduce only orders cancelled" notice. Limits and stops are counted apart (a
   * target and a stop over the same contracts is allowed). Off by default: the older tests predate it.
   */
  cancelExcessReduceOnly?: boolean;
};

let seq = 0;
const nextId = () => `paper-${++seq}`;

export class PaperExchange implements ExchangePort {
  private orders = new Map<string, ExchangeOrder>();
  private byClientId = new Map<string, string>();
  private positions = new Map<string, ExchangePosition>();
  private quotes = new Map<string, Quote>();
  private products = new Map<string, ProductSpec>();
  private balance: number;
  /** What leverage each product is set to. Tests read this back. */
  readonly leverage = new Map<number, number>();
  private cfg: PaperConfig = {};
  /** Set false to make every call throw, as an outage does. */
  reachable = true;

  constructor(opts: { balanceUsd?: number } = {}) {
    this.balance = opts.balanceUsd ?? 10_000;
  }

  // ---------------------------------------------------------------- setup
  addProduct(p: ProductSpec) { this.products.set(p.symbol, p); return this; }
  setQuote(q: Quote) { this.quotes.set(q.symbol, q); return this; }
  setBalance(usd: number) { this.balance = usd; return this; }
  configure(cfg: PaperConfig) { this.cfg = { ...this.cfg, ...cfg }; return this; }
  /** Move a position behind the engine's back, as a manual trade would. */
  forcePosition(symbol: string, size: number, entryPrice: number | null = null) {
    const p = this.products.get(symbol);
    if (size === 0) this.positions.delete(symbol);
    else {
      this.positions.set(symbol, {
        symbol, productId: p?.productId ?? 0, size, entryPrice,
        unrealisedPnl: null, markPrice: null, liquidationPrice: null,
      });
    }
    return this;
  }

  private guard() { if (!this.reachable) throw new ExchangeUnavailable(); }

  restriction(): { reason: string; until: number } | null {
    const c = this.cfg.cancelOnly;
    return c && c.told !== false ? { reason: 'Delta is in cancel-only mode (market disrupted)', until: c.until } : null;
  }

  // ---------------------------------------------------------------- port
  async placeOrder(req: PlaceOrderRequest): Promise<ExchangeOrder> {
    this.guard();
    if (this.cfg.cancelOnly) throw new VenueRestricted('Delta refused the request (market_disrupted_cancel_only_mode).');
    const fault = this.cfg.nextFaultOn === undefined || this.cfg.nextFaultOn === req.role ? this.cfg.nextFault : undefined;
    if (fault) {
      this.cfg.nextFault = undefined;
      this.cfg.nextFaultOn = undefined;
      if (fault.kind === 'unavailable') throw new ExchangeUnavailable();
      if (fault.kind === 'rate_limited') throw new ExchangeUnavailable(PAPER_RATE_LIMITED);
      if (fault.kind === 'reject') throw new OrderRejected(fault.reason);
      if (fault.kind === 'submit_timeout') {
        // The order either landed or it did not. The caller cannot tell, and
        // that is the whole point of the case.
        if (fault.landed) this.accept(req);
        throw new SubmitTimeout(req.clientOrderId);
      }
    }

    // Idempotency: the same client id never creates a second order.
    const existing = this.byClientId.get(req.clientOrderId);
    if (existing) return this.orders.get(existing)!;

    if (req.reduceOnly) {
      const held = this.positions.get(req.symbol)?.size ?? 0;
      const reduces = (held < 0 && req.side === 'buy') || (held > 0 && req.side === 'sell');
      if (!reduces || Math.abs(req.size) > Math.abs(held)) {
        throw new OrderRejected('reduce_only order would not reduce the position');
      }
    }

    return this.accept(req);
  }

  private accept(req: PlaceOrderRequest): ExchangeOrder {
    const now = Date.now();
    const order: ExchangeOrder = {
      orderId: nextId(),
      clientOrderId: req.clientOrderId,
      symbol: req.symbol,
      productId: req.productId,
      side: req.side,
      type: req.type,
      size: req.size,
      filledSize: 0,
      averageFillPrice: null,
      limitPrice: req.limitPrice ?? null,
      stopPrice: req.stopPrice ?? null,
      status: 'open',
      reduceOnly: req.reduceOnly ?? false,
      createdAt: now,
      updatedAt: now,
    };
    this.orders.set(order.orderId, order);
    this.byClientId.set(req.clientOrderId, order.orderId);
    // A triggered order waits for the level, even though a stop limit carries a
    // limit price: matching it on arrival would fire every stop the moment it
    // was placed.
    if (req.type === 'market') this.fillMarket(order);
    else if (req.type === 'limit') this.matchLimit(order);
    return order;
  }

  /**
   * How much of this order the venue will actually let through right now.
   *
   * A reduce-only order is re-checked at *fill* time, not only when it is
   * placed. This is the rule that stops a target and a stop both printing on
   * the same tick and leaving a short position long -- the second one has
   * nothing left to reduce, so it fills nothing and is killed.
   */
  private reduceCap(o: ExchangeOrder, want: number): number {
    if (!o.reduceOnly) return want;
    const held = this.positions.get(o.symbol)?.size ?? 0;
    const opposes = (held < 0 && o.side === 'buy') || (held > 0 && o.side === 'sell');
    return Math.min(want, opposes ? Math.abs(held) : 0);
  }

  /** Eats the slippage ladder when one is set; otherwise takes the touch. */
  private fillMarket(o: ExchangeOrder) {
    const q = this.quotes.get(o.symbol);
    const ladder = this.cfg.slippageLadder;
    if (this.reduceCap(o, o.size - o.filledSize) === 0 && o.reduceOnly) {
      this.settle(o, 'cancelled', 'reduce-only order has nothing left to reduce');
      return;
    }
    if (ladder && ladder.length) {
      let left = this.reduceCap(o, o.size - o.filledSize);
      for (const level of ladder) {
        if (left <= 0) break;
        const take = Math.min(left, level.size);
        this.applyFill(o, take, level.price);
        left -= take;
      }
    } else {
      const px = o.side === 'sell' ? q?.bid : q?.ask;
      if (px == null) { this.settle(o, 'rejected', 'no quote to trade against'); return; }
      this.applyFill(o, this.reduceCap(o, o.size - o.filledSize), px);
    }
    this.settle(o, o.filledSize >= o.size ? 'filled' : 'partial');
  }

  /** A limit fills only if the market is already at or through it. */
  private matchLimit(o: ExchangeOrder) {
    const q = this.quotes.get(o.symbol);
    if (!q || o.limitPrice == null) return;
    const marketable = o.side === 'sell'
      ? q.bid !== null && q.bid >= o.limitPrice
      : q.ask !== null && q.ask <= o.limitPrice;
    if (!marketable) return;

    const want = this.reduceCap(o, o.size - o.filledSize);
    if (want === 0 && o.reduceOnly) {
      this.settle(o, 'cancelled', 'reduce-only order has nothing left to reduce');
      return;
    }
    const cap = this.cfg.partialFillSize;
    const take = cap !== undefined ? Math.min(want, Math.max(0, cap - o.filledSize)) : want;
    if (take <= 0) return;

    const ladder = this.cfg.slippageLadder;
    if (ladder && ladder.length) {
      /*
       * A limit walks the book like anything else, and stops at its own price:
       * it takes the levels it can afford and leaves the rest resting. This is
       * what makes a stop limit different from a stop market -- the market one
       * eats every level, the limit one stops.
       */
      let left = take;
      for (const level of ladder) {
        if (left <= 0) break;
        const affordable = o.side === 'buy' ? level.price <= o.limitPrice : level.price >= o.limitPrice;
        if (!affordable) break;
        const got = Math.min(left, level.size);
        this.applyFill(o, got, level.price);
        left -= got;
      }
    } else {
      /*
       * At the touch, not at the limit. A buy limit at 165 against a 115.50
       * offer pays 115.50 -- filling it at its own price would invent slippage
       * that never happened and teach the P&L a number the venue never charged.
       */
      const touch = o.side === 'buy' ? q.ask : q.bid;
      const price = touch === null || touch === undefined
        ? o.limitPrice
        : (o.side === 'buy' ? Math.min(o.limitPrice, touch) : Math.max(o.limitPrice, touch));
      this.applyFill(o, take, price);
    }
    this.settle(o, o.filledSize >= o.size ? 'filled' : 'partial');
  }

  private applyFill(o: ExchangeOrder, size: number, price: number) {
    if (size <= 0) return;
    const notional = (o.averageFillPrice ?? 0) * o.filledSize + price * size;
    o.filledSize += size;
    o.averageFillPrice = notional / o.filledSize;
    o.updatedAt = Date.now();

    const held = this.positions.get(o.symbol);
    const delta = o.side === 'sell' ? -size : size;
    const next = (held?.size ?? 0) + delta;
    const p = this.products.get(o.symbol);
    if (next === 0) this.positions.delete(o.symbol);
    else {
      this.positions.set(o.symbol, {
        symbol: o.symbol,
        productId: p?.productId ?? 0,
        size: next,
        entryPrice: held?.entryPrice ?? price,
        unrealisedPnl: null,
        markPrice: null,
        liquidationPrice: null,
      });
    }
    if (this.cfg.cancelExcessReduceOnly && Math.abs(next) < Math.abs(held?.size ?? 0)) this.sweepReduceOnly(o.symbol, o.orderId);
  }

  /** Delta's "reduce only orders cancelled": what no longer fits under the position goes, newest first. */
  private sweepReduceOnly(symbol: string, except: string) {
    const held = Math.abs(this.positions.get(symbol)?.size ?? 0);
    const resting = [...this.orders.values()].filter((x) => x.symbol === symbol && x.reduceOnly && x.orderId !== except
      && (x.status === 'open' || x.status === 'partial'));
    for (const isStop of [false, true]) {
      const kind = resting.filter((x) => (x.type !== 'limit') === isStop).sort((a, b) => a.createdAt - b.createdAt || Number(a.orderId) - Number(b.orderId));
      let room = held;
      for (const x of kind) {
        const left = x.size - x.filledSize;
        if (left <= room) { room -= left; continue; }
        this.settle(x, 'cancelled', 'reduce only order cancelled: more than the position');
      }
    }
  }

  private settle(o: ExchangeOrder, status: OrderStatus, reason?: string) {
    o.status = status;
    if (reason) o.reason = reason;
    o.updatedAt = Date.now();
  }

  /** Re-price the book, then fill anything that has become marketable. */
  tick(q: Quote) {
    this.quotes.set(q.symbol, q);
    for (const o of this.orders.values()) {
      if (o.symbol !== q.symbol) continue;
      if (o.status !== 'open' && o.status !== 'partial') continue;
      if (o.type === 'limit') this.matchLimit(o);
      if ((o.type === 'stop_market' || o.type === 'stop_limit' || o.type === 'take_profit_market') && o.stopPrice !== null) {
        const last = q.mark ?? q.ask ?? q.bid;
        if (last === null) continue;
        /*
         * A stop fires when the price runs against the position; a take-profit
         * when it runs in its favour. For a short -- which buys to close --
         * that is above the level for the stop and below it for the target.
         */
        const triggered = o.type === 'take_profit_market'
          ? (o.side === 'buy' ? last <= o.stopPrice : last >= o.stopPrice)
          : (o.side === 'buy' ? last >= o.stopPrice : last <= o.stopPrice);
        // A stop limit becomes a limit order at its own price, so it can miss a
        // gap the way the real one can. A stop market takes whatever is there.
        if (triggered) { if (o.type === 'stop_limit') this.matchLimit(o); else this.fillMarket(o); }
      }
    }
    return this;
  }

  async cancelOrder({ orderId }: { orderId: string }): Promise<void> {
    this.guard();
    if ((this.cfg.rateLimitCancels ?? 0) > 0) { this.cfg.rateLimitCancels!--; throw new ExchangeUnavailable(PAPER_RATE_LIMITED); }
    const o = this.orders.get(orderId);
    if (!o) return;
    if (o.status === 'filled' || o.status === 'cancelled') return;
    // Cancelling a partially filled order leaves the filled part alone.
    this.settle(o, 'cancelled');
  }

  async editOrder(
    order: { orderId: string },
    changes: { limitPrice?: number; stopPrice?: number; size?: number },
  ): Promise<ExchangeOrder> {
    this.guard();
    if (this.cfg.cancelOnly) throw new VenueRestricted('Delta refused the request (market_disrupted_cancel_only_mode).');
    if ((this.cfg.rateLimitEdits ?? 0) > 0) { this.cfg.rateLimitEdits!--; throw new ExchangeUnavailable(PAPER_RATE_LIMITED); }
    const o = this.orders.get(order.orderId);
    if (!o) throw new OrderRejected('no such order');
    // The same answer the real venue gives for an order that has already gone.
    if (o.status !== 'open' && o.status !== 'partial') throw new OrderGone(order.orderId);
    if (changes.size !== undefined) o.size = changes.size;
    if (changes.limitPrice !== undefined) o.limitPrice = changes.limitPrice;
    if (changes.stopPrice !== undefined) o.stopPrice = changes.stopPrice;
    o.updatedAt = Date.now();
    // A move can make it marketable straight away, exactly as on a real venue.
    if (o.type === 'limit') this.matchLimit(o);
    return { ...o };
  }

  async getOrderById(orderId: string): Promise<ExchangeOrder | null> {
    this.guard();
    const o = this.orders.get(orderId);
    return o ? { ...o } : null;
  }

  async getOrderByClientId(clientOrderId: string, _symbol?: string): Promise<ExchangeOrder | null> {
    this.guard();
    const id = this.byClientId.get(clientOrderId);
    return id ? { ...this.orders.get(id)! } : null;
  }

  /** Its own orders' fills, one a filled order: the paper desk's answer to `GET /v2/fills`. */
  async getFills(symbol: string, sinceMs: number): Promise<{ orderId: string; side: 'buy' | 'sell'; size: number; price: number; at: number }[]> {
    this.guard();
    return [...this.orders.values()]
      .filter((o) => o.symbol === symbol && o.filledSize > 0 && o.updatedAt >= sinceMs && o.averageFillPrice !== null)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((o) => ({ orderId: o.orderId, side: o.side, size: o.filledSize, price: o.averageFillPrice!, at: o.updatedAt }));
  }

  async getOrderHistory(symbol: string, limit = 50): Promise<ExchangeOrder[]> {
    this.guard();
    return [...this.orders.values()]
      .filter((o) => o.symbol === symbol && o.status !== 'open' && o.status !== 'partial')
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((o) => ({ ...o }));
  }

  /** The resting orders by client id, as Delta's shared read would list them (`leg-audit.ts`). */
  async getRestingBook(): Promise<ReadonlyMap<string, ExchangeOrder> | null> {
    const open = await this.getOpenOrders();
    return new Map(open.flatMap((o) => (o.clientOrderId ? [[o.clientOrderId, o] as const] : [])));
  }

  /** Read now, so nothing in it is out of date: nothing written since (`ExchangePort.getRestingSnapshot`). */
  async getRestingSnapshot(): Promise<{ rows: ReadonlyMap<string, ExchangeOrder>; written: ReadonlySet<string> } | null> {
    const rows = await this.getRestingBook();
    return rows ? { rows, written: new Set<string>() } : null;
  }

  async getOpenOrders(symbol?: string): Promise<ExchangeOrder[]> {
    this.guard();
    return [...this.orders.values()]
      .filter((o) => (o.status === 'open' || o.status === 'partial') && (!symbol || o.symbol === symbol))
      .map((o) => ({ ...o }));
  }

  async getPositions(): Promise<ExchangePosition[]> {
    this.guard();
    return [...this.positions.values()].map((p) => {
      const mark = this.quotes.get(p.symbol)?.mark ?? null;
      const cv = this.products.get(p.symbol)?.contractValue ?? 0.001;
      return {
        ...p,
        markPrice: mark,
        // a short gains as the option gets cheaper
        unrealisedPnl:
          mark !== null && p.entryPrice !== null ? (p.entryPrice - mark) * -p.size * cv : null,
        liquidationPrice: p.liquidationPrice ?? null,
      };
    });
  }

  async setLeverage(productId: number, leverage: number): Promise<void> {
    this.guard();
    this.leverage.set(productId, leverage);
  }

  async getBalanceUsd(): Promise<number> { this.guard(); return this.balance; }
  async getProduct(symbol: string): Promise<ProductSpec | null> {
    this.guard();
    return this.products.get(symbol) ?? null;
  }
  async getQuote(symbol: string): Promise<Quote | null> {
    this.guard();
    return this.quotes.get(symbol) ?? null;
  }
}
