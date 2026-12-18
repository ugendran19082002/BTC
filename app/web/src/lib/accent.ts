import { useEffect } from 'react';
import { useSynced } from '@/hooks/useSynced';
import { useTheme } from '@/lib/theme';
import { setFavicon } from '@/lib/favicon';

/**
 * The desk's own colour (18 Dec 2026, owner: "color change pandra maari venum ui backend db, profile popup, mobile side
 * theme change pakathla color picker, default ipa iruka color"). One colour, chosen in the account sheet on the desk or
 * beside the theme on the phone, kept with the desk's other choices (`/api/ui-settings`, a row in the database) so every
 * screen wears it. None chosen: the look as it was, from the style sheets.
 *
 * The chosen colour fills what is chosen (a tab, a button, a switch); as words on the page it is made lighter on dark and
 * darker on light until it reads (4.5 : 1 against the page and the cards), and the words on a filled part are white or
 * black, whichever reads better -- so no colour can make the desk unreadable.
 */
export const ACCENT_KEY = 'desk:accent';
export const HEX = /^#[0-9a-f]{6}$/i;

export const ACCENT_PRESETS: { name: string; hex: string | null }[] = [
  { name: 'Default', hex: null },
  { name: 'Blue', hex: '#2f6fed' },
  { name: 'Teal', hex: '#0f9d8a' },
  { name: 'Green', hex: '#1f9d55' },
  { name: 'Gold', hex: '#f0b90b' },
  { name: 'Orange', hex: '#e8711a' },
  { name: 'Red', hex: '#d9363e' },
  { name: 'Pink', hex: '#d63384' },
];

type Rgb = [number, number, number];
const rgbOf = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const hexOf = (c: Rgb) => '#' + c.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('');
const lum = (c: Rgb) => {
  const [r = 0, g = 0, b = 0] = c.map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export const contrast = (a: string, b: string) => {
  const [x = 0, y = 0] = [lum(rgbOf(a)), lum(rgbOf(b))].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};
const mix = (c: Rgb, to: Rgb, t: number): Rgb => c.map((v, i) => v + ((to[i] ?? v) - v) * t) as Rgb;

/** The page and card colours words must read on, per theme: the hardest of the desk's and the phone's. */
export const GROUNDS: Record<'dark' | 'light', string[]> = {
  dark: ['#000000', '#0b0b0f', '#17181d', '#1c1c1e', '#2c2c2e'],
  light: ['#ffffff', '#eef0f4', '#e6e6ea', '#f1f1f4'],
};

/** Every colour the chosen one sets, for this theme. */
export function accentTokens(hex: string, theme: 'dark' | 'light'): Record<string, string> {
  const fill = hex.toLowerCase();
  const toward: Rgb = theme === 'dark' ? [255, 255, 255] : [0, 0, 0];
  let text = fill;
  for (let t = 0; t <= 1 && GROUNDS[theme].some((g) => contrast(text, g) < 4.6); t += 0.04) text = hexOf(mix(rgbOf(fill), toward, t));
  const ink = contrast(fill, '#ffffff') >= contrast(fill, '#000000') ? '#ffffff' : '#000000';
  return {
    '--accent': text,
    '--accent-fill': fill,
    '--accent-ink': ink,
    '--accent-soft': `color-mix(in srgb, ${fill} ${theme === 'dark' ? 16 : 13}%, transparent)`,
    '--accent-line': `color-mix(in srgb, ${fill} 45%, transparent)`,
    '--ring': `${fill}80`,
    // The ₹ logo in the chosen colour, its sign in the colour that reads on it.
    '--logo': fill,
    '--logo-ink': ink,
    // What is chosen: the phone gives it its own colour (green) by default; a colour chosen here is worn there too.
    '--chosen': fill,
    '--chosen-ink': ink,
    '--chosen-text': text,
    '--chosen-soft': `color-mix(in srgb, ${fill} ${theme === 'dark' ? 16 : 13}%, transparent)`,
    '--chosen-line': `color-mix(in srgb, ${fill} 45%, transparent)`,
  };
}

const NAMES = ['--logo', '--logo-ink', '--accent', '--accent-fill', '--accent-ink', '--accent-soft', '--accent-line', '--ring', '--chosen', '--chosen-ink', '--chosen-text', '--chosen-soft', '--chosen-line'];
/** Put the colour on the page (on the root's own style, over every sheet), or take it off for the default. */
export function applyAccent(hex: string | null, theme: 'dark' | 'light', root: HTMLElement = document.documentElement) {
  for (const n of NAMES) root.style.removeProperty(n);
  if (!hex || !HEX.test(hex)) return;
  for (const [n, v] of Object.entries(accentTokens(hex, theme))) root.style.setProperty(n, v);
}

/** The chosen colour (null = default) and its setter. */
export function useAccent() {
  const [kept, set, reset] = useSynced<string | null>(ACCENT_KEY, null);
  const hex = typeof kept === 'string' && HEX.test(kept) ? kept.toLowerCase() : null;
  return [hex, (next: string | null) => (next ? set(next.toLowerCase()) : reset())] as const;
}

/** Once on each app: keeps the page in the chosen colour as it and the theme change. */
export function useAccentOnPage({ favicon = true }: { favicon?: boolean } = {}) {
  const [hex] = useAccent();
  const { theme } = useTheme();
  useEffect(() => {
    applyAccent(hex, theme === 'light' ? 'light' : 'dark');
    if (favicon) setFavicon(hex, hex ? accentTokens(hex, 'dark')['--accent-ink'] : undefined);
  }, [hex, theme, favicon]);
}
