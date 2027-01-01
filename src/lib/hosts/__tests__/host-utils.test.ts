import { describe, test, expect, afterEach } from 'bun:test';
import {
  toHostListItem,
  getAgentImage,
  getAgentImageTag,
  normalizeAgentImageTag,
  DEFAULT_AGENT_IMAGE_TAG,
  isOlderAgentVersion,
  isOlderRelease,
  outdatedEnvImageTag,
} from '@/lib/hosts/host-utils';
import type { ManagedHost } from '@/lib/database/repositories/host-repository';
import { generateAgentStackEnv } from '@/lib/templates/agent-stack-compose';

describe('toHostListItem', () => {
  const baseRow: ManagedHost = {
    id: 1,
    name: 'test-host',
    agentUrl: 'http://192.168.1.10:9090',
    capabilities: { docker: true },
    agentVersion: '1.0.0',
    agentImage: null,
    agentImageTag: null,
    agentImageDigest: null,
    agentOutOfDate: false,
    failure: null,
    status: 'healthy',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-02T00:00:00Z'),
    lastSweptAt: null,
    agentUpdate: null,
    tlsEnrollment: null,
  };

  test('maps DB row to HostListItem', () => {
    const item = toHostListItem(baseRow);
    expect(item).toEqual({
      id: 1,
      name: 'test-host',
      agentUrl: 'http://192.168.1.10:9090',
      capabilities: { docker: true },
      agentVersion: '1.0.0',
      agentImage: null,
      agentImageTag: null,
      status: 'healthy',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    });
  });

  test('carries the reported agent image through to the API shape', () => {
    const row = {
      ...baseRow,
      agentImage: 'ghcr.io/jaredglaser/homelab-manager-agent:dev',
      agentImageTag: 'dev',
    };
    const item = toHostListItem(row);
    expect(item.agentImage).toBe('ghcr.io/jaredglaser/homelab-manager-agent:dev');
    expect(item.agentImageTag).toBe('dev');
  });

  test('applies agentVersion override', () => {
    const item = toHostListItem(baseRow, { agentVersion: '2.0.0' });
    expect(item.agentVersion).toBe('2.0.0');
  });

  test('applies null agentVersion override', () => {
    const item = toHostListItem(baseRow, { agentVersion: null });
    expect(item.agentVersion).toBeNull();
  });

  test('applies status override', () => {
    const item = toHostListItem(baseRow, { status: 'error' });
    expect(item.status).toBe('error');
  });

  test('applies both overrides', () => {
    const item = toHostListItem(baseRow, { agentVersion: '3.0.0', status: 'pending' });
    expect(item.agentVersion).toBe('3.0.0');
    expect(item.status).toBe('pending');
  });

  test('preserves original values when no overrides', () => {
    const item = toHostListItem({ ...baseRow, agentVersion: null, status: 'unhealthy' });
    expect(item.agentVersion).toBeNull();
    expect(item.status).toBe('unhealthy');
  });

  test('converts dates to ISO strings', () => {
    const item = toHostListItem(baseRow);
    expect(item.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(item.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  test('defaults capabilities to empty object when undefined', () => {
    const row = { ...baseRow, capabilities: undefined as unknown as ManagedHost['capabilities'] };
    const item = toHostListItem(row);
    expect(item.capabilities).toEqual({});
  });

  test('maps capabilities with docker and zfs', () => {
    const row = { ...baseRow, capabilities: { docker: true, zfs: true } };
    const item = toHostListItem(row);
    expect(item.capabilities).toEqual({ docker: true, zfs: true });
  });
});

describe('normalizeAgentImageTag', () => {
  test.each(['latest', 'dev', 'a1b2c3d', '1.2.3', 'v1.2.3-rc.1', 'A_b.c-d'])(
    'keeps the valid tag %s',
    (tag) => {
      expect(normalizeAgentImageTag(tag)).toBe(tag);
    },
  );

  test.each([
    ['', 'empty'],
    ['dev latest', 'whitespace'],
    ['-dev', 'leading dash'],
    ['.dev', 'leading dot'],
    ['dev:latest', 'colon'],
    ['ghcr.io/x/y:dev', 'a full image reference'],
    ['dev\n$(id)', 'shell metacharacters'],
    ['d'.repeat(129), 'over the 128-character limit'],
  ])('falls back to latest for %s (%s)', (raw) => {
    expect(normalizeAgentImageTag(raw)).toBe(DEFAULT_AGENT_IMAGE_TAG);
  });

  test.each([
    ['undefined', undefined],
    ['null', null],
    ['a number', 7],
    ['an object', { tag: 'dev' }],
  ])('falls back to latest for %s', (_label, raw) => {
    expect(normalizeAgentImageTag(raw)).toBe(DEFAULT_AGENT_IMAGE_TAG);
  });

  test('accepts a tag exactly at the 128-character limit', () => {
    const tag = 'd'.repeat(128);
    expect(normalizeAgentImageTag(tag)).toBe(tag);
  });
});

describe('agent images', () => {
  const originalTag = import.meta.env.VITE_AGENT_IMAGE_TAG;

  function setBuildTag(tag: string | undefined) {
    if (tag === undefined) {
      delete import.meta.env.VITE_AGENT_IMAGE_TAG;
    } else {
      import.meta.env.VITE_AGENT_IMAGE_TAG = tag;
    }
  }

  afterEach(() => {
    setBuildTag(originalTag);
  });

  test('defaults the image to latest when the build set no tag', () => {
    setBuildTag(undefined);
    expect(getAgentImageTag()).toBe(DEFAULT_AGENT_IMAGE_TAG);
    expect(getAgentImage()).toBe('ghcr.io/jaredglaser/homelab-manager-agent:latest');
  });

  test('pins the image to the tag the build baked in', () => {
    setBuildTag('dev');
    expect(getAgentImageTag()).toBe('dev');
    expect(getAgentImage()).toBe('ghcr.io/jaredglaser/homelab-manager-agent:dev');
  });

  test('pins to a release tag', () => {
    setBuildTag('v1.2.3');
    expect(getAgentImage()).toBe('ghcr.io/jaredglaser/homelab-manager-agent:v1.2.3');
  });

  test('routes a malformed build tag through the guard rather than emitting it', () => {
    setBuildTag('dev latest');
    expect(getAgentImageTag()).toBe(DEFAULT_AGENT_IMAGE_TAG);
    expect(getAgentImage()).toBe('ghcr.io/jaredglaser/homelab-manager-agent:latest');
  });
});

describe('generated enrollment files carry the build tag', () => {
  const originalTag = import.meta.env.VITE_AGENT_IMAGE_TAG;

  afterEach(() => {
    if (originalTag === undefined) {
      delete import.meta.env.VITE_AGENT_IMAGE_TAG;
    } else {
      import.meta.env.VITE_AGENT_IMAGE_TAG = originalTag;
    }
  });

  test('a dev dashboard writes dev images into the agent .env', () => {
    import.meta.env.VITE_AGENT_IMAGE_TAG = 'dev';
    const env = generateAgentStackEnv({
      hostName: 'test-host',
      agentTrustedPubkey: 'pubkey',
      agentImage: getAgentImage(),
      capabilities: { docker: true },
    });
    expect(env).toContain('AGENT_IMAGE=ghcr.io/jaredglaser/homelab-manager-agent:dev\n');
  });
});

describe('isOlderAgentVersion', () => {
  test.each([
    ['0.3.0', '0.4', true],
    ['0.9.1', '0.10', true],
    ['0.4.0', '0.4', true],
    ['0.4.0', 'main', true],
    ['main', 'main', true],
    ['0.4.0', 'latest', true],
    ['0.5.0', '0.4', false],
    ['0.10.0', '0.9', false],
    ['main', '0.4', false],
    ['0.5.0', '0.5.0-rc.1', false],
    ['0.5.0-rc.2', '0.5.0-rc.10', true],
    ['0.4.0', '0.5.0-rc.1', true],
  ])('an agent %s that differs from an app on %s: older is %p', (version, appTag, older) => {
    expect(isOlderAgentVersion(version, appTag)).toBe(older);
  });
});

describe('isOlderRelease', () => {
  test.each([
    ['0.2.4', '0.4', true],
    ['0.2.4', 'main', true],
    ['0.4.1', '0.4', false],
    ['0.4', '0.4.1', false],
    ['0.5.0', '0.4', false],
    ['main', '0.4', false],
    ['dev', '0.4', false],
    ['0.4.0', 'latest', false],
  ])('%s is older than %s: %p', (a, b, older) => {
    expect(isOlderRelease(a, b)).toBe(older);
  });
});

describe('outdatedEnvImageTag', () => {
  const envTag = (version: string | null, agentImageTag: string | null, appTag: string, agentOutOfDate = false) =>
    outdatedEnvImageTag({ version, agentImageTag, agentOutOfDate }, appTag);

  test.each([
    ['main', '0.3', 'main'],
    ['0.4.0', '0.3', '0.4'],
    ['0.4.1', '0.4.0', '0.4'],
    ['0.10.0', '0.1', '0.10'],
    ['0.5.0', '0.5.0-rc.1', '0.5'],
  ])('version %s runs and .env names %s, with the app on %s', (version, tag, appTag) => {
    expect(envTag(version, tag, appTag)).toBe(tag);
  });

  test.each([
    ['the tag of the app', '0.4.0', '0.4', '0.4'],
    ['the exact version that runs', '0.4.0', '0.4.0', '0.4'],
    ['latest, which names no particular version', '0.4.0', 'latest', '0.4'],
    ['nothing the agent could read', '0.4.0', null, '0.4'],
    ['a tag, but the agent has not reported its version', null, '0.3', '0.4'],
    ['a tag of a self-built image', 'dev', 'my-build', 'main'],
    ['a newer version', '0.4.0', '0.5', '0.4'],
    ['main, which is newer than every release', '0.4.0', 'main', '0.4'],
    ['a commit tag', 'main', 'a1b2c3d', 'main'],
  ])('is fine when .env names %s', (_label, version, tag, appTag) => {
    expect(envTag(version, tag, appTag)).toBeNull();
  });

  test('waits until the agent itself is updated', () => {
    expect(envTag('0.4.0', '0.3', '0.5', true)).toBeNull();
  });
});
