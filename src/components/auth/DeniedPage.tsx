import { NO_ACCESS_COPY } from '@/lib/errors/sign-in-failure-copy';

// Pocket ID lets the user switch accounts only for select_account. A provider that does not know it still asks again for login.
const ANOTHER_ACCOUNT_HREF = '/api/auth/login?prompt=login%20select_account';

export default function DeniedPage() {
  return (
    <div className="flex items-center justify-center min-h-dvh">
      <div className="flex flex-col items-center gap-4 p-8 rounded-xl bg-card shadow-lg w-full max-w-md text-center">
        <h1 className="text-2xl font-semibold text-foreground">
          You don&apos;t have access to this application
        </h1>
        <p className="text-muted-foreground">{NO_ACCESS_COPY}</p>
        <a
          href={ANOTHER_ACCOUNT_HREF}
          className="w-full text-center py-2 px-4 rounded-md bg-primary text-primary-foreground font-medium hover:bg-(--primary-dark) transition-colors"
        >
          Sign in with another account
        </a>
      </div>
    </div>
  )
}
