import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { load, YAML11_SCHEMA } from 'js-yaml';
import { Lexer, marked, type Token } from 'marked';
import { generateAgentStackCompose } from '@/lib/templates/agent-stack-compose';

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

const STARTS_BUN_WITH_DOT_ENV =
  /(?:[[(]\s*process\.execPath|\b(?:spawn(?:Sync)?|execFile(?:Sync)?)\(\s*\[?\s*['"]bun['"]|\bcmd:\s*\[\s*['"]bun['"])\s*,(?!\s*\[?\s*['"]--no-env-file['"])/;

function testsStartingBunWithDotEnv(files: string[], source: (path: string) => string): string[] {
  return files.filter((path) => BUN_TEST_FILE.test(path) && STARTS_BUN_WITH_DOT_ENV.test(source(path)));
}

const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const KEPT_FOLDERS = new Set(['__tests__', '__snapshots__']);

// Each dot-separated part before the extension is judged on its own, so zfs.functions.ts and sample-2.3.3.txt pass.
function nameParts(file: string): string[] {
  if (file === 'README.md') return [];
  const parts = file.replace(/^\./, '').split('.');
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
const inScope = (path: string) => PATH_TOKEN.test(path) && TOP_FOLDERS.has(path.split('/')[0]);

function decoded(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

// A leaf's text is HTML-escaped (&amp;), its raw is not.
function plainText(tokens: Token[]): string {
  return tokens.map((token) => ('tokens' in token && token.tokens ? plainText(token.tokens) : token.type === 'html' ? '' : token.raw)).join('');
}

function markdown(text: string) {
  const tokens = Lexer.lex(text);
  const all: Token[] = [];
  void marked.walkTokens(tokens, (token) => {
    all.push(token);
  });
  const of = <T extends Token['type']>(type: T) => all.filter((token): token is Extract<Token, { type: T }> => token.type === type);
  // A footnote ([^1]: text) parses as a link definition.
  const definitions = Object.entries(tokens.links).flatMap(([label, { href }]) => (label.startsWith('^') ? [] : [href]));
  return {
    targets: [...of('link'), ...of('image')].map(({ href }) => href).concat(definitions),
    codeSpans: of('codespan').map(({ text }) => text),
    headings: of('heading').map(({ tokens }) => plainText(tokens)),
    yamlBlocks: of('code').flatMap(({ lang, text }) => (lang === 'yaml' || lang === 'yml' ? [text] : [])),
  };
}

function localLinks(doc: string, targets: string[]): { path: string; fragment: string; target: string }[] {
  return targets
    .filter((target) => !/^[a-z][a-z0-9+.-]*:/i.test(target))
    .map((target) => {
      const raw = target.split(/[?#]/)[0];
      const file = decoded(raw) ?? raw;
      return {
        target,
        fragment: /#(.*)$/.exec(target)?.[1] ?? '',
        path: file === '' ? doc : file.startsWith('/') ? file.slice(1) : posix.normalize(posix.join(posix.dirname(doc), file)),
      };
    });
}

// GitHub's heading ids: link text kept, punctuation dropped, spaces to hyphens, repeats numbered from -1.
function headingIds(text: string): Set<string> {
  const seen = new Map<string, number>();
  return new Set(
    markdown(text).headings.map((heading) => {
      const id = heading
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
        .replace(/\s/g, '-');
      const count = seen.get(id) ?? 0;
      seen.set(id, count + 1);
      return count === 0 ? id : `${id}-${count}`;
    }),
  );
}

function brokenDocReferences(docs: string[], source: (path: string) => string, tracked: Set<string>): string[] {
  return docs.flatMap((doc) => {
    const { targets, codeSpans } = markdown(source(doc));
    const links = localLinks(doc, targets);
    const quoted = [...codeSpans.filter(inScope), ...links.map(({ path }) => path).filter((path) => path !== doc)];
    const missingPaths = [...new Set(quoted)].filter((path) => !tracked.has(path.replace(/\/$/, ''))).map((path) => `${doc}: ${path}`);
    const missingHeadings = links
      .filter(({ path, fragment }) => fragment !== '' && path.endsWith('.md') && tracked.has(path))
      .filter(({ path, fragment }) => !headingIds(source(path)).has(decoded(fragment) ?? ''))
      .map(({ target }) => `${doc}: ${target}`);
    return [...missingPaths, ...missingHeadings];
  });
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

describe('Bun processes started by tests', () => {
  test('none of them loads the .env of the checkout', () => {
    expect(
      testsStartingBunWithDotEnv(ON_DISK, read),
      "Bun loads .env by itself, so the process could change the developer's database. Pass '--no-env-file' as the first argument, and an env with only what the process needs",
    ).toEqual([]);
  });

  test('names a test that starts Bun without the flag', () => {
    // Filled in below, because written out they would make this file fail the test above.
    const [execPath, byName] = ['process.execPath', "'bun'"];
    const sources: Record<string, string> = {
      'scripts/__tests__/exec-path.test.ts': `Bun.spawnSync([${execPath}, script], { env });`,
      'scripts/__tests__/by-name.test.ts': `spawn([${byName}, 'test']);`,
      'scripts/__tests__/node-style.test.ts': `spawnSync(${execPath}, [script]);`,
      'scripts/__tests__/node-style-by-name.test.ts': `spawnSync(${byName}, [script]);`,
      'scripts/__tests__/cmd-option.test.ts': `Bun.spawn({ cmd: [${byName}, script] });`,
      'scripts/__tests__/node-style-with-flag.test.ts': `spawnSync(${execPath}, ['--no-env-file', script], { env });`,
      'scripts/__tests__/with-flag.test.ts': `Bun.spawn([${execPath}, '--no-env-file', script], { env });`,
      'scripts/__tests__/not-started.test.ts': "expect(cmd).toEqual(['bun', 'src/handover.ts']);",
    };
    expect(testsStartingBunWithDotEnv(Object.keys(sources), (path) => sources[path])).toEqual([
      'scripts/__tests__/exec-path.test.ts',
      'scripts/__tests__/by-name.test.ts',
      'scripts/__tests__/node-style.test.ts',
      'scripts/__tests__/node-style-by-name.test.ts',
      'scripts/__tests__/cmd-option.test.ts',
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
        'src/lib/zfs/__tests__/fixtures/.gitkeep',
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
  test('every linked path and every quoted path under a top-level folder is tracked, and every linked heading exists', () => {
    expect(DOCS).toContain('AGENTS.md');
    expect(DOCS).toContain('docs/architecture.md');
    expect(brokenDocReferences(DOCS, read, TRACKED_PATHS), 'Fix or remove these paths and links, or git add a new file').toEqual([]);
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
      'Outside the top-level folders: [folder](../nopedir/), [escape](../../outside.md).',
      '',
      '[ref]: ../scripts/ref-gone.ts',
      '',
      "Titles and brackets: [t](gone-title.md 'title'), [p](gone-paren.md (title)), [s](<gone space.md>), [e](../server/routes%2Fapi/mux.ts).",
      'Not links: `[c](in-code.md)` and a footnote.',
      '',
      '[^1]: See',
    ].join('\n');
    const tracked = new Set(['server', 'server/routes', 'server/routes/api', 'server/routes/api/mux.ts', 'docs']);
    expect(brokenDocReferences(['docs/guide.md'], () => text, tracked)).toEqual([
      'docs/guide.md: src/lib/gone.ts',
      'docs/guide.md: .github/workflows/missing.yml',
      'docs/guide.md: src/local-only.ts',
      'docs/guide.md: scripts/gone.ts',
      'docs/guide.md: LICENSE',
      'docs/guide.md: nopedir/',
      'docs/guide.md: ../outside.md',
      'docs/guide.md: docs/gone-title.md',
      'docs/guide.md: docs/gone-paren.md',
      'docs/guide.md: docs/gone space.md',
      'docs/guide.md: scripts/ref-gone.ts',
    ]);
  });

  test('names a link to a heading that does not exist, in another doc or the same one', () => {
    const sources: Record<string, string> = {
      'docs/guide.md': [
        '# Guide',
        '## Set up `bun` (once)',
        '## Set up `bun` (once)',
        'Setext heading',
        '--------------',
        '```md',
        '## Fenced heading',
        '```',
        'Same file: [ok](#set-up-bun-once), [repeat](#set-up-bun-once-1), [gone](#setup), [fenced](#fenced-heading), [setext](#setext-heading).',
        'Other file: [ok](../README.md#quick-start), [gone](../README.md#no-such-heading), [code](../src/a.ts#L2), [bad](../README.md#100%).',
      ].join('\n'),
      'README.md': '# Project\n\n## Quick start\n',
    };
    const tracked = new Set(['docs', 'docs/guide.md', 'README.md', 'src', 'src/a.ts']);
    expect(brokenDocReferences(['docs/guide.md'], (path) => sources[path], tracked)).toEqual([
      'docs/guide.md: #setup',
      'docs/guide.md: #fenced-heading',
      'docs/guide.md: ../README.md#no-such-heading',
      'docs/guide.md: ../README.md#100%',
    ]);
  });
});

describe('log size of our containers', () => {
  type Service = { image?: string; build?: unknown; logging?: { driver?: string } };
  const servicesOf = (text: string) => (load(text, { schema: YAML11_SCHEMA }) as { services?: Record<string, Service> }).services ?? {};

  // An example with neither image nor build only adds settings to a service of another file.
  const servicesWithoutLimit = (composeFiles: [string, string][]) =>
    composeFiles.flatMap(([name, text]) =>
      Object.entries(servicesOf(text))
        .filter(([, { image, build, logging }]) => (image ?? build) !== undefined && logging?.driver !== 'local')
        .map(([service]) => `${name}: ${service}`),
    );

  const CLOUD_OVERLAY = 'scripts/cloud/docker-compose.cloud.yml';
  const tracked = ON_DISK.filter((path) => /(^|\/)docker-compose[^/]*\.yml$/.test(path) && path !== CLOUD_OVERLAY);
  const inGuides = ON_DISK.filter((path) => path.startsWith('self-hosting/') && path.endsWith('.md')).flatMap((path) =>
    markdown(read(path)).yamlBlocks.map((text): [string, string] => [path, text]),
  );

  test('every service in our compose files and guides uses the log driver that deletes old lines', () => {
    const agentStack = generateAgentStackCompose({ hostName: 'host', agentTrustedPubkey: '{}', agentImage: 'agent', capabilities: { docker: true } });

    expect(tracked.length).toBeGreaterThan(0);
    expect(inGuides.length).toBeGreaterThan(0);
    expect(servicesWithoutLimit([...tracked.map((path): [string, string] => [path, read(path)]), ...inGuides, ['Add Docker host', agentStack]])).toEqual([]);
  });

  test('the cloud overlay adds no service of its own', () => {
    const local = servicesOf(read('docker-compose.local.yml'));
    expect(Object.keys(servicesOf(read(CLOUD_OVERLAY))).filter((service) => !(service in local))).toEqual([]);
  });

  test('names a service without the log driver', () => {
    const text = 'services:\n  web: { image: x, logging: { driver: local } }\n  db: { image: x }\n  old: { build: ., logging: { driver: json-file } }\n  changed: { environment: {} }';
    expect(servicesWithoutLimit([['a.yml', text]])).toEqual(['a.yml: db', 'a.yml: old']);
  });
});
