import { createStart } from '@tanstack/react-start';
import { invalidInputMiddleware } from '@/middleware/invalid-input-middleware';
import { noStoreMiddleware } from '@/middleware/no-store-middleware';
import { taggedServerErrorAdapter } from '@/lib/errors/tagged-server-error';

export const startInstance = createStart(() => ({
  requestMiddleware: [noStoreMiddleware],
  functionMiddleware: [invalidInputMiddleware],
  serializationAdapters: [taggedServerErrorAdapter],
}));
