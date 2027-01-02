import { createContext, use, useRef, type ReactNode, type RefObject } from 'react';
import { CircleX, Info, Minus, TriangleAlert } from 'lucide-react';
import { Alert, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useMinimizedNotices } from '@/hooks/useMinimizedNotices';
import { cn } from '@/lib/utils/cn';

const SEVERITIES = {
  error: { rank: 0, Icon: CircleX, open: 'text-destructive hover:bg-destructive/10', minimized: 'bg-destructive text-destructive-foreground dark:text-background hover:bg-destructive/90' },
  warning: { rank: 1, Icon: TriangleAlert, open: 'text-warning hover:bg-warning/10', minimized: 'bg-warning text-foreground dark:text-background hover:bg-warning/90' },
  info: { rank: 2, Icon: Info, open: 'text-info hover:bg-info/10', minimized: 'bg-info text-foreground dark:text-background hover:bg-info/90' },
};

export interface Notice {
  /** Names the problem, and stays the same while it goes on. A new one opens the minimized notices again. */
  problem: string;
  severity: keyof typeof SEVERITIES;
  title: string;
  /** One to three words for the button in the header. */
  shortTitle: string;
  /** Buttons that solve the problem. */
  actions?: ReactNode;
}

interface NoticesContextValue {
  /** The most severe first. */
  notices: Notice[];
  minimized: boolean;
  setMinimized: (minimized: boolean) => void;
  toggleRef: RefObject<HTMLButtonElement | null>;
}

const NoticesContext = createContext<NoticesContextValue | null>(null);

function useNotices() {
  const context = use(NoticesContext);
  if (!context) throw new Error('NoticeToggle and NoticePanel belong inside MinimizableNotices');
  return context;
}

interface MinimizableNoticesProps {
  /** The browser remembers per place, such as one stack, that the user minimized the notices. */
  place: string;
  /** Undefined while the page can't tell yet, such as before the data is there. An empty list means that every problem is solved. */
  notices: Notice[] | undefined;
  /** What the page can't tell about yet, as the start of a `problem`, such as `nas01/` while that host sends nothing. Those problems don't count as solved. */
  undecided?: string[];
  children: ReactNode;
}

/** Wraps the part of a page that holds both the NoticeToggle and the NoticePanel. Without a notice, neither shows. */
function MinimizableNotices({ place, notices, undecided, children }: Readonly<MinimizableNoticesProps>) {
  const toggleRef = useRef<HTMLButtonElement>(null);
  const { minimized, setMinimized } = useMinimizedNotices(place, notices?.map(({ problem, severity }) => ({ problem, rank: SEVERITIES[severity].rank })), undecided);
  const worstFirst = [...(notices ?? [])].sort((a, b) => SEVERITIES[a.severity].rank - SEVERITIES[b.severity].rank);
  return (
    <NoticesContext value={{ notices: worstFirst, minimized, setMinimized, toggleRef }}>
      <Collapsible className="contents" open={!minimized} onOpenChange={(open) => setMinimized(!open)}>
        {children}
      </Collapsible>
    </NoticesContext>
  );
}

/** Stays in a header and opens or minimizes all notices. Minimized, it is a filled label with the look and the short title of the most severe one. */
function NoticeToggle() {
  const { notices, minimized, toggleRef } = useNotices();
  if (notices.length === 0) return null;
  const { Icon, ...looks } = SEVERITIES[notices[0].severity];
  const titles = notices.map(({ title }) => title);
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
                className={minimized ? cn('w-auto gap-1.5 px-2.5 text-xs tracking-normal landscape-mobile:size-8 landscape-mobile:px-0', looks.minimized) : looks.open}
                aria-label={[`${notices[0].shortTitle}.`, ...titles].join(' ')}
              />
            }
          />
        }
      >
        <Icon />
        {minimized && <span className="landscape-mobile:hidden">{notices[0].shortTitle}</span>}
      </CollapsibleTrigger>
      <TooltipContent>{minimized ? titles.map((title) => <p key={title}>{title}</p>) : 'Minimize'}</TooltipContent>
    </Tooltip>
  );
}

function NoticePanel() {
  const { notices, setMinimized, toggleRef } = useNotices();
  if (notices.length === 0) return null;
  const minimize = (
    <Button
      variant="ghost"
      size="icon-sm"
      className="-mr-2 text-current max-sm:-mt-1.5 max-sm:self-start hover:bg-current/10"
      aria-label="Minimize"
      onClick={() => {
        setMinimized(true);
        toggleRef.current?.focus();
      }}
    >
      <Minus />
    </Button>
  );
  return (
    <CollapsibleContent>
      <div className="mb-3 flex flex-col gap-2 landscape-mobile:mb-1">
        {notices.map(({ problem, severity, title, actions }, index) => (
          <Alert key={problem} variant={severity} className="flex shrink-0 flex-wrap items-center gap-3 landscape-mobile:py-1.5 landscape-mobile:text-xs">
            <AlertTitle className="line-clamp-none min-w-0 flex-1">{title}</AlertTitle>
            {actions && <div className="max-sm:order-last max-sm:basis-full">{actions}</div>}
            {index === 0 && minimize}
          </Alert>
        ))}
      </div>
    </CollapsibleContent>
  );
}

export { MinimizableNotices, NoticeToggle, NoticePanel };
