import { signInSettingProblems } from '@/lib/config/auth-config';
import { serverEnv } from '@/lib/config/env';
import { masterKeyProblems } from '@/lib/crypto/master-key';
import { SETTING_PROBLEMS_HEADING } from '@/lib/errors/setting-problem-copy';

declare global {
  // Global, because the build puts this module into two bundles. With a flag in each, a key file deleted after the
  // start would bring up the page about the key while the rest of the app still works.
  var settingsWork: boolean | undefined;
}

/**
 * One text per setting that cannot work. While there is one, every call checks again, because a repaired
 * MASTER_KEY_FILE does not make `docker compose up -d` recreate the container.
 */
export function settingProblems(): string[] {
  // The build renders the empty page that the browser app starts from, on a machine without any of these settings.
  if (globalThis.settingsWork || serverEnv.TSS_PRERENDERING) return [];
  const problems = [...masterKeyProblems(), ...signInSettingProblems()];
  globalThis.settingsWork = problems.length === 0;
  return problems;
}

export function logSettingProblems(): void {
  for (const problem of settingProblems()) console.error(`[Server] ${SETTING_PROBLEMS_HEADING}: ${problem}`);
}

const HEADERS = { 'Cache-Control': 'no-store' };

const refusal = (problems: string[]) =>
  new Response(`${[SETTING_PROBLEMS_HEADING, ...problems].join('\n\n').replaceAll('`', '')}\n`, { status: 503, headers: HEADERS });

/**
 * Answers every request while a setting cannot work, and returns null once all of them can. The app itself only
 * gets the request for the page at `/`, where `RootDocument` shows the problems in place of the dashboard.
 */
export async function answerWhileSettingsAreWrong(
  request: Request,
  { renderHere, fetchFromApp }: { renderHere: () => Promise<Response>; fetchFromApp: (request: Request) => Promise<Response> },
): Promise<Response | null> {
  const problems = settingProblems();
  if (problems.length === 0) return null;

  const opensPage =
    request.method === 'GET' && !request.headers.has('upgrade') && request.headers.get('accept')?.includes('text/html');
  if (!opensPage) {
    // crossws ignores the answer to a WebSocket request and connects, unless the answer brings an `upgrade` hook that refuses.
    return Object.assign(refusal(problems), { crossws: { upgrade: () => refusal(problems) } });
  }
  const root = new URL('/', request.url);
  if (new URL(request.url).pathname !== root.pathname) {
    return await fetchFromApp(new Request(root, { headers: { accept: 'text/html' } }));
  }
  const page = await renderHere();
  const headers = new Headers(page.headers);
  headers.set('Cache-Control', 'no-store');
  return new Response(page.body, { status: 503, headers });
}
