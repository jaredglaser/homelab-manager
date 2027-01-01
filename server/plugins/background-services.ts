import { definePlugin } from 'nitro';

export default definePlugin(() => {
  import('../../src/lib/server-init').catch((err: unknown) => {
    console.error('[Server] Background services did not start:', err);
  });
});
