import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const root = join(import.meta.dir, '..', '..');
const example = readFileSync(join(root, '.env.example'), 'utf-8');

const namesIn = (path: string, pattern: RegExp) => [...readFileSync(join(root, path), 'utf-8').matchAll(pattern)].map(([, name]) => name);

const setByOurCode = new Set([
  ...namesIn('agent/Dockerfile', /^ENV ([A-Z0-9_]+)=\$\{\1\}$/gm),
  ...namesIn('agent/src/lib/self-update.ts', /`(HLM_UPDATE_[A-Z0-9_]+)=\$\{/g),
]);

const internalList: Record<string, string> = {
  AUTH_ENABLED: 'removed, read only so startup can refuse it',
  TMPDIR: 'set by the operating system',
};

interface EnvRead {
  name: string;
  path: string;
}

function envReads(path: string, text: string): EnvRead[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  // Vite replaces import.meta.env when it builds the app, so no setting on a running install reaches it.
  const isEnv = (node?: ts.Node) => node !== undefined && /(?:^|(?<!^import\.meta)\.)env$/.test(node.getText(source));
  const reads: EnvRead[] = [];
  const add = (key: ts.Node) => {
    if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && /^[A-Z][A-Z0-9_]*$/.test(key.text)) reads.push({ name: key.text, path });
  };
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node) && isEnv(node.expression)) add(node.name);
    if (ts.isElementAccessExpression(node) && isEnv(node.expression) && ts.isStringLiteralLike(node.argumentExpression)) add(node.argumentExpression);
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && isEnv(node.initializer)) {
      for (const element of node.name.elements) add(element.propertyName ?? element.name);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return reads;
}

function missingLines(reads: EnvRead[], envExample: string): string[] {
  return reads
    .filter(({ name }) => !setByOurCode.has(name) && !(name in internalList) && !new RegExp(`^(?:# ?)?${name}=`, 'm').test(envExample))
    .map(
      ({ name, path }) =>
        `${name} is read in ${path} but has no line in .env.example. Add a commented line with its default there, or, if no operator ever sets it, add it to the internal list in this test with the reason.`,
    );
}

const productionReads = ['src', 'server', 'agent/src']
  .flatMap((dir) => [...new Bun.Glob(`${dir}/**/*.{ts,tsx}`).scanSync(root)])
  .filter((path) => !/\/(?:__tests__|lib\/test)\//.test(path))
  .flatMap((path) => envReads(path, readFileSync(join(root, path), 'utf-8')));

describe('.env.example', () => {
  test.each([
    'process.env.SOME_NAME',
    "process.env['SOME_NAME']",
    'Bun.env.SOME_NAME',
    'Bun.env["SOME_NAME"]',
    'function load(env = process.env) { return env.SOME_NAME; }',
    "function load(env = process.env) { return env['SOME_NAME']; }",
    'deps.env.SOME_NAME',
    'const { SOME_NAME: value } = process.env;',
  ])('the scan finds the name in %s', (code) => {
    expect(envReads('a.ts', code)).toEqual([{ name: 'SOME_NAME', path: 'a.ts' }]);
  });

  test.each(['import.meta.env.SOME_NAME', "import.meta.env['SOME_NAME']"])('the scan skips %s, which is fixed at build time', (code) => {
    expect(envReads('a.ts', code)).toEqual([]);
  });

  test('a constant in brackets is not taken for the name of a variable', () => {
    expect(envReads('a.ts', "const KEY = 'SOME_NAME'; process.env[KEY];")).toEqual([]);
  });

  test('a name with no line is reported with the file that reads it', () => {
    const reads = [{ name: 'NEW_NAME', path: 'src/new.ts' }];
    expect(missingLines(reads, '# Set NEW_NAME=1 to try it.\nNEW_NAME_2=""\n')).toEqual([
      'NEW_NAME is read in src/new.ts but has no line in .env.example. Add a commented line with its default there, or, if no operator ever sets it, add it to the internal list in this test with the reason.',
    ]);
    expect(missingLines(reads, '# NEW_NAME="1"\n')).toEqual([]);
    expect(missingLines(reads, 'NEW_NAME="1"\n')).toEqual([]);
  });

  test('every variable production code reads has a line, is set by our own code, or is on the internal list', () => {
    expect(missingLines(productionReads, example)).toEqual([]);
  });

  test('every name on the internal list is still read', () => {
    const names = new Set(productionReads.map(({ name }) => name));
    expect(Object.keys(internalList).filter((name) => !names.has(name))).toEqual([]);
  });

  test('the master key rotation pattern has a commented line', () => {
    expect(example).toMatch(/^# MASTER_KEY_v2=/m);
  });
});
