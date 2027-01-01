import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkCopiedValues } from '../copied-values';
import { createBufferedIO, type SpawnFn } from '../compose-run';
import type { StackProcess } from '../stack-process';
import { finishedProcess } from '../test/fake-process';
import { COPY_REFUSED, emptiedValuesMessage, missingValuesMessage } from '../../types/protocol';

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
    expect(await check({ config, copy: FORBIDDEN })).toEqual({ outdated: [], cmds: ['docker compose -f config --format json'], log: '' });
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
    expect(emptiedValuesMessage(['PW'])).toBe('The running container has a value for PW, but the stack has none. Enter it on the Secrets tab and try again, or use Recreate to go on without it.');
  });

  test.each([
    ['the same value', { '/run/secrets/pw': 'a$b' }, []],
    ['another value', { '/run/secrets/pw': 'old' }, ['web']],
    ['no such file', {}, ['web']],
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

  test('replaces no other service than those that ask to be restarted with it', async () => {
    const on = (name: string, restart: boolean) => ({ depends_on: { [name]: { restart } } });
    const services = { ...SECRET.services, db: {}, proxy: on('web', true), cache: on('proxy', true), other: on('web', false) };
    expect(await check({ config: { ...SECRET, services }, env: { PW: 'new' }, held: {} })).toMatchObject({ outdated: ['web', 'proxy', 'cache'] });
  });

  test('compares nothing for a run that does not ask for it', async () => {
    expect(await check({ config: SECRET, env: { PW: '' }, held: { '/run/secrets/pw': 'old' } }, { compare: false })).toMatchObject({ outdated: [], log: '' });
    expect(await check({ config: SECRET, env: { PW: 'new' }, held: { '/run/secrets/pw': 'old' } }, { compare: false })).toMatchObject({ outdated: [], log: '' });
  });

  describe('a container that holds a value whose variable is empty now', () => {
    const configOf = (content: string) => ({ services: { web: { ...SECRET.services.web, configs: [{ source: 'c' }] } }, secrets: SECRET.secrets, configs: { c: { content } } });
    const config = configOf('key=');
    const held = { '/run/secrets/pw': 'old', '/c': 'key=1' };

    test('stops the run, also when another value changed', async () => {
      const result = await check({ config, raw: configOf('key=${KEY}'), env: { PW: 'new' }, held });
      expect(result).toMatchObject({ refusal: emptiedValuesMessage(['KEY']), outdated: [], log: '' });
      expect((await check({ config: SECRET, env: { PW: '' }, held })).refusal).toBe(emptiedValuesMessage(['PW']));
    });

    test('stays as it is when an included file may hold the value', async () => {
      const result = await check({ config, raw: configOf('key=${KEY}'), env: { PW: 'new' }, held, compose: 'include: [other.yml]' });
      expect(result).toMatchObject({ outdated: [] });
      expect(result.refusal).toBeUndefined();
    });

    test.each([
      ['had no value before either', 'pw=${PW} opt=${OPT}', 'pw=new opt=', 'pw=old opt=', []],
      ['has a default', 'pw=${PW} opt=${OPT:-}', 'pw=new opt=', 'pw=old opt=x', []],
      ['is only text', 'pw=${PW} opt=$${OPT}', 'pw=new opt=${OPT}', 'pw=old opt=${OPT}', []],
      ['is a line of its own', 'pw=$PW\n$OPT\nend', 'pw=new\n\nend', 'pw=old\n\nend', []],
      ['is on a new line', 'pw=${PW}\nopt=${OPT}', 'pw=new\nopt=', 'pw=old', []],
      ['had a value on its line', 'pw=${PW}\n[a.b] opt=${OPT};', 'pw=new\n[a.b] opt=;', 'pw=old\n[a.b] opt=x;', ['OPT']],
      ['is empty in one of two lines that look alike', '[db]\npw=${PW}\n[smtp]\npw=${OPT}', '[db]\npw=new\n[smtp]\npw=', '[db]\npw=old\n[smtp]\npw=', []],
      ['had a value in both lines that look alike', '[db]\npw=${PW}\n[smtp]\npw=${OPT}', '[db]\npw=new\n[smtp]\npw=', '[db]\npw=old\n[smtp]\npw=x', ['OPT']],
      ['stands next to another variable', 'x=1 ${PW}${OPT}', 'x=1 new', 'x=2 new', []],
      ['stands next to a default', 'pw=${PW} o=${X:-d}${OPT}', 'pw=new o=d', 'pw=old o=d', []],
      ['had a value next to another variable', 'pw=${PW}${OPT}', 'pw=new', 'pw=newx', ['OPT']],
      ['is one of several with a value', 'a ${OPT} b ${OPT2} ${PW}', 'a  b  new', 'a 1 b 2 old', ['OPT', 'OPT2']],
      ['was the whole text', '${OPT}', '', 'line 1\nline 2', ['OPT']],
    ])('counts only when its value would be lost: one that %s', async (_case, text, filledIn, inContainer, lost) => {
      const services = { web: { configs: [{ source: 'c' }] } };
      const result = await check({
        config: { services, configs: { c: { content: filledIn.replaceAll('$', () => '$$') } } },
        raw: { services, configs: { c: { content: text } } },
        env: { PW: 'new' },
        held: { '/c': inContainer },
      });
      expect(result).toMatchObject(lost.length > 0 ? { refusal: emptiedValuesMessage(lost), outdated: [] } : { outdated: ['web'] });
    });
  });

  test('does not hang on a long line that does not fit', async () => {
    const services = { web: { configs: [{ source: 'c' }] } };
    const configs = (content: string) => ({ services, configs: { c: { content } } });
    const result = await check({ config: configs('   x'), raw: configs('${A} ${B} ${C} ${D}x'), held: { '/c': ' '.repeat(50_000) } });
    expect(result).toMatchObject({ outdated: ['web'] });
  });

  test('reads a file whose mode shuts out its owner', async () => {
    expect(await check({ config: SECRET, env: { PW: 'same' }, held: { '/run/secrets/pw': 'same' }, mode: 0o040 })).toMatchObject({ outdated: [], log: '' });
  });

  test('says which file it could not compare', async () => {
    const result = await check({ config: SECRET, env: { PW: 'new' }, held: {}, copyFails: true });
    expect(result).toMatchObject({ outdated: [], log: 'The secret or config /run/secrets/pw of web could not be read. If you changed its value, use Recreate.\n' });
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
