import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkCopiedValues } from '../copied-values';
import { createBufferedIO, type SpawnFn } from '../compose-run';
import type { StackProcess } from '../stack-process';
import { finishedProcess } from '../test/fake-process';
import { COPY_REFUSED, emptyValuesMessage, missingValuesMessage } from '../../types/protocol';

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
  /** The mode of those files. */
  mode?: number;
  copyFails?: boolean;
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

  async function check({ config, raw = config, env, copy = ALLOWED, held, mode, copyFails, compose = 'services: {}' }: Host, options: { service?: string; compare?: boolean } = {}) {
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
      if (copyFails) return finishedProcess({ stderr: ['Error response from daemon: out of space\n'], exitCode: 1 });
      const [from, target] = cmd.slice(-2);
      const content = held?.[from.replace('abc:', '')];
      if (content === undefined) return finishedProcess({ stderr: ['Error response from daemon: Could not find the file x in container abc\n'], exitCode: 1 });
      writeFileSync(target, content, { mode });
      return finishedProcess();
    };
    const inStack: StackProcess = (cmd) => ({ cmd, env: { FROM_AGENT: 'agent' } });
    const io = createBufferedIO(spawn as unknown as SpawnFn);
    const result = await checkCopiedValues(io, 'app', root, composePath, inStack, { compare: true, ...options });
    expect(readdirSync(join(root, 'tmp'))).toEqual([]);
    return { ...result, cmds, log: io.refuse('').stdout };
  }

  const definedAs = (definition: object) => ({ services: { web: { configs: [{ source: 'c' }] } }, configs: { c: definition } });

  test.each([
    ['uses no secrets or configs', { services: { web: {} } }],
    ['mounts a file', definedAs({ file: '/x' })],
    ['uses an external one', definedAs({ external: true })],
    ['only defines one', { services: { web: {} }, secrets: SECRET.secrets }],
    ['runs no container with it', { ...SECRET, services: { web: { ...SECRET.services.web, scale: 0 } } }],
  ])('asks the proxy nothing when the stack %s', async (_case, config) => {
    expect(await check({ config, copy: FORBIDDEN })).toEqual({ outdated: [], services: [], cmds: ['docker compose -f config --format json'], log: '' });
  });

  test.each([
    ['a variable', SECRET, { PW: 'x' }],
    ['the compose file', definedAs({ content: 'x' }), undefined],
  ])('refuses a value from %s that the proxy does not let through', async (_case, config, env) => {
    const { refusal, cmds } = await check({ config, env, copy: FORBIDDEN, held: {} });
    expect(refusal).toBe(COPY_REFUSED);
    expect(cmds.at(-1)).toBe('docker cp hlm-copy-check:/file');
  });

  test('copies nothing for empty values, so the proxy does not matter', async () => {
    expect(await check({ config: SECRET, env: { PW: '' }, copy: FORBIDDEN })).toMatchObject({ outdated: [] });
    expect(await check({ config: definedAs({}), copy: FORBIDDEN })).toMatchObject({ outdated: [] });
  });

  test('refuses a stack with a variable that is not set, and names it once', async () => {
    const services = { web: SECRET.services.web, db: SECRET.services.web };
    expect((await check({ config: { ...SECRET, services } })).refusal).toBe(missingValuesMessage(['PW']));
    expect((await check({ config: SECRET, compose: 'include:\n  - other.yml\n' })).refusal).toBeUndefined();
    expect((await check({ config: { ...SECRET, secrets: { pw: { environment: 'FROM_AGENT' } } } })).refusal).toBeUndefined();
  });

  test('tells the user which values are missing and where to enter them', () => {
    expect(missingValuesMessage(['PW', 'KEY'])).toBe('This stack needs a value for PW, KEY. Enter it on the Secrets tab, then try again.');
    expect(emptyValuesMessage(['PW'])).toBe('This stack has no value for PW, so its containers were not replaced. Enter it on the Secrets tab and try again, or use Recreate to go on without it.');
  });

  test.each([
    ['the same value', { '/run/secrets/pw': 'a$b' }, []],
    ['another value', { '/run/secrets/pw': 'old' }, ['abc']],
    ['no such file', {}, ['abc']],
    ['nothing, because it does not run', undefined, []],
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
    expect(await check({ config, env: { PW: 'v' }, held: { [path]: 'v' } })).toMatchObject({ outdated: [] });
  });

  test('names the file that differs', async () => {
    const { log } = await check({ config: SECRET, env: { PW: 'new' }, held: { '/run/secrets/pw': 'old' } });
    expect(log).toBe('The secret or config /run/secrets/pw of web differs from the stack, so its containers are replaced.\n');
  });

  test('names the services to replace with it, and no others', async () => {
    const on = (name: string, restart: boolean) => ({ depends_on: { [name]: { restart } } });
    const services = { ...SECRET.services, db: {}, proxy: on('web', true), cache: on('proxy', true), other: on('web', false), backup: { volumes_from: ['web:ro'] } };
    expect(await check({ config: { ...SECRET, services }, env: { PW: 'new' }, held: {} })).toMatchObject({ outdated: ['abc'], services: ['web', 'proxy', 'backup', 'cache'] });
  });

  test('compares nothing for a run that does not ask for it', async () => {
    expect(await check({ config: SECRET, env: { PW: '' }, held: { '/run/secrets/pw': 'old' } }, { compare: false })).toMatchObject({ outdated: [], log: '' });
    expect(await check({ config: SECRET, env: { PW: 'new' }, held: { '/run/secrets/pw': 'old' } }, { compare: false })).toMatchObject({ outdated: [], log: '' });
  });

  describe('a changed file with an empty variable', () => {
    const configOf = (content: string) => ({ services: { web: { ...SECRET.services.web, configs: [{ source: 'c' }] } }, secrets: SECRET.secrets, configs: { c: { content } } });
    const config = configOf('key=');
    const held = { '/run/secrets/pw': 'old', '/c': 'key=1' };

    test('stops the run, also when another value changed', async () => {
      const result = await check({ config, raw: configOf('key=${KEY}'), env: { PW: 'new' }, held });
      expect(result).toMatchObject({ refusal: emptyValuesMessage(['KEY']), outdated: [], log: '' });
      expect((await check({ config: SECRET, env: { PW: '' }, held })).refusal).toBe(emptyValuesMessage(['PW']));
    });

    test('stays as it is when an included file may hold the value', async () => {
      const result = await check({ config, raw: configOf('key=${KEY}'), env: { PW: 'new' }, held, compose: 'include: [other.yml]' });
      expect(result.outdated).toEqual([]);
      expect(result.log).toContain('/c of web could not be compared');
      expect(result.refusal).toBeUndefined();
    });

    test.each([
      ['has no value', 'pw=${PW} opt=${OPT}', ['OPT']],
      ['has no braces', 'pw=${PW} opt=$OPT', ['OPT']],
      ['only has to be set', 'pw=${PW} opt=${OPT?enter it}', ['OPT']],
      ['has a default', 'pw=${PW} opt=${OPT:-}', []],
      ['is only text', 'pw=${PW} opt=$${OPT}', []],
    ])('stops the run for a changed text with a variable that %s', async (_case, text, empty) => {
      const result = await check({ config: configOf('pw=new opt='), raw: configOf(text), env: { PW: 'new' }, held: { '/run/secrets/pw': 'new', '/c': 'pw=old opt=' } });
      expect(result).toMatchObject(empty.length > 0 ? { refusal: emptyValuesMessage(empty), outdated: [] } : { outdated: ['abc'] });
    });

    test('goes ahead while the text with that variable is unchanged or new to the container', async () => {
      const result = await check({ config, raw: configOf('key=${KEY}'), env: { PW: 'new' }, held: { '/run/secrets/pw': 'old', '/c': 'key=' } });
      expect(result.services).toEqual(['web']);
      expect(result.refusal).toBeUndefined();
      const added = await check({ config, raw: configOf('key=${KEY}'), env: { PW: 'new' }, held: { '/run/secrets/pw': 'new' } });
      expect(added.services).toEqual(['web']);
      expect(added.refusal).toBeUndefined();
    });
  });

  test('reads a file whose mode shuts out its owner', async () => {
    expect(await check({ config: SECRET, env: { PW: 'same' }, held: { '/run/secrets/pw': 'same' }, mode: 0o040 })).toMatchObject({ outdated: [], log: '' });
  });

  test('says which file it could not compare', async () => {
    const result = await check({ config: SECRET, env: { PW: 'new' }, held: {}, copyFails: true });
    expect(result).toMatchObject({ outdated: [], log: 'The secret or config /run/secrets/pw of web could not be compared with the stack. If you changed its value, use Recreate.\n' });
  });

  test('replaces nothing when it is not clear that the proxy lets the copy through', async () => {
    expect(await check({ config: SECRET, env: { PW: 'new' }, held: {}, copy: 'Cannot connect to the Docker daemon' })).toMatchObject({ outdated: [] });
  });

  test('lets the run go on without a secret in the log when a reply cannot be read', async () => {
    const result = await check({ config: { services: 'hunter2' } });
    expect(result).toMatchObject({ outdated: [] });
    expect(errors.mock.calls).toEqual([['Failed to check the secrets and configs of app, so docker compose decides']]);
  });

  test('asks only about the service that is started', async () => {
    expect((await check({ config: { services: {} } }, { service: 'web' })).cmds).toEqual(['docker compose -f config --format json web']);
  });
});
