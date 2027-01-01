import type { Plugin } from 'vite';

interface DevRequest {
  method?: string;
  url?: string;
  headers: { accept?: string; 'sec-fetch-dest'?: string | string[] };
}

/** Whether a request without the Sec-Fetch-Dest header asks for a file such as a script, a style or a picture. */
export function isUnlabeledFileRequest({ method, url = '/', headers }: DevRequest, base = '/'): boolean {
  if (headers['sec-fetch-dest'] !== undefined) return false;
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (headers.accept?.includes('text/html')) return false;
  const path = url.split('?', 1)[0];
  return /\.[a-z0-9]+$/i.test(path) && !path.startsWith(`${base}api/`);
}

/**
 * Makes the development server work when it is opened by IP address.
 *
 * Browsers leave the Sec-Fetch-Dest header out when a page is opened over plain
 * HTTP at any address but localhost. Nitro sends every request without that
 * header to the app's server, which answers 404 for the scripts and styles that
 * Vite should serve, so the page never stops loading. Any value that does not
 * stand for a page or a fetch() call makes Nitro leave the request to Vite.
 */
export function devServerByIp(): Plugin {
  return {
    name: 'dev-server-by-ip',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (isUnlabeledFileRequest(req, server.config.base)) req.headers['sec-fetch-dest'] = 'unknown';
        next();
      });
    },
  };
}
