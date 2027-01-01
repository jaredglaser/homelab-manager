import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkCopiedValues } from '../copied-values';
import { createBufferedIO, type SpawnFn } from '../compose-run';
import type { StackProcess } from '../stack-process';
import { finishedProcess } from '../test/fake-process';
import { COPY_REFUSED, missingValuesMessage } from '../../types/protocol';

const FORBIDDEN = 'Error response from daemon: <html><body><h1>403 Forbidden</h1>\n';
const ALLOWED = 'Error response from daemon: No such container: hlm-copy-check\n';
const SECRET = { services: { web: { secrets: [{ source: 'pw', target: '/run/secrets/pw' }] } }, secrets: { pw: { environment: 'PW' } } };

interface Host {
  config: object;
  /** The config before Compose fills in the variables. */
  raw?: object;
  /** Content of the `.env` file, or no file. */
  env?: Record<string, string>;
  copy?: string;
  /** Files in the one running container of each service. */
  held?: Record<string, string>;
  compose?: string;
}

describe('checkCopiedValues', () => {
  const originalTmp = process.env.TMPDIR;
  let root: string;
  let errors: ReturnType<typeof spyOn<typeof console, 'error'>>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'copied-values-'));
    mkdirSync(join(root, 'tmp'));
    process.env.TMPDIR = join(root, 'tmp');
    errors = spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    if (originalTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmp;
    rmSync(root, { recursive: true, force: true });
    errors.mockRestore();
  });

  async function check({ config, raw = config, env, copy = ALLOWED, held, compose = 'services: {}' }: Host, service?: string) {
    const composePath = join(root, 'docker-compose.yml');
    writeFileSync(composePath, compose);
    if (env) writeFileSync(join(root, '.env'), '');
    const cmds: string[] = [];
    const spawn = ({ cmd }: { cmd: string[] }) => {
      const print = (value: object) => finishedProcess({ stdout: [JSON.stringify(value)] });
      cmds.push(cmd.filter((part) => !part.startsWith(root)).join(' '));
      if (cmd.includes('--project-directory')) return print({ 'x-home': '', services: { stack: { environment: env } } });
      if (cmd.includes('--no-interpolate')) return print(raw);
      if (cmd.includes('config')) return print(config);
      if (cmd.includes('ps')) return finishedProcess({ stdout: held ? ['abc\n'] : [] });
      if (cmd.includes('hlm-copy-check:/file')) return finishedProcess({ stderr: [copy], exitCode: 1 });
      const [from, target] = cmd.slice(-2);
      const content = held?.[from.replace('abc:', '')];
      if (content === undefined) return finishedProcess({ stderr: ['Error response from daemon: Could not find the file x in container abc\n'], exitCode: 1 });
      writeFileSync(target, content);
      return finishedProcess();
    };
    const inStack: StackProcess = (cmd) => ({ cmd, env: { FROM_AGENT: 'agent' } });
    const result = await checkCopiedValues(createBufferedIO(spawn as unknown as SpawnFn), 'app', root, composePath, inStack, service);
    expect(readdirSync(join(root, 'tmp'))).toEqual([]);
    return { ...result, cmds };
  }

  const definedAs = (definition: object) => ({ services: { web: { configs: [{ source: 'c' }] } }, configs: { c: definition } });

  test.each([
    ['uses no secrets or configs', { services: { web: {} } }],
    ['mounts a file', definedAs({ file: '/x' })],
    ['uses an external one', definedAs({ external: true })],
    ['only defines one', { services: { web: {} }, secrets: SECRET.secrets }],
    ['runs no container with it', { ...SECRET, services: { web: { ...SECRET.services.web, scale: 0 } } }],
  ])('asks the proxy nothing when the stack %s', async (_case, config) => {
    expect(await check({ config, copy: FORBIDDEN })).toEqual({ outdated: false, cmds: ['docker compose -f config --format json'] });
  });

  test.each([
    ['a variable', SECRET, { PW: 'x' }],
    ['the compose file', definedAs({ content: 'x' }), undefined],
  ])('refuses a value from %s that the proxy does not let through', async (_case, config, env) => {
    const { refusal, cmds } = await check({ config, env, copy: FORBIDDEN, held: {} });
    expect(refusal).toBe(COPY_REFUSED);
    expect(cmds.at(-1)).toBe('docker cp hlm-copy-check:/file -');
  });

  test('copies nothing for empty values, so the proxy does not matter', async () => {
    expect(await check({ config: SECRET, env: { PW: '' }, copy: FORBIDDEN })).toMatchObject({ outdated: false });
    expect(await check({ config: definedAs({}), copy: FORBIDDEN })).toMatchObject({ outdated: false });
  });

  test('refuses a stack with a variable that is not set, and names it once', async () => {
    const services = { web: SECRET.services.web, db: SECRET.services.web };
    expect((await check({ config: { ...SECRET, services } })).refusal).toBe(missingValuesMessage(['PW']));
    expect((await check({ config: SECRET, compose: 'include:\n  - other.yml\n' })).refusal).toBeUndefined();
    expect((await check({ config: { ...SECRET, secrets: { pw: { environment: 'FROM_AGENT' } } } })).refusal).toBeUndefined();
  });

  test('tells the user which values are missing and where to enter them', () => {
    expect(missingValuesMessage(['PW', 'KEY'])).toBe('This stack needs a value for PW, KEY. Enter it on the Secrets tab, then deploy again.');
  });

  test.each([
    ['the same value', { '/run/secrets/pw': 'a$b' }, false],
    ['another value', { '/run/secrets/pw': 'old' }, true],
    ['no such file', {}, true],
    ['nothing, because it does not run', undefined, false],
  ])('compares the stack with a container that holds %s', async (_case, held, outdated) => {
    expect(await check({ config: SECRET, env: { PW: 'a$$b' }, held })).toMatchObject({ outdated });
  });

  test.each([
    ['a secret without a target', { secrets: [{ source: 'pw' }] }, '/run/secrets/pw'],
    ['a secret with a short target', { secrets: [{ source: 'pw', target: 'name' }] }, '/run/secrets/name'],
    ['a config without a target', { configs: [{ source: 'pw' }] }, '/pw'],
    ['a config with a target', { configs: [{ source: 'pw', target: '/etc/x' }] }, '/etc/x'],
  ])('finds the file of %s', async (_case, web, path) => {
    const config = { services: { web }, secrets: SECRET.secrets, configs: SECRET.secrets };
    expect(await check({ config, env: { PW: 'v' }, held: { [path]: 'v' } })).toMatchObject({ outdated: false });
  });

  test('does not replace a container that would lose a value nobody has entered yet', async () => {
    const config = { services: { web: { ...SECRET.services.web, configs: [{ source: 'c' }] } }, secrets: SECRET.secrets, configs: { c: { content: 'key=' } } };
    const raw = { ...config, configs: { c: { content: 'key=${KEY}' } } };
    const held = { '/run/secrets/pw': 'old', '/c': 'key=1' };
    expect(await check({ config, raw, env: { PW: 'new' }, held })).toMatchObject({ outdated: false });
    expect(await check({ config, raw: config, env: { PW: 'new' }, held })).toMatchObject({ outdated: true });
    expect(await check({ config, raw: { ...config, configs: { c: { content: 'key=$${KEY}${K:-}' } } }, env: { PW: 'new' }, held })).toMatchObject({ outdated: true });
  });

  test('replaces nothing when it is not clear that the proxy lets the copy through', async () => {
    expect(await check({ config: SECRET, env: { PW: 'new' }, held: {}, copy: 'Cannot connect to the Docker daemon' })).toMatchObject({ outdated: false });
  });

  test('lets the run go on without a secret in the log when a reply cannot be read', async () => {
    const result = await check({ config: { services: 'hunter2' } });
    expect(result).toMatchObject({ outdated: false });
    expect(errors.mock.calls).toEqual([['Failed to check the secrets and configs of app, so docker compose decides']]);
  });

  test('asks only about the service that is started', async () => {
    expect((await check({ config: { services: {} } }, 'web')).cmds).toEqual(['docker compose -f config --format json web']);
  });
});
