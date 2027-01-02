import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import * as yaml from 'js-yaml';
import { stacksNameUnsupportedMessage, stacksPathTakenMessage } from '@/lib/errors/server-fn-error-copy';
import { headEntries, seedForeignFiles } from '@/lib/test/foreign-files';
import { getTestTmpDir } from '@/lib/test/tmp-dir';
import {
  initBareRepo,
  readFileFromRepo,
  listFilesInRepo,
  commitFiles,
  withRepoLock,
  getLog,
  syncRefs,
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

describe('commitFiles and a power cut', () => {
  const author = { name: 'test', email: 'test@test.com' };
  let testDir: string;
  let repoPath: string;

  beforeEach(async () => {
    testDir = mkdtempSync(join(getTestTmpDir(), 'git-power-'));
    repoPath = join(testDir, 'test.git');
    await initBareRepo(repoPath);
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('puts every file on disk before it gets its name, and the branch last', async () => {
    const writeFile = spyOn(fsPromises, 'writeFile');
    const rename = spyOn(fsPromises, 'rename');
    const open = spyOn(fsPromises, 'open');
    try {
      await commitFiles(repoPath, () => ({ files: [{ path: 'plex/docker-compose.yml', content: 'services: {}' }], message: 'save', author }));

      // The file, its folder, the top folder, the commit and main.
      expect(rename.mock.calls.map(([, to]) => String(to).replace(`${repoPath}/`, '').replace(/^objects\/.*/, 'object')))
        .toEqual(['object', 'object', 'object', 'object', 'refs/heads/main']);
      expect(writeFile.mock.calls.map(([, , options]) => options)).toEqual(writeFile.mock.calls.map(() => ({ flag: 'wx', flush: true })));
      expect(open.mock.calls).toEqual([[`${repoPath}/refs/heads`]]);
    } finally {
      for (const spy of [writeFile, rename, open]) spy.mockRestore();
    }
  });

  const save = () => commitFiles(repoPath, () => ({ files: [{ path: 'a', content: 'a' }], message: 'save', author }));

  /** Saves while every folder fails to reach the disk with this error code. */
  async function saveWithFailingFolders(code: string): Promise<unknown> {
    const folder = await fsPromises.open(testDir);
    spyOn(folder, 'sync').mockRejectedValue(Object.assign(new Error(code), { code }));
    const open = spyOn(fsPromises, 'open').mockResolvedValue(folder);
    return await save().catch((err: unknown) => err).finally(() => { open.mockRestore(); });
  }

  it('keeps the commit when the storage cannot put a folder on disk, as on some network shares', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const commit = await saveWithFailingFolders('EINVAL');
    expect((await getLog(repoPath)).map((entry) => entry.oid)).toEqual([String(commit)]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it('fails when the disk fails', async () => {
    expect(await saveWithFailingFolders('EIO')).toMatchObject({ code: 'EIO' });
  });

  it('does not write into a file that a power cut left behind, because it can be an object of the repository', async () => {
    await save();
    const objects = join(repoPath, 'objects');
    const object = readdirSync(objects, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))[0];
    const content = readFileSync(object);
    linkSync(object, join(repoPath, 'homelab-manager-unfinished-write'));
    await commitFiles(repoPath, () => ({ files: [{ path: 'b', content: 'b' }], message: 'next', author }));
    expect(readFileSync(object)).toEqual(content);
  });

  it('puts the folders of all branches and tags on disk after a push', async () => {
    mkdirSync(join(repoPath, 'refs/heads/feature'), { recursive: true });
    const open = spyOn(fsPromises, 'open');
    await syncRefs(repoPath);
    expect(open.mock.calls.map(([path]) => String(path).replace(repoPath, '')).sort()).toEqual(['', '/refs', '/refs/heads', '/refs/heads/feature', '/refs/tags']);
    open.mockRestore();
  });

  it('accepts that git removes an empty branch folder meanwhile, but not that the repository is gone', async () => {
    const folder = join(repoPath, 'refs/heads/feature');
    mkdirSync(folder, { recursive: true });
    const realOpen = fsPromises.open;
    const open = spyOn(fsPromises, 'open').mockImplementation((path, ...rest) => {
      if (path === folder) rmSync(folder, { recursive: true });
      return realOpen(path, ...rest);
    });
    await syncRefs(repoPath);
    open.mockRestore();
    expect(existsSync(folder)).toBe(false);

    rmSync(repoPath, { recursive: true });
    expect(await syncRefs(repoPath).catch((err: unknown) => err)).toMatchObject({ code: 'ENOENT' });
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
    // Creating a stack reads the manifest and adds one entry to it. If two users create a stack at
    // the same time and both read the manifest before either commit, the second commit removes the first entry.
    // Reading it inside the commit callback prevents that, because only one callback runs at a time.
    const author = { name: 'test', email: 'test@test.com' };

    function addStackCallback(stackName: string, host: string) {
      return async (readCommittedFile: (path: string) => Promise<string | undefined>) => {
        const current = (await readCommittedFile('manifest.yaml')) ?? 'stacks: {}\n';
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
    await commitFiles(repoPath, async (readCommittedFile) => {
      observedInsideCallback = await readCommittedFile('seed.txt');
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
      await commitFiles(repoPath, async (readCommittedFile) => {
        observed.push(await readCommittedFile(name));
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

    const attempt = commitFiles(repoPath, async (readCommittedFile) => ({
      files: [{ path: 'copy.txt', content: (await readCommittedFile('seed.txt')) ?? 'missing' }], message: 'copy', author,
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
    ['vendor/docker-compose.yml', 'vendor'],
    ['other/link/a/b.txt', 'other/link'],
    ['other/vendor', 'other/vendor'],
    ['other/deep', 'other/deep'],
  ])('refuses to write %s over something else, and names what is there', async (path, taken) => {
    const attempt = commitFiles(repoPath, () => ({ files: [{ path, content: 'x' }], message: 'overwrite', author }));

    expect(await attempt.catch((err: unknown) => err)).toMatchObject({ code: 'stacks_path_refused', message: stacksPathTakenMessage(taken, 'save') });
    expect(headEntries(repoPath)).toEqual(before);
  });

  it.each(['', '/a', 'plex//a', 'plex/'])('refuses to write the path %j, which has an empty part', async (path) => {
    const attempt = commitFiles(repoPath, () => ({ files: [{ path, content: 'x' }], message: 'save', author }));

    expect(await attempt.catch((err: unknown) => err)).toBeInstanceOf(Error);
    expect(headEntries(repoPath)).toEqual(before);
  });

  it.each([
    ['plex/caf\xe9.txt', 'plex/docker-compose.yml', 'plex/caf\uFFFD.txt'],
    ['plex/a\\b.txt', 'plex/docker-compose.yml', 'plex/a\\b.txt'],
    ['\xe9/a.txt', 'plex/docker-compose.yml', '\uFFFD'],
  ])('refuses to rewrite the folder that holds %j, a name with an unsupported character, to save %s', async (oldName, path, shown) => {
    seedForeignFiles(repoPath, [], { [oldName]: '100644' });
    const seeded = await getLog(repoPath, 1);
    const attempt = commitFiles(repoPath, () => ({ files: [{ path, content: 'x' }], message: 'save', author }));

    expect(await attempt.catch((err: unknown) => err)).toMatchObject({ code: 'stacks_path_refused', message: stacksNameUnsupportedMessage(shown, 'save') });
    expect(await getLog(repoPath, 1)).toEqual(seeded);
  });

  it('saves when a name that is not valid UTF-8 is in a folder it does not rewrite, and keeps that folder', async () => {
    seedForeignFiles(repoPath, [], { 'other/caf\xe8.txt': '100644', 'other/caf\xe9.txt': '100644' });
    const otherFolder = () => Bun.spawnSync(['git', '--git-dir', repoPath, 'rev-parse', 'HEAD:other']).stdout.toString();
    const seeded = otherFolder();
    await commitFiles(repoPath, () => ({ files: [{ path: 'plex/docker-compose.yml', content: 'changed' }], message: 'save', author }));

    expect(await readFileFromRepo(repoPath, 'plex/docker-compose.yml')).toBe('changed');
    expect(otherFolder()).toBe(seeded);
  });

  it('commits an empty tree when the last file is removed', async () => {
    const emptied = join(testDir, 'emptied.git');
    await initBareRepo(emptied);
    await commitFiles(emptied, () => ({ files: [{ path: 'a/b.txt', content: 'x' }], message: 'add', author }));
    await commitFiles(emptied, () => ({ files: [], filesToDelete: ['a/b.txt'], message: 'delete', author }));

    expect(await listFilesInRepo(emptied)).toEqual([]);
  });
});
