import { randomUUID } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { StacksRepositoryRecord } from '@/lib/database/repositories/stacks-repository-record';
import { loadGitConfig } from '@/lib/config/git-config';
import { STACKS_ACTION_REFUSED_MESSAGE } from '@/lib/errors/server-fn-error-copy';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';
import { commitFiles, FileNotFoundError, initBareRepo, isNewRepo, readFileFromRepo, readIfPresent, withRepoLock, type CommitCallback } from '@/lib/git/repo';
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

/** Runs a write under the repository lock, and checks the repository right before and right after it. */
export async function changeStacksRepository<T>(change: (repoPath: string) => Promise<T>): Promise<T> {
  const { repoPath } = loadGitConfig();
  const record = await connectRecord();
  return await withRepoLock(repoPath, async () => {
    let recordedId = await record.getId();
    if (recordedId === null) {
      await record.claim(await adoptRepository(repoPath));
      recordedId = await record.getId();
    }
    await requireRepository(repoPath, recordedId);
    const result = await change(repoPath);
    // isomorphic-git creates missing folders, so a commit into an empty mount point reports success.
    await requireRepository(repoPath, recordedId);
    return result;
  });
}

export async function commitToStacksRepository(callback: CommitCallback): Promise<string> {
  return await changeStacksRepository((repoPath) => commitFiles(repoPath, callback));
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
    const isNew = await isNewRepo(repoPath);
    await initBareRepo(repoPath);
    if (isNew) {
      await commitFiles(repoPath, () => ({
        files: [{ path: MANIFEST, content: serializeManifest({ stacks: {} }) }],
        message: 'Initialize stacks repository',
        author: { name: 'homelab-manager', email: 'homelab-manager@localhost' },
      }));
    }
    return (await readId(repoPath)) ?? (await writeId(repoPath));
  } catch (err) {
    throw refuse(repoPath, err);
  }
}

async function requireRepository(repoPath: string, recordedId: string | null): Promise<void> {
  try {
    const id = await readId(repoPath);
    if (id !== recordedId) throw new Error(`its ID is ${id ?? 'missing'}, the database records ${recordedId}`);
    await readFileFromRepo(repoPath, MANIFEST);
  } catch (err) {
    if (!(err instanceof FileNotFoundError)) throw refuse(repoPath, err);
  }
}

async function readId(repoPath: string): Promise<string | null> {
  const id = (await readIfPresent(join(repoPath, ID_FILE)))?.trim();
  return id !== undefined && UUID.test(id) ? id : null;
}

async function writeId(repoPath: string): Promise<string> {
  const id = randomUUID();
  const file = join(repoPath, ID_FILE);
  await writeFile(`${file}.new`, `${id}\n`, { flush: true });
  await rename(`${file}.new`, file);
  return id;
}

function refuse(repoPath: string, cause: unknown): TaggedServerError {
  console.error(`[StacksRepository] ${repoPath} is not usable: ${cause instanceof Error ? cause.message : String(cause)}`);
  return new TaggedServerError('stacks_repository_missing', STACKS_ACTION_REFUSED_MESSAGE);
}
