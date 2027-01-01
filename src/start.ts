import { createStart } from '@tanstack/react-start';
import { invalidInputMiddleware } from '@/middleware/invalid-input-middleware';
import { noStoreMiddleware } from '@/middleware/no-store-middleware';
import { runOnceMiddleware } from '@/middleware/run-once-middleware';
import { csrfMiddleware } from '@/middleware/csrf-middleware';
import { taggedServerErrorAdapter } from '@/lib/errors/tagged-server-error';

export const startInstance = createStart(() => ({
  // noStoreMiddleware first, so the 403 a cross-site call gets is no-store too.
  requestMiddleware: [noStoreMiddleware, csrfMiddleware],
  // runOnceMiddleware first, so a repeated request gets the error that invalidInputMiddleware worded.
  functionMiddleware: [runOnceMiddleware, invalidInputMiddleware],
  serializationAdapters: [taggedServerErrorAdapter],
}));
