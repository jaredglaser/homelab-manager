import { useRef } from 'react';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button, buttonVariants } from '@/components/ui/button';
import { useSession } from '@/hooks/useAuth';
import { openSignInWindow, SIGN_IN_WINDOW_LINK } from '@/lib/auth/sign-in-window';

interface Props {
  open: boolean;
  onDiscard: () => void;
}

/** Keeps the page and its unsaved changes while the user signs in again in a second window. The dialog doesn't close itself: the component that renders it has to set `open` to false once `useSession` has a user. */
export default function SignInAgainDialog({ open, onDiscard }: Readonly<Props>) {
  const signInRef = useRef<HTMLAnchorElement>(null);
  return (
    // No onOpenChange: Escape would hide the dialog on a page that can't save anything.
    <AlertDialog open={open} busy={false} yieldToOtherModals>
      <AlertDialogContent initialFocus={signInRef}>
        <SignInWatch />
        <AlertDialogTitle>Your sign-in has ended</AlertDialogTitle>
        <AlertDialogDescription>Sign in again to continue. Your changes stay on this page.</AlertDialogDescription>
        <AlertDialogFooter>
          <Button variant="neutral" onClick={onDiscard}>Discard changes</Button>
          <a
            {...SIGN_IN_WINDOW_LINK}
            ref={signInRef}
            className={buttonVariants()}
            onClick={(event) => {
              // When the browser blocks the window, the link opens a tab instead.
              if (openSignInWindow()) event.preventDefault();
            }}
          >
            Sign in
          </a>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function SignInWatch() {
  useSession({ awaitSignIn: true });
  return null;
}
