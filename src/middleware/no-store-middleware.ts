import { createMiddleware } from '@tanstack/react-start';

/** Server-function replies can carry decrypted secrets, so no browser or proxy may keep one. Set before `next()` so a refused, 405 or unknown-function reply carries it too. */
export const noStoreMiddleware = createMiddleware().server(async ({ handlerType, next }) => {
  if (handlerType === 'serverFn') {
    const { setResponseHeader } = await import('@tanstack/start-server-core');
    setResponseHeader('Cache-Control', 'no-store');
  }
  return await next();
});
