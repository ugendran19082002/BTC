import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeSelection, elseWords, pickStrike, selectLegs, type Candidate } from '../../src/strategy/select.js';
import { DEFAULT_CONFIG, deltaProblem, sigmaProblem, type Strategy, type StrategyConfig } from '../../src/strategy/types.js';
import { cleanConfig } from '../../src/http/routes/strategy.routes.js';

/**
 * What gets sold, decided from the board alone.
 *
 * The premium rules are opposites and one click apart in the form, so the tests
 * that matter most are the ones that pin which strike each of them takes.
 */
const leg = (
  cp: 'C' | 'P', strike: number, sellPrice: number | null, pOtm: number | null,
  moneyness: Candidate['moneyness'] = 'OTM',
): Candidate => ({ cp, strike, sellPrice, pOtm, moneyness });

/** A board around spot 78,600: calls above, puts below, cheaper further out. */
const BOARD: Candidate[] = [
  leg('C', 78_600, 300, 0.50, 'ATM'),
  leg('C', 79_000, 60, 0.80),
  leg('C', 79_400, 30, 0.90),
  leg('C', 79_800, 18, 0.94),
  leg('C', 80_200, 12, 0.96),
  leg('C', 80_600, 7, 0.98),
  leg('C', 81_000, 3, 0.99),
  leg('P', 78_600, 300, 0.50, 'ATM'),
  leg('P', 78_200, 55, 0.81),
  leg('P', 77_800, 28, 0.91),
  leg('P', 77_400, 16, 0.95),
  leg('P', 77_000, 9, 0.97),
];

const cfg = (over: Partial<StrategyConfig> = {}): StrategyConfig => ({ ...DEFAULT_CONFIG, ...over });
const strat = (c: Partial<StrategyConfig> = {}): Strategy => ({
  id: 's', name: 'test', enabled: true, config: cfg(c), createdAt: 0, updatedAt: 0,
});

test('[critical] "at least" takes the furthest strike still paying it', () => {
  // $15 floor: 18 and 30 and 60 all pay it; the furthest is the cheapest of them.
  const got = pickStrike(BOARD, 'C', cfg({ premium: { mode: 'atLeast', usd: 15 } }));
  assert.equal(got?.strike, 79_800);
  assert.equal(got?.sellPrice, 18);
});

test('[critical] "at most" takes the richest strike under it', () => {
  const got = pickStrike(BOARD, 'C', cfg({ premium: { mode: 'atMost', usd: 15 } }));
  assert.equal(got?.strike, 80_200);
  assert.equal(got?.sellPrice, 12);
});

test('[critical] the two rules never pick the same strike on this board', () => {
  const a = pickStrike(BOARD, 'C', cfg({ premium: { mode: 'atLeast', usd: 15 } }));
  const b = pickStrike(BOARD, 'C', cfg({ premium: { mode: 'atMost', usd: 15 } }));
  assert.notEqual(a?.strike, b?.strike, 'one click apart in the form, and different trades');
  assert.ok(b!.strike > a!.strike, 'the cap rule sits further out');
});

test('an in-the-money strike is never sold, however well it pays', () => {
  const withItm = [...BOARD, leg('C', 78_000, 700, 0.20, 'ITM')];
  const got = pickStrike(withItm, 'C', cfg({ premium: { mode: 'atLeast', usd: 15 } }));
  assert.equal(got?.strike, 79_800);
});

test('a strike with no sellable price is skipped', () => {
  const board = [leg('C', 79_800, null, 0.94), leg('C', 80_200, 12, 0.96)];
  const got = pickStrike(board, 'C', cfg({ premium: { mode: 'atMost', usd: 15 } }));
  assert.equal(got?.strike, 80_200);
});

test('nothing paying the floor returns nothing rather than the nearest thing', () => {
  assert.equal(pickStrike(BOARD, 'C', cfg({ premium: { mode: 'atLeast', usd: 500 } })), null);
});

test('nothing under the cap returns nothing', () => {
  assert.equal(pickStrike(BOARD, 'C', cfg({ premium: { mode: 'atMost', usd: 1 } })), null);
});

/* ---------------------------------------------------- by strike, not price --- */

/*
 * The second rule, asked for on 12 September: name the strike instead of the
 * price. ATM, OTM 1..n, ITM 1..n -- and whatever it pays, that is the one sold.
 */
const byStrike = (strikeStep: number, over: Partial<StrategyConfig> = {}) =>
  cfg({ strikeRule: 'strict', strikeStep, ...over });

test('[critical] "by strike" takes the strike named, counting out from the money', () => {
  assert.equal(pickStrike(BOARD, 'C', byStrike(0))?.strike, 78_600, 'ATM');
  assert.equal(pickStrike(BOARD, 'C', byStrike(1))?.strike, 79_000, 'OTM 1');
  assert.equal(pickStrike(BOARD, 'C', byStrike(3))?.strike, 79_800, 'OTM 3');
});

test('[critical] a put counts outward downwards, so its OTM 1 is below the money', () => {
  assert.equal(pickStrike(BOARD, 'P', byStrike(0))?.strike, 78_600);
  assert.equal(pickStrike(BOARD, 'P', byStrike(1))?.strike, 78_200);
  assert.equal(pickStrike(BOARD, 'P', byStrike(4))?.strike, 77_000);
});

test('[critical] ITM 1 is the nearest strike in the money -- refused by the premium rule, allowed by this one', () => {
  const board = [...BOARD, leg('C', 78_200, 500, 0.30, 'ITM'), leg('C', 77_800, 900, 0.15, 'ITM')];
  assert.equal(pickStrike(board, 'C', byStrike(-1))?.strike, 78_200);
  assert.equal(pickStrike(board, 'C', byStrike(-2))?.strike, 77_800);
  // the same board, under the premium rule, still never sells one
  assert.equal(pickStrike(board, 'C', cfg({ premium: { mode: 'atLeast', usd: 15 } }))?.strike, 79_800);
});

test('[critical] it counts the strikes Delta listed, not grid steps', () => {
  // Delta lists $200 apart near the money and $400 out, and does not list every
  // step: with 79,400 missing, OTM 2 is the next one that exists.
  const gappy = BOARD.filter((l) => l.strike !== 79_400);
  assert.equal(pickStrike(gappy, 'C', byStrike(2))?.strike, 79_800);
});

test('a strike that is not on the board is refused, never substituted', () => {
  assert.equal(pickStrike(BOARD, 'C', byStrike(9)), null, 'only six calls are listed out');
  assert.equal(pickStrike(BOARD, 'C', byStrike(-1)), null, 'nothing in the money on this board');
});

test('a strike with no price does not take the slot', () => {
  const board = [leg('C', 79_000, null, 0.80), leg('C', 79_400, 30, 0.90)];
  assert.equal(pickStrike(board, 'C', byStrike(1))?.strike, 79_400);
});

test('[critical] the premium numbers are not read at all under a strict rule', () => {
  // $999 refuses every strike on this board under the premium rule.
  assert.equal(pickStrike(BOARD, 'C', byStrike(1, { premium: { mode: 'atLeast', usd: 999 } }))?.strike, 79_000);
});

test('the refusal names the strike that was asked for', () => {
  const sel = selectLegs(strat({ strikeRule: 'strict', strikeStep: 9 }), BOARD);
  assert.equal(sel.legs.length, 0);
  assert.match(sel.refusals.join(' '), /CE: no OTM 9 strike listed with a price/);
});

/* ------------------------------------------------------------- sizing --- */

test('both legs are sold, each at the strategy\'s own lots', () => {
  // atMost $15 -> C 80,200 and P 77,400.
  const sel = selectLegs(strat({ premium: { mode: 'atMost', usd: 15 }, lots: 10 }), BOARD);
  assert.equal(sel.legs.length, 2);
  assert.deepEqual(sel.legs.map((l) => l.lots), [10, 10]);
  assert.deepEqual(sel.refusals, []);
});

test('an empty board sells nothing rather than throwing', () => {
  const sel = selectLegs(strat(), []);
  assert.equal(sel.legs.length, 0);
  assert.equal(sel.refusals.length, 2);
});

/* --------------------------------------------------------------- words ---- */

test('the description names what was sold', () => {
  const sel = selectLegs(strat({ premium: { mode: 'atMost', usd: 15 }, lots: 10 }), BOARD);
  const s = describeSelection(sel);
  assert.match(s, /CE 80200 x10/);
  assert.match(s, /PE 77000 x10/);
});

test('each leg carries the offer beside its bid, so the spread it sold into is on the record', () => {
  const sel = selectLegs(strat({ legs: 'CE', premium: { mode: 'atMost', usd: 20 } }), [
    { ...leg('C', 79_800, 18, 0.94), ask: 18.6 },
  ]);
  assert.equal(describeSelection(sel), 'CE 79800 x10 @ 18, ask 18.6');
});

test('selling nothing still says why', () => {
  const sel = selectLegs(strat({ premium: { mode: 'atLeast', usd: 999 } }), BOARD);
  assert.match(describeSelection(sel), /nothing out of the money paying \$999/);
});

/**
 * The open-interest wall.
 *
 * Differently untested from the other two rules, and the code says so: the
 * premium rule carries a 733-day record, `strict` carries none but is only a
 * way of naming a strike a person already chose, and this one is a *claim* --
 * that the strike carrying the most open interest is a better one to sell.
 * Open interest is the thing `feature_screen.py` tested and rejected.
 *
 * So what is pinned here is that it does what it says, refuses cleanly when it
 * cannot, and never quietly reaches into the money.
 */
// A floor under every fixture's price: the rule now refuses a wall that does not pay.
const wall = (over: Partial<StrategyConfig> = {}): StrategyConfig =>
  ({ ...DEFAULT_CONFIG, strikeRule: 'oiWall', premium: { mode: 'atLeast', usd: 5 }, ...over }) as StrategyConfig;

const withOi = (cp: 'C' | 'P', strike: number, sellPrice: number, oi: number | null, moneyness: 'ITM' | 'ATM' | 'OTM' = 'OTM', emBuffer: number | null = 1) =>
  ({ cp, strike, sellPrice, pOtm: 0.98, moneyness, ask: sellPrice + 1, oi, emBuffer }) as Candidate;

test('[critical] takes the heaviest strike on that side', () => {
  const board = [
    withOi('C', 79_000, 20, 12_000),
    withOi('C', 80_000, 12, 425_000),
    withOi('C', 81_000, 6, 40_000),
  ];
  assert.equal(pickStrike(board, 'C', wall())?.strike, 80_000);
});

test('each side gets its own wall', () => {
  const board = [
    withOi('C', 80_000, 12, 425_000),
    withOi('P', 74_400, 14, 59_000),
    withOi('P', 73_000, 5, 9_000),
  ];
  assert.equal(pickStrike(board, 'C', wall())?.strike, 80_000);
  assert.equal(pickStrike(board, 'P', wall())?.strike, 74_400);
});

test('[critical] never reaches into the money, however heavy the wall', () => {
  // a short that starts in the money is a directional bet, not this strategy
  const board = [
    withOi('C', 70_000, 900, 9_000_000, 'ITM'),
    withOi('C', 80_000, 12, 1_000),
  ];
  assert.equal(pickStrike(board, 'C', wall())?.strike, 80_000);
});

test('[critical] a strike with no open interest to read is left out, not ranked last', () => {
  // absent is not zero: an unreadable strike must not win by default when
  // every other one is unreadable too
  const board = [withOi('C', 80_000, 12, null), withOi('C', 81_000, 6, null)];
  assert.equal(pickStrike(board, 'C', wall()), null);
});

test('a readable strike beats an unreadable one', () => {
  const board = [withOi('C', 80_000, 12, null), withOi('C', 81_000, 6, 500)];
  assert.equal(pickStrike(board, 'C', wall())?.strike, 81_000);
});

test('an unpriced strike is no more sellable under this rule than any other', () => {
  const board = [
    { cp: 'C' as const, strike: 80_000, sellPrice: null, pOtm: 0.98, moneyness: 'OTM' as const, oi: 9_000_000 },
    withOi('C', 81_000, 6, 500),
  ];
  assert.equal(pickStrike(board as Candidate[], 'C', wall())?.strike, 81_000);
});

test('the refusal says what was missing, not just that there was nothing', () => {
  const s = { id: 'x', name: 'wall', enabled: true, config: wall({ legs: 'both' }) } as unknown as Strategy;
  const out = selectLegs(s, [withOi('C', 80_000, 12, null)]);
  assert.equal(out.legs.length, 0);
  assert.ok(
    out.refusals.some((r) => /no wall within 2 expected moves that pays \$5/.test(r)),
    out.refusals.join(' | '),
  );
});

/*
 * 18 September, asked which pair the rule takes: 71,000 – 89,000 or 76,000 –
 * 77,800. It took the first -- the heaviest anywhere on the board, paying
 * $0.20 and $0.10. The wall is looked for inside the desk's level band now,
 * and it has to clear the premium floor like any other strike.
 */
test('[critical] the wall is the heaviest within reach, not the heaviest on the board', () => {
  const board = [
    withOi('C', 77_800, 24, 134_000, 'OTM', 1.9),
    withOi('C', 78_000, 20, 245_000, 'OTM', 2.4),      // heavier, just outside two expected moves
    withOi('C', 89_000, 0.1, 455_000, 'OTM', 11),      // the heaviest on the board, paying nothing
  ];
  assert.equal(pickStrike(board, 'C', wall({ premium: { mode: 'atLeast', usd: 15 } }))?.strike, 77_800);
  // a wider band lets the next one in
  assert.equal(pickStrike(board, 'C', wall({ premium: { mode: 'atLeast', usd: 15 } }), { wallWithinEm: 3 })?.strike, 78_000);
});

test('[critical] a wall that pays under the floor is a level, not a trade', () => {
  const board = [
    withOi('C', 78_000, 3, 245_000, 'OTM', 1.5),
    withOi('C', 77_400, 30, 60_000, 'OTM', 0.8),
  ];
  assert.equal(pickStrike(board, 'C', wall({ premium: { mode: 'atLeast', usd: 15 } }))?.strike, 77_400);
  // nothing in reach pays: stand aside, and say so
  const s = { id: 's', name: 's', enabled: true, createdAt: 0, updatedAt: 0, config: wall({ legs: 'CE', premium: { mode: 'atLeast', usd: 50 } }) };
  const sel = selectLegs(s as never, board, { wallWithinEm: 2 });
  assert.equal(sel.legs.length, 0);
  assert.match(sel.refusals[0]!, /no wall within 2 expected moves that pays \$50/);
});

test('a strike with no distance to read is not thrown out by the band', () => {
  const board = [withOi('C', 80_000, 20, 425_000, 'OTM', null)];
  assert.equal(pickStrike(board, 'C', wall({ premium: { mode: 'atLeast', usd: 15 } }))?.strike, 80_000);
});

/* ------------------------------------------------------------------ premium fallback */

/** A board where every out-of-the-money strike pays more than $20: the near ones only, on a wild day. */
const RICH: Candidate[] = [
  leg('C', 79_000, 90, 0.7), leg('C', 79_400, 62, 0.8), leg('C', 79_800, 44, 0.86), leg('C', 80_200, 31, 0.9),
  leg('P', 78_200, 85, 0.7), leg('P', 77_800, 48, 0.85), leg('P', 77_400, 26, 0.9),
];

test('[critical] at most $20 finds nothing, so the fallback takes the last strike at or below $50', () => {
  const c = cfg({ premium: { mode: 'atMost', usd: 20, fallbackUsd: 50 } });
  assert.equal(pickStrike(RICH, 'C', c)?.strike, 79_800, 'richest at or below 50: 44');
  assert.equal(pickStrike(RICH, 'P', c)?.strike, 77_800, 'richest at or below 50: 48');
});

test('[critical] the fallback is never used while the number itself finds a strike', () => {
  const c = cfg({ premium: { mode: 'atMost', usd: 20, fallbackUsd: 50 } });
  assert.equal(pickStrike(BOARD, 'C', c)?.sellPrice, 18, 'the $18 call is at or below $20 -- not the richer $30');
});

test('at least $20 finds nothing, so a lower fallback floor takes the furthest still paying it', () => {
  const thin: Candidate[] = [leg('C', 79_800, 14, 0.94), leg('C', 80_200, 11, 0.96), leg('C', 80_600, 6, 0.98)];
  const c = cfg({ premium: { mode: 'atLeast', usd: 20, fallbackUsd: 10 } });
  assert.equal(pickStrike(thin, 'C', c)?.sellPrice, 11);
});

test('no fallback is the rule as it always was: nothing found, nothing sold', () => {
  assert.equal(pickStrike(RICH, 'C', cfg({ premium: { mode: 'atMost', usd: 20 } })), null);
  assert.equal(pickStrike(RICH, 'C', cfg({ premium: { mode: 'atMost', usd: 20, fallbackUsd: null } })), null);
});

test('[critical] a leg sold on the fallback says so in the journal', () => {
  const sel = selectLegs(strat({ premium: { mode: 'atMost', usd: 20, fallbackUsd: 50 } }), RICH);
  assert.equal(sel.legs.length, 2);
  assert.ok(sel.legs.every((l) => l.fallbackUsd === 50));
  assert.match(describeSelection(sel), /CE 79800 x10 @ 44 \(fallback \$50\)/);
});

test('a leg found by the number itself carries no fallback mark', () => {
  const sel = selectLegs(strat({ premium: { mode: 'atMost', usd: 20, fallbackUsd: 50 } }), BOARD);
  assert.ok(sel.legs.every((l) => l.fallbackUsd === undefined));
  assert.doesNotMatch(describeSelection(sel), /fallback/);
});

test('when the fallback finds nothing either, the refusal names both numbers', () => {
  const sel = selectLegs(strat({ legs: 'CE', premium: { mode: 'atMost', usd: 20, fallbackUsd: 25 } }), RICH);
  assert.deepEqual(sel.refusals, ['CE: nothing out of the money at or below $20, nor $25']);
});


// --- the strike nearest the money, when it has no intrinsic value ----------

/**
 * 29 Sep 2026, 17:01 IST, spot 84,150: the board as the 17:01 strategy saw it.
 * 84,200 is the strike nearest spot, so both of its legs read ATM -- but the
 * call is above spot and worth nothing now. AlgoTest sold CE 84,200 at 7.58 and
 * PE 84,000 at 11.11; the desk skipped the call and went to 84,400 at 0.80.
 */
const AT_1701: Candidate[] = [
  leg('C', 84_000, 150, 0.30, 'ITM'),
  leg('C', 84_200, 7.6, 0.70, 'ATM'),
  leg('C', 84_400, 0.8, 0.97),
  leg('P', 84_200, 60, 0.30, 'ATM'),
  leg('P', 84_000, 9, 0.80),
  leg('P', 83_800, 2, 0.95),
];
const atMost42 = { strikeRule: 'premium', premium: { mode: 'atMost', usd: 42 } } as Partial<StrategyConfig>;

test('[critical] a call at the money but above spot is out of the money, and "at most" sells it', () => {
  const sel = selectLegs(strat(atMost42), AT_1701, { spot: 84_150 });
  assert.deepEqual(sel.legs.map((l) => `${l.cp} ${l.strike}`), ['C 84200', 'P 84000']);
});

test('[critical] a put at the money but above spot is in the money, and is never sold', () => {
  assert.equal(pickStrike(AT_1701, 'P', cfg(atMost42), { spot: 84_150 })?.strike, 84_000);
});

test('a strike exactly at spot is not out of the money on either side', () => {
  assert.equal(pickStrike(AT_1701, 'C', cfg(atMost42), { spot: 84_200 })?.strike, 84_400);
  assert.equal(pickStrike(AT_1701, 'P', cfg(atMost42), { spot: 84_200 })?.strike, 84_000);
});

test('without spot the nearest strike is left out, as it always was', () => {
  assert.equal(pickStrike(AT_1701, 'C', cfg(atMost42))?.strike, 84_400);
});

test('the open-interest rule may take the nearest strike too, when it has no intrinsic value', () => {
  const board = AT_1701.map((l) => ({ ...l, oi: l.strike === 84_200 ? 900 : 100, emBuffer: 0.1 }));
  const got = pickStrike(board, 'C', cfg({ strikeRule: 'oiWall', premium: { mode: 'atLeast', usd: 5 } }), { spot: 84_150 });
  assert.equal(got?.strike, 84_200);
});

// ------------------------------------------------------------ the nearest strike a premium rule may sell

/*
 * "At least OTM n" on a premium rule (4 Oct 2026). On BOARD the calls run
 * OTM 1 79,000 @ 60 · OTM 2 79,400 @ 30 · OTM 3 79,800 @ 18 · OTM 4 80,200 @ 12 ·
 * OTM 5 80,600 @ 7 · OTM 6 81,000 @ 3. The premium picks as it always did; its
 * pick stands at the floor or further out, and the floor's own strike is sold
 * when the pick sits nearer the money, or there is none.
 */
const floor = (mode: 'atLeast' | 'atMost', usd: number, minOtm: number | null, fallbackUsd: number | null = null) =>
  cfg({ premium: { mode, usd, fallbackUsd, minOtm } });

test('[critical] a premium pick further out than the floor stands: OTM 3 under "at least OTM 2" is sold as OTM 3', () => {
  // at least $15 picks 79,800 @ 18, the third strike out
  assert.equal(pickStrike(BOARD, 'C', floor('atLeast', 15, 2))?.strike, 79_800);
  assert.equal(pickStrike(BOARD, 'C', floor('atLeast', 15, 1))?.strike, 79_800);
});

test('[critical] a pick exactly at the floor stands: equal counts', () => {
  assert.equal(pickStrike(BOARD, 'C', floor('atLeast', 15, 3))?.strike, 79_800);
  assert.equal(pickStrike(BOARD, 'C', floor('atMost', 15, 4))?.strike, 80_200);
});

test('[critical] a pick nearer the money than the floor is replaced by the floor\'s own strike', () => {
  // at least $15 would sell OTM 3; the floor is OTM 5, so 80,600 @ 7 is sold -- whatever it pays
  const got = pickStrike(BOARD, 'C', floor('atLeast', 15, 5));
  assert.equal(got?.strike, 80_600);
  assert.equal(got?.sellPrice, 7);
  // at most $15 would sell OTM 4 @ 12; under OTM 6 it is 81,000 @ 3
  assert.equal(pickStrike(BOARD, 'C', floor('atMost', 15, 6))?.strike, 81_000);
  // and the put side counts down the board the same way: at least $15 picks OTM 3 (77,400), the floor is OTM 4
  assert.equal(pickStrike(BOARD, 'P', floor('atLeast', 15, 4))?.strike, 77_000);
});

test('[critical] no strike meets the premium at all: the floor\'s strike is sold rather than nothing', () => {
  assert.equal(pickStrike(BOARD, 'C', floor('atLeast', 500, null)), null, 'without a floor: nothing');
  assert.equal(pickStrike(BOARD, 'C', floor('atLeast', 500, 2))?.strike, 79_400);
});

test('the strike at the money, sold by a premium rule when it has no intrinsic value, is nearer than any floor', () => {
  // spot just under 78,600: the call there is out of the money and pays the most
  assert.equal(pickStrike(BOARD, 'C', floor('atLeast', 200, null), { spot: 78_550 })?.strike, 78_600);
  assert.equal(pickStrike(BOARD, 'C', floor('atLeast', 200, 1), { spot: 78_550 })?.strike, 79_000, 'OTM 1, not the money');
});

test('[critical] a floor beyond the last listed strike refuses the leg, and says why', () => {
  // four puts out of the money; OTM 6 is not on the board
  const sel = selectLegs(strat({ legs: 'PE', premium: { mode: 'atLeast', usd: 15, minOtm: 6 } }), BOARD);
  assert.deepEqual(sel.legs, []);
  assert.equal(sel.refusals[0], "PE: rule failed — the premium's strike 77400 @ 16 is nearer than OTM 6 — and the else strike OTM 6 is not listed with a price");
});

test('[critical] the run says when the floor chose the strike -- and does not call it the fallback', () => {
  // at most $2 finds nothing; the fallback, at most $10, finds OTM 5 @ 7; the floor is OTM 6
  const sel = selectLegs(strat({ legs: 'CE', lots: 3, premium: { mode: 'atMost', usd: 2, fallbackUsd: 10, minOtm: 6 } }), BOARD);
  assert.equal(sel.legs[0]!.strike, 81_000);
  assert.equal(sel.legs[0]!.minOtm, 6);
  assert.equal(sel.legs[0]!.fallbackUsd, undefined);
  assert.equal(sel.legs[0]!.elseOtm, 6);
  assert.equal(describeSelection(sel), 'CE 81000 x3 @ 3 (rule failed: the premium\'s strike 80600 @ 7 is nearer than OTM 6 — went to the else strike OTM 6)');
  // the premium's own pick, further out than the floor: no note at all
  const own = selectLegs(strat({ legs: 'CE', premium: { mode: 'atLeast', usd: 15, minOtm: 2 } }), BOARD);
  assert.equal(own.legs[0]!.minOtm, undefined);
  assert.equal(describeSelection(own), 'CE 79800 x10 @ 18');
  // a fallback pick at or beyond the floor is still said as the fallback
  const viaFb = selectLegs(strat({ legs: 'CE', premium: { mode: 'atMost', usd: 2, fallbackUsd: 10, minOtm: 5 } }), BOARD);
  assert.equal(viaFb.legs[0]!.strike, 80_600);
  assert.equal(viaFb.legs[0]!.fallbackUsd, 10);
  assert.equal(viaFb.legs[0]!.minOtm, undefined);
});

test('off -- null or absent -- is the premium rule as it always was', () => {
  for (const minOtm of [null, undefined]) {
    assert.equal(pickStrike(BOARD, 'C', cfg({ premium: { mode: 'atLeast', usd: 15, minOtm } }))?.strike, 79_800);
    assert.equal(pickStrike(BOARD, 'C', cfg({ premium: { mode: 'atMost', usd: 15, minOtm } }))?.strike, 80_200);
  }
});

test('a by-strike rule names its strike and does not read the floor', () => {
  assert.equal(pickStrike(BOARD, 'C', cfg({ strikeRule: 'strict', strikeStep: 1, premium: { mode: 'atLeast', usd: 15, minOtm: 5 } }))?.strike, 79_000);
});

// ------------------------------------------------------------ the else strike: its own, the same or a different one

/*
 * The else has a strike of its own (4 Oct 2026): "at least OTM 5, else OTM 6".
 * The rule and the else are two strikes, each named the way a by-strike rule
 * names one, and they may be equal or different. The else is read only when the
 * premium's strike does not meet the rule.
 */
const orElse = (mode: 'atLeast' | 'atMost', usd: number, minOtm: number, elseOtm: number | null | undefined) =>
  cfg({ premium: { mode, usd, fallbackUsd: null, minOtm, elseOtm } });

test('[critical] else further out than the rule: at least $15 picks OTM 3, the rule is OTM 5, the else sells OTM 6', () => {
  const got = pickStrike(BOARD, 'C', orElse('atLeast', 15, 5, 6));
  assert.equal(got?.strike, 81_000);
  assert.equal(got?.sellPrice, 3);
});

test('[critical] else equal to the rule sells the rule\'s own strike; an else nearer than the rule is sold as named', () => {
  assert.equal(pickStrike(BOARD, 'C', orElse('atLeast', 15, 5, 5))?.strike, 80_600);
  assert.equal(pickStrike(BOARD, 'C', orElse('atLeast', 15, 5, 2))?.strike, 79_400, 'OTM 2: nearer than the rule, and still what the else names');
});

test('[critical] a premium strike that meets the rule is sold, and the else is not read', () => {
  // at least $15 picks OTM 3; the rule is OTM 2 or OTM 3 -- met either way, whatever the else says
  assert.equal(pickStrike(BOARD, 'C', orElse('atLeast', 15, 2, 6))?.strike, 79_800);
  assert.equal(pickStrike(BOARD, 'C', orElse('atLeast', 15, 3, 1))?.strike, 79_800);
  const sel = selectLegs(strat({ legs: 'CE', premium: { mode: 'atLeast', usd: 15, minOtm: 3, elseOtm: 6 } }), BOARD);
  assert.equal(sel.legs[0]!.elseOtm, undefined);
  assert.equal(describeSelection(sel), 'CE 79800 x10 @ 18');
});

test('an else strike that was never named is the rule\'s own: a strategy saved before the else had one', () => {
  for (const elseOtm of [null, undefined]) assert.equal(pickStrike(BOARD, 'C', orElse('atLeast', 15, 5, elseOtm))?.strike, 80_600);
});

test('[critical] the run names the else strike and the rule it answered -- even when the else lands on the premium\'s own strike', () => {
  const far = selectLegs(strat({ legs: 'CE', lots: 3, premium: { mode: 'atLeast', usd: 15, minOtm: 5, elseOtm: 6 } }), BOARD);
  assert.deepEqual([far.legs[0]!.strike, far.legs[0]!.minOtm, far.legs[0]!.elseOtm], [81_000, 5, 6]);
  assert.deepEqual(far.legs[0]!.premiumPick, { strike: 79_800, price: 18 });
  assert.equal(describeSelection(far), 'CE 81000 x3 @ 3 (rule failed: the premium\'s strike 79800 @ 18 is nearer than OTM 5 — went to the else strike OTM 6)');
  // the premium picks OTM 3, the rule wants OTM 5, and the else names OTM 3: the same strike, sold by the else
  const same = selectLegs(strat({ legs: 'CE', lots: 3, premium: { mode: 'atLeast', usd: 15, minOtm: 5, elseOtm: 3 } }), BOARD);
  assert.deepEqual([same.legs[0]!.strike, same.legs[0]!.elseOtm], [79_800, 3]);
  assert.equal(describeSelection(same), 'CE 79800 x3 @ 18 (rule failed: the premium\'s strike 79800 @ 18 is nearer than OTM 5 — went to the else strike OTM 3)');
  // no strike met the premium at all: said as that, not as a strike that was too near
  const none = selectLegs(strat({ legs: 'CE', lots: 3, premium: { mode: 'atLeast', usd: 500, minOtm: 5, elseOtm: 6 } }), BOARD);
  assert.equal(none.legs[0]!.premiumPick, null);
  assert.equal(describeSelection(none), 'CE 81000 x3 @ 3 (rule failed: no strike met the premium — went to the else strike OTM 6)');
});

test('[critical] an else strike that is not on the board refuses the leg, and names it', () => {
  // puts: at least $15 picks OTM 3; the rule is OTM 4; the else, OTM 6, is not listed
  const sel = selectLegs(strat({ legs: 'PE', premium: { mode: 'atLeast', usd: 15, minOtm: 4, elseOtm: 6 } }), BOARD);
  assert.deepEqual(sel.legs, []);
  assert.equal(sel.refusals[0], "PE: rule failed — the premium's strike 77400 @ 16 is nearer than OTM 4 — and the else strike OTM 6 is not listed with a price");
  // and when the premium found nothing either, the refusal says that half too
  const nothing = selectLegs(strat({ legs: 'PE', premium: { mode: 'atLeast', usd: 500, fallbackUsd: 400, minOtm: 4, elseOtm: 6 } }), BOARD);
  assert.equal(nothing.refusals[0], 'PE: rule failed — nothing out of the money paying $500, nor $400 — and the else strike OTM 6 is not listed with a price');
  // the rule's own strike is listed, and is not sold: the else named another
  assert.equal(pickStrike(BOARD, 'P', orElse('atLeast', 15, 4, 4))?.strike, 77_000);
});

test('both sides read the same two strikes, each counted out from the money on its own side', () => {
  const sel = selectLegs(strat({ legs: 'both', lots: 1, premium: { mode: 'atMost', usd: 100, minOtm: 3, elseOtm: 4 } }), BOARD);
  // at most $100: the call at OTM 1 (60) and the put at OTM 1 (55) -- both nearer than OTM 3, both sold at OTM 4
  assert.deepEqual(sel.legs.map((l) => [l.cp, l.strike, l.elseOtm]), [['C', 80_200, 4], ['P', 77_000, 4]]);
});

/* ------------------------------------------------- by delta, by distance --- */

/*
 * Two more ways to name a strike (8 Oct 2026): by its delta, and by how far it
 * sits from BTC. Each asks one question of the board, out of the money only.
 */
const dleg = (cp: 'C' | 'P', strike: number, sellPrice: number | null, delta: number | null, moneyness: Candidate['moneyness'] = 'OTM'): Candidate =>
  ({ cp, strike, sellPrice, pOtm: null, moneyness, delta });

/** Spot 85,000. Calls above with a falling delta, puts below with a rising (negative) one. */
const GREEKS: Candidate[] = [
  dleg('C', 85_000, 400, 0.50, 'ATM'),
  dleg('C', 85_200, 300, 0.42),
  dleg('C', 85_600, 150, 0.24),
  dleg('C', 86_000, 70, 0.13),
  dleg('C', 86_400, 40, 0.10),
  dleg('C', 86_800, 22, 0.06),
  dleg('C', 87_200, 9, 0.03),
  dleg('P', 84_800, 310, -0.43),
  dleg('P', 84_400, 160, -0.25),
  dleg('P', 84_000, 75, -0.14),
  dleg('P', 83_600, 38, -0.09),
  dleg('P', 83_200, 20, -0.05),
];
const byDelta = (max: number) => cfg({ strikeRule: 'delta', delta: { max } });
const byDistance = (pct: number, scale: 'fixed' | 'time' = 'fixed') => cfg({ strikeRule: 'distance', distance: { pct, scale } });
const AT = { spot: 85_000 };

test('[critical] by delta sells the strike nearest the money whose delta is at or under the number', () => {
  assert.equal(pickStrike(GREEKS, 'C', byDelta(0.10), AT)?.strike, 86_400, '0.10 exactly meets "at or under 0.10"');
  assert.equal(pickStrike(GREEKS, 'C', byDelta(0.09), AT)?.strike, 86_800);
  assert.equal(pickStrike(GREEKS, 'C', byDelta(0.25), AT)?.strike, 85_600);
});

test('[critical] a put\'s delta is read as a size: -0.09 meets "at or under 0.10"', () => {
  assert.equal(pickStrike(GREEKS, 'P', byDelta(0.10), AT)?.strike, 83_600);
  assert.equal(pickStrike(GREEKS, 'P', byDelta(0.15), AT)?.strike, 84_000);
});

test('[critical] a strike with no delta is passed over, never sold as if it were far away', () => {
  const board = [dleg('C', 85_200, 300, null), dleg('C', 85_600, 150, 0), dleg('C', 86_000, 70, 0.13), dleg('C', 86_400, 40, 0.08)];
  assert.equal(pickStrike(board, 'C', byDelta(0.10), AT)?.strike, 86_400);
  assert.equal(pickStrike(board.slice(0, 2), 'C', byDelta(0.10), AT), null, 'nothing readable: nothing sold');
});

test('by delta never sells at or in the money, and refuses in words when nothing is far enough', () => {
  const itm = [...GREEKS, dleg('C', 84_600, 700, 0.05, 'ITM')];
  assert.equal(pickStrike(itm, 'C', byDelta(0.10), AT)?.strike, 86_400);
  const sel = selectLegs(strat({ strikeRule: 'delta', delta: { max: 0.01 }, legs: 'CE' }), GREEKS, AT);
  assert.deepEqual(sel.legs, []);
  assert.match(sel.refusals[0]!, /CE: no strike out of the money with a delta at or under 0\.01/);
  assert.match(selectLegs(strat({ strikeRule: 'delta', legs: 'CE' }), GREEKS, AT).refusals[0]!, /delta rule has no number set/);
});

test('[critical] by distance sells the strike nearest the money at least that far from BTC', () => {
  // 1% of 85,000 is 850: the first call at or past 85,850 is 86,000; the first put at or under 84,150 is 84,000.
  assert.equal(pickStrike(GREEKS, 'C', byDistance(1), AT)?.strike, 86_000);
  assert.equal(pickStrike(GREEKS, 'P', byDistance(1), AT)?.strike, 84_000);
  // 2% is 1,700: 86,800 is 1,800 away.
  assert.equal(pickStrike(GREEKS, 'C', byDistance(2), AT)?.strike, 86_800);
});

test('[critical] a distance that shrinks with the time left: 0.45 is 2.01% with 20 hours left and 0.64% with 2', () => {
  assert.equal(pickStrike(GREEKS, 'C', byDistance(0.45, 'time'), { ...AT, hoursToExpiry: 20 })?.strike, 86_800, '2.01% of 85,000 is 1,711');
  assert.equal(pickStrike(GREEKS, 'C', byDistance(0.45, 'time'), { ...AT, hoursToExpiry: 2 })?.strike, 85_600, '0.64% is 541');
  assert.equal(pickStrike(GREEKS, 'C', byDistance(0.45, 'time'), { ...AT, hoursToExpiry: 0 })?.strike, undefined, 'no time left asks for no distance: nothing is sold on it');
});

test('[critical] by distance picks nothing without BTC\'s price, or without the time left when it needs it', () => {
  assert.equal(pickStrike(GREEKS, 'C', byDistance(1)), null);
  assert.equal(pickStrike(GREEKS, 'C', byDistance(0.45, 'time'), AT), null);
  const sel = selectLegs(strat({ strikeRule: 'distance', distance: { pct: 0.45, scale: 'time' }, legs: 'PE' }), GREEKS, AT);
  assert.match(sel.refusals[0]!, /PE: the time left to the settlement is not known/);
  assert.match(selectLegs(strat({ strikeRule: 'distance', distance: { pct: 9, scale: 'fixed' }, legs: 'PE' }), GREEKS, AT).refusals[0]!,
    /PE: no strike listed with a price at least 9\.00% from BTC/);
});

test('the run\'s line says what the rule read at the strike it sold', () => {
  const d = selectLegs(strat({ strikeRule: 'delta', delta: { max: 0.10 }, legs: 'PE', lots: 2 }), GREEKS, AT);
  assert.equal(describeSelection(d), 'PE 83600 x2 @ 38 (delta 0.09)');
  const far = selectLegs(strat({ strikeRule: 'distance', distance: { pct: 0.45, scale: 'time' }, legs: 'CE', lots: 1 }), GREEKS, { ...AT, hoursToExpiry: 20 });
  assert.equal(describeSelection(far), 'CE 86800 x1 @ 22 (2.12% from BTC, rule 2.01%)');
  // A premium leg says nothing more than it did.
  assert.equal(describeSelection(selectLegs(strat({ strikeRule: 'premium', premium: { mode: 'atMost', usd: 40 }, legs: 'CE', lots: 1 }), GREEKS, AT)), 'CE 86400 x1 @ 40');
});

test('[critical] a strategy saved before either rule existed picks exactly as it did', () => {
  // No delta and no distance on the config, and deltas on the board: the premium rule does not read them.
  assert.equal(pickStrike(GREEKS, 'C', cfg({ strikeRule: 'premium', premium: { mode: 'atMost', usd: 50, fallbackUsd: 75, minOtm: 2, elseOtm: 2 } }), AT)?.strike, 86_400);
  assert.equal(pickStrike(BOARD, 'C', cfg({ premium: { mode: 'atLeast', usd: 15 } }))?.strike, 79_800);
});

/* ------------------------------------------------------------------ by σ (2 Dec 2026) --- */

/*
 * By σ: the strike nearest the money at least k expected moves from BTC. The board measures each strike's distance in
 * expected moves (`emBuffer`, spot x ATM IV x the root of the time left), so the rule reads it and nothing else.
 */
const sleg = (cp: 'C' | 'P', strike: number, sellPrice: number | null, emBuffer: number | null): Candidate =>
  ({ cp, strike, sellPrice, pOtm: null, moneyness: 'OTM', emBuffer });
/** Spot 85,000 with an expected move of 500: each 500 out is one σ. */
const SIGMAS: Candidate[] = [
  { ...sleg('C', 85_000, 400, 0), moneyness: 'ATM' },
  sleg('C', 85_500, 120, 1),
  sleg('C', 86_000, 40, 2),
  sleg('C', 86_400, 18, 2.8),
  sleg('C', 87_000, 6, 4),
  sleg('P', 84_600, 150, 0.8),
  sleg('P', 84_000, 45, 2),
  sleg('P', 83_500, 14, 3),
];
const bySigma = (k: number) => cfg({ strikeRule: 'sigma', sigma: { k } });

test('[critical] by σ sells the strike nearest the money at least k expected moves from BTC', () => {
  assert.equal(pickStrike(SIGMAS, 'C', bySigma(2), AT)?.strike, 86_000, '2.0σ exactly meets "at least 2σ"');
  assert.equal(pickStrike(SIGMAS, 'C', bySigma(1.75), AT)?.strike, 86_000);
  assert.equal(pickStrike(SIGMAS, 'C', bySigma(2.5), AT)?.strike, 86_400);
  assert.equal(pickStrike(SIGMAS, 'P', bySigma(2), AT)?.strike, 84_000);
  assert.equal(pickStrike(SIGMAS, 'P', bySigma(1), AT)?.strike, 84_000, 'the 0.8σ put is too near');
});

test('[critical] by σ passes over a strike whose distance is not known, and sells nothing when none is', () => {
  const board = [sleg('C', 85_500, 120, null), sleg('C', 86_000, 40, Number.NaN), sleg('C', 86_400, 18, 2.8)];
  assert.equal(pickStrike(board, 'C', bySigma(2), AT)?.strike, 86_400);
  assert.equal(pickStrike(board.slice(0, 2), 'C', bySigma(2), AT), null, 'no expected move on the board: nothing sold');
  assert.equal(pickStrike(SIGMAS, 'C', cfg({ strikeRule: 'sigma', sigma: null }), AT), null, 'no number set: nothing sold');
});

test('by σ refuses in words, and the run\'s line says how far out the strike it sold sat', () => {
  const none = selectLegs(strat({ strikeRule: 'sigma', sigma: { k: 3.5 }, legs: 'PE' }), SIGMAS, AT);
  assert.deepEqual(none.legs, []);
  assert.match(none.refusals[0]!, /PE: no strike listed with a price at least 3\.5σ \(expected moves\) from BTC/);
  assert.match(selectLegs(strat({ strikeRule: 'sigma', legs: 'CE' }), SIGMAS, AT).refusals[0]!, /the σ rule has no number set/);
  const sold = selectLegs(strat({ strikeRule: 'sigma', sigma: { k: 2.5 }, legs: 'CE', lots: 2 }), SIGMAS, AT);
  assert.equal(describeSelection(sold), 'CE 86400 x2 @ 18 (2.80σ from BTC, rule 2.5σ)');
});

test('[critical] a σ rule is kept on save, and dropped when the strategy picks by anything else', () => {
  assert.deepEqual(cleanConfig({ ...DEFAULT_CONFIG, strikeRule: 'sigma', sigma: { k: 1.75 } }).sigma, { k: 1.75 });
  assert.equal(cleanConfig({ ...DEFAULT_CONFIG, strikeRule: 'sigma', sigma: { k: 1.75 } }).strikeRule, 'sigma');
  assert.equal(cleanConfig({ ...DEFAULT_CONFIG, strikeRule: 'premium' }).sigma ?? null, null);
});

/* ------------------------------------------------------- the σ rule's else delta (3 Dec 2026) --- */

/*
 * Owner, 3 Dec 2026: when σ finds no strike, or none paying the minimum premium, sell the same side's strike nearest
 * the money at or under a delta instead of skipping the side. Off unless `elseDelta` is set.
 */
const eleg = (cp: 'C' | 'P', strike: number, sellPrice: number, emBuffer: number, delta: number): Candidate =>
  ({ ...sleg(cp, strike, sellPrice, emBuffer), delta });
/** The calls at 2σ pay $6; the 0.10-delta call pays $30; the puts at 2σ pay $14. */
const ELSE_BOARD: Candidate[] = [
  eleg('C', 85_500, 120, 1, 0.3),
  eleg('C', 85_800, 30, 1.6, 0.1),
  eleg('C', 86_000, 6, 2, 0.05),
  eleg('C', 86_400, 3, 2.8, 0.02),
  eleg('P', 84_600, 150, 0.8, -0.3),
  eleg('P', 84_000, 14, 2, -0.06),
];
const sigmaElse = (elseDelta: number | null, minPremiumUsd = 10) => cfg({ strikeRule: 'sigma', sigma: { k: 2, elseDelta }, minPremiumUsd });

test('[critical] the σ else is off unless set: σ picks exactly as before', () => {
  assert.equal(pickStrike(ELSE_BOARD, 'C', cfg({ strikeRule: 'sigma', sigma: { k: 2 }, minPremiumUsd: 10 }), AT)?.strike, 86_000);
  assert.equal(pickStrike(ELSE_BOARD, 'C', sigmaElse(null), AT)?.strike, 86_000, 'unticked (null): unchanged');
});

test('[critical] a σ strike under the minimum premium gives way to the same side\'s strike at or under the else delta', () => {
  assert.equal(pickStrike(ELSE_BOARD, 'C', sigmaElse(0.1), AT)?.strike, 85_800, 'σ call pays $6 < $10: the 0.10 call');
  assert.equal(pickStrike(ELSE_BOARD, 'P', sigmaElse(0.1), AT)?.strike, 84_000, 'σ put pays $14: σ stands');
  assert.equal(pickStrike(ELSE_BOARD, 'C', sigmaElse(0.1, 5), AT)?.strike, 86_000, 'σ call pays the $5 floor: σ stands');
  // σ finds nothing at all (3.5σ is past the board): the else still sells.
  assert.equal(pickStrike(ELSE_BOARD, 'C', cfg({ strikeRule: 'sigma', sigma: { k: 3.5, elseDelta: 0.1 }, minPremiumUsd: 10 }), AT)?.strike, 85_800);
  // Nothing at or under the delta pays the floor: σ's own answer, as before.
  assert.equal(pickStrike(ELSE_BOARD, 'C', sigmaElse(0.04), AT)?.strike, 86_000);
});

test('the σ else says what it did, and refuses in words when it finds nothing', () => {
  const sold = selectLegs(strat({ strikeRule: 'sigma', sigma: { k: 2, elseDelta: 0.1 }, minPremiumUsd: 10, legs: 'CE', lots: 2 }), ELSE_BOARD, AT);
  assert.equal(describeSelection(sold), 'CE 85800 x2 @ 30 (no 2σ strike paying the floor — else delta 0.10, at most 0.1)');
  const none = selectLegs(strat({ strikeRule: 'sigma', sigma: { k: 3.5, elseDelta: 0.04 }, minPremiumUsd: 10, legs: 'CE' }), ELSE_BOARD, AT);
  assert.deepEqual(none.legs, []);
  assert.match(none.refusals[0]!, /at least 3\.5σ \(expected moves\) from BTC, nor one at or under delta 0\.04 paying \$10/);
});

test('[critical] the σ else delta is kept on save, and checked', () => {
  assert.deepEqual(cleanConfig({ ...DEFAULT_CONFIG, strikeRule: 'sigma', sigma: { k: 2, elseDelta: 0.1 } }).sigma, { k: 2, elseDelta: 0.1 });
  assert.deepEqual(cleanConfig({ ...DEFAULT_CONFIG, strikeRule: 'sigma', sigma: { k: 2, elseDelta: null } }).sigma, { k: 2 });
  assert.equal(sigmaProblem({ k: 2, elseDelta: 0.1 }), null);
  assert.equal(sigmaProblem({ k: 2, elseDelta: null }), null);
  assert.match(sigmaProblem({ k: 2, elseDelta: 0 })!, /else delta/);
  assert.match(sigmaProblem({ k: 2, elseDelta: 0.6 })!, /else delta/);
});

// ------------------------------------------------------------ the nearest strike a delta rule may sell (18 Oct 2026)

/*
 * "Keep it at least this far out of the money", by delta too: the premium rule's own condition and else. On DELTAS the
 * calls run OTM 1 79,000 Δ0.20 · OTM 2 79,400 Δ0.10 · OTM 3 79,800 Δ0.06 · OTM 4 80,200 Δ0.04 · OTM 5 80,600 Δ0.02 ·
 * OTM 6 81,000 Δ0.01. The delta picks as it always did; its pick stands at the condition or further out, and the else
 * strike is sold when the pick sits nearer the money, or there is none.
 */
const DELTA_OF: Record<number, number> = { 78_600: 0.5, 79_000: 0.2, 79_400: 0.1, 79_800: 0.06, 80_200: 0.04, 80_600: 0.02, 81_000: 0.01 };
const DELTAS: Candidate[] = BOARD.filter((l) => l.cp === 'C').map((l) => ({ ...l, delta: DELTA_OF[l.strike]! }));
const deltaFloor = (max: number, minOtm?: number | null, elseOtm?: number | null) =>
  cfg({ strikeRule: 'delta', delta: { max, ...(minOtm !== undefined ? { minOtm } : {}), ...(elseOtm !== undefined ? { elseOtm } : {}) } });

test('[critical] by delta, at least OTM n: a pick at or past it stands; nearer the money, the else strike -- the condition\'s own, or another', () => {
  assert.equal(pickStrike(DELTAS, 'C', deltaFloor(0.1))?.strike, 79_400, 'no condition: Δ ≤ 0.10 is OTM 2');
  assert.equal(pickStrike(DELTAS, 'C', deltaFloor(0.1, null))?.strike, 79_400, 'off is no condition');
  assert.equal(pickStrike(DELTAS, 'C', deltaFloor(0.1, 2))?.strike, 79_400, 'at the condition: stands');
  assert.equal(pickStrike(DELTAS, 'C', deltaFloor(0.1, 1))?.strike, 79_400, 'further out than it: stands');
  assert.equal(pickStrike(DELTAS, 'C', deltaFloor(0.1, 4))?.strike, 80_200, 'nearer the money: the else, OTM 4 -- the condition\'s own');
  assert.equal(pickStrike(DELTAS, 'C', deltaFloor(0.1, 4, 6))?.strike, 81_000, 'an else of its own: OTM 6');
  assert.equal(pickStrike(DELTAS, 'C', deltaFloor(0.005)), null, 'nothing under the delta, no condition: nothing');
  assert.equal(pickStrike(DELTAS, 'C', deltaFloor(0.005, 3))?.strike, 79_800, 'nothing under the delta: the else rather than nothing');
});

test('[critical] by delta, the else is said where the trade is read -- the delta\'s own words -- and an else not listed is refused in words', () => {
  const sel = selectLegs(strat({ legs: 'CE', strikeRule: 'delta', delta: { max: 0.1, minOtm: 4, elseOtm: 5 } }), DELTAS);
  assert.equal(sel.legs[0]!.strike, 80_600);
  assert.deepEqual([sel.legs[0]!.minOtm, sel.legs[0]!.elseOtm, sel.legs[0]!.elseBy, sel.legs[0]!.premiumPick], [4, 5, 'delta', { strike: 79_400, price: 30 }]);
  assert.match(elseWords(sel.legs[0]!), /rule failed: the delta's strike 79400 @ 30 is nearer than OTM 4 — went to the else strike OTM 5/);
  const none = selectLegs(strat({ legs: 'CE', strikeRule: 'delta', delta: { max: 0.1, minOtm: 4, elseOtm: 9 } }), DELTAS);
  assert.equal(none.legs.length, 0);
  assert.match(none.refusals[0]!, /CE: rule failed — the delta's strike 79400 @ 30 is nearer than OTM 4 — and the else strike OTM 9 is not listed with a price/);
  // A premium rule's words are its own, as before.
  assert.match(elseWords(selectLegs(strat({ legs: 'CE', premium: { mode: 'atLeast', usd: 15, minOtm: 5 } }), BOARD).legs[0]!), /the premium's strike/);
});

test('[critical] by delta, the condition is held to the premium rule\'s own limits, in a delta rule\'s words -- and kept when saved', () => {
  assert.equal(deltaProblem({ max: 0.1, minOtm: 6, elseOtm: 6 }), null);
  assert.equal(deltaProblem({ max: 0.1 }), null);
  assert.match(deltaProblem({ max: 0.1, minOtm: 0 }) ?? '', /The nearest strike a delta rule may sell must be OTM 1 to OTM \d+, or switched off/);
  assert.match(deltaProblem({ max: 0.1, minOtm: 3, elseOtm: 99 }) ?? '', /The else strike must be OTM 1/);
  assert.match(deltaProblem({ max: 0.9, minOtm: 3 }) ?? '', /Delta must be between/);
  const saved = cleanConfig({ ...DEFAULT_CONFIG, strikeRule: 'delta', delta: { max: 0.1, minOtm: 6 } });
  assert.deepEqual(saved.delta, { max: 0.1, minOtm: 6, elseOtm: 6 }, 'the else written beside its condition, as a premium rule\'s');
  assert.deepEqual(cleanConfig({ ...DEFAULT_CONFIG, strikeRule: 'delta', delta: { max: 0.1, minOtm: null, elseOtm: 4 } }).delta, { max: 0.1 }, 'off: no keys at all');
});

// ------------------------------------------------------------ a delta rule's premium cap (30 Nov 2026)

/*
 * Owner, 30 Nov 2026: "delta 0.14 and below, premium 45 and below -- not below 45, take the strike that is". On GREEKS
 * the call at Δ ≤ 0.14 is 86,000 @ 70: over a $45 cap, so the first strike further out paying $45 or less, 86,400 @ 40.
 */
const deltaCap = (max: number, premiumMax?: number | null, more: { minOtm?: number; elseOtm?: number } = {}) =>
  cfg({ strikeRule: 'delta', delta: { max, ...more, ...(premiumMax !== undefined ? { premiumMax } : {}) } });

test('[critical] by delta with a premium cap: over the cap, the first strike further out paying it or less; under, as before', () => {
  assert.equal(pickStrike(GREEKS, 'C', deltaCap(0.14), AT)?.strike, 86_000, 'off: the delta\'s strike, whatever it pays');
  assert.equal(pickStrike(GREEKS, 'C', deltaCap(0.14, null), AT)?.strike, 86_000, 'null is off');
  assert.equal(pickStrike(GREEKS, 'C', deltaCap(0.14, 45), AT)?.strike, 86_400, '70 is over 45: out to 86,400 @ 40');
  assert.equal(pickStrike(GREEKS, 'C', deltaCap(0.14, 70), AT)?.strike, 86_000, 'exactly the cap stands');
  assert.equal(pickStrike(GREEKS, 'C', deltaCap(0.14, 30), AT)?.strike, 86_800, 'two strikes out: 22');
  assert.equal(pickStrike(GREEKS, 'P', deltaCap(0.15, 45), AT)?.strike, 83_600, 'a put the same way, down the board');
  assert.equal(pickStrike(GREEKS, 'C', deltaCap(0.14, 5), AT), null, 'nothing out there pays $5 or less: nothing');
  assert.equal(pickStrike(GREEKS, 'C', deltaCap(0.08, 45), AT)?.strike, 86_800, 'never nearer the money than the delta allows');
});

test('[critical] the cap is put to the strike finally named: with "at least OTM n", the else is held to it too', () => {
  assert.equal(pickStrike(DELTAS, 'C', deltaCap(0.1, 15))?.strike, 80_200, 'Δ0.10 is OTM 2 @ 30: out to OTM 4 @ 12');
  assert.equal(pickStrike(DELTAS, 'C', deltaCap(0.1, 15, { minOtm: 3, elseOtm: 3 }))?.strike, 80_200, 'the capped strike is past OTM 3: it stands');
  assert.equal(pickStrike(DELTAS, 'C', deltaCap(0.1, 15, { minOtm: 5, elseOtm: 5 }))?.strike, 80_600, 'nearer than OTM 5: the else, under the cap');
  assert.equal(pickStrike(DELTAS, 'C', deltaCap(0.2, 50, { minOtm: 1, elseOtm: 1 }))?.strike, 79_400, 'OTM 1 pays 60: out to 79,400 @ 30');
});

test('[critical] the cap\'s move is said where the trade is read, a cap with nothing under it is refused in words, and it is kept when saved', () => {
  const sel = selectLegs(strat({ legs: 'CE', lots: 2, strikeRule: 'delta', delta: { max: 0.14, premiumMax: 45 } }), GREEKS, AT);
  assert.deepEqual([sel.legs[0]!.strike, sel.legs[0]!.premiumMax, sel.legs[0]!.capFrom], [86_400, 45, { strike: 86_000, price: 70 }]);
  assert.equal(describeSelection(sel), 'CE 86400 x2 @ 40 (delta 0.10 · 86000 @ 70 over the $45 cap — went further out)');
  const kept = selectLegs(strat({ legs: 'CE', lots: 2, strikeRule: 'delta', delta: { max: 0.14, premiumMax: 80 } }), GREEKS, AT);
  assert.equal(describeSelection(kept), 'CE 86000 x2 @ 70 (delta 0.13)', 'under the cap: nothing more said');
  const none = selectLegs(strat({ legs: 'CE', strikeRule: 'delta', delta: { max: 0.14, premiumMax: 5 } }), GREEKS, AT);
  assert.equal(none.legs.length, 0);
  assert.match(none.refusals[0]!, /CE: the delta's strike 86000 @ 70 is over the \$5 premium cap, and no strike further out pays \$5 or less/);

  assert.equal(deltaProblem({ max: 0.14, premiumMax: 45 }), null);
  assert.equal(deltaProblem({ max: 0.14, premiumMax: null }), null);
  assert.match(deltaProblem({ max: 0.14, premiumMax: 0 }) ?? '', /The premium cap must be above \$0/);
  assert.match(deltaProblem({ max: 0.14, premiumMax: Number.NaN }) ?? '', /The premium cap must be above \$0/);
  assert.deepEqual(cleanConfig({ ...DEFAULT_CONFIG, strikeRule: 'delta', delta: { max: 0.14, premiumMax: 45 } }).delta, { max: 0.14, premiumMax: 45 });
  assert.deepEqual(cleanConfig({ ...DEFAULT_CONFIG, strikeRule: 'delta', delta: { max: 0.14, premiumMax: null } }).delta, { max: 0.14 }, 'off: no key');
});
