import type { ReactNode } from 'react';
import { cn } from '@/lib/utils/cn';

/** The name in a table row. It is cut off when it is too long, except in a narrow table, where it wraps so that names with the same start can be told apart. */
export function RowName({ title, className, children }: Readonly<{ title?: string; className?: string; children: ReactNode }>) {
  return (
    <span title={title} className={cn('min-w-0 truncate narrow-table:whitespace-normal narrow-table:wrap-anywhere', className)}>
      {children}
    </span>
  );
}

/** A name on one line, whose end tells it from others, such as the serial number of a disk. When it is too long for a narrow table, its start is cut off. */
export function RowNameWithEnd({ name, className }: Readonly<{ name: string; className?: string }>) {
  return (
    <span title={name} className={cn('truncate narrow-table:text-left narrow-table:[direction:rtl]', className)}>
      <bdi dir="ltr">{name}</bdi>
    </span>
  );
}
