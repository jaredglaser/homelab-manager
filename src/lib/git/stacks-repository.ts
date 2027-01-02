import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Pool } from 'pg';
import type { DeployRepository, WaitingStack } from '@/lib/database/repositories/deploy-repository';
import type { StacksRepositoryRecord } from '@/lib/database/repositories/stacks-repository-record';
import { loadGitConfig } from '@/lib/config/git-config';
import { tagDatabaseAway } from '@/lib/database/database-away';
import { STACKS_ACTION_REFUSED_MESSAGE } from '@/lib/errors/server-fn-error-copy';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';
import { commitFiles, FileNotFoundError, initBareRepo, readFileFromRepo, resolveHead, syncFolder, syncRefs, withRepoLock, type CommitCallback } from '@/lib/git/repo';
import { queueChangedStacks } from '@/lib/git/post-receive-handler';
import { finishBeforeExit } from '@/lib/running-work';
import { MANIFEST, serializeManifest } from '@/lib/stacks/stack-repo-layout';

const ID_FILE = 'homelab-manager-id';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Returns the folder of the stacks repository, or throws when it does not hold the one the database records. */
export async function openStacksRepository(): Promise<string> {
  const { repoPath } = loadGitConfig();
  const recordedId = await tagDatabaseAway(async () => await (await connectRecord()).getId());
  if (recordedId === null) return await changeStacksRepository((path) => Promise.resolve(path));
  await requireRepository(repoPath, recordedId);
  return repoPath;
}

/** Runs a write under the repository lock, right after checking the repository again. */
export async function changeStacksRepository<T>(change: (repoPath: string, recordedId: string | null) => Promise<T>): Promise<T> {
  const { repoPath } = loadGitConfig();
  const record = await connectRecord();
  return await finishBeforeExit(withRepoLock(repoPath, async () => {
    let recordedId = await record.getId();
    if (recordedId === null) {
      await record.claim(await adoptRepository(repoPath));
      recordedId = await record.getId();
    }
    await requireRepository(repoPath, recordedId);
    // First, so that a push that was cut off is not taken to include this change.
    await queuePushedStacks(repoPath, record);
    return await change(repoPath, recordedId);
  }));
}

/**
 * Runs a git push and starts its deploys. Git gets its answer once they are in the queue, so a restart loses none of them.
 * Until then the database keeps the commit from before the push, and the next start finds the pushed stacks with it.
 */
export async function receivePush(receive: (repoPath: string) => Promise<Response>): Promise<Response> {
  const { resumeWaitingDeploys, startWaitingDeploys } = await import('@/lib/deploy/waiting-deploys');
  return await changeStacksRepository(async (repoPath) => {
    const record = await connectRecord();
    await record.setPushBase(await resolveHead(repoPath));
    try {
      const response = await receive(repoPath);
      // Here too, because git must not get its answer before this when the database goes away during the push.
      await syncRefs(repoPath);
      return response;
    } finally {
      try {
        startWaitingDeploys(await queuePushedStacks(repoPath, record));
      } catch (err) {
        console.error('[GitServer] The deploys of a push could not be written to the database yet:', err);
        void resumeWaitingDeploys();
      }
    }
  });
}

/** Finishes a push that was cut off before its deploys were in the queue. */
export async function finishInterruptedPush(): Promise<void> {
  if ((await (await connectRecord()).getPushBase()) !== null) await changeStacksRepository(() => Promise.resolve());
}

async function queuePushedStacks(repoPath: string, record: StacksRepositoryRecord): Promise<WaitingStack[]> {
  const before = await record.getPushBase();
  if (before === null) return [];
  // Before the deploys are saved. Otherwise, after a power cut, a host could run a version that the repository does not have.
  await syncRefs(repoPath);
  const after = await resolveHead(repoPath);
  const queued = after === null || after === before ? [] : await queueChangedStacks(repoPath, before, after, await connectDeploys());
  await record.setPushBase(null);
  return queued;
}

export async function commitToStacksRepository(callback: CommitCallback): Promise<string> {
  return await changeStacksRepository(async (repoPath, recordedId) => {
    try {
      return await commitFiles(repoPath, callback);
    } finally {
      // The disk or network share that holds the repository can be unmounted during a commit. isomorphic-git creates every
      // folder that is missing, so it then writes into an empty mount point and reports success. Without this check,
      // the user would believe that the change was saved.
      await requireRepository(repoPath, recordedId);
    }
  });
}

async function connectPool(): Promise<Pool> {
  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  return (await databaseConnectionManager.getClient(loadDatabaseConfig())).getPool();
}

async function connectRecord(): Promise<StacksRepositoryRecord> {
  const { StacksRepositoryRecord } = await import('@/lib/database/repositories/stacks-repository-record');
  return new StacksRepositoryRecord(await connectPool());
}

async function connectDeploys(): Promise<DeployRepository> {
  const { DeployRepository } = await import('@/lib/database/repositories/deploy-repository');
  return new DeployRepository(await connectPool());
}

/** Takes the repository in the folder, or creates an empty one, and returns its ID. */
async function adoptRepository(repoPath: string): Promise<string> {
  try {
    if (await hasMainBranch(repoPath)) {
      await requireManifest(repoPath, 'refs/heads/main');
      await initBareRepo(repoPath);
    } else {
      await createRepository(repoPath);
    }
    return (await readId(repoPath)) ?? (await writeId(repoPath));
  } catch (err) {
    throw refuse(repoPath, err);
  }
}

async function hasMainBranch(repoPath: string): Promise<boolean> {
  const main = await readIfPresent(join(repoPath, 'refs/heads/main'));
  if (main !== null) return main.trim() !== '';
  return / refs\/heads\/main$/m.test((await readIfPresent(join(repoPath, 'packed-refs'))) ?? '');
}

/** Built beside the folder and renamed, so a creation that stops halfway never looks like a repository. */
async function createRepository(repoPath: string): Promise<void> {
  if (existsSync(repoPath) && (await readdir(repoPath)).length > 0) {
    throw new Error('it holds files, but no main branch. If nothing was ever stored in it, delete the folder and open Stacks again.');
  }
  const building = `${repoPath}.new`;
  await rm(building, { recursive: true, force: true });
  await initBareRepo(building);
  await commitFiles(building, () => ({
    files: [{ path: MANIFEST, content: serializeManifest({ stacks: {} }) }],
    message: 'Initialize stacks repository',
    author: { name: 'homelab-manager', email: 'homelab-manager@localhost' },
  }));
  await rename(building, repoPath);
  await syncFolder(dirname(repoPath));
}

async function requireRepository(repoPath: string, recordedId: string | null): Promise<void> {
  try {
    const id = await readId(repoPath);
    if (id !== recordedId) throw new Error(`its ID is ${id ?? 'missing'}, the database records ${recordedId}`);
    await requireManifest(repoPath);
  } catch (err) {
    throw refuse(repoPath, err);
  }
}

/** A repository without a manifest has no stacks. Any other failure means its content cannot be read. */
async function requireManifest(repoPath: string, ref?: string): Promise<void> {
  try {
    await readFileFromRepo(repoPath, MANIFEST, ref);
  } catch (err) {
    if (!(err instanceof FileNotFoundError)) throw err;
  }
}

async function readId(repoPath: string): Promise<string | null> {
  const id = (await readIfPresent(join(repoPath, ID_FILE)))?.trim();
  return id !== undefined && UUID.test(id) ? id : null;
}

async function readIfPresent(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
    throw err;
  }
}

async function writeId(repoPath: string): Promise<string> {
  const id = randomUUID();
  await writeFile(join(repoPath, ID_FILE), `${id}\n`, { flush: true });
  await syncFolder(repoPath);
  return id;
}

function refuse(repoPath: string, cause: unknown): TaggedServerError {
  console.error(`[StacksRepository] ${repoPath} is not usable: ${cause instanceof Error ? cause.message : String(cause)}`);
  return new TaggedServerError('stacks_repository_missing', STACKS_ACTION_REFUSED_MESSAGE);
}
