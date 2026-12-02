import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, SIDES_BOTH_OFF, sideOn, validateConfig, type StrategyConfig } from '../../src/strategy/types.js';
import { ownSignal } from '../../src/report/signal-backtest.js';

/**
 * The sides a signal strategy sells (owner, 2 Dec 2026: "in a strategy, enable / disable the PE side and the CE side --
 * PE on, only PE taken; every strategy's form; default both on"). Absent is on, so every strategy saved before trades
 * both as ever; both off is refused.
 */

const rule = { mode: 'single' as const, tf: '5m' as const, methods: ['breakout'], target: 'tp1' as const, maxOpen: 1 };
const cfg = (sides?: unknown): Partial<StrategyConfig> => ({ ...DEFAULT_CONFIG, trigger: 'signal', strikeRule: 'delta', delta: { max: 0.13 }, signal: { ...rule, ...(sides === undefined ? {} : { sides }) } as any });

test('[critical] a side is on unless switched off -- a strategy without the field sells both', () => {
  assert.equal(sideOn(undefined, 'CE'), true);
  assert.equal(sideOn({}, 'PE'), true);
  assert.equal(sideOn({ sides: {} }, 'CE'), true);
  assert.equal(sideOn({ sides: { pe: false } }, 'PE'), false);
  assert.equal(sideOn({ sides: { pe: false } }, 'CE'), true);
  assert.equal(sideOn({ sides: { ce: false, pe: true } }, 'CE'), false);
});

test('[critical] both sides off is refused; each side is on or off; absent is fine', () => {
  const has = (c: Partial<StrategyConfig>, m: string) => validateConfig(c).includes(m);
  assert.equal(has(cfg({ ce: false, pe: false }), SIDES_BOTH_OFF), true);
  assert.equal(has(cfg({ ce: 'no' }), 'The CE side and the PE side are each on or off.'), true);
  for (const ok of [undefined, { ce: true, pe: true }, { pe: false }, { ce: false }]) {
    const bad = validateConfig(cfg(ok)).filter((m) => /side/i.test(m) && !/strike/i.test(m));
    assert.deepEqual(bad, [], JSON.stringify(ok));
  }
});

test('[critical] the backtest and the replay hold to it: a signal on a side switched off is not the strategy\'s own', () => {
  const st = (sides?: { ce?: boolean; pe?: boolean }) => ({ id: 's', name: 'S', enabled: true, createdAt: 0, updatedAt: 0, config: cfg(sides) } as any);
  const sig = (dir: 1 | -1) => ({ mode: 'single', tf: '5m', method: 'breakout', filledAt: 0, dir } as any);
  assert.equal(ownSignal(st())(sig(1)), true, 'a BUY sells the PE');
  assert.equal(ownSignal(st({ pe: false }))(sig(1)), false, 'PE off: the BUY is not its own');
  assert.equal(ownSignal(st({ pe: false }))(sig(-1)), true, 'PE off: the SELL (a CE sale) still is');
  assert.equal(ownSignal(st({ ce: false }))(sig(-1)), false);
});
