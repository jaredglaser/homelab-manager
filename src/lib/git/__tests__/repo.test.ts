import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as yaml from 'js-yaml';
import { stacksPathTakenMessage } from '@/lib/errors/server-fn-error-copy';
import { headEntries, seedForeignFiles } from '@/lib/test/foreign-files';
import { getTestTmpDir } from '@/lib/test/tmp-dir';
import {
  initBareRepo,
  readFileFromRepo,
  listFilesInRepo,
  commitFiles,
  withRepoLock,
  getLog,
} from '../repo';

describe('repo initialization', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(getTestTmpDir(), 'git-test-'));
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should initialize a bare git repo, also a second time and after a crash left out HEAD', async () => {
    const repoPath = join(testDir, 'test.git');
    await initBareRepo(repoPath);
    await initBareRepo(repoPath);
    rmSync(join(repoPath, 'HEAD'));
    await initBareRepo(repoPath);
    expect(readFileSync(join(repoPath, 'HEAD'), 'utf8')).toBe('ref: refs/heads/main\n');
  });
});

describe('readFileFromRepo', () => {
  let testDir: string;
  let repoPath: string;

  beforeEach(async () => {
    testDir = mkdtempSync(join(getTestTmpDir(), 'git-read-'));
    repoPath = join(testDir, 'test.git');
    await initBareRepo(repoPath);
    // Seed with a commit
    await commitFiles(repoPath, () => ({
      files: [
        { path: 'manifest.yaml', content: 'stacks:\n  plex:\n    host: homeserver\n    autoDeploy: true\n' },
        { path: 'plex/docker-compose.yml', content: 'services:\n  plex:\n    image: plexinc/pms-docker\n' },
      ],
      message: 'initial commit',
      author: { name: 'test', email: 'test@test.com' },
    }));
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should read a file from the repo at HEAD', async () => {
    const content = await readFileFromRepo(repoPath, 'manifest.yaml');
    expect(content).toContain('stacks:');
    expect(content).toContain('plex:');
  });

  it('should read a nested file', async () => {
    const content = await readFileFromRepo(repoPath, 'plex/docker-compose.yml');
    expect(content).toContain('plexinc/pms-docker');
  });

  it('should throw for non-existent file', async () => {
    await expect(readFileFromRepo(repoPath, 'nonexistent.txt')).rejects.toThrow();
  });
});

describe('listFilesInRepo', () => {
  let testDir: string;
  let repoPath: string;

  beforeEach(async () => {
    testDir = mkdtempSync(join(getTestTmpDir(), 'git-list-'));
    repoPath = join(testDir, 'test.git');
    await initBareRepo(repoPath);
    await commitFiles(repoPath, () => ({
      files: [
        { path: 'manifest.yaml', content: 'stacks: {}' },
        { path: 'plex/docker-compose.yml', content: 'services: {}' },
        { path: 'traefik/docker-compose.yml', content: 'services: {}' },
      ],
      message: 'initial',
      author: { name: 'test', email: 'test@test.com' },
    }));
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should list all files at root', async () => {
    const files = await listFilesInRepo(repoPath);
    expect(files).toContain('manifest.yaml');
    expect(files).toContain('plex/docker-compose.yml');
    expect(files).toContain('traefik/docker-compose.yml');
  });

  it('should list files in a subdirectory', async () => {
    const files = await listFilesInRepo(repoPath, 'plex');
    expect(files).toEqual(['plex/docker-compose.yml']);
  });
});

describe('commitFiles with filesToDelete', () => {
  let testDir: string;
  let repoPath: string;

  beforeEach(async () => {
    testDir = mkdtempSync(join(getTestTmpDir(), 'git-delete-'));
    repoPath = join(testDir, 'test.git');
    await initBareRepo(repoPath);
    await commitFiles(repoPath, () => ({
      files: [
        { path: 'manifest.yaml', content: 'stacks: {}' },
        { path: 'plex/docker-compose.yml', content: 'services: {}' },
        { path: 'plex/env.txt', content: 'KEY=value' },
        { path: 'traefik/docker-compose.yml', content: 'services: {}' },
      ],
      message: 'initial',
      author: { name: 'test', email: 'test@test.com' },
    }));
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should delete a single file', async () => {
    await commitFiles(repoPath, () => ({
      files: [],
      filesToDelete: ['manifest.yaml'],
      message: 'delete manifest',
      author: { name: 'test', email: 'test@test.com' },
    }));

    const files = await listFilesInRepo(repoPath);
    expect(files).not.toContain('manifest.yaml');
    expect(files).toContain('plex/docker-compose.yml');
  });

  it('should delete an entire directory', async () => {
    await commitFiles(repoPath, () => ({
      files: [],
      filesToDelete: ['plex'],
      message: 'delete plex stack',
      author: { name: 'test', email: 'test@test.com' },
    }));

    const files = await listFilesInRepo(repoPath);
    expect(files).not.toContain('plex/docker-compose.yml');
    expect(files).not.toContain('plex/env.txt');
    expect(files).toContain('manifest.yaml');
    expect(files).toContain('traefik/docker-compose.yml');
  });

  it('should handle trailing slash in directory path', async () => {
    await commitFiles(repoPath, () => ({
      files: [],
      filesToDelete: ['plex/'],
      message: 'delete plex with trailing slash',
      author: { name: 'test', email: 'test@test.com' },
    }));

    const files = await listFilesInRepo(repoPath);
    expect(files).not.toContain('plex/docker-compose.yml');
    expect(files).not.toContain('plex/env.txt');
  });
});

describe('withRepoLock around commitFiles', () => {
  let testDir: string;
  let repoPath: string;

  beforeEach(async () => {
    testDir = mkdtempSync(join(getTestTmpDir(), 'git-mutex-'));
    repoPath = join(testDir, 'test.git');
    await initBareRepo(repoPath);
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should serialize concurrent commits without data loss', async () => {
    const author = { name: 'test', email: 'test@test.com' };

    const [oid1, oid2] = await Promise.all([
      withRepoLock(repoPath, () => commitFiles(repoPath, () => ({
        files: [{ path: 'a.txt', content: 'file-a' }],
        message: 'add a',
        author,
      }))),
      withRepoLock(repoPath, () => commitFiles(repoPath, () => ({
        files: [{ path: 'b.txt', content: 'file-b' }],
        message: 'add b',
        author,
      }))),
    ]);

    expect(oid1).not.toBe(oid2);

    const log = await getLog(repoPath, 10);
    expect(log).toHaveLength(2);

    const files = await listFilesInRepo(repoPath);
    expect(files.sort()).toEqual(['a.txt', 'b.txt']);

    const contentA = await readFileFromRepo(repoPath, 'a.txt');
    const contentB = await readFileFromRepo(repoPath, 'b.txt');
    expect(contentA).toBe('file-a');
    expect(contentB).toBe('file-b');
  });
});

describe('commitFiles callback', () => {
  let testDir: string;
  let repoPath: string;

  beforeEach(async () => {
    testDir = mkdtempSync(join(getTestTmpDir(), 'git-race-'));
    repoPath = join(testDir, 'test.git');
    await initBareRepo(repoPath);
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('concurrent manifest-merging commits for different stacks both end up in manifest', async () => {
    // Simulates createStackInRepo's pattern: read manifest from HEAD, add a new stack,
    // write updated manifest + a new compose file, all inside the commit callback.
    //
    // Before the #98 fix: readers outside the lock both saw manifest = {} and
    // then serialized their pre-built plans, clobbering each other's manifest entries
    // while the compose files survived as orphans.
    // With the callback-inside-lock pattern, the second caller sees the first's
    // committed manifest via readHeadFile and merges its entry on top.
    const author = { name: 'test', email: 'test@test.com' };

    function addStackCallback(stackName: string, host: string) {
      return async (readHeadFile: (path: string) => Promise<string | undefined>) => {
        const current = (await readHeadFile('manifest.yaml')) ?? 'stacks: {}\n';
        const parsed = (yaml.load(current) as { stacks?: Record<string, unknown> } | null) ?? { stacks: {} };
        parsed.stacks = { ...(parsed.stacks ?? {}), [stackName]: { host, autoDeploy: true } };
        const updated = yaml.dump(parsed, { indent: 2 });
        return {
          files: [
            { path: `${stackName}/docker-compose.yml`, content: `# ${stackName} compose\n` },
            { path: 'manifest.yaml', content: updated },
          ],
          message: `Add stack: ${stackName}`,
          author,
        };
      };
    }

    await Promise.all([
      withRepoLock(repoPath, () => commitFiles(repoPath, addStackCallback('alpha', 'host-a'))),
      withRepoLock(repoPath, () => commitFiles(repoPath, addStackCallback('beta', 'host-b'))),
    ]);

    const manifest = await readFileFromRepo(repoPath, 'manifest.yaml');
    // Both stacks' entries must be present; neither overwrote the other.
    expect(manifest).toContain('alpha:');
    expect(manifest).toContain('beta:');
    expect(manifest).toContain('host: host-a');
    expect(manifest).toContain('host: host-b');

    // Both compose files must survive in HEAD: no orphan, no lost entry.
    const alphaCompose = await readFileFromRepo(repoPath, 'alpha/docker-compose.yml');
    const betaCompose = await readFileFromRepo(repoPath, 'beta/docker-compose.yml');
    expect(alphaCompose).toContain('alpha compose');
    expect(betaCompose).toContain('beta compose');
  });

  it('lets the callback read a file as HEAD has it', async () => {
    await commitFiles(repoPath, () => ({
      files: [{ path: 'seed.txt', content: 'initial' }],
      message: 'seed',
      author: { name: 'test', email: 'test@test.com' },
    }));

    let observedInsideCallback: string | undefined;
    await commitFiles(repoPath, async (readHeadFile) => {
      observedInsideCallback = await readHeadFile('seed.txt');
      return {
        files: [{ path: 'seed.txt', content: 'updated' }],
        message: 'update',
        author: { name: 'test', email: 'test@test.com' },
      };
    });

    expect(observedInsideCallback).toBe('initial');
  });

  it('reads undefined for a file that HEAD does not have, also before the first commit', async () => {
    const observed: (string | undefined)[] = [];
    for (const name of ['first.txt', 'second.txt']) {
      await commitFiles(repoPath, async (readHeadFile) => {
        observed.push(await readHeadFile(name));
        return { files: [{ path: name, content: 'hi' }], message: name, author: { name: 'test', email: 'test@test.com' } };
      });
    }
    expect(observed).toEqual([undefined, undefined]);
    expect(await listFilesInRepo(repoPath)).toEqual(['first.txt', 'second.txt']);
  });

  it('fails when a file of HEAD cannot be read, instead of taking it as missing', async () => {
    const author = { name: 'test', email: 'test@test.com' };
    await commitFiles(repoPath, () => ({ files: [{ path: 'seed.txt', content: 'v1' }], message: 'seed', author }));
    const seedOid = headEntries(repoPath).get('seed.txt')!.split(' ')[1];
    rmSync(join(repoPath, 'objects', seedOid.slice(0, 2), seedOid.slice(2)));

    const attempt = commitFiles(repoPath, async (readHeadFile) => ({
      files: [{ path: 'copy.txt', content: (await readHeadFile('seed.txt')) ?? 'missing' }], message: 'copy', author,
    }));

    expect(await attempt.catch((err: unknown) => err)).toBeInstanceOf(Error);
    expect(await getLog(repoPath, 10)).toHaveLength(1);
  });

  it('propagates errors thrown from the callback without writing a commit', async () => {
    await commitFiles(repoPath, () => ({
      files: [{ path: 'seed.txt', content: 'v1' }],
      message: 'seed',
      author: { name: 'test', email: 'test@test.com' },
    }));

    await expect(
      commitFiles(repoPath, () => {
        throw new Error('callback rejected plan');
      }),
    ).rejects.toThrow(/callback rejected plan/);

    const log = await getLog(repoPath, 10);
    expect(log).toHaveLength(1);
  });
});

describe('commitFiles next to files it does not change', () => {
  const author = { name: 'test', email: 'test@test.com' };
  let testDir: string;
  let repoPath: string;
  let before: Map<string, string>;

  beforeEach(async () => {
    testDir = mkdtempSync(join(getTestTmpDir(), 'git-foreign-'));
    repoPath = join(testDir, 'test.git');
    await initBareRepo(repoPath);
    seedForeignFiles(repoPath, ['', 'plex', 'other', 'other/deep/er'], { 'plex/docker-compose.yml': '100755' });
    before = headEntries(repoPath);
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('keeps the content and mode of every other entry, at every depth', async () => {
    await commitFiles(repoPath, () => ({ files: [{ path: 'plex/new/file.txt', content: 'new' }], message: 'add', author }));

    const after = headEntries(repoPath);
    expect(after.get('plex/new/file.txt')).toStartWith('100644 ');
    after.delete('plex/new/file.txt');
    expect(after).toEqual(before);
  });

  it('keeps an executable file executable when it changes it', async () => {
    await commitFiles(repoPath, () => ({ files: [{ path: 'plex/docker-compose.yml', content: 'changed' }], message: 'change', author }));

    expect(headEntries(repoPath).get('plex/docker-compose.yml')).toStartWith('100755 ');
    expect(await readFileFromRepo(repoPath, 'plex/docker-compose.yml')).toBe('changed');
  });

  it('saves text over a symbolic link as a normal file', async () => {
    await commitFiles(repoPath, () => ({ files: [{ path: 'plex/link', content: 'services: {}' }], message: 'change', author }));

    expect(headEntries(repoPath).get('plex/link')).toStartWith('100644 ');
    expect(await readFileFromRepo(repoPath, 'plex/link')).toBe('services: {}');
  });

  it('removes a folder with everything in it, and the parent folders that become empty', async () => {
    await commitFiles(repoPath, () => ({ files: [{ path: 'a/b/c.txt', content: 'x' }], message: 'add', author }));
    await commitFiles(repoPath, () => ({ files: [], filesToDelete: ['a/b/c.txt', 'plex/'], message: 'delete', author }));

    expect(headEntries(repoPath)).toEqual(new Map([...before].filter(([path]) => !path.startsWith('plex/'))));
    const root = Bun.spawnSync(['git', '--git-dir', repoPath, 'ls-tree', '--name-only', 'HEAD']).stdout.toString();
    expect(root.trim().split('\n')).not.toContain('a');
  });

  it('leaves a submodule and a file alone when asked to remove a folder of that name', async () => {
    await commitFiles(repoPath, () => ({ files: [], filesToDelete: ['vendor/', 'run.sh/'], message: 'delete', author }));

    expect(headEntries(repoPath)).toEqual(before);
  });

  it.each([
    ['vendor/docker-compose.yml', 'vendor', 'folder'],
    ['other/link/a/b.txt', 'other/link', 'folder'],
    ['other/vendor', 'other/vendor', 'file'],
    ['other/deep', 'other/deep', 'file'],
  ] as const)('refuses to write %s over something else, and names what is there', async (path, taken, expected) => {
    const attempt = commitFiles(repoPath, () => ({ files: [{ path, content: 'x' }], message: 'overwrite', author }));

    expect(await attempt.catch((err: unknown) => err)).toMatchObject({ code: 'stacks_path_taken', message: stacksPathTakenMessage(taken, expected) });
    expect(headEntries(repoPath)).toEqual(before);
  });

  it.each(['../a', 'plex/./a', 'plex//a', '.git/config', 'plex/.GIT', 'plex/git~1', 'plex\\a'])('refuses to write the unsafe path %s', async (path) => {
    const attempt = commitFiles(repoPath, () => ({ files: [{ path, content: 'x' }], message: 'unsafe', author }));

    expect(await attempt.catch((err: unknown) => err)).toBeInstanceOf(Error);
    expect(headEntries(repoPath)).toEqual(before);
  });

  it('saves into a folder whose mode an old tool wrote as 040000, next to a name it would not write itself', async () => {
    const run = (args: string[], stdin?: Buffer) =>
      Bun.spawnSync(['git', '--git-dir', repoPath, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdin }).stdout.toString().trim();
    const plexTree = run(['rev-parse', 'HEAD:plex']);
    const blob = run(['rev-parse', 'HEAD:run.sh']);
    const tree = Buffer.concat([
      Buffer.from('100644 a\\b\0'), Buffer.from(blob, 'hex'), Buffer.from('040000 plex\0'), Buffer.from(plexTree, 'hex'),
    ]);
    const treeOid = run(['hash-object', '-t', 'tree', '-w', '--stdin', '--literally'], tree);
    run(['update-ref', 'refs/heads/main', run(['commit-tree', treeOid, '-m', 'old tool'])]);
    const seeded = headEntries(repoPath);
    expect(seeded.has('a\\b')).toBe(true);

    await commitFiles(repoPath, () => ({ files: [{ path: 'plex/docker-compose.yml', content: 'changed' }], message: 'save', author }));

    const after = headEntries(repoPath);
    expect(after.get('plex/docker-compose.yml')).not.toBe(seeded.get('plex/docker-compose.yml'));
    after.set('plex/docker-compose.yml', seeded.get('plex/docker-compose.yml')!);
    expect(after).toEqual(seeded);
  });

  it('keeps names that are not valid UTF-8, next to a changed file and in the root', async () => {
    seedForeignFiles(repoPath, [], {
      '\xe8/b.txt': '100644', '\xe9/a.txt': '100644', 'plex/caf\xe8': '100644', 'plex/caf\xe9': '100755', 'plex.d/a': '100644', 'plex-a': '100644',
    });
    const seeded = headEntries(repoPath);
    expect(seeded.size).toBe(before.size + 6);

    await commitFiles(repoPath, () => ({ files: [{ path: 'plex/docker-compose.yml', content: 'changed' }, { path: 'plex/ü.txt', content: 'x' }], message: 'save', author }));

    const after = headEntries(repoPath);
    expect(after.get(Buffer.from('plex/ü.txt').toString('latin1'))).toStartWith('100644 ');
    after.delete(Buffer.from('plex/ü.txt').toString('latin1'));
    after.set('plex/docker-compose.yml', seeded.get('plex/docker-compose.yml')!);
    expect(after).toEqual(seeded);
    const fsck = Bun.spawnSync(['git', '--git-dir', repoPath, 'fsck', '--strict', '--no-dangling']);
    expect(fsck.stderr.toString() + fsck.stdout.toString()).toBe('');
  });

  it('commits an empty tree when the last file is removed', async () => {
    const emptied = join(testDir, 'emptied.git');
    await initBareRepo(emptied);
    await commitFiles(emptied, () => ({ files: [{ path: 'a/b.txt', content: 'x' }], message: 'add', author }));
    await commitFiles(emptied, () => ({ files: [], filesToDelete: ['a/b.txt'], message: 'delete', author }));

    expect(await listFilesInRepo(emptied)).toEqual([]);
  });
});
