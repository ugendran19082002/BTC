import { describe, expect, it } from 'vitest';
import { FIRST_TAB, TABS, asTab } from '@/App';

/**
 * On 18 September Settings was in the menu and not in the list a click is
 * checked against, so every click on it fell back to Live — the button was
 * there, and nothing happened. Since 18 December the list is the menu itself;
 * this holds which screens it has, and their order.
 */

describe('the tab list', () => {
  it('[critical] every screen the desk has is in the list a click is checked against', () => {
    expect([...TABS]).toEqual(['strategy', 'desk', 'trade', 'orders', 'pnl', 'burst', 'burst-sell', 'methods', 'market', 'replay', 'lots', 'settings', 'errors']);
    for (const t of TABS) expect(asTab(t)).toBe(t);
  });

  it('[critical] Strategy is first in the menu and the screen a new browser opens on', () => {
    expect(TABS[0]).toBe('strategy');
    expect(FIRST_TAB).toBe('strategy');
  });

  it('a tab remembered from an older build falls back to Live rather than a blank screen', () => {
    expect(asTab('whatever-this-was')).toBe('desk');
    expect(asTab('')).toBe('desk');
    // The Option Chain tab (removed 22 Sep 2026): its board is at the bottom of Live now.
    expect(asTab('chain')).toBe('desk');
  });

  it('Signals was folded into Live, so its old tab falls back rather than blanking', () => {
    // A second tab for half a day (27 Sep 2026), then merged into the Live
    // screen beside the signal history. Anyone whose browser remembers it must
    // land on Live, not on nothing.
    expect(asTab('signals')).toBe('desk');
    expect(asTab('desk')).toBe('desk');
  });
});
