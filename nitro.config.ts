import { defineConfig } from 'nitro';

export default defineConfig({
  preset: 'bun',
  serverDir: 'server',
  features: { websocket: true },
  ignore: ['**/__tests__/**'],
});
