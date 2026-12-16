import { describe, it, expect } from 'bun:test';
import { Linter, RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import { endpointAuthRule } from '../endpoint-auth.mjs';

RuleTester.describe = describe;
RuleTester.it = it;

const ruleTester = new RuleTester({
  languageOptions: { parser: tseslint.parser },
});

const serverFnFile = '/repo/src/data/stacks/functions.tsx';
const routeFile = '/repo/server/routes/api/thing.ts';

ruleTester.run('endpoint-auth', endpointAuthRule, {
  valid: [
    {
      name: 'roleMiddleware after authMiddleware',
      filename: serverFnFile,
      code: `
        export const scanDrift = createServerFn({ method: 'POST' })
          .middleware([authMiddleware, roleMiddleware('admin', 'operator')])
          .handler(async () => scan());
      `,
    },
    {
      name: 'a read open to every signed-in role, with another middleware after the role check',
      filename: serverFnFile,
      code: `
        export const listStacks = createServerFn({ method: 'GET' })
          .middleware([authMiddleware, roleMiddleware('admin', 'operator', 'viewer'), databaseMiddleware])
          .validator(schema)
          .handler(async () => list());
      `,
    },
    {
      name: 'roleMiddleware opening the next .middleware call',
      filename: serverFnFile,
      code: `
        export const fn = createServerFn({ method: 'GET' })
          .middleware([authMiddleware])
          .middleware([roleMiddleware('admin'), databaseMiddleware])
          .handler(async () => null);
      `,
    },
    {
      name: 'a read that names GET',
      filename: serverFnFile,
      code: `
        export const listStacks = createServerFn({ method: 'GET' })
          .middleware([authMiddleware, roleMiddleware('admin', 'operator', 'viewer')])
          .handler(async () => list());
      `,
    },
    {
      name: 'a method written as const',
      filename: serverFnFile,
      code: `
        export const removeHost = createServerFn({ method: 'GET' as const })
          .middleware([authMiddleware, roleMiddleware('admin')])
          .handler(async () => remove());
      `,
    },
    {
      name: 'a method checked with satisfies',
      filename: serverFnFile,
      code: `
        export const removeHost = createServerFn({ method: 'POST' satisfies Method })
          .middleware([authMiddleware, roleMiddleware('admin')])
          .handler(async () => remove());
      `,
    },
    {
      name: 'a quoted method key',
      filename: serverFnFile,
      code: `
        export const removeHost = createServerFn({ 'method': 'POST' })
          .middleware([authMiddleware, roleMiddleware('admin')])
          .handler(async () => remove());
      `,
    },
    {
      name: 'a route that authenticates the request',
      filename: routeFile,
      code: `export default handler(async (event) => { await authenticateRequest(event); });`,
    },
  ],
  invalid: [
    {
      name: 'roleMiddleware missing',
      filename: serverFnFile,
      code: `
        export const scanDrift = createServerFn({ method: 'POST' })
          .middleware([authMiddleware])
          .handler(async () => scan());
      `,
      errors: [{ messageId: 'fnMissingRole' }],
    },
    {
      name: 'roles checked inside the handler instead of the chain',
      filename: serverFnFile,
      code: `
        export const scanDrift = createServerFn({ method: 'POST' })
          .middleware([authMiddleware, databaseMiddleware])
          .handler(async ({ context }) => { requireRole('admin')(context.user); });
      `,
      errors: [{ messageId: 'fnMissingRole' }],
    },
    {
      name: 'roleMiddleware before authMiddleware',
      filename: serverFnFile,
      code: `
        export const scanDrift = createServerFn({ method: 'POST' })
          .middleware([roleMiddleware('admin', 'operator'), authMiddleware])
          .handler(async () => scan());
      `,
      errors: [{ messageId: 'fnRoleNotAfterAuth' }, { messageId: 'fnAuthNotFirst' }],
    },
    {
      name: 'another middleware between authMiddleware and roleMiddleware',
      filename: serverFnFile,
      code: `
        export const setVariableValue = createServerFn({ method: 'POST' })
          .middleware([authMiddleware, databaseMiddleware, stackSecretsMiddleware, roleMiddleware('admin')])
          .handler(async () => save());
      `,
      errors: [{ messageId: 'fnRoleNotAfterAuth' }],
    },
    {
      name: 'another middleware before authMiddleware',
      filename: serverFnFile,
      code: `
        export const setVariableValue = createServerFn({ method: 'POST' })
          .middleware([stackSecretsMiddleware, authMiddleware, roleMiddleware('admin')])
          .handler(async () => save());
      `,
      errors: [{ messageId: 'fnAuthNotFirst' }],
    },
    {
      name: 'another middleware in an earlier .middleware call than authMiddleware',
      filename: serverFnFile,
      code: `
        export const setVariableValue = createServerFn({ method: 'POST' })
          .middleware([stackSecretsMiddleware])
          .middleware([authMiddleware, roleMiddleware('admin')])
          .handler(async () => save());
      `,
      errors: [{ messageId: 'fnAuthNotFirst' }],
    },
    {
      name: 'authMiddleware and databaseMiddleware in one call, roleMiddleware in the next',
      filename: serverFnFile,
      code: `
        export const listStacks = createServerFn({ method: 'GET' })
          .middleware([authMiddleware, databaseMiddleware])
          .middleware([roleMiddleware('admin', 'operator', 'viewer')])
          .handler(async () => list());
      `,
      errors: [{ messageId: 'fnRoleNotAfterAuth' }],
    },
    {
      name: 'roleMiddleware in one call and authMiddleware in a later one',
      filename: serverFnFile,
      code: `
        export const scanDrift = createServerFn({ method: 'POST' })
          .middleware([roleMiddleware('admin', 'operator')])
          .middleware([authMiddleware])
          .handler(async () => scan());
      `,
      errors: [{ messageId: 'fnRoleNotAfterAuth' }, { messageId: 'fnAuthNotFirst' }],
    },
    {
      name: 'a second roleMiddleware in the same chain',
      filename: serverFnFile,
      code: `
        export const scanDrift = createServerFn({ method: 'POST' })
          .middleware([authMiddleware, roleMiddleware('admin', 'operator'), roleMiddleware('viewer')])
          .handler(async () => scan());
      `,
      errors: [{ messageId: 'fnDuplicateRole' }],
    },
    {
      name: 'a second roleMiddleware in a later .middleware call',
      filename: serverFnFile,
      code: `
        export const scanDrift = createServerFn({ method: 'POST' })
          .middleware([authMiddleware, roleMiddleware('admin', 'operator')])
          .middleware([roleMiddleware('admin')])
          .handler(async () => scan());
      `,
      errors: [{ messageId: 'fnDuplicateRole' }],
    },
    {
      name: 'roleMiddleware without authMiddleware',
      filename: serverFnFile,
      code: `
        export const scanDrift = createServerFn({ method: 'POST' })
          .middleware([roleMiddleware('admin')])
          .handler(async () => scan());
      `,
      errors: [{ messageId: 'fnMissingAuth' }],
    },
    {
      name: 'no middleware at all',
      filename: serverFnFile,
      code: `export const scanDrift = createServerFn({ method: 'POST' }).handler(async () => scan());`,
      errors: [{ messageId: 'fnMissingAuth' }],
    },
    {
      name: 'a server function that names no method',
      filename: serverFnFile,
      code: `
        export const removeHost = createServerFn()
          .middleware([authMiddleware, roleMiddleware('admin')])
          .handler(async () => remove());
      `,
      errors: [{ messageId: 'fnMissingMethod' }],
    },
    {
      name: 'options without a method',
      filename: serverFnFile,
      code: `
        export const removeHost = createServerFn({ strict: true })
          .middleware([authMiddleware, roleMiddleware('admin')])
          .handler(async () => remove());
      `,
      errors: [{ messageId: 'fnMissingMethod' }],
    },
    {
      name: 'a method that is not a GET or POST literal',
      filename: serverFnFile,
      code: `
        export const removeHost = createServerFn({ method: someMethod })
          .middleware([authMiddleware, roleMiddleware('admin')])
          .handler(async () => remove());
      `,
      errors: [{ messageId: 'fnMissingMethod' }],
    },
    {
      name: 'a method held in a variable',
      filename: serverFnFile,
      code: `
        export const removeHost = createServerFn({ method })
          .middleware([authMiddleware, roleMiddleware('admin')])
          .handler(async () => remove());
      `,
      errors: [{ messageId: 'fnMissingMethod' }],
    },
    {
      name: 'a method spread in from another object',
      filename: serverFnFile,
      code: `
        export const removeHost = createServerFn({ ...postOptions })
          .middleware([authMiddleware, roleMiddleware('admin')])
          .handler(async () => remove());
      `,
      errors: [{ messageId: 'fnMissingMethod' }],
    },
    {
      name: 'a lowercase method',
      filename: serverFnFile,
      code: `
        export const removeHost = createServerFn({ method: 'post' })
          .middleware([authMiddleware, roleMiddleware('admin')])
          .handler(async () => remove());
      `,
      errors: [{ messageId: 'fnMissingMethod' }],
    },
    {
      name: 'no method and no auth report both',
      filename: serverFnFile,
      code: `export const removeHost = createServerFn().handler(async () => remove());`,
      errors: [{ messageId: 'fnMissingMethod' }, { messageId: 'fnMissingAuth' }],
    },
    {
      name: 'a route with no auth enforcement',
      filename: routeFile,
      code: `export default handler(async (event) => resolveUserFromCookie(event));`,
      errors: [{ messageId: 'routeMissingAuth' }],
    },
  ],
});

describe('endpoint-auth missing method message', () => {
  it('tells the author to name GET or POST', () => {
    const message = endpointAuthRule.meta?.messages?.fnMissingMethod ?? '';
    expect(message).toContain("{ method: 'GET' }");
    expect(message).toContain("{ method: 'POST' }");
  });
});

describe('endpoint-auth inline disable', () => {
  const linter = new Linter({ configType: 'flat', cwd: '/repo' });
  const config = [
    {
      files: ['**/*.tsx'],
      languageOptions: { parser: tseslint.parser },
      plugins: { local: { rules: { 'endpoint-auth': endpointAuthRule } } },
      rules: { 'local/endpoint-auth': 'error' },
      linterOptions: { reportUnusedDisableDirectives: 'error' },
    },
  ] as Linter.Config[];

  const getSession = (directive: string) => `
    // Unauthenticated by design: session bootstrap, callable without an existing session.
    ${directive}
    export const getSession = createServerFn({ method: 'GET' })
      .middleware([sessionReadMiddleware])
      .handler(async ({ context }) => context.sessionUser);
  `;

  it('accepts a deliberately signed-out function that disables the rule with its reason', () => {
    const messages = linter.verify(getSession('// eslint-disable-next-line local/endpoint-auth'), config, serverFnFile);
    expect(messages).toEqual([]);
  });

  it('reports the same function without the disable', () => {
    const messages = linter.verify(getSession(''), config, serverFnFile);
    expect(messages.map((message) => message.messageId)).toEqual(['fnMissingAuth']);
  });
});
