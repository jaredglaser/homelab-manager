import type { SignInFailureReason } from '@/lib/auth/sign-in-failure';

/** What the sign-in page says. Text between backticks renders as code. */
export const SIGN_IN_FAILURE_COPY: Record<SignInFailureReason, string> = {
  provider_unreachable:
    'Sign-in failed because your sign-in provider could not be reached. Check that it is running and that `OIDC_ISSUER_URL` is right, then try again.',
  certificate_untrusted:
    'Sign-in failed because the certificate of your sign-in provider is not trusted. If it is your own certificate, follow "Provider with a private certificate" in the self-hosting guide.',
  client_refused:
    'Sign-in failed because your sign-in provider refused this app. Check `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` in `.env`, then run `docker compose up -d`.',
  sign_in_expired: 'This sign-in is no longer valid. Press Sign in to start again.',
  unexpected: 'Sign-in failed. The reason is in the log: run `docker compose logs web` on the server.',
};

export const NO_ACCESS_COPY =
  'You are signed in, but none of your groups gives access to this app. Ask your administrator to check the names of your groups in the sign-in provider.';
