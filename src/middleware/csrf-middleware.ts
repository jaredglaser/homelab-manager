import { createCsrfMiddleware, createServerOnlyFn } from '@tanstack/react-start';
import { oidcRedirectOrigin } from '@/lib/config/auth-config';

// Without this wrapper the client build pulls in the variable list, which refuses to be bundled there.
const publicOrigin = createServerOnlyFn(() => oidcRedirectOrigin());

export const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === 'serverFn',
  // Behind a plain-HTTP proxy that rewrites Host, request.url names the upstream, so the OIDC_REDIRECT_URI origin also counts as the app's own.
  origin: (origin, ctx) => origin === new URL(ctx.request.url).origin || origin === publicOrigin(),
});
