import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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

const TYPESCRIPT_FILES = [
  'src/lib/utils/raf-ticker.ts',
  'src/components/docker/ContainerMetricsChart.tsx',
  'src/lib/utils/__tests__/raf-ticker.test.ts',
  'server/routes/api/mux.ts',
  'agent/src/index.ts',
  'agent/src/lib/__tests__/request-handler.test.ts',
  'scripts/pr-version-impact.ts',
  'e2e/auth.e2e.ts',
  'vite.config.ts',
  'playwright.config.ts',
];

function sampleLines(): Map<string, { start: number; end: number }> {
  const lines = readFileSync(samplesPath, 'utf-8').split('\n');
  const starts = lines.flatMap((line, index) => {
    const rule = /^\/\/ ([a-z-]+)$/.exec(line)?.[1];
    return rule === undefined ? [] : [{ rule, line: index + 1 }];
  });
  return new Map(
    starts.map(({ rule, line }, index) => [rule, { start: line, end: starts[index + 1]?.line ?? lines.length }]),
  );
}

// Loading the config and the samples' type program takes about a second, close to the 2000ms test limit, so it runs once at import.
const eslint = new ESLint({ cwd: root, ignore: false });
const configs = await Promise.all(
  TYPESCRIPT_FILES.map(async (file) => [file, await eslint.calculateConfigForFile(join(root, file))] as const),
);
const [samplesResult] = await eslint.lintText(readFileSync(samplesPath, 'utf-8'), { filePath: samplesPath });

describe('strict typescript-eslint rules', () => {
  test('the samples file has one sample for each rule', () => {
    expect([...sampleLines().keys()].sort()).toEqual([...STRICT_RULES].sort());
  });

  test.each(configs)('every rule is an error in %s', (_file, config) => {
    const notErrors = STRICT_RULES.filter((rule) => config?.rules?.[`@typescript-eslint/${rule}`]?.[0] !== 2);
    expect(notErrors).toEqual([]);
  });

  test('each rule reports its own sample', () => {
    const missed = [...sampleLines()].filter(
      ([rule, { start, end }]) =>
        !samplesResult.messages.some(
          (message) => message.ruleId === `@typescript-eslint/${rule}` && message.line > start && message.line < end,
        ),
    );
    expect(missed.map(([rule]) => rule)).toEqual([]);
  });
});
