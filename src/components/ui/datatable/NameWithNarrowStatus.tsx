import type { ReactNode } from 'react';
import { RowName } from '@/components/ui/datatable/RowName';
import { cn } from '@/lib/utils/cn';

const DOTS = {
  on: 'bg-indicator-active',
  off: 'bg-(--text-disabled)',
  paused: 'bg-info',
  suspended: 'border-2 border-info',
} as const;

interface NameWithNarrowStatusProps {
  name: string;
  status: string;
  dot: keyof typeof DOTS;
  /** Shown between the dot and the name. */
  prefix?: ReactNode;
}

/**
 * The name cell of a table with a status column. A narrow table leaves that column out, so there this cell shows a
 * dot before the name, and behind the name the word for every state but the normal one.
 */
export function NameWithNarrowStatus({ name, status, dot, prefix }: Readonly<NameWithNarrowStatusProps>) {
  const isNormal = dot === 'on';
  return (
    <>
      <span
        role="img"
        aria-label={status}
        aria-hidden={!isNormal}
        className={cn('hidden size-2 shrink-0 rounded-full narrow-table:block', DOTS[dot])}
      />
      {prefix}
      <span className="flex min-w-0 items-baseline gap-x-2 narrow-table:flex-wrap">
        <RowName>{name}</RowName>
        {!isNormal && <span className="hidden text-xs text-muted-foreground narrow-table:inline">{status}</span>}
      </span>
    </>
  );
}
