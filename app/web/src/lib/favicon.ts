/**
 * The browser tab's ₹ icon in the colour the screen wears (18 Dec 2026, owner: "desk side desk color, app side app color
 * based show icon color"): the desk's colour on the desk, the phone's on the phone; orange (index.html's) with none.
 */
export const LOGO_ORANGE = '#f7931a';

export function faviconSvg(fill: string, ink: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7.5" fill="${fill}"/>`
    + `<g fill="none" stroke="${ink}" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round"><path d="M10 8.5h12"/><path d="M10 13.3h12"/>`
    + '<path d="M12.6 8.5c6.1 0 6.6 9.6 0 9.6H10.4"/><path d="M12.8 18.1 20.6 25"/></g></svg>';
}

/** Put the tab icon in this colour; null puts the orange back. */
export function setFavicon(fill: string | null, ink = '#ffffff') {
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) return;
  link.href = `data:image/svg+xml,${encodeURIComponent(faviconSvg(fill ?? LOGO_ORANGE, fill ? ink : '#ffffff'))}`;
}
