import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { ESLint } from 'eslint';

const root = join(import.meta.dir, '..', '..');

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

const files = Bun.spawnSync(['git', 'ls-files', '*.ts', '*.tsx', '*.mts', '*.cts', ':!src/routeTree.gen.ts'], { cwd: root }).stdout.toString().trim().split('\n');

// Reading the configs inside the test passes its 2000ms limit on a busy machine.
const eslint = new ESLint({ cwd: root });
const configs = await Promise.all(files.map((file) => eslint.calculateConfigForFile(join(root, file))));

test('every strict rule is an error in every tracked TypeScript file', () => {
  const notErrors = files.flatMap((file, index) =>
    STRICT_RULES.filter((rule) => configs[index]?.rules?.[`@typescript-eslint/${rule}`]?.[0] !== 2).map((rule) => `${file}: ${rule}`),
  );
  expect(notErrors).toEqual([]);
});

test('an unchecked cast is an error in the production code of the app and the agent', () => {
  const production = files.filter((file) => /^(src|server|agent\/src)\//.test(file) && !/\/__tests__\/|^(src|agent\/src)\/lib\/test\//.test(file));
  expect(production).toContain('src/lib/clients/agent-client.ts');
  expect(production.filter((file) => configs[files.indexOf(file)]?.rules?.['@typescript-eslint/no-unsafe-type-assertion']?.[0] !== 2)).toEqual([]);
});
