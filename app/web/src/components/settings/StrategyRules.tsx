import { setCapSwap, setMomentumGuard, setReentry, setSideMax, setSignalMaxOpen, setSignalSwap, setStrikeFixed, setStrikeFull, setStrikeMax, setZoneFresh } from '@/api/strategy';
import { CapSwap, SignalSwap } from '@/components/strategy/CapSwap';
import { GlobalMaxOpen } from '@/components/strategy/MaxOpen';
import { MomentumGuard } from '@/components/strategy/MomentumGuard';
import { Reentry } from '@/components/strategy/Reentry';
import { SideMax } from '@/components/strategy/SideMax';
import { StrikeMax } from '@/components/strategy/StrikeMax';
import { ZoneFresh } from '@/components/strategy/ZoneFresh';
import { PopoverInPlace } from '@/components/ui/popover';
import { signalTotals } from '@/lib/strategy-totals';
import { accountScope } from '@/lib/account-scope';
import type { StrategySettings } from './useStrategySettings';

/**
 * The account-wide settings of its strategies (owner, 18 Dec 2026: "strategy menu la irukra settings ... move to new
 * setting section"): they were a row of pills over the strategies. The same editors, saved the same way. Each one is
 * shown only where the server sends it, as before.
 */

/** How many trades may be open at once: in all, on each side, on one strike. */
export function OpenTradeLimits({ s }: { s: StrategySettings }) {
  const { data, busy, act, setFailed } = s;
  if (!data) return <p className="m-0 text-[12px] text-muted-foreground">Reading the limits…</p>;
  if (data.signalMaxOpen === undefined) return <p className="m-0 text-[12px] text-muted-foreground">Not on this server yet.</p>;
  const allowed = signalTotals(data.strategies.filter((x) => x.config.trigger === 'signal'), null, null).entries;
  return (
    <div className="setting-fields">
      <GlobalMaxOpen value={data.signalMaxOpen} allowed={allowed} openNow={data.openNow ?? 0} busy={busy === 'max-open'}
                     onSave={(n) => act('max-open', () => setSignalMaxOpen(n))} onInvalid={setFailed} />
      {data.openBySide && data.signalSideMaxPct && (
        <SideMax pct={data.signalSideMaxPct} cap={data.signalMaxOpen} open={data.openBySide} busy={busy === 'side-max'}
                 onSave={(side, pct) => act('side-max', () => setSideMax(side, pct))} onInvalid={setFailed} />
      )}
      {data.signalStrikeMaxPct !== undefined && (
        <StrikeMax
          pct={data.signalStrikeMaxPct} fixed={data.signalStrikeFixed ?? null} cap={data.signalMaxOpen} busiest={data.busiestStrike ?? null}
          full={data.signalStrikeFull} busy={busy === 'strike-max'}
          onSave={(n) => act('strike-max', () => setStrikeMax(n))}
          // The fixed rule (26 Nov 2026), offered where the server says it has it.
          onSaveFixed={data.signalStrikeFixed !== undefined ? (n) => act('strike-max', () => setStrikeFixed(n)) : undefined}
          onSaveFull={(mode) => act('strike-max', () => setStrikeFull(mode))}
          onInvalid={setFailed}
        />
      )}
    </div>
  );
}

/** Momentum, IV spike and thin bid; and how late a zone fill may still be entered. */
export function EntryGuards({ s }: { s: StrategySettings }) {
  const { data, busy, act } = s;
  if (!data?.signalMomentumGuard && !data?.signalZoneFreshS) return null;
  return (
    <PopoverInPlace>
      {data.signalMomentumGuard && (
        <MomentumGuard guard={data.signalMomentumGuard} now={data.signalMomentumGuard.now} ivNow={data.signalMomentumGuard.ivNow} busy={busy === 'momentum-guard'}
                       onSave={(g) => act('momentum-guard', () => setMomentumGuard(g))} />
      )}
      {data.signalZoneFreshS && (
        <ZoneFresh seconds={data.signalZoneFreshS} busy={busy === 'zone-fresh'} onSave={(ch) => act('zone-fresh', () => setZoneFresh(ch))} />
      )}
    </PopoverInPlace>
  );
}

/** A trade that has kept its share bought back for a new signal; and sold again after an SL or a target. */
export function SwapAndReentry({ s }: { s: StrategySettings }) {
  const { data, busy, act } = s;
  if (!data) return null;
  return (
    <PopoverInPlace>
      {data.signalSwap && accountScope() !== null && (
        <SignalSwap swap={data.signalSwap} busy={busy === 'signal-swap'} onSave={(w) => act('signal-swap', () => setSignalSwap(w))} />
      )}
      {data.signalCapSwap && <CapSwap swap={data.signalCapSwap} busy={busy === 'cap-swap'} onSave={(w) => act('cap-swap', () => setCapSwap(w))} />}
      {data.signalReentry && (
        <Reentry reentry={data.signalReentry} today={data.signalReentry.today ?? null} busy={busy === 'reentry'} onSave={(r) => act('reentry', () => setReentry(r))} />
      )}
    </PopoverInPlace>
  );
}
