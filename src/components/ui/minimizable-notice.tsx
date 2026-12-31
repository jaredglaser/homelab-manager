import { createContext, use, useRef, type ReactNode, type RefObject } from 'react';
import { CircleX, Info, Minus, TriangleAlert } from 'lucide-react';
import { Alert, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils/cn';
import type { MinimizedNotice } from '@/hooks/useMinimizedNotice';

const ICONS = {
  info: { Icon: Info, open: 'text-info hover:bg-info/10', minimized: 'bg-info text-primary-foreground hover:bg-info/90' },
  warning: { Icon: TriangleAlert, open: 'text-warning hover:bg-warning/10', minimized: 'bg-warning text-warning-foreground dark:text-background hover:bg-warning/90' },
  error: { Icon: CircleX, open: 'text-destructive hover:bg-destructive/10', minimized: 'bg-destructive text-destructive-foreground hover:bg-destructive/90' },
};

interface Notice extends MinimizedNotice {
  variant: keyof typeof ICONS;
  title: string;
  /** One to three words for the minimized notice. */
  shortTitle: string;
}

const NoticeContext = createContext<{ notice: Notice | null; toggleRef: RefObject<HTMLButtonElement | null> } | null>(null);

function useNotice() {
  const context = use(NoticeContext);
  if (!context) throw new Error('NoticeToggle and NoticePanel belong inside a MinimizableNotice');
  return context;
}

/** Wraps the part of a page that holds both the notice's icon and the notice. With `notice` null, neither shows. */
function MinimizableNotice({ notice, className, children }: Readonly<{ notice: Notice | null; className?: string; children: ReactNode }>) {
  const toggleRef = useRef<HTMLButtonElement>(null);
  return (
    <NoticeContext value={{ notice, toggleRef }}>
      <Collapsible className={className} open={notice !== null && !notice.minimized} onOpenChange={(open) => notice?.setMinimized(!open)}>
        {children}
      </Collapsible>
    </NoticeContext>
  );
}

/** Stays in a header and opens or minimizes the notice. A minimized notice shows here as a filled label, so the problem stays noticeable. */
function NoticeToggle() {
  const { notice, toggleRef } = useNotice();
  if (!notice) return null;
  const { Icon, open, minimized } = ICONS[notice.variant];
  return (
    <Tooltip>
      <CollapsibleTrigger
        ref={toggleRef}
        render={
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                className={notice.minimized ? cn('w-auto gap-1.5 px-2.5 text-xs tracking-normal sideways:size-8 sideways:px-0', minimized) : open}
                aria-label={notice.title}
              />
            }
          />
        }
      >
        <Icon />
        {notice.minimized && <span className="sideways:hidden">{notice.shortTitle}</span>}
      </CollapsibleTrigger>
      <TooltipContent>{notice.minimized ? notice.title : 'Minimize'}</TooltipContent>
    </Tooltip>
  );
}

function NoticePanel({ className, children }: Readonly<{ className?: string; children?: ReactNode }>) {
  const { notice, toggleRef } = useNotice();
  if (!notice) return null;
  return (
    <CollapsibleContent className={className}>
      <Alert variant={notice.variant} className="mb-3 flex flex-wrap items-center gap-3 sideways:mb-1 sideways:py-1.5 sideways:text-xs">
        <AlertTitle className="line-clamp-none min-w-0 flex-1">{notice.title}</AlertTitle>
        {children && <div className="max-sm:order-last max-sm:basis-full">{children}</div>}
          <Button
            variant="ghost"
            size="icon-sm"
            className="-mr-2 text-current max-sm:-mt-1.5 max-sm:self-start hover:bg-current/10"
            aria-label="Minimize"
            onClick={() => {
              notice.setMinimized(true);
              toggleRef.current?.focus();
            }}
          >
            <Minus />
          </Button>
      </Alert>
    </CollapsibleContent>
  );
}

export { MinimizableNotice, NoticeToggle, NoticePanel };
