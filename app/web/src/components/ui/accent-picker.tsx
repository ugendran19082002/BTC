import { Check, Palette } from 'lucide-react';
import { cn } from '@/lib/utils';
import { ACCENT_PRESETS, useAccent } from '@/lib/accent';
import { PHONE_BAR_PRESETS, usePhoneBar } from '@/lib/phone-bar';

/**
 * The desk's colour (`lib/accent.ts`): a row of swatches and any colour of your own, beside the theme on the desk's
 * account sheet and the phone's Settings. Kept by the desk, so every device follows.
 */
export function AccentPicker({ className, viewOnly = false }: { className?: string; /** A view-only phone: the desk refuses its writes, so the choice stays on it. */ viewOnly?: boolean }) {
  const [hex, setHex] = useAccent();
  return <ColourPicker label="Colour" presets={ACCENT_PRESETS} hex={hex} setHex={setHex} viewOnly={viewOnly} className={className} defaultSwatch="bg-[conic-gradient(#7350ea_0_25%,#fcd535_0_50%,#7350ea_0_75%,#fcd535_0)]" fallback="#7350ea" />;
}

/** The phone's menu bar and chosen pills (`lib/phone-bar.ts`): their own colour, black by default. */
export function PhoneBarPicker({ className, viewOnly = false }: { className?: string; viewOnly?: boolean }) {
  const [hex, setHex] = usePhoneBar();
  return <ColourPicker label="Bar colour" presets={PHONE_BAR_PRESETS} hex={hex} setHex={setHex} viewOnly={viewOnly} className={className} defaultSwatch="bg-[#111114]" fallback="#1e3a5f" />;
}

/** A row of swatches and any colour of one's own, for one colour the desk keeps. */
function ColourPicker({ label, presets, hex, setHex, viewOnly, className, defaultSwatch, fallback }: {
  label: string; presets: { name: string; hex: string | null }[]; hex: string | null; setHex: (h: string | null) => void;
  viewOnly: boolean; className?: string; defaultSwatch: string; fallback: string;
}) {
  const own = hex !== null && !presets.some((p) => p.hex === hex);
  return (
    <div className={cn('grid min-w-0 gap-1.5', className)}>
      <div role="radiogroup" aria-label={label} className="flex flex-wrap items-center gap-2">
        {presets.map((p) => {
          const on = p.hex === hex;
          return (
            <button key={p.name} type="button" role="radio" aria-checked={on} aria-label={p.name} title={p.name}
              onClick={() => setHex(p.hex)}
              style={p.hex ? { background: p.hex } : undefined}
              className={cn('m-0 flex h-8 w-8 flex-none appearance-none items-center justify-center rounded-full border-2 border-solid p-0',
                p.hex ? 'border-transparent' : cn('border-border', defaultSwatch),
                on && 'outline outline-2 outline-offset-2 outline-[var(--text)]')}>
              {on && <Check aria-hidden className="h-4 w-4 text-white drop-shadow" />}
            </button>
          );
        })}
        <label title={`Your own ${label.toLowerCase()}`}
          className={cn('relative flex h-8 w-8 flex-none cursor-pointer items-center justify-center rounded-full border-2 border-dashed border-border',
            own && 'border-solid outline outline-2 outline-offset-2 outline-[var(--text)]')}
          style={own ? { background: hex! } : undefined}>
          <Palette aria-hidden className={cn('h-4 w-4', own ? 'text-white drop-shadow' : 'text-muted-foreground')} />
          <input type="color" aria-label={`Your own ${label.toLowerCase()}`} value={hex ?? fallback} onChange={(e) => setHex(e.target.value)}
            className="absolute inset-0 h-full w-full cursor-pointer opacity-0" />
        </label>
      </div>
      <p className="m-0 text-[12px] text-muted-foreground">
        {hex ? `${own ? 'Your own colour' : presets.find((p) => p.hex === hex)?.name}: ${hex}.` : 'Default.'} {viewOnly ? 'This phone is view only, so it keeps the colour for itself; choose it in the desk\'s account menu for every device.' : 'Kept by the desk: every device follows.'}
      </p>
    </div>
  );
}
