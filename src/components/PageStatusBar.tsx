import type { ReactNode } from 'react';

interface PageStatusBarProps {
  left?: ReactNode;
  right?: ReactNode;
}

export default function PageStatusBar({ left, right }: Readonly<PageStatusBarProps>) {
  if (!left && !right) return null;

  return (
    <div className="relative py-2 px-4 flex items-center justify-between gap-3 shrink-0 border-b border-border/30">
      <div className="flex items-center gap-3 min-w-0 text-sm text-muted-foreground">
        {left}
      </div>
      <div className="flex items-center gap-3">
        {right}
      </div>
    </div>
  );
}
