import type { ReactNode } from 'react';
import { useKeyboardAttribute } from '@/hooks/useKeyboardAttribute';
import { cn } from '@/lib/utils/cn';

/**
 * A page that fills the screen. Only its content scrolls, and the notices give way when there is little room.
 * The page as a whole scrolls only in a window too small for even that, such as one zoomed to 400%.
 * On a phone held sideways, the title, tabs, controls and actions share one row. While the user types on a phone, only the content shows, so put text fields only there or in a dialog. One in another part would vanish.
 */
function ScreenPage({ children }: Readonly<{ children: ReactNode }>) {
  useKeyboardAttribute();
  return (
    <div
      data-slot="screen-page"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto p-6 phone:pt-1 phone:pr-[max(0.75rem,env(safe-area-inset-right))] phone:pb-[max(0.5rem,env(safe-area-inset-bottom))] phone:pl-[max(0.75rem,env(safe-area-inset-left))] typing:pt-[max(0.25rem,env(safe-area-inset-top))] typing:pb-2 sideways:grid sideways:grid-cols-[minmax(0,1fr)_auto_auto_auto] sideways:grid-rows-[auto_minmax(0,auto)_minmax(8rem,1fr)] typing:grid-rows-[0_0_minmax(0,1fr)] sideways:gap-x-2"
    >
      {children}
    </div>
  );
}

/** `details` stand beside the title where there is room. `children` are the round icon buttons at the end of the line. */
function ScreenPageHeader({ title, details, children }: Readonly<{ title: string; details: ReactNode; children: ReactNode }>) {
  return (
    <div className="flex shrink-0 items-center justify-between gap-3 pb-3 phone:pb-1 sideways:contents typing:hidden">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 sideways:col-start-1 sideways:row-start-1 typing:hidden">
        <h2 className="text-xl truncate sideways:text-base">{title}</h2>
        <div className="flex min-w-0 items-center gap-3 text-xs opacity-50 sideways:hidden">{details}</div>
      </div>
      <div className="flex shrink-0 items-center gap-1 sideways:col-start-3 sideways:row-start-1 typing:hidden">{children}</div>
    </div>
  );
}

function ScreenPageNotice({ children }: Readonly<{ children: ReactNode }>) {
  return <div className="min-h-0 overflow-y-auto themed-scrollbar [@media(height<20rem)]:not-empty:min-h-12 sideways:col-span-full sideways:row-start-2 typing:hidden">{children}</div>;
}

function ScreenPageTabs({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div className="shrink-0 border-b border-border phone:[&_[data-slot=tabs-trigger]]:px-1.5 sideways:col-start-2 sideways:row-start-1 sideways:border-0 typing:hidden">
      {children}
    </div>
  );
}

/** With `fill`, the content gets exactly the height that is left and scrolls inside itself, as an editor does. */
function ScreenPageContent({ fill, children }: Readonly<{ fill: boolean; children: ReactNode }>) {
  return (
    <div className="min-h-32 flex-1 overflow-y-auto typing:min-h-0 themed-scrollbar sideways:col-span-full sideways:row-start-3">
      <div className={cn('flex flex-col gap-4 py-4 phone:py-2 sideways:py-1 typing:py-1', fill && 'h-full')}>{children}</div>
    </div>
  );
}

function ScreenPageActions({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div className="shrink-0 border-t border-border bg-background py-3 sm:px-1 phone:pt-2 phone:pb-0 sideways:col-start-4 sideways:row-start-1 sideways:self-center sideways:border-0 sideways:p-0 typing:hidden">
      {children}
    </div>
  );
}

export { ScreenPage, ScreenPageHeader, ScreenPageNotice, ScreenPageTabs, ScreenPageContent, ScreenPageActions };
