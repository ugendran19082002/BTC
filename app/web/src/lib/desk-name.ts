import { useSynced } from '@/hooks/useSynced';

/**
 * The desk's own name (18 Dec 2026, owner: "BTC DESK name edit pandra maari"): written in the header, the browser tab
 * and the phone's Home, chosen in the account sheet. Kept with the desk's other choices (`/api/ui-settings`, a row in
 * the database), so every screen and the phone show the same name; the server refuses one that is not 1-30 letters
 * (`ui/settings.ts`). The sign-in page and the authenticator app keep "BTC Desk": the first is read before anyone is
 * signed in, the second was written into the app when two-step sign-in was set up.
 */
export const DESK_NAME_KEY = 'desk:name';
export const DEFAULT_DESK_NAME = 'BTC Desk';
export const DESK_NAME_MAX = 30;

/** Spaces trimmed and run together; null when nothing is left or it is too long. */
export function cleanDeskName(raw: string): string | null {
  const s = raw.replace(/\s+/g, ' ').trim();
  return s.length > 0 && s.length <= DESK_NAME_MAX ? s : null;
}

/** The name now -- a kept value the server would refuse is never shown -- its setter, and the way back to the default. */
export function useDeskName(): readonly [string, (name: string) => void, () => void] {
  const [kept, set, reset] = useSynced<string>(DESK_NAME_KEY, DEFAULT_DESK_NAME);
  return [typeof kept === 'string' ? cleanDeskName(kept) ?? DEFAULT_DESK_NAME : DEFAULT_DESK_NAME, set, reset] as const;
}
