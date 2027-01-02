import git, { Errors } from 'isomorphic-git';
import type { TreeEntry } from 'isomorphic-git';
import * as fs from 'node:fs';
import { existsSync, mkdirSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { stacksNameUnsupportedMessage, stacksPathTakenMessage, type CommitAction } from '@/lib/errors/server-fn-error-copy';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';

/** Thrown when a requested file or path does not exist in the git tree. */
export class FileNotFoundError extends Error {
  constructor(path: string) {
    super(`File not found: ${path}`);
    this.name = 'FileNotFoundError';
  }
}

const repoLocks = new Map<string, Promise<void>>();

/**
 * Serializes repo mutations via an in-memory promise chain, so it only guards
 * callers within this process. A second app instance writing to the same bare
 * repo is not protected: run one web instance per git data directory.
 */
export async function withRepoLock<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
  const previous = repoLocks.get(repoPath) ?? Promise.resolve();
  let release: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  repoLocks.set(repoPath, current);
  await previous;
  try {
    return await fn();
  } finally {
    release!();
  }
}

/** Some network shares answer with one of these, because they cannot put a folder on disk. */
const NOT_SUPPORTED = new Set<unknown>(['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']);

/**
 * Puts the names in a folder on disk. A new or renamed file reaches the disk seconds after the call that made it,
 * even when its content is already there. A power cut before that takes the change back.
 */
export async function syncFolder(path: string): Promise<void> {
  const folder = await open(path);
  try {
    await folder.sync();
  } catch (err) {
    if (!(err instanceof Error && 'code' in err && NOT_SUPPORTED.has(err.code))) throw err;
    console.error(`[Git] The storage of ${path} cannot put a folder on disk, so a power cut in the next seconds can undo the last change:`, err);
  } finally {
    await folder.close();
  }
}

/** Puts all branches and tags on disk. Git doesn't do this itself after it gives them their new commit. */
export async function syncRefs(repoPath: string): Promise<void> {
  // This folder holds the packed branches, which change when a branch is deleted.
  await syncFolder(repoPath);
  await syncFolderTree(`${repoPath}/refs`);
}

async function syncFolderTree(path: string): Promise<void> {
  try {
    await syncFolder(path);
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory()) await syncFolderTree(`${path}/${entry.name}`);
    }
  } catch (err) {
    // Git's own cleanup runs beside the app and removes folders that became empty.
    if (!isNotFound(err)) throw err;
  }
}

function isNotFound(err: unknown): boolean {
  return err instanceof Error && 'code' in err && err.code === 'ENOENT';
}

/** Writes a file so that a power cut leaves either the old or the new content, never an empty or half-written file. */
async function writeDurably(repoPath: string, path: string, data: string | Uint8Array): Promise<void> {
  const unfinished = `${repoPath}/homelab-manager-unfinished-write`;
  // After a power cut on btrfs, a leftover can be the same file as an object in the repository. Writing into it would damage that object.
  await rm(unfinished, { force: true });
  await writeFile(unfinished, data, { flag: 'wx', flush: true });
  await mkdir(dirname(path), { recursive: true });
  await rename(unfinished, path);
}

async function pointHeadToMain(repoPath: string): Promise<void> {
  const path = `${repoPath}/HEAD`;
  const main = 'ref: refs/heads/main\n';
  const head = await readFile(path, 'utf8').catch((err: unknown) => {
    if (isNotFound(err)) return null;
    throw err;
  });
  if (head !== main) await writeDurably(repoPath, path, main);
}

/** The file functions isomorphic-git writes with. It flushes nothing itself. Use it only inside `withRepoLock`. */
function durableFs(repoPath: string) {
  return {
    promises: {
      ...fs.promises,
      writeFile: (path: string, data: string | Uint8Array) => writeDurably(repoPath, path, data),
    },
  };
}

/** Safe to run again on a repository that is already there. */
export async function initBareRepo(repoPath: string): Promise<void> {
  if (!existsSync(repoPath)) {
    mkdirSync(repoPath, { recursive: true });
  }

  await git.init({ fs: durableFs(repoPath), dir: repoPath, bare: true, defaultBranch: 'main' });
  // git.init does nothing when a config is there, so a HEAD that a crash left out would stay missing.
  await pointHeadToMain(repoPath);
}

/** The commit HEAD points to, or null in a repository without commits. Throws when HEAD itself is missing or unreadable. */
export async function resolveHead(repoPath: string): Promise<string | null> {
  await readFile(`${repoPath}/HEAD`);
  try {
    return await git.resolveRef({ fs, gitdir: repoPath, ref: 'HEAD' });
  } catch (err) {
    if (err instanceof Errors.NotFoundError) return null;
    throw err;
  }
}

export interface FileEntry {
  path: string;
  content: string;
}

export interface CommitPlan {
  files: FileEntry[];
  /**
   * Paths to remove. `plex` removes whatever has that name: a folder, file, link or submodule.
   * `plex/` removes only a folder. Anything else with that name stays, without an error.
   */
  filesToDelete?: string[];
  message: string;
  author: { name: string; email: string };
  /** Picks the words the user sees when the commit is refused. Without it they are about saving a stack. */
  action?: CommitAction;
}

/** Reads a file from the latest commit. Returns undefined when that commit has no such file. */
type ReadCommittedFile = (path: string) => Promise<string | undefined>;

/**
 * Decides what to commit. It runs while the repository is locked, so read files with `readCommittedFile` in here.
 * A file read earlier may be out of date, and committing it would undo someone else's change.
 */
export type CommitCallback = (readCommittedFile: ReadCommittedFile) => Promise<CommitPlan> | CommitPlan;

/** Call this only inside `withRepoLock`. Without the lock, two commits at the same time can lose one of them. */
export async function commitFiles(repoPath: string, callback: CommitCallback): Promise<string> {
  const parentCommit = await resolveHead(repoPath);

  const { files, filesToDelete, message, author, action = 'save' } = await callback(async (path) => {
    if (!parentCommit) return undefined;
    try {
      return await readFileFromRepo(repoPath, path, parentCommit);
    } catch (err) {
      if (err instanceof FileNotFoundError) return undefined;
      throw err;
    }
  });

  const changes: TreeChanges = new Map();
  for (const path of filesToDelete ?? []) changes.set(path, null);
  for (const { path, content } of files) {
    if (path.split('/').includes('')) throw new Error(`Cannot commit the file "${path}": a part of its path is empty`);
    changes.set(path, await git.writeBlob({ fs: durableFs(repoPath), gitdir: repoPath, blob: new TextEncoder().encode(content) }));
  }

  const treeOid = (await changeTree(repoPath, parentCommit, changes, action)) ?? (await git.writeTree({ fs: durableFs(repoPath), gitdir: repoPath, tree: [] }));

  const commitOid = await git.writeCommit({
    fs: durableFs(repoPath),
    gitdir: repoPath,
    commit: {
      message,
      tree: treeOid,
      parent: parentCommit ? [parentCommit] : [],
      author: {
        name: author.name,
        email: author.email,
        timestamp: Math.floor(Date.now() / 1000),
        timezoneOffset: 0,
      },
      committer: {
        name: author.name,
        email: author.email,
        timestamp: Math.floor(Date.now() / 1000),
        timezoneOffset: 0,
      },
    },
  });

  await git.writeRef({
    fs: durableFs(repoPath),
    gitdir: repoPath,
    ref: 'refs/heads/main',
    value: commitOid,
    force: true,
  });

  await pointHeadToMain(repoPath);
  await syncFolder(`${repoPath}/refs/heads`);

  return commitOid;
}

/**
 * Read a file's content from the repo at a given ref.
 * Note: `git.resolveRef` accepts both symbolic refs (e.g., 'HEAD', 'refs/heads/main')
 * and raw commit SHAs, so passing a commit OID directly works.
 */
export async function readFileFromRepo(
  repoPath: string,
  filePath: string,
  ref: string = 'HEAD',
): Promise<string> {
  const commitOid = await git.resolveRef({ fs, gitdir: repoPath, ref });
  const { tree } = await git.readTree({ fs, gitdir: repoPath, oid: commitOid });

  const parts = filePath.split('/');
  let currentTree = tree;

  // Navigate to parent directories
  for (let i = 0; i < parts.length - 1; i++) {
    const entry = currentTree.find((e) => e.path === parts[i] && e.type === 'tree');
    if (!entry) {
      throw new FileNotFoundError(filePath);
    }
    const subtree = await git.readTree({ fs, gitdir: repoPath, oid: entry.oid });
    currentTree = subtree.tree;
  }

  // Read the file blob
  const fileName = parts.at(-1);
  const fileEntry = currentTree.find((e) => e.path === fileName && e.type === 'blob');
  if (!fileEntry) {
    throw new FileNotFoundError(filePath);
  }

  const { blob } = await git.readBlob({ fs, gitdir: repoPath, oid: fileEntry.oid });
  return new TextDecoder().decode(blob);
}

/**
 * List files in the repo, optionally filtered by directory prefix.
 */
export async function listFilesInRepo(
  repoPath: string,
  prefix?: string,
  ref: string = 'HEAD',
): Promise<string[]> {
  const commitOid = await git.resolveRef({ fs, gitdir: repoPath, ref });
  const { tree } = await git.readTree({ fs, gitdir: repoPath, oid: commitOid });

  const allFiles = await collectFilePaths(repoPath, tree, '');

  if (prefix) {
    const normalizedPrefix = prefix.endsWith('/') ? prefix : `${prefix}/`;
    return allFiles.filter((f) => f.startsWith(normalizedPrefix));
  }

  return allFiles;
}

/** Recursively collect file paths from a tree. */
async function collectFilePaths(
  repoPath: string,
  tree: TreeEntry[],
  prefix: string,
): Promise<string[]> {
  const paths: string[] = [];

  for (const entry of tree) {
    const fullPath = prefix ? `${prefix}/${entry.path}` : entry.path;
    if (entry.type === 'blob') {
      paths.push(fullPath);
    } else if (entry.type === 'tree') {
      const subtree = await git.readTree({ fs, gitdir: repoPath, oid: entry.oid });
      const subPaths = await collectFilePaths(repoPath, subtree.tree, fullPath);
      paths.push(...subPaths);
    }
  }

  return paths;
}

const EXECUTABLE_MODE = '100755';

/** Maps each path to the ID of its new content in git, or to null when the path is to be removed. */
type TreeChanges = Map<string, string | null>;

/** Returns the ID of the changed folder, or null when nothing is left in it, because git does not store empty folders. */
async function changeTree(
  repoPath: string,
  oid: string | null,
  changes: TreeChanges,
  action: CommitAction,
  prefix = '',
): Promise<string | null> {
  const { tree } = oid
    ? await git.readTree({ fs, gitdir: repoPath, oid }).catch((err: unknown) => {
      if (err instanceof Errors.UnsafeFilepathError && err.data.filepath.includes('\\')) {
        throw refusedPath(stacksNameUnsupportedMessage(prefix + err.data.filepath, action));
      }
      throw err;
    })
    : { tree: [] };
  // isomorphic-git puts U+FFFD in place of bytes that are not valid UTF-8, as in names from old systems.
  // Any change in this folder writes all its names again. That would rename such a file, or lose one when two names become the same.
  const unsupported = tree.find((entry) => entry.path.includes('\uFFFD'));
  if (unsupported) throw refusedPath(stacksNameUnsupportedMessage(prefix + unsupported.path, action));

  const entries = new Map(tree.map((entry) => [entry.path, entry]));
  const folders = new Map<string, TreeChanges>();

  for (const [path, blob] of changes) {
    const slash = path.indexOf('/');
    if (path.endsWith('/') && slash === path.length - 1) {
      const folder = path.slice(0, slash);
      if (entries.get(folder)?.type === 'tree') entries.delete(folder);
    } else if (slash !== -1) {
      const folder = path.slice(0, slash);
      const inFolder: TreeChanges = folders.get(folder) ?? new Map<string, string | null>();
      folders.set(folder, inFolder.set(path.slice(slash + 1), blob));
    } else if (blob === null) {
      entries.delete(path);
    } else {
      const existing = entries.get(path);
      if (existing && existing.type !== 'blob') throw refusedPath(stacksPathTakenMessage(prefix + path, action));
      // A symbolic link becomes a normal file here. If it stayed a link, git would take the saved text as the path it points to.
      const mode = existing?.mode === EXECUTABLE_MODE ? EXECUTABLE_MODE : '100644';
      entries.set(path, { path, oid: blob, mode, type: 'blob' });
    }
  }

  for (const [name, folderChanges] of folders) {
    const existing = entries.get(name);
    if (existing && existing.type !== 'tree') {
      if ([...folderChanges.values()].every((blob) => blob === null)) continue;
      throw refusedPath(stacksPathTakenMessage(prefix + name, action));
    }
    const folderOid = await changeTree(repoPath, existing?.oid ?? null, folderChanges, action, `${prefix}${name}/`);
    if (folderOid) entries.set(name, { path: name, oid: folderOid, mode: '040000', type: 'tree' });
    else entries.delete(name);
  }

  return entries.size === 0 ? null : await git.writeTree({ fs: durableFs(repoPath), gitdir: repoPath, tree: [...entries.values()] });
}

function refusedPath(message: string): TaggedServerError {
  return new TaggedServerError('stacks_path_refused', message);
}

export interface LogEntry {
  oid: string;
  message: string;
  author: { name: string; email: string; timestamp: number };
}

/**
 * Get the commit log for the repository.
 */
export async function getLog(
  repoPath: string,
  depth: number = 20,
  ref: string = 'HEAD',
): Promise<LogEntry[]> {
  const commits = await git.log({ fs, gitdir: repoPath, ref, depth });
  return commits.map((c) => ({
    oid: c.oid,
    message: c.commit.message.trim(),
    author: {
      name: c.commit.author.name,
      email: c.commit.author.email,
      timestamp: c.commit.author.timestamp,
    },
  }));
}

/**
 * Diff two commits and return a list of changed file paths.
 * Compares the full trees of both commits.
 */
export async function diffCommits(
  repoPath: string,
  fromOid: string,
  toOid: string,
): Promise<string[]> {
  const fromCommit = await git.readCommit({ fs, gitdir: repoPath, oid: fromOid });
  const toCommit = await git.readCommit({ fs, gitdir: repoPath, oid: toOid });

  const fromTree = await git.readTree({ fs, gitdir: repoPath, oid: fromCommit.commit.tree });
  const toTree = await git.readTree({ fs, gitdir: repoPath, oid: toCommit.commit.tree });

  const fromFiles = await flattenTree(repoPath, fromTree.tree, '');
  const toFiles = await flattenTree(repoPath, toTree.tree, '');

  const changed: string[] = [];

  // Check for modified or added files
  for (const [path, oid] of toFiles) {
    const fromOidValue = fromFiles.get(path);
    if (fromOidValue !== oid) {
      changed.push(path);
    }
  }

  // Check for deleted files
  for (const [path] of fromFiles) {
    if (!toFiles.has(path)) {
      changed.push(path);
    }
  }

  return changed.sort((a, b) => a.localeCompare(b));
}

/** Flatten a tree into a Map<filePath, blobOid>. */
async function flattenTree(
  repoPath: string,
  tree: TreeEntry[],
  prefix: string,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();

  for (const entry of tree) {
    const fullPath = prefix ? `${prefix}/${entry.path}` : entry.path;
    if (entry.type === 'blob') {
      result.set(fullPath, entry.oid);
    } else if (entry.type === 'tree') {
      const subtree = await git.readTree({ fs, gitdir: repoPath, oid: entry.oid });
      const subFiles = await flattenTree(repoPath, subtree.tree, fullPath);
      for (const [k, v] of subFiles) {
        result.set(k, v);
      }
    }
  }

  return result;
}
