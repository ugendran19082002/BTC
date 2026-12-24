import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { OrderRecord, Trade, TradeStatus } from '@/types/trade';
import type { Glance } from '@/api/glance';
import { routeOf, searchOf } from '@/components/mobile/phone-context';
import { quickPicks } from '@/lib/custom-range';
import { todayIst } from '@/lib/report';

/**
 * The phone (6 Oct 2026): signs in view only, then five tabs -- Home, P&L, Positions, History, More -- every one
 * reading the desk and none able to change it, and any trade's journal one tap away or one Telegram link away.
 */

const getMe = vi.fn();
const login = vi.fn();
const logout = vi.fn();
vi.mock('@/api/session', async (orig) => ({
  ...(await orig<typeof import('@/api/session')>()),
  getMe: () => getMe(),
  login: (...a: unknown[]) => login(...a),
  logout: () => logout(),
}));
const getAccounts = vi.fn();
vi.mock('@/api/accounts', () => ({ getAccounts: () => getAccounts() }));
const getTradeStatus = vi.fn();
const getBriefStatus = vi.fn();
vi.mock('@/api/trade', () => ({
  getTradeStatus: (...a: unknown[]) => getTradeStatus(...a),
  getBriefStatus: (...a: unknown[]) => getBriefStatus(...a),
}));
const getGlance = vi.fn();
vi.mock('@/api/glance', () => ({ getGlance: () => getGlance() }));
const json = vi.fn();
const post = vi.fn();
vi.mock('@/api/client', async (orig) => ({
  ...(await orig<typeof import('@/api/client')>()),
  json: (...a: unknown[]) => json(...a),
  post: (...a: unknown[]) => post(...a),
}));
const phone = {
  getOrders: vi.fn(), getLatestOrder: vi.fn(), getStats: vi.fn(), getDaysFor: vi.fn(), getActivity: vi.fn(), getTradeDetail: vi.fn(),
  getTelegramLog: vi.fn(), methodNames: vi.fn(), getTabCounts: vi.fn(),
};
vi.mock('@/api/phone', () => ({
  getOrders: (...a: unknown[]) => phone.getOrders(...a),
  getLatestOrder: (...a: unknown[]) => phone.getLatestOrder(...a),
  getStats: (...a: unknown[]) => phone.getStats(...a),
  getDaysFor: (...a: unknown[]) => phone.getDaysFor(...a),
  getActivity: (...a: unknown[]) => phone.getActivity(...a),
  getTradeDetail: (...a: unknown[]) => phone.getTradeDetail(...a),
  getTelegramLog: (...a: unknown[]) => phone.getTelegramLog(...a),
  methodNames: () => phone.methodNames(),
  getTabCounts: (...a: unknown[]) => phone.getTabCounts(...a),
}));

const { default: MobileApp } = await import('@/components/mobile/MobileApp');

const trade = (over: Partial<Trade> = {}): Trade => ({
  tradeId: 't1', symbol: 'C-BTC-80000-071026', productId: 1, optionSide: 'CE', phase: 'protected',
  position: -100, requestedSize: 100, entrySize: 100, entryAvgPrice: 10, exitSize: 0, exitAvgPrice: null,
  protection: { takeProfit: 'tp', stopLoss: 'sl' }, realisedPnl: 0, fills: [], note: null, alarm: null, updatedAt: 0,
  plan: { lots: 100, entry: { type: 'limit', limitPrice: 10, timeoutMs: 5000, marketFallback: false }, takeProfitPrice: 1, stopPrice: 25 },
  onBook: { target: 1, stop: 25 },
  live: { markPrice: 8, bid: 7.5, ask: 8.5, unrealisedPnl: 0.2, decayed: 0.2, liquidationPrice: 300, netIfClosedUsd: 0.15 },
  ifExits: { target: 0.85, stop: -1.6 },
  ...over,
});

const status = (open: Trade[]): TradeStatus => ({
  mode: 'live', live: true, canGoLive: true, switchBlockedBy: null, balanceUsd: 100, walletUsd: 120, marginUsedUsd: 30,
  positions: [], open, alarms: [], realisedTodayUsd: -5,
  today: { realisedUsd: -5, unrealisedUsd: 0.35, chargesUsd: 0.4, netUsd: -5.05, lossUsd: 3, profitUsd: 0 },
  limits: { maxLeverage: 200, maxQuoteAgeMs: 0, maxSpreadPct: 0, minBookCoverage: 0, maxShortContracts: 0, maxDailyLossUsd: 25, minPremiumUsd: 0, allowPyramiding: false },
});

const glance = (over: Partial<Glance> = {}): Glance => ({
  at: Date.now(), health: 'ok', issues: [], boardAgeMs: 1_000, tapeAgeMs: 2_000,
  readings: {
    db: { ok: true, latencyMs: 3 }, board: { source: 'socket', connected: true, lastAt: Date.now() },
    tape: { source: 'socket', connected: true, lastAt: Date.now() }, delta: { usedPct: 12, rateLimited: 0, failed: 0 },
    passes: { count: 300, late: 0, maxMs: 400 }, errors: { open: 0, lastAt: null }, schedulerOn: true, mode: 'live',
  },
  btc: { spot: 62_000, perpMark: 62_010, perp: null },
  ...over,
});

const order = (over: Partial<OrderRecord> = {}): OrderRecord => ({
  ...trade(), status: 'completed', outcome: 'Filled 100 @ 10.00', openedAt: Date.now() - 60_000, ...over,
} as OrderRecord);

const emptyGroup = { key: 'all', trades: 0, wins: 0, losses: 0, winRate: null, grossProfitUsd: 0, grossLossUsd: 0, profitFactor: null, avgWinUsd: null, avgLossUsd: null, netUsd: 0, bestUsd: null, worstUsd: null };

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  window.history.replaceState(null, '', '/m');
  getAccounts.mockResolvedValue({ accounts: [{ id: 1, name: 'SELL', active: true, trading: true, readable: true }], max: 5, canStore: true, mode: 'live' });
  getGlance.mockResolvedValue(glance());
  json.mockResolvedValue({ mode: 'live', day: '2026-10-06', samples: [], stats: { nowUsd: null, min: null, max: null, maxDrawdown: null }, days: [] });
  getTradeStatus.mockResolvedValue(status([trade()]));
  getBriefStatus.mockResolvedValue(status([trade()]));
  phone.getOrders.mockResolvedValue({ from: '', to: '', counts: {}, trades: [order(), order({ tradeId: 't2', status: 'rejected', outcome: 'Rejected: margin' })] });
  phone.getLatestOrder.mockResolvedValue({ order: order() });
  phone.getStats.mockResolvedValue({ mode: 'live', from: '', to: '', overall: { ...emptyGroup, trades: 4, wins: 3, losses: 1, winRate: 0.75 }, byStrategy: [], byAccount: [] });
  phone.getDaysFor.mockResolvedValue({ from: '', to: '', days: [], totals: { realisedUsd: 0, chargesUsd: 0, netUsd: 0, tradingDays: 0, winDays: 0, lossDays: 0, best: null, worst: null } });
  phone.getActivity.mockResolvedValue({ today: '2026-10-06', schedulerOn: true, mode: 'live', balanceUsd: 0, spot: null, strategies: [], runs: [], signalRuns: [] });
  phone.getTelegramLog.mockResolvedValue({ configured: true, on: true, entries: [] });
  phone.methodNames.mockResolvedValue(new Map());
  phone.getTabCounts.mockResolvedValue({ day: '2026-10-06', orders: 1921, closed: 405 });
  phone.getTradeDetail.mockResolvedValue({
    trade: trade(),
    events: [
      { t: 'entry_submitted', clientOrderId: 'c', size: 100, limitPrice: 10, at: 1_000 },
      { t: 'fill', role: 'entry', side: 'sell', size: 100, price: 10, orderId: 'o', at: 2_000 },
      { t: 'protection_placed', takeProfit: 'tp', stopLoss: 'sl', size: 100, at: 3_000 },
    ],
  });
});

const signedIn = () => getMe.mockResolvedValue({ required: true, signedIn: true, username: 'desk', stage: 'full', scope: 'view' });
const tab = (name: string) => fireEvent.click(within(screen.getByRole('navigation', { name: 'Screens' })).getByRole('button', { name: new RegExp(`^${name}`) }));
/** Orders, opened the way it is now: More, then its line (19 Dec 2026). */
const openOrders = async () => { tab('More'); fireEvent.click(await screen.findByRole('button', { name: /^Orders/ })); };

describe('signing in', () => {
  it('[critical] asks for a view-only sign-in, and says what that means', async () => {
    getMe.mockResolvedValue({ required: true, signedIn: false, username: null, stage: 'none' });
    login.mockResolvedValue({ ok: true, next: 'code' });
    render(<MobileApp />);
    await screen.findByText(/will only/i);
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'desk' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(login).toHaveBeenCalledWith('desk', 'pw', { view: true }));
  });
});

describe('signed in', () => {
  beforeEach(signedIn);

  it('Home: the desk\'s state, today\'s money and the open positions on one screen', async () => {
    render(<MobileApp />);
    expect(await screen.findByText('Today\'s P&L')).toBeInTheDocument();
    expect(screen.getByText('Scheduler')).toBeInTheDocument();
    expect(screen.getByText('API usage')).toBeInTheDocument();
    expect(await screen.findByText('−₹429')).toBeInTheDocument(); // −$5.05 at ₹85
    expect(await screen.findByText('75%')).toBeInTheDocument(); // win rate
    expect(screen.getByText('Positions · 1 running')).toBeInTheDocument();
    expect(screen.getByRole('meter', { name: 'Daily loss limit used' })).toHaveAttribute('aria-valuenow', '20');
  });

  it('the daily loss limit switched off: Home says nothing of it (22 Nov 2026), P&L says Off, with no meter and nothing to press', async () => {
    const off = status([trade()]);
    off.limits.dailyLossOn = false;
    getTradeStatus.mockResolvedValue(off);
    getBriefStatus.mockResolvedValue(off); // the light reading carries every total and limit the whole one does
    render(<MobileApp />);
    await screen.findByText('Today\'s P&L');
    expect(screen.queryByText('Daily loss limit')).toBeNull();
    expect(screen.queryByRole('meter', { name: 'Daily loss limit used' })).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
    tab('P&L');
    // The P&L screen is loaded when first opened: given the time a loaded machine takes over it.
    await waitFor(() => expect(screen.getByText('Daily loss limit').parentElement!).toHaveTextContent('Daily loss limitOff'), { timeout: 10_000 });
  });

  it('[critical] trade history in the main menu (19 Oct 2026); Orders under More, not in the main menu (19 Dec 2026)', async () => {
    render(<MobileApp />);
    const bar = await screen.findByRole('navigation', { name: 'Screens' });
    expect(within(bar).getAllByRole('button').map((b) => b.textContent!.replace(/\d+$/, ''))).toEqual(['Home', 'P&L', 'Positions', 'History', 'More']);
    tab('More');
    expect(await screen.findByRole('button', { name: /^Orders/ })).toBeInTheDocument();
    expect(screen.queryByText('Trade history')).toBeNull();
  });

  it('[critical] the tab bar counts: open under Positions, today\'s closed under History (22 Nov 2026); today\'s orders on their line in More', async () => {
    render(<MobileApp />);
    const bar = await screen.findByRole('navigation', { name: 'Screens' });
    await waitFor(() => expect(within(bar).getByRole('button', { name: /^History/ })).toHaveTextContent('History405'));
    // Each count is its own read and lands in its own render (React 19): waited for, each.
    await waitFor(() => expect(within(bar).getByRole('button', { name: /^Positions/ })).toHaveTextContent('Positions1'));
    expect(phone.getTabCounts).toHaveBeenCalledWith(null);  // "All accounts": every account's
    tab('More');
    await waitFor(() => expect(screen.getByRole('button', { name: /^Orders/ })).toHaveTextContent('Orders1921'));
  });

  it('[critical] no screen has a button that could change the desk', async () => {
    render(<MobileApp />);
    await screen.findByText('Today\'s P&L');
    const forbidden = /\b(close|cancel (the|this)|place|square|edit|add lots|delete|remove|go live|switch (on|off)|turn (on|off)|arm|disarm)\b/i;
    for (const t of ['Home', 'P&L', 'Positions', 'Orders', 'History', 'More']) {
      if (t === 'Orders') { await openOrders(); await screen.findByRole('group', { name: 'Order status' }); } else tab(t);
      await waitFor(() => expect(screen.getByRole('navigation', { name: 'Screens' })).toBeInTheDocument());
      const names = screen.getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent ?? '');
      for (const n of names) expect(n, `${t}: "${n}"`).not.toMatch(forbidden);
    }
    expect(post).not.toHaveBeenCalled();
  });

  it('[critical] Positions puts a position with a problem first and says what the problem is', async () => {
    getTradeStatus.mockResolvedValue(status([
      trade({ tradeId: 'calm', symbol: 'C-BTC-82000-071026' }),
      trade({ tradeId: 'bare', symbol: 'P-BTC-60000-071026', onBook: { target: 1, stop: null }, plan: { ...trade().plan!, stopPrice: null } }),
    ]));
    render(<MobileApp />);
    await screen.findByText('Today\'s P&L');
    tab('Positions');
    const alert = await screen.findByText('No stop behind this position.');
    expect(alert.closest('[role="alert"]')).not.toBeNull();
    const cards = screen.getAllByText(/^\d{2},\d{3} (CE|PE)$/).map((n) => n.textContent);
    expect(cards).toEqual(['BTC 60,000 PE', 'BTC 82,000 CE']);
  });

  it('a position opens its whole story, and Back closes it', async () => {
    render(<MobileApp />);
    await screen.findByText('Today\'s P&L');
    tab('Positions');
    fireEvent.click(await screen.findByRole('button', { name: /what happened/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Trade detail' });
    expect(await within(dialog).findByText('Entry order sent: 100 contracts at 10.00')).toBeInTheDocument();
    expect(within(dialog).getByText('Target and stop placed at the exchange')).toBeInTheDocument();
    expect(window.location.search).toBe('?tab=positions&trade=t1');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('[critical] the Telegram link /m?trade=<id> opens that trade', async () => {
    window.history.replaceState(null, '', '/m?trade=t1');
    render(<MobileApp />);
    expect(await screen.findByRole('dialog', { name: 'Trade detail' })).toBeInTheDocument();
    await waitFor(() => expect(phone.getTradeDetail).toHaveBeenCalledWith('t1'));
  });

  it('Orders filters by status and counts each', async () => {
    render(<MobileApp />);
    await screen.findByText('Today\'s P&L');
    await openOrders();
    const filters = await screen.findByRole('group', { name: 'Order status' });
    await waitFor(() => expect(within(filters).getByRole('button', { name: 'Rejected · 1' })).toBeInTheDocument());
    fireEvent.click(within(filters).getByRole('button', { name: 'Rejected · 1' }));
    const list = screen.getByRole('list', { name: 'Orders' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(within(list).getByText(/Rejected: margin/)).toBeInTheDocument();
  });

  it('[critical] Home says what cannot wait in one red line, and leaves what can wait to the bell', async () => {
    getGlance.mockResolvedValue(glance({ health: 'down', issues: [{ level: 'down', text: 'Option prices stopped 90 s ago.' }] }));
    const { unmount } = render(<MobileApp />);
    expect(await screen.findByText(/Option prices stopped 90 s ago\./)).toBeInTheDocument();
    unmount();
    // A warning that can wait: nothing on Home, a count on the bell.
    getGlance.mockResolvedValue(glance({ health: 'warn', issues: [{ level: 'warn', text: 'One pass over the open trades took 9 s.' }] }));
    render(<MobileApp />);
    expect(await screen.findByRole('button', { name: 'Alerts: 1' })).toBeInTheDocument();
    expect(screen.queryByText(/One pass over the open trades/)).toBeNull();
  });

  it('offers each trading account, and every account together', async () => {
    getAccounts.mockResolvedValue({
      accounts: [{ id: 1, name: 'SELL', active: true, trading: true, readable: true }, { id: 2, name: 'BUY', active: true, trading: true, readable: true }, { id: 3, name: 'OFF', active: false, readable: true }],
      max: 5, canStore: true, mode: 'live',
    });
    getTradeStatus.mockResolvedValue(status([]));
    render(<MobileApp />);
    const chips = await screen.findByRole('group', { name: 'Accounts' });
    expect(within(chips).getAllByRole('button').map((b) => b.textContent)).toEqual(['All accounts', 'SELL', 'BUY']);
    await waitFor(() => { expect(getTradeStatus).toHaveBeenCalledWith(1); expect(getTradeStatus).toHaveBeenCalledWith(2); });
    getTradeStatus.mockClear();
    fireEvent.click(within(chips).getByRole('button', { name: 'BUY' }));
    await waitFor(() => expect(getTradeStatus).toHaveBeenCalledWith(2));
  });

  describe('the BTC-level line on Home, only while the rule is on (owner, 19 Dec 2026)', () => {
    const level = (on: boolean) => ({
      setting: { on, lowerOnly: false, windowDays: 30, sessions: [{ from: '07:00', to: '13:00' }, { from: '13:00', to: '17:30' }], levels: [{ from: 0, deltas: [0.13, 0.11] }] },
      reading: { at: 1, btc: 46_900, high: 69_949, days: 31, below: 33, session: 0, level: 0, row: [0.13, 0.11], delta: 0.13, why: 'x' },
    });
    /** The rule on for the accounts named; every other read as the other tests have it. */
    const onFor = (...ids: number[]) => {
      getAccounts.mockResolvedValue({ accounts: [1, 2].map((id) => ({ id, name: id === 1 ? 'SELL' : 'BUY', active: true, trading: true, readable: true })), max: 5, canStore: true, mode: 'live' });
      getTradeStatus.mockResolvedValue(status([]));
      const other = { mode: 'live', day: '2026-10-06', samples: [], stats: { nowUsd: null, min: null, max: null, maxDrawdown: null }, days: [] };
      json.mockImplementation(async (url: string) => (url.startsWith('/api/desk/btc-level-delta') ? level(ids.includes(Number(new URLSearchParams(url.split('?')[1]).get('account')))) : other));
    };
    const tile = () => screen.queryByRole('button', { name: /^BTC-level delta:/ });
    const asked = (path: string) => json.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith(path));

    it('[critical] off on every account: not there', async () => {
      onFor();
      render(<MobileApp />);
      await screen.findByRole('group', { name: 'Accounts' });
      await waitFor(() => expect(asked('/api/desk/btc-level-delta')).toEqual(expect.arrayContaining(['/api/desk/btc-level-delta?account=1', '/api/desk/btc-level-delta?account=2'])));
      expect(tile()).toBeNull();
    });

    it('[critical] on for one account: there on All accounts and on that account, gone on the other', async () => {
      onFor(2);
      render(<MobileApp />);
      const chips = await screen.findByRole('group', { name: 'Accounts' });
      await waitFor(() => expect(tile()).not.toBeNull());
      fireEvent.click(within(chips).getByRole('button', { name: 'SELL' }));
      await waitFor(() => expect(tile()).toBeNull());
      fireEvent.click(within(chips).getByRole('button', { name: 'BUY' }));
      await waitFor(() => expect(tile()).not.toBeNull());
    });

    it('[critical] the rules of the account chosen are asked for, not the default account\'s', async () => {
      onFor();
      render(<MobileApp />);
      const chips = await screen.findByRole('group', { name: 'Accounts' });
      fireEvent.click(within(chips).getByRole('button', { name: 'BUY' }));
      await waitFor(() => expect(asked('/api/desk/distance-delta')).toContain('/api/desk/distance-delta?ref=0.14&account=2'));
    });
  });

  it('[critical] Home\'s positions by CE and PE: each with its count, a tap shows that side alone, remembered; a side with none cannot be chosen', async () => {
    signedIn();
    const ce = (id: string) => trade({ tradeId: id, symbol: `C-BTC-8${id.length}000-071026`, optionSide: 'CE' });
    const pe = (id: string) => trade({ tradeId: id, symbol: 'P-BTC-76000-071026', optionSide: 'PE' });
    getTradeStatus.mockResolvedValue(status([ce('c1'), ce('c22'), pe('p1')]));
    const { unmount } = render(<MobileApp />);
    const tabs = within(await screen.findByRole('group', { name: 'CE or PE' }));
    expect(tabs.getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['All 3', 'CE 2', 'PE 1']);
    const list = () => within(screen.getByRole('list', { name: 'Open positions' })).getAllByRole('listitem');
    expect(list()).toHaveLength(3);
    fireEvent.click(tabs.getByRole('button', { name: 'PE 1' }));
    expect(list()).toHaveLength(1);
    expect(tabs.getByRole('button', { name: 'PE 1' })).toHaveAttribute('aria-pressed', 'true');
    unmount();
    const again = render(<MobileApp />);
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Open positions' })).getAllByRole('listitem')).toHaveLength(1));
    again.unmount();
    // PE remembered, and then none open on it: All, and PE cannot be chosen
    getTradeStatus.mockResolvedValue(status([ce('c1')]));
    render(<MobileApp />);
    const now = within(await screen.findByRole('group', { name: 'CE or PE' }));
    await waitFor(() => expect(now.getByRole('button', { name: 'All 1' })).toHaveAttribute('aria-pressed', 'true'));
    expect(now.getByRole('button', { name: 'PE 0' })).toBeDisabled();
  });

  it('[critical] the Market report has the account chips too: it reads one account\'s orders (29 Oct 2026)', async () => {
    getAccounts.mockResolvedValue({
      accounts: [{ id: 1, name: 'High', active: true, trading: true, readable: true }, { id: 2, name: 'Low', active: true, trading: true, readable: true }],
      max: 5, canStore: true, mode: 'live',
    });
    getTradeStatus.mockResolvedValue(status([]));
    window.history.replaceState(null, '', '/m?tab=more&sub=report');
    render(<MobileApp />);
    const chips = await screen.findByRole('group', { name: 'Accounts' });
    expect(within(chips).getAllByRole('button').map((b) => b.textContent)).toEqual(['All accounts', 'High', 'Low']);
  });
});

describe('switching to the desk', () => {
  it('[critical] a view-only phone says why the desk needs a full sign-in, and offers it; "Stay here" stays', async () => {
    signedIn();
    window.history.replaceState(null, '', '/m?tab=more');
    render(<MobileApp />);
    fireEvent.click(await screen.findByRole('button', { name: 'Switch to desk view' }));
    const ask = screen.getByRole('dialog', { name: 'Switch to desk view' });
    expect(within(ask).getByText(/needs a full sign-in/)).toBeInTheDocument();
    expect(within(ask).getByRole('button', { name: 'Sign in to the desk' })).toBeInTheDocument();
    fireEvent.click(within(ask).getByRole('button', { name: 'Stay here' }));
    expect(screen.queryByRole('dialog', { name: 'Switch to desk view' })).toBeNull();
    expect(logout).not.toHaveBeenCalled();
  });
});

describe('P&L: the day\'s high and low (owner, 6 Oct 2026)', () => {
  it('today shows the high, the low and the deepest fall with their times; over days, the best and worst day', async () => {
    signedIn();
    const at = (h: number, m: number) => Date.UTC(2026, 9, 6, h - 5, m - 30);
    json.mockResolvedValue({
      mode: 'live', day: '2026-10-06', days: [],
      samples: [{ at: at(9, 0), day: '2026-10-06', realisedUsd: 0, unrealisedUsd: 0, chargesUsd: 0, netUsd: -4 }, { at: at(14, 0), day: '2026-10-06', realisedUsd: 0, unrealisedUsd: 0, chargesUsd: 0, netUsd: 30 }],
      stats: { nowUsd: 30, max: { at: at(13, 5), netUsd: 36 }, min: { at: at(9, 40), netUsd: -6 }, maxDrawdown: { usd: 8, at: at(13, 50) } },
    });
    const dayRow = (day: string, netUsd: number, lossUsd: number) => ({ day, realisedUsd: netUsd, profitUsd: Math.max(0, netUsd) + lossUsd, lossUsd, chargesUsd: 0, netUsd, trades: 1, cumulativeUsd: netUsd });
    phone.getDaysFor.mockResolvedValue({ from: '', to: '', days: [dayRow('2026-10-02', 12, 2), dayRow('2026-10-04', -5, 6)], totals: { realisedUsd: 0, chargesUsd: 0, netUsd: 7, tradingDays: 2, winDays: 1, lossDays: 1, best: { day: '2026-10-02', netUsd: 12 }, worst: { day: '2026-10-04', netUsd: -5 } } });
    window.history.replaceState(null, '', '/m?tab=pnl');
    render(<MobileApp />);
    const high = (await screen.findByText('Day high')).parentElement!;
    expect(high).toHaveTextContent('+₹3,060');
    expect(high).toHaveTextContent('13:05');
    expect(screen.getByText('Day low').parentElement!).toHaveTextContent('−₹510');
    expect(screen.getByText('Drawdown').parentElement!).toHaveTextContent('−₹680');
    // what the day has booked as losses, beside them: $3 at ₹85
    // (the status is its own poll: it may land a moment after the day's line does)
    await waitFor(() => expect(screen.getByText('Day loss').parentElement!).toHaveTextContent('−₹255'));
    expect(screen.queryByText('Max loss')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: '7 days' }));
    const best = (await screen.findByText('Best day')).parentElement!;
    expect(best).toHaveTextContent('+₹1,020');
    expect(best).toHaveTextContent('10-02');
    expect(screen.getByText('Worst day').parentElement!).toHaveTextContent('−₹425');
    // the losses booked over the range: $2 + $6 at ₹85
    // (the tile, not the word in the calendar's colour key)
    const loss = screen.getByText('Loss', { selector: 'dt' }).parentElement!;
    expect(loss).toHaveTextContent('−₹680');
    expect(loss).toHaveTextContent('1 day down');
  });
});

describe('Positions: the SL / TGT line (owner, 6 Oct 2026)', () => {
  const underlying = { dir: -1 as const, stop: 62_400, target: 61_000, entry: 62_050, source: 'signal' };

  it('[critical] a signal trade shows the perp line by default, and no option line when the option has no exit of its own', async () => {
    signedIn();
    getTradeStatus.mockResolvedValue(status([trade({ onBook: null, ifExits: null, plan: { ...trade().plan!, takeProfitPrice: null, stopPrice: null, underlying } })]));
    window.history.replaceState(null, '', '/m?tab=positions');
    render(<MobileApp />);
    // entry 62,050, the perp at 62,010 (the glance's mark): 40 points toward a target 1,010 away, 390 from the stop
    const perp = await screen.findByRole('img', { name: /^BTC perp: last 62,010, \+4% of the way, 1,010 to the target 61,000, 390 from the stop 62,400$/ });
    expect(perp).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: /^Option:/ })).toBeNull();
    expect(screen.queryByText('No stop behind this position.')).toBeNull();
  });

  it('the option line appears when the option has its own SL or TGT, beside the perp line', async () => {
    signedIn();
    getTradeStatus.mockResolvedValue(status([trade({ plan: { ...trade().plan!, underlying } })]));
    window.history.replaceState(null, '', '/m?tab=positions');
    render(<MobileApp />);
    expect(await screen.findByRole('img', { name: /^BTC perp:/ })).toBeInTheDocument();
    // sold at 10, bought back at the offer 8.5: target 1, stop 25
    expect(screen.getByRole('img', { name: 'Option: ask 8.50, +15% of the premium kept, 7.50 to the target 1.00, 16.5 from the stop 25.00' })).toBeInTheDocument();
    expect(screen.getByText('TGT leaves')).toBeInTheDocument();
  });

  it('[critical] the price line: entry, the ask to buy back, the mark -- and the bid after it (22 Nov 2026), for a sale', async () => {
    signedIn();
    getTradeStatus.mockResolvedValue(status([trade({ plan: { ...trade().plan!, underlying } })]));
    window.history.replaceState(null, '', '/m?tab=positions');
    render(<MobileApp />);
    await screen.findByRole('img', { name: /^BTC perp:/ });
    const terms = [...document.querySelectorAll('dl dt')].map((d) => d.textContent);
    const at = terms.indexOf('Entry');
    expect(terms.slice(at, at + 4)).toEqual(['Entry', 'Ask', 'Mark', 'Bid']);
    const bid = [...document.querySelectorAll('dl dt')].find((d) => d.textContent === 'Bid')!;
    expect(bid.nextElementSibling).toHaveTextContent('7.50');
  });

  it('a trade with neither says so', async () => {
    signedIn();
    getTradeStatus.mockResolvedValue(status([trade({ position: 100, onBook: null, ifExits: null, plan: { ...trade().plan!, action: 'buy', takeProfitPrice: null, stopPrice: null } })]));
    window.history.replaceState(null, '', '/m?tab=positions');
    render(<MobileApp />);
    expect(await screen.findByText('No stop and no target on this position.')).toBeInTheDocument();
  });
});

describe('P&L: a custom From and To (owner, 6 Oct 2026)', () => {
  beforeEach(() => { signedIn(); window.history.replaceState(null, '', '/m?tab=pnl'); });

  it('[critical] Custom, last in the row, opens a sheet; a quick pick and Show read exactly that range', async () => {
    render(<MobileApp />);
    const radios = await screen.findAllByRole('radio');
    expect(radios.map((r) => r.textContent).at(-1)).toBe('Custom');
    fireEvent.click(screen.getByRole('radio', { name: 'Custom' }));
    const sheet = screen.getByRole('dialog', { name: 'Custom range' });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Last week' }));
    const week = quickPicks(todayIst()).find((q) => q.label === 'Last week')!.range;
    expect(within(sheet).getByLabelText('From')).toHaveValue(week.from);
    expect(within(sheet).getByLabelText('To')).toHaveValue(week.to);
    expect(within(sheet).getByRole('status')).toHaveTextContent('7 days');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Show' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Custom range' })).toBeNull());
    await waitFor(() => expect(phone.getStats).toHaveBeenCalledWith(week.from, week.to, null));
    expect(screen.getByRole('radio', { name: 'Custom' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('button', { name: 'Change' })).toBeInTheDocument();
  });

  it('a backwards range says why and cannot be shown; Cancel keeps the range there was', async () => {
    render(<MobileApp />);
    fireEvent.click(await screen.findByRole('radio', { name: 'Custom' }));
    const sheet = screen.getByRole('dialog', { name: 'Custom range' });
    fireEvent.change(within(sheet).getByLabelText('From'), { target: { value: '2026-10-05' } });
    fireEvent.change(within(sheet).getByLabelText('To'), { target: { value: '2026-10-01' } });
    expect(within(sheet).getByRole('alert')).toHaveTextContent('on or before');
    expect(within(sheet).getByRole('button', { name: 'Show' })).toBeDisabled();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'Custom range' })).toBeNull();
    expect(screen.getByRole('radio', { name: 'Today' })).toHaveAttribute('aria-checked', 'true');
  });
});

describe('the trades read whole only where they are shown (19 Dec 2026)', () => {
  it('[critical] Home and Positions read them whole; P&L, History and More read the totals, with the tab\'s count and the bell as they were; back on Positions, whole at once', async () => {
    signedIn();
    getTradeStatus.mockResolvedValue(status([trade({ plan: { ...trade().plan!, stopPrice: null }, onBook: { target: 1, stop: null } })]));
    getBriefStatus.mockResolvedValue({ ...status([]), open: [{ tradeId: 't1', symbol: 'C-BTC-80000-071026', position: -100, alarm: null, updatedAt: 0, live: { unrealisedPnl: 0.2 } }] });
    render(<MobileApp />);
    await screen.findByText('Today\'s P&L');
    const bar = screen.getByRole('navigation', { name: 'Screens' });
    await waitFor(() => expect(within(bar).getByRole('button', { name: /^Positions/ })).toHaveTextContent('Positions1'));
    const bell = within(bar).getByRole('button', { name: /^More/ }).textContent;
    expect(bell).toMatch(/\d/); // no stop behind it: warned of
    expect(getBriefStatus).not.toHaveBeenCalled();
    const whole = getTradeStatus.mock.calls.length;
    for (const t of ['P&L', 'History', 'More']) {
      getBriefStatus.mockClear();
      tab(t);
      if (t === 'P&L') await waitFor(() => expect(getBriefStatus).toHaveBeenCalledWith(1));
      expect(within(bar).getByRole('button', { name: /^Positions/ })).toHaveTextContent('Positions1');
      expect(within(bar).getByRole('button', { name: /^More/ }).textContent).toBe(bell);
    }
    expect(getTradeStatus.mock.calls.length).toBe(whole);
    tab('Positions');
    await waitFor(() => expect(getTradeStatus.mock.calls.length).toBe(whole + 1));
  });
});

describe('the back button', () => {
  it('[critical] each move leaves one step, and tapping the tab already open leaves none', async () => {
    signedIn();
    render(<MobileApp />);
    await screen.findByText('Today\'s P&L');
    const before = window.history.length;
    tab('History');
    await waitFor(() => expect(window.location.search).toBe('?tab=history'));
    tab('History');
    expect(window.history.length).toBe(before + 1);
    tab('P&L');
    expect(window.history.length).toBe(before + 2);
  });
});

describe('the route in the address', () => {
  it('reads and writes tab, sub-screen and trade, and ignores anything else', () => {
    expect(routeOf('')).toEqual({ tab: 'home', sub: null, trade: null });
    expect(routeOf('?tab=more&sub=alerts')).toEqual({ tab: 'more', sub: 'alerts', trade: null });
    expect(routeOf('?tab=history&sub=alerts')).toEqual({ tab: 'history', sub: null, trade: null });
    // Orders moved into More (19 Dec 2026): an old link still opens it
    expect(routeOf('?tab=orders')).toEqual({ tab: 'more', sub: 'orders', trade: null });
    expect(routeOf('?tab=orders&trade=t1')).toEqual({ tab: 'more', sub: 'orders', trade: 't1' });
    expect(routeOf('?tab=nonsense&trade=C-BTC-1')).toEqual({ tab: 'home', sub: null, trade: 'C-BTC-1' });
    expect(searchOf({ tab: 'more', sub: 'account', trade: null })).toBe('?tab=more&sub=account');
    expect(searchOf({ tab: 'home', sub: null, trade: null })).toBe('');
    // Trade history is a tab of its own (19 Oct 2026); a link from before, under More, still names it
    expect(routeOf('?tab=history')).toEqual({ tab: 'history', sub: null, trade: null });
    expect(routeOf('?tab=more&sub=history')).toEqual({ tab: 'more', sub: 'history', trade: null });
    expect(searchOf({ tab: 'history', sub: null, trade: null })).toBe('?tab=history');
  });
});
