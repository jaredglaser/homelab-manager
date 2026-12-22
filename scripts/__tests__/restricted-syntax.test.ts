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
const { SOURCE_RESTRICTIONS, REPO_RESTRICTIONS, APP_RESTRICTIONS, TEST_FILE_RESTRICTIONS, E2E_RESTRICTIONS } = (await import(
  join(root, 'eslint.config.mjs')
)) as unknown as Record<'SOURCE_RESTRICTIONS' | 'REPO_RESTRICTIONS' | 'APP_RESTRICTIONS' | 'TEST_FILE_RESTRICTIONS' | 'E2E_RESTRICTIONS', Restriction[]>;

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

// The files each lifted selector may be missing from, by the start of its message.
const LIFTED_IN: [message: string, files: RegExp][] = [
  ['Do not open a raw WebSocket', /^(?:src\/lib\/(?:mux\/mux-connection|clients\/agent-http)\.ts|src\/hooks\/useContainerTerminal\.ts|server\/routes\/api\/docker-exec\/.*)$/],
  ['Hand-rolled mux frame', /^(?:src\/lib\/(?:mux|mock|test)\/.*|server\/routes\/api\/mux\.ts)$/],
  ['Mux keepalive and reconnect', /^src\/lib\/(?:mux\/(?!mux-connection\.ts)|mock\/|test\/)/],
  ['Use the shared queryClient', /^src\/lib\/(?:query-client\.ts$|test\/)/],
  ['Only src/client.tsx starts the mock layer', /^src\/(?:client\.tsx$|lib\/(?:mock|test)\/)/],
  ['Use a design token', /^src\/hooks\/useLightPaletteEffect\.ts$/],
  ['Use the shared DataTable', /^src\/components\/ui\/table\.tsx$/],
];

const sharedFor = (file: string) => {
  if (file.includes('/__tests__/')) return TEST_FILE_RESTRICTIONS;
  if (file.startsWith('e2e/')) return [...SOURCE_RESTRICTIONS, ...E2E_RESTRICTIONS];
  if (/^(?:src|server)\//.test(file)) return [...SOURCE_RESTRICTIONS, ...APP_RESTRICTIONS];
  if (file.startsWith('agent/src/')) return REPO_RESTRICTIONS;
  return /^(?:scripts\/.*|(?:vite|playwright)\.config)\.ts$/.test(file) ? [...SOURCE_RESTRICTIONS, ...REPO_RESTRICTIONS] : [];
};

// A later config block replaces the rule's options for its files, so it can drop a shared selector.
test('every linted file has its shared selectors, except in the files LIFTED_IN names', () => {
  const lost = LINTED.flatMap((file, index) => {
    const [severity, ...options] = (configs[index] as { rules?: Record<string, unknown[]> }).rules?.['no-restricted-syntax'] ?? [0];
    const applied = severity === 2 ? options.map((option) => (option as Restriction).selector) : [];
    return sharedFor(file)
      .filter(({ selector, message }) => !applied.includes(selector) && !LIFTED_IN.some(([start, files]) => message.startsWith(start) && files.test(file)))
      .map(({ message }) => `${file}: ${message.slice(0, 60)}`);
  });
  for (const file of ['server/routes/api/mux.ts', 'vite.config.ts', 'agent/src/lib/__tests__/tls-enroll.test.ts']) expect(LINTED).toContain(file);
  expect(lost).toEqual([]);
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
    'onTestFinished(() => {}, 5000);',
    "test('a', { timeout: 5000 }, () => {});",
    "test('a', { 'timeout': 5000 }, () => {});",
    'beforeEach(() => {}, { timeout: 5000 });',
    "test('a', SLOW, () => {});",
    "test('a', () => {}, { ...SLOW });",
    "test('a', () => {}, SLOW);",
    "test('a', { ...SLOW }, () => {});",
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
    "test.skipIf(slow)('a', () => {}, { retry: 2 });",
    "test.each(cases)('a %p', body);",
    "test('a', body, { retry: 2 });",
    "test('a', { retry: 2 }, body);",
    "test.each(cases)('a %p', body, { retry: 2 });",
    "await test({ ...form, tokenSecret: '' });",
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
    ['const a = <div className="shadow-[0_8px_32px_rgba(0,0,0,0.1)]" />;', 'design token'],
    ["const a = 'bg-[rgb(0,0,0)]';", 'design token'],
    ...['hsl(var(--primary) / 0.5)', 'rgb(var(--r), var(--g), var(--b))', 'oklch(from var(--primary) l c h)', 'rgb(from var(--x) 255 0 0)'].map(
      (color): [string, string] => [`const a = '${color}';`, 'design token'],
    ),
    ...['rgb(0 0 0)', 'rgba(0, 0, 0, 0.5)', 'hsl(0 0% 0%)', 'hsla(0, 0%, 0%, 0.5)', 'hwb(0 0% 0%)', 'lab(50% 0 0)', 'lch(50% 0 0)', 'oklab(0.5 0 0)', 'oklch(0.5 0 0)', 'color(srgb 0 0 0)', 'bg-[color(srgb_1_0_0)]', 'color(from var(--x) srgb 1 0 0)', 'color(--space 1 0 0)', 'RGB(0 0 0)'].map(
      (color): [string, string] => [`const a = '${color}';`, 'design token'],
    ),
    ['const a = <table />;', 'DataTable'],
    ['const a = <tr><td>x</td></tr>;', 'DataTable'],
    ["const a = React.createElement('table');", 'DataTable'],
    ["const a = document.createElement('td');", 'DataTable'],
    ["const a = createElement('TABLE');", 'DataTable'],
    ['const a = createElement(`table`);', 'DataTable'],
    ...[
      "el.className = 'p-2';",
      "el['className'] += on ? (dim ? 'p-2' : 'p-1') : '';",
      "el.className = ['p-2', dim].join(' ');",
      "el.setAttribute('class', 'p-2');",
      'let dotClass; dotClass = `p-2 ${extra}`;',
      "function Row({ innerClassName = 'p-2' }) {}",
      "function Row({ className: extra = 'p-2' }) {}",
      "function f(dotClass = 'p-2') {}",
      "const m = { className: 'p-2' };",
      "const m = { 'rowClassName': () => 'p-2' };",
      "const a = <div {...{ className: 'p-2' }} />;",
      "const a = <Row render={mergeProps({ className: 'p-2' }, props)} />;",
      "const a = <Row getRowProps={(r) => ({ className: 'p-2' })} />;",
      "const a = <Row items={xs.map((x) => ({ className: 'p-2' }))} />;",
      "const label = cn(['p-2', dim].join(' '));",
      "const a = <div className={on ? ['p-2', dim].join(' ') : ''} />;",
      "const a = <div className={() => { return 'p-2'; }} />;",
      "const a = <div className={cn(['p-2', dim].join(' '))} />;",
      "const a = <div className={(on && 'p-2') || 'p-1'} />;",
      "const a = cn((on ? 'p-2' : undefined) ?? 'p-1');",
      "const a = cn({ a: 'p-2' }[tone] || 'p-1');",
      "const a = <div className={className || (on && 'p-2') || 'p-1'} />;",
      "const a = <p className={cn('p-2', on && 'p-1') || undefined} />;",
      "const a = <p className={(on && cn('p-2', 'p-1')) || undefined} />;",
      "const a = <div>{(on && <p className={cn('p-2', 'p-1')}>x</p>) || icon}</div>;",
      "const a = <p className={cn('p-2') ? 'p-1' : 'p-3'} />;",
      "const same = cn('p-2') === rowClass;",
      "const a = <div>{(on && <Row innerClassName='p-2' />) || icon}</div>;",
      "const a = <Gate wrapper={{ className: ['p-2', dim].join(' ') }} />;",
      "const dotClass = ['p-2', dim].join(' ');",
      "function rowClassName() { return 'p-2'; }",
      "const rowClassName = useCallback(() => 'p-2', []);",
      "const dotClass = useMemo(() => { return on ? (dim ? 'p-2' : 'p-1') : ''; }, [on]);",
    ].map((code): [string, string] => [code, 'Tailwind lint']),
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
    'const a = <a href="#add" />;',
    "const a = <a href={'#add'} />;",
    "el.className = cn('p-2', on && 'p-1');",
    'el.className = DOT_CLASS[state];',
    "el.setAttribute('class', slots?.dotClass);",
    'function Row({ className, innerClassName = INNER_CLASS }) {}',
    'function dotClass(tone: Tone) { return DOT_CLASS[tone]; }',
    'const a = <div className="p-2" />;',
    "const a = <div className={on ? (dim ? 'p-2' : 'p-1') : ''} />;",
    "const a = <span title={names.join(' ')} />;",
    "const a = <div className={className || extra || 'p-1'} />;",
    "const a = icon ?? <p className={cn('p-2')} />;",
    "const a = extra ?? cn('p-2');",
    "const a = cn('p-1', extra || TONE.a);",
    "const a = names.map((name) => <p key={name} className={cn('p-2')}>{name}</p>);",
    "const a = (on && <p className='p-2'><b className={dotClass} /></p>) || icon;",
    "const a = cn(TONE[status ?? 'unknown'] ?? 'p-1');",
    "const a = cn(((name ?? '').length > 0 || open) && 'p-2');",
    "const a = cn(toneFor(kind || 'default') || 'p-1');",
    "const a = cn((state === 'idle' || (on && !dim)) && 'p-2', rowClass?.(row) ?? 'p-1');",
    "el.title = 'Start';",
    "const DOT_CLASS = { idle: 'p-2', className: 'p-1' };",
    "const rowClass = (on: boolean) => (on ? 'p-2' : 'p-1');",
    "const a = <Gate wrapper={{ className: 'p-2' }} />;",
    "const a = <Row options={{ classNames: { row: 'p-2' } }} />;",
    "const a = <Row render={() => <Gate wrapper={{ className: 'p-2' }} />} />;",
    "const rowVariants = cva('p-2', { compoundVariants: [{ className: 'p-1' }] });",
    'function toneClass(k) { const n = xs.filter((i) => { return i === k; }); return cn(n[0]); }',
    'el.className = TONE[t]!;',
    "const m = { rowClassName: (r) => cn('p-1') };",
    "const dotClass = useMemo(() => { return cn('p-1'); }, []);",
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
    "const a = cn('p-2', { ok: 'p-1', bad: 'bg-green-500' }[tone]);",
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
