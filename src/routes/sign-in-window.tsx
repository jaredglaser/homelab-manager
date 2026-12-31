import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import SignInWindowPage from '@/components/auth/SignInWindowPage';

export const Route = createFileRoute('/sign-in-window')({
  validateSearch: z.object({ signedIn: z.boolean().optional() }),
  ssr: false,
  component: function SignInWindowRoute() {
    const { signedIn = false } = Route.useSearch();
    return <SignInWindowPage signedIn={signedIn} />;
  },
});
