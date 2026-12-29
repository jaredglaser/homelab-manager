import { Buffer } from 'node:buffer';
import { join } from 'node:path';

const FOREIGN_FILES: { name: string; mode: string; content: Buffer }[] = [
  { name: 'picture.png', mode: '100644', content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0xc3]) },
  { name: 'bom.txt', mode: '100644', content: Buffer.from('\uFEFFwith a byte order mark\r\n') },
  { name: 'run.sh', mode: '100755', content: Buffer.from('#!/bin/sh\n') },
  { name: 'link', mode: '120000', content: Buffer.from('run.sh') },
];
const SUBMODULE_COMMIT = '1'.repeat(40);

function runGit(repoPath: string, args: string[], stdin?: Buffer): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(['git', '--git-dir', repoPath, ...args], {
    stdin,
    env: {
      ...process.env,
      GIT_INDEX_FILE: join(repoPath, 'foreign-files-index'),
      GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@test.com',
      GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@test.com',
    },
  });
  if (exitCode !== 0) throw new Error(`git ${args[0]} failed: ${stderr.toString()}`);
  return stdout.toString();
}

/**
 * Adds a commit with files that are easy to damage when code reads every file as text and writes it back:
 * a picture, a text file with a byte order mark, an executable script, a link and a submodule.
 * Each folder in `folders` gets all of them, and '' is the root folder. `extraFiles` maps more paths to their git file mode.
 * In `extraFiles`, write a name that is not valid UTF-8 with one character per byte, such as 'caf\xe9'.
 */
export function seedForeignFiles(repoPath: string, folders: string[], extraFiles: Record<string, string> = {}): void {
  const hash = (content: Buffer) => runGit(repoPath, ['hash-object', '-w', '--stdin'], content).trim();
  const foreign = FOREIGN_FILES.map(({ name, mode, content }) => ({ name, mode, oid: hash(content) }));
  const lines = folders.flatMap((folder) =>
    [...foreign, { name: 'vendor', mode: '160000', oid: SUBMODULE_COMMIT }]
      .map(({ name, mode, oid }) => `${mode} ${oid}\t${join(folder, name)}\n`));
  const extraOid = hash(Buffer.from('extra\n'));
  for (const [path, mode] of Object.entries(extraFiles)) lines.push(`${mode} ${extraOid}\t${path}\n`);

  const parent = runGit(repoPath, ['for-each-ref', '--format=%(objectname)', 'refs/heads/main']).trim();
  if (parent) runGit(repoPath, ['read-tree', parent]);
  runGit(repoPath, ['update-index', '--index-info'], Buffer.from(lines.join(''), 'latin1'));
  const tree = runGit(repoPath, ['write-tree']).trim();
  const commit = runGit(repoPath, ['commit-tree', tree, '-m', 'foreign files', ...(parent ? ['-p', parent] : [])]).trim();
  runGit(repoPath, ['update-ref', 'refs/heads/main', commit]);
}

/**
 * Lists the files, links and submodules in the latest commit. Each path maps to its git mode and content ID.
 * The git program does the reading, so a mistake in the code under test cannot hide here.
 */
export function headEntries(repoPath: string): Map<string, string> {
  const entries = runGit(repoPath, ['ls-tree', '-r', '-z', 'HEAD']).split('\0').filter(Boolean);
  return new Map(entries.map((entry) => {
    const [meta, path] = entry.split('\t');
    const [mode, , oid] = meta.split(' ');
    return [path, `${mode} ${oid}`];
  }));
}
