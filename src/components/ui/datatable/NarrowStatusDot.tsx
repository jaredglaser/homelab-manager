/** Stands for the status column in a narrow table, which has no room for that column. */
export function NarrowStatusDot({ status, active }: Readonly<{ status: string; active: boolean }>) {
  return (
    <span
      role="img"
      aria-label={status}
      title={status}
      className={`hidden size-2 shrink-0 rounded-full narrow-table:block ${active ? 'bg-indicator-active' : 'bg-muted-foreground'}`}
    />
  );
}
