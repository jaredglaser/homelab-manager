import { createCsrfMiddleware } from '@tanstack/react-start';

export const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === 'serverFn',
  // Behind a plain-HTTP proxy that rewrites Host, request.url names the upstream, so the OIDC_REDIRECT_URI origin also counts as the app's own.
  origin: async (origin, ctx) => {
    if (origin === new URL(ctx.request.url).origin) return true;
    const { oidcRedirectOrigin } = await import('@/lib/config/auth-config');
    return origin === oidcRedirectOrigin();
  },
});
