import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Home's latest order from the day's last few (19 Dec 2026), never the wrong one. */
const json = vi.fn();
vi.mock('@/api/client', () => ({ json: (...a: unknown[]) => json(...a) }));
const { getLatestOrder } = await import('@/api/phone');
type O = { tradeId: string; openedAt: number; updatedAt: number };
/** The server: the last saved first, at most `limit`. */
const serve = (all: O[]) => json.mockImplementation(async (url: string) => ({
  trades: [...all].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, Number(new URLSearchParams(url.split('?')[1]).get('limit'))) }));
const limits = () => json.mock.calls.map((c) => new URLSearchParams(String(c[0]).split('?')[1]).get('limit'));
beforeEach(() => { json.mockReset(); });

describe('getLatestOrder', () => {
  it('[critical] twenty are enough while the last placed is among the last saved', async () => {
    serve(Array.from({ length: 400 }, (_, i) => ({ tradeId: `t${i}`, openedAt: i * 10, updatedAt: i * 10 + 5 })));
    expect((await getLatestOrder('2026-12-19', 2)).order!.tradeId).toBe('t399');
    expect(limits()).toEqual(['20']);
    expect(json.mock.calls[0]![0]).toContain('account=2');
  });
  it('[critical] sixty older ones closed after it: more are read until it is sure', async () => {
    const old = Array.from({ length: 60 }, (_, i) => ({ tradeId: `old${i}`, openedAt: i, updatedAt: 1_000 + i }));
    serve([...old, { tradeId: 'last', openedAt: 900, updatedAt: 900 }]);
    expect((await getLatestOrder('2026-12-19', null)).order!.tradeId).toBe('last');
    expect(limits()).toEqual(['20', '100']);
  });
  it('a short day is read once, and an empty one has none', async () => {
    serve([{ tradeId: 'a', openedAt: 1, updatedAt: 900 }, { tradeId: 'b', openedAt: 2, updatedAt: 800 }]);
    expect((await getLatestOrder('2026-12-19', null)).order!.tradeId).toBe('b');
    serve([]);
    expect((await getLatestOrder('2026-12-19', null)).order).toBeNull();
    expect(limits()).toEqual(['20', '20']);
  });
});
