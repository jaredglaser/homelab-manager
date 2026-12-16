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

// Loading eslint.config.mjs takes about 1s alone and up to 2.4s beside the parallel suite, past the 2000ms limit on a test or hook.
const eslint = new ESLint({ cwd: root, ignore: false });
await eslint.calculateConfigForFile(samplesPath);

describe('strict typescript-eslint rules', () => {

  test('the samples file has one sample for each rule', () => {
    expect([...sampleLines().keys()].sort()).toEqual([...STRICT_RULES].sort());
  });

  test('every rule is an error in every tracked TypeScript file', async () => {
    const configs = await Promise.all(TYPESCRIPT_FILES.map((file) => eslint.calculateConfigForFile(join(root, file))));
    const notErrors = TYPESCRIPT_FILES.flatMap((file, index) =>
      STRICT_RULES.filter((rule) => configs[index]?.rules?.[`@typescript-eslint/${rule}`]?.[0] !== 2).map(
        (rule) => `${file}: ${rule}`,
      ),
    );
    expect(TYPESCRIPT_FILES.length).toBeGreaterThan(900);
    expect(notErrors).toEqual([]);
  });

  test('each rule reports its own sample', async () => {
    const [result] = await eslint.lintText(readFileSync(samplesPath, 'utf-8'), { filePath: samplesPath });
    const missed = [...sampleLines()].filter(
      ([rule, { start, end }]) =>
        !result.messages.some(
          (message) => message.ruleId === `@typescript-eslint/${rule}` && message.line > start && message.line < end,
        ),
    );
    expect(missed.map(([rule]) => rule)).toEqual([]);
  });
});
