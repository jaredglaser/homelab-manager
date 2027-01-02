import { defineConfig, createLogger, loadEnv, type Plugin } from 'vite'
import { devtools } from '@tanstack/devtools-vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import viteReact from '@vitejs/plugin-react'
import { fileURLToPath, URL } from 'node:url'
import { nitro } from 'nitro/vite'
import { msw } from 'msw/vite'
import tailwindcss from '@tailwindcss/vite'
import { encodeFunctionId } from './src/lib/server-fn-id'

const logger = createLogger()
const customLogger = {
  ...logger,
  warn(msg: string, options?: any) {
    // Suppress "use client" directive warnings from MUI and other libraries
    if (msg.includes('Module level directives cause errors when bundled') && msg.includes('"use client"')) {
      return
    }
    logger.warn(msg, options)
  }
}

const isDev = process.env.NODE_ENV !== 'production'

// The mock backend's service worker fetches the app's own files again, and the
// browser marks those requests "empty" instead of "script" or "font". Nitro takes
// "empty" for a page and answers 404, so the dev server would show an error page.
const serveFilesThroughServiceWorker: Plugin = {
  name: 'serve-files-through-service-worker',
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      if (req.headers['sec-fetch-dest'] === 'empty') req.headers['sec-fetch-dest'] = 'script'
      next()
    })
  },
}

export default defineConfig(({ mode }) => {
  // Not process.env: the app reads these through import.meta.env, and Vite never
  // copies .env values into process.env, so the two sides would disagree.
  const env = loadEnv(mode, process.cwd(), '')

  // Demo and Playwright targets only; a production build keeps TanStack's opaque
  // ids so RPC URLs do not decode back to a source path and export name.
  const isMockBuild = env.VITE_DEMO_MODE === 'true' || env.VITE_ENABLE_MSW === 'true'

  return {
    customLogger,
    base: env.VITE_BASE_PATH || '/',
    resolve: {
      tsconfigPaths: true,
      alias: {
        // monaco-worker-manager imports a deep monaco-editor subpath that the exports map refuses to resolve.
        'monaco-editor/esm/vs/editor/editor.worker.js': fileURLToPath(
          new URL('./node_modules/monaco-editor/esm/vs/editor/editor.worker.js', import.meta.url),
        ),
      },
    },
    plugins: [
      // Ahead of nitro: its dev middleware answers /mockServiceWorker.js with a 404 first.
      isMockBuild && msw({ mode: 'worker-only' }),
      isMockBuild && serveFilesThroughServiceWorker,
      isDev && devtools(),
      nitro({ serverDir: 'server', features: { websocket: true }, preset: 'bun' }),
      tailwindcss(),
      tanstackStart({
        spa: {
          enabled: true,
        },
        importProtection: {
          behavior: 'error',
        },
        ...(isMockBuild
          ? {
              serverFns: {
                generateFunctionId: ({ filename, functionName }: { filename: string; functionName: string }) =>
                  encodeFunctionId(filename, functionName),
              },
            }
          : {}),
      }),
      viteReact(),
    ],
    ssr: {
      external: ['undici'],
    },
    optimizeDeps: {
      // ssh2 loads a compiled .node file, and the dev server exits when it pre-bundles one.
      exclude: ['@tanstack/start-server-core', 'ssh2'],
      // Pre-bundle MSW so demo/e2e mode does not trigger a mid-session dep
      // re-optimization (which invalidates in-flight module hashes and 404s
      // already-loaded dynamic imports). MSW is lazy-loaded, so without this Vite
      // only discovers it after the first navigation.
      include: ['msw/browser', 'msw/http', 'msw/ws'],
      // FIX: Vite 8 holdUntilCrawlEnd deadlock - this app never fires the crawl end signal, so setting it to false commits immediately after bundling (pre-Vite8 behavior)
      holdUntilCrawlEnd: false,
    },
    preview: {
      host: true,
    },
    server: {
      // Allow host.docker.internal so the Playwright MCP browser (in Docker) can reach the dev server
      allowedHosts: ['host.docker.internal'],
      watch: {
        ignored: ['**/public/icons/**'],
      },
      warmup: {
        clientFiles: ['./src/routes/index.tsx', './src/routes/__root.tsx'],
      },
    },
    build: {
      rolldownOptions: {
        external: ['undici'],
        onLog(level, log, handler) {
          // Suppress "use client" directive warnings from MUI and other libraries
          if (level === 'warn' && log.code === 'MODULE_LEVEL_DIRECTIVE' && log.message.includes('"use client"')) {
            return
          }
          handler(level, log)
        },
      },
    },
  }
})