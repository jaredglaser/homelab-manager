import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import SettingProblemsPage from '@/components/SettingProblemsPage';
import { answerWhileSettingsAreWrong, logSettingProblems, settingProblems } from '@/lib/config/setting-problems';
import { SETTING_PROBLEM_COPY, SETTING_PROBLEMS_HEADING } from '@/lib/errors/setting-problem-copy';

const VALID_KEY = Buffer.alloc(32, 1).toString('base64');
const PAGE = { headers: { accept: 'text/html,application/xhtml+xml' } };

const renderHere = mock(() => Promise.resolve(new Response('the page', { headers: { 'content-type': 'text/html' } })));
const fetchFromApp = mock((request: Request) => Promise.resolve(new Response(`fetched ${request.url}`, { status: 503 })));
const answer = (path: string, init?: RequestInit) =>
  answerWhileSettingsAreWrong(new Request(`http://app.lan:3000${path}`, init), { renderHere, fetchFromApp });

const originalEnv = { ...process.env };
let keyFolder: string;

beforeEach(() => {
  delete globalThis.settingsWork;
  renderHere.mockClear();
  fetchFromApp.mockClear();
  for (const name of Object.keys(process.env)) {
    if (/^(MASTER_KEY|AUTH_|OIDC_|SESSION_|TSS_)/.test(name)) delete process.env[name];
  }
  keyFolder = mkdtempSync(join(tmpdir(), 'hlm-settings-'));
  process.env.AUTH_DISABLED = 'true';
  process.env.MASTER_KEY = 'secret-placeholder';
});

afterEach(() => {
  process.env = { ...originalEnv };
  rmSync(keyFolder, { recursive: true, force: true });
});

describe('while a setting cannot work', () => {
  it('shows the page at / with a status that monitors notice', async () => {
    const response = await answer('/', PAGE);
    expect(response?.status).toBe(503);
    expect(response?.headers.get('cache-control')).toBe('no-store');
    expect(await response?.text()).toBe('the page');
  });

  it.each(['/docker', '/login', '/api/auth/login', '/_serverFn/abc'])('shows the same page at %s, without running what is there', async (path) => {
    const response = await answer(path, PAGE);
    expect(await response?.text()).toBe('fetched http://app.lan:3000/');
    expect(renderHere).not.toHaveBeenCalled();
  });

  it.each([
    ['/_serverFn/abc', { method: 'POST', headers: PAGE.headers }],
    ['/_serverFn/abc', {}],
    ['/api/git/stacks/info/refs', {}],
    ['/api/health', {}],
    ['/', { method: 'POST' }],
  ])('refuses %s %p', async (path, init) => {
    const response = await answer(path, init);
    expect(response?.status).toBe(503);
    expect(await response?.text()).toBe(`${SETTING_PROBLEMS_HEADING}\n\n${SETTING_PROBLEM_COPY.invalidMasterKey('MASTER_KEY').replaceAll('`', '')}\n`);
    expect(renderHere).not.toHaveBeenCalled();
    expect(fetchFromApp).not.toHaveBeenCalled();
  });

  it('refuses a WebSocket through the hook that crossws asks, also one that accepts a page', async () => {
    const request = new Request('http://app.lan:3000/api/mux', PAGE);
    // Happy-DOM drops this header when it is passed to the constructor.
    request.headers.set('upgrade', 'websocket');
    const response = await answerWhileSettingsAreWrong(request, { renderHere, fetchFromApp });
    expect(response).toHaveProperty('crossws');
    const { crossws } = response as Response & { crossws: { upgrade: () => Response } };
    expect(crossws.upgrade().status).toBe(503);
  });

  it('names every wrong setting in the log and on the page, and never shows a value', () => {
    process.env.MASTER_KEY_FILE_v2 = join(keyFolder, 'secret-path.key');
    writeFileSync(process.env.MASTER_KEY_FILE_v2, 'secret-content');
    process.env.MASTER_KEY_v3 = 'secret-key';
    process.env.AUTH_DISABLED = 'secret-value';
    const problems = settingProblems();
    process.env.AUTH_DISABLED = 'false';
    process.env.OIDC_ISSUER_URL = 'secret-issuer';
    process.env.OIDC_REDIRECT_URI = 'secret-redirect';
    process.env.SESSION_TTL_HOURS = 'secret-hours';
    problems.push(...settingProblems());

    const logged = spyOn(console, 'error').mockImplementation(() => undefined);
    logSettingProblems();
    const log = logged.mock.calls.flat().join('\n');
    logged.mockRestore();
    const page = renderToStaticMarkup(<SettingProblemsPage problems={problems} />);

    for (const name of ['MASTER_KEY', 'MASTER_KEY_FILE_v2', 'MASTER_KEY_v3', 'OIDC_ISSUER_URL', 'OIDC_CLIENT_ID', 'OIDC_REDIRECT_URI', 'SESSION_TTL_HOURS']) {
      expect(page).toContain(`>${name}<`);
      expect(log).toContain(`\`${name}\``);
    }
    expect(page).toContain('>AUTH_DISABLED<');
    expect(page).toContain(SETTING_PROBLEMS_HEADING);
    expect(page + log).not.toContain('secret-');
  });

  it('finds none during the build, which has none of the settings', () => {
    process.env.TSS_PRERENDERING = 'true';
    expect(settingProblems()).toEqual([]);
    delete process.env.TSS_PRERENDERING;
    expect(settingProblems()).toHaveLength(1);
  });

  it('opens the app once the key file is repaired, without a restart, and then stops checking', async () => {
    const file = join(keyFolder, 'master.key');
    process.env.MASTER_KEY_FILE = file;
    expect(settingProblems()).toEqual([SETTING_PROBLEM_COPY.unreadableMasterKeyFile('MASTER_KEY_FILE')]);
    writeFileSync(file, VALID_KEY);
    expect(await answer('/', PAGE)).toBeNull();
    rmSync(file);
    expect(await answer('/api/health')).toBeNull();
  });
});
