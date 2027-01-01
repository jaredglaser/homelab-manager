import { describe, it, test, expect, beforeEach, afterEach, spyOn, type Mock } from 'bun:test';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { Glob } from 'bun';
import git from 'isomorphic-git';
import { headEntries, seedForeignFiles } from '@/lib/test/foreign-files';
import { getTestTmpDir } from '@/lib/test/tmp-dir';
import { mockStacksRepositoryRecord, recordedRepository, resetRecordedRepository } from '@/lib/test/stacks-repository-record';
import { commitFiles, getLog, initBareRepo, readFileFromRepo } from '@/lib/git/repo';
import { changeStacksRepository, commitToStacksRepository, openStacksRepository } from '../stacks-repository';

mockStacksRepositoryRecord();

const author = { name: 'test', email: 'test@test.com' };
const PLEX_MANIFEST = 'stacks:\n  plex:\n    host: alpha\n    autoDeploy: false\n';
const failureOf = (work: Promise<unknown>): Promise<unknown> => work.then(() => 'no failure', (err: unknown) => err);
const REFUSED = { code: 'stacks_repository_missing' };

describe('stacks repository', () => {
  let reposDir: string;
  let repoPath: string;
  let idFile: string;
  let errorSpy: Mock<typeof console.error>;

  /** A repository as a version without the ID file left it. */
  async function seedOldRepository(path = repoPath): Promise<string> {
    await initBareRepo(path);
    return await commitFiles(path, () => ({ files: [{ path: 'manifest.yaml', content: PLEX_MANIFEST }], message: 'seed', author }));
  }

  const readId = (path = repoPath) => readFileSync(join(path, 'homelab-manager-id'), 'utf8').trim();
  const manifest = () => readFileFromRepo(repoPath, 'manifest.yaml');

  beforeEach(() => {
    reposDir = mkdtempSync(join(getTestTmpDir(), 'stacks-repository-'));
    process.env.GIT_REPOS_DIR = reposDir;
    repoPath = join(reposDir, 'stacks.git');
    idFile = join(repoPath, 'homelab-manager-id');
    resetRecordedRepository();
    errorSpy = spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    rmSync(reposDir, { recursive: true, force: true });
    delete process.env.GIT_REPOS_DIR;
  });

  describe('with nothing recorded', () => {
    it('creates an empty repository, and leaves it alone on the next visit', async () => {
      expect(await openStacksRepository()).toBe(repoPath);
      expect(await manifest()).toBe('stacks: {}\n');
      expect(readId()).toBe(String(recordedRepository.id));

      await openStacksRepository();
      expect(await getLog(repoPath)).toHaveLength(1);
      expect(readId()).toBe(String(recordedRepository.id));
    });

    it('takes the repository it finds, history included', async () => {
      const head = await seedOldRepository();
      await openStacksRepository();

      expect((await getLog(repoPath)).map((entry) => entry.oid)).toEqual([head]);
      expect(await manifest()).toBe(PLEX_MANIFEST);
      expect(readId()).toBe(String(recordedRepository.id));
    });

    it('creates one repository and one record for two first visits at the same moment', async () => {
      const claims: string[] = [];
      const { claim } = recordedRepository;
      recordedRepository.claim = async (id) => { claims.push(id); await claim(id); };

      await Promise.all([openStacksRepository(), openStacksRepository(), commitToStacksRepository(() => ({ files: [], message: 'x', author }))]);

      expect(claims).toEqual([readId()]);
      expect((await getLog(repoPath)).map((entry) => entry.message)).toEqual(['x', 'Initialize stacks repository']);
    });

    it('records the ID already in the file after a crash before the row was written', async () => {
      recordedRepository.claim = () => Promise.reject(new Error('connection lost'));
      expect(String(await failureOf(openStacksRepository()))).toContain('connection lost');
      const id = readId();

      recordedRepository.claim = (value) => { recordedRepository.id = value; return Promise.resolve(); };
      await openStacksRepository();

      expect(String(recordedRepository.id)).toBe(String(id));
      expect(readId()).toBe(id);
      expect(await getLog(repoPath)).toHaveLength(1);
    });

    it('keeps the history on main when HEAD names a branch that is not there', async () => {
      const head = await seedOldRepository();
      writeFileSync(join(repoPath, 'HEAD'), 'ref: refs/heads/master\n');
      await openStacksRepository();

      expect((await getLog(repoPath)).map((entry) => entry.oid)).toEqual([head]);
      expect(await manifest()).toBe(PLEX_MANIFEST);
    });

    it('keeps a main branch that git packed', async () => {
      const head = await seedOldRepository();
      rmSync(join(repoPath, 'refs/heads/main'));
      writeFileSync(join(repoPath, 'packed-refs'), `# pack-refs with: peeled fully-peeled sorted \n${head} refs/heads/main\n`);
      await openStacksRepository();
      expect((await getLog(repoPath)).map((entry) => entry.oid)).toEqual([head]);
    });

    const branchFile = (name: string) => join(repoPath, 'refs/heads', name);
    it('refuses a folder that holds files but no main branch, touches nothing, and logs what to do', async () => {
      await initBareRepo(repoPath);
      const before = readdirSync(repoPath, { recursive: true }).sort();
      expect(await failureOf(openStacksRepository())).toMatchObject(REFUSED);

      expect(readdirSync(repoPath, { recursive: true }).sort()).toEqual(before);
      expect(readdirSync(reposDir)).toEqual(['stacks.git']);
      expect(errorSpy.mock.calls.flat().join(' ')).toContain('delete the folder and open Stacks again');
    });

    it('creates the repository in an empty folder', async () => {
      mkdirSync(repoPath);
      await openStacksRepository();
      expect(await manifest()).toBe('stacks: {}\n');
    });

    it('leaves nothing in the folder when a creation stops halfway, and starts again on the next visit', async () => {
      const building = `${repoPath}.new`;
      await initBareRepo(building);
      writeFileSync(join(building, 'left-by-a-crash'), '');
      const writeCommit = spyOn(git, 'writeCommit').mockRejectedValueOnce(new Error('ENOSPC'));
      expect(await failureOf(openStacksRepository())).toMatchObject(REFUSED);
      writeCommit.mockRestore();
      expect(existsSync(repoPath)).toBe(false);

      await openStacksRepository();
      expect(readdirSync(reposDir)).toEqual(['stacks.git']);
      expect(existsSync(join(repoPath, 'left-by-a-crash'))).toBe(false);
      expect(await getLog(repoPath)).toHaveLength(1);
    });

    test.each<[string, (head: string) => void]>([
      ['an empty main', () => { writeFileSync(branchFile('main'), ''); }],
      ['an empty main beside an older packed one', (head) => {
        writeFileSync(branchFile('main'), '');
        writeFileSync(join(repoPath, 'packed-refs'), `${head} refs/heads/main\n`);
      }],
      ['no refs folder', () => { rmSync(join(repoPath, 'refs'), { recursive: true }); }],
      ['only a master branch', () => { renameSync(branchFile('main'), branchFile('master')); }],
      ['only a packed master branch and no objects', (head) => {
        rmSync(branchFile('main'));
        rmSync(join(repoPath, 'objects'), { recursive: true });
        writeFileSync(join(repoPath, 'packed-refs'), `${head} refs/heads/master\n`);
      }],
      ['a manifest that a partial clone left out', () => {
        const oid = createHash('sha1').update(`blob ${PLEX_MANIFEST.length}\0${PLEX_MANIFEST}`).digest('hex');
        rmSync(join(repoPath, 'objects', oid.slice(0, 2), oid.slice(2)));
      }],
      ['a repository in a subfolder', () => { renameSync(repoPath, `${repoPath}.tmp`); mkdirSync(repoPath); renameSync(`${repoPath}.tmp`, join(repoPath, 'stacks.git')); }],
      ['a working clone', () => { renameSync(repoPath, `${repoPath}.tmp`); mkdirSync(repoPath); renameSync(`${repoPath}.tmp`, join(repoPath, '.git')); }],
      ['a main whose commit is gone', () => { rmSync(join(repoPath, 'objects'), { recursive: true }); }],
    ])('refuses history with %s, and changes and records nothing', async (_label, damage) => {
      damage(await seedOldRepository());
      const files = () => readdirSync(repoPath, { recursive: true }).sort();
      const before = files();
      expect(await failureOf(openStacksRepository())).toMatchObject(REFUSED);

      expect(files()).toEqual(before);
      expect(recordedRepository.id).toBeNull();
      expect(errorSpy.mock.calls.flat().join(' ')).toContain('is not usable: ');
    });

    it.each(['', '\0\0', 'x'.repeat(5000)])('writes a new ID over a file that holds no ID (case %#)', async (content) => {
      await seedOldRepository();
      writeFileSync(idFile, content);
      await openStacksRepository();

      expect(readId()).toMatch(/^[0-9a-f-]{36}$/);
      expect(readId()).toBe(String(recordedRepository.id));
    });

    test.each<[string, () => Promise<void>]>([
      ['the folder', async () => symlinkSync(repoPath, repoPath)],
      ['its config', async () => { await seedOldRepository(); rmSync(join(repoPath, 'config')); symlinkSync('config', join(repoPath, 'config')); }],
      ['its HEAD', async () => { await seedOldRepository(); rmSync(join(repoPath, 'HEAD')); symlinkSync('HEAD', join(repoPath, 'HEAD')); }],
      ['its branch', async () => {
        await seedOldRepository();
        const branch = join(repoPath, 'refs/heads/main');
        rmSync(branch);
        symlinkSync('main', branch);
      }],
      ['its packed branches', async () => {
        await seedOldRepository();
        rmSync(join(repoPath, 'refs/heads/main'));
        symlinkSync('packed-refs', join(repoPath, 'packed-refs'));
      }],
      ['its ID file', async () => { await seedOldRepository(); symlinkSync('homelab-manager-id', idFile); }],
    ])('creates and records nothing when %s cannot be read, and logs why', async (_label, breakRepository) => {
      await breakRepository();
      const hadBranch = existsSync(join(repoPath, 'refs/heads/main'));
      expect(await failureOf(openStacksRepository())).toMatchObject(REFUSED);

      expect(recordedRepository.id).toBeNull();
      expect(existsSync(join(repoPath, 'refs/heads/main'))).toBe(hadBranch);
      expect(errorSpy.mock.calls.flat().join(' ')).toMatch(/is not usable: .*(ELOOP|EEXIST)/);
    });
  });

  describe('with a repository recorded', () => {
    let away: string;

    beforeEach(async () => {
      await seedOldRepository();
      await openStacksRepository();
      away = join(reposDir, 'away.git');
    });

    async function expectRefused(): Promise<void> {
      expect(await failureOf(openStacksRepository())).toMatchObject(REFUSED);
      const change = () => Promise.reject(new Error('the change ran'));
      expect(await failureOf(changeStacksRepository(change))).toMatchObject(REFUSED);
    }

    it('refuses a missing folder without creating it, and opens the repository once it is back', async () => {
      const head = await getLog(repoPath);
      renameSync(repoPath, away);
      await expectRefused();
      expect(readdirSync(reposDir)).toEqual(['away.git']);

      renameSync(away, repoPath);
      expect(await openStacksRepository()).toBe(repoPath);
      expect(await getLog(repoPath)).toEqual(head);
    });

    it('refuses an empty folder and writes nothing to it', async () => {
      renameSync(repoPath, away);
      mkdirSync(repoPath);
      await expectRefused();
      expect(readdirSync(repoPath)).toEqual([]);
    });

    it('refuses the recorded repository when only its ID file is gone, and does not write a new one', async () => {
      rmSync(idFile);
      await expectRefused();
      expect(existsSync(idFile)).toBe(false);
    });

    it('refuses another repository, with or without an ID', async () => {
      renameSync(repoPath, away);
      await seedOldRepository();
      await expectRefused();
      writeFileSync(idFile, 'another-id\n');
      await expectRefused();
      expect(await getLog(repoPath)).toHaveLength(1);
    });

    it('refuses a repository whose objects cannot be read, and logs why', async () => {
      rmSync(join(repoPath, 'objects'), { recursive: true });
      await expectRefused();
      expect(errorSpy).toHaveBeenCalled();
    });

    it('opens a repository with a backslash in a file name, and commits next to the folder that holds it', async () => {
      seedForeignFiles(repoPath, [], { 'plex/a\\b.txt': '100644' });
      const oddFile = headEntries(repoPath).get('plex/a\\b.txt');
      await commitToStacksRepository(() => ({ files: [{ path: 'arr/docker-compose.yml', content: 'services: {}' }], message: 'add', author }));

      expect(await openStacksRepository()).toBe(repoPath);
      expect(headEntries(repoPath).get('plex/a\\b.txt')).toBe(oddFile);
    });

    it('opens a repository with a backslash in a file name next to the manifest', async () => {
      seedForeignFiles(repoPath, [], { 'a\\b.txt': '100644' });
      expect(await openStacksRepository()).toBe(repoPath);
    });

    it.each(['..', '.', '.git', '.GIT', '../../x', 'plex/evil'])('refuses a repository with an entry named %s, also next to a name with a backslash', async (name) => {
      const oid = Buffer.from(headEntries(repoPath).get('manifest.yaml')!.split(' ')[1], 'hex');
      const entries = ['a\\b.txt', name, 'manifest.yaml'].flatMap((path) => [Buffer.from(`100644 ${path}\0`), oid]);
      const { stdout } = Bun.spawnSync(['git', '--git-dir', repoPath, 'hash-object', '-t', 'tree', '-w', '--literally', '--stdin'], { stdin: Buffer.concat(entries) });
      const tree = stdout.toString().trim();
      const commit = await git.writeCommit({
        fs, gitdir: repoPath,
        commit: {
          message: 'odd', tree, parent: [],
          author: { ...author, timestamp: 0, timezoneOffset: 0 }, committer: { ...author, timestamp: 0, timezoneOffset: 0 },
        },
      });
      await git.writeRef({ fs, gitdir: repoPath, ref: 'refs/heads/main', value: commit, force: true });

      await expectRefused();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`"${name}"`));
    });

    it('checks again inside the lock, right before a commit', async () => {
      await openStacksRepository();
      renameSync(repoPath, away);
      const callback = () => ({ files: [{ path: 'a', content: 'a' }], message: 'late', author });
      expect(await failureOf(commitToStacksRepository(callback))).toMatchObject(REFUSED);

      expect(existsSync(repoPath)).toBe(false);
      expect(await getLog(away)).toHaveLength(1);
    });

    it('refuses a commit whose storage went away while it was written', async () => {
      const callback = () => {
        renameSync(repoPath, away);
        return { files: [{ path: 'a', content: 'a' }], message: 'lost', author };
      };
      expect(await failureOf(commitToStacksRepository(callback))).toMatchObject(REFUSED);
      expect(await getLog(away)).toHaveLength(1);
    });

    it('returns the result of a push that landed, also when the storage goes away right after it', async () => {
      const landed = await changeStacksRepository(() => { renameSync(repoPath, away); return Promise.resolve('landed'); });
      expect(landed).toBe('landed');
    });

    it('stays the same repository when its history is replaced', async () => {
      const id = recordedRepository.id;
      rmSync(join(repoPath, 'refs/heads/main'));
      await commitFiles(repoPath, () => ({ files: [{ path: 'manifest.yaml', content: 'stacks: {}\n' }], message: 'new root', author }));

      expect(await openStacksRepository()).toBe(repoPath);
      expect(String(recordedRepository.id)).toBe(String(id));
    });

    it('starts over with an empty repository when the row and the folder are both gone', async () => {
      rmSync(repoPath, { recursive: true });
      recordedRepository.id = null;
      await openStacksRepository();
      expect(await manifest()).toBe('stacks: {}\n');
    });

    it('takes the ID of a restored folder when the database came back without a row', async () => {
      const id = readId();
      recordedRepository.id = null;
      await openStacksRepository();
      expect(String(recordedRepository.id)).toBe(String(id));
    });

    it('refuses the real storage after a first start without it, until starting over takes it', async () => {
      cpSync(repoPath, away, { recursive: true });
      rmSync(join(away, 'homelab-manager-id'));
      rmSync(repoPath, { recursive: true });
      resetRecordedRepository();
      await openStacksRepository();
      expect(await manifest()).toBe('stacks: {}\n');

      rmSync(repoPath, { recursive: true });
      renameSync(away, repoPath);
      await expectRefused();

      recordedRepository.id = null;
      await openStacksRepository();
      expect(await manifest()).toBe(PLEX_MANIFEST);
    });
  });
});

test('only the stacks repository module finds the folder, creates it or commits to it', async () => {
  const seam = /\b(?:loadGitConfig|GIT_REPOS_DIR|initBareRepo|commitFiles|withRepoLock|writeRef)\b|stacks\.git\b|STACKS_REPO_NAME(?:\}|\s*\+)/;
  const users: string[] = [];
  for await (const file of new Glob('{src,server,scripts}/**/*.{ts,tsx,js,mjs}').scan('.')) {
    if (/__tests__|src\/lib\/test\//.test(file)) continue;
    if (seam.test(await Bun.file(file).text())) users.push(file);
  }
  expect(users.sort()).toEqual(['scripts/e2e-auth-server.ts', 'src/lib/config/env.ts', 'src/lib/config/git-config.ts', 'src/lib/git/repo.ts', 'src/lib/git/stacks-repository.ts']);
});
