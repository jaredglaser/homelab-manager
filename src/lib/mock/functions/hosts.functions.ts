import type {
  HostListItem,
  HealthCheckResult,
  UpdateAgentResult,
  RotateHostTlsResult,
  AgentInventoryEntry,
} from '@/data/hosts/functions';
import type { AgentUpdateStatus, HostRunRefusalCode, TlsEnrollmentStatus } from '@/lib/hosts/agent-inventory';
import { agentInventoryUpdates } from '@/lib/mock/live-updates';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';

/**
 * Build a plausible managed host from partial enrollment input. Pass `id` to
 * reuse an existing host id (e.g. on update) instead of consuming a new one.
 */
function buildHost(
  data: {
    name: string;
    agentUrl: string;
    capabilities?: { docker?: boolean; zfs?: boolean };
  },
  id: number = nextMockId++,
): HostListItem {
  const now = new Date().toISOString();
  return {
    id,
    name: data.name,
    agentUrl: data.agentUrl,
    capabilities: data.capabilities ?? {},
    agentVersion: '0.1.0',
    agentImage: 'ghcr.io/jaredglaser/homelab-manager-agent:latest',
    agentImageTag: 'latest',
    status: 'healthy',
    createdAt: now,
    updatedAt: now,
  };
}

const mockHosts: readonly HostListItem[] = [
  {
    id: 1,
    name: 'homeserver',
    agentUrl: 'http://192.168.1.10:9090',
    capabilities: { docker: true },
    agentVersion: '0.1.0',
    agentImage: 'ghcr.io/jaredglaser/homelab-manager-agent:latest',
    agentImageTag: 'latest',
    status: 'healthy',
    createdAt: '2026-01-15T10:00:00Z',
    updatedAt: '2026-01-15T10:00:00Z',
  },
  {
    id: 2,
    name: 'media-server',
    agentUrl: 'http://192.168.1.20:9090',
    capabilities: { docker: true },
    agentVersion: '0.1.0',
    agentImage: 'ghcr.io/jaredglaser/homelab-manager-agent:latest',
    agentImageTag: 'latest',
    status: 'healthy',
    createdAt: '2026-02-01T14:30:00Z',
    updatedAt: '2026-02-01T14:30:00Z',
  },
];

let nextMockId = mockHosts.length + 1;

/** Hosts added in this session. One joins the demo inventory once its verification has started, so the wizard has a row to follow. */
const mockCreatedHosts = new Map<number, HostListItem>();

export async function createPendingHost(data: {
  name: string;
  capabilities?: { docker?: boolean; zfs?: boolean };
}): Promise<{ host: HostListItem; publicJwk: Record<string, string> }> {
  const host = buildHost({ name: data.name, agentUrl: '', capabilities: data.capabilities });
  mockCreatedHosts.set(host.id, host);
  return { host, publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'mock-public-key-x' } };
}

export async function updateHost(data: {
  hostId: number;
  name: string;
  agentUrl: string;
  capabilities?: { docker?: boolean; zfs?: boolean };
}): Promise<HostListItem> {
  const existing = mockHosts.find((h) => h.id === data.hostId);
  if (!existing) return buildHost(data, data.hostId);
  return {
    ...existing,
    name: data.name,
    agentUrl: data.agentUrl,
    capabilities: data.capabilities ?? existing.capabilities,
    updatedAt: new Date().toISOString(),
  };
}

/** Intentionally stateless: never mutates mockHosts, but mirrors the server's refusals so demo mode behaves like production. */
export async function removeHost(data: {
  hostId: number;
  expectStatus?: 'pending';
}): Promise<{ success: boolean }> {
  const host = mockHosts.find((h) => h.id === data.hostId);
  if (!host) throw new TaggedServerError('host_not_found', `Host with id ${data.hostId} not found`);
  if (data.expectStatus && host.status !== data.expectStatus) {
    throw new TaggedServerError('host_not_pending', `Host ${host.name} is no longer pending`);
  }
  return { success: true };
}

const MOCK_PUBLIC_JWK = { kty: 'OKP', crv: 'Ed25519', x: 'mock-public-key-x' };

export async function getHostPublicJwk(_data: {
  hostId: number;
}): Promise<{ publicJwk: typeof MOCK_PUBLIC_JWK }> {
  return { publicJwk: MOCK_PUBLIC_JWK };
}

export async function rotateHostKeypair(_data: {
  hostId: number;
}): Promise<{ hostId: number; publicJwk: typeof MOCK_PUBLIC_JWK }> {
  return { hostId: _data.hostId, publicJwk: { ...MOCK_PUBLIC_JWK, x: 'rotated-key-x' } };
}

function mockInventoryEntry(host: HostListItem, live: Pick<AgentInventoryEntry, 'status' | 'failure'>): AgentInventoryEntry {
  return {
    id: host.id,
    name: host.name,
    agentUrl: host.agentUrl,
    capabilities: host.capabilities,
    pending: false,
    version: host.agentVersion,
    agentImage: host.agentImage,
    agentImageTag: host.agentImageTag,
    agentImageDigest: 'sha256:' + 'a'.repeat(64),
    agentOutOfDate: false,
    update: mockAgentUpdates.get(host.id) ?? null,
    enrollment: mockTlsEnrollments.get(host.id) ?? null,
    checkedAt: new Date().toISOString(),
    ...live,
  };
}

/** Demo inventory: one online and one offline row. */
export async function listAgentsInventory(): Promise<AgentInventoryEntry[]> {
  return [
    mockInventoryEntry(mockHosts[0], { status: 'online', failure: null }),
    mockInventoryEntry(mockHosts[1], { status: 'offline', failure: { code: 'offline', message: 'Health check timed out after 5000ms' } }),
    ...[...mockTlsEnrollments].flatMap(([hostId, enrollment]) => {
      const host = mockCreatedHosts.get(hostId);
      if (!host) return [];
      const verified = enrollment.state === 'done';
      return [{ ...mockInventoryEntry(host, { status: verified ? 'online' : 'unknown', failure: null }), pending: !verified }];
    }),
  ];
}

export async function checkHostHealth(_data: {
  hostId: number;
}): Promise<HealthCheckResult> {
  return {
    hostId: _data.hostId,
    healthy: true,
    version: '0.1.0',
    dockerVersion: '24.0.7',
    agentImage: 'ghcr.io/jaredglaser/homelab-manager-agent:latest',
    agentImageTag: 'latest',
  };
}

export const MOCK_AGENT_UPDATE_MS = 2500;

const mockAgentUpdates = new Map<number, AgentUpdateStatus>();
const mockTlsEnrollments = new Map<number, TlsEnrollmentStatus>();

export function resetMockHostState(): void {
  mockAgentUpdates.clear();
  mockTlsEnrollments.clear();
  mockCreatedHosts.clear();
}

function mockRunHolding(hostId: number): HostRunRefusalCode | null {
  if (mockAgentUpdates.get(hostId)?.state === 'running') return 'update_already_running';
  return mockTlsEnrollments.get(hostId)?.state === 'running' ? 'enrollment_already_running' : null;
}

async function publishAgentInventory(): Promise<void> {
  agentInventoryUpdates.emit({ entries: await listAgentsInventory(), sweptAt: new Date().toISOString() });
}

export async function updateAgent(data: {
  hostId: number;
}): Promise<UpdateAgentResult> {
  const at = new Date().toISOString();
  const held = mockRunHolding(data.hostId);
  if (held) return { hostId: data.hostId, at, healthy: false, code: held };
  mockAgentUpdates.set(data.hostId, { state: 'running', at });
  void publishAgentInventory();
  setTimeout(() => {
    mockAgentUpdates.set(data.hostId, {
      state: 'done',
      at: new Date().toISOString(),
      result: { healthy: true, outcome: 'updated', version: '0.1.0' },
    });
    void publishAgentInventory();
  }, MOCK_AGENT_UPDATE_MS);
  return { hostId: data.hostId, at, healthy: true, outcome: 'started' };
}

export const MOCK_TLS_ENROLLMENT_MS = 1500;

/** Mirrors handleRotateHostTls: the answer only says the run started, and its end arrives on the inventory topic. */
export async function rotateHostTls(data: {
  hostId: number;
  agentUrl?: string;
}): Promise<RotateHostTlsResult> {
  const at = new Date().toISOString();
  const held = mockRunHolding(data.hostId);
  if (held) return { hostId: data.hostId, at, started: false, code: held };
  const created = mockCreatedHosts.get(data.hostId);
  const host = created ?? mockHosts.find((h) => h.id === data.hostId);
  const agentUrl = (data.agentUrl ?? host?.agentUrl ?? 'https://mock-host:9090').replace(/^http:/, 'https:');
  if (created) mockCreatedHosts.set(data.hostId, { ...created, agentUrl });
  mockTlsEnrollments.set(data.hostId, { state: 'running', at });
  void publishAgentInventory();
  setTimeout(() => {
    mockTlsEnrollments.set(data.hostId, {
      state: 'done',
      at: new Date().toISOString(),
      result: { ok: true, agentUrl, enrolledOverPlainHttp: false, firstVerification: created !== undefined },
    });
    void publishAgentInventory();
  }, MOCK_TLS_ENROLLMENT_MS);
  return { hostId: data.hostId, at, started: true };
}
