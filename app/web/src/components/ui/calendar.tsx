import { DayPicker } from 'react-day-picker';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * shadcn-style calendar on react-day-picker, styled for the desk; used by the date-range picker.
 */

export type CalendarProps = React.ComponentProps<typeof DayPicker>;

export function Calendar({ className, classNames, showOutsideDays = true, ...props }: CalendarProps) {
  return (
    <DayPicker
      showOutsideDays={showOutsideDays}
      className={cn('p-0', className)}
      // react-day-picker 9's part names (23 Dec 2026, with React 19). The nav now sits beside the months, not in the
      // caption, so it is laid over the caption row; modifiers (selected, today, range ends) land on the cell, and the
      // button inside it is `day_button`.
      classNames={{
        root: 'relative',
        months: 'flex flex-col',
        month: 'space-y-3',
        month_caption: 'flex h-7 justify-center pt-1 items-center',
        caption_label: 'text-[13px] font-medium',
        nav: 'absolute inset-x-1 top-1 z-10 flex items-center justify-between',
        button_previous:
          'h-6 w-6 inline-flex items-center justify-center rounded-md border border-border ' +
          'bg-muted text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-40',
        button_next:
          'h-6 w-6 inline-flex items-center justify-center rounded-md border border-border ' +
          'bg-muted text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-40',
        month_grid: 'w-full border-collapse',
        weekdays: 'flex',
        weekday: 'border-0 text-muted-foreground w-8 text-[11px] uppercase tracking-wide font-normal',
        week: 'flex w-full mt-1',
        // border-0: the desk's table style rules every cell; a calendar's are not rows of figures.
        day: 'h-8 w-8 border-0 text-center p-0 relative rounded-md',
        day_button: 'h-8 w-8 p-0 font-[inherit] border-0 bg-transparent text-inherit rounded-[inherit] text-[12.5px] hover:bg-accent disabled:cursor-not-allowed disabled:hover:bg-transparent',
        selected: 'bg-primary text-primary-foreground',
        today: 'ring-1 ring-ring',
        outside: 'text-muted-foreground opacity-40',
        disabled: 'text-muted-foreground opacity-30',
        hidden: 'invisible',
        ...classNames,
      }}
      components={{
        Chevron: ({ orientation }) => (orientation === 'left'
          ? <ChevronLeft className="h-3.5 w-3.5" />
          : <ChevronRight className="h-3.5 w-3.5" />),
      }}
      {...props}
    />
  );
}
