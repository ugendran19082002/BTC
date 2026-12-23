import { createContext, useContext, useMemo } from 'react';
import type { BrokerAccount } from '@/api/accounts';
import type { Glance } from '@/api/glance';
import type { Me } from '@/api/session';
import type { TradeStatus } from '@/types/trade';

/**
 * What every phone screen shares (6 Oct 2026): the desk's status and health, read once by the shell and handed
 * down, the account being shown, the clock, and how to move -- so five screens do not poll the same thing five
 * times.
 */

/** The bottom bar's screens. Orders is the first line of More since 19 Dec 2026 (owner: "orders menu into the More menu"). */
export type Tab = 'home' | 'pnl' | 'positions' | 'history' | 'more';
export type Sub = 'orders' | 'history' | 'pairs' | 'report' | 'price' | 'distance' | 'pressure' | 'account' | 'market' | 'strategies' | 'method-log' | 'ledger' | 'alerts' | 'settings' | 'burst' | 'burst-sell' | 'lots';
export type Route = { tab: Tab; sub: Sub | null; trade: string | null };

export const TABS: readonly Tab[] = ['home', 'pnl', 'positions', 'history', 'more'];
export const SUBS: readonly Sub[] = ['orders', 'history', 'pairs', 'report', 'price', 'distance', 'pressure', 'account', 'market', 'strategies', 'method-log', 'ledger', 'alerts', 'settings', 'burst', 'burst-sell', 'lots'];

/** The route in a URL's query: `?tab=history`, `?tab=more&sub=account`, `?trade=<id>` (the Telegram link). */
export function routeOf(search: string): Route {
  const q = new URLSearchParams(search);
  // A link or a bookmark from when Orders was a tab of its own still opens it.
  if (q.get('tab') === 'orders') return { tab: 'more', sub: 'orders', trade: q.get('trade')?.trim() || null };
  const tab = (TABS as readonly string[]).includes(q.get('tab') ?? '') ? (q.get('tab') as Tab) : 'home';
  const sub = tab === 'more' && (SUBS as readonly string[]).includes(q.get('sub') ?? '') ? (q.get('sub') as Sub) : null;
  const trade = q.get('trade')?.trim() || null;
  return { tab, sub, trade };
}

export function searchOf(r: Route): string {
  const q = new URLSearchParams();
  if (r.tab !== 'home') q.set('tab', r.tab);
  if (r.sub) q.set('sub', r.sub);
  if (r.trade) q.set('trade', r.trade);
  const s = q.toString();
  return s ? `?${s}` : '';
}

export type PhoneData = {
  me: Me;
  status: TradeStatus | null;
  statusError: Error | null;
  statusAt: number | null;
  glance: Glance | null;
  glanceError: Error | null;
  /** The trading accounts, and the one shown: an id, or every account. */
  accounts: BrokerAccount[];
  trading: BrokerAccount[];
  shown: number | 'all';
  /** The account to ask the server for: null is every account. */
  accountParam: number | null;
  now: number;
  /** The BTC perp now: its last trade as it prints (the stream), else the mark the glance read. `perpLive`: printing. */
  perp: number | null;
  perpLive: boolean;
  go: (to: Partial<Route>) => void;
  openTrade: (tradeId: string) => void;
  signOut: () => void;
  onSignedOut: () => void;
};

export const PhoneContext = createContext<PhoneData | null>(null);

/**
 * The perp as it prints, apart from the rest (10 Oct 2026): it moves up to twice a second, and in the one
 * context every screen redrew with it -- Orders' hundred rows among them, which never show it. The shell puts
 * the slower reading (the glance's mark) in `PhoneContext` and the printing one here.
 */
export type PerpNow = { perp: number | null; perpLive: boolean };
export const PerpContext = createContext<PerpNow | null>(null);

/** Everything, the printing perp included: for the screens that show it (Home, Positions, Alerts, a trade). */
export function usePhone(): PhoneData {
  const v = useContext(PhoneContext);
  const fast = useContext(PerpContext);
  if (!v) throw new Error('usePhone outside the phone shell');
  return useMemo(() => (fast ? { ...v, ...fast } : v), [v, fast]);
}

/**
 * Everything but the printing perp -- `perp` here is the glance's mark, read every 15 s: for the screens that do
 * not show it, which then redraw when their own figures move and not twice a second.
 */
export function usePhoneData(): PhoneData {
  const v = useContext(PhoneContext);
  if (!v) throw new Error('usePhoneData outside the phone shell');
  return v;
}
