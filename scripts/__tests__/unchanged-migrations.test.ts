import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const script = join(import.meta.dir, '..', 'migration-verify', 'unchanged.ts');
let repo: string;

function run(command: string, ...args: string[]) {
  const { status, stderr } = spawnSync(command, args, {
    cwd: repo,
    encoding: 'utf-8',
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });
  return { status, stderr };
}

function write(file: string, sql: string) {
  writeFileSync(join(repo, 'migrations', file), sql);
}

function commit() {
  run('git', 'add', '-A');
  expect(run('git', '-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-qm', 'c').status).toBe(0);
}

const check = () => run(process.execPath, '--no-env-file', script);

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'migrations-'));
  mkdirSync(join(repo, 'migrations'));
  run('git', 'init', '-q');
  write('001_first.sql', 'SELECT 1;\n');
  write('013_stack_status.sql', 'SELECT 13;\n');
  commit();
  run('git', 'update-ref', 'refs/remotes/origin/main', 'HEAD');
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('migrations on main stay as they are', () => {
  test.each([
    ['an edited comment', () => write('001_first.sql', '-- note\nSELECT 1;\n')],
    ['a rename', () => renameSync(join(repo, 'migrations/001_first.sql'), join(repo, 'migrations/002_first.sql'))],
    ['a deletion', () => rmSync(join(repo, 'migrations/001_first.sql'))],
  ])('%s fails and names the file', (_name, change) => {
    change();
    commit();
    const { status, stderr } = check();
    expect(status).toBe(1);
    expect(stderr).toBe(
      'migrations/001_first.sql is on main, so a database that already ran it never sees this change. Put the file back as it is on main and add a new migration instead.\n',
    );
  });

  test('an added migration passes, and so does a later edit of it', () => {
    write('002_new.sql', 'SELECT 2;\n');
    commit();
    expect(check().status).toBe(0);
    write('002_new.sql', 'SELECT 3;\n');
    commit();
    expect(check().status).toBe(0);
  });

  test('an acknowledged removal passes, an edit of the same file does not', () => {
    write('013_stack_status.sql', 'SELECT 14;\n');
    expect(check().status).toBe(1);
    rmSync(join(repo, 'migrations/013_stack_status.sql'));
    commit();
    expect(check().status).toBe(0);
  });

  test('it fails with the reason when main is missing or shares no commit', () => {
    run('git', 'checkout', '-q', '--orphan', 'other');
    write('002_new.sql', 'SELECT 2;\n');
    commit();
    const unrelated = check();
    expect(unrelated.status).toBe(1);
    expect(unrelated.stderr).toContain('Cannot compare the migrations with main: fatal: no merge base found');
    run('git', 'update-ref', '-d', 'refs/remotes/origin/main');
    const missing = check();
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("Cannot compare the migrations with main: fatal: bad revision 'origin/main'");
  });
});
