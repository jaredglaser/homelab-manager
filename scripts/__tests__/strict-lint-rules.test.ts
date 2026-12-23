import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ESLint } from 'eslint';

const root = join(import.meta.dir, '..', '..');
const samplesPath = join(import.meta.dir, 'fixtures', 'strict-rules', 'samples.ts');

const STRICT_RULES = [
  'no-deprecated',
  'no-generated-empty-object-type',
  'no-mixed-enums',
  'no-non-null-asserted-nullish-coalescing',
  'no-unnecessary-template-expression',
  'prefer-literal-enum-member',
  'prefer-reduce-type-parameter',
  'prefer-return-this-type',
  'related-getter-setter-pairs',
  'unified-signatures',
  'adjacent-overload-signatures',
  'ban-tslint-comment',
  'class-literal-property-style',
  'consistent-type-assertions',
  'no-confusing-non-null-assertion',
  'prefer-find',
  'prefer-function-type',
  'no-unsafe-enum-assignment',
  'no-unnecessary-boolean-literal-compare',
  'no-unnecessary-type-parameters',
  'no-useless-default-assignment',
  'no-unsafe-class-instance-assignment',
  'no-extraneous-class',
  'no-useless-constructor',
  'no-misused-spread',
  'no-invalid-void-type',
  'no-meaningless-void-operator',
  'consistent-generic-constructors',
  'consistent-indexed-object-style',
  'prefer-includes',
  'prefer-for-of',
  'prefer-string-starts-ends-with',
  'prefer-regexp-exec',
  'switch-exhaustiveness-check',
];

const TYPESCRIPT_FILES = Bun.spawnSync(['git', 'ls-files', '*.ts', '*.tsx', '*.mts', '*.cts'], { cwd: root })
  .stdout.toString()
  .trim()
  .split('\n');

const samplesText = readFileSync(samplesPath, 'utf-8');

function sampleLines(): Map<string, { start: number; end: number }> {
  const lines = samplesText.split('\n');
  const starts = lines.flatMap((line, index) => {
    const rule = /^\/\/ ([a-z-]+)$/.exec(line)?.[1];
    return rule === undefined ? [] : [{ rule, line: index + 1 }];
  });
  return new Map(
    starts.map(({ rule, line }, index) => [rule, { start: line, end: starts[index + 1]?.line ?? lines.length }]),
  );
}

const SAMPLE_LINES = sampleLines();

// Loading the config and linting the samples take about 1.5s alone and over 2s under load, past the 2000ms limit on a test or hook.
const eslint = new ESLint({ cwd: root, ignore: false });
const [samplesResult] = await eslint.lintText(samplesText, { filePath: samplesPath });

describe('strict typescript-eslint rules', () => {
  test('the samples file has one sample for each rule', () => {
    expect([...SAMPLE_LINES.keys()].sort()).toEqual([...STRICT_RULES].sort());
  });

  test('only the generated route tree and the samples are ignored', async () => {
    const lintRunEslint = new ESLint({ cwd: root });
    const isIgnored = await Promise.all(TYPESCRIPT_FILES.map((file) => lintRunEslint.isPathIgnored(join(root, file))));
    expect(TYPESCRIPT_FILES.filter((_, index) => isIgnored[index])).toEqual([relative(root, samplesPath), 'src/routeTree.gen.ts']);
  });

  test('every rule is an error in every tracked TypeScript file', async () => {
    const configs = await Promise.all(TYPESCRIPT_FILES.map((file) => eslint.calculateConfigForFile(join(root, file))));
    const notErrors = TYPESCRIPT_FILES.flatMap((file, index) =>
      STRICT_RULES.filter((rule) => configs[index]?.rules?.[`@typescript-eslint/${rule}`]?.[0] !== 2).map((rule) => `${file}: ${rule}`),
    );
    for (const known of ['src/lib/utils/raf-ticker.ts', 'server/routes/api/mux.ts', 'agent/src/index.ts', 'scripts/eslint-rules/modal-busy.d.mts', 'vite.config.ts']) {
      expect(TYPESCRIPT_FILES).toContain(known);
    }
    expect(notErrors).toEqual([]);
  });

  test('an unchecked cast is an error in the production code of the app and the agent', async () => {
    const production = TYPESCRIPT_FILES.filter((file) => /^(src|server|agent\/src)\//.test(file) && !/\/__tests__\/|^(src|agent\/src)\/lib\/test\/|^src\/routeTree/.test(file));
    const configs = await Promise.all(production.map((file) => eslint.calculateConfigForFile(join(root, file))));
    expect(production).toContain('src/lib/clients/agent-client.ts');
    expect(production.filter((_, index) => configs[index]?.rules?.['@typescript-eslint/no-unsafe-type-assertion']?.[0] !== 2)).toEqual([]);
  });

  test('each rule reports its own sample', () => {
    const missed = [...SAMPLE_LINES].filter(
      ([rule, { start, end }]) =>
        !samplesResult.messages.some(
          (message) => message.ruleId === `@typescript-eslint/${rule}` && message.line > start && message.line < end,
        ),
    );
    expect(missed.map(([rule]) => rule)).toEqual([]);
  });
});
