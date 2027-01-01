import type { ReactNode } from 'react';
import { useKeyboardAttribute } from '@/hooks/useKeyboardAttribute';
import { cn } from '@/lib/utils/cn';

/**
 * A page that fills the screen. Only its content scrolls, and the notices give way when there is little room.
 * The page as a whole scrolls only in a window too small for even that, such as one zoomed to 400%.
 * On a phone in landscape, the title, tabs, controls and actions share one row. While the user types on a phone, only the content shows, so put text fields only there or in a dialog. One in another part would vanish.
 */
function ScreenPage({ children }: Readonly<{ children: ReactNode }>) {
  useKeyboardAttribute();
  return (
    <div
      data-slot="screen-page"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto p-6 mobile:pt-1 mobile:pr-[max(0.75rem,env(safe-area-inset-right))] mobile:pb-[max(0.5rem,env(safe-area-inset-bottom))] mobile:pl-[max(0.75rem,env(safe-area-inset-left))] keyboard-open:pt-[max(0.25rem,env(safe-area-inset-top))] keyboard-open:pb-2 landscape-mobile:grid landscape-mobile:grid-cols-[minmax(0,1fr)_auto_auto_auto] landscape-mobile:grid-rows-[auto_minmax(0,auto)_minmax(8rem,1fr)] keyboard-open:grid-rows-[0_0_minmax(0,1fr)] landscape-mobile:gap-x-2"
    >
      {children}
    </div>
  );
}

/** `details` stand beside the title where there is room. `children` are the round icon buttons at the end of the line. */
function ScreenPageHeader({ title, details, children }: Readonly<{ title: string; details: ReactNode; children: ReactNode }>) {
  return (
    <div className="flex shrink-0 items-center justify-between gap-3 pb-3 mobile:pb-1 landscape-mobile:contents keyboard-open:hidden">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 landscape-mobile:col-start-1 landscape-mobile:row-start-1 keyboard-open:hidden">
        <h2 className="text-xl truncate landscape-mobile:text-base">{title}</h2>
        <div className="flex min-w-0 items-center gap-3 text-xs opacity-50 landscape-mobile:hidden">{details}</div>
      </div>
      <div className="flex shrink-0 items-center gap-1 landscape-mobile:col-start-3 landscape-mobile:row-start-1 keyboard-open:hidden">{children}</div>
    </div>
  );
}

function ScreenPageNotice({ children }: Readonly<{ children: ReactNode }>) {
  return <div className="min-h-0 overflow-y-auto themed-scrollbar [@media(height<20rem)]:not-empty:min-h-12 landscape-mobile:col-span-full landscape-mobile:row-start-2 keyboard-open:hidden">{children}</div>;
}

function ScreenPageTabs({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div className="shrink-0 border-b border-border mobile:[&_[data-slot=tabs-trigger]]:px-1.5 landscape-mobile:col-start-2 landscape-mobile:row-start-1 landscape-mobile:border-0 keyboard-open:hidden">
      {children}
    </div>
  );
}

/** With `fill`, the content gets exactly the height that is left and scrolls inside itself, as an editor does. */
function ScreenPageContent({ fill, children }: Readonly<{ fill: boolean; children: ReactNode }>) {
  return (
    <div className="min-h-32 flex-1 overflow-y-auto keyboard-open:min-h-0 themed-scrollbar landscape-mobile:col-span-full landscape-mobile:row-start-3">
      <div className={cn('flex flex-col gap-4 py-4 mobile:py-2 landscape-mobile:py-1 keyboard-open:py-1', fill && 'h-full')}>{children}</div>
    </div>
  );
}

/**
 * Messages (Toasts) stay above this bar. They go to the bottom of the screen on a phone in landscape, where this bar is in the top row,
 * and while a dialog is open, because on a small phone they would cover its buttons.
 */
function ScreenPageActions({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div className="shrink-0 border-t border-border bg-background py-3 [anchor-name:--page-actions] in-[body:has([data-slot$=-backdrop])]:[anchor-name:none] landscape-mobile:[anchor-name:none] sm:px-1 mobile:pt-2 mobile:pb-0 landscape-mobile:col-start-4 landscape-mobile:row-start-1 landscape-mobile:self-center landscape-mobile:border-0 landscape-mobile:p-0 keyboard-open:hidden">
      {children}
    </div>
  );
}

export { ScreenPage, ScreenPageHeader, ScreenPageNotice, ScreenPageTabs, ScreenPageContent, ScreenPageActions };
