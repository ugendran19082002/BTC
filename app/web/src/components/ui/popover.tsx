import * as React from 'react';
import * as PopoverPrimitive from '@radix-ui/react-popover';
import { ChevronDown } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * shadcn-style popover on Radix: a panel anchored to its trigger.
 *
 * Under `PopoverInPlace` (the Settings menu, 18 Dec 2026) the same popover is a row that opens where it stands: its
 * trigger the whole row -- the setting's name and what it is now -- and its content under it, at the row's width. One
 * editor for both places: a pill on a strategy group, a row in Settings.
 */
const InPlace = React.createContext(false);
const Row = React.createContext<{ open: boolean; setOpen: (v: boolean) => void; id: string } | null>(null);

export function PopoverInPlace({ children }: { children: React.ReactNode }) {
  return <InPlace.Provider value>{children}</InPlace.Provider>;
}

export function Popover(props: React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Root>) {
  const inPlace = React.useContext(InPlace);
  const id = React.useId();
  const [own, setOwn] = React.useState(props.defaultOpen ?? false);
  if (!inPlace) return <PopoverPrimitive.Root {...props} />;
  const open = props.open ?? own;
  const setOpen = (v: boolean) => { setOwn(v); props.onOpenChange?.(v); };
  return <Row.Provider value={{ open, setOpen, id }}><div className="setting-row" data-open={open}>{props.children}</div></Row.Provider>;
}

export const PopoverTrigger = React.forwardRef<
  React.ElementRef<typeof PopoverPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Trigger>
>(({ children, ...props }, ref) => {
  const row = React.useContext(Row);
  if (!row) return <PopoverPrimitive.Trigger ref={ref} {...props}>{children}</PopoverPrimitive.Trigger>;
  // The pill's own look is left behind; its colour is what it says (on, blocked) and stays on the state.
  return (
    <button ref={ref} type="button" title={props.title} aria-expanded={row.open} aria-controls={row.id} onClick={() => row.setOpen(!row.open)}
            className="setting-row-trigger" style={{ '--state': props.style?.color } as React.CSSProperties}>
      {children}
      <ChevronDown aria-hidden className="setting-row-chevron" />
    </button>
  );
});
PopoverTrigger.displayName = 'PopoverTrigger';

export const PopoverContent = React.forwardRef<
  React.ElementRef<typeof PopoverPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>
>((props, ref) => {
  const row = React.useContext(Row);
  if (row) return row.open ? <div id={row.id} role="group" aria-label={props['aria-label']} className="setting-row-body">{props.children}</div> : null;
  return <Floating ref={ref} {...props} />;
});
PopoverContent.displayName = 'PopoverContent';

const Floating = React.forwardRef<
  React.ElementRef<typeof PopoverPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>
>(({ className, align = 'start', sideOffset = 6, ...props }, ref) => (
  <PopoverPrimitive.Portal>
    <PopoverPrimitive.Content
      ref={ref}
      align={align}
      sideOffset={sideOffset}
      className={cn(
        'z-50 rounded-lg border border-border bg-popover p-3 text-popover-foreground',
        'shadow-[0_10px_30px_rgba(0,0,0,0.5)] animate-in',
        className,
      )}
      {...props}
    />
  </PopoverPrimitive.Portal>
));
Floating.displayName = PopoverPrimitive.Content.displayName;
