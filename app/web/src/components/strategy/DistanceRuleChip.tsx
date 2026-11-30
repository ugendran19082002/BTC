import { getDistanceDelta, type DistanceDeltaSetting, type DistanceReading } from '@/api/desk';
import { usePoll } from '@/hooks/usePoll';

/**
 * The distance rule beside the other green chips of the strategy screen (owner, 30 Nov 2026: "green colour maari 0.14
 * distance mention, user-friendly"): the 0.14 delta strike's distance from BTC now, an hour before and in points, and
 * what the rule does with it -- green while the strikes are sold as usual, amber while it is moving them further out.
 * The switch and the numbers are on the account's own card (DistanceDeltaCard); this only says it.
 */
export type ChipState = { tone: 'up' | 'warn' | 'muted'; label: string; title: string };
const pct = (x: number | null) => (x === null ? '—' : `${x.toFixed(2)}%`);
export function chipState(s: DistanceDeltaSetting, r: DistanceReading | null): ChipState {
  const dist = r?.now ?? null;
  const reading = dist === null ? 'no reading' : `${pct(dist)}${r?.pts ? ` · ${r.pts.toLocaleString('en-IN')} pts` : ''}${r?.hourAgo != null ? ` · 1h ago ${pct(r.hourAgo)}` : ''}`;
  const head = `${s.ref} Δ distance ${reading}`;
  const rule = `zone ${pct(s.zoneLo)}–${pct(s.zoneHi)} → Δ ${s.zoneDelta.toFixed(2)} · fall (< ${pct(s.near)}, ${s.fall.toFixed(2)} closer in 1h) → Δ ${s.fallDelta.toFixed(2)}`;
  if (!s.on) return { tone: 'muted', label: `${head} · rule off`, title: `Distance rule off: every strategy sells its own delta. When on: ${rule}.` };
  if (r?.by === 'zone') return { tone: 'warn', label: `${head} · ZONE → Δ ${r.delta!.toFixed(2)}`, title: `The 0.14 strike is close to BTC: new sales take delta ${r.delta!.toFixed(2)} (further out). ${rule}.` };
  if (r?.by === 'fall') return { tone: 'warn', label: `${head} · FALL → Δ ${r.delta!.toFixed(2)}`, title: `The 0.14 strike is closing in fast: new sales take delta ${r.delta!.toFixed(2)} (further out). ${rule}.` };
  return { tone: 'up', label: `${head} · normal`, title: `Safe distance: each strategy sells its own delta. ${rule}.` };
}

export function DistanceRuleChip() {
  const { data } = usePoll(getDistanceDelta, 60_000);
  if (!data) return null;
  const st = chipState(data.setting, data.reading ?? null);
  const c = st.tone === 'up' ? 'var(--up)' : st.tone === 'warn' ? 'var(--warn)' : 'var(--text)';
  return (
    <span className="desk-badge-pill" title={st.title} aria-label={`Distance rule: ${st.label}`}
          style={st.tone === 'muted'
            ? { background: 'color-mix(in srgb, var(--text) 5%, transparent)', color: 'var(--muted)', border: '1px solid var(--line)' }
            : { background: `color-mix(in srgb, ${c} 12%, transparent)`, color: c, border: `1px solid color-mix(in srgb, ${c} 30%, transparent)` }}>
      {st.label}
    </span>
  );
}
