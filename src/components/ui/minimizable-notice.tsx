import { createContext, use, useRef, type ReactNode, type RefObject } from 'react';
import { CircleX, Info, Minus, TriangleAlert } from 'lucide-react';
import { Alert, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { MinimizedNotice } from '@/hooks/useMinimizedNotice';

const ICONS = {
  info: { Icon: Info, color: 'text-info hover:bg-info/10' },
  warning: { Icon: TriangleAlert, color: 'text-warning hover:bg-warning/10' },
  error: { Icon: CircleX, color: 'text-destructive hover:bg-destructive/10' },
};

interface Notice extends MinimizedNotice {
  variant: keyof typeof ICONS;
  title: string;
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

/** The icon that stays in a header and opens or minimizes the notice. */
function NoticeToggle() {
  const { notice, toggleRef } = useNotice();
  if (!notice) return null;
  const { Icon, color } = ICONS[notice.variant];
  return (
    <Tooltip>
      <CollapsibleTrigger
        ref={toggleRef}
        render={<TooltipTrigger render={<Button variant="ghost" size="icon-sm" className={color} aria-label={notice.title} />} />}
      >
        <Icon />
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
