import { describe, it, expect, beforeEach, afterEach, spyOn, type Mock } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getTestTmpDir } from '@/lib/test/tmp-dir';
import { mockStacksRepositoryRecord, resetRecordedRepository } from '@/lib/test/stacks-repository-record';
import { initBareRepo, commitFiles, getLog } from '@/lib/git/repo';
import { handleInfoRefs, handleUploadPack, handleReceivePack, removeLeftoverLocks } from '../git-server';

mockStacksRepositoryRecord();

describe('handleInfoRefs', () => {
  let testDir: string;
  let repoPath: string;

  beforeEach(async () => {
    testDir = mkdtempSync(join(getTestTmpDir(), 'git-server-'));
    repoPath = join(testDir, 'test.git');
    await initBareRepo(repoPath);
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should return info/refs for upload-pack service', async () => {
    await commitFiles(repoPath, () => ({
      files: [{ path: 'test.txt', content: 'hello' }],
      message: 'initial',
      author: { name: 'test', email: 'test@test.com' },
    }));

    const response = await handleInfoRefs(repoPath, 'git-upload-pack');
    expect(response.status).toBe(200);

    const contentType = response.headers.get('Content-Type');
    expect(contentType).toBe('application/x-git-upload-pack-advertisement');
  });

  it('should return info/refs for receive-pack service', async () => {
    await commitFiles(repoPath, () => ({
      files: [{ path: 'test.txt', content: 'hello' }],
      message: 'initial',
      author: { name: 'test', email: 'test@test.com' },
    }));

    const response = await handleInfoRefs(repoPath, 'git-receive-pack');
    expect(response.status).toBe(200);

    const contentType = response.headers.get('Content-Type');
    expect(contentType).toBe('application/x-git-receive-pack-advertisement');
  });

  it('serves and receives a repository that another user owns', async () => {
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1';
    try {
      for (const service of ['git-upload-pack', 'git-receive-pack']) {
        expect((await handleInfoRefs(repoPath, service)).status).toBe(200);
      }
    } finally {
      delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
    }
  });

  it('should return 400 for invalid service', async () => {
    const response = await handleInfoRefs(repoPath, 'invalid');
    expect(response.status).toBe(400);
  });

  it('should return 500 when git process fails', async () => {
    const response = await handleInfoRefs('/nonexistent/path', 'git-upload-pack');
    expect(response.status).toBe(500);
  });
});

describe('handleUploadPack', () => {
  let testDir: string;
  let repoPath: string;

  beforeEach(async () => {
    testDir = mkdtempSync(join(getTestTmpDir(), 'git-upload-'));
    repoPath = join(testDir, 'test.git');
    await initBareRepo(repoPath);
    await commitFiles(repoPath, () => ({
      files: [{ path: 'test.txt', content: 'hello' }],
      message: 'initial',
      author: { name: 'test', email: 'test@test.com' },
    }));
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should return 500 for empty request body', async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.close();
      },
    });

    const response = await handleUploadPack(repoPath, body);
    expect(response.status).toBe(500);
  });

  it('should return 500 when git process exits with non-zero code', async () => {
    const flushPkt = new TextEncoder().encode('0000');
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(flushPkt);
        controller.close();
      },
    });

    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const response = await handleUploadPack('/nonexistent/path', body);
    errorSpy.mockRestore();

    expect(response.status).toBe(500);
    expect(await response.text()).toBe('Internal server error');
  });

  it('should return 200 with correct Content-Type on success', async () => {
    // A flush packet (0000) is a valid minimal git-upload-pack request
    const flushPkt = new TextEncoder().encode('0000');
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(flushPkt);
        controller.close();
      },
    });

    const response = await handleUploadPack(repoPath, body);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('application/x-git-upload-pack-result');
    expect(response.headers.get('Cache-Control')).toBe('no-cache');
  });
});

describe('handleReceivePack', () => {
  let testDir: string;
  let repoPath: string;

  beforeEach(async () => {
    testDir = mkdtempSync(join(getTestTmpDir(), 'git-receive-'));
    repoPath = join(testDir, 'stacks.git');
    process.env.GIT_REPOS_DIR = testDir;
    resetRecordedRepository();
    await initBareRepo(repoPath);
    await commitFiles(repoPath, () => ({
      files: [{ path: 'test.txt', content: 'hello' }],
      message: 'initial',
      author: { name: 'test', email: 'test@test.com' },
    }));
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
    delete process.env.GIT_REPOS_DIR;
  });

  it('should return 500 for empty request body', async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.close();
      },
    });

    const response = await handleReceivePack(body);
    expect(response.status).toBe(500);
  });

  describe('with a lock that a power cut left behind', () => {
    const MINUTE = 60_000;
    let infoSpy: Mock<typeof console.info>;
    const writeLock = (name: string, ageMs: number) => {
      const lock = join(repoPath, name);
      writeFileSync(lock, '');
      const written = new Date(Date.now() - ageMs);
      utimesSync(lock, written, written);
      return lock;
    };

    beforeEach(() => { infoSpy = spyOn(console, 'info').mockImplementation(() => {}); });
    afterEach(() => { infoSpy.mockRestore(); });

    it('takes the push', async () => {
      const before = (await getLog(repoPath))[0].oid;
      const lock = writeLock('refs/heads/main.lock', 10 * MINUTE);
      const response = await handleReceivePack(new Response(pushRequest(before)).body);

      expect(await response.text()).toContain('ok refs/heads/main');
      expect((await getLog(repoPath))[0].oid).not.toBe(before);
      expect(existsSync(lock)).toBe(false);
    });

    it('removes the locks of every branch and of the packed branches, and no other file', async () => {
      mkdirSync(join(repoPath, 'refs/heads/feature'));
      const locks = ['HEAD.lock', 'packed-refs.lock', 'refs/heads/feature/x.lock'].map((name) => writeLock(name, 10 * MINUTE));
      const branch = writeLock('refs/heads/old', 10 * MINUTE);
      await removeLeftoverLocks(repoPath, () => Promise.resolve());
      expect(locks.filter((lock) => existsSync(lock))).toEqual([]);
      expect(existsSync(branch)).toBe(true);
    });

    it.each([['from a minute ago', MINUTE], ['from the future, because the clock came back wrong', -10 * MINUTE]])('keeps a lock %s', async (_label, age) => {
      const lock = writeLock('refs/heads/main.lock', age);
      await removeLeftoverLocks(repoPath, () => Promise.resolve());
      expect(existsSync(lock)).toBe(true);
    });

    it('keeps a lock that only looks old, because another one is there a moment later', async () => {
      const lock = writeLock('refs/heads/main.lock', 10 * MINUTE);
      await removeLeftoverLocks(repoPath, () => { writeLock('refs/heads/main.lock', 9 * MINUTE); return Promise.resolve(); });
      expect(existsSync(lock)).toBe(true);
    });
  });

  /** What git sends to push an empty commit on top of `parent` to main. */
  function pushRequest(parent: string): Uint8Array<ArrayBuffer> {
    const git = (args: string[], input = '') => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@test.com', '-C', repoPath, ...args], { input });
    const commit = git(['commit-tree', '-p', parent, '-m', 'pushed', `${parent}^{tree}`]).toString().trim();
    const pack = git(['pack-objects', '--stdout', '-q'], `${commit}\n`);
    const command = `${parent} ${commit} refs/heads/main\0report-status`;
    return new Uint8Array(Buffer.concat([Buffer.from(`${(command.length + 4).toString(16).padStart(4, '0')}${command}0000`), pack]));
  }
});

describe('request body size limit', () => {
  let testDir: string;
  let repoPath: string;

  beforeEach(async () => {
    testDir = mkdtempSync(join(getTestTmpDir(), 'git-size-'));
    repoPath = join(testDir, 'stacks.git');
    process.env.GIT_REPOS_DIR = testDir;
    resetRecordedRepository();
    await initBareRepo(repoPath);
    await commitFiles(repoPath, () => ({
      files: [{ path: 'test.txt', content: 'hello' }],
      message: 'initial',
      author: { name: 'test', email: 'test@test.com' },
    }));
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
    delete process.env.GIT_REPOS_DIR;
  });

  it('should return 413 when request body exceeds MAX_GIT_BODY_SIZE', async () => {
    // Create a stream that produces more than 50 MB
    const chunkSize = 1024 * 1024; // 1 MB chunks
    const totalChunks = 52; // 52 MB total
    let sent = 0;

    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent < totalChunks) {
          controller.enqueue(new Uint8Array(chunkSize));
          sent++;
        } else {
          controller.close();
        }
      },
    });

    const response = await handleReceivePack(body);
    expect(response.status).toBe(413);
    expect(await response.text()).toBe('Payload too large');
  });
});
