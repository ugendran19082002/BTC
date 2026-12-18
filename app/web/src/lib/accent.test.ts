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
