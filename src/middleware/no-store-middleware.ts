import { createMiddleware } from '@tanstack/react-start';

export const noStoreMiddleware = createMiddleware().server(async ({ handlerType, next }) => {
  if (handlerType === 'serverFn') {
    // Set before next(), so refused, 405 and unknown-function replies carry it too.
    const { setResponseHeader } = await import('@tanstack/react-start/server');
    setResponseHeader('Cache-Control', 'no-store');
  }
  return await next();
});
