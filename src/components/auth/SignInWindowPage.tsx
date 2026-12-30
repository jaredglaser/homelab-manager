import { useEffect } from 'react';
import { clearSignInWindowMark, markSignInWindow } from '@/lib/auth/sign-in-window';

interface Props {
  signedIn: boolean;
}

/** The page of the small sign-in window: it first sends the window to the sign-in provider, and closes it once the user is signed in. */
export default function SignInWindowPage({ signedIn }: Readonly<Props>) {
  useEffect(() => {
    if (signedIn) {
      clearSignInWindowMark();
      window.close();
      return;
    }
    markSignInWindow();
    window.location.replace('/api/auth/login');
  }, [signedIn]);

  if (!signedIn) return null;
  // Some browsers don't let a page close its own window, and then the user has to.
  return (
    <div className="flex items-center justify-center min-h-dvh">
      <div className="flex flex-col items-center gap-4 p-8 rounded-xl bg-card shadow-lg w-full max-w-sm text-center">
        <h1 className="text-2xl font-semibold text-foreground">You&apos;re signed in</h1>
        <p className="text-muted-foreground">Close this window to go back to your changes.</p>
      </div>
    </div>
  );
}
