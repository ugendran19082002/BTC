import { usePersisted } from '@/hooks/usePersisted';

/**
 * The delta whose strike distance the phone shows (owner, 24 Dec 2026: "default 0.14 ... dropdown top right corner 0.15 to
 * 0.05 change ... local storage save"): Home's distance card and the Distance changes screen read the same one. Look only --
 * the distance rule keeps its own delta. Kept in this phone's browser, not on the desk.
 */
export const DISTANCE_REFS = [0.15, 0.14, 0.13, 0.12, 0.11, 0.1, 0.09, 0.08, 0.07, 0.06, 0.05] as const;
export const DISTANCE_REF_DEFAULT = 0.14;

export const distanceRefOf = (v: unknown): number =>
  typeof v === 'number' && DISTANCE_REFS.some((r) => Math.abs(r - v) < 1e-9) ? Math.round(v * 100) / 100 : DISTANCE_REF_DEFAULT;

export function useDistanceRef(): [number, (v: number) => void] {
  const [saved, set] = usePersisted<number>('phone:distance-ref', DISTANCE_REF_DEFAULT);
  return [distanceRefOf(saved), (v: number) => set(distanceRefOf(v))];
}
