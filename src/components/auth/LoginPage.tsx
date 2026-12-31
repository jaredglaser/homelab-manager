import { CommandText } from '@/components/shared/CommandText';
import { Alert, AlertDescription } from '@/components/ui/alert';
import type { SignInFailureReason } from '@/lib/auth/sign-in-failure';
import { SIGN_IN_FAILURE_COPY } from '@/lib/errors/sign-in-failure-copy';

interface Props {
  prompt?: string;
  failure?: SignInFailureReason;
}

export default function LoginPage({ prompt, failure }: Props) {
  const loginHref = prompt ? `/api/auth/login?prompt=${encodeURIComponent(prompt)}` : '/api/auth/login';

  return (
    <div className="flex items-center justify-center min-h-dvh">
      <div className="flex flex-col items-center gap-6 p-8 rounded-xl bg-card shadow-lg w-full max-w-sm">
        <h1 className="text-2xl font-semibold text-foreground">
          Homelab Manager
        </h1>
        {failure && (
          <Alert variant="error">
            <AlertDescription>
              <CommandText text={SIGN_IN_FAILURE_COPY[failure]} copyable={false} />
            </AlertDescription>
          </Alert>
        )}
        <a
          href={loginHref}
          className="w-full text-center py-2 px-4 rounded-md bg-primary text-primary-foreground font-medium hover:bg-(--primary-dark) transition-colors"
        >
          Sign in
        </a>
      </div>
    </div>
  )
}
