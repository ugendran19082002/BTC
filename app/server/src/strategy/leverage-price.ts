/**
 * The leverage a sale goes out at, by the option's price (owner, 17 Dec 2026: "150 above 25 leverage, 130 above 50 ... 20
 * above or below 200", then "account wise create, ui backend db, strategy screen"). Kept per account
 * (`LEVERAGE_PRICE_KEY`); off until switched on, and off every sale goes at the desk's 200x as before.
 *
 * What it changes is two things (trading/margin.ts): the margin a lot locks (spot x 0.001 / leverage) and how far the
 * option may run before Delta closes the sale out -- so how far over the entry a "700%" stop can really sit. A dear option
 * gets room for its stop; it locks more of the wallet.
 *
 * One contract, one leverage: Delta keeps it on the product, not on the order. So a contract the account already has a
 * sale on keeps the leverage it was first sold at, whatever the new sale's price (`saleLeverage`): nothing done here ever
 * moves the margin or the close-out of a position that is open.
 *
 * Replayed 13 Oct - 16 Dec 2026 on the live setup (each sale at its own price's leverage): the sales alone +₹12,121 and
 * ₹9,489 less loss; with what the wallets can hold and the burst trades counted, ₹37,205 behind 200x for all.
 */
export type LeverageRow = { from: number; leverage: number };
/**
 * `rows`: a price at or over `from` sells at `leverage`, the dearest row first; under them all, `below`.
 * `follow` (31 Dec 2026, owner: "sale price edukum pothu ena leverage atha edukunum ... kamiya leverage eduka kudathu",
 * Option 1): a sale whose price asks a higher leverage than the contract is held at goes at its own, and the contract
 * follows it -- the stops of the sales already open on it are first brought inside the nearer close-out
 * (trading/engine.ts `followContractLeverage`). Off (absent), a held contract keeps its leverage, as before.
 */
export type LeverageByPrice = { on: boolean; rows: LeverageRow[]; below: number; follow?: boolean };
export const LEVERAGE_PRICE_KEY = 'signal_leverage_by_price';
export const LEVERAGE_PRICE_DEFAULT: LeverageByPrice = {
  on: false,
  rows: [{ from: 150, leverage: 25 }, { from: 130, leverage: 50 }, { from: 110, leverage: 75 }, { from: 50, leverage: 100 }, { from: 40, leverage: 150 }, { from: 30, leverage: 175 }],
  below: 200,
};
export const LEVERAGE_ROWS_MAX = 10;
/** The desk's own, and the most Delta takes (trading/order-plan.ts `DEFAULT_LEVERAGE`). */
export const LEVERAGE_MOST = 200;

const num = (n: unknown, lo: number, hi: number): n is number => typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi;
const lever = (n: unknown): n is number => num(n, 1, LEVERAGE_MOST) && Number.isInteger(n);

/** What is wrong with a setting, in words; empty when it can be kept. */
export function leveragePriceProblems(x: unknown): string[] {
  if (!x || typeof x !== 'object') return ['Give the switch, the price rows and the leverage under them.'];
  const v = x as Partial<LeverageByPrice>;
  const bad: string[] = [];
  if (typeof v.on !== 'boolean') bad.push('The switch is on or off.');
  if (v.follow !== undefined && typeof v.follow !== 'boolean') bad.push('"Each sale at its own price" is on or off.');
  if (!lever(v.below)) bad.push(`The leverage for cheaper options is a whole number, 1 to ${LEVERAGE_MOST}.`);
  if (!Array.isArray(v.rows) || v.rows.length < 1 || v.rows.length > LEVERAGE_ROWS_MAX) { bad.push(`Give 1 to ${LEVERAGE_ROWS_MAX} price rows.`); return bad; }
  v.rows.forEach((r, i) => {
    if (!num(r?.from, 1, 5_000)) bad.push(`Row ${i + 1}: the option price is $1 to $5,000.`);
    if (!lever(r?.leverage)) bad.push(`Row ${i + 1}: the leverage is a whole number, 1 to ${LEVERAGE_MOST}.`);
  });
  if (!bad.length && new Set(v.rows.map((r) => r.from)).size < v.rows.length) bad.push('Two rows start at the same price.');
  return bad;
}
/** As kept: its own fields only, the dearest row first. */
export const keptLeveragePrice = (v: LeverageByPrice): LeverageByPrice =>
  ({ on: v.on, rows: v.rows.map((r) => ({ from: r.from, leverage: r.leverage })).sort((a, b) => b.from - a.from), below: v.below, ...(v.follow === true ? { follow: true } : {}) });
/** A kept setting, read: anything that will not read is off, with the owner's rows. */
export function parseLeveragePrice(raw: string | null | undefined): LeverageByPrice {
  if (!raw) return LEVERAGE_PRICE_DEFAULT;
  try {
    const v = JSON.parse(raw) as LeverageByPrice;
    return leveragePriceProblems(v).length ? LEVERAGE_PRICE_DEFAULT : keptLeveragePrice(v);
  } catch {
    return LEVERAGE_PRICE_DEFAULT;
  }
}

/** The leverage for an option at this price; a price not known sells at the desk's own. */
export function leverageAtPrice(s: LeverageByPrice, price: number | null): number {
  if (price === null || !(price > 0)) return LEVERAGE_MOST;
  return s.rows.find((r) => price >= r.from - 1e-9)?.leverage ?? s.below;
}

/** A trade the account has on the contract: who placed it, and its leverage. */
export type HeldOnContract = { origin?: string | undefined; leverage: number };

/**
 * The leverage a sale goes out at: the contract's, where the account already has a sale on it; else by its price with the
 * rule on; else the desk's 200x. Off, only the strategies' own sales are followed (those made while it was on) -- a ticket
 * at another leverage changes nothing, as before the rule.
 *
 * With `follow` on (31 Dec 2026): a held contract whose leverage is under the one this sale's price asks goes at the
 * sale's own -- `why` 'follow', `from` the contract's -- and the engine moves the contract to it. Never lower: a dearer sale
 * on a contract held higher keeps the contract's, as raising its margin is not what the owner asked.
 */
export function saleLeverage(s: LeverageByPrice, price: number | null, held: readonly HeldOnContract[]): { leverage: number; why: 'desk' | 'price' | 'held' | 'follow'; from?: number } {
  const on = held.filter((h) => h.origin !== 'burst' && h.origin !== 'burst-sell' && (s.on || h.origin === 'strategy'));
  if (on.length) {
    const kept = Math.min(...on.map((h) => h.leverage));
    if (s.on && s.follow === true && price !== null && price > 0) {
      const own = leverageAtPrice(s, price);
      if (own > kept) return { leverage: own, why: 'follow', from: kept };
    }
    return { leverage: kept, why: 'held' };
  }
  return s.on ? { leverage: leverageAtPrice(s, price), why: 'price' } : { leverage: LEVERAGE_MOST, why: 'desk' };
}

/** For the signal's line: nothing at the desk's own 200x. */
export const saleLeverageWords = (x: { leverage: number; why: string; from?: number }): string =>
  (x.leverage === LEVERAGE_MOST && x.why !== 'follow' ? '' : ` · ${x.leverage}x ${x.why === 'held' ? '(the contract\'s: already sold on it)'
    : x.why === 'follow' ? `by its price (the contract moved up from ${x.from}x)` : 'by its price'}`);
