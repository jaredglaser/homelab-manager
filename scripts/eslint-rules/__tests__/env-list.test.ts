import { describe, it } from 'bun:test';
import { RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import { envListRule } from '../env-list.mjs';

RuleTester.describe = describe;
RuleTester.it = it;

const ruleTester = new RuleTester({ languageOptions: { parser: tseslint.parser } });
const options = [{ buildVariables: ['DEV'] }];

ruleTester.run('env-list', envListRule, {
  valid: [
    'const host = serverEnv.POSTGRES_HOST;',
    'const port = deps.env.AGENT_PORT;',
    'const dev = import.meta.env.DEV;',
    'process.exit(1);',
    'spawn(cmd, { env: { ...wholeEnv(), NAME: value } });',
    'const env = { ...wholeEnv(), NAME: value }; prepare(dir, env); spawn(cmd, { env });',
    `import process from 'node:process';`,
    `import { spawn } from 'bun';`,
  ].map((code) => ({ code, options })),
  invalid: [
    ...[
      'const a = process.env.NAME;',
      `const a = process.env['NAME'];`,
      'const a = process.env!.NAME;',
      'const a = (process as any).env.NAME;',
      `const a = process['env'].NAME;`,
      'const a = globalThis.process.env.NAME;',
      'const a = Bun.env.NAME;',
      'const e = process.env;',
      'const { NAME } = process.env;',
      'const { env } = process;',
      'const { exit, ...rest } = process;',
      'function load(env = process.env) { return env.NAME; }',
      `import { env } from 'node:process';`,
      `import proc from 'node:process';`,
      `import { env } from 'bun';`,
      `import * as b from 'bun';`,
      `import B from 'bun';`,
      `export { env } from 'node:process';`,
      `const a = (await import('node:process')).env;`,
      'const f = ({ env } = process) => env.NAME;',
      '({ env } = process);',
    ].map((code) => ({ code, options, errors: [{ messageId: 'direct' }] })),
    ...[
      'const a = wholeEnv().NAME;',
      'const e = wholeEnv();',
      'export const a = { ...wholeEnv() }.NAME;',
      'const a = ({ ...wholeEnv() } as Env).NAME;',
      'const { NAME } = { ...wholeEnv() };',
      'const e = { ...wholeEnv() }; spawn(cmd, { env: e }); log(e.NAME);',
      'const e = { ...wholeEnv() }; const { NAME } = e;',
      'export const e = { ...wholeEnv() };',
      `import { wholeEnv as w } from '../lib/env';`,
    ].map((code) => ({ code, options, errors: [{ messageId: 'whole' }] })),
    ...[
      'const a = import.meta.env.NEW_NAME;',
      `const a = import.meta.env['DEV'];`,
      'const e = import.meta.env;',
      'const { env } = import.meta;',
    ].map((code) => ({ code, options, errors: [{ messageId: 'build' }] })),
  ],
});
