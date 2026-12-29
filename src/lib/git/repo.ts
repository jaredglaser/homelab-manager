import git, { Errors } from 'isomorphic-git';
import type { TreeEntry } from 'isomorphic-git';
import * as fs from 'node:fs';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { stacksPathTakenMessage } from '@/lib/errors/server-fn-error-copy';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';
import { DRIFT_RECOVERY_DIR } from '@/lib/stacks/stack-repo-layout';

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
  for (const path of filesToDelete ?? []) changes.set(toByteString(path), null);
  for (const { path, content } of files) {
    if (path.split('/').some((name) => UNSAFE_NAME.test(name))) throw new Error(`Refusing to commit the unsafe path "${path}"`);
    changes.set(toByteString(path), await git.writeBlob({ fs, gitdir: repoPath, blob: new TextEncoder().encode(content) }));
  }

  const parentTree = parentCommit ? (await git.readCommit({ fs, gitdir: repoPath, oid: parentCommit })).commit.tree : null;
  const treeOid = (await changeTree(repoPath, parentTree, changes)) ?? (await writeRawTree(repoPath, []));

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

/** A name holds one character per byte, because git allows names that are not valid UTF-8 and decoding would change them. */
interface RawTreeEntry {
  name: string;
  mode: string;
  oid: string;
}

/** Names that git refuses to check out, because they lead out of the folder or into .git on some system. */
const UNSAFE_NAME = /^(?:[. ]*|\.git(?:[. ]*|:.*)|\.?git~[1-9])$|\\/i;

const FOLDER_MODE = '40000';
const EXECUTABLE_MODE = '100755';

function toByteString(path: string): string {
  return Buffer.from(path, 'utf8').toString('latin1');
}

async function readRawTree(repoPath: string, oid: string): Promise<RawTreeEntry[]> {
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- readTree decodes names as UTF-8, which changes a name that is not.
  const { object } = await git.readObject({ fs, gitdir: repoPath, oid, format: 'content' });
  const bytes = Buffer.from(object as Uint8Array);
  const entries: RawTreeEntry[] = [];
  for (let start = 0; start < bytes.length;) {
    const space = bytes.indexOf(' ', start);
    const nameEnd = bytes.indexOf(0, space);
    const next = nameEnd + 21;
    entries.push({
      // Some old tools write a folder's mode as 040000.
      mode: bytes.toString('latin1', start, space).replace(/^0+/, ''),
      name: bytes.toString('latin1', space + 1, nameEnd),
      oid: bytes.toString('hex', nameEnd + 1, next),
    });
    start = next;
  }
  return entries;
}

async function writeRawTree(repoPath: string, entries: RawTreeEntry[]): Promise<string> {
  // Git sorts a folder as if its name ended with a slash.
  const sortKey = ({ name, mode }: RawTreeEntry) => (mode === FOLDER_MODE ? `${name}/` : name);
  const sorted = [...entries].sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : 1));
  const object = Buffer.concat(sorted.flatMap(({ mode, name, oid }) => [Buffer.from(`${mode} ${name}\0`, 'latin1'), Buffer.from(oid, 'hex')]));
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- writeTree encodes names as UTF-8, which changes a name that is not.
  return await git.writeObject({ fs, gitdir: repoPath, type: 'tree', object, format: 'content' });
}

/** The new blob for each path as a byte string, or null to remove it. An empty path stands for the whole folder. */
type TreeChanges = Map<string, string | null>;

/**
 * Writes a tree with the changes and returns its oid, or null when nothing is left in it.
 * Every other entry keeps its name, oid and mode, and folders without a change are not read.
 */
async function changeTree(
  repoPath: string,
  oid: string | null,
  changes: TreeChanges,
  prefix = '',
): Promise<string | null> {
  const entries = new Map((oid ? await readRawTree(repoPath, oid) : []).map((entry) => [entry.name, entry]));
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
      if (existing && !/^1[02]/.test(existing.mode)) throw pathTaken(prefix + path);
      // Text saved with a symbolic link's mode would become the link's target.
      const mode = existing?.mode === EXECUTABLE_MODE ? EXECUTABLE_MODE : '100644';
      entries.set(path, { name: path, oid: blob, mode });
    }
  }

  for (const [name, folderChanges] of folders) {
    const existing = entries.get(name);
    if (existing && existing.mode !== FOLDER_MODE) {
      if ([...folderChanges.values()].every((blob) => blob === null)) continue;
      throw pathTaken(prefix + name);
    }
    const folderOid = await changeTree(repoPath, existing?.oid ?? null, folderChanges, `${prefix}${name}/`);
    if (folderOid) entries.set(name, { name, oid: folderOid, mode: FOLDER_MODE });
    else entries.delete(name);
  }

  return entries.size === 0 ? null : await writeRawTree(repoPath, [...entries.values()]);
}

function pathTaken(path: string): TaggedServerError {
  const unsaved = path.split('/')[0] === DRIFT_RECOVERY_DIR ? 'copy' : 'stack';
  return new TaggedServerError('stacks_path_taken', stacksPathTakenMessage(Buffer.from(path, 'latin1').toString(), unsaved));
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
