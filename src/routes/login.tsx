import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import LoginPage from '@/components/auth/LoginPage';
import { SIGN_IN_FAILURE_REASONS } from '@/lib/auth/sign-in-failure';

export const loginSearchSchema = z.object({
  prompt: z.string().optional().catch(undefined),
  // Anyone can write a link to this page, so a reason that is not ours never gets past here.
  error: z.enum(SIGN_IN_FAILURE_REASONS).optional().catch('unexpected'),
});

export const Route = createFileRoute('/login')({
  ssr: false,
  validateSearch: loginSearchSchema,
  component: function LoginRoute() {
    const { prompt, error } = Route.useSearch();
    return <LoginPage prompt={prompt} failure={error} />;
  },
});
