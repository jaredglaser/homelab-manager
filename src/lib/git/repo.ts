import git, { Errors } from 'isomorphic-git';
import type { TreeEntry } from 'isomorphic-git';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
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

/** Safe to run again on a repository that is already there. */
export async function initBareRepo(repoPath: string): Promise<void> {
  if (!existsSync(repoPath)) {
    mkdirSync(repoPath, { recursive: true });
  }

  await git.init({ fs, dir: repoPath, bare: true, defaultBranch: 'main' });
  // git.init does nothing when a config is there, so a HEAD that a crash left out would stay missing.
  writeFileSync(`${repoPath}/HEAD`, 'ref: refs/heads/main\n');
}

/** The commit HEAD points to, or null in a repository without commits. Throws when HEAD itself is missing or unreadable. */
async function resolveHead(repoPath: string): Promise<string | null> {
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

async function prepareCommit(repoPath: string, callback: CommitCallback) {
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
    changes.set(path, await git.writeBlob({ fs, gitdir: repoPath, blob: new TextEncoder().encode(content) }));
  }

  const treeOid = (await changeTree(repoPath, parentCommit, changes, action)) ?? (await git.writeTree({ fs, gitdir: repoPath, tree: [] }));
  return { parentCommit, treeOid, message, author };
}

/** Throws what `commitFiles` would throw for the same change, and commits nothing. */
export async function checkCommit(repoPath: string, callback: CommitCallback): Promise<void> {
  await prepareCommit(repoPath, callback);
}

/** Call this only inside `withRepoLock`. Without the lock, two commits at the same time can lose one of them. */
export async function commitFiles(repoPath: string, callback: CommitCallback): Promise<string> {
  const { parentCommit, treeOid, message, author } = await prepareCommit(repoPath, callback);

  const commitOid = await git.writeCommit({
    fs,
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
    fs,
    gitdir: repoPath,
    ref: 'refs/heads/main',
    value: commitOid,
    force: true,
  });

  writeFileSync(`${repoPath}/HEAD`, 'ref: refs/heads/main\n');

  return commitOid;
}

/** Names that git itself never accepts for a file or folder. */
const RESERVED_NAMES = new Set(['.', '..', '.git']);

/**
 * Lists the folder, or the root folder of the commit, that has this ID.
 * isomorphic-git refuses a whole folder when one name in it would be a problem on Windows, such as `a\b` or `...`.
 * Git itself stores such names, and nothing here writes them to a disk, so git lists the folder then.
 */
async function readFolder(repoPath: string, oid: string): Promise<TreeEntry[]> {
  try {
    return (await git.readTree({ fs, gitdir: repoPath, oid })).tree;
  } catch (err) {
    if (!(err instanceof Errors.UnsafeFilepathError)) throw err;
    const entries = await listWithGit(repoPath, oid);
    const refused = entries.find(({ path }) => path.includes('/') || RESERVED_NAMES.has(path.toLowerCase()));
    if (refused) throw new Errors.UnsafeFilepathError(refused.path);
    return entries;
  }
}

async function listWithGit(repoPath: string, oid: string): Promise<TreeEntry[]> {
  // Without --no-replace-objects, git follows refs/replace and could list another folder than isomorphic-git reads.
  const args = ['--no-replace-objects', '--git-dir', repoPath, 'ls-tree', '-z', oid];
  const { stdout } = await promisify(execFile)('git', args, { maxBuffer: Infinity });
  return stdout.split('\0').slice(0, -1).map((line) => {
    const tab = line.indexOf('\t');
    const [mode, type, entryOid] = line.slice(0, tab).split(' ');
    return { mode, type: type === 'tree' || type === 'commit' ? type : 'blob', oid: entryOid, path: line.slice(tab + 1) };
  });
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
  const tree = await readFolder(repoPath, commitOid);

  const parts = filePath.split('/');
  let currentTree = tree;

  // Navigate to parent directories
  for (let i = 0; i < parts.length - 1; i++) {
    const entry = currentTree.find((e) => e.path === parts[i] && e.type === 'tree');
    if (!entry) {
      throw new FileNotFoundError(filePath);
    }
    currentTree = await readFolder(repoPath, entry.oid);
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
  const tree = await readFolder(repoPath, commitOid);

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
      const subtree = await readFolder(repoPath, entry.oid);
      const subPaths = await collectFilePaths(repoPath, subtree, fullPath);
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
      if (err instanceof Errors.UnsafeFilepathError) {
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

  return entries.size === 0 ? null : await git.writeTree({ fs, gitdir: repoPath, tree: [...entries.values()] });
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

  const fromTree = await readFolder(repoPath, fromCommit.commit.tree);
  const toTree = await readFolder(repoPath, toCommit.commit.tree);

  const fromFiles = await flattenTree(repoPath, fromTree, '');
  const toFiles = await flattenTree(repoPath, toTree, '');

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
      const subtree = await readFolder(repoPath, entry.oid);
      const subFiles = await flattenTree(repoPath, subtree, fullPath);
      for (const [k, v] of subFiles) {
        result.set(k, v);
      }
    }
  }

  return result;
}
