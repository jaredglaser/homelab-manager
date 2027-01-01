import type { ReactNode } from 'react';

interface PageStatusBarProps {
  left?: ReactNode;
  right?: ReactNode;
}

export default function PageStatusBar({ left, right }: Readonly<PageStatusBarProps>) {
  if (!left && !right) return null;

  return (
    <div className="relative py-2 px-4 flex items-center justify-between shrink-0 border-b border-border/30">
      <div className="flex items-center gap-3 text-sm text-muted-foreground">
        {left}
      </div>
      <div className="flex grow items-center justify-end gap-3">
        {right}
      </div>
    </div>
  );
}
