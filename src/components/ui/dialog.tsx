import type { ComponentProps } from 'react';
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { useKeyboardAttribute } from '@/hooks/useKeyboardAttribute';
import { cn } from '@/lib/utils/cn';
import { ModalBusyScope, ModalRootProvider, useModalBusy, useModalPopup, useModalRoot, type ModalBusyProps } from '@/components/ui/modal-busy';

type DialogProps = ComponentProps<typeof DialogPrimitive.Root> & ModalBusyProps;

function Dialog({ busy, onOpenChange, ...props }: Readonly<DialogProps>) {
  const root = useModalRoot({ kind: 'Dialog', busy, open: props.open, defaultOpen: props.defaultOpen, onOpenChange });
  return (
    <ModalRootProvider value={root.value}>
      <DialogPrimitive.Root data-slot="dialog" onOpenChange={root.onOpenChange} {...props} />
    </ModalRootProvider>
  );
}

function DialogTrigger(props: Readonly<ComponentProps<typeof DialogPrimitive.Trigger>>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogClose({ disabled, ...props }: Readonly<ComponentProps<typeof DialogPrimitive.Close>>) {
  const busy = useModalBusy();
  return <DialogPrimitive.Close data-slot="dialog-close" disabled={disabled || busy} {...props} />;
}

/** A component of its own because DialogContent also renders while the dialog is closed, and only an open one may move the page for the keyboard. */
function KeyboardWatch() {
  useKeyboardAttribute();
  return null;
}

/*
 * paper background, 4px radius, high elevation shadow, 600px cap, 50% black
 * backdrop. Width can be overridden per dialog via className.
 * With an on-screen keyboard open, the dialog stays between the notch and the keyboard. Where that is too low
 * for the title, DialogBody and the buttons together, as on a phone held sideways, the whole dialog scrolls.
 */
function DialogContent({ className, children, ref, ...props }: ComponentProps<typeof DialogPrimitive.Popup>) {
  const popupRef = useModalPopup(ref);
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Backdrop
        data-slot="dialog-backdrop"
        className="fixed inset-0 z-50 bg-scrim/50 transition-opacity duration-150 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0"
      />
      <DialogPrimitive.Popup
        ref={popupRef}
        data-slot="dialog-content"
        className={cn(
          'bg-card text-card-foreground fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100%-64px)] w-[calc(100%-64px)] max-w-[600px] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg shadow-xl outline-none transition-[opacity,transform] duration-150 data-[starting-style]:scale-95 data-[starting-style]:opacity-0 data-[ending-style]:scale-95 data-[ending-style]:opacity-0',
          'keyboard-open:top-[calc((var(--app-height)+env(safe-area-inset-top))/2)] keyboard-open:max-h-[calc(var(--app-height)-env(safe-area-inset-top))] keyboard-open:has-data-[slot=dialog-body]:overflow-y-auto',
          className,
        )}
        {...props}
      >
        <KeyboardWatch />
        <ModalBusyScope>{children}</ModalBusyScope>
      </DialogPrimitive.Popup>
    </DialogPrimitive.Portal>
  );
}

function DialogTitle({ className, ...props }: ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn('px-6 py-4 text-xl font-medium wrap-anywhere', className)}
      {...props}
    />
  );
}

function DialogDescription({ className, ...props }: ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn('text-muted-foreground px-6 text-sm', className)}
      {...props}
    />
  );
}

function DialogBody({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-body"
      className={cn('min-h-0 flex-1 overflow-y-auto px-6 pb-5 keyboard-open:min-h-24', className)}
      {...props}
    />
  );
}

const DIALOG_FOOTER_CLASS =
  'flex flex-wrap items-center justify-end gap-2 p-2 max-sm:[&>:last-child]:grow max-sm:[&>:has([data-slot=spinner])]:px-1';

function DialogFooter({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(DIALOG_FOOTER_CLASS, className)}
      {...props}
    />
  );
}

export {
  Dialog,
  DialogTrigger,
  DialogClose,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogBody,
  DialogFooter,
  DIALOG_FOOTER_CLASS,
};
