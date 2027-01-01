import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { StacksRepositoryRecord } from '@/lib/database/repositories/stacks-repository-record';
import { loadGitConfig } from '@/lib/config/git-config';
import { STACKS_ACTION_REFUSED_MESSAGE } from '@/lib/errors/server-fn-error-copy';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';
import { checkCommit, commitFiles, FileNotFoundError, initBareRepo, readFileFromRepo, withRepoLock, type CommitCallback } from '@/lib/git/repo';
import { MANIFEST, serializeManifest } from '@/lib/stacks/stack-repo-layout';

const ID_FILE = 'homelab-manager-id';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Returns the folder of the stacks repository, or throws when it does not hold the one the database records. */
export async function openStacksRepository(): Promise<string> {
  const { repoPath } = loadGitConfig();
  const recordedId = await (await connectRecord()).getId();
  if (recordedId === null) return await changeStacksRepository((path) => Promise.resolve(path));
  await requireRepository(repoPath, recordedId);
  return repoPath;
}

/** Runs a write under the repository lock, right after checking the repository again. */
export async function changeStacksRepository<T>(change: (repoPath: string, recordedId: string | null) => Promise<T>): Promise<T> {
  const { repoPath } = loadGitConfig();
  const record = await connectRecord();
  return await withRepoLock(repoPath, async () => {
    let recordedId = await record.getId();
    if (recordedId === null) {
      await record.claim(await adoptRepository(repoPath));
      recordedId = await record.getId();
    }
    await requireRepository(repoPath, recordedId);
    return await change(repoPath, recordedId);
  });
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

/** Throws when `commitToStacksRepository` would refuse this change. For a change that follows a step nobody can undo. */
export async function checkStacksCommit(callback: CommitCallback): Promise<void> {
  await changeStacksRepository((repoPath) => checkCommit(repoPath, callback));
}

async function connectRecord(): Promise<StacksRepositoryRecord> {
  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { StacksRepositoryRecord } = await import('@/lib/database/repositories/stacks-repository-record');
  const dbClient = await databaseConnectionManager.getClient(loadDatabaseConfig());
  return new StacksRepositoryRecord(dbClient.getPool());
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
  return id;
}

function refuse(repoPath: string, cause: unknown): TaggedServerError {
  console.error(`[StacksRepository] ${repoPath} is not usable: ${cause instanceof Error ? cause.message : String(cause)}`);
  return new TaggedServerError('stacks_repository_missing', STACKS_ACTION_REFUSED_MESSAGE);
}
