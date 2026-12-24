import type { ComponentProps } from 'react';
import { Group, Panel, Separator, useIsResizing, usePanelRef } from 'react-resizable-panels';
import { cn } from '@/lib/utils/cn';

function ResizableGroup(props: ComponentProps<typeof Group>) {
  return <Group data-slot="resizable-group" {...props} />;
}

/** `touch-auto!` undoes the library's inline `touch-action`, which stops a finger from scrolling the panel along the resize axis. */
function ResizablePanel({ className, ...props }: ComponentProps<typeof Panel>) {
  return <Panel data-slot="resizable-panel" className={cn('touch-auto!', className)} {...props} />;
}

/** The bar between two panels of a vertical group. */
function ResizableHandle({ className, ...props }: ComponentProps<typeof Separator>) {
  return (
    <Separator
      data-slot="resizable-handle"
      className={cn('group/handle flex h-6 items-center justify-center outline-none', className)}
      {...props}
    >
      <span className="h-1 w-16 rounded-full bg-muted-foreground/60 transition-colors group-hover/handle:bg-primary group-focus-visible/handle:bg-primary group-focus-visible/handle:ring-2 group-focus-visible/handle:ring-ring/50 group-data-[separator=active]/handle:bg-primary" />
    </Separator>
  );
}

export { ResizableGroup, ResizablePanel, ResizableHandle, useIsResizing, usePanelRef };
