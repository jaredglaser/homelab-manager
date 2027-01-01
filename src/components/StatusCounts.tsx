import type { ReactNode } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { BREAKPOINTS } from '@/lib/constants/breakpoints';

export interface StatusCount {
  label: string;
  count: number;
  /** Stands for the label in a narrow window. A count without a dot keeps its label there. */
  dot?: ReactNode;
}

/** The counts at the left of a PageStatusBar. In a narrow window they stay on one line, and a tap shows the labels. */
export default function StatusCounts({ counts }: Readonly<{ counts: StatusCount[] }>) {
  const isNarrow = useMediaQuery(`(width < ${BREAKPOINTS.md}px)`);

  if (!isNarrow) {
    return (
      <span className="flex items-center gap-2 whitespace-nowrap text-base">
        {counts.map(({ label, count }, i) => (
          <span key={label} className="flex items-center gap-2">
            {i > 0 && <span className="text-(--text-disabled) select-none">·</span>}
            <span>
              <span className="font-mono tabular-nums text-foreground">{count}</span>{' '}
              <span>{label}</span>
            </span>
          </span>
        ))}
      </span>
    );
  }

  return (
    <Popover>
      <PopoverTrigger
        aria-label={counts.map(({ label, count }) => `${count} ${label}`).join(', ')}
        className="flex h-9 max-w-[calc(100vw-5rem)] items-center gap-[clamp(0.25rem,2vw,0.625rem)] overflow-hidden rounded-md whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        {counts.map(({ label, count, dot }, i) => (
          <span key={label} className="flex items-center gap-1">
            {dot ?? (i > 0 && <span className="text-(--text-disabled)">·</span>)}
            <span className="font-mono tabular-nums text-foreground">{count}</span>
            {!dot && label}
          </span>
        ))}
      </PopoverTrigger>
      <PopoverContent>
        <ul className="grid grid-cols-[auto_auto_1fr] items-center gap-x-2 gap-y-1.5 text-sm">
          {counts.map(({ label, count, dot }) => (
            <li key={label} className="col-span-full grid grid-cols-subgrid items-center">
              <span aria-hidden="true" className="flex w-2">{dot}</span>
              <span className="text-right font-mono tabular-nums">{count}</span>
              <span className="text-muted-foreground">{label}</span>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
