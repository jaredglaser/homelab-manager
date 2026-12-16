import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

const root = join(import.meta.dir, '..', '..');
const TRACKED = Bun.spawnSync(['git', 'ls-files'], { cwd: root }).stdout.toString().trim().split('\n');
const ON_DISK = TRACKED.filter((path) => existsSync(join(root, path)));
const read = (path: string) => readFileSync(join(root, path), 'utf-8');

const BUN_TEST_FILE = /[._](?:test|spec)\.[cm]?[jt]sx?$/;
const IMPORTS_BUN_TEST = /\bfrom\s*['"]bun:test['"]/;

function misplacedTests(files: string[], source: (path: string) => string): string[] {
  return files
    .filter((path) => BUN_TEST_FILE.test(path))
    .flatMap((path) => [
      ...(path.split('/').includes('__tests__') ? [] : [`${path} is not in a __tests__ folder`]),
      ...(IMPORTS_BUN_TEST.test(source(path)) ? [] : [`${path} does not import bun:test`]),
    ]);
}

const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const KEPT_FOLDERS = new Set(['__tests__', '__snapshots__']);

// Each dot-separated part before the extension is judged on its own, so zfs.functions.ts and sample-2.3.3.txt pass.
function nameParts(file: string): string[] {
  if (file === 'README.md') return [];
  const parts = file.split('.');
  return parts.length === 1 ? parts : parts.slice(0, -1);
}

function nonKebabSrcLib(files: string[]): string[] {
  return files
    .filter((path) => path.startsWith('src/lib/'))
    .filter((path) => {
      const segments = path.split('/').slice(2);
      const folders = segments.slice(0, -1).filter((folder) => !KEPT_FOLDERS.has(folder));
      return ![...folders, ...nameParts(segments[segments.length - 1])].every((part) => KEBAB.test(part));
    });
}

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides', 'resolutions'];
const EXACT_VERSION = /^(?:npm:(?:@[^/@]+\/)?[^/@]+@)?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function rangedDependencies(manifests: Record<string, Record<string, unknown>>): string[] {
  return Object.entries(manifests).flatMap(([path, manifest]) =>
    DEPENDENCY_FIELDS.flatMap((field) =>
      Object.entries((manifest[field] ?? {}) as Record<string, unknown>)
        .filter(([, version]) => typeof version !== 'string' || !EXACT_VERSION.test(version))
        .map(([name, version]) => `${path} ${field} ${name}: ${JSON.stringify(version)}`),
    ),
  );
}

const TOP_FOLDERS = new Set(TRACKED.filter((path) => path.includes('/')).map((path) => path.split('/')[0]));
const TRACKED_PATHS = new Set(TRACKED.flatMap((path) => path.split('/').map((_, index, parts) => parts.slice(0, index + 1).join('/'))));
// A whole path with no spaces, globs or placeholders, so `bun src/handover.ts` and `src/**/*.ts` stay out.
const PATH_TOKEN = /^[\w.$@-]+(?:\/[\w.$@-]+)+\/?$/;
const FENCE = /^\s*(?:```|~~~)/;
const LINK_TARGET = /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;

const inScope = (path: string) => PATH_TOKEN.test(path) && TOP_FOLDERS.has(path.split('/')[0]);

function quotedPaths(doc: string, text: string): string[] {
  let inFence = false;
  const prose = text
    .split('\n')
    .filter((line) => {
      if (FENCE.test(line)) inFence = !inFence;
      return !inFence && !FENCE.test(line);
    })
    .join('\n');
  const spans = [...prose.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]);
  const links = [...prose.matchAll(LINK_TARGET)]
    .map((match) => match[1].split(/[?#]/)[0])
    .filter((target) => target !== '' && !/^[a-z][a-z0-9+.-]*:/i.test(target))
    .map((target) => (target.startsWith('/') ? target.slice(1) : posix.normalize(posix.join(posix.dirname(doc), target))))
    .filter((target) => !target.startsWith('..'));
  return [...spans.filter(inScope), ...links.filter((target) => inScope(target) || !target.includes('/'))];
}

function missingDocPaths(docs: string[], source: (path: string) => string, tracked: Set<string>): string[] {
  return docs.flatMap((doc) =>
    [...new Set(quotedPaths(doc, source(doc)))].filter((path) => !tracked.has(path.replace(/\/$/, ''))).map((path) => `${doc}: ${path}`),
  );
}

// CHANGELOG.md quotes paths as they were at each release.
const DOCS = ON_DISK.filter((path) => path.endsWith('.md') && path !== 'CHANGELOG.md');

describe('test layout', () => {
  test('every test file is in a __tests__ folder and imports bun:test', () => {
    expect(TRACKED.filter((path) => BUN_TEST_FILE.test(path)).length).toBeGreaterThan(300);
    expect(misplacedTests(ON_DISK, read), 'Move the test into a __tests__ folder beside its source and import from bun:test (AGENTS.md#test-layout)').toEqual([]);
  });

  test('names a misplaced test and one without bun:test', () => {
    const sources: Record<string, string> = {
      'src/lib/foo.test.ts': "import { test } from 'bun:test';",
      'src/lib/__tests__/bar.test.tsx': "import { test } from 'vitest';",
      'src/lib/__tests__/baz.test.ts': 'import { test } from "bun:test";',
      'e2e/smoke.e2e.ts': "import { test } from '@playwright/test';",
    };
    expect(misplacedTests(Object.keys(sources), (path) => sources[path])).toEqual([
      'src/lib/foo.test.ts is not in a __tests__ folder',
      'src/lib/__tests__/bar.test.tsx does not import bun:test',
    ]);
  });
});

describe('src/lib file names', () => {
  test('every file and folder under src/lib is kebab-case', () => {
    expect(TRACKED.filter((path) => path.startsWith('src/lib/')).length).toBeGreaterThan(300);
    expect(nonKebabSrcLib(TRACKED), 'Rename these to kebab-case, such as agent-http.ts').toEqual([]);
  });

  test('names a file or folder that is not kebab-case', () => {
    expect(
      nonKebabSrcLib([
        'src/lib/agentHttp.ts',
        'src/lib/Mux/protocol.ts',
        'src/lib/mux/__tests__/mux_connection.test.ts',
        'src/lib/mock/functions/zfs.functions.ts',
        'src/lib/templates/__tests__/__snapshots__/agent-stack-compose.test.ts.snap',
        'src/lib/zfs/__tests__/fixtures/zpool-influxdb-2.3.3-sample1.txt',
        'src/lib/zfs/__tests__/fixtures/README.md',
        'src/lib/clients/__tests__/fixtures/Agent_Cert.pem',
        'src/lib/Bad_Folder/README.md',
        'src/lib/zfs/fixtures/Makefile',
        'src/lib/zfs/fixtures/dockerfile',
        'src/components/DataTable.tsx',
      ]),
    ).toEqual([
      'src/lib/agentHttp.ts',
      'src/lib/Mux/protocol.ts',
      'src/lib/mux/__tests__/mux_connection.test.ts',
      'src/lib/clients/__tests__/fixtures/Agent_Cert.pem',
      'src/lib/Bad_Folder/README.md',
      'src/lib/zfs/fixtures/Makefile',
    ]);
  });
});

describe('exact dependency versions', () => {
  test('both packages pin every dependency to an exact version', () => {
    const manifests = Object.fromEntries(
      ['package.json', 'agent/package.json'].map((path) => [path, JSON.parse(read(path)) as Record<string, unknown>]),
    );
    expect(rangedDependencies(manifests), 'Pin these to an exact version').toEqual([]);
  });

  test('bun add writes exact versions in both packages', () => {
    for (const path of ['bunfig.toml', 'agent/bunfig.toml']) {
      expect((Bun.TOML.parse(read(path)) as { install?: { exact?: unknown } }).install?.exact, path).toBe(true);
    }
  });

  test('names a dependency with a range', () => {
    expect(
      rangedDependencies({
        'package.json': {
          dependencies: { a: '1.2.3', b: '^1.2.3', c: 'npm:@scope/c@2.0.0-rc.1' },
          devDependencies: { d: '~0.1.0', e: 'latest', f: 'npm:f@^1.0.0' },
          overrides: { g: '>=1' },
        },
      }),
    ).toEqual([
      'package.json dependencies b: "^1.2.3"',
      'package.json devDependencies d: "~0.1.0"',
      'package.json devDependencies e: "latest"',
      'package.json devDependencies f: "npm:f@^1.0.0"',
      'package.json overrides g: ">=1"',
    ]);
  });
});

describe('paths quoted in the docs', () => {
  test('every quoted or linked path under a top-level folder is tracked', () => {
    expect(DOCS).toContain('AGENTS.md');
    expect(DOCS).toContain('docs/architecture.md');
    expect(missingDocPaths(DOCS, read, TRACKED_PATHS), 'Fix or remove these paths').toEqual([]);
  });

  test('names the doc and a missing path, and skips paths that are not repo paths by their shape', () => {
    const text = [
      'See `src/lib/gone.ts`, `server/routes/api/mux.ts`, `docs/` and `.github/workflows/missing.yml`.',
      'Skipped: `data/dev-agent-pubkey.json`, `$HOME/.config/x`, `handlers/ws.ts`, `bun src/handover.ts`, `src/**/*.ts`, `src/lib/<name>.ts`.',
      'Links: [ok](../server/routes/api/mux.ts?plain=1#L2), [gone](../scripts/gone.ts#L3), [root](/LICENSE), [web](https://x.dev/src/a.ts), [anchor](#setup).',
      '  ```bash',
      '  bun scripts/my-new-script.ts',
      '  `src/in-an-indented-fence.ts`',
      '  ```',
      '`src/local-only.ts` is gitignored.',
    ].join('\n');
    const tracked = new Set(['server', 'server/routes', 'server/routes/api', 'server/routes/api/mux.ts', 'docs']);
    expect(missingDocPaths(['docs/guide.md'], () => text, tracked)).toEqual([
      'docs/guide.md: src/lib/gone.ts',
      'docs/guide.md: .github/workflows/missing.yml',
      'docs/guide.md: src/local-only.ts',
      'docs/guide.md: scripts/gone.ts',
      'docs/guide.md: LICENSE',
    ]);
  });
});
