#!/usr/bin/env bun
/** Fails when a migration that is on main was edited, renamed or deleted: the ledger never runs a file name twice. */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

function git(...args: string[]): string {
  const { status, stdout, stderr } = spawnSync('git', args, { encoding: 'utf-8' });
  if (status !== 0) {
    console.error(
      `Cannot compare the migrations with main: ${stderr?.trim() || 'main and this branch share no commit here'}. ` +
        'Run "git fetch origin main" with the full history, then run this check again.',
    );
    process.exit(1);
  }
  return stdout.trim();
}

// Read as text, because importing run.ts starts the harness.
const acknowledged = /ACKNOWLEDGED_REMOVALS = \[([^\]]*)\]/.exec(readFileSync(join(import.meta.dir, 'run.ts'), 'utf-8'));
if (!acknowledged) throw new Error('ACKNOWLEDGED_REMOVALS was not found in scripts/migration-verify/run.ts');

const root = git('rev-parse', '--show-toplevel');
const base = git('merge-base', 'origin/main', 'HEAD');
const changed = git('diff', '--name-only', '--no-renames', '--diff-filter=a', base, '--', ':/migrations/*.sql')
  .split('\n')
  .filter((file) => file !== '' && (existsSync(join(root, file)) || !acknowledged[1].includes(`'${basename(file)}'`)));

for (const file of changed) {
  console.error(
    `${file} is on main, so a database that already ran it never sees this change. Put the file back as it is on main and add a new migration instead.`,
  );
}
if (changed.length > 0) process.exit(1);
console.info(`Every migration on main is unchanged (compared with ${base}).`);
