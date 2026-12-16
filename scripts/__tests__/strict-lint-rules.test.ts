import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';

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

// The same list eslint.config.mjs turns off for files with no type program.
const RULES_NEEDING_TYPES = new Set(Object.keys(tseslint.configs.disableTypeChecked.rules ?? {}));

// Loading the config and linting the samples take about 1.5s alone and over 2s under load, past the 2000ms limit on a test or hook.
const eslint = new ESLint({ cwd: root, ignore: false });
const [samplesResult] = await eslint.lintText(readFileSync(samplesPath, 'utf-8'), { filePath: samplesPath });

describe('strict typescript-eslint rules', () => {
  test('the samples file has one sample for each rule', () => {
    expect([...sampleLines().keys()].sort()).toEqual([...STRICT_RULES].sort());
  });

  test('every rule is an error in every tracked TypeScript file', async () => {
    const configs = await Promise.all(TYPESCRIPT_FILES.map((file) => eslint.calculateConfigForFile(join(root, file))));
    const notErrors = TYPESCRIPT_FILES.flatMap((file, index) => {
      const config = configs[index];
      const parserOptions = config?.languageOptions.parserOptions as { projectService?: unknown } | undefined;
      const typed = parserOptions?.projectService === true;
      return STRICT_RULES.filter((rule) => typed || !RULES_NEEDING_TYPES.has(`@typescript-eslint/${rule}`))
        .filter((rule) => config?.rules?.[`@typescript-eslint/${rule}`]?.[0] !== 2)
        .map((rule) => `${file}: ${rule}`);
    });
    for (const known of ['src/lib/utils/raf-ticker.ts', 'server/routes/api/mux.ts', 'agent/src/index.ts', 'scripts/eslint-rules/modal-busy.d.mts', 'vite.config.ts']) {
      expect(TYPESCRIPT_FILES).toContain(known);
    }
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
