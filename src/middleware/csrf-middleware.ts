import { createCsrfMiddleware } from '@tanstack/react-start';
import { oidcRedirectOrigin } from '@/lib/config/auth-config';

export const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === 'serverFn',
  // Behind a plain-HTTP proxy that rewrites Host, request.url names the upstream, so the OIDC_REDIRECT_URI origin also counts as the app's own.
  origin: (origin, ctx) => origin === new URL(ctx.request.url).origin || origin === oidcRedirectOrigin(),
});
