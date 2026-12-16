import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { ESLint, Linter } from 'eslint';
import tseslint from 'typescript-eslint';

interface Restriction {
  selector: string;
  message: string;
}

const root = join(import.meta.dir, '..', '..');
const configModule = (await import(join(root, 'eslint.config.mjs'))) as unknown as Record<
  'WS_MUX_SEAM_RESTRICTIONS' | 'AGENT_TLS_RESTRICTIONS' | 'APP_RESTRICTIONS' | 'TEST_FILE_RESTRICTIONS' | 'E2E_RESTRICTIONS',
  Restriction[]
> & { RESTRICTED_SYNTAX: Partial<Record<string, Restriction>> };
const { WS_MUX_SEAM_RESTRICTIONS, AGENT_TLS_RESTRICTIONS, APP_RESTRICTIONS, TEST_FILE_RESTRICTIONS, E2E_RESTRICTIONS } = configModule;

function named(name: string): Restriction {
  const entry = configModule.RESTRICTED_SYNTAX[name];
  if (!entry) throw new Error(`eslint.config.mjs exports no restriction named ${name}`);
  return entry;
}
const socket = named('WS_MUX_SOCKET');
const frame = named('WS_MUX_FRAME');
const timingLiteral = named('WS_MUX_TIMING_LITERAL');
const timingConst = named('WS_MUX_TIMING_CONST');
const queryClient = named('QUERY_CLIENT_SINGLETON');
const mockImport = named('MOCK_LAYER_IMPORT');
const hexClass = named('HEX_COLOR_CLASS');
const hexStyle = named('HEX_COLOR_STYLE');
const rawTable = named('RAW_TABLE_ELEMENT');
const SOURCE = [...WS_MUX_SEAM_RESTRICTIONS, ...AGENT_TLS_RESTRICTIONS];

const SCOPES: { files: string[]; selectors: Restriction[] }[] = [
  { files: ['**/__tests__/**/*.{ts,tsx}'], selectors: TEST_FILE_RESTRICTIONS },
  { files: ['src/**/*.{ts,tsx}', 'server/**/*.ts'], selectors: [...SOURCE, ...APP_RESTRICTIONS] },
  { files: ['e2e/**/*.ts'], selectors: [...SOURCE, ...E2E_RESTRICTIONS] },
  { files: ['scripts/**/*.ts', 'vite.config.ts', 'playwright.config.ts'], selectors: SOURCE },
];

// The first entry that matches a file names the selectors lifted for it.
const LIFTED: [string, Restriction[]][] = [
  ['**/__tests__/**', []],
  ['src/lib/query-client.ts', [queryClient]],
  ['src/client.tsx', [mockImport]],
  ['src/hooks/useLightPaletteEffect.ts', [hexClass, hexStyle]],
  ['src/components/ui/table.tsx', [rawTable]],
  ['src/lib/mux/mux-connection.ts', [socket, frame]],
  ['src/lib/mux/**', [frame, timingLiteral, timingConst]],
  ['src/lib/mock/**', [frame, timingLiteral, timingConst, mockImport]],
  ['src/lib/test/**', [frame, timingLiteral, timingConst, mockImport, queryClient]],
  ['src/lib/clients/agent-http.ts', [socket]],
  ['src/hooks/useContainerTerminal.ts', [socket]],
  ['server/routes/api/docker-exec/**', [socket]],
  ['server/routes/api/mux.ts', [frame]],
];

const matches = (patterns: string[], file: string) => patterns.some((pattern) => new Bun.Glob(pattern).match(file));

const TRACKED = Bun.spawnSync(['git', 'ls-files', '*.ts', '*.tsx', '*.mts', '*.cts', '*.js', '*.mjs', '*.cjs'], { cwd: root })
  .stdout.toString()
  .trim()
  .split('\n');

// Loading the config for every tracked file takes about 1.5s alone, past the 2000ms limit under parallel load.
const eslint = new ESLint({ cwd: root });
const LINTED = (
  await Promise.all(TRACKED.map(async (file) => ((await eslint.isPathIgnored(join(root, file))) ? [] : [file])))
).flat();
const configs = await Promise.all(LINTED.map((file) => eslint.calculateConfigForFile(join(root, file))));

function appliedSelectors(index: number): string[] {
  const entry = (configs[index] as { rules?: Record<string, unknown[]> } | undefined)?.rules?.['no-restricted-syntax'];
  if (!entry || entry[0] === 0) return [];
  return entry.slice(1).map((option) => (typeof option === 'string' ? option : (option as Restriction).selector));
}

const linter = new Linter({ configType: 'flat' });

function fired(selectors: Restriction[], code: string): string[] {
  return linter
    .verify(
      code,
      [
        {
          files: ['**/*.tsx'],
          languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
          rules: { 'no-restricted-syntax': ['error', ...selectors] },
        },
      ],
      { filename: 'sample.tsx' },
    )
    .map((message) => message.message);
}

describe('no-restricted-syntax shared lists', () => {
  test('the lists hold the selectors this test names', () => {
    expect(WS_MUX_SEAM_RESTRICTIONS).toHaveLength(5);
    expect(AGENT_TLS_RESTRICTIONS).toHaveLength(2);
    expect(APP_RESTRICTIONS).toHaveLength(6);
    expect(Object.values(configModule.RESTRICTED_SYNTAX).every((entry) => entry !== undefined && [...SOURCE, ...APP_RESTRICTIONS].includes(entry))).toBe(true);
    for (const known of ['src/routes/index.tsx', 'src/lib/mux/mux-connection.ts', 'server/routes/api/mux.ts', 'e2e/fixtures.ts', 'eslint.config.mjs']) {
      expect(LINTED).toContain(known);
    }
  });

  test('every block that sets the rule keeps each shared selector except the ones lifted for its files', () => {
    const missing = LINTED.flatMap((file, index) => {
      const applied = appliedSelectors(index);
      const scope = SCOPES.find((candidate) => matches(candidate.files, file));
      if (!scope) return applied.length > 0 ? [`${file}: sets no-restricted-syntax outside every scope this test knows`] : [];
      const lifted = LIFTED.find(([pattern]) => matches([pattern], file))?.[1] ?? [];
      return scope.selectors
        .filter((entry) => !lifted.includes(entry) && !applied.includes(entry.selector))
        .map((entry) => `${file}: ${entry.message.slice(0, 60)}`);
    });
    expect(missing).toEqual([]);
  });
});

describe('test file selectors', () => {
  test.each([
    "test.only('a', () => {});",
    "it.skip('a', () => {});",
    "describe.todo('a');",
    "test.todo('a');",
    "test.concurrent.only('a', () => {});",
    "describe.only.each([1])('a %p', () => {});",
    "test['only']('a', () => {});",
    "test.each([1]).only('a %p', () => {});",
    "test.concurrent.each([1]).skip('a %p', () => {});",
    "xit('a', () => {});",
    "xtest('a', () => {});",
    "xdescribe('a', () => {});",
    "import { xit as skipped } from 'bun:test';",
    "xit.each([1])('a %p', () => {});",
    "bt.xtest('a', () => {});",
    "bt.test.only('a', () => {});",
    "test[`only`]('a', () => {});",
    "bt.describe.skip('a', () => {});",
    'setDefaultTimeout(5000);',
    'jest.setTimeout(5000);',
    'bt.jest.setTimeout(5000);',
    'bt.setDefaultTimeout(5000);',
    "import { setDefaultTimeout as sdt } from 'bun:test';",
  ])('fires on %s', (code) => {
    expect(fired(TEST_FILE_RESTRICTIONS, code)).toHaveLength(1);
  });

  test.each([
    "test.skipIf(process.env.CI === undefined)('a', () => {});",
    "test.if(true)('a', () => {});",
    "test.todoIf(true)('a');",
    "test.each([1])('a %p', () => {});",
    "it('a', () => {});",
    "expect(/a/.test('a')).toBe(true);",
    'cursor.skip(1).only();',
    'jest.useFakeTimers();',
    'const cases = { xtest: 1, xit: 2 };',
    "import { xit } from 'other-runner';",
    'test[`only${suffix}`];',
    'await readUntil(response, () => true, 2000);',
  ])('stays quiet on %s', (code) => {
    expect(fired(TEST_FILE_RESTRICTIONS, code)).toEqual([]);
  });
});

describe('e2e selectors', () => {
  test.each([
    "test.only('a', async () => {});",
    "test.describe.only('a', () => {});",
    "test.skip('a', async () => {});",
    "test.skip(`a ${b}`, async () => {});",
    "test.describe.skip('a', () => {});",
    "test.fixme('a', async () => {});",
    "test.describe.fixme('a', () => {});",
    "test('a', async () => { test.skip(); });",
    'test.skip(title, async () => {});',
    "test.skip('a' + title, async () => {});",
    'test.fixme(title, async () => {});',
    'test.describe.fixme(title, () => {});',
    "test.skip(title, { tag: '@slow' }, async () => {});",
  ])('fires on %s', (code) => {
    expect(fired(E2E_RESTRICTIONS, code)).toHaveLength(1);
  });

  test.each([
    "test('a', async ({ page }) => { test.skip(isMobile, 'no hover on touch'); });",
    "test.skip(({ browserName }) => browserName === 'webkit', 'needs Chromium');",
    "test.fixme(process.env.CI !== undefined, 'flaky on CI');",
    "test.skip(true, 'reason');",
    "test.skip(isMobile, 'touch');",
    "test.skip(({ browserName }) => browserName === 'webkit', 'x');",
    'test.skip(cond);',
    "test.describe('a', () => {});",
    "test.describe.configure({ mode: 'serial' });",
  ])('stays quiet on %s', (code) => {
    expect(fired(E2E_RESTRICTIONS, code)).toEqual([]);
  });
});

describe('app source selectors', () => {
  test.each([
    ['const client = new QueryClient();', 'query-client'],
    ['const client = new rq.QueryClient();', 'query-client'],
    ["import { QueryClient as QC } from '@tanstack/react-query';", 'query-client'],
    ["export { QueryClient } from '@tanstack/query-core';", 'query-client'],
    ["export * from '@tanstack/query-core';", 'query-client'],
    ["export const Route = createFileRoute('/x')({ component: X });", 'ssr: false'],
    ["export const Route = createFileRoute('/x')({ ssr: true, component: X });", 'ssr: false'],
    ["export const Route = createFileRoute('/x')({ component: X, server: { handlers: {} } });", 'ssr: false'],
    ["export const Route = createFileRoute('/x')(makeOptions());", 'ssr: false'],
    ["export const Route = createFileRoute('/x')();", 'ssr: false'],
    ['export const Route = createRootRoute({ component: X });', 'ssr: false'],
    ['export const Route = createRootRouteWithContext<Ctx>()({ component: X });', 'ssr: false'],
    ["export const Route = createFileRoute('/x')({ loader: load, server: { handlers: {} } });", 'ssr: false'],
    ["export const Route = createFileRoute('/x')({ beforeLoad: check, server: { handlers: {} } });", 'ssr: false'],
    ["import { entities } from '@/lib/mock/entities';", 'src/client.tsx'],
    ["const { start } = await import('@/lib/mock/start');", 'src/client.tsx'],
    ["export * from '../../src/lib/mock/handlers';", 'src/client.tsx'],
    ["import { entities } from './mock/entities';", 'src/client.tsx'],
    ["import { handlers } from '../mock/handlers/ws';", 'src/client.tsx'],
    ['const a = <div className="bg-[#1e293b] p-2" />;', 'design token'],
    ['const a = <div className="[color:#ff0000] p-2" />;', 'design token'],
    ['const a = <div className="hover:[background-color:#abc]" />;', 'design token'],
    ["const a = cn('shadow-[0_0_0_1px_#abcdef]', b);", 'design token'],
    ['const a = `text-[#fff] ${b}`;', 'design token'],
    ["const a = <div style={{ color: '#ff0000' }} />;", 'design token'],
    ["const a = <div style={{ border: `1px solid #abc` }} />;", 'design token'],
    ['const a = <path fill="#fff" />;', 'design token'],
    ["const option = { itemStyle: { color: '#5470c6' } };", 'design token'],
    ["const option = { 'background-color': '#000' };", 'design token'],
    ["const vars = { '--accent': '#0d6b60' };", 'design token'],
    ["const theme = { bg: '#fff', fg: '#000', accent: '#f0a', chartBg: '#edf2fb' };", 'design token'],
    ["const style = { backgroundImage: 'linear-gradient(#ffffff, #000000)', borderImage: 'linear-gradient(#fff, #000) 1' };", 'design token'],
    ["const style = { borderStyle: '#abc', outlineStyle: '#abc', textStroke: '1px #abc', WebkitTextStroke: '1px #abc' };", 'design token'],
    ["const style = { 'background-image': 'linear-gradient(#ffffff, #000000)' };", 'design token'],
    ["const vars = { '--chart-cpu': '#ff0000' };", 'design token'],
    ["ctx.fillStyle = '#000';", 'design token'],
    ['const a = <table />;', 'DataTable'],
    ['const a = <tr><td>x</td></tr>;', 'DataTable'],
    ["const a = React.createElement('table');", 'DataTable'],
    ["const a = document.createElement('td');", 'DataTable'],
    ["const a = createElement('TABLE');", 'DataTable'],
    ['const a = createElement(`table`);', 'DataTable'],
  ])('fires on %s', (code, hint) => {
    const messages = fired(APP_RESTRICTIONS, code);
    expect(messages.length).toBeGreaterThan(0);
    expect(messages.every((message) => message.includes(hint))).toBe(true);
  });

  test.each([
    'queryClient.clear();',
    'const cache = new QueryCache();',
    "import { useQueryClient, type QueryClient } from '@tanstack/react-query';",
    "import type { QueryClient } from '@tanstack/react-query';",
    "export const Route = createFileRoute('/x')({ ssr: false, component: X });",
    "export const Route = createFileRoute('/x')({ 'ssr': false, component: X });",
    "export const Route = createFileRoute('/x')({ ssr: false as const, component: X });",
    "export const Route = createFileRoute('/x')({ ssr: false satisfies boolean, component: X });",
    'export const Route = createRootRoute({ ssr: false, component: X });',
    "export const Route = createFileRoute('/api/x')({ server: { handlers: {} } });",
    "import { IS_MOCK_ENABLED } from '@/lib/constants/mock';",
    "import { IS_MOCK_ENABLED } from './mock';",
    "import { mock } from 'bun:test';",
    "import { data } from '@/lib/mock-data';",
    'const a = <a href="#add">Add</a>;',
    "const anchor = '#deadbeef';",
    "const note = 'fixed in #123';",
    "const fixes = { backfill: 'see #123', issue: '#123456', sha: '#deadbeef', href: '#facade', id: '#c0ffee' };",
    "const commit = { ref: '#a1b2c3', sha: 'a1b2c3d' };",
    "const fills = { backfill: '#abc', prefill: '#fff', colorless: '#fff' };",
    "const a = <div className=\"bg-card [color:var(--x)]\" style={{ background: 'var(--chart-bg)' }} />;",
    "const a = 'see [#123] and pr [#456]';",
    'const a = <rect fill="url(#fade)" />;',
    "const a = 'bg-[url(#fade)]';",
    "const a = <code>&#123;</code>;",
    'const a = <Table><TableRow /></Table>;',
    'const a = <div role="table" />;',
    "const a = document.createElement('textarea');",
    'const a = createElement(`t${able}`);',
  ])('stays quiet on %s', (code) => {
    expect(fired(APP_RESTRICTIONS, code)).toEqual([]);
  });
});
