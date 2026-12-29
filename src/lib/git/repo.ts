import git, { Errors } from 'isomorphic-git';
import type { TreeEntry } from 'isomorphic-git';
import * as fs from 'node:fs';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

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
  /** Files or folders to remove in this commit. With a trailing slash, only a folder is removed. */
  filesToDelete?: string[];
  message: string;
  author: { name: string; email: string };
}

/** Reads a file as HEAD has it, or returns undefined when HEAD has no such file. */
type ReadHeadFile = (path: string) => Promise<string | undefined>;

/** Runs inside the repo lock and reads from HEAD, guaranteeing mutations derive from current state, not a stale pre-lock read. */
export type CommitCallback = (readHeadFile: ReadHeadFile) => Promise<CommitPlan> | CommitPlan;

/** Commit files to a bare repository. The caller holds the repo lock. */
export async function commitFiles(repoPath: string, callback: CommitCallback): Promise<string> {
  const parentCommit = await resolveHead(repoPath);

  const { files, filesToDelete, message, author } = await callback(async (path) => {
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
    changes.set(path, await git.writeBlob({ fs, gitdir: repoPath, blob: new TextEncoder().encode(content) }));
  }

  const treeOid = (await changeTree(repoPath, parentCommit, changes))
    ?? (await git.writeTree({ fs, gitdir: repoPath, tree: [] }));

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

/** The new blob for each path, or null to remove it. An empty path stands for the whole folder. */
type TreeChanges = Map<string, string | null>;

/**
 * Writes a tree with the changes and returns its oid, or null when nothing is left in it.
 * Every other entry keeps its oid and mode, and folders without a change are not read.
 */
async function changeTree(
  repoPath: string,
  oid: string | null,
  changes: TreeChanges,
  prefix = '',
): Promise<string | null> {
  const { tree } = oid ? await git.readTree({ fs, gitdir: repoPath, oid }) : { tree: [] };
  const entries = new Map(tree.map((entry) => [entry.path, entry]));
  const folders = new Map<string, TreeChanges>();

  for (const [path, blob] of changes) {
    const slash = path.indexOf('/');
    if (slash !== -1) {
      const folder = path.slice(0, slash);
      const inFolder: TreeChanges = folders.get(folder) ?? new Map<string, string | null>();
      folders.set(folder, inFolder.set(path.slice(slash + 1), blob));
    } else if (path === '') {
      entries.clear();
    } else if (blob === null) {
      entries.delete(path);
    } else {
      const existing = entries.get(path);
      if (existing && existing.type !== 'blob') throw new Error(wrongEntryTypeMessage(prefix + path, 'file'));
      // Text saved with a symbolic link's mode would become the link's target.
      const mode = existing?.mode === '100755' ? '100755' : '100644';
      entries.set(path, { path, oid: blob, mode, type: 'blob' });
    }
  }

  for (const [path, folderChanges] of folders) {
    const existing = entries.get(path);
    if (existing && existing.type !== 'tree') {
      if ([...folderChanges.values()].every((blob) => blob === null)) continue;
      throw new Error(wrongEntryTypeMessage(prefix + path, 'folder'));
    }
    const folderOid = await changeTree(repoPath, existing?.oid ?? null, folderChanges, `${prefix}${path}/`);
    if (folderOid) entries.set(path, { path, oid: folderOid, mode: '040000', type: 'tree' });
    else entries.delete(path);
  }

  if (entries.size === 0) return null;
  return await git.writeTree({ fs, gitdir: repoPath, tree: [...entries.values()] });
}

function wrongEntryTypeMessage(path: string, expected: 'file' | 'folder'): string {
  return `"${path}" in the stacks repository is not a ${expected}. Rename or remove it with git, then try again.`;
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
