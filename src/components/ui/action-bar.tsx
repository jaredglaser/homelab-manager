import { useState, type ReactNode } from 'react';
import { Ellipsis } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { RoleRequirement } from '@/hooks/useAuth';
import { useIsMobile, useIsLandscapeMobile } from '@/hooks/useMediaQuery';
import { cn } from '@/lib/utils/cn';

export interface BarAction {
  label: string;
  icon: ReactNode;
  onClick: () => void;
  /** `danger` is for an action that removes something. */
  look: 'main' | 'normal' | 'danger';
  tooltip?: string;
  /** Where the action moves into the "More actions" menu: on any phone, or only on one in landscape. Without it, the action always shows. */
  inMenuOn?: 'mobile' | 'landscape-mobile';
  /** Stands at the far end of a wide bar, away from the others. */
  apart?: boolean;
}

interface ActionBarProps {
  actions: BarAction[];
  requires: RoleRequirement;
  disabled: boolean;
  /** Why the actions are off right now, or what is running. */
  status?: ReactNode;
}

const VARIANTS = { main: 'default', normal: 'secondary', danger: 'outline' } as const;

/** A row of buttons for the whole page. Where there is little room, the less used ones move into a menu. */
export function ActionBar({ actions, requires, disabled, status }: Readonly<ActionBarProps>) {
  const isMobile = useIsMobile();
  const isLandscapeMobile = useIsLandscapeMobile();
  const [menuOpen, setMenuOpen] = useState(false);
  const inMenu = ({ inMenuOn }: BarAction) => (inMenuOn === 'mobile' && isMobile) || (inMenuOn === 'landscape-mobile' && isLandscapeMobile);
  const menu = actions.filter(inMenu);

  const renderAction = ({ label, icon, onClick, look, tooltip, apart }: BarAction, className?: string) => (
    <Button
      key={label}
      requires={requires}
      tooltip={tooltip}
      variant={VARIANTS[look]}
      size="sm"
      disabled={disabled}
      onClick={() => {
        setMenuOpen(false);
        onClick();
      }}
      className={cn(look === 'danger' && 'text-destructive border-destructive/50 hover:border-destructive hover:bg-destructive/5', apart && !isMobile && 'order-last ml-auto', className)}
    >
      {icon}
      {label}
    </Button>
  );
  const statusLine = status && (
    <span role="status" className={cn('flex items-center gap-1.5 text-xs text-muted-foreground', !isLandscapeMobile && 'max-lg:order-first max-lg:basis-full')}>
      {status}
    </span>
  );

  return (
    <div className="flex flex-wrap items-center gap-2 max-sm:gap-1.5 landscape-mobile:flex-nowrap">
      {actions.filter((action) => !inMenu(action)).map((action) => renderAction(action, 'max-sm:flex-1 max-sm:px-2'))}
      {menu.length > 0 && (
        <Popover open={menuOpen} onOpenChange={setMenuOpen}>
          <PopoverTrigger render={<Button variant="ghost" size="icon-sm" className="relative text-foreground" aria-label="More actions" />}>
            <Ellipsis />
            {isLandscapeMobile && status && <span className="absolute top-1 right-1 size-2 rounded-full bg-primary" />}
          </PopoverTrigger>
          <PopoverContent aria-label="More actions" align="end" className="flex max-w-60 flex-col gap-3">
            {isLandscapeMobile && statusLine}
            {menu.map((action) => renderAction(action))}
          </PopoverContent>
        </Popover>
      )}
      {!isLandscapeMobile && statusLine}
    </div>
  );
}
