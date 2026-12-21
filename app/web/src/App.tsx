import { lazy, memo, startTransition, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FoldButton, useFold } from '@/components/ui/fold';
import {
  Activity, AlertTriangle, BarChart3, Bot, Briefcase, ListChecks, ListOrdered, RefreshCw, Smartphone, CalendarRange, History, SlidersHorizontal, Zap, TrendingDown,
  Calculator, type LucideIcon,
} from 'lucide-react';
import { NotSignedIn } from '@/api/client';
import { getCandles, getChain, getExpiries, getHealth, getSpot } from '@/api/desk';
import { getMe, type Stage } from '@/api/session';
import { ProfileMenu } from '@/components/auth/ProfileMenu';
import { ThemeToggle } from '@/components/ui/theme-switch';
import { TwoStepSetup } from '@/components/auth/TwoStepSetup';
import type { ChainResponse, ExpiryOption, Leg } from '@/types/desk';
import { ChainTable, type ChainSellIntent } from '@/components/chain/ChainTable';
import type { TicketSeed } from '@/components/trade/OrderTicket';
import { AlarmBanner } from '@/components/trade/ModeBanner';
import { ModeSwitch } from '@/components/trade/ModeSwitch';
import { AlertSwitch } from '@/components/trade/AlertSwitch';
import { getBriefOfAccounts, getStatusOfAccounts, getTradeStatus } from '@/api/trade';
import { heldLegs, heldOpenOf, type HeldLeg } from '@/lib/held';
import { getErrors } from '@/api/errors';
import { getAccounts } from '@/api/accounts';
import { AccountTabs, shownAccount, type AccountChoice } from '@/components/accounts/AccountTabs';
import { setAccountScope } from '@/lib/account-scope';
import { ErrorBoundary } from '@/components/layout/ErrorBoundary';
import type { Selected } from '@/components/overview/DecisionPanels';
import { usePoll } from '@/hooks/usePoll';
import { usePageVisible } from '@/hooks/usePageVisible';
import { useStream } from '@/hooks/useStream';
import { TodayPnl } from '@/components/desk/TodayPnl';
import { istToEpoch, type IstMoment } from '@/lib/ist-moment';
import { usePersisted } from '@/hooks/usePersisted';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { LoginPage } from '@/components/desk/LoginPage';
import { LivePrice } from '@/components/desk/LivePrice';
import { TODAY_MOVE } from '@/types/desk';
import { tabTitle } from '@/lib/tab-title';
import { useDeskName } from '@/lib/desk-name';
import { useAccentOnPage } from '@/lib/accent';
import { TF_SECONDS, withLiveBar, withLtp } from '@/lib/live-bar';
import { pnlTone, signedInr, usdToInr } from '@/lib/format';
import type { ChartTf } from '@/components/desk/PriceChart';
import { Select, SelectItem } from '@/components/ui/select';
import { ColumnPicker } from '@/components/chain/ColumnPicker';
import { normalise, normaliseOrder, type ColumnKey, type ColumnState } from '@/components/chain/columns';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Download } from 'lucide-react';
import { toCsv, downloadCsv } from '@/lib/csv';
import { Button } from '@/components/ui/button';
// The desk's own look, over the styles the phone shares. After every other import: it is the one that wins.
import '@/desk.css';

/*
 * Everything off the Live screen is loaded when it is first opened. The Live
 * screen is what the desk opens on, so a phone downloads only what it needs to
 * show that -- the order ticket, the other tabs and their libraries follow on
 * demand and are cached from then on.
 */
/*
 * The heavier screens' chunks, by name (19 Nov 2026): fetched when the desk is idle after sign-in (`usePrefetchScreens`),
 * so a tab opens without waiting for its download, and each memoised: they take no props that change, and the desk
 * re-renders on every price frame, which re-drew the whole P&L dashboard with it (scrolling it ran at 10-12 frames a
 * second). Their own polls and state still redraw them. Not the strategies screen: it reads the clock as it draws.
 */
const screenChunks = {
  OrdersPanel: () => import('@/components/trade/OrdersPanel'),
  SettingsScreen: () => import('@/components/settings/SettingsScreen'),
  ReportPanel: () => import('@/components/report/ReportPanel'),
  MethodReport: () => import('@/components/report/MethodReport'),
  MarketReport: () => import('@/components/report/MarketReport'),
  SignalHistory: () => import('@/components/desk/entry/SignalHistory'),
  OptionHistory: () => import('@/components/report/OptionHistory'),
  LogsPanel: () => import('@/components/layout/LogsPanel'),
  ReplayScreen: () => import('@/components/report/ReplayScreen'),
  BurstBuyCard: () => import('@/components/trade/BurstBuyCard'),
  BurstSellCard: () => import('@/components/trade/BurstSellCard'),
  LotsScreen: () => import('@/components/lots/LotsScreen'),
};
const Overview = lazy(() => import('@/components/overview/Overview').then((m) => ({ default: m.Overview })));
const OrderTicket = lazy(() => import('@/components/trade/OrderTicket').then((m) => ({ default: m.OrderTicket })));
const StrikeAnalysis = lazy(() => import('@/components/desk/StrikeAnalysis').then((m) => ({ default: m.StrikeAnalysis })));
const PositionsCard = lazy(() => import('@/components/trade/PositionsCard').then((m) => ({ default: m.PositionsCard })));
const AccountCard = lazy(() => import('@/components/trade/AccountCard').then((m) => ({ default: m.AccountCard })));
const OrdersPanel = memo(lazy(() => screenChunks.OrdersPanel().then((m) => ({ default: m.OrdersPanel }))));
const SignalStrategiesCard = lazy(() => import('@/components/strategy/SignalStrategiesCard').then((m) => ({ default: m.SignalStrategiesCard })));
const SettingsScreen = lazy(() => screenChunks.SettingsScreen().then((m) => ({ default: m.SettingsScreen })));
const ReportPanel = memo(lazy(() => screenChunks.ReportPanel().then((m) => ({ default: m.ReportPanel }))));
const MethodReport = memo(lazy(() => screenChunks.MethodReport().then((m) => ({ default: m.MethodReport }))));
const MarketReport = memo(lazy(() => screenChunks.MarketReport().then((m) => ({ default: m.MarketReport }))));
const SignalHistory = memo(lazy(() => screenChunks.SignalHistory().then((m) => ({ default: m.SignalHistory }))));
const OptionHistory = memo(lazy(() => screenChunks.OptionHistory().then((m) => ({ default: m.OptionHistory }))));
const LogsPanel = memo(lazy(() => screenChunks.LogsPanel().then((m) => ({ default: m.LogsPanel }))));
const ReplayScreen = memo(lazy(() => screenChunks.ReplayScreen().then((m) => ({ default: m.ReplayScreen }))));
const BurstBuyCard = memo(lazy(() => screenChunks.BurstBuyCard().then((m) => ({ default: m.BurstBuyCard }))));
const BurstSellCard = memo(lazy(() => screenChunks.BurstSellCard().then((m) => ({ default: m.BurstSellCard }))));
const LotsScreen = memo(lazy(() => screenChunks.LotsScreen().then((m) => ({ default: m.LotsScreen }))));
const AccountSummaryCard = lazy(() => import('@/components/accounts/AccountSummaryCard').then((m) => ({ default: m.AccountSummaryCard })));
// The calendar library is a sixth of the first download and is needed only
// once somebody chooses a past date.
const DateTimePicker = lazy(() => import('@/components/research/DateTimePicker').then((m) => ({ default: m.DateTimePicker })));

/*
 * The board's cards redraw only when the board changes.
 *
 * This component holds the one-second price and position polls, so it renders
 * once a second -- and without these every child rendered with it: seventy
 * rows of chain, nine horizon cards, the chart, all rebuilt to show the same
 * five-second-old board. On a phone that was the lag. Each of these takes its
 * data from the chain response and callbacks that do not change between
 * loads, so the same props mean the same screen and React can skip them.
 * The rest of the props are kept stable below (`sides`, `held`, `reload`).
 */
const Board = memo(ChainTable);

/** The timeframes the market-state card offers, which the chart also draws. */
/** One empty list, so "no bars yet" is the same prop every render. */
const NO_BARS: never[] = [];

type Tab = 'desk' | 'trade' | 'orders' | 'strategy' | 'pnl' | 'methods' | 'market' | 'replay' | 'burst' | 'burst-sell' | 'lots' | 'settings' | 'errors';

/** Of two answers to the same question, the one that arrived last; either may be missing. */
function newer<T>(a: T | null, aAt: number | null, b: T | null, bAt: number | null): T | null {
  if (a === null || aAt === null) return b;
  if (b === null || bAt === null) return a;
  return bAt > aAt ? b : a;
}

/** A tab remembered from an older build may no longer exist; it falls back to Live. */
/*
 * The menu: every screen, in the order and the groups it shows them (18 Dec 2026). The buttons are drawn from this and
 * a click is checked against it (`TABS`), so a screen cannot be in one and not the other: Settings once was, on
 * 18 September, and clicking it fell straight back to Live.
 */
// Strategy is first (4 Oct 2026): the signal strategies are what the desk trades.
// Replay (15 Dec 2026): each day's real trades beside the same day replayed with that day's settings.
// Burst buy (15 Dec 2026, owner: "thaniya buy burst menu"): one setting for the whole desk, every account's buys.
// Burst sell (17 Dec 2026, owner: "burst buy maari burst Sell menu"): the other side's deep option sold at a burst, on paper or live.
// Calculator (21 Dec 2026, owner: "lot calculation menu", named by the owner): a calculator -- the margin, the buffer and the loss days at more lots.
// Settings (18 Dec 2026): the account's limits, guards, strike rules, exits and swaps, from Strategy and Positions.
const MENU: readonly { group: string; screens: readonly { tab: Tab; label: string; icon: LucideIcon }[] }[] = [
  { group: 'Trading', screens: [
    { tab: 'strategy', label: 'Strategy', icon: Bot },
    { tab: 'desk', label: 'Live', icon: Activity },
    { tab: 'trade', label: 'Positions', icon: Briefcase },
    { tab: 'orders', label: 'Orders', icon: ListOrdered },
    { tab: 'pnl', label: 'P&L', icon: BarChart3 },
  ] },
  { group: 'Bursts', screens: [
    { tab: 'burst', label: 'Burst buy', icon: Zap },
    { tab: 'burst-sell', label: 'Burst sell', icon: TrendingDown },
  ] },
  { group: 'Reports', screens: [
    { tab: 'methods', label: 'Methods', icon: ListChecks },
    { tab: 'market', label: 'Market report', icon: CalendarRange },
    { tab: 'replay', label: 'Replay', icon: History },
    { tab: 'lots', label: 'Calculator', icon: Calculator },
  ] },
  { group: 'Desk', screens: [
    { tab: 'settings', label: 'Settings', icon: SlidersHorizontal },
    { tab: 'errors', label: 'Logs', icon: AlertTriangle },
  ] },
];
export const TABS: readonly Tab[] = MENU.flatMap((g) => g.screens.map((x) => x.tab));
const titleOf = (t: Tab): string => MENU.flatMap((g) => g.screens).find((x) => x.tab === t)?.label ?? '';
/** The screen a browser that remembers none opens on. */
export const FIRST_TAB: Tab = 'strategy';
export const asTab = (v: string): Tab => (TABS as readonly string[]).includes(v) ? (v as Tab) : 'desk';

const REFRESH_SECONDS = 5;
// The expiry list changes once a day, at settlement.
const EXPIRY_RECHECK_SECONDS = 60;

/** Yesterday at the entry minute — a sensible default for a past date. */
function defaultPast(): IstMoment {
  const d = new Date(Date.now() + 5.5 * 3600 * 1000 - 86400_000);
  return { date: d.toISOString().slice(0, 10), time: '05:30' };
}

function loadCachedExpiries(): ExpiryOption[] {
  try {
    const raw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('btc_expiries') : null;
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const Loading = () => <div className="spinner">Loading…</div>;

/** The screens' chunks fetched once the desk is signed in and idle (or two seconds on): a tab tapped later opens at once. */
function usePrefetchScreens(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    const go = () => { for (const f of Object.values(screenChunks)) void f().catch(() => undefined); };
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
    if (w.requestIdleCallback) { const id = w.requestIdleCallback(go, { timeout: 2_000 }); return () => w.cancelIdleCallback?.(id); }
    const id = setTimeout(go, 2_000);
    return () => clearTimeout(id);
  }, [enabled]);
}

export default function App() {
  // A new key with the new first screen, so a browser that remembered Live as the old default opens on Strategy
  // once; after that it opens where it was left, as before.
  const [storedTab, setTab] = usePersisted<Tab>('screen', FIRST_TAB);
  const tab = asTab(storedTab);
  // A tab opened in a transition keeps the screen on show until the next one is ready, never a blank "Loading" between.
  const openTab = useCallback((t: Tab) => { startTransition(() => setTab(t)); }, [setTab]);
  // A phone's menu is one sliding row (desk.css): the chosen screen is brought into it, never left off the edge.
  const menuShown = useRef(false);
  useEffect(() => {
    const bring = () => {
      const on = document.querySelector<HTMLElement>('nav.tabs button.on');
      const row = on?.closest<HTMLElement>('nav.tabs');
      if (!on || !row || row.scrollWidth <= row.clientWidth) return;
      const left = on.offsetLeft - (row.clientWidth - on.offsetWidth) / 2;
      // At once as the page opens (the fonts may still widen the row: once more a moment later); gliding after.
      row.scrollTo?.({ left: Math.max(0, left), behavior: menuShown.current ? 'smooth' : 'auto' });
    };
    const first = !menuShown.current;
    const f = requestAnimationFrame(bring);
    const later = first ? setTimeout(() => { bring(); menuShown.current = true; }, 400) : undefined;
    if (!first) menuShown.current = true;
    return () => { cancelAnimationFrame(f); if (later) clearTimeout(later); };
  }, [tab]);
  const openSettings = useCallback(() => openTab('settings'), [openTab]);
  const [deskName] = useDeskName();
  useAccentOnPage();
  const [settingsSection, setSettingsSection] = usePersisted<string>('settings:section', 'limits');
  // A ticket is a seed plus an open flag: the sheet animates closed with its contents still on screen.
  const [ticket, setTicket] = useState<TicketSeed | null>(null);
  const [ticketOpen, setTicketOpen] = useState(false);
  const [live, setLive] = usePersisted('live', true);
  const [when, setWhen] = useState<IstMoment>(defaultPast);
  // Remembered, but only while that expiry is still listed -- a settled contract must not pin the desk.
  const [expiry, setExpiry, forgetExpiry] = usePersisted<string>('expiry', '');
  const [expiries, setExpiries] = useState<ExpiryOption[]>(loadCachedExpiries);
  const defaultExpiry = expiries.find((e) => e.isDefault)?.expiry ?? expiries[0]?.expiry ?? '';
  const [width] = usePersisted('width', 20);
  /*
   * Every strike Delta lists, or the twenty each side the table usually shows.
   *
   * The walls and the summary read the whole board, so a card can name a strike
   * -- "89,000 holds 455k" on 18 September -- that the table never drew. Every
   * strike is the default now, because a strike named on the screen has to be
   * findable on the screen; the narrower view is the option, not the rule.
   */
  const [allStrikes, setAllStrikes] = usePersisted('chain:show_all_strikes', true);
  const [chainOpen, setChainOpen] = useFold('option-chain');
  const shownWidth = allStrikes ? 500 : width;
  const [storedCols, setCols] = usePersisted<Partial<ColumnState> | null>('chain:columns', null);
  // Where each column sits, kept beside which ones show. Both are preferences
  // about this person's board, so both live as long as the browser does.
  const [storedOrder, setOrder] = usePersisted<ColumnKey[] | null>('chain:column-order', null);
  // A choice stored by an older build may not name every column this one has.
  // Memoised so the board sees the same columns until they are actually changed.
  const chainColumns = useMemo(() => normalise(storedCols), [storedCols]);
  const chainOrder = useMemo(() => normaliseOrder(storedOrder), [storedOrder]);
  const [storedView, setChainView] = usePersisted<'calls' | 'puts' | 'both'>('chain:view', 'both');
  const narrow = useMediaQuery('(max-width: 760px)');
  /*
   * One side on a phone, whichever side was last chosen.
   *
   * Both sides is 27 columns, and the strike — the one column you keep your
   * place with — then sits in the middle where nothing can pin it. The stored
   * choice is untouched, so a phone does not quietly rewrite what a desk opens
   * on; this only narrows what is *shown* while the screen is narrow.
   */
  const chainView = narrow && storedView === 'both' ? 'calls' : storedView;
  const [eligibleOnly, setEligibleOnly] = usePersisted('chain:eligible', false);
  /*
   * Strike choice, safety %, premium floor, lots, hedge gap and board width no
   * longer have controls: the settings bar is time and expiry, which is what
   * actually gets changed. The values stay -- the chain request and the
   * expected-value figures are still worked out from them -- at whatever was
   * last chosen, or the tested defaults on a fresh browser.
   */
  /*
   * The chart the desk is read on is the 5-minute, always (28 Sep 2026). The
   * other timeframes are read behind it -- 1m trigger, 15m structure, 30m
   * bias, 1H regime, 4H macro -- and shown as its context, not as charts of
   * equal weight to switch between.
   */
  const chartTf: ChartTf = '5m';
  // A strike is a leg plus an open flag, the same shape as the ticket: the sheet
  // animates closed with its contents still on screen.
  const [inspecting, setInspecting] = useState<{ cp: 'C' | 'P'; strike: number } | null>(null);
  const [inspectOpen, setInspectOpen] = useState(false);
  const [minPremium] = usePersisted('minPremium', 15);
  const [mode] = usePersisted<'premium' | 'safety'>('mode', 'premium');
  const [safetyBar] = usePersisted('safetyBar', 98);
  const [hedgeGap] = usePersisted('hedgeGap', 0);
  const [requireHedge] = usePersisted('requireHedge', false);
  const [lots] = usePersisted('lots', 10);
  // On by default: a live chain that silently goes stale is worse than no chain.
  const [autoRefresh, setAutoRefresh] = usePersisted('autoRefresh', true);
  const visible = usePageVisible();

  const [data, setData] = useState<ChainResponse | null>(null);
  const snapRef = useRef<ChainResponse['snapshot'] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [days, setDays] = useState<number | null>(null);
  // null while we are still asking the server whether a login is required
  const [signedIn, setSignedInState] = useState<boolean | null>(null);
  /** Where this browser is in signing in: password, code, first-time setup, or in. */
  const [stage, setStage] = useState<Stage>('none');
  const [username, setUsername] = useState<string | null>(null);
  const refreshMe = useCallback(() => {
    getMe()
      .then((m) => {
        // A view-only device (the phone) has a screen of its own; the desk's buttons would all be refused to it.
        if (m.signedIn && m.scope === 'view') { window.location.replace('/m'); return; }
        const st: Stage = m.stage ?? (m.signedIn ? 'full' : 'none');
        setStage(st);
        setUsername(m.username);
        setSignedInState(st === 'full');
      })
      .catch(() => { setStage('none'); setSignedInState(false); });
  }, []);
  // Any "not signed in" from a poll re-asks where sign-in stands, rather than guessing.
  const setSignedIn = useCallback((v: boolean) => {
    if (v) refreshMe();
    else { setSignedInState(false); refreshMe(); }
  }, [refreshMe]);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const my = ++seq.current;
    setBusy(true);
    setErr(null);
    try {
      const at = live ? 'now' : new Date(istToEpoch(when) * 1000).toISOString();
      const r = await getChain(at, shownWidth, minPremium, hedgeGap, lots, expiry || undefined, requireHedge, mode, safetyBar / 100);
      // a slow earlier request must not overwrite a newer one
      if (my === seq.current) setData(r);
    } catch (e) {
      if (my === seq.current) {
        if (e instanceof NotSignedIn) {
          setSignedIn(false);
          setErr(null);
        } else {
          setErr((e as Error).message);
        }
        setData(null);
      }
    } finally {
      if (my === seq.current) setBusy(false);
    }
  }, [live, when, shownWidth, minPremium, hedgeGap, lots, expiry, requireHedge, mode, safetyBar]);

  useEffect(() => { if (signedIn === true) void load(); }, [signedIn, load]);
  // No way through on an error any more: an unanswered /api/me is not signed in.
  useEffect(() => { refreshMe(); }, [refreshMe]);

  useEffect(() => { getHealth().then((h) => setDays(h.days)).catch(() => setDays(null)); }, []);

  /**
   * The expiry list, re-read on a timer: a page left open overnight must not
   * keep offering a contract that settled hours ago. A pin on a contract that is
   * gone is released.
   */
  const loadExpiries = useCallback(() => {
    getExpiries()
      .then((r) => {
        setExpiries(r.expiries);
        try { sessionStorage.setItem('btc_expiries', JSON.stringify(r.expiries)); } catch {}
        setExpiry((cur) => (cur && !r.expiries.some((e) => e.expiry === cur) ? '' : cur));
      })
      .catch((e) => {
        if (e instanceof NotSignedIn) {
          setSignedIn(false);
          try { sessionStorage.removeItem('btc_expiries'); } catch {}
        } else {
          setExpiries([]);
        }
      });
  }, [setExpiry]);

  // Both timers stop while the page is hidden and pick up again the moment it is back.
  useEffect(() => {
    if (signedIn !== true || !visible) return;
    loadExpiries();
    const id = setInterval(loadExpiries, EXPIRY_RECHECK_SECONDS * 1000);
    return () => clearInterval(id);
  }, [signedIn, visible, loadExpiries]);

  useEffect(() => {
    if (!autoRefresh || !live || signedIn !== true || !visible) return;
    void load();
    const id = setInterval(() => { void load(); }, REFRESH_SECONDS * 1000);
    return () => clearInterval(id);
  }, [autoRefresh, live, signedIn, visible, load]);

  /*
   * Positions and the price, pushed.
   *
   * One stream carries the status and the price the moment either changes.
   * The one-second polls are still here and run only while the stream is not
   * live -- a proxy that buffers, a browser that will not reconnect, a server
   * from before the stream -- so the screen never depends on the push to
   * move. Where both have an answer the newer one wins: a poll run right
   * after a button press must not be overwritten by a frame from a second
   * earlier.
   */
  const stream = useStream(signedIn === true);
  usePrefetchScreens(signedIn === true);
  const polls = signedIn === true && !stream.live;
  // The default account's desk: what the stream carries, and what the header shows.
  const { data: polledTrade, updatedAt: polledTradeAt, refresh: refreshTrade } = usePoll(() => getTradeStatus(), 1_000, { enabled: polls });
  const { data: errors } = usePoll(() => getErrors({ limit: 1 }), 30_000, { enabled: signedIn === true });
  /*
   * The broker accounts, and which one Strategy, Positions, Orders and P&L are showing (5 Oct 2026). The tabs
   * open on the account the desk trades on and remember another choice; the choice is what those screens' calls
   * ask for (lib/account-scope.ts), set here before they render, and each of them is keyed by it so a switch
   * shows the other account's own rows rather than the last account's under a new name. Until the accounts
   * are known those four screens wait: a moment of every account's figures is a wrong figure.
   */
  const accountsPoll = usePoll(getAccounts, 15_000, { enabled: signedIn === true });
  const accountList = accountsPoll.data?.accounts ?? [];
  const accountNames = useMemo(() => accountList.map((a) => ({ id: a.id, name: a.name })), [accountsPoll.data]);
  const accountsKnown = accountsPoll.data !== null || accountsPoll.error !== null;
  const [accountChoice, setAccountChoice] = usePersisted<AccountChoice | null>('account:shown', null);
  // Settings too (18 Dec 2026): each figure there is one account's.
  // Strategy is by account only: a strategy belongs to one, so "All accounts" is not a tab there (owner, 5 Oct 2026).
  // The choice itself is kept, so Positions, Orders and P&L are still on "All accounts" when gone back to.
  const withAll = tab !== 'strategy' && tab !== 'settings';
  const shown = shownAccount(accountList, accountChoice, withAll);
  const shownId = shown === 'all' ? null : shown;
  setAccountScope(shownId, shown === 'all' && accountList.length > 0);
  // Every account that is switched on trades at once, each on a desk of its own (5 Oct 2026); the default is only
  // which tab opens first -- and the one whose status the stream carries. Another account's Positions are read
  // from its own desk, once a second while they are on screen, and used only while they are still the answer to
  // the account being shown.
  const tradingAccount = accountList.find((a) => a.isDefault) ?? null;
  const shownOther = shownId !== null && shownId !== tradingAccount?.id ? accountList.find((a) => a.id === shownId) ?? null : null;
  const otherTrading = shownOther && shownOther.trading !== false && shownOther.active ? shownOther : null;
  const otherPoll = usePoll(
    () => getTradeStatus(otherTrading!.id).then((status) => ({ id: otherTrading!.id, status })),
    1_000, { enabled: signedIn === true && (tab === 'trade' || tab === 'settings') && otherTrading !== null, deps: [otherTrading?.id ?? null] },
  );
  const otherTrade = otherTrading && otherPoll.data?.id === otherTrading.id ? otherPoll.data.status : null;
  /*
   * "All accounts" on Positions: every trading account's desk added together (lib/merge-status.ts) -- the money and
   * the day as sums, every account's positions in one list, each tagged with whose it is. It showed the default
   * account's alone. Asked of each desk once a second while it is on screen; with one trading account there is
   * nothing to add, and that account's own status is the answer as before.
   */
  const tradingList = accountList.filter((a) => a.active && a.trading !== false);
  const tradingKey = tradingList.map((a) => a.id).join(',');
  const allWanted = shown === 'all' && tradingList.length > 1;
  const allPoll = usePoll(
    () => getStatusOfAccounts(tradingList).then((status) => ({ key: tradingKey, status })),
    1_000, { enabled: signedIn === true && tab === 'trade' && allWanted, deps: [tradingKey] },
  );
  const allTrade = allWanted && allPoll.data?.key === tradingKey ? allPoll.data.status : null;
  /*
   * The header's "Today" is the desk's day: every trading account's, added (owner, 5 Oct 2026). It was the default
   * account's alone, so a loss on the BUY account never reached the one number the desk is opened to see. Asked
   * every two seconds wherever the header is; on Positions' "All accounts" the same answer is already being read
   * each second, and is used instead. With more than one account nothing is shown until the sum is known --
   * one account's figure under the word "Today" would be a wrong figure. The short answer since 19 Dec 2026
   * (`getBriefOfAccounts`): the same figures without every trade's plan and fills, which no reader of it draws.
   */
  const onAllPositions = tab === 'trade' && allWanted;
  const dayPoll = usePoll(
    () => getBriefOfAccounts(tradingList).then((status) => ({ key: tradingKey, status })),
    2_000, { enabled: signedIn === true && tradingList.length > 1 && !onAllPositions, deps: [tradingKey] },
  );
  const dayOfAll = dayPoll.data?.key === tradingKey ? dayPoll.data.status : null;
  const mergedDay = onAllPositions ? allTrade ?? dayOfAll : dayOfAll ?? allTrade;
  const accountScreens = tab === 'strategy' || tab === 'trade' || tab === 'orders' || tab === 'pnl' || tab === 'replay' || tab === 'settings';
  const { data: polledTick, updatedAt: polledTickAt } = usePoll(getSpot, 1_000, { enabled: polls });
  const trade = newer(stream.status, stream.statusAt, polledTrade, polledTradeAt);
  const tick = useMemo(() => {
    const streamSpot = stream.spot;
    const pollSpot = polledTick?.spot ?? null;
    if (streamSpot === null && pollSpot === null) return null;
    if (streamSpot === null) return { spot: pollSpot!, at: polledTick?.at ?? polledTickAt };
    if (pollSpot === null) return { spot: streamSpot, at: stream.spotAt };
    return stream.spotAt !== null && stream.spotAt >= (polledTickAt ?? -Infinity)
      ? { spot: streamSpot, at: stream.spotAt }
      : { spot: pollSpot, at: polledTick?.at ?? polledTickAt };
  }, [stream.spot, stream.spotAt, polledTick?.spot, polledTick?.at, polledTickAt]);
  /*
   * Bars move far more slowly than the book, and the chart is context rather
   * than a price to act on -- so a minute, not the board's five seconds. Only
   * while the Live screen is the one being looked at.
   */
  const { data: candles } = usePoll(
    () => getCandles(chartTf),
    60_000,
    { enabled: signedIn === true && tab === 'desk', deps: [chartTf] },
  );
  const openTicket = useCallback((i: ChainSellIntent) => {
    if (!snapRef.current) return;
    setTicket({
      symbol: `${i.cp}-BTC-${i.strike}-${snapRef.current.expiry}`,
      side: i.cp === 'C' ? 'CE' : 'PE',
      strike: i.strike,
      expiryTs: snapRef.current.expiryTs,
      bid: i.bid, ask: i.ask, mark: i.mark,
    });
    setTicketOpen(true);
  }, []);

  /** A whole leg, rather than the four fields a tap on a price hands back. */
  const sellLeg = useCallback((l: Leg) => {
    openTicket({ cp: l.cp, strike: l.strike, bid: l.bid, ask: l.ask, mark: l.mark });
  }, [openTicket]);

  /**
   * The board as a spreadsheet.
   *
   * Unformatted numbers, no currency symbols: the point of the download is to
   * do arithmetic on it, and the formatting belongs on the screen. Both sides
   * always, whatever the view is set to — a file that silently held half the
   * board would be the kind of thing nobody notices until they have built a
   * model on it.
   */
  const exportChain = useCallback(() => {
    if (!data || !snapRef.current) return;
    const csv = toCsv(data.legs, [
      { header: 'side', value: (l) => (l.cp === 'C' ? 'CE' : 'PE') },
      { header: 'strike', value: (l) => l.strike },
      { header: 'moneyness', value: (l) => l.moneyness },
      { header: 'otm_pct', value: (l) => l.distancePct?.toFixed(4) },
      { header: 'bid', value: (l) => l.bid },
      { header: 'ask', value: (l) => l.ask },
      { header: 'mark', value: (l) => l.mark },
      { header: 'oi', value: (l) => l.oi },
      { header: 'volume', value: (l) => l.volume },
      { header: 'volume_to_oi', value: (l) => l.ev?.volumeToOi?.toFixed(6) },
      { header: 'delta', value: (l) => l.delta },
      { header: 'iv', value: (l) => l.iv },
      { header: 'expire_worthless_adjusted', value: (l) => l.zero?.adjusted },
      { header: 'expire_worthless_model', value: (l) => l.pOtm },
      { header: 'expected_value_usd', value: (l) => l.ev?.evUsd?.toFixed(6) },
      { header: 'expected_payout_per_btc', value: (l) => l.ev?.payoutPerBtc?.toFixed(6) },
      { header: 'breakeven', value: (l) => l.ev?.breakeven },
      { header: 'signal', value: (l) => l.ev?.signal },
    ]);
    downloadCsv(`btc-chain-${snapRef.current.expiry}.csv`, csv);
  }, [data]);

  // The strike the decision panels are about; null = the desk's own default.
  const [focusStore, setFocusStore] = usePersisted<{ expiry: string; sel: Selected | null; C: number | null; P: number | null }>('live:focus', { expiry: '', sel: null, C: null, P: null });
  const focusExpiry = snapRef.current?.expiry ?? expiry;
  const focus = focusStore.expiry === focusExpiry ? focusStore.sel : null;
  // One strike a side, per expiry: a click sets its side's strike and becomes the one inspected.
  const pair = useMemo(() => (focusStore.expiry === focusExpiry ? { C: focusStore.C, P: focusStore.P } : { C: null, P: null }), [focusStore, focusExpiry]);
  const setFocus = useCallback((sel: Selected | null) => setFocusStore((f) => {
    const base = f.expiry === focusExpiry ? f : { expiry: focusExpiry, sel: null, C: null, P: null };
    return sel ? { ...base, sel, [sel.cp]: sel.strike } : { ...base, sel: null };
  }), [setFocusStore, focusExpiry]);
  const inspectLeg = useCallback((cp: 'C' | 'P', strike: number) => {
    setFocus({ cp, strike });
    setInspecting({ cp, strike });
    setInspectOpen(true);
  }, [setFocus]);
  // Kept, not written inline on the board: an arrow there is new every render, and the board (memo) then
  // redrew all its rows on every live print (audit, 9 Oct 2026).
  const focusLeg = useCallback((cp: 'C' | 'P', strike: number) => setFocus({ cp, strike }), [setFocus]);

  const snap = data?.snapshot;
  snapRef.current = snap ?? null;

  const distinctStrikes = useMemo(() => {
    if (!data?.legs) return 0;
    return new Set(data.legs.map((l) => l.strike)).size;
  }, [data?.legs]);

  const totalStrikes = useMemo(() => {
    if (!snap?.coverage) return distinctStrikes;
    return snap.coverage.above + snap.coverage.below + 1;
  }, [snap?.coverage, distinctStrikes]);

  const isShowingAllStrikes = allStrikes || (totalStrikes > 0 && distinctStrikes >= totalStrikes);

  // The positions arrive every second as a new list; the board only needs to
  // hear about them when a held strike, its size or its P&L actually changes.
  // Every trading account's (`heldOpenOf`): it read the default account's status alone. With several trading, the
  // header's sum of every desk, `mergedDay`.
  const heldOpen = heldOpenOf(tradingList.length, mergedDay, trade);
  const alarmStatus = tradingList.length > 1 ? mergedDay ?? trade : trade;
  const heldKey = useMemo(() => JSON.stringify([...heldLegs(heldOpen)]), [heldOpen]);
  const held = useMemo(() => new Map(JSON.parse(heldKey) as [string, HeldLeg][]), [heldKey]);
  const sides = useMemo(
    () => (data?.recommendation.ok ? data.recommendation.sides : []),
    [data?.recommendation],
  );
  // The chain's move is up to five seconds old; recover the 05:30 price from
  // it and measure the ticking price against that, so the move ticks too.
  const dayMove = data?.market?.moves.find((m) => m.label === TODAY_MOVE) ?? null;
  /*
   * The bars the chart draws, with the forming candle carried to the last
   * traded price (27 Sep 2026).
   *
   * `/api/candles` returns the forming bar as it stood when the request was
   * made, so between polls the newest candle sat still while the ticker moved
   * -- on a 1-hour chart, for minutes. The tick arrives every second, so the
   * bar is finished off here. Display only: `withLtp` never reaches the signal
   * rules, which read closed bars because that is what their measured records
   * were taken on. See lib/live-bar.ts.
   */
  const liveBars = useMemo(
    // `Date.now()` rather than a ticking clock of its own: the tick arrives
    // every second and is a dependency, so this recomputes as often as there is
    // anything new to draw. When the tick stops the bar stops being carried,
    // which is the right behaviour -- a dead feed must not keep painting.
    //
    // The tape first (29 Sep 2026): the stream's `ltp` is the perpetual's own
    // trades, the chart's instrument, with the high, low and volume between
    // ticks. The index spot is the fallback only while the stream is down --
    // it differs from the perp by the basis and refreshes every eight seconds.
    () => {
      const tape = stream.live && stream.ltp ? stream.ltp.bars[chartTf as '1m' | '5m'] ?? null : null;
      return tape
        ? withLiveBar(candles?.bars ?? NO_BARS, tape, TF_SECONDS[chartTf] ?? 0, Date.now())
        : withLtp(candles?.bars ?? NO_BARS, tick?.spot ?? null, TF_SECONDS[chartTf] ?? 0, Date.now());
    },
    [candles?.bars, tick?.spot, chartTf, stream.live, stream.ltp],
  );

  const openedAt = snap && dayMove?.changeUsd != null ? snap.spot - dayMove.changeUsd : null;
  const liveSpot = tick?.spot ?? snap?.spot ?? null;
  const sinceOpenUsd = openedAt !== null && liveSpot !== null ? liveSpot - openedAt : null;
  const sinceOpenPct = sinceOpenUsd !== null && openedAt ? sinceOpenUsd / openedAt : null;

  // The tab says what the header says, for a glance from another tab.
  const headerDay = !accountsKnown ? null : tradingList.length > 1 ? mergedDay : trade;
  // Each account's own open trades, for its tab; added, they are the Positions badge. Several accounts: counted
  // from the merged list, where each trade says whose it is. One: all of them are that account's.
  const openByAccount = useMemo(() => {
    const by = new Map<number, number>();
    if (!headerDay) return by;
    if (headerDay.combined) {
      for (const a of headerDay.combined.accounts) by.set(a.id, 0);
      for (const t of headerDay.open) if (t.account) by.set(t.account.id, (by.get(t.account.id) ?? 0) + 1);
    } else {
      const only = tradingList.length === 1 ? tradingList[0]! : tradingAccount;
      if (only) by.set(only.id, headerDay.open.length);
    }
    return by;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [headerDay, tradingKey, tradingAccount?.id]);
  const todayNetUsd = headerDay ? (headerDay.today?.netUsd ?? (headerDay.realisedTodayUsd ?? 0) + (headerDay.unrealisedPnlUsd ?? 0)) : null;
  const todayInr = todayNetUsd === null ? null : pnlTone(todayNetUsd) ? signedInr(usdToInr(todayNetUsd)) : '₹0';
  useEffect(() => {
    document.title = tabTitle({ signedIn: signedIn === true, spot: liveSpot, dayMoveUsd: sinceOpenUsd, todayInr, name: deskName });
  }, [signedIn, liveSpot, sinceOpenUsd, todayInr, deskName]);

  if (signedIn === null) return <Loading />;
  if (stage === 'setup') return <TwoStepSetup onDone={() => setSignedIn(true)} onRestart={() => setSignedIn(false)} />;
  if (!signedIn) {
    return (
      <LoginPage
        startAtCode={stage === 'totp'}
        onSignedIn={() => setSignedIn(true)}
        onNeedsSetup={() => setStage('setup')}
      />
    );
  }

  return (
    <div className="app">
      <header className="top">
        <div className="top-row">
          {/* The rupee (owner, 18 Dec 2026): the account and every figure that matters are in rupees. */}
          <span className="btc-logo sm" aria-hidden="true">₹</span>
          <h1>{deskName}</h1>
          {/* No exchange's name (owner, 18 Dec 2026): a header seen across an office should not say where the money is. */}
          {days !== null && <span className="sub">{days} days tested</span>}
          <div className="top-actions">
            <AlertSwitch status={trade} onChanged={() => void refreshTrade()} />
            <ModeSwitch status={trade} onChanged={() => void refreshTrade()} />
            {/* The phone view (6 Oct 2026): the same desk read at a glance, one tap away; it links back here. */}
            <a
              href="/m" aria-label="Phone view" title="Phone view"
              className="flex h-9 w-9 flex-none items-center justify-center rounded-full border border-solid border-border bg-muted text-foreground no-underline"
            >
              <Smartphone className="h-4 w-4" aria-hidden="true" />
            </a>
            <ThemeToggle />
            <ProfileMenu username={username} onSignedOut={() => setSignedIn(false)} />
          </div>
        </div>
        <div className="top-row top-row-2">
          {liveSpot !== null && (
            <LivePrice
              spot={liveSpot}
              live={live}
              sinceOpenUsd={sinceOpenUsd}
              sinceOpenPct={sinceOpenPct}
              feed={stream.live ? 'pushed' : 'polling'}
              updatedAt={tick?.at ?? snap?.ts ?? null}
            />
          )}
          <TodayPnl status={headerDay} />
        </div>
      </header>

      {/* Every trading account's positions with nothing behind them (10 Nov 2026: it said High's 13 and not Income's
          one -- the default account's status alone). The merged status of every desk, each line naming its account;
          the default's own while that is still being read, since a partial alarm is better than none. */}
      {alarmStatus && alarmStatus.open.some((t) => t.alarm) && (
        <div style={{ margin: '0 0 10px' }}>
          <AlarmBanner status={alarmStatus} />
        </div>
      )}

      <div className="shell">
      <nav className="tabs" aria-label="Screens">
        {MENU.map((g) => (
          <div key={g.group} role="group" aria-label={g.group} className="tabs-group">
            {g.screens.map(({ tab: t, label, icon: Icon }) => (
              <button key={t} type="button" className={tab === t ? 'on' : ''} aria-current={tab === t ? 'page' : undefined} onClick={() => openTab(t)} title={label}>
                <Icon aria-hidden /> <span>{label}</span>
                {/* What is open on the whole desk -- every trading account's, as the header's Today is. */}
                {t === 'trade' && headerDay && headerDay.open.length > 0 && <span className="pip">{headerDay.open.length}</span>}
                {t === 'errors' && errors && errors.summary.unresolved > 0 && <span className="pip pip-bad">{errors.summary.unresolved}</span>}
              </button>
            ))}
          </div>
        ))}
      </nav>
      <main className="screen">

      {/* The screen's name, large, and whose account it is showing. */}
      <div className="screen-head">
        <h2 className="screen-title">{titleOf(tab)}</h2>
      {accountScreens && (
        <AccountTabs accounts={accountList} value={shown} onChange={setAccountChoice} withAll={withAll}
                     openCounts={openByAccount} openTotal={headerDay ? headerDay.open.length : null} />
      )}
      </div>
      <Suspense fallback={<Loading />}>
      {accountScreens && !accountsKnown ? <Loading /> : tab === 'desk' ? (
        <div className="desk-shell">
          {/*
            The Live screen: the KPI strip, three columns (market read · chart
            and the selected strike · the decision), and under them the full
            option chain -- once its own tab, now where the strike is chosen.
          */}
          {err && !data && <div className="err">{err}</div>}
          {busy && !data && <Loading />}
          {data && snap && (
            <ErrorBoundary where="Live screen">
              <Overview
                data={data}
                trade={trade}
                expiries={expiries}
                onExpiry={setExpiry}
                selected={focus}
                onSelect={setFocus}
                tick={liveSpot}
                bars={liveBars}
                ltp={stream.live ? stream.ltp : null}
                controls={
                  <>
                    <Select ariaLabel="when" value={live ? 'live' : 'past'} onValueChange={(v) => setLive(v === 'live')}>
                      <SelectItem value="live">Live now</SelectItem>
                      <SelectItem value="past">Past date</SelectItem>
                    </Select>
                    {!live && (
                      <Suspense fallback={<span className="dim">Loading…</span>}>
                        <DateTimePicker value={when} onChange={setWhen} maxDate={new Date()} />
                      </Suspense>
                    )}
                    {expiries.length > 0 && Boolean(expiry && expiry !== defaultExpiry) && (
                      <button className="pinned" onClick={forgetExpiry} title="Back to the default expiry">Reset expiry</button>
                    )}
                    <Button variant="outline" size="sm" onClick={() => void load()} disabled={busy}>
                      <RefreshCw className={busy ? 'h-4 w-4 animate-spin' : 'h-4 w-4'} aria-hidden />
                      {busy ? 'Loading…' : 'Refresh'}
                    </Button>
                    {live && (
                      <Button variant={autoRefresh ? 'default' : 'outline'} size="sm" onClick={() => setAutoRefresh((v) => !v)}
                        title={`Reload the live chain every ${REFRESH_SECONDS} seconds`} aria-pressed={autoRefresh}>
                        <Activity className="h-4 w-4" aria-hidden />
                        {autoRefresh ? 'Auto' : 'Manual'}
                      </Button>
                    )}
                  </>
                }
              />
            </ErrorBoundary>
          )}


          {/*
            The full board, at the bottom of the Live screen (22 Sep 2026) rather
            than on a tab of its own: every column of every strike, with its own
            controls. A tap on a price opens the same ticket; a tap on a strike
            makes it the one the panels above are about.
          */}
          <section className="live-chain fold-host rounded-xl border border-solid border-border bg-[var(--panel)] p-3" data-folded={!chainOpen} aria-label="Option chain">
            <div className="desk-section-header fold-head !mt-0">
              <div className="desk-section-title-wrap">
                <FoldButton open={chainOpen} onToggle={() => setChainOpen(!chainOpen)} label="option chain board" />
                <div className="desk-section-icon" style={{ background: 'color-mix(in srgb, var(--violet) 12%, transparent)', color: 'var(--violet)' }}>
                  <BarChart3 size={18} />
                </div>
                <div>
                  <h2 className="desk-section-title">Option Chain Board</h2>
                  <span className="desk-section-subtitle">{snap?.expiry ? `${snap.expiry} Expiry` : 'Active Board'} · 27 Columns · Calls &amp; Puts Matrix</span>
                </div>
              </div>
              <div className="desk-section-badges">
                <span className="desk-badge-pill" style={{ background: 'var(--accent-soft)', color: 'var(--accent)', border: '1px solid var(--accent-line)' }}>
                  ATM: {snap?.atm ? snap.atm.toLocaleString() : '—'}
                </span>
                <span className="desk-badge-pill" style={{ background: 'color-mix(in srgb, var(--text) 5%, transparent)', color: 'var(--muted)', border: '1px solid var(--line)' }}>
                  {distinctStrikes > 0 ? `${distinctStrikes} Strikes` : '— Strikes'}
                </span>
                <span className="desk-badge-pill" style={{ background: 'color-mix(in srgb, var(--text) 5%, transparent)', color: 'var(--muted)', border: '1px solid var(--line)' }}>
                  {data?.legs ? `${data.legs.length} Contracts` : '— Contracts'}
                </span>
              </div>
            </div>

          {data && snap && (
            <>
              <div className="chain-bar">
                <span className="dim">
                  {isShowingAllStrikes
                    ? `Showing all ${distinctStrikes} strikes (${data.legs.length} contracts) · ${snap.step} apart`
                    : `Showing ${distinctStrikes} of ${totalStrikes} strikes (${data.legs.length} contracts) · ${snap.step} apart`}
                  {data.recommendation.ok && data.recommendation.sides.length > 0
                    ? ' · highlighted = desk’s pick'
                    : ' · nothing qualifies today'}
                  {totalStrikes > width * 2 && (
                    <>
                      {' · '}
                      <button
                        type="button"
                        className="chain-link"
                        aria-pressed={allStrikes}
                        onClick={() => setAllStrikes(!allStrikes)}
                      >
                        {allStrikes
                          ? `showing all strikes · show ±${width} near ATM`
                          : `show all ${totalStrikes} strikes`}
                      </button>
                    </>
                  )}
                </span>

                <ToggleGroup
                  type="single"
                  value={chainView}
                  onValueChange={(v) => v && setChainView(v as 'calls' | 'puts' | 'both')}
                  aria-label="which side of the board"
                >
                  <ToggleGroupItem value="calls">Calls</ToggleGroupItem>
                  <ToggleGroupItem value="puts">Puts</ToggleGroupItem>
                  <ToggleGroupItem value="both" disabled={narrow} title={narrow ? 'Both sides is 27 columns — too wide for this screen' : undefined}>
                    Both
                  </ToggleGroupItem>
                </ToggleGroup>

                <button
                  type="button"
                  className={`chain-chip${eligibleOnly ? ' on' : ''}`}
                  onClick={() => setEligibleOnly((v) => !v)}
                  aria-pressed={eligibleOnly}
                  title="Hide the strikes the arithmetic refuses outright. Warned-about strikes stay."
                >
                  Eligible only
                </button>

                <button type="button" className="chain-chip" onClick={exportChain} title="Download the whole board as CSV">
                  <Download size={13} aria-hidden /> Export
                </button>

                <ColumnPicker
                  value={chainColumns}
                  onChange={setCols}
                  order={chainOrder}
                  onOrderChange={setOrder}
                />
              </div>
              <ErrorBoundary where="Chain">
                <Board
                  legs={data.legs}
                  snap={snap}
                  sides={sides}
                  columns={chainColumns}
                  columnOrder={chainOrder}
                  onSell={openTicket}
                  onInspect={inspectLeg}
                  focus={focus}
                  pair={pair}
                  onFocus={focusLeg}
                  view={chainView}
                  eligibleOnly={eligibleOnly}
                  maxSpreadPct={trade?.limits.maxSpreadPct}
                  // Only on a live board: "you hold this" on a past snapshot would be about the wrong day.
                  held={snap.live ? held : undefined}
                />
              </ErrorBoundary>
            </>
          )}
          </section>
        </div>
      ) : tab === 'trade' ? (
        allWanted ? (
          // All accounts: every trading account's figures added, and every one's positions in one list.
          <div className="flex flex-col gap-3" key="positions-all">
            <ErrorBoundary where="Account">
              <AccountCard status={allTrade} onSettings={openSettings} />
            </ErrorBoundary>
            <ErrorBoundary where="Positions">
              <PositionsCard trades={allTrade?.open ?? []} onChanged={() => void allPoll.refresh()} />
            </ErrorBoundary>
          </div>
        ) : shownOther && !otherTrading ? (
          // An account that is switched off has no desk: what Delta has for it, and where to switch it on.
          <ErrorBoundary where="Account summary">
            <AccountSummaryCard key={shownOther.id} account={shownOther} />
          </ErrorBoundary>
        ) : otherTrading ? (
          // Another account that is trading: its own desk's account figures and positions.
          <div className="flex flex-col gap-3" key={`positions-${otherTrading.id}`}>
            <ErrorBoundary where="Account">
              <AccountCard status={otherTrade} onSettings={openSettings} />
            </ErrorBoundary>
            <ErrorBoundary where="Positions">
              <PositionsCard trades={otherTrade?.open ?? []} onChanged={() => void otherPoll.refresh()} />
            </ErrorBoundary>
          </div>
        ) : (
        <div className="flex flex-col gap-3">
          <ErrorBoundary where="Account">
            <AccountCard status={trade} onSettings={openSettings} />
          </ErrorBoundary>
          <ErrorBoundary where="Positions">
            <PositionsCard trades={trade?.open ?? []} onChanged={() => void refreshTrade()} />
          </ErrorBoundary>
        </div>
        )
      ) : tab === 'orders' ? (
        <ErrorBoundary where="Orders">
          <OrdersPanel key={`orders-${shown}`} />
        </ErrorBoundary>
      ) : tab === 'strategy' ? (
        // The signal strategies -- their limits, each strategy's row and the trade history -- lead the Strategy
        // screen (4 Oct 2026); they sat under Entry setups on Live. Placement only: the card is the same card.
        // Only the signal strategies: the time-of-day strategies and their run log left this screen the same day.
        <ErrorBoundary where="Signal strategies">
          <SignalStrategiesCard key={`strategies-${shown}`} onSettings={openSettings} />
        </ErrorBoundary>
      ) : tab === 'settings' ? (
        <ErrorBoundary where="Settings">
          <SettingsScreen key={`settings-${shown}`} account={accountList.length > 1 ? accountList.find((a) => a.id === shownId)?.name ?? null : null}
                          status={otherTrading ? otherTrade : shownOther ? null : trade} live={trade?.mode === 'live'}
                          section={settingsSection} onSection={setSettingsSection} />
        </ErrorBoundary>
      ) : tab === 'pnl' ? (
        <ErrorBoundary where="Profit and loss">
          <ReportPanel key={`pnl-${shown}`} />
        </ErrorBoundary>
      ) : tab === 'methods' ? (
        // The methods' record, and under it every signal they gave: the signal history sat under Entry setups on
        // Live until 4 Oct 2026. Placement only.
        // One column that is exactly the screen's width: a bare grid sizes its column to the widest table inside
        // it, which pushed the whole screen wider than the window.
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
          <ErrorBoundary where="Methods report">
            <MethodReport />
          </ErrorBoundary>
          <ErrorBoundary where="Signal history">
            <SignalHistory />
          </ErrorBoundary>
          {/* The options sold against those signals, their exits worked again under other rules (3 Nov 2026). For the account shown. */}
          <ErrorBoundary where="Option history">
            <OptionHistory key={`option-history-${shown}`} />
          </ErrorBoundary>
        </div>
      ) : tab === 'market' ? (
        // The kind of market each expiry day had, and what the methods made on it -- for the account shown.
        <ErrorBoundary where="Market report">
          <MarketReport key={`market-${shown}`} account={shownId} wide />
        </ErrorBoundary>
      ) : tab === 'replay' ? (
        <ErrorBoundary where="Replay">
          <ReplayScreen key={`replay-${shown}`} account={shownId} accounts={accountNames} />
        </ErrorBoundary>
      ) : tab === 'lots' ? (
        // The Lots calculator (21 Dec 2026): every account side by side, so no account tabs.
        <ErrorBoundary where="Calculator">
          <div className="card min-w-0 p-3">
            <LotsScreen accounts={accountNames} />
          </div>
        </ErrorBoundary>
      ) : tab === 'burst' ? (
        // The burst buy (15 Dec 2026): one setting for the whole desk -- no account tabs -- and every account's buys.
        <ErrorBoundary where="Burst buy">
          <div className="card min-w-0 p-3">
            <BurstBuyCard accounts={accountNames} />
          </div>
        </ErrorBoundary>
      ) : tab === 'burst-sell' ? (
        <ErrorBoundary where="Burst sell">
          <div className="card min-w-0 p-3">
            <BurstSellCard accounts={accountNames} />
          </div>
        </ErrorBoundary>
      ) : (
        <ErrorBoundary where="Logs">
          <LogsPanel />
        </ErrorBoundary>
      )}
      </Suspense>
      </main>
      </div>

      {inspecting && snap && (
        <Suspense fallback={null}>
          <StrikeAnalysis
            legs={data?.legs ?? []}
            strike={inspecting.strike}
            side={inspecting.cp}
            snap={snap}
            open={inspectOpen}
            onOpenChange={setInspectOpen}
            onSell={snap.live ? sellLeg : undefined}
          />
        </Suspense>
      )}

      {ticket && (
        <Suspense fallback={null}>
          <OrderTicket
            seed={ticket}
            open={ticketOpen}
            onOpenChange={setTicketOpen}
            onPlaced={() => void refreshTrade()}
            balanceUsd={trade?.balanceUsd ?? null}
          />
        </Suspense>
      )}
    </div>
  );
}
