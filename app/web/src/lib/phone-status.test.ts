import { describe, expect, it, vi } from 'vitest';
import { phoneStatusReader, WHOLE_EVERY_MS } from '@/lib/phone-status';
import type { BriefStatus, Trade, TradeStatus } from '@/types/trade';

/** The phone's light reading (19 Dec 2026): totals every time, the trades whole when one changed or thirty seconds on. */
const t = (tradeId: string, over: Partial<Trade> = {}) => ({ tradeId, symbol: 'C-BTC-80000-071026', position: -1, alarm: null, updatedAt: 1, plan: { stopPrice: 25 }, live: { ask: 8, unrealisedPnl: 1 }, ...over }) as unknown as Trade;
const whole = (open: Trade[], balanceUsd = 1) => ({ balanceUsd, open }) as unknown as TradeStatus;
const brief = (open: Trade[], balanceUsd = 2) => ({ balanceUsd, open: open.map(({ tradeId, symbol, position, alarm, updatedAt }) => ({ tradeId, symbol, position, alarm, updatedAt, live: { unrealisedPnl: 2 } })) }) as unknown as BriefStatus;
const make = (open: Trade[]) => {
  const at = { now: 1_000_000 }; const server = { open };
  const read = { whole: vi.fn(async () => whole(server.open)), brief: vi.fn(async () => brief(server.open)) };
  return { at, server, read, status: phoneStatusReader(read, () => at.now) };
};

describe('phoneStatusReader', () => {
  it('[critical] light: the new totals, and each trade whole as last read', async () => {
    const { read, status } = make([t('a'), t('b')]);
    await status(1, true);
    expect(read.whole).toHaveBeenCalledTimes(1); // nothing kept yet
    const s = await status(1, true);
    expect(read.whole).toHaveBeenCalledTimes(1);
    expect(s.balanceUsd).toBe(2);
    expect(s.open.map((x) => [x.tradeId, x.plan!.stopPrice, x.live!.ask])).toEqual([['a', 25, 8], ['b', 25, 8]]);
  });

  it.each([
    ['a trade opened', [t('a'), t('b')]], ['a trade gone', []], ['saved since: a fill, a moved stop', [t('a', { updatedAt: 2 })]],
    ['an alarm raised', [t('a', { alarm: 'No stop' })]], ['its position changed', [t('a', { position: 0 })]],
  ])('[critical] %s: read whole in the same reading', async (_why, next) => {
    const { server, read, status } = make([t('a')]);
    await status(1, true);
    server.open = next;
    expect((await status(1, true)).open).toEqual(next);
    expect(read.whole).toHaveBeenCalledTimes(2);
    await status(1, true); // and light again after it
    expect(read.whole).toHaveBeenCalledTimes(2);
  });

  it('the same trades in another order is no change', async () => {
    const { server, read, status } = make([t('a'), t('b')]);
    await status(1, true);
    server.open = [t('b'), t('a')];
    await status(1, true);
    expect(read.whole).toHaveBeenCalledTimes(1);
  });

  it('[critical] read whole again after thirty seconds, for the prices the warnings use', async () => {
    const { at, read, status } = make([t('a')]);
    await status(1, true);
    at.now += WHOLE_EVERY_MS - 1; await status(1, true);
    expect(read.whole).toHaveBeenCalledTimes(1);
    at.now += 1; await status(1, true);
    expect(read.whole).toHaveBeenCalledTimes(2);
  });

  it('[critical] a screen that shows the trades always reads them whole; each account is kept apart; a failure is passed on', async () => {
    const { read, status } = make([t('a')]);
    await status(1, false); await status(1, false);
    expect(read.whole).toHaveBeenCalledTimes(2);
    expect(read.brief).not.toHaveBeenCalled();
    await status(2, true);
    expect(read.whole).toHaveBeenLastCalledWith(2);
    read.brief.mockRejectedValueOnce(new Error('gone'));
    await expect(status(1, true)).rejects.toThrow('gone');
  });
});
