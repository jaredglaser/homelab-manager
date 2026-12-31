import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { headEntries, seedForeignFiles } from '@/lib/test/foreign-files';
import { getTestTmpDir } from '@/lib/test/tmp-dir';
import { initBareRepo, commitFiles, listFilesInRepo, readFileFromRepo } from '@/lib/git/repo';
import {
  MANIFEST,
  composePath,
  driftRecoveryPath,
  serializeManifest,
  removeStackFromManifest,
} from '@/lib/stacks/stack-repo-layout';

const MANIFEST_WITH_PLEX_AND_TRAEFIK = `stacks:
  plex:
    autoDeploy: true
    host: homeserver
  traefik:
    autoDeploy: false
    host: homeserver
`;

const MANIFEST_WITH_PLEX = `stacks:
  plex:
    autoDeploy: true
    host: homeserver
`;

async function seedRepo(repoPath: string, files: Array<{ path: string; content: string }>): Promise<string> {
  return commitFiles(repoPath, () => ({
    files,
    message: 'initial',
    author: { name: 'test', email: 'test@test.com' },
  }));
}

describe('composePath', () => {
  it('builds the compose file path for a stack', () => {
    expect(composePath('plex')).toBe('plex/docker-compose.yml');
  });
});

describe('serializeManifest', () => {
  it('sorts keys and produces stable YAML', () => {
    const yamlContent = serializeManifest({
      stacks: {
        traefik: { host: 'homeserver', autoDeploy: false },
        plex: { host: 'homeserver', autoDeploy: true },
      },
    });

    expect(yamlContent).toBe(MANIFEST_WITH_PLEX_AND_TRAEFIK);
  });
});

describe('removeStackFromManifest', () => {
  let testDir: string;
  let repoPath: string;

  beforeEach(async () => {
    testDir = mkdtempSync(join(getTestTmpDir(), 'stack-repo-layout-'));
    repoPath = join(testDir, 'stacks.git');
    await initBareRepo(repoPath);
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('removes the stack from the manifest and returns a commit SHA', async () => {
    await seedRepo(repoPath, [
      { path: MANIFEST, content: MANIFEST_WITH_PLEX_AND_TRAEFIK },
      { path: 'plex/docker-compose.yml', content: 'services:\n  plex: {}' },
    ]);

    const commitSha = await commitFiles(repoPath, removeStackFromManifest('plex'));

    expect(typeof commitSha).toBe('string');
    expect(commitSha.length).toBeGreaterThan(0);
  });

  it('removes the stack entry and its files, but not its archives or a stack whose name starts the same', async () => {
    await seedRepo(repoPath, [
      { path: MANIFEST, content: MANIFEST_WITH_PLEX_AND_TRAEFIK },
      { path: 'plex/docker-compose.yml', content: 'services:\n  plex: {}' },
      { path: 'plex/.env', content: 'FOO=bar' },
      { path: 'plex-backup/docker-compose.yml', content: 'services: {}' },
      { path: driftRecoveryPath('alpha', 'plex', '2026-07-24T10:20:30.400Z'), content: 'services: {}' },
    ]);

    await commitFiles(repoPath, removeStackFromManifest('plex'));

    expect(await listFilesInRepo(repoPath)).toEqual([
      '.drift-recovery/alpha/plex/2026-07-24T10-20-30-400Z-docker-compose.yml',
      MANIFEST,
      'plex-backup/docker-compose.yml',
    ]);
    const updatedManifest = await readFileFromRepo(repoPath, MANIFEST);
    expect(updatedManifest).not.toContain('plex:');
    expect(updatedManifest).toContain('traefik:');
  });

  it('leaves a submodule or link that has the name of the stack', async () => {
    await seedRepo(repoPath, [{ path: MANIFEST, content: MANIFEST_WITH_PLEX }]);
    seedForeignFiles(repoPath, ['']);
    const before = headEntries(repoPath);

    for (const name of ['vendor', 'link']) await commitFiles(repoPath, removeStackFromManifest(name));

    expect(headEntries(repoPath)).toEqual(before);
  });

  it('is idempotent when the stack is already absent from the manifest', async () => {
    await seedRepo(repoPath, [{ path: MANIFEST, content: MANIFEST_WITH_PLEX }]);

    // Remove a stack that is not in the manifest: should not throw.
    const commitSha = await commitFiles(repoPath, removeStackFromManifest('traefik'));

    expect(typeof commitSha).toBe('string');
  });

  it('throws when the manifest is missing from the repo', async () => {
    await seedRepo(repoPath, [
      { path: 'plex/docker-compose.yml', content: 'services:\n  plex: {}' },
    ]);

    await expect(commitFiles(repoPath, removeStackFromManifest('plex'))).rejects.toThrow(
      'manifest.yaml not found',
    );
  });
});

describe('driftRecoveryPath', () => {
  it('nests archives by host and stack under the recovery directory', () => {
    expect(driftRecoveryPath('alpha', 'plex', '2026-07-24T10:20:30.400Z')).toBe(
      '.drift-recovery/alpha/plex/2026-07-24T10-20-30-400Z-docker-compose.yml',
    );
  });

  it('keeps an IP-address host name usable as a path segment', () => {
    expect(driftRecoveryPath('192.168.1.10:2375', 'plex', '2026-07-24T10:20:30.400Z')).toStartWith(
      '.drift-recovery/192.168.1.10_2375/plex/',
    );
  });

  it('neutralizes a lone-dot host segment', () => {
    expect(driftRecoveryPath('.', 'plex', '2026-07-24T10:20:30.400Z')).toStartWith(
      '.drift-recovery/_/plex/',
    );
  });

  it('neutralizes a parent-dir stack segment', () => {
    expect(driftRecoveryPath('alpha', '..', '2026-07-24T10:20:30.400Z')).toStartWith(
      '.drift-recovery/alpha/__/',
    );
  });
});
