import { after, test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * The burst sell (owner, 17 Dec 2026: "burst buy maari burst Sell menu vachu build panu, add Leverage 20×"): at the burst
 * buy's bursts the OTHER side's deep option is sold. Here on paper; live: burst-sell-live.test.ts.
 */

const S = await import('../../src/strategy/burst-sell.js');
const W = await import('../../src/trading/burst-sell.js');
const { closePool, query, rows } = await import('../../src/db/pool.js');
after(async () => { W.stopBurstSellWatch(); await closePool(); });

const IST = (day: string, hm: string) => Date.parse(`${day}T${hm}:00+05:30`);
const on = { ...S.BURST_SELL_DEFAULT, on: true, hits: 100, flowMax: 7 };
const near = (a: number, b: number, why?: string) => assert.ok(Math.abs(a - b) < 1e-6, `${why ?? ''} ${a} is not ${b}`);

test('[critical] the setting: off until set, paper until live is chosen, every number checked; a bad one reads as off', () => {
  assert.equal(S.BURST_SELL_DEFAULT.on, false);
  assert.equal(S.BURST_SELL_DEFAULT.leverage, 20);
  assert.deepEqual(S.burstSellProblems(on), []);
  assert.equal(S.BURST_SELL_DEFAULT.mode, 'paper');
  assert.deepEqual(S.burstSellProblems({ ...on, mode: 'live' }), []);
  assert.deepEqual(S.burstSellProblems({ ...on, mode: 'real' }), ['The mode is paper or live.']);
  assert.deepEqual(S.burstSellProblems(null), ['Give the switch and the numbers.']);
  for (const [bad, why] of [
    [{ hits: 5 }, /hits are a whole number/], [{ windowMin: 0 }, /counted over/], [{ volMax: 0.1 }, /volume line/], [{ moveMax: 60 }, /4-hour move/],
    [{ move15Max: 30 }, /15-minute move/], [{ ivMax: 0 }, /IV line/], [{ flowMax: -1 }, /flow line/], [{ blowMax: -5 }, /blown-up/], [{ delta: 1 }, /delta is 0\.50 to 0\.99/], [{ leverage: 250 }, /leverage/], [{ leverage: 20.5 }, /leverage/], [{ lots: 0 }, /lots/],
    [{ stopPct: 0 }, /stop is 5% to 300%/], [{ costAfterPct: 99 }, /price sold after/], [{ trail: { afterPct: 30 } }, /trail starts/], [{ targetPct: 100 }, /target/],
    [{ accounts: [] }, /accounts/], [{ accounts: [1, 1] }, /accounts/], [{ lastEntry: '25:00' }, /last sale is a time/], [{ firstEntry: '15:00' }, /before the last sale/],
    [{ sizeByTime: [{ until: '11:00', pct: 150 }] }, /./], [{ rearmMin: -1 }, /Again/],
    [{ maxOpen: 0 }, /most open at once/], [{ maxOpen: 1.5 }, /most open at once/], [{ maxPerDay: 0 }, /most sales a day/], [{ maxPerDay: '2' }, /most sales a day/],
  ] as const) assert.match(S.burstSellProblems({ ...on, ...bad }).join(' '), why, JSON.stringify(bad));
  assert.deepEqual(S.burstSellProblems({ ...on, costAfterPct: null, trail: null, targetPct: 40, sizeByTime: null, firstEntry: null }), []);
  assert.deepEqual(S.parseBurstSell(JSON.stringify(on)), on);
  assert.deepEqual(S.parseBurstSell(JSON.stringify({ ...on, mode: 'live' })), { ...on, mode: 'live' });
  assert.deepEqual(S.parseBurstSell(JSON.stringify({ ...on, mode: 'real' })), S.BURST_SELL_DEFAULT, 'a mode that will not read is off, never live');
  assert.deepEqual(S.parseBurstSell('{'), S.BURST_SELL_DEFAULT);
  assert.deepEqual(S.parseBurstSell(null), S.BURST_SELL_DEFAULT);
  assert.deepEqual(S.keptBurstSell({ ...on, accounts: [3, 1], extra: 1 } as never), { ...on, accounts: [1, 3] });
  // Its own trigger (17 Dec 2026): a setting kept when it followed the burst buy's rules reads with the trigger before, checks off.
  const { hits: _h, windowMin: _w, flowMax: _f, blowMax: _b, volMax: _v, moveMax: _m, move15Max: _m15, ivMax: _i, ...old } = on;
  const read = S.parseBurstSell(JSON.stringify({ ...old, bursts: 'both' }));
  assert.deepEqual([read.on, read.hits, read.windowMin, read.flowMax, read.volMax, read.moveMax, read.move15Max, read.ivMax, 'bursts' in read], [true, 100, 3, null, null, null, null, null, false]);
  assert.deepEqual(S.burstSellProblems({ ...old, bursts: 1 }), []);
});

test('the strike: the other side\'s, of the session\'s contract, nearest the delta and within 0.10 of it, with a bid and an offer', () => {
  assert.equal(S.sellSideOf('PE'), 'CE');
  assert.equal(S.sellSideOf('CE'), 'PE');
  const r = (symbol: string, delta: number | null, bid: number | null = 1300, ask: number | null = 1310) => ({ symbol, bid, ask, delta, spot: 45300 });
  const book = [r('C-BTC-44000-151226', 0.97), r('C-BTC-43800-151226', 0.985, null), r('C-BTC-43000-161226', 0.98), r('P-BTC-46600-151226', -0.98), r('C-BTC-44600-151226', 0.85)];
  assert.equal(S.pickSellStrike(book, 'CE', '151226', 0.98)?.symbol, 'C-BTC-44000-151226', 'no bid: not a strike to sell');
  assert.equal(S.pickSellStrike(book, 'PE', '151226', 0.98)?.symbol, 'P-BTC-46600-151226');
  assert.equal(S.pickSellStrike(book, 'CE', '151226', 0.7), null, 'nothing within 0.10');
});

test('[critical] the delta to take instead (17 Dec 2026, "0.9 if kedikala 0.8 edu"): only where no strike is near the delta; blank, skipped as before', () => {
  const r = (symbol: string, delta: number, bid: number | null = 900) => ({ symbol, bid, ask: 910, delta, spot: 45300 });
  const deep = r('C-BTC-44200-151226', 0.91), mid = r('C-BTC-44600-151226', 0.78), low = r('C-BTC-44800-151226', 0.66);
  const pick = (book: ReturnType<typeof r>[], s: { delta: number; deltaElse?: number | null }) => S.pickSell(book, 'CE', '151226', s)?.symbol ?? null;
  const both = { delta: 0.9, deltaElse: 0.8 };
  assert.equal(pick([mid, low, deep], both), deep.symbol, 'there: the delta itself');
  assert.equal(pick([mid, low, { ...deep, bid: null }], both), mid.symbol, 'no buyer on it: the one nearest 0.8');
  assert.equal(pick([mid, low], { delta: 0.9 }), null, 'none set: skipped');
  assert.equal(pick([mid, low], { delta: 0.9, deltaElse: null }), null);
  assert.equal(pick([low], both), null, 'nothing within 0.10 of either');
  assert.equal(S.sellDeltaWords(both), 'delta 0.9 or 0.8');
  // Three in turn ("0.98, else 0.9 else 0.8"): each only where the one before has none.
  const three = { delta: 0.98, deltaElse: 0.9, deltaElse2: 0.8 }, top = r('C-BTC-44000-151226', 0.97), nine = r('C-BTC-44400-151226', 0.85);
  const pick3 = (book: ReturnType<typeof r>[]) => S.pickSell(book, 'CE', '151226', three)?.symbol ?? null;
  assert.deepEqual([pick3([mid, nine, top]), pick3([mid, nine]), pick3([mid, low]), pick3([low])], [top.symbol, nine.symbol, mid.symbol, null]);
  assert.equal(S.sellDeltaWords(three), 'delta 0.98 or 0.9 or 0.8');
  assert.deepEqual(S.parseBurstSell(JSON.stringify({ ...S.BURST_SELL_DEFAULT, ...three })), { ...S.BURST_SELL_DEFAULT, ...three });
  for (const bad of [{ deltaElse2: 0.9 }, { deltaElse2: 0.95 }, { deltaElse2: 0.3 }, { deltaElse: null }]) assert.match(S.burstSellProblems({ ...S.BURST_SELL_DEFAULT, ...three, ...bad }).join(' '), /last delta to take/, JSON.stringify(bad));
  // Kept with the setting, checked, and missing in one saved before it.
  const set = { ...S.BURST_SELL_DEFAULT, ...both };
  assert.deepEqual(S.parseBurstSell(JSON.stringify(set)), set);
  assert.equal('deltaElse' in S.parseBurstSell(JSON.stringify({ ...set, deltaElse: null })), false);
  for (const bad of [0.9, 0.95, 0.4, '0.8']) assert.match(S.burstSellProblems({ ...set, deltaElse: bad }).join(' '), /delta to take instead/, String(bad));
});

test('[critical] the stop: 40% over the sale, the sale price once 30% under, then 50% over the lowest offer; only ever down', () => {
  const liq = S.sellLiquidation(1000, 45000, 20);
  near(liq!, 1000 + 45000 * 0.5 / 20);
  assert.equal(S.sellStopAt(on, 1000, liq, 1000), 1400);
  assert.equal(S.sellStopAt(on, 1000, liq, 701), 1400);
  assert.equal(S.sellStopAt(on, 1000, liq, 700), 1000, '30% under: no worse than the price sold');
  assert.equal(S.sellStopAt(on, 1000, liq, 600), 900);
  assert.equal(S.sellStopAt(on, 1000, liq, 200), 300);
  let last = Infinity;
  for (let low = 1000; low > 10; low -= 10) { const s = S.sellStopAt(on, 1000, liq, low); assert.ok(s <= last); last = s; }
  const t = IST('2026-12-15', '10:03'), end = IST('2026-12-15', '17:29');
  const out = (ask: number, low: number, at = t, s = on) => S.sellExitAt(s, 1000, liq, low, ask, at, end);
  assert.equal(out(1399, 1000), null);
  assert.equal(out(1400, 1000), 'stop');
  assert.equal(out(1000, 700), 'cost');
  assert.equal(out(900, 600), 'trail');
  assert.equal(out(899, 600), null);
  assert.equal(out(10, 600), null, 'no target: held');
  assert.equal(out(600, 900, t, { ...on, targetPct: 40 }), 'target');
  assert.equal(out(500, 600, end), 'end');
  assert.equal(out(2200, 1000), 'liquidation', 'a jump past the stop and the close-out');
});

test('[critical] the leverage: at 200× the stop is held inside the close-out, whatever its %; at 20× the 40% stop fits', () => {
  // A deep option at 1,300 with BTC at 45,000: closed out +112.5 points at 200×, +1,125 at 20×.
  const at200 = S.sellLiquidation(1300, 45000, 200)!, at20 = S.sellLiquidation(1300, 45000, 20)!;
  near(at200, 1412.5); near(at20, 2425);
  near(S.sellStopStart(on, 1300, at200), 1300 + 112.5 * 0.9);
  near(S.sellStopStart(on, 1300, at20), 1820);
  assert.ok(S.sellStopStart({ stopPct: 300 }, 1300, at20) < at20);
});

// ---- the watcher
const day = '2026-12-15';
const t0 = IST(day, '10:00'), sellAt = IST(day, '10:03');
const SYM = 'C-BTC-44000-151226';
const BOOK = [{ symbol: SYM, bid: 1300, ask: 1310, delta: 0.98, spot: 45300 }, { symbol: 'P-BTC-46600-151226', bid: 1320, ask: 1330, delta: -0.98, spot: 45300 }];
const calm = async (from: number, to: number) => { const out = []; for (let a = from; a < to; a += 60_000) out.push({ at: a, buy: 50, sell: 50 }); return out; };
function watcher(o: { setting?: object; accounts?: number[]; now?: () => number; book?: typeof BOOK; bookAt?: (at: number) => typeof BOOK; iv?: number | null; offers?: { at: number; ask: number | null; spot: number | null }[]; inCharge?: boolean } = {}) {
  return W.startBurstSellWatch({
    now: o.now ?? (() => t0), setting: () => ({ ...on, ...o.setting }) as typeof on, accounts: () => o.accounts ?? [1, 2],
    inCharge: () => o.inCharge ?? true, flow: calm, book: async (at) => o.bookAt?.(at) ?? o.book ?? BOOK,
    ...(o.iv !== undefined ? { iv: async () => o.iv ?? null } : {}),
    offers: async (_s, after2, upTo) => (o.offers ?? []).filter((q) => q.at > after2 && q.at <= upTo),
  });
}
type Kept = { broker_account_id: string | null; rule_no: number; move15: number | null; iv: number | null; burst_side: string; side: string; status: string; skip_why: string | null; symbol: string | null; lots: number | null; entry: number | null; margin_usd: number | null; liq: number | null; exit: number | null; exit_why: string | null; net_inr: number | null; low: number | null };
const kept = () => rows<Kept>('SELECT * FROM burst_sells ORDER BY id');
const clear = async () => { await W.burstSellSchema(); await query('DELETE FROM burst_sells'); };

test('[critical] puts stopped out: a deep call sold on each account at the bid, lots by time, its margin at 20× and close-out kept; one sale a burst, its own trigger', async () => {
  await clear();
  const w = watcher();
  for (let i = 0; i < 100; i++) w.noteClose(t0 + i * 1_000, 'PE', i % 2 ? 'stop_loss' : null, i % 2 ? null : 'BTC move exit: BTC 0.8% down in 10 min');
  for (let i = 0; i < 100; i++) w.noteClose(t0 + i * 1_000, 'CE', 'take_profit', null);
  const r = w.reading(t0 + 100_000);
  assert.deepEqual([r.need, r.windowMin, r.hits.PE, r.hits.CE, r.lastTrigger.PE !== null], [100, 3, 100, 0, true]);
  w.stop();
  // The same burst judged twice at once: sold once.
  await Promise.all([w.sell('PE', t0 + 99_000, 100, sellAt), w.sell('PE', t0 + 99_000, 100, sellAt)]);
  const a = await kept();
  assert.deepEqual(a.map((x) => [Number(x.broker_account_id), x.rule_no, x.burst_side, x.side, x.status, x.symbol, x.lots, x.entry]), [
    [1, 0, 'PE', 'CE', 'open', SYM, 15, 1300], [2, 0, 'PE', 'CE', 'open', SYM, 15, 1300]]);
  near(a[0]!.liq!, 1300 + 45300 * 0.5 / 20);
  near(a[0]!.margin_usd!, 45300 / 20 * 0.001 * 15, 'margin: BTC ÷ 20 a lot');
  // Again within 30 minutes: not sold, and no second record.
  await w.sell('PE', t0 + 20 * 60_000, 100, sellAt + 20 * 60_000);
  assert.equal((await kept()).length, 2);
  // The other side is its own burst; after 11:00 the plain lots.
  await w.sell('CE', t0 + 70 * 60_000, 100, sellAt + 70 * 60_000);
  assert.deepEqual((await kept()).slice(2).map((x) => [x.side, x.symbol, x.lots]), [['PE', 'P-BTC-46600-151226', 10], ['PE', 'P-BTC-46600-151226', 10]]);
  await clear();
});

test('[critical] the limits (18 Dec 2026, "max limit 2"): kept with the setting, blank none; an account at either sells no more, said; the others still do', async () => {
  const lim = { maxOpen: 2, maxPerDay: 3 };
  assert.deepEqual(S.parseBurstSell(JSON.stringify({ ...on, ...lim })), { ...on, ...lim });
  assert.equal('maxOpen' in S.parseBurstSell(JSON.stringify({ ...on, maxOpen: null, maxPerDay: null })), false);
  assert.equal(S.sellLimitFail({}, { open: 50, today: 50 }), null, 'none set: no limit, as before');
  assert.equal(S.sellLimitFail(lim, { open: 1, today: 2 }), null);
  assert.match(S.sellLimitFail(lim, { open: 2, today: 2 })!, /2 open now, the most at once is 2/);
  assert.match(S.sellLimitFail(lim, { open: 0, today: 3 })!, /3 sold today, the most a day is 3/);

  await clear();
  const MIN = 60_000;
  const go = (w: ReturnType<typeof watcher>, side: 'PE' | 'CE', min: number) => w.sell(side, t0 + min * MIN, 100, sellAt + min * MIN);
  const said = async () => (await kept()).map((x) => [x.broker_account_id === null ? null : Number(x.broker_account_id), x.status, x.skip_why]);
  // At most 1 open: the second burst is one record, no account sells.
  const one = watcher({ setting: { maxOpen: 1, rearmMin: 0 } });
  await go(one, 'PE', 0);
  await go(one, 'CE', 5);
  assert.deepEqual(await said(), [[1, 'open', null], [2, 'open', null], [null, 'skipped', 'limit: 1 open now, the most at once is 1']]);
  // Account 1's is bought back: account 1 sells again, account 2 does not.
  await query("UPDATE burst_sells SET status = 'closed' WHERE broker_account_id = 1");
  await go(one, 'CE', 10);
  assert.deepEqual((await said()).slice(3).sort((a, b) => Number(a[0]) - Number(b[0])), [[1, 'open', null], [2, 'skipped', 'limit: 1 open now, the most at once is 1']]);

  // At most 2 a day: closed ones count, skipped ones do not; another session's and the other mode's do not.
  await clear();
  const two = watcher({ accounts: [1], setting: { maxPerDay: 2, rearmMin: 0 } });
  await go(two, 'PE', 0);
  await query("UPDATE burst_sells SET status = 'closed'");
  await query("INSERT INTO burst_sells (broker_account_id, mode, rule_no, burst_side, side, trigger_at, hits, status, end_at) SELECT 1, 'paper', 0, 'PE', 'CE', 1, 1, 'closed', end_at - 86400000 FROM burst_sells LIMIT 1");
  await query("INSERT INTO burst_sells (broker_account_id, mode, rule_no, burst_side, side, trigger_at, hits, status, end_at) SELECT 1, 'live', 0, 'PE', 'CE', 1, 1, 'closed', end_at FROM burst_sells WHERE trigger_at > 1 LIMIT 1");
  await query("INSERT INTO burst_sells (broker_account_id, mode, rule_no, burst_side, side, trigger_at, hits, status) VALUES (1, 'paper', 0, 'PE', 'CE', 1, 1, 'skipped')");
  await go(two, 'CE', 5);
  await go(two, 'PE', 10);
  const day = (await kept()).filter((x) => Number((x as unknown as { trigger_at: string }).trigger_at) > 1).map((x) => [x.status, x.skip_why]);
  assert.deepEqual(day, [['closed', null], ['open', null], ['skipped', 'limit: 2 sold today, the most a day is 2']]);
  // Two bursts judged at the same moment: the second sees the first.
  await clear();
  const both = watcher({ accounts: [1], setting: { maxOpen: 1, rearmMin: 0 } });
  await Promise.all([go(both, 'PE', 0), go(both, 'CE', 0)]);
  assert.deepEqual((await kept()).map((x) => x.status), ['open', 'skipped']);
  await clear();
});

test('[critical] followed on its offers: the lowest kept between looks, bought back at the trailed stop, its money after both fills\' charges; a jump past the close-out said', async () => {
  await clear();
  let now = sellAt;
  const offers: { at: number; ask: number | null; spot: number | null }[] = [];
  const w = watcher({ now: () => now, offers, accounts: [1] });
  await w.sell('PE', t0 + 99_000, 100, sellAt);
  offers.push({ at: sellAt + 20_000, ask: 1200, spot: 45100 }, { at: sellAt + 30_000, ask: null, spot: 45000 }, { at: sellAt + 40_000, ask: 600, spot: 44500 });
  now = sellAt + 45_000;
  assert.equal(await w.look(), 0);
  let [x] = await kept();
  assert.deepEqual([x!.status, x!.low], ['open', 600]);
  offers.push({ at: sellAt + 50_000, ask: 899, spot: 44800 }, { at: sellAt + 60_000, ask: 905, spot: 44800 }, { at: sellAt + 70_000, ask: 100, spot: 44000 });
  now = sellAt + 80_000;
  assert.equal(await w.look(), 1);
  [x] = await kept();
  assert.deepEqual([x!.status, x!.exit, x!.exit_why, x!.low], ['closed', 905, 'trail', 600], '50% over 600, at the first offer there');
  const m = W.burstSellMoney(1300, 905, 15, 45300, 44800);
  near(m.gross, (1300 - 905) * 15 * 0.001 * 85);
  assert.ok(m.charges > 0);
  near(x!.net_inr!, m.gross - m.charges);
  assert.equal(await w.look(), 0, 'closed once');
  const list = await W.burstSellRows(t0, now);
  assert.deepEqual([list[0]!.status, list[0]!.stopNow, list[0]!.askNow], ['closed', null, null]);
  const t = W.burstSellTotals([...list, { ...list[0]!, id: 9, account: null, status: 'skipped', netInr: null, marginInr: null }, { ...list[0]!, id: 10, triggerAt: 5, status: 'open', netInr: null, openNetInr: -50, marginInr: 2_800 }]);
  assert.deepEqual([t.bursts, t.sales, t.open, t.skipped, t.closed, t.wins, t.openNet, t.marginInr], [2, 2, 1, 1, 1, 1, -50, 2_800]);
  // A jump: the offer already past the close-out.
  await clear();
  offers.length = 0; now = sellAt;
  await w.sell('PE', t0 + 99_000, 100, sellAt);
  offers.push({ at: sellAt + 20_000, ask: 2600, spot: 46800 });
  now = sellAt + 30_000;
  assert.equal(await w.look(), 1);
  assert.deepEqual((await kept()).map((y) => [y.exit_why, y.net_inr! < 0]), [['liquidation', true]]);
  await clear();
});

test('[critical] held to the session\'s end: bought back at 17:29\'s offer, or the last one there was', async () => {
  for (const [offers, exit] of [
    [[{ at: IST(day, '17:28'), ask: 500, spot: 44000 }, { at: IST(day, '17:29'), ask: 480, spot: 44000 }], 480],
    [[{ at: IST(day, '17:20'), ask: 510, spot: 44000 }], 510],
  ] as const) {
    await clear();
    let now = sellAt;
    const w = watcher({ now: () => now, offers: [...offers], accounts: [1] });
    await w.sell('PE', t0 + 99_000, 100, sellAt);
    now = IST(day, '17:31');
    for (let i = 0; i < 2; i++) await w.look();
    assert.deepEqual((await kept()).map((x) => [x.status, x.exit, x.exit_why]), [['closed', exit, 'end']]);
  }
  await clear();
});

test('[critical] not sold: the rule\'s own check failing, no strike, no account, the stop already reached -- written once, with why; off: nothing', async () => {
  const one = async (o: Parameters<typeof watcher>[0]) => {
    await clear();
    await watcher(o).sell('PE', t0 + 99_000, 100, sellAt);
    return (await kept()).map((x) => [x.broker_account_id, x.status, x.skip_why] as const);
  };
  const flow = await one({ setting: { flowMax: 0 } });
  assert.equal(flow.length, 1, 'one record for the trigger, not one an account');
  assert.deepEqual([flow[0]![0], flow[0]![1]], [null, 'skipped']);
  assert.match(flow[0]![2]!, /flow rising/);
  assert.match((await one({ book: [BOOK[1]!] }))[0]![2]!, /no CE strike near delta 0\.98/);
  assert.match((await one({ book: [BOOK[1]!], setting: { deltaElse: 0.8 } }))[0]![2]!, /no CE strike near delta 0\.98 or 0\.8 with/);
  assert.match((await one({ book: [{ ...BOOK[0]!, ask: 1900 }] }))[0]![2]!, /already at the stop/);
  // The smaller delta's strike is the one sold, its own delta written down.
  const other = await one({ book: [{ ...BOOK[0]!, delta: 0.79 }], setting: { deltaElse: 0.8 } });
  assert.ok(other.length > 0 && other.every((x) => x[1] === 'open'), JSON.stringify(other));
  assert.ok((await kept()).every((x) => Math.abs(Number((x as unknown as { delta: number }).delta) - 0.79) < 1e-9));
  assert.match((await one({ book: [{ ...BOOK[0]!, spot: null as never }] }))[0]![2]!, /no BTC price/);
  assert.match((await one({ setting: { accounts: [7] } }))[0]![2]!, /no account/);
  assert.deepEqual((await one({ setting: { accounts: [2] } })).map((x) => [Number(x[0]), x[1]]), [[2, 'open']]);
  assert.deepEqual(await one({ setting: { on: false } }), []);
  // Its own 15-minute move and IV checks (17 Dec 2026): puts stopped, BTC down 1.31% in 15 minutes (45,900 → 45,300).
  const back = sellAt - 15 * 60_000 + 10_000;
  const bookAt = (at: number) => (at === back ? BOOK.map((x) => ({ ...x, spot: 45_900 })) : BOOK);
  const jumped = await one({ bookAt, iv: 70, setting: { move15Max: 1 } });
  assert.deepEqual(jumped.map((x) => [x[0], x[1], x[2]]), [[null, 'skipped', 'jumped: BTC already down 1.31% in the last 15 minutes, over 1%']]);
  assert.deepEqual((await kept()).map((x) => [x.move15, x.iv]), [[1.31, 70]]);
  assert.deepEqual((await one({ bookAt, iv: 70, setting: { move15Max: 1.5, ivMax: 60 } })).map((x) => x[2]), ['IV 70.0% (at the money), over 60%']);
  assert.deepEqual((await one({ bookAt, iv: null, setting: { move15Max: 1.5, ivMax: 60 } })).map((x) => x[1]), ['open', 'open'], 'no IV: not checked');
  assert.deepEqual((await one({ bookAt, iv: 70 })).map((x) => x[1]), ['open', 'open'], 'lines off: sold');
  await clear();
});

test('[critical] counted only while on, in charge of the desk, and up to the last sale', () => {
  const burst = (w: ReturnType<typeof watcher>, from: number) => { for (let i = 0; i < 120; i++) w.noteClose(from + i * 1_000, 'PE', 'stop_loss', null); w.stop(); return w.reading(from + 120_000); };
  assert.equal(burst(watcher({ setting: { on: false } }), t0).hits.PE, 0);
  assert.equal(burst(watcher({ inCharge: false }), t0).hits.PE, 0);
  assert.notEqual(burst(watcher(), t0).lastTrigger.PE, null);
  assert.equal(burst(watcher({ setting: { hits: 150 } }), t0).lastTrigger.PE, null, 'its own hits: 120 is under 150');
  // After 14:00: counted, but no sale is set to come.
  const waiting = (from: number) => { const w = watcher(); for (let i = 0; i < 120; i++) w.noteClose(from + i * 1_000, 'PE', 'stop_loss', null); const n = (w as unknown as { pending: Set<unknown> }).pending.size; w.stop(); return n; };
  assert.equal(waiting(t0), 1);
  assert.equal(waiting(IST(day, '14:05')), 0);
});
