import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { ESLint, Linter } from 'eslint';
import betterTailwind from 'eslint-plugin-better-tailwindcss';
import tseslint from 'typescript-eslint';

interface Restriction {
  selector: string;
  message: string;
}

const root = join(import.meta.dir, '..', '..');
const { SOURCE_RESTRICTIONS, APP_RESTRICTIONS, TEST_FILE_RESTRICTIONS, E2E_RESTRICTIONS } = (await import(join(root, 'eslint.config.mjs'))) as unknown as Record<
  'SOURCE_RESTRICTIONS' | 'APP_RESTRICTIONS' | 'TEST_FILE_RESTRICTIONS' | 'E2E_RESTRICTIONS',
  Restriction[]
>;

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

const appliedSelectors = (file: string) => {
  const entry = (configs[LINTED.indexOf(file)] as { rules?: Record<string, unknown[]> } | undefined)?.rules?.['no-restricted-syntax'];
  return !entry || entry[0] === 0 ? [] : entry.slice(1).map((option) => (option as Restriction).selector);
};

test('every linted file under src, server, e2e and scripts sets no-restricted-syntax', () => {
  const unset = LINTED.filter((file) => /^(?:src|server|e2e|scripts)\/.*\.tsx?$/.test(file) && appliedSelectors(file).length === 0);
  expect(LINTED).toContain('src/routes/index.tsx');
  expect(unset).toEqual([]);
});

// A later config block replaces the rule's options for its files, so it can drop the shared lists without a lift.
test.each([
  ...['src/components/hosts/DockerHostRow.tsx', 'src/routes/index.tsx', 'src/hooks/useAuth.ts', 'src/lib/zfs/node-state.ts', 'src/data/auth.functions.tsx', 'src/middleware/auth-middleware.ts'].map(
    (file) => [file, [...SOURCE_RESTRICTIONS, ...APP_RESTRICTIONS]] as const,
  ),
  ['e2e/fixtures.ts', [...SOURCE_RESTRICTIONS, ...E2E_RESTRICTIONS]] as const,
  ['scripts/migration-verify/run.ts', SOURCE_RESTRICTIONS] as const,
  ['vite.config.ts', SOURCE_RESTRICTIONS] as const,
  ['src/components/hosts/__tests__/DockerHostRow.test.tsx', TEST_FILE_RESTRICTIONS] as const,
  ['scripts/__tests__/restricted-syntax.test.ts', TEST_FILE_RESTRICTIONS] as const,
])('%s keeps every shared selector of its scope', (file, shared) => {
  expect(LINTED).toContain(file);
  const applied = appliedSelectors(file);
  expect(shared.filter((entry) => !applied.includes(entry.selector)).map((entry) => entry.message)).toEqual([]);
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
    "bt['setDefaultTimeout'](5000);",
    "jest['setTimeout'](5000);",
    "import { setDefaultTimeout as sdt } from 'bun:test';",
    "export { setDefaultTimeout } from 'bun:test';",
    "export { xit } from 'bun:test';",
    "import * as bt from 'bun:test';",
    "bt['test'].only('a', () => {});",
    "test('a', () => {}, 20000);",
    "it('a', async () => {}, { timeout: 5000 });",
    "test.each([1])('a %p', () => {}, 5000);",
    "describe('a', () => {}, 5000);",
    "test.concurrent('a', () => {}, LIMIT);",
    'beforeAll(() => {}, 30_000);',
    'afterEach(() => {}, 5000);',
    "test('a', { timeout: 5000 }, () => {});",
    'beforeEach(() => {}, { timeout: 5000 });',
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
    'page.setDefaultTimeout(5000);',
    "import * as path from 'node:path';",
    'bt.setDefaultTimeout(5000);',
    "test('a', () => {}, { retry: 2 });",
    "test('a', { retry: 1 }, () => {});",
    "test('a', () => {}, { retry: 2 }); test('b', fn);",
    'beforeAll(() => {});',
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
    'test.describe.skip(() => {});',
    'test.describe.fixme(() => {});',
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
    ['const a = <div className="bg-[#fff]" />;', 'design token'],
    ["const a = 'text-[oklch(0.7_0.1_200)]';", 'design token'],
    ["const style = { 'backgroundColor': '#000' };", 'design token'],
    ["const theme = { line_color: '#abc', BORDER_COLOR: '#abcdef', chartBG: '#00000080' };", 'design token'],
    ["const style = { backgroundImage: 'linear-gradient(#ffffff, #000000)' };", 'design token'],
    ["const border = '1px solid rgb(0 0 0)';", 'design token'],
    ['const a = `hsl(${h} 50% 50%)`;', 'design token'],
    ["ctx.fillStyle = '#000';", 'design token'],
    ...['hsl(var(--hue) 70% 50%)', 'rgb(var(--r), 0, 0)', 'lab(var(--l) 20 30)', 'hsl(calc(10 + 5) var(--s) var(--l))'].map(
      (color): [string, string] => [`const a = '${color}';`, 'design token'],
    ),
    ...['rgb(0 0 0)', 'rgba(0, 0, 0, 0.5)', 'hsl(0 0% 0%)', 'hsla(0, 0%, 0%, 0.5)', 'hwb(0 0% 0%)', 'lab(50% 0 0)', 'lch(50% 0 0)', 'oklab(0.5 0 0)', 'oklch(0.5 0 0)', 'color(srgb 0 0 0)', 'RGB(0 0 0)'].map(
      (color): [string, string] => [`const a = '${color}';`, 'design token'],
    ),
    ['const a = <table />;', 'DataTable'],
    ['const a = <tr><td>x</td></tr>;', 'DataTable'],
    ["const a = React.createElement('table');", 'DataTable'],
    ["const a = document.createElement('td');", 'DataTable'],
    ["const a = createElement('TABLE');", 'DataTable'],
    ['const a = createElement(`table`);', 'DataTable'],
    ["el.className = 'p-2';", 'Tailwind lint'],
    ["el.className = on ? 'p-2' : '';", 'Tailwind lint'],
    ['el.className = `p-2 ${extra}`;', 'Tailwind lint'],
    ["const m = { className: 'p-2' };", 'Tailwind lint'],
    ["const a = <div {...{ className: 'p-2' }} />;", 'Tailwind lint'],
    ["function rowClassName() { return 'p-2'; }", 'Tailwind lint'],
    ["const rowClassName = useCallback(() => 'p-2', []);", 'Tailwind lint'],
    ["const dotClass = useMemo(() => (on ? 'p-2' : 'p-1'), [on]);", 'Tailwind lint'],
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
    "const a = <div className=\"bg-card [color:var(--x)]\" style={{ background: 'var(--chart-bg)' }} />;",
    "const a = 'color-mix(in oklab, var(--chart-cpu) 40%, transparent)';",
    "const a = 'bg-[color-mix(in_srgb,var(--success)_15%,transparent)]';",
    'const a = <rect fill="url(#fade)" />;',
    "const a = 'var(--chart-cpu)';",
    "const a = '&#123;';",
    'const a = <Table><TableRow /></Table>;',
    'const a = <div role="table" />;',
    "const a = document.createElement('textarea');",
    'const a = createElement(`t${able}`);',
    "const a = 'hsl(var(--primary) / 0.5)';",
    "const a = 'rgb(var(--x) / 50%)';",
    "const a = 'Pick a color(s)';",
    "const a = 'hsl(var(--h) calc(var(--s) * 1%) var(--l))';",
    "const a = 'oklch(from var(--primary) l c h)';",
    'const a = <a href="#add" />;',
    "el.className = cn('p-2', on && 'p-1');",
    'el.className = DOT_CLASS[state];',
    "el.title = 'Start';",
    "const DOT_CLASS = { idle: 'p-2', className: 'p-1' };",
    "const rowClass = (on: boolean) => (on ? 'p-2' : 'p-1');",
    "const a = <Gate wrapper={{ className: 'p-2' }} />;",
    "const dotClass = useMemo(() => cn('p-2', on && 'p-1'), [on]);",
    "function label() { return 'Start'; }",
  ])('stays quiet on %s', (code) => {
    expect(fired(APP_RESTRICTIONS, code)).toEqual([]);
  });
});

describe('tailwind classes', () => {
  const TAILWIND_RULE = 'better-tailwindcss/no-unknown-classes';
  const appFiles = LINTED.flatMap((file, index) => (/^src\/.*\.tsx?$/.test(file) && !file.includes('/__tests__/') ? [index] : []));
  const ruleOf = (index: number) => (configs[index] as { rules?: Record<string, unknown[]> }).rules?.[TAILWIND_RULE]?.[0];
  const settings = (configs[appFiles[0]] as { settings?: Record<string, unknown> }).settings;

  function unknownClasses(code: string): string[] {
    return linter
      .verify(
        code,
        [
          {
            files: ['**/*.tsx'],
            languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
            plugins: { 'better-tailwindcss': betterTailwind },
            settings,
            rules: { [TAILWIND_RULE]: 'error' },
          },
        ],
        { filename: join(root, 'src', 'sample.tsx') },
      )
      .map((message) => message.message);
  }

  test('the rule is on for every app source file', () => {
    expect(appFiles.length).toBeGreaterThan(300);
    expect(appFiles.filter((index) => ruleOf(index) !== 2).map((index) => LINTED[index])).toEqual([]);
  });

  test.each(['text-white', 'bg-black/50', 'bg-green-500', 'bg-sucess'])('fails %s, which the theme does not define', (className) => {
    expect(unknownClasses(`const a = <div className="p-2 ${className}" />;`)).toEqual([`Unknown class detected: ${className}`]);
  });

  test.each([
    "const a = <div className={cn('p-2', on && 'bg-green-500')} />;",
    "const DOT_CLASS = { idle: 'p-2 bg-green-500' };",
    "const rowClassName = (row: Row) => (row.old ? 'p-2 bg-green-500' : '');",
    "const barClasses = on ? { bar: 'p-2 bg-green-500' } : { bar: 'p-2' };",
    "const a = <Gate wrapper={{ label: 'x', className: 'p-2 bg-green-500' }} />;",
    "const a = <Row innerClassName='p-2 bg-green-500' />;",
    "dot.classList.add('p-2', 'bg-green-500');",
  ])('reads the class string in %s', (code) => {
    expect(unknownClasses(code)).toEqual(['Unknown class detected: bg-green-500']);
  });

  test.each([
    'const a = <div className="text-success bg-scrim/50 bg-indicator-active bg-transparent text-current text-inherit themed-scrollbar hover:bg-primary/10" />;',
    "const TOPICS = new Map([['inventory', { class: 'control' }]]);",
    "const label = 'Start container';",
  ])('passes %s', (code) => {
    expect(unknownClasses(code)).toEqual([]);
  });
});
