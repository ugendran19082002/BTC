import { useEffect } from 'react';
import { useSynced } from '@/hooks/useSynced';
import { accentTokens, contrast, HEX, useAccent } from '@/lib/accent';
import { setFavicon } from '@/lib/favicon';

/**
 * The phone's dark parts in a colour of the owner's choosing (18 Dec 2026, owner: "mobile black color change pandra ui
 * backend db color picker venum mobile view"): the floating menu bar and the chosen pill (an account, a filter). Kept with
 * the desk's other choices (`/api/ui-settings`), so every phone wears it; none chosen, the black it was.
 *
 * Words on the bar are light on a dark colour and dark on a light one, whichever reads; the chosen menu item is a white
 * pill on a dark bar (its words the bar's colour when that reads on white) and a dark one on a light bar.
 */
export const PHONE_BAR_KEY = 'desk:phone-bar';

export const PHONE_BAR_PRESETS: { name: string; hex: string | null }[] = [
  { name: 'Default', hex: null },
  { name: 'Graphite', hex: '#3a3a3c' },
  { name: 'Navy', hex: '#1e3a5f' },
  { name: 'Purple', hex: '#4c2a9e' },
  { name: 'Blue', hex: '#1d4ed8' },
  { name: 'Teal', hex: '#0f5257' },
  { name: 'Green', hex: '#14532d' },
  { name: 'Maroon', hex: '#6b1d2a' },
];

/** Every colour the bar sets. */
export function phoneBarTokens(hex: string): Record<string, string> {
  const bar = hex.toLowerCase();
  const darkBar = contrast(bar, '#ffffff') >= contrast(bar, '#000000');
  const pill = darkBar ? '#ffffff' : '#0b0c0f';
  const pillInk = contrast(bar, pill) >= 4.5 ? bar : darkBar ? '#000000' : '#ffffff';
  return {
    '--dock': bar,
    '--dock-ink': darkBar ? 'color-mix(in srgb, #ffffff 78%, transparent)' : 'color-mix(in srgb, #000000 72%, transparent)',
    '--dock-on': pill,
    '--dock-on-ink': pillInk,
    '--m-solid': bar,
    '--m-solid-ink': darkBar ? '#ffffff' : '#000000',
    '--m-logo': bar,
    '--m-logo-ink': darkBar ? '#ffffff' : '#000000',
  };
}

const NAMES = ['--m-logo', '--m-logo-ink', '--dock', '--dock-ink', '--dock-on', '--dock-on-ink', '--m-solid', '--m-solid-ink'];
export function applyPhoneBar(hex: string | null, root: HTMLElement = document.documentElement) {
  for (const n of NAMES) root.style.removeProperty(n);
  if (!hex || !HEX.test(hex)) return;
  for (const [n, v] of Object.entries(phoneBarTokens(hex))) root.style.setProperty(n, v);
}

export function usePhoneBar() {
  const [kept, set, reset] = useSynced<string | null>(PHONE_BAR_KEY, null);
  const hex = typeof kept === 'string' && HEX.test(kept) ? kept.toLowerCase() : null;
  return [hex, (next: string | null) => (next ? set(next.toLowerCase()) : reset())] as const;
}

/** On the phone: keeps its bar in the chosen colour; taken off as the phone closes, so the desk never wears it. */
export function usePhoneBarOnPage() {
  const [hex] = usePhoneBar();
  const [accent] = useAccent();
  useEffect(() => { applyPhoneBar(hex); return () => applyPhoneBar(null); }, [hex]);
  // The tab icon: the phone's bar colour, else its colour, else the orange (the desk's own hook leaves it to this one).
  useEffect(() => {
    if (hex) setFavicon(hex, phoneBarTokens(hex)['--m-logo-ink']);
    else setFavicon(accent, accent ? accentTokens(accent, 'dark')['--accent-ink'] : undefined);
  }, [hex, accent]);
}
