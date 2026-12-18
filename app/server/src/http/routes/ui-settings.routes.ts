import type { FastifyInstance } from 'fastify';
import { ACCENT_KEY, accentProblem, PHONE_BAR_KEY, DESK_NAME_KEY, deskNameProblem, KEY, MAX_KEYS, MAX_VALUE_BYTES, uiSettings } from '../../ui/settings.js';
import { refuse } from '../refuse.js';

/** The screen's own choices, one row each (`ui/settings.ts`): read all at once as a page opens, set one at a time. */
export function registerUiSettingsRoutes(app: FastifyInstance) {
  const store = uiSettings();

  app.get('/api/ui-settings', async () => ({ settings: await store.all() }));

  app.put('/api/ui-settings', async (req, reply) => {
    const b = (req.body ?? {}) as { key?: unknown; value?: unknown; at?: unknown };
    if (typeof b.key !== 'string' || !KEY.test(b.key)) return refuse(reply, 400, { error: 'A setting\'s key is a name of letters, digits and . _ : - (at most 100).' });
    if (b.value === undefined) return refuse(reply, 400, { error: 'A setting needs a value; delete it to go back to the default.' });
    if (b.key === DESK_NAME_KEY) {
      const why = deskNameProblem(b.value);
      if (why) return refuse(reply, 400, { error: why });
      b.value = (b.value as string).replace(/\s+/g, ' ').trim();
    }
    if (b.key === ACCENT_KEY || b.key === PHONE_BAR_KEY) {
      const why = accentProblem(b.value);
      if (why) return refuse(reply, 400, { error: why });
      b.value = (b.value as string).toLowerCase();
    }
    const json = JSON.stringify(b.value);
    if (Buffer.byteLength(json) > MAX_VALUE_BYTES) return refuse(reply, 413, { error: `A setting is at most ${MAX_VALUE_BYTES / 1024} KB.` });
    const now = Date.now();
    // When the screen made the choice, never later than now: a browser's clock ahead must not freeze it.
    const at = typeof b.at === 'number' && Number.isFinite(b.at) && b.at > 0 ? Math.min(Math.round(b.at), now) : now;
    if ((await store.count()) >= MAX_KEYS && !(b.key in (await store.all()))) return refuse(reply, 422, { error: `At most ${MAX_KEYS} settings are kept.` });
    return { ok: true, key: b.key, ...(await store.set(b.key, b.value, at)) };
  });

  // The phone app's manifest with the desk's own name (18 Dec 2026, owner: "app icon name"): the name under the
  // home-screen icon. Served here, not as a fixed file, so it follows the name chosen on the desk; asked for with the
  // sign-in cookie (the page's link is use-credentials), so the name is only given to a signed-in browser.
  app.get('/api/m-manifest.json', async (_req, reply) => {
    const kept = (await store.all())[DESK_NAME_KEY]?.value;
    const name = typeof kept === 'string' && !deskNameProblem(kept) ? kept.replace(/\s+/g, ' ').trim() : 'BTC Desk';
    return reply.type('application/manifest+json; charset=utf-8').header('Cache-Control', 'no-cache').send(phoneManifest(name));
  });

  app.delete('/api/ui-settings/:key', async (req, reply) => {
    const { key } = req.params as { key: string };
    if (!KEY.test(key)) return refuse(reply, 400, { error: 'No such setting.' });
    await store.remove(key);
    return { ok: true };
  });
}

/** The phone app's manifest (public/m-manifest.json's, its name the desk's). */
export function phoneManifest(name: string) {
  return {
    id: '/m', name, short_name: name.length > 12 ? name.slice(0, 12).trim() : name,
    description: 'The desk at a glance: health, today\'s P&L and open positions. Read only.',
    start_url: '/m', scope: '/m', display: 'standalone', orientation: 'portrait',
    background_color: '#0a0d10', theme_color: '#0a0d10',
    icons: [
      { src: '/m-icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/m-icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/m-icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
