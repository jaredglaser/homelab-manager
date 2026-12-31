import { expect, test } from 'bun:test';
import { join } from 'node:path';

const root = join(import.meta.dir, '..', '..');
const fixture = join(import.meta.dir, 'fixtures', 'never-settles.ts');

async function runFixture(cwd: string) {
  const proc = Bun.spawn([process.execPath, '--no-env-file', 'test', '--isolate', fixture], {
    cwd,
    env: { PATH: process.env.PATH },
    // Kills a child whose preload sets no limit, so the guard fails instead of hanging.
    timeout: 10_000,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, output: stdout + stderr };
}

// Each child waits out the full limit, so they run during module load, where the limit under test does not apply.
const packages = [
  ['homelab-manager', root],
  ['agent', join(root, 'agent')],
] as const;
const runs = await Promise.all(packages.map(([, cwd]) => runFixture(cwd)));

// Bun ignores `timeout` in bunfig.toml, so the limit only holds while each package's preload sets it.
test.each(packages.map(([name], i) => [name, runs[i]] as const))(
  'fails a test that outlives 2000ms in %s',
  (_name, { code, output }) => {
    expect(output).toContain('this test timed out after 2000ms');
    expect(code).not.toBe(0);
  },
);
