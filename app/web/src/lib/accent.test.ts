import { describe, expect, it } from 'vitest';
import { ACCENT_PRESETS, accentTokens, applyAccent, contrast, GROUNDS } from '@/lib/accent';

describe('the desk colour', () => {
  const some = [...ACCENT_PRESETS.flatMap((p) => (p.hex ? [p.hex] : [])), '#ffff00', '#000080', '#00ff00', '#808080', '#ffffff', '#000000', '#7350ea'];
  it('[critical] any colour reads: its words 4.5:1 on every page and card, the words on it 4.5:1', () => {
    for (const hex of some) for (const theme of ['dark', 'light'] as const) {
      const t = accentTokens(hex, theme);
      for (const g of GROUNDS[theme]) expect(contrast(t['--accent']!, g), `${hex} ${theme} on ${g}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t['--accent-ink']!, t['--accent-fill']!), `ink on ${hex}`).toBeGreaterThanOrEqual(4.5);
      expect(t['--accent-fill']).toBe(hex.toLowerCase());
    }
  });
  it('is put on the page and taken off again for the default', () => {
    const root = document.createElement('div');
    applyAccent('#2f6fed', 'dark', root);
    expect(root.style.getPropertyValue('--accent-fill')).toBe('#2f6fed');
    applyAccent(null, 'dark', root);
    expect(root.style.getPropertyValue('--accent-fill')).toBe('');
    applyAccent('red', 'dark', root);
    expect(root.style.getPropertyValue('--accent')).toBe('');
  });
});

import { applyPhoneBar, PHONE_BAR_PRESETS, phoneBarTokens } from '@/lib/phone-bar';
describe('the phone bar colour', () => {
  it('[critical] the chosen menu item and the chosen pill read on any bar colour', () => {
    for (const hex of [...PHONE_BAR_PRESETS.flatMap((p) => (p.hex ? [p.hex] : [])), '#ffff00', '#ffffff', '#000000', '#808080', '#e8711a']) {
      const t = phoneBarTokens(hex);
      expect(contrast(t['--dock-on-ink']!, t['--dock-on']!), `menu pill on ${hex}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t['--m-solid-ink']!, t['--m-solid']!), `chip on ${hex}`).toBeGreaterThanOrEqual(4.5);
    }
  });
  it('is taken off for the default', () => {
    const root = document.createElement('div');
    applyPhoneBar('#1e3a5f', root);
    expect(root.style.getPropertyValue('--dock')).toBe('#1e3a5f');
    applyPhoneBar(null, root);
    expect(root.style.getPropertyValue('--dock')).toBe('');
  });
});

import { faviconSvg, setFavicon } from '@/lib/favicon';
describe('the logo and the tab icon', () => {
  it('[critical] wear the chosen colour on the desk and the phone, orange with none', () => {
    expect(accentTokens('#2f6fed', 'dark')['--logo']).toBe('#2f6fed');
    expect(phoneBarTokens('#14532d')['--m-logo']).toBe('#14532d');
    expect(faviconSvg('#14532d', '#ffffff')).toContain('fill="#14532d"');
    document.head.innerHTML = '<link rel="icon" href="x">';
    setFavicon('#14532d');
    expect(decodeURIComponent(document.querySelector('link[rel="icon"]')!.getAttribute('href')!)).toContain('#14532d');
    setFavicon(null);
    expect(decodeURIComponent(document.querySelector('link[rel="icon"]')!.getAttribute('href')!)).toContain('#f7931a');
  });
});
