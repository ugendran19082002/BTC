import { cn } from '@/lib/utils';

/**
 * One look for "one of these" across the desk (18 Dec 2026, owner: "reuse, every component"): a soft track with the
 * chosen item raised on it, as iOS draws it. Thirteen screens had each drawn their own. Class names only, so each
 * keeps its own buttons, roles and labels. The look is `desk.css` (`.seg`); `sm` is for a row inside a dense card.
 */
export const segGroup = (size: 'md' | 'sm' = 'md', className?: string): string => cn('seg', size === 'sm' && 'seg-sm', className);
export const segItem = (on: boolean, className?: string): string => cn('seg-item', on && 'is-on', className);
