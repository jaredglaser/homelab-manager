import type { ComponentProps } from 'react';
import { Input as InputPrimitive } from '@base-ui/react/input';
import { cn } from '@/lib/utils/cn';

/* 40px tall, 2px primary ring on focus. An iPhone zooms in on a field with text under 16px, which pushes the rest of a dialog off the screen. */
function Input({ className, ...props }: ComponentProps<typeof InputPrimitive>) {
  return (
    <InputPrimitive
      data-slot="input"
      className={cn(
        'h-10 w-full min-w-0 rounded-lg border border-foreground/25 bg-transparent px-3 py-1 text-sm pointer-coarse:text-base transition-colors outline-none placeholder:text-muted-foreground hover:border-foreground focus:border-primary focus:ring-1 focus:ring-primary disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:hover:border-destructive aria-invalid:focus:border-destructive aria-invalid:focus:ring-destructive',
        className,
      )}
      {...props}
    />
  );
}

export { Input };
