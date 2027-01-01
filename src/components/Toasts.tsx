import { Toaster } from 'sonner';

export default function Toasts() {
  return (
    <Toaster
      position="bottom-center"
      duration={4000}
      closeButton
      // Messages stay above the buttons of ScreenPageActions. Without such buttons, or in a browser that doesn't know anchor(), they keep
      // Sonner's own distance to the bottom, which has a second variable for windows up to 600 px.
      // They show above dialogs (z-50) and below the menus and tooltips a user opens (z-70).
      className="z-60! supports-[bottom:anchor(top)]:bottom-[max(var(--offset-bottom),calc(anchor(--page-actions_top,0px)+0.5rem))]! supports-[bottom:anchor(top)]:max-[601px]:bottom-[max(var(--mobile-offset-bottom),calc(anchor(--page-actions_top,0px)+0.5rem))]!"
      toastOptions={{
        classNames: {
          toast: 'bg-card! text-card-foreground! border-border!',
          success: 'text-success!',
          error: 'text-destructive!',
          warning: 'text-warning!',
          info: 'text-info!',
        },
      }}
    />
  );
}
