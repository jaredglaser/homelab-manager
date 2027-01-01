import { describe, it, expect, mock, spyOn, beforeEach, afterEach } from 'bun:test';
import { agentResponse } from '@/lib/test/agent-response';
import { routeErrorBody } from '@homelab-manager/agent/lib/error-body';
import { mockSetTimeout } from '@/lib/test/mock-timers';
import { NOT_ANSWERING_BODY_TIMEOUT_MS } from '@/lib/clients/agent-identity';
import { getAgentImage, type HealthCheckOutcome } from '@/lib/hosts/host-utils';
import type { HostFailureCode } from '@/lib/errors/host-failure-copy';
import type { JWK } from 'jose';
import type { HostHandlerDeps, HostRepo, KeypairsDep, RotateHostTlsDeps, UpdateAgentDeps } from '../handlers';
import type { SettledAgentUpdate, SettledTlsEnrollment } from '@/lib/database/repositories/host-repository';
import {
  createCheckHealth,
  handleCheckHostHealth,
  handleRemoveHost,
  handleCreatePendingHost,
  handleUpdateHost,
  handleGetHostPublicJwk,
  handleRotateHostKeypair,
  handleRotateHostTls,
  handleUpdateAgent,
  recoverInterruptedAgentUpdates,
  recoverInterruptedTlsEnrollments,
} from '../handlers';
import { AgentCertificateUnreadError, AgentTlsPinMissingError } from '@/lib/clients/agent-http';
import { checkAgentHealth } from '@/lib/services/agent-health-service';
import { TlsProvisionFailure, provisionHostTls } from '@/lib/services/agent-provisioning-service';
import { enrolledOverPlainHttpMessage, enrollmentRowFeedback, hostVerifiedMessage, tlsRotatedMessage } from '@/lib/hosts/enrollment-feedback';
import { tlsFailureMessage } from '@/lib/errors/tls-failure-copy';
import { missingAgentKeypairError } from '@/lib/errors/agent-messages';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';

const MOCK_JWK: JWK = { kty: 'OKP', crv: 'Ed25519', x: 'mock-x' };

const NOW = new Date('2026-03-01T00:00:00Z');

function mockRow(overrides?: Record<string, unknown>) {
  return {
    id: 1, name: 'test-host',
    agentUrl: 'http://192.168.1.10:9090',
    capabilities: { docker: true },
    agentVersion: null,
    agentImage: null,
    agentImageTag: null,
    agentImageDigest: null,
    agentOutOfDate: false,
    failure: null,
    status: 'pending' as const,
    createdAt: NOW, updatedAt: NOW,
    lastSweptAt: null,
    agentUpdate: null,
    tlsEnrollment: null,
    ...overrides,
  };
}

function mockRepo(overrides?: Partial<HostRepo>): HostRepo {
  return {
    findById: mock(() => Promise.resolve(mockRow())),
    findAll: mock(() => Promise.resolve([mockRow()])),
    create: mock((input: { name: string; agentUrl: string }) =>
      Promise.resolve(mockRow({ name: input.name, agentUrl: input.agentUrl }))),
    findByName: mock((_name: string) => Promise.resolve(null)),
    update: mock(() => Promise.resolve(mockRow())),
    delete: mock(() => Promise.resolve()),
    updateHealth: mock(() => Promise.resolve()),
    updateAgentInfo: mock(() => Promise.resolve()),
    claimAgentUpdate: mock(() => Promise.resolve(true)),
    settleAgentUpdate: mock(() => Promise.resolve()),
    claimTlsEnrollment: mock(() => Promise.resolve(true)),
    settleTlsEnrollment: mock(() => Promise.resolve()),
    ...overrides,
  } as HostRepo;
}

function healthyProbe() {
  return mock(() => Promise.resolve({ healthy: true as const }));
}

function baseDeps(repo?: Partial<HostRepo>): HostHandlerDeps {
  return { repo: mockRepo(repo) };
}

function makeKeypairsMock(): KeypairsDep {
  return {
    createForHost: mock(async (_name: string) => ({
      publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'mock-x' } as import('jose').JWK,
    })),
    // Default: no keypair enrolled yet, so the create path is exercised.
    getPublicJwkForHost: mock(async (_name: string) => null),
    getOrCreateForHost: mock(() => Promise.resolve(MOCK_JWK)),
  };
}

describe('handleCheckHostHealth', () => {
  it('updates status to healthy on success', async () => {
    const repo = mockRepo();
    const deps = { ...baseDeps(), repo, checkHealth: mock(() => Promise.resolve({ healthy: true as const, version: '2.0.0', dockerVersion: '24.0' })) };
    const result = await handleCheckHostHealth(deps, { hostId: 1 });
    expect(result.healthy).toBe(true);
    expect(repo.updateHealth).toHaveBeenCalledWith(1, { status: 'healthy', failure: null }, 'http://192.168.1.10:9090');
    expect(repo.updateAgentInfo).toHaveBeenCalledWith(1, { version: '2.0.0' });
  });

  it('records the reported agent image when the agent answers /info', async () => {
    const repo = mockRepo();
    const deps = {
      ...baseDeps(),
      repo,
      checkHealth: mock(() =>
        Promise.resolve({
          healthy: true as const,
          version: '2.0.0',
          infoSupported: true,
          agentImage: 'ghcr.io/jaredglaser/homelab-manager-agent:dev',
          agentImageTag: 'dev',
        }),
      ),
    };
    const result = await handleCheckHostHealth(deps, { hostId: 1 });
    expect(result).toMatchObject({ agentImageTag: 'dev' });
    expect(repo.updateAgentInfo).toHaveBeenCalledWith(1, {
      version: '2.0.0',
      image: 'ghcr.io/jaredglaser/homelab-manager-agent:dev',
      imageTag: 'dev',
    });
  });

  it('clears a stale image when a reporting agent can no longer determine one', async () => {
    const repo = mockRepo();
    const deps = {
      ...baseDeps(),
      repo,
      checkHealth: mock(() =>
        Promise.resolve({ healthy: true as const, version: '2.0.0', infoSupported: true }),
      ),
    };
    await handleCheckHostHealth(deps, { hostId: 1 });
    expect(repo.updateAgentInfo).toHaveBeenCalledWith(1, { version: '2.0.0', image: null, imageTag: null });
  });

  it('leaves the stored image alone for an agent with no /info endpoint', async () => {
    const repo = mockRepo();
    const deps = {
      ...baseDeps(),
      repo,
      checkHealth: mock(() =>
        Promise.resolve({ healthy: true as const, version: '2.0.0', infoSupported: false }),
      ),
    };
    await handleCheckHostHealth(deps, { hostId: 1 });
    expect(repo.updateAgentInfo).toHaveBeenCalledWith(1, { version: '2.0.0' });
  });

  it('updates status to unhealthy on failure', async () => {
    const repo = mockRepo({ findById: mock(() => Promise.resolve(mockRow({ status: 'healthy' }))) });
    const deps = { ...baseDeps(), repo, checkHealth: mock(() => Promise.resolve({ healthy: false as const, reason: 'offline' as const, error: 'refused' })) };
    const result = await handleCheckHostHealth(deps, { hostId: 1 });
    expect(result.healthy).toBe(false);
    if (!result.healthy) expect(result.code).toBe('offline');
    expect(repo.updateHealth).toHaveBeenCalledWith(1, { status: 'unhealthy', failure: { code: 'offline', detail: 'refused' } }, 'http://192.168.1.10:9090');
    expect(repo.updateAgentInfo).not.toHaveBeenCalled();
  });

  it('records the fallback code when the probe failed without naming a reason', async () => {
    const updateHealth = mock(() => Promise.resolve());
    const deps = { ...baseDeps({ updateHealth, findById: mock(() => Promise.resolve(mockRow({ status: 'healthy' }))) }), checkHealth: mock(() => Promise.resolve({ healthy: false as const, error: 'boom' })) };
    const result = await handleCheckHostHealth(deps, { hostId: 1 });
    if (!result.healthy) expect(result.code).toBe('health_check_failed');
    expect(updateHealth).toHaveBeenCalledWith(1, { status: 'unhealthy', failure: { code: 'health_check_failed', detail: 'boom' } }, 'http://192.168.1.10:9090');
  });

  it('keeps a failing pending host pending while recording the cause, so a wizard host stays eligible for enrollment', async () => {
    const updateHealth = mock(() => Promise.resolve());
    const deps = {
      ...baseDeps({ updateHealth }),
      checkHealth: mock(() => Promise.resolve({ healthy: false as const, reason: 'offline' as const, error: 'refused' })),
    };

    await handleCheckHostHealth(deps, { hostId: 1 });

    expect(updateHealth).toHaveBeenCalledWith(
      1,
      { status: 'pending', failure: { code: 'offline', detail: 'refused' } },
      'http://192.168.1.10:9090',
    );
  });

  it('ends the setup of a pending host whose agent answers with a wrong clock', async () => {
    const updateHealth = mock(() => Promise.resolve());
    const deps = {
      ...baseDeps({ updateHealth }),
      checkHealth: mock(() => Promise.resolve({ healthy: false as const, reason: 'clock-wrong' as const, error: '30 seconds behind' })),
    };

    await handleCheckHostHealth(deps, { hostId: 1 });

    expect(updateHealth).toHaveBeenCalledWith(
      1,
      { status: 'unhealthy', failure: { code: 'clock-wrong', detail: '30 seconds behind' } },
      'http://192.168.1.10:9090',
    );
  });

  it('records an awaiting-enrollment probe as that cause', async () => {
    const updateHealth = mock(() => Promise.resolve());
    const deps = { ...baseDeps({ updateHealth, findById: mock(() => Promise.resolve(mockRow({ status: 'healthy' }))) }), checkHealth: mock(() => Promise.resolve({ healthy: false as const, reason: 'awaiting-enrollment' as const, error: 'plain HTTP' })) };
    await handleCheckHostHealth(deps, { hostId: 1 });
    expect(updateHealth).toHaveBeenCalledWith(1, { status: 'unhealthy', failure: { code: 'awaiting-enrollment', detail: 'plain HTTP' } }, 'http://192.168.1.10:9090');
  });

  it('throws when host not found', async () => {
    const deps = { ...baseDeps({ findById: mock(() => Promise.resolve(null)) }), checkHealth: mock() };
    await expect(handleCheckHostHealth(deps, { hostId: 999 })).rejects.toThrow('Host with id 999 not found');
  });
});

describe('createCheckHealth', () => {
  it('reads no certificate for a plain HTTP address, and answers without version detail when the keypair cannot be read', async () => {
    const readCert = mock(() => Promise.reject(new Error('connection terminated')));
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ status: 'healthy' }));
    const check = createCheckHealth(readCert, () => Promise.reject(new Error('Agent keypair decryption failed')));
    try {
      expect(await check('http://192.168.1.10:9090', 'test-host')).toEqual({ healthy: true });
      expect(readCert).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('makes Check name the failed read of a certificate and store no status', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const deps = { ...baseDeps({ findById: () => Promise.resolve(mockRow({ agentUrl: 'https://192.168.1.10:9090' })) }), checkHealth: createCheckHealth(() => Promise.reject(new Error('connection terminated'))) };
      expect(await handleCheckHostHealth(deps, { hostId: 1 })).toMatchObject({ healthy: false, code: 'certificate_unread' });
      expect(deps.repo.updateHealth).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('handleRemoveHost', () => {
  it('deletes the record', async () => {
    const deps = baseDeps();
    const result = await handleRemoveHost(deps, { hostId: 1 });
    expect(result.success).toBe(true);
    expect(deps.repo.delete).toHaveBeenCalledWith(1);
  });

  it('throws when host not found', async () => {
    const deps = baseDeps({ findById: mock(() => Promise.resolve(null)) });
    const attempt = handleRemoveHost(deps, { hostId: 999 });
    await expect(attempt).rejects.toThrow('not found');
    await expect(attempt).rejects.toMatchObject({ code: 'host_not_found' });
  });

  it.each(['findById', 'delete'] as const)('tells the browser the change was not saved when the database fails in %s, and logs the cause', async (method) => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    const cause = new Error('connect ECONNREFUSED');
    const attempt = handleRemoveHost(baseDeps({ [method]: mock(() => Promise.reject(cause)) }), { hostId: 1 });
    expect(await attempt.catch((err: unknown) => err)).toMatchObject({ code: 'change_not_saved' });
    expect(errorSpy.mock.calls.flat()).toContain(cause);
    errorSpy.mockRestore();
  });

  it('rejects an expectStatus removal when the host is no longer pending and deletes nothing', async () => {
    const deps = baseDeps({ findById: mock(() => Promise.resolve(mockRow({ status: 'healthy' }))) });
    const attempt = handleRemoveHost(deps, { hostId: 1, expectStatus: 'pending' });
    await expect(attempt).rejects.toThrow('Host test-host is no longer pending');
    await expect(attempt).rejects.toMatchObject({ code: 'host_not_pending' });
    expect(deps.repo.delete).not.toHaveBeenCalled();
  });

  it('still deletes a healthy host when no expectStatus is requested', async () => {
    const deps = baseDeps({ findById: mock(() => Promise.resolve(mockRow({ status: 'healthy' }))) });
    const result = await handleRemoveHost(deps, { hostId: 1 });
    expect(result.success).toBe(true);
    expect(deps.repo.delete).toHaveBeenCalledWith(1);
  });

});

describe('handleCreatePendingHost', () => {
  function createDeps(repo?: Partial<HostRepo>) {
    return { ...baseDeps(repo), keypairs: makeKeypairsMock() };
  }

  it('creates a pending host with an empty agent URL and returns the public JWK', async () => {
    const deps = createDeps();
    const result = await handleCreatePendingHost(deps, { name: 'newhost', capabilities: { docker: true } });
    expect(deps.repo.create).toHaveBeenCalledWith({ name: 'newhost', agentUrl: '', capabilities: { docker: true } });
    expect(deps.keypairs.getOrCreateForHost).toHaveBeenCalledWith('newhost');
    expect(result.publicJwk).toBeDefined();
    expect(result.host.status).toBe('pending');
  });

  it('reuses an existing pending host and its enrolled keypair (get-or-create)', async () => {
    const repo = mockRepo({ findByName: mock((_n: string) => Promise.resolve(mockRow())) });
    const keypairs = {
      ...makeKeypairsMock(),
      getPublicJwkForHost: mock(async (_n: string) =>
        ({ kty: 'OKP', crv: 'Ed25519', x: 'enrolled-x' } as import('jose').JWK)),
    };
    const deps = { ...baseDeps(repo), keypairs };
    const result = await handleCreatePendingHost(deps, { name: 'dev' });
    expect(repo.create).not.toHaveBeenCalled();
    expect(deps.keypairs.createForHost).not.toHaveBeenCalled();
    expect(deps.keypairs.getOrCreateForHost).not.toHaveBeenCalled();
    expect(result.publicJwk?.x).toBe('enrolled-x');
    expect(result.host.status).toBe('pending');
  });

  it('refreshes capabilities on a pending host when they changed', async () => {
    const repo = mockRepo({
      findByName: mock((_n: string) => Promise.resolve(mockRow({ capabilities: { docker: false } }))),
      update: mock(() => Promise.resolve(mockRow({ capabilities: { docker: true } }))),
    });
    const deps = createDeps(repo);
    await handleCreatePendingHost(deps, { name: 'dev', capabilities: { docker: true } });
    expect(repo.update).toHaveBeenCalledWith(1, { capabilities: { docker: true } });
  });

  it('does not update a pending host whose capabilities already match', async () => {
    const repo = mockRepo({
      findByName: mock((_n: string) => Promise.resolve(mockRow({ capabilities: { docker: true } }))),
    });
    const deps = createDeps(repo);
    await handleCreatePendingHost(deps, { name: 'dev', capabilities: { docker: true } });
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('does not touch capabilities on a host that is not pending', async () => {
    const repo = mockRepo({
      findByName: mock((_n: string) => Promise.resolve(mockRow({ status: 'healthy' }))),
    });
    const deps = createDeps(repo);
    const result = await handleCreatePendingHost(deps, { name: 'dev', resumeHostId: 1, capabilities: { docker: false } });
    expect(repo.update).not.toHaveBeenCalled();
    expect(result.host.status).toBe('healthy');
  });

  it.each([
    ['no host to resume', undefined],
    ['another host to resume', 2],
  ])('refuses the name of an enrolled host, tagged for the name field, when the wizard has %s', async (_label, resumeHostId) => {
    const repo = mockRepo({
      findByName: mock((_n: string) => Promise.resolve(mockRow({ status: 'healthy' }))),
    });
    const deps = createDeps(repo);
    const attempt = handleCreatePendingHost(deps, { name: 'dev', resumeHostId });
    await expect(attempt).rejects.toBeInstanceOf(TaggedServerError);
    await expect(attempt).rejects.toMatchObject({ code: 'name_taken', field: 'name' });
    expect(repo.create).not.toHaveBeenCalled();
    expect(deps.keypairs.getOrCreateForHost).not.toHaveBeenCalled();
  });

  it('rolls back a newly created record when keypair generation fails', async () => {
    const deps = createDeps();
    deps.keypairs.getOrCreateForHost = mock(() => Promise.reject(new Error('keygen failed')));
    await expect(handleCreatePendingHost(deps, { name: 'new' })).rejects.toThrow(/Failed to generate agent keypair/);
    expect(deps.repo.delete).toHaveBeenCalledWith(1);
  });

  it('keeps a pre-existing record when keypair generation fails', async () => {
    const repo = mockRepo({ findByName: mock((_n: string) => Promise.resolve(mockRow())) });
    const deps = createDeps(repo);
    deps.keypairs.getOrCreateForHost = mock(() => Promise.reject(new Error('keygen failed')));
    await expect(handleCreatePendingHost(deps, { name: 'dev' })).rejects.toThrow(/Failed to generate agent keypair/);
    expect(repo.delete).not.toHaveBeenCalled();
  });

  it('rolls back a freshly created record when the keypair read fails', async () => {
    const deps = createDeps();
    deps.keypairs.getPublicJwkForHost = mock(() => Promise.reject(new Error('keypair store unreachable')));
    await expect(
      handleCreatePendingHost(deps, { name: 'new' }),
    ).rejects.toThrow(/Failed to generate agent keypair: keypair store unreachable/);
    expect(deps.repo.delete).toHaveBeenCalledWith(1);
  });

  it('trims the host name', async () => {
    const deps = createDeps();
    await handleCreatePendingHost(deps, { name: '  padded  ' });
    expect(deps.repo.create).toHaveBeenCalledWith({ name: 'padded', agentUrl: '', capabilities: { docker: false } });
  });

  it('keeps a pre-existing record when the keypair read fails', async () => {
    const repo = mockRepo({
      findByName: mock((_name: string) => Promise.resolve(mockRow())),
    });
    const deps = {
      ...baseDeps(repo),
      keypairs: {
        ...makeKeypairsMock(),
        getPublicJwkForHost: mock((_name: string) => Promise.reject(new Error('keypair store unreachable'))),
      },
    };
    let message = '';
    try {
      await handleCreatePendingHost(deps, { name: 'tlshost' });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(/Failed to generate agent keypair/);
    expect(message).not.toContain('cleaned up');
    expect(repo.delete).not.toHaveBeenCalled();
  });
});

describe('handleRotateHostTls', () => {
  const STARTED = new Date('2026-12-16T10:00:00.000Z');
  const ENDED = new Date('2026-12-16T10:00:40.000Z');
  const PROCESS_STARTED = new Date('2026-12-16T09:00:00.000Z');
  const LIVE_SINCE = { agentUpdate: new Date('2026-12-16T09:50:00.000Z'), tlsEnrollment: new Date('2026-12-16T09:45:00.000Z') };
  const STARTED_ANSWER = { hostId: 7, at: STARTED.toISOString(), started: true } as const;

  function verifiedHost(overrides?: Record<string, unknown>) {
    return mockRow({ id: 7, name: 'rot-host', agentUrl: 'https://old:9090', status: 'healthy', ...overrides });
  }

  function enrollmentRepo(host: ReturnType<typeof mockRow>, overrides?: Partial<HostRepo>) {
    let row = host;
    return mockRepo({
      findById: mock(() => Promise.resolve(row)),
      update: mock((id: number, fields: { agentUrl?: string }) => {
        row = { ...row, id, ...fields };
        return Promise.resolve(row);
      }),
      ...overrides,
    });
  }

  function enrollmentDeps(overrides: Partial<RotateHostTlsDeps> = {}) {
    const tasks: Array<() => Promise<void>> = [];
    const clock = [STARTED, ENDED];
    const deps: RotateHostTlsDeps = {
      repo: enrollmentRepo(verifiedHost()),
      checkHealth: healthyProbe(),
      provisionTls: mock(async (_hostName: string, _agentUrl: string) => ({ agentUrl: 'https://new:9090' })),
      sleep: () => Promise.resolve(),
      now: () => clock.shift() ?? ENDED,
      processStartedAt: PROCESS_STARTED,
      runDetached: (task) => { tasks.push(task); },
      ...overrides,
    };
    return { deps, tasks };
  }

  function settledWith(deps: RotateHostTlsDeps): SettledTlsEnrollment {
    return (deps.repo.settleTlsEnrollment as ReturnType<typeof mock>).mock.calls[0]?.[2] as SettledTlsEnrollment;
  }

  it('answers as soon as it holds the row, before it reaches the agent, and records the result on the row when it ends', async () => {
    const { deps, tasks } = enrollmentDeps();
    const answer = await handleRotateHostTls(deps, { hostId: 7 });
    expect(answer).toEqual(STARTED_ANSWER);
    expect(deps.repo.claimTlsEnrollment).toHaveBeenCalledWith(7, STARTED, LIVE_SINCE);
    expect(deps.provisionTls).not.toHaveBeenCalled();
    expect(deps.repo.settleTlsEnrollment).not.toHaveBeenCalled();
    expect(tasks).toHaveLength(1);

    await tasks[0]();
    expect(deps.provisionTls).toHaveBeenCalledWith('rot-host', 'https://old:9090', { allowPlaintextEnrollment: false });
    expect(deps.repo.update).toHaveBeenCalledWith(7, { agentUrl: 'https://new:9090' });
    expect(deps.repo.settleTlsEnrollment).toHaveBeenCalledTimes(1);
    expect(deps.repo.settleTlsEnrollment).toHaveBeenCalledWith(
      7,
      STARTED,
      { state: 'done', result: { ok: true, agentUrl: 'https://new:9090', enrolledOverPlainHttp: false, firstVerification: false } },
      ENDED,
    );
  });

  it('runs on the host as it is under the claim, so a run that ended just before it cannot leave the plain HTTP question unasked', async () => {
    const reads = [verifiedHost({ status: 'pending', agentUrl: 'http://new-host:9090' }), verifiedHost({ agentUrl: 'https://new-host:9090' })];
    const { deps, tasks } = enrollmentDeps({
      repo: enrollmentRepo(verifiedHost(), { findById: mock(() => Promise.resolve(reads.length > 1 ? reads.shift()! : reads[0])) }),
    });
    await handleRotateHostTls(deps, { hostId: 7 });
    await tasks[0]();
    expect(deps.provisionTls).toHaveBeenCalledWith('rot-host', 'https://new-host:9090', { allowPlaintextEnrollment: false });
    expect(settledWith(deps)).toMatchObject({ result: { firstVerification: false } });
  });

  it('logs the detail of an expected failure, which the row leaves out for most codes', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { deps, tasks } = enrollmentDeps({
        provisionTls: mock(() => Promise.reject(new TlsProvisionFailure('agent_unreachable', 'ECONNREFUSED\n10.0.0.5'))),
      });
      await handleRotateHostTls(deps, { hostId: 7 });
      await tasks[0]();
      expect(errorSpy.mock.calls).toEqual([['[hosts] The certificate enrollment on rot-host failed, agent_unreachable: ECONNREFUSED 10.0.0.5']]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  describe('against the real provisioning service', () => {
    type Serves = 'http:' | 'https:' | null;

    async function enroll(
      stored: { agentUrl: string; status: 'pending' | 'healthy' | 'unhealthy' },
      serves: Serves,
      request: { agentUrl?: string; acceptPlaintextEnrollment?: boolean } = {},
    ) {
      const storeCert = mock(() => Promise.resolve());
      const { deps, tasks } = enrollmentDeps({
        repo: enrollmentRepo(verifiedHost(stored)),
        provisionTls: (hostName, agentUrl, options) =>
          provisionHostTls(hostName, agentUrl, {
            ...options,
            getSigner: () => Promise.resolve('jwt'),
            signEnrollmentPayload: () => Promise.resolve('signature'),
            storeCert,
            checkHealth: healthyProbe(),
            caCertPem: stored.status === 'pending' ? null : 'OLD PIN',
            sleepFn: () => Promise.resolve(),
            resolveIp: () => Promise.resolve(null),
            fetchFn: ((url: string) => {
              const { protocol, pathname } = new URL(url);
              if (protocol !== serves) return Promise.reject(new TypeError('Unable to connect'));
              return Promise.resolve(Response.json(pathname === '/tls/challenge' ? { nonce: 'n', expiresAt: 1, tlsConfigured: true } : { certPem: 'BEGIN CERTIFICATE', selfRestartScheduled: true }));
            }) as unknown as typeof fetch,
          }),
      });
      await handleRotateHostTls(deps, { hostId: 7, ...request });
      await tasks[0]();
      const row = enrollmentRowFeedback({ at: ENDED.toISOString(), ...settledWith(deps) }, { pending: false });
      return { storeCert, row };
    }

    let quiet: Array<{ mockRestore: () => void }> = [];
    beforeEach(() => {
      quiet = [spyOn(console, 'warn').mockImplementation(() => undefined), spyOn(console, 'error').mockImplementation(() => undefined)];
    });
    afterEach(() => {
      for (const spy of quiet) spy.mockRestore();
    });

    it.each(['http://box:9090', 'https://box:9090'])('asks before it enrolls a verified host stored as %s whose agent serves plain HTTP, and pins nothing', async (agentUrl) => {
      const { storeCert, row } = await enroll({ agentUrl, status: 'unhealthy' }, 'http:');
      expect(storeCert).not.toHaveBeenCalled();
      expect(row).toEqual({ severity: 'warning', message: tlsFailureMessage('plaintext_confirmation_required', 'verifiedRow') });
    });

    it('enrolls that host once confirmed, and tells the user to compare the fingerprint', async () => {
      const { storeCert, row } = await enroll({ agentUrl: 'http://box:9090', status: 'unhealthy' }, 'http:', { acceptPlaintextEnrollment: true });
      expect(storeCert).toHaveBeenCalledTimes(1);
      expect(row).toEqual({ severity: 'warning', message: enrolledOverPlainHttpMessage('https://box:9090') });
    });

    it('says an agent that is down could not be reached, instead of claiming that it serves plain HTTP', async () => {
      const { row } = await enroll({ agentUrl: 'https://box:9090', status: 'unhealthy' }, null);
      expect(row).toEqual({ severity: 'error', message: tlsFailureMessage('agent_unreachable', 'verifiedRow') });
    });

    it('enrolls over HTTPS when a wizard left open verifies a host that was verified in another tab', async () => {
      const { row } = await enroll({ agentUrl: 'https://box:9090', status: 'healthy' }, 'https:', { agentUrl: 'http://box:9090' });
      expect(row).toEqual({ severity: 'success', message: tlsRotatedMessage('https://box:9090') });
    });

    it('verifies a new host over plain HTTP without a question and says it is verified', async () => {
      const { row } = await enroll({ agentUrl: 'http://box:9090', status: 'pending' }, 'http:');
      expect(row).toEqual({ severity: 'success', message: hostVerifiedMessage('https://box:9090') });
    });
  });

  it('throws for a host that does not exist, before it claims anything', async () => {
    const { deps, tasks } = enrollmentDeps({ repo: mockRepo({ findById: mock(() => Promise.resolve(null)) }) });
    await expect(handleRotateHostTls(deps, { hostId: 999 })).rejects.toThrow('Host with id 999 not found');
    expect(deps.repo.claimTlsEnrollment).not.toHaveBeenCalled();
    expect(tasks).toHaveLength(0);
  });

  it('refuses without reaching the agent while another enrollment holds the row', async () => {
    const { deps, tasks } = enrollmentDeps({
      repo: enrollmentRepo(verifiedHost({ tlsEnrollment: { state: 'running', at: STARTED } }), { claimTlsEnrollment: mock(() => Promise.resolve(false)) }),
    });
    expect(await handleRotateHostTls(deps, { hostId: 7 })).toEqual({
      hostId: 7,
      at: STARTED.toISOString(),
      started: false,
      code: 'enrollment_already_running',
    });
    expect(deps.provisionTls).not.toHaveBeenCalled();
    expect(deps.repo.settleTlsEnrollment).not.toHaveBeenCalled();
    expect(tasks).toHaveLength(0);
  });

  it.each([
    ['a running agent update', { agentUpdate: { state: 'running', at: new Date('2026-12-16T09:59:30.000Z') } }, 'update_already_running'],
    ['its own kind next to an agent update older than that kind\'s bound', { agentUpdate: { state: 'running', at: new Date('2026-12-16T09:49:00.000Z') }, tlsEnrollment: { state: 'running', at: STARTED } }, 'enrollment_already_running'],
  ])('names the run in the way when the row holds %s', async (_name, held, code) => {
    const { deps, tasks } = enrollmentDeps({
      repo: enrollmentRepo(verifiedHost(held), { claimTlsEnrollment: mock(() => Promise.resolve(false)) }),
    });
    expect(await handleRotateHostTls(deps, { hostId: 7 })).toMatchObject({ started: false, code });
    expect(tasks).toHaveLength(0);
  });

  it('claims again each time the run in the way ended before it could be named, with a start after that end', async () => {
    const answers = [false, false, true];
    const { deps, tasks } = enrollmentDeps({
      repo: enrollmentRepo(verifiedHost({ agentUpdate: { state: 'errored', at: STARTED } }), {
        claimTlsEnrollment: mock(() => Promise.resolve(answers.shift() ?? false)),
      }),
    });
    expect(await handleRotateHostTls(deps, { hostId: 7 })).toEqual({ hostId: 7, at: ENDED.toISOString(), started: true });
    expect((deps.repo.claimTlsEnrollment as ReturnType<typeof mock>).mock.calls.map(([, startedAt]) => startedAt as Date)).toEqual([STARTED, ENDED, ENDED]);
    expect(tasks).toHaveLength(1);
  });

  it('fails the request, and names no run, when nothing holds the host and every claim is still refused', async () => {
    const { deps, tasks } = enrollmentDeps({ repo: enrollmentRepo(verifiedHost(), { claimTlsEnrollment: mock(() => Promise.resolve(false)) }) });
    const failure = await handleRotateHostTls(deps, { hostId: 7 }).catch((err: unknown) => err);
    expect(failure).toHaveProperty('message', expect.stringContaining('Could not claim'));
    expect(tasks).toHaveLength(0);
  });

  it('enrolls once when two requests for the same host arrive together', async () => {
    let held = false;
    const { deps, tasks } = enrollmentDeps({
      repo: enrollmentRepo(verifiedHost(), {
        findById: mock(() => Promise.resolve(verifiedHost(held ? { tlsEnrollment: { state: 'running', at: STARTED } } : {}))),
        claimTlsEnrollment: mock(() => {
          const free = !held;
          held = true;
          return Promise.resolve(free);
        }),
      }),
    });
    const answers = await Promise.all([handleRotateHostTls(deps, { hostId: 7 }), handleRotateHostTls(deps, { hostId: 7 })]);
    expect(answers.map((answer) => answer.started).sort()).toEqual([false, true]);
    await Promise.all(tasks.map((task) => task()));
    expect(deps.provisionTls).toHaveBeenCalledTimes(1);
  });

  it('lets a new run take over a running row older than the stale bound, or one that started before this process', async () => {
    const AFTER_BOTH_BOUNDS = new Date('2026-12-16T09:55:00.000Z');
    const { deps } = enrollmentDeps({ processStartedAt: AFTER_BOTH_BOUNDS });
    await handleRotateHostTls(deps, { hostId: 7 });
    expect(deps.repo.claimTlsEnrollment).toHaveBeenCalledWith(7, STARTED, { agentUpdate: AFTER_BOTH_BOUNDS, tlsEnrollment: AFTER_BOTH_BOUNDS });

    const { deps: longRunning } = enrollmentDeps();
    await handleRotateHostTls(longRunning, { hostId: 7 });
    expect(longRunning.repo.claimTlsEnrollment).toHaveBeenCalledWith(7, STARTED, LIVE_SINCE);
  });

  it('provisions against an explicit agentUrl override and persists only the flipped https URL', async () => {
    const { deps, tasks } = enrollmentDeps();
    await handleRotateHostTls(deps, { hostId: 7, agentUrl: 'http://candidate:9090' });
    await tasks[0]();
    expect(deps.provisionTls).toHaveBeenCalledWith('rot-host', 'http://candidate:9090', { allowPlaintextEnrollment: false });
    expect(deps.repo.update).toHaveBeenCalledWith(7, { agentUrl: 'https://new:9090' });
  });

  it('records the failure code on the row and never writes the host when provisioning with an agentUrl override fails', async () => {
    const { deps, tasks } = enrollmentDeps({
      provisionTls: mock(() => Promise.reject(new TlsProvisionFailure('signature_invalid', 'the agent does not trust this keypair'))),
    });
    await handleRotateHostTls(deps, { hostId: 7, agentUrl: 'http://candidate:9090' });
    await tasks[0]();
    expect(settledWith(deps)).toEqual({
      state: 'done',
      result: { ok: false, code: 'signature_invalid', message: 'the agent does not trust this keypair' },
    });
    expect(deps.repo.update).not.toHaveBeenCalled();
    expect(deps.repo.delete).not.toHaveBeenCalled();
    expect(deps.checkHealth).not.toHaveBeenCalled();
  });

  it('records a missing keypair as no_keypair', async () => {
    const { deps, tasks } = enrollmentDeps({ provisionTls: mock(() => Promise.reject(missingAgentKeypairError('rot-host'))) });
    await handleRotateHostTls(deps, { hostId: 7 });
    await tasks[0]();
    expect(settledWith(deps)).toMatchObject({ state: 'done', result: { ok: false, code: 'no_keypair' } });
    expect(deps.repo.update).not.toHaveBeenCalled();
  });

  it('records an end time after the start when the run ends in the millisecond it started', async () => {
    const { deps, tasks } = enrollmentDeps({ now: () => STARTED });
    await handleRotateHostTls(deps, { hostId: 7 });
    await tasks[0]();
    expect(deps.repo.settleTlsEnrollment).toHaveBeenCalledWith(7, STARTED, settledWith(deps), new Date(STARTED.getTime() + 1));
  });

  it('marks the row errored, not interrupted, when the enrollment crashes, and leaves the host as it was', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { deps, tasks } = enrollmentDeps({ provisionTls: mock(() => Promise.reject(new Error('pool exhausted'))) });
      await handleRotateHostTls(deps, { hostId: 7 });
      await tasks[0]();
      expect(deps.repo.settleTlsEnrollment).toHaveBeenCalledWith(7, STARTED, { state: 'errored' }, ENDED);
      expect(deps.repo.update).not.toHaveBeenCalled();
      expect(errorSpy.mock.calls[0]?.[0]).toBe('[hosts] The certificate enrollment on rot-host crashed:');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('refuses plain HTTP on a verified host until the request carries the confirmation', async () => {
    const { deps, tasks } = enrollmentDeps();
    await handleRotateHostTls(deps, { hostId: 7 });
    await tasks[0]();
    expect(deps.provisionTls).toHaveBeenLastCalledWith('rot-host', 'https://old:9090', { allowPlaintextEnrollment: false });

    const { deps: confirmed, tasks: confirmedTasks } = enrollmentDeps({
      provisionTls: mock(async () => ({ agentUrl: 'https://new:9090', enrolledOverPlainHttp: true })),
    });
    await handleRotateHostTls(confirmed, { hostId: 7, acceptPlaintextEnrollment: true });
    await confirmedTasks[0]();
    expect(confirmed.provisionTls).toHaveBeenLastCalledWith('rot-host', 'https://old:9090', { allowPlaintextEnrollment: true });
    expect(settledWith(confirmed)).toEqual({
      state: 'done',
      result: { ok: true, agentUrl: 'https://new:9090', enrolledOverPlainHttp: true, firstVerification: false },
    });
  });

  it('needs no plain HTTP confirmation for the first verification of a new host', async () => {
    const { deps, tasks } = enrollmentDeps({
      repo: enrollmentRepo(verifiedHost({ status: 'pending', agentUrl: 'http://new-host:9090' })),
    });
    await handleRotateHostTls(deps, { hostId: 7 });
    await tasks[0]();
    expect(deps.provisionTls).toHaveBeenCalledWith('rot-host', 'http://new-host:9090', { allowPlaintextEnrollment: true });
    expect(settledWith(deps)).toEqual({
      state: 'done',
      result: { ok: true, agentUrl: 'https://new:9090', enrolledOverPlainHttp: false, firstVerification: true },
    });
  });

  it('records the clock on the host at once when it stops the rotation, so the row does not say Online beside it', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const updateHealth = mock(() => Promise.resolve());
      const { deps, tasks } = enrollmentDeps({
        repo: { ...enrollmentRepo(verifiedHost()), updateHealth },
        provisionTls: mock(() => Promise.reject(new TlsProvisionFailure('clock_wrong', '30 seconds behind'))),
        checkHealth: mock(async () => ({ healthy: false as const, reason: 'clock-wrong' as const, error: '30 seconds behind' })),
      });
      await handleRotateHostTls(deps, { hostId: 7 });
      await tasks[0]();
      expect(updateHealth).toHaveBeenCalledWith(7, { status: 'unhealthy', failure: { code: 'clock-wrong', detail: '30 seconds behind' } }, 'https://old:9090');
      expect(settledWith(deps)).toEqual({ state: 'done', result: { ok: false, code: 'clock_wrong', message: '30 seconds behind' } });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('re-probes the rotated host and records its verdict, so a cause about the old certificate does not outlive the rotation', async () => {
    const updateHealth = mock(() => Promise.resolve());
    const { deps, tasks } = enrollmentDeps({
      repo: enrollmentRepo(
        verifiedHost({ status: 'unhealthy', failure: { code: 'certificate-rejected', detail: 'self signed certificate' } }),
        { updateHealth },
      ),
    });
    await handleRotateHostTls(deps, { hostId: 7 });
    await tasks[0]();
    expect(deps.checkHealth).toHaveBeenCalledWith('https://new:9090', 'rot-host');
    expect(updateHealth).toHaveBeenCalledWith(7, { status: 'healthy', failure: null }, 'https://new:9090');
  });

  it('retries the final row write, so one failed write does not leave the row enrolling', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      let writes = 0;
      const delays: number[] = [];
      const settleTlsEnrollment = mock(() => (++writes < 3 ? Promise.reject(new Error('connection reset')) : Promise.resolve()));
      const { deps, tasks } = enrollmentDeps({
        repo: enrollmentRepo(verifiedHost(), { settleTlsEnrollment }),
        sleep: (ms) => { delays.push(ms); return Promise.resolve(); },
      });
      await handleRotateHostTls(deps, { hostId: 7 });
      await tasks[0]();
      expect(settleTlsEnrollment).toHaveBeenCalledTimes(3);
      expect(delays).toEqual([1000, 2000]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('gives up after the retries without throwing, leaving the stale bound to free the row', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const settleTlsEnrollment = mock(() => Promise.reject(new Error('connection reset')));
      const { deps, tasks } = enrollmentDeps({ repo: enrollmentRepo(verifiedHost(), { settleTlsEnrollment }) });
      await handleRotateHostTls(deps, { hostId: 7 });
      await tasks[0]();
      expect(settleTlsEnrollment).toHaveBeenCalledTimes(4);
      expect(errorSpy.mock.calls.at(-1)?.[0]).toBe(
        '[hosts] Could not record the end of the certificate enrollment on rot-host, the row reads as stopped after 15 minutes:',
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('recoverInterruptedTlsEnrollments', () => {
  it('marks every enrollment that started before this process as interrupted', async () => {
    const infoSpy = spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      const interruptTlsEnrollments = mock(() => Promise.resolve([3]));
      const processStartedAt = new Date('2026-12-16T10:00:00Z');
      const now = new Date('2026-12-16T10:00:05Z');
      await recoverInterruptedTlsEnrollments({ interruptTlsEnrollments }, processStartedAt, now);
      expect(interruptTlsEnrollments).toHaveBeenCalledWith(processStartedAt, now);
      expect(infoSpy).toHaveBeenCalledWith('[Server] Marked 1 certificate enrollment(s) interrupted by the restart');
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('says nothing when no enrollment was running', async () => {
    const infoSpy = spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      await recoverInterruptedTlsEnrollments({ interruptTlsEnrollments: mock(() => Promise.resolve([])) }, new Date(), new Date());
      expect(infoSpy).not.toHaveBeenCalled();
    } finally {
      infoSpy.mockRestore();
    }
  });
});

describe('handleUpdateHost', () => {
  it('updates agentUrl and returns mapped HostListItem when name is unchanged', async () => {
    const updatedRow = mockRow({ name: 'test-host', agentUrl: 'http://new-url:9090' });
    const repo = mockRepo({ update: mock(() => Promise.resolve(updatedRow)) });
    const deps = baseDeps();
    deps.repo = repo;

    const result = await handleUpdateHost({ ...deps, checkHealth: healthyProbe() }, { hostId: 1, name: 'test-host', agentUrl: 'http://new-url:9090' });

    expect(result.name).toBe('test-host');
    expect(result.agentUrl).toBe('http://new-url:9090');
    expect(repo.update).toHaveBeenCalledWith(1, { agentUrl: 'http://new-url:9090' });
  });

  it('throws when host not found', async () => {
    const deps = baseDeps({ findById: mock(() => Promise.resolve(null)) });
    await expect(handleUpdateHost({ ...deps, checkHealth: healthyProbe() }, { hostId: 999 })).rejects.toThrow('not found');
  });

  it('rejects a changed name and does not write', async () => {
    const repo = mockRepo();
    const deps = baseDeps();
    deps.repo = repo;

    await expect(
      handleUpdateHost({ ...deps, checkHealth: healthyProbe() }, { hostId: 1, name: 'renamed', agentUrl: 'http://new-url:9090' }),
    ).rejects.toThrow(/cannot be changed after enrollment/);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('treats a whitespace-padded matching name as unchanged', async () => {
    const repo = mockRepo();
    const deps = baseDeps();
    deps.repo = repo;

    await handleUpdateHost({ ...deps, checkHealth: healthyProbe() }, { hostId: 1, name: '  test-host  ', agentUrl: 'http://x:9090' });

    expect(repo.update).toHaveBeenCalledWith(1, { agentUrl: 'http://x:9090' });
  });

  it('updates agentUrl when name is omitted', async () => {
    const repo = mockRepo();
    const deps = baseDeps();
    deps.repo = repo;

    await handleUpdateHost({ ...deps, checkHealth: healthyProbe() }, { hostId: 1, agentUrl: 'http://x:9090' });

    expect(repo.update).toHaveBeenCalledWith(1, { agentUrl: 'http://x:9090' });
  });

  describe('re-probing after the URL changes', () => {
    function staleHost(status: 'unhealthy' | 'pending') {
      let row = mockRow({
        status,
        agentUrl: 'http://old:9090',
        failure: status === 'unhealthy' ? { code: 'unreachable', detail: 'Agent returned status 404' } : null,
      });
      const updateHealth = mock(() => Promise.resolve());
      const repo = mockRepo({
        findById: mock(() => Promise.resolve(row)),
        update: mock((id: number, fields: { agentUrl?: string }) => {
          row = { ...row, id, ...fields };
          return Promise.resolve(row);
        }),
        updateHealth,
      });
      return { repo, updateHealth };
    }

    it('probes the new URL and records its verdict, so the old cause does not outlive the edit', async () => {
      const { repo, updateHealth } = staleHost('unhealthy');
      const checkHealth = healthyProbe();

      await handleUpdateHost({ repo, checkHealth }, { hostId: 1, agentUrl: 'http://new:9090' });

      expect(checkHealth).toHaveBeenCalledWith('http://new:9090', 'test-host');
      expect(updateHealth).toHaveBeenCalledWith(1, { status: 'healthy', failure: null }, 'http://new:9090');
    });

    it('records the new cause when the new URL fails too', async () => {
      const { repo, updateHealth } = staleHost('unhealthy');
      const checkHealth = mock(() =>
        Promise.resolve({ healthy: false as const, reason: 'offline' as const, error: 'refused' }));

      await handleUpdateHost({ repo, checkHealth }, { hostId: 1, agentUrl: 'http://new:9090' });

      expect(updateHealth).toHaveBeenCalledWith(
        1,
        { status: 'unhealthy', failure: { code: 'offline', detail: 'refused' } },
        'http://new:9090',
      );
    });

    it('does not probe when the URL is unchanged', async () => {
      const { repo } = staleHost('unhealthy');
      const checkHealth = healthyProbe();

      await handleUpdateHost({ repo, checkHealth }, { hostId: 1, agentUrl: 'http://old:9090' });

      expect(checkHealth).not.toHaveBeenCalled();
    });

    it('probes a pending host after the edit and keeps it pending when the new URL fails', async () => {
      const { repo, updateHealth } = staleHost('pending');
      const checkHealth = mock(() =>
        Promise.resolve({ healthy: false as const, reason: 'awaiting-enrollment' as const, error: 'plain HTTP' }));

      await handleUpdateHost({ repo, checkHealth }, { hostId: 1, agentUrl: 'http://new:9090' });

      expect(updateHealth).toHaveBeenCalledWith(
        1,
        { status: 'pending', failure: { code: 'awaiting-enrollment', detail: 'plain HTTP' } },
        'http://new:9090',
      );
    });

    it('still saves the edit when the re-check cannot be recorded', async () => {
      const { repo } = staleHost('unhealthy');
      const checkHealth = mock(() => Promise.reject(new Error('probe crashed')));
      const consoleError = spyOn(console, 'error').mockImplementation(() => undefined);

      const result = await handleUpdateHost({ repo, checkHealth }, { hostId: 1, agentUrl: 'http://new:9090' });

      expect(result.agentUrl).toBe('http://new:9090');
      expect(consoleError).toHaveBeenCalled();
      consoleError.mockRestore();
    });
  });
});

describe('handleGetHostPublicJwk', () => {
  it('returns the stored public JWK for the host', async () => {
    const jwk = { kty: 'OKP', crv: 'Ed25519', x: 'stored-x' } as import('jose').JWK;
    const deps = {
      ...baseDeps(),
      keypairs: { ...makeKeypairsMock(), getPublicJwkForHost: mock(async () => jwk) },
    };

    const result = await handleGetHostPublicJwk(deps, { hostId: 1 });

    expect(result.publicJwk).toEqual(jwk);
    expect(deps.keypairs.getPublicJwkForHost).toHaveBeenCalledWith('test-host');
  });

  it('throws when host not found', async () => {
    const deps = {
      ...baseDeps({ findById: mock(() => Promise.resolve(null)) }),
      keypairs: makeKeypairsMock(),
    };
    await expect(handleGetHostPublicJwk(deps, { hostId: 999 })).rejects.toThrow('not found');
  });

  it('throws when the host has no keypair', async () => {
    const deps = {
      ...baseDeps(),
      keypairs: { ...makeKeypairsMock(), getPublicJwkForHost: mock(async () => null) },
    };
    await expect(handleGetHostPublicJwk(deps, { hostId: 1 })).rejects.toThrow(/no keypair for host/);
  });
});

describe('handleRotateHostKeypair', () => {
  it('regenerates the keypair via createForHost and returns the new JWK', async () => {
    const newJwk = { kty: 'OKP', crv: 'Ed25519', x: 'new-x' } as import('jose').JWK;
    const keypairs = { ...makeKeypairsMock(), createForHost: mock(async () => ({ publicJwk: newJwk })) };
    const deps = { ...baseDeps(), keypairs };

    const result = await handleRotateHostKeypair(deps, { hostId: 1 });

    expect(result).toEqual({ hostId: 1, publicJwk: newJwk });
    expect(keypairs.createForHost).toHaveBeenCalledWith('test-host');
  });

  it('does not modify the host record', async () => {
    const repo = mockRepo();
    const deps = { ...baseDeps(), repo, keypairs: makeKeypairsMock() };

    await handleRotateHostKeypair(deps, { hostId: 1 });

    expect(repo.update).not.toHaveBeenCalled();
    expect(repo.updateHealth).not.toHaveBeenCalled();
    expect(repo.delete).not.toHaveBeenCalled();
  });

  it('throws when host not found', async () => {
    const deps = {
      ...baseDeps({ findById: mock(() => Promise.resolve(null)) }),
      keypairs: makeKeypairsMock(),
    };
    await expect(handleRotateHostKeypair(deps, { hostId: 999 })).rejects.toThrow('not found');
  });
});

describe('handleUpdateAgent', () => {
  const getSigner = mock(async (_name: string) => mock(async () => 'jwt-token'));

  const TEST_DIGEST = 'sha256:' + 'b'.repeat(64);
  const TEST_TARGET = `ghcr.io/jaredglaser/homelab-manager-agent@${TEST_DIGEST}`;

  function chunkedStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
    let index = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index >= chunks.length) controller.close();
        else controller.enqueue(chunks[index++]);
      },
    });
  }

  function updateDeps(
    repo?: Partial<HostRepo>,
    checkHealth?: (url: string, hostName: string) => Promise<import('@/lib/hosts/host-utils').HealthCheckOutcome>,
    resolveAgentImageDigest?: (imageRef: string) => Promise<string>,
  ) {
    return {
      ...baseDeps(repo),
      getSigner,
      checkHealth: checkHealth ?? mock(() => Promise.resolve({ healthy: true as const, version: '1.0.0' })),
      resolveAgentImageRelease: async (imageRef: string) => {
        const digest = await (resolveAgentImageDigest ?? (() => Promise.resolve(TEST_DIGEST)))(imageRef);
        return { digest, sourceHash: null };
      },
    };
  }

  function withFetch(impl: () => Promise<Response>): { restore: () => void; fetchMock: ReturnType<typeof mock> } {
    const fetchMock = mock(impl);
    const original = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    return { restore: () => { globalThis.fetch = original; }, fetchMock };
  }

  async function updateAndConfirm(deps: UpdateAgentDeps, data: { hostId: number }) {
    let confirmation: Promise<void> | undefined;
    const answer = await handleUpdateAgent({ ...deps, runDetached: (task) => { confirmation = task(); } }, data);
    const { at: _at, ...result } = answer;
    if (!result.healthy) throw new Error(`the update was refused: ${result.code}`);
    await confirmation;
    const calls = (deps.repo.settleAgentUpdate as ReturnType<typeof mock>).mock.calls;
    const settled = calls.at(-1)?.[2] as SettledAgentUpdate | null;
    if (settled?.state !== 'done') throw new Error(`the confirmation settled the row as ${JSON.stringify(settled)}`);
    return { hostId: result.hostId, ...settled.result };
  }

  it('throws when host not found', async () => {
    const deps = updateDeps({ findById: mock(() => Promise.resolve(null)) });
    await expect(updateAndConfirm(deps, { hostId: 99 })).rejects.toThrow('not found');
  });

  describe('when the source hashes are known', () => {
    const HASH = 'e'.repeat(64);

    function hashDeps(agentSourceHash: string | undefined, release: { sourceHash: string | null | undefined }) {
      const checkHealth = mock(() => Promise.resolve({ healthy: true as const, version: '1.0.0', agentSourceHash }));
      return {
        ...updateDeps(undefined, checkHealth),
        resolveAgentImageRelease: () => Promise.resolve({ digest: TEST_DIGEST, ...release }),
        sleep: () => Promise.resolve(),
      };
    }

    function agentAnswersCurrent() {
      return withFetch(() => Promise.resolve(new Response(JSON.stringify({ updateAvailable: false }), { status: 200 })));
    }

    it('answers already current without calling the agent when both hashes are equal', async () => {
      const { restore, fetchMock } = agentAnswersCurrent();
      try {
        const deps = hashDeps(HASH, { sourceHash: HASH });
        const result = await updateAndConfirm(deps, { hostId: 1 });
        expect(result).toEqual({ hostId: 1, healthy: true, outcome: 'already_current' });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(deps.repo.updateAgentInfo).toHaveBeenCalledWith(1, { outOfDate: false });
      } finally {
        restore();
      }
    });

    it.each([
      ['the hashes differ', 'a'.repeat(64), { sourceHash: HASH }],
      ['the agent reports no hash', undefined, { sourceHash: HASH }],
      ['the image has no hash label', HASH, { sourceHash: null }],
      ['the label read failed', HASH, { sourceHash: undefined }],
    ])('calls the agent when %s', async (_case, agentHash, release) => {
      const { restore, fetchMock } = agentAnswersCurrent();
      try {
        const result = await updateAndConfirm(hashDeps(agentHash, release), { hostId: 1 });
        expect(result).toEqual({ hostId: 1, healthy: true, outcome: 'already_current' });
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        restore();
      }
    });
  });

  it('resolves the build-time image to a digest and sends it as the trigger target', async () => {
    const { restore, fetchMock } = withFetch(() => Promise.resolve(new Response(JSON.stringify({ updateAvailable: false }), { status: 200 })));
    try {
      const resolveAgentImageDigest = mock(async (_imageRef: string) => TEST_DIGEST);
      const deps = updateDeps(undefined, undefined, resolveAgentImageDigest);
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result.healthy).toBe(true);
      expect(resolveAgentImageDigest).toHaveBeenCalledWith(getAgentImage());
      expect(resolveAgentImageDigest).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        'http://192.168.1.10:9090/agent/update',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ targetImage: TEST_TARGET }),
        }),
      );
    } finally {
      restore();
    }
  });

  it('fails without triggering when the registry cannot resolve the digest', async () => {
    const { restore, fetchMock } = withFetch(() => Promise.resolve(new Response('{"started":true}', { status: 202 })));
    try {
      const deps = updateDeps(undefined, undefined, mock(() => Promise.reject(new Error('ghcr.io answered HTTP 404'))));
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result.healthy).toBe(false);
      if (!result.healthy) {
        expect(result.code).toBe('image_digest_unresolved');
      }
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('fails before update when the agent is offline', async () => {
    const { restore, fetchMock } = withFetch(() => Promise.resolve(new Response('{"started":true}', { status: 202 })));
    try {
      const deps = updateDeps(undefined, mock(() => Promise.resolve({ healthy: false as const, reason: 'offline' as const, error: 'connection refused' })));
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result.healthy).toBe(false);
      if (!result.healthy) expect(result.code).toBe('offline');
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it.each([
    ['a login page', 200, '<html>Sign in</html>'],
    ['another service', 200, '{"ok":true}'],
    ['a login page', 202, '<html>Sign in</html>'],
  ])('does not mark the host up to date when %s answers the update with HTTP %i', async (_name, status, body) => {
    using errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const { restore } = withFetch(() => Promise.resolve(new Response(body, { status })));
    try {
      const repo = mockRepo();
      const result = await updateAndConfirm(updateDeps(repo), { hostId: 1 });
      expect(result).toMatchObject({ healthy: false, code: 'agent_not_answering', message: `HTTP ${status}` });
      expect(repo.updateAgentInfo).not.toHaveBeenCalled();
      expect(String(errorSpy.mock.calls[0]?.[0])).toContain('Could not read the reply to the update request');
    } finally {
      restore();
    }
  });

  it.each([
    ['an HTTP 200 the agent sent in another shape', () => agentResponse('{}', { status: 200 })],
    ['an HTTP 202 cut off by the restart', () => new Response(new ReadableStream({ pull: (stream) => stream.error(new Error('connection reset')) }), { status: 202 })],
  ])('checks which image runs after %s', async (_name, answer) => {
    using errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const timers = mockSetTimeout({ fireImmediately: true });
    const { restore } = withFetch(() => Promise.resolve(answer()));
    try {
      const checkHealth = mock(() => Promise.resolve({ healthy: true as const, version: '1.0.0', agentImageDigest: TEST_DIGEST }));
      const result = await updateAndConfirm(updateDeps(undefined, checkHealth), { hostId: 1 });
      expect(checkHealth.mock.calls.length).toBeGreaterThan(1);
      expect(result.healthy).toBe(true);
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      timers.restore();
      restore();
    }
  });

  describe('the server log of a failed update', () => {
    async function logOf(deps: UpdateAgentDeps, answer: () => Promise<Response>) {
      const timers = mockSetTimeout({ fireImmediately: true });
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
      const { restore } = withFetch(answer);
      try {
        const result = await updateAndConfirm(deps, { hostId: 1 });
        return { result, lines: errorSpy.mock.calls };
      } finally {
        restore();
        errorSpy.mockRestore();
        timers.restore();
      }
    }

    const down = { healthy: false as const, reason: 'offline' as const, error: 'ECONNREFUSED\n10.0.0.5' };
    const accepted = () => Promise.resolve(new Response('{"started":true}', { status: 202 }));
    const refused = (status: number, body: object) => () => Promise.resolve(agentResponse(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
    const onHttps = { findById: () => Promise.resolve(mockRow({ agentUrl: 'https://192.168.1.10:9090' })) };
    const failedRead = () => Promise.reject(new Error('connection terminated'));
    const refuseToConnect = (() => Promise.reject(new Error('refused'))) as unknown as typeof fetch;

    it.each<[string, () => UpdateAgentDeps, () => Promise<Response>, string]>([
      ['a health check that failed before it', () => updateDeps(undefined, mock(() => Promise.resolve(down))), accepted, 'offline: ECONNREFUSED 10.0.0.5'],
      ['an agent that did not come back', () => {
        let calls = 0;
        return updateDeps(undefined, mock(() => Promise.resolve(++calls === 1 ? { healthy: true as const, version: '1.0.0' } : down)));
      }, accepted, 'agent_did_not_restart: ECONNREFUSED 10.0.0.5'],
      ['a request that could not be signed', () => ({ ...updateDeps(), getSigner: () => Promise.resolve(() => Promise.reject(new Error('key encoding failed'))) }), accepted, 'token_signing_failed: Error: key encoding failed'],
      ['a keypair that could not be read', () => ({ ...updateDeps(), getSigner: () => Promise.reject(new Error('keyring locked')) }), accepted, 'keypair_unread: Error: keyring locked'],
      ['a health check whose pin could not be read', () => updateDeps(onHttps, createCheckHealth(failedRead)), accepted, 'certificate_unread: Reading the pinned certificate failed: connection terminated'],
      ['an update request whose pin could not be read', () => ({ ...updateDeps(onHttps), getCaCert: failedRead }), accepted, 'certificate_unread: Reading the pinned certificate failed: connection terminated'],
      ['a registry that did not name the image', () => updateDeps(undefined, undefined, () => Promise.reject(new Error('ghcr.io answered HTTP 404'))), accepted, 'image_digest_unresolved: Error: ghcr.io answered HTTP 404'],
      ['a health check without a pinned certificate', () => updateDeps({ findById: () => Promise.resolve(mockRow({ agentUrl: 'https://192.168.1.10:9090' })) }, (url) => checkAgentHealth(url, 1000, refuseToConnect)), accepted, `pin_missing: ${new AgentTlsPinMissingError().message}`],
      ['an update request without a pinned certificate', () => updateDeps({ findById: () => Promise.resolve(mockRow({ agentUrl: 'https://192.168.1.10:9090' })) }), accepted, `pin_missing: ${new AgentTlsPinMissingError().message}`],
      ['a request that reached nothing', () => updateDeps(), () => Promise.reject(new Error('no route')), 'agent_unreachable: no route'],
      ['a refusal', () => updateDeps(), refused(400, { error: 'agent sentence', code: 'update_target_not_pinned' }), 'update_target_not_pinned: HTTP 400: agent sentence'],
      ['a refusal of unknown shape', () => updateDeps(), refused(500, { message: 'disk full' }), 'agent_reported_error: HTTP 500: {"message":"disk full"}'],
      ['a refusal with no body', () => updateDeps(), () => Promise.resolve(agentResponse('', { status: 500 })), 'agent_reported_error: HTTP 500: empty body'],
      ['a proxy that answered', () => updateDeps(), () => Promise.resolve(new Response('Bad Gateway', { status: 502 })), 'agent_not_answering: Something other than the agent answered the update request: HTTP 502: Bad Gateway'],
    ])('names the host and the cause in one line after %s, and stores none of it that the row does not show', async (_label, deps, answer, line) => {
      const { result, lines } = await logOf(deps(), answer);
      expect(lines).toEqual([[`[hosts] The agent update on test-host failed, ${line}`]]);
      if (result.healthy) throw new Error('the update did not fail');
      expect(result.message).toBe(result.code === 'agent_not_answering' ? 'HTTP 502' : '');
    });
  });

  it("drops the agent's opening words from a failed start, since the row says them", async () => {
    const { restore } = withFetch(() => Promise.resolve(agentResponse(JSON.stringify(routeErrorBody('update_start_failed', { detail: 'no space left on device' })), { status: 500 })));
    try {
      const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
      expect(result).toEqual({ hostId: 1, healthy: false, code: 'update_start_failed', message: 'no space left on device' });
    } finally {
      restore();
    }
  });

  it('keeps those words anywhere else in an agent message, and in any other refusal', async () => {
    const words = 'Could not start the agent update: ';
    for (const [code, error] of [['update_start_failed', `disk full. ${words}x`], ['agent_reported_error', `${words}x`]]) {
      const { restore } = withFetch(() => Promise.resolve(agentResponse(JSON.stringify({ code, error }), { status: 500 })));
      try {
        expect(await updateAndConfirm(updateDeps(), { hostId: 1 })).toMatchObject({ code, message: error });
      } finally {
        restore();
      }
    }
  });

  it('reports already current without polling when no update is available', async () => {
    const { restore, fetchMock } = withFetch(() => Promise.resolve(new Response(JSON.stringify({ updateAvailable: false }), { status: 200 })));
    try {
      const repo = mockRepo();
      const deps = updateDeps(repo);
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result).toEqual({ hostId: 1, healthy: true, outcome: 'already_current' });
      expect(repo.updateAgentInfo).toHaveBeenCalledWith(1, { imageDigest: TEST_DIGEST, outOfDate: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith('http://192.168.1.10:9090/agent/update', expect.objectContaining({ method: 'POST' }));
    } finally {
      restore();
    }
  });

  it('polls until the version changes and records the new version', async () => {
    let polls = 0;
    const repo = mockRepo();
    const { restore } = withFetch(() => Promise.resolve(new Response(JSON.stringify({ started: true }), { status: 202 })));
    try {
      const deps = updateDeps(repo, mock(() => {
        polls++;
        return Promise.resolve({ healthy: true as const, version: polls === 1 ? '1.0.0' : '2.0.0' });
      }));
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result).toEqual({ hostId: 1, healthy: true, outcome: 'updated', version: '2.0.0' });
      expect(repo.updateHealth).toHaveBeenCalledWith(1, { status: 'healthy', failure: null }, 'http://192.168.1.10:9090');
      expect(repo.updateAgentInfo).toHaveBeenCalledWith(1, { version: '2.0.0', imageDigest: TEST_DIGEST, outOfDate: false });
    } finally {
      restore();
    }
  });

  it.each<[string, Error, HostFailureCode]>([
    ['is missing', missingAgentKeypairError('test-host'), 'keypair_unavailable'],
    ['cannot be read', new Error('Agent keypair decryption failed'), 'keypair_unread'],
  ])('names a keypair that %s', async (_label, error, code) => {
    const result = await updateAndConfirm({ ...updateDeps(), getSigner: () => Promise.reject(error) }, { hostId: 1 });
    expect(result).toEqual({ hostId: 1, healthy: false, code, message: '' });
  });

  it('stores the status a failed check before the update found', async () => {
    const down = { healthy: false as const, reason: 'awaiting-enrollment' as const, error: 'plain HTTP' };
    const deps = updateDeps({ findById: () => Promise.resolve(mockRow({ status: 'healthy' })) }, () => Promise.resolve(down));
    expect(await updateAndConfirm(deps, { hostId: 1 })).toMatchObject({ code: 'awaiting-enrollment' });
    expect(deps.repo.updateHealth).toHaveBeenCalledWith(1, { status: 'unhealthy', failure: { code: 'awaiting-enrollment', detail: 'plain HTTP' } }, 'http://192.168.1.10:9090');
  });

  describe('when the last check after the trigger fails', () => {
    const up: HealthCheckOutcome = { healthy: true, version: '1.0.0' };

    async function updateWithLastCheck(first: HealthCheckOutcome, later: (poll: number) => Promise<HealthCheckOutcome>) {
      const timers = mockSetTimeout({ fireImmediately: true });
      const { restore } = withFetch(() => Promise.resolve(new Response('{"started":true}', { status: 202 })));
      try {
        let checks = 0;
        const deps = updateDeps(undefined, () => (checks++ === 0 ? Promise.resolve(first) : later(checks - 1)));
        return { deps, result: await updateAndConfirm(deps, { hostId: 1 }) };
      } finally {
        restore();
        timers.restore();
      }
    }

    it.each<[HostFailureCode, HealthCheckOutcome]>([
      ['agent_did_not_restart', { healthy: false, reason: 'offline', error: 'ECONNREFUSED' }],
      ['pin_missing', { healthy: false, reason: 'offline', pinMissing: true, error: 'no pin' }],
      ['certificate-rejected', { healthy: false, reason: 'certificate-rejected', error: 'self signed certificate' }],
      ['agent-unhealthy', { healthy: false, reason: 'agent-unhealthy', error: 'no Docker' }],
      ['awaiting-enrollment', { healthy: false, reason: 'awaiting-enrollment', error: 'plain HTTP' }],
      ['unreachable', { healthy: false, reason: 'unreachable', error: 'HTTP 502' }],
    ])('ends in %s, with the status that check found', async (code, outcome) => {
      const { deps, result } = await updateWithLastCheck(up, () => Promise.resolve(outcome));
      expect(result).toEqual({ hostId: 1, healthy: false, code, message: '' });
      expect(deps.repo.updateHealth).toHaveBeenCalledTimes(1);
    });

    it('ends in certificate_unread and leaves the stored status alone when the pin could not be read', async () => {
      const { deps, result } = await updateWithLastCheck(up, () => Promise.reject(new AgentCertificateUnreadError(new Error('connection terminated'))));
      expect(result).toMatchObject({ code: 'certificate_unread' });
      expect(deps.repo.updateHealth).not.toHaveBeenCalled();
    });

    it.each<[string, () => Promise<HealthCheckOutcome>]>([
      ['failed pin read', () => Promise.reject(new AgentCertificateUnreadError(new Error('connection terminated')))],
      ['missing pin', () => Promise.resolve({ healthy: false, reason: 'offline', pinMissing: true, error: 'no pin' })],
    ])('does not take a %s for the restart of an agent without /info', async (_label, withoutPin) => {
      const { result } = await updateWithLastCheck({ healthy: true, infoSupported: false }, (poll) => (poll === 1 ? withoutPin() : Promise.resolve(up)));
      expect(result).toMatchObject({ code: 'restart_unconfirmed' });
    });
  });

  it('reports a signing failure when the signer call throws', async () => {
    const signingSigner = mock(async () => {
      throw new Error('key encoding failed');
    });
    const deps = {
      ...updateDeps(),
      getSigner: mock(async () => signingSigner),
    };
    const { restore, fetchMock } = withFetch(() => Promise.resolve(new Response('{"started":true}', { status: 202 })));
    try {
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result.healthy).toBe(false);
      if (!result.healthy) {
        expect(result.code).toBe('token_signing_failed');
      }
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('reports a network failure when the trigger request throws', async () => {
    const { restore } = withFetch(() => Promise.reject(new Error('ECONNREFUSED')));
    try {
      const deps = updateDeps();
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result.healthy).toBe(false);
      if (!result.healthy) expect(result.code).toBe('agent_unreachable');
    } finally {
      restore();
    }
  });

  it('reports an unexpected redirect from the agent URL', async () => {
    const { restore } = withFetch(() => Promise.resolve(new Response(null, { status: 302 })));
    try {
      const deps = updateDeps();
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result.healthy).toBe(false);
      if (!result.healthy) expect(result.code).toBe('unexpected_redirect');
    } finally {
      restore();
    }
  });

  it('requires an observed restart before accepting a version when /info is unsupported', async () => {
    const timers = mockSetTimeout({ fireImmediately: true });
    const { restore } = withFetch(() => Promise.resolve(new Response(JSON.stringify({ started: true }), { status: 202 })));
    try {
      const deps = updateDeps(undefined, mock(() => Promise.resolve({ healthy: true as const, version: undefined, infoSupported: false })));
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result.healthy).toBe(false);
      if (!result.healthy) expect(result.code).toBe('restart_unconfirmed');
    } finally {
      timers.restore();
      restore();
    }
  });

  it('accepts the version after an observed restart when /info is unsupported', async () => {
    const timers = mockSetTimeout({ fireImmediately: true });
    const { restore } = withFetch(() => Promise.resolve(new Response(JSON.stringify({ started: true }), { status: 202 })));
    try {
      let calls = 0;
      const deps = updateDeps(undefined, mock(() => {
        calls += 1;
        // Pre-check succeeds without a version. Poll two observes the restart, then the agent is back.
        return Promise.resolve(calls === 1
          ? { healthy: true as const, version: undefined, infoSupported: false }
          : calls === 2
            ? ({ healthy: false as const, error: 'restarting' })
            : { healthy: true as const, version: '9.9.9', infoSupported: false }
        );
      }));
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result).toEqual({ hostId: 1, healthy: true, outcome: 'updated', version: '9.9.9' });
    } finally {
      timers.restore();
      restore();
    }
  });

  it('refuses to claim success when the version is unchanged and the agent reports no image', async () => {
    const timers = mockSetTimeout({ fireImmediately: true });
    const repo = mockRepo();
    const { restore } = withFetch(() => Promise.resolve(new Response(JSON.stringify({ started: true }), { status: 202 })));
    try {
      const deps = updateDeps(repo, mock(() => Promise.resolve({ healthy: true as const, version: '1.0.0' })));
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result.healthy).toBe(false);
      if (!result.healthy) expect(result.code).toBe('image_unconfirmed');
      expect(repo.updateAgentInfo).not.toHaveBeenCalled();
    } finally {
      timers.restore();
      restore();
    }
  });

  it('re-reads a same-version agent a bounded number of times before giving up on its image', async () => {
    const { restore } = withFetch(() => Promise.resolve(new Response(JSON.stringify({ started: true }), { status: 202 })));
    try {
      const checkHealth = mock(() => Promise.resolve({ healthy: true as const, version: '1.0.0' }));
      const delays: number[] = [];
      const deps = { ...updateDeps(undefined, checkHealth), sleep: (ms: number) => { delays.push(ms); return Promise.resolve(); } };
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result.healthy).toBe(false);
      if (!result.healthy) expect(result.code).toBe('image_unconfirmed');
      expect(checkHealth).toHaveBeenCalledTimes(10);
      expect(delays).toEqual([500, 1000, 2000, 4000, 8000, 16000, 1000, 1000, 1000]);
    } finally {
      restore();
    }
  });

  it('confirms the update when the restarted agent reports its digest on a re-read', async () => {
    const repo = mockRepo();
    const { restore } = withFetch(() => Promise.resolve(new Response(JSON.stringify({ started: true }), { status: 202 })));
    try {
      let calls = 0;
      const checkHealth = mock(() => {
        calls += 1;
        return Promise.resolve(calls < 9
          ? { healthy: true as const, version: '1.0.0' }
          : { healthy: true as const, version: '1.0.0', agentImageDigest: TEST_DIGEST });
      });
      const deps = { ...updateDeps(repo, checkHealth), sleep: () => Promise.resolve() };
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result).toEqual({ hostId: 1, healthy: true, outcome: 'updated' });
      expect(checkHealth).toHaveBeenCalledTimes(9);
      expect(repo.updateAgentInfo).toHaveBeenCalledWith(1, { imageDigest: TEST_DIGEST, outOfDate: false });
    } finally {
      restore();
    }
  });

  it('reports an interrupted update when a re-read shows the previous digest', async () => {
    const { restore } = withFetch(() => Promise.resolve(new Response(JSON.stringify({ started: true }), { status: 202 })));
    try {
      let calls = 0;
      const checkHealth = mock(() => {
        calls += 1;
        return Promise.resolve(calls < 8
          ? { healthy: true as const, version: '1.0.0' }
          : { healthy: true as const, version: '1.0.0', agentImageDigest: 'sha256:' + 'a'.repeat(64) });
      });
      const deps = { ...updateDeps(undefined, checkHealth), sleep: () => Promise.resolve() };
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result.healthy).toBe(false);
      if (!result.healthy) expect(result.code).toBe('update_interrupted');
    } finally {
      restore();
    }
  });

  it('reports an interrupted update when the agent still runs the previous digest', async () => {
    const timers = mockSetTimeout({ fireImmediately: true });
    const { restore } = withFetch(() => Promise.resolve(new Response(JSON.stringify({ started: true }), { status: 202 })));
    try {
      const staleDigest = 'sha256:' + 'a'.repeat(64);
      const deps = updateDeps(undefined, mock(() =>
        Promise.resolve({ healthy: true as const, version: '1.0.0', agentImageDigest: staleDigest }),
      ));
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result.healthy).toBe(false);
      if (!result.healthy) {
        expect(result.code).toBe('update_interrupted');
      }
    } finally {
      timers.restore();
      restore();
    }
  });

  it('records the applied digest when a rebuilt image keeps the version string', async () => {
    const timers = mockSetTimeout({ fireImmediately: true });
    const repo = mockRepo();
    const { restore } = withFetch(() => Promise.resolve(new Response(JSON.stringify({ started: true }), { status: 202 })));
    try {
      const deps = updateDeps(repo, mock(() =>
        Promise.resolve({ healthy: true as const, version: '1.0.0', agentImageDigest: TEST_DIGEST }),
      ));
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result).toEqual({ hostId: 1, healthy: true, outcome: 'updated' });
      expect(repo.updateHealth).toHaveBeenCalledWith(1, { status: 'healthy', failure: null }, 'http://192.168.1.10:9090');
      expect(repo.updateAgentInfo).toHaveBeenCalledWith(1, { imageDigest: TEST_DIGEST, outOfDate: false });
    } finally {
      timers.restore();
      restore();
    }
  });

  it('reports an unreadable version when the agent is healthy but reports none after the trigger', async () => {
    const timers = mockSetTimeout({ fireImmediately: true });
    const { restore } = withFetch(() => Promise.resolve(new Response(JSON.stringify({ started: true }), { status: 202 })));
    try {
      let calls = 0;
      const deps = updateDeps(undefined, mock(() => {
        calls += 1;
        // Pre-check succeeds without a version. Every poll stays healthy but versionless.
        return Promise.resolve(calls === 1
          ? { healthy: true as const, version: undefined }
          : { healthy: true as const, version: undefined });
      }));
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result.healthy).toBe(false);
      if (!result.healthy) expect(result.code).toBe('version_unconfirmed');
    } finally {
      timers.restore();
      restore();
    }
  });

  it('reports the agent did not restart when health goes down after the trigger', async () => {
    const timers = mockSetTimeout({ fireImmediately: true });
    const { restore } = withFetch(() => Promise.resolve(new Response(JSON.stringify({ started: true }), { status: 202 })));
    try {
      let calls = 0;
      const deps = updateDeps(undefined, mock(() => {
        calls += 1;
        return calls === 1
          ? Promise.resolve({ healthy: true as const, version: '1.0.0' })
          : Promise.resolve({ healthy: false as const, error: 'connection refused during health check' });
      }));
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result.healthy).toBe(false);
      if (!result.healthy) expect(result.code).toBe('agent_did_not_restart');
    } finally {
      timers.restore();
      restore();
    }
  });

  it('reports an unconfirmed update when an info-less agent never restarts', async () => {
    const timers = mockSetTimeout({ fireImmediately: true });
    const { restore } = withFetch(() => Promise.resolve(new Response(JSON.stringify({ started: true }), { status: 202 })));
    try {
      let calls = 0;
      const deps = updateDeps(undefined, mock(() => {
        calls += 1;
        // The pre-check answers without a version and /info 404s. Every poll is healthy with a version.
        return Promise.resolve(
          calls === 1
            ? { healthy: true as const, infoSupported: false }
            : { healthy: true as const, version: '1.0.0', infoSupported: false },
        );
      }));
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result.healthy).toBe(false);
      if (!result.healthy) {
        expect(result.code).toBe('restart_unconfirmed');
      }
    } finally {
      timers.restore();
      restore();
    }
  });

  it('surfaces a non-202 trigger response as a failure', async () => {
    const { restore } = withFetch(() => Promise.resolve(agentResponse(JSON.stringify({ error: 'Agent updates require Docker capability, which this agent does not have.' }), { status: 503 })));
    try {
      const deps = updateDeps();
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result.healthy).toBe(false);
      if (!result.healthy) expect(result.code).toBe('agent_reported_error');
      if (!result.healthy) expect(result.message).toContain('Docker capability');
    } finally {
      restore();
    }
  });

  it('promotes the code of a coded refusal, and stores no agent message for a code whose text shows none', async () => {
    const { restore } = withFetch(() => Promise.resolve(agentResponse(JSON.stringify({ error: 'An update is already in progress', code: 'update_in_progress' }), { status: 409 })));
    try {
      const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
      expect(result).toEqual({ hostId: 1, healthy: false, code: 'update_in_progress', message: '' });
    } finally {
      restore();
    }
  });

  it.each([
    ['a code this manager does not know', { error: 'newer refusal', code: 'update_from_the_future' }],
    ['a code that is not a string', { error: 'newer refusal', code: 409 }],
    ['a code that is null', { error: 'newer refusal', code: null }],
    ['a host failure code outside the update set', { error: 'newer refusal', code: 'offline' }],
    ['a route code /agent/update never sends', { error: 'newer refusal', code: 'stack_not_found' }],
    ['a body with no code, as an agent before codes sends', { error: 'newer refusal' }],
  ])('keeps the generic refusal code for %s', async (_label, payload) => {
    const { restore } = withFetch(() => Promise.resolve(agentResponse(JSON.stringify(payload), { status: 409 })));
    try {
      const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
      expect(result).toEqual({ hostId: 1, healthy: false, code: 'agent_reported_error', message: 'newer refusal' });
    } finally {
      restore();
    }
  });

  it.each([['null'], ['"update_in_progress"'], ['[]'], ['42']])('keeps the generic code and shows no message for the non-error JSON body %s', async (body) => {
    const { restore } = withFetch(() => Promise.resolve(agentResponse(body, { status: 500, headers: { 'content-type': 'application/json' } })));
    try {
      const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
      expect(result.healthy).toBe(false);
      if (!result.healthy) {
        expect(result.code).toBe('agent_reported_error');
        expect(result.message).toBe('');
      }
    } finally {
      restore();
    }
  });

  it('drops an HTML body the agent sends instead of showing it', async () => {
    const page = '<html><head><title>502 Bad Gateway</title></head><body>nginx</body></html>';
    const { restore } = withFetch(() => Promise.resolve(agentResponse(page, { status: 502, headers: { 'content-type': 'text/html' } })));
    try {
      const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
      expect(result).toEqual({ hostId: 1, healthy: false, code: 'agent_reported_error', message: '' });
    } finally {
      restore();
    }
  });

  it('bounds a long text body to the detail limit after the prefix, on one line', async () => {
    const { restore } = withFetch(() => Promise.resolve(agentResponse(`${'w'.repeat(1000)}\nsecond`, { status: 502, headers: { 'content-type': 'text/plain' } })));
    try {
      const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
      expect(result).toEqual({ hostId: 1, healthy: false, code: 'agent_reported_error', message: `It said: ${'w'.repeat(300)}...` });
    } finally {
      restore();
    }
  });

  it('treats a code with no message as off the error contract, so its code is not trusted', async () => {
    const { restore } = withFetch(() => Promise.resolve(agentResponse(JSON.stringify({ code: 'update_in_progress' }), { status: 409 })));
    try {
      const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
      expect(result).toEqual({
        hostId: 1,
        healthy: false,
        code: 'agent_reported_error',
        message: 'It said: {"code":"update_in_progress"}',
      });
    } finally {
      restore();
    }
  });

  it('accepts a text/plain content type in any case', async () => {
    const { restore } = withFetch(() => Promise.resolve(agentResponse('Bad Gateway', { status: 502, headers: { 'content-type': 'Text/Plain; charset=utf-8' } })));
    try {
      const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
      expect(result.healthy).toBe(false);
      if (!result.healthy) expect(result.message).toBe('It said: Bad Gateway');
    } finally {
      restore();
    }
  });

  it('flattens control characters so a plain-text body cannot forge a log line', async () => {
    const { restore } = withFetch(() => Promise.resolve(agentResponse('first\r\n[hosts] forged line\u0007', { status: 502, headers: { 'content-type': 'text/plain' } })));
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
      if (!result.healthy) expect(result.message).toBe('It said: first [hosts] forged line');
      const logged = String(errorSpy.mock.calls[0]?.[0]);
      expect(logged).not.toMatch(/\p{Cc}/u);
      expect(logged).toContain('HTTP 502');
    } finally {
      errorSpy.mockRestore();
      restore();
    }
  });

  it('stops reading a refusal body once it is past the read bound and cancels the stream', async () => {
    let cancelled = false;
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1024;
        controller.enqueue(new TextEncoder().encode('y'.repeat(1024)));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { restore } = withFetch(() => Promise.resolve(agentResponse(stream, { status: 502, headers: { 'content-type': 'text/plain' } })));
    try {
      const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
      expect(cancelled).toBe(true);
      expect(sent).toBe(1024 * (8192 / 1024 + 1));
      expect(result.healthy).toBe(false);
      expect('message' in result ? result.message.length : Infinity).toBeLessThan(500);
    } finally {
      restore();
    }
  });

  it('keeps the code of a refusal just under the read bound, delivered in small chunks', async () => {
    const encoded = new TextEncoder().encode(JSON.stringify({ error: 'e'.repeat(7500), code: 'update_start_failed' }));
    const pieces: Uint8Array[] = [];
    for (let at = 0; at < encoded.byteLength; at += 1024) pieces.push(encoded.slice(at, at + 1024));
    const { restore } = withFetch(() => Promise.resolve(agentResponse(chunkedStream(pieces), { status: 409 })));
    try {
      const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
      expect(result).toEqual({ hostId: 1, healthy: false, code: 'update_start_failed', message: `${'e'.repeat(300)}...` });
    } finally {
      restore();
    }
  });

  it('loses the code of an 8200 byte refusal delivered as 8192 and 8 bytes', async () => {
    const prefix = '{"error":"';
    const suffix = '","code":"update_in_progress"}';
    const encoded = new TextEncoder().encode(`${prefix}${'e'.repeat(8200 - prefix.length - suffix.length)}${suffix}`);
    expect(encoded.byteLength).toBe(8200);
    const { restore } = withFetch(() =>
      Promise.resolve(agentResponse(chunkedStream([encoded.slice(0, 8192), encoded.slice(8192)]), { status: 409 })),
    );
    try {
      const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
      expect(result).toEqual({ hostId: 1, healthy: false, code: 'agent_reported_error', message: '' });
    } finally {
      restore();
    }
  });

  it('keeps a multi-byte character that is split across two chunks of a plain-text refusal', async () => {
    const encoded = new TextEncoder().encode('caf\u00e9 is down');
    const { restore } = withFetch(() =>
      Promise.resolve(agentResponse(chunkedStream([encoded.slice(0, 4), encoded.slice(4)]), { status: 502, headers: { 'content-type': 'text/plain' } })),
    );
    try {
      const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
      expect('message' in result ? result.message : '').toBe('It said: caf\u00e9 is down');
    } finally {
      restore();
    }
  });

  it('caps an agent message that runs long', async () => {
    const { restore } = withFetch(() => Promise.resolve(agentResponse(JSON.stringify({ error: 'x'.repeat(5000) }), { status: 500 })));
    try {
      const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
      expect(result.healthy).toBe(false);
      if (!result.healthy) expect(result.message).toBe(`${'x'.repeat(300)}...`);
    } finally {
      restore();
    }
  });

  it('shows update_in_progress on the retry after an update that ended interrupted', async () => {
    const timers = mockSetTimeout({ fireImmediately: true });
    let calls = 0;
    const { restore } = withFetch(() => {
      calls += 1;
      return Promise.resolve(
        calls === 1
          ? agentResponse(JSON.stringify({ started: true }), { status: 202 })
          : agentResponse(JSON.stringify({ error: 'An update is already in progress', code: 'update_in_progress' }), { status: 409 }),
      );
    });
    try {
      const staleDigest = 'sha256:' + 'a'.repeat(64);
      const deps = updateDeps(undefined, mock(() =>
        Promise.resolve({ healthy: true as const, version: '1.0.0', agentImageDigest: staleDigest }),
      ));
      const first = await updateAndConfirm(deps, { hostId: 1 });
      const second = await updateAndConfirm(deps, { hostId: 1 });
      expect(first).toMatchObject({ healthy: false, code: 'update_interrupted' });
      expect(second).toMatchObject({ healthy: false, code: 'update_in_progress' });
    } finally {
      timers.restore();
      restore();
    }
  });

  it('surfaces a plain-text check-failure body from the agent as the message of the generic refusal', async () => {
    const { restore } = withFetch(() => Promise.resolve(agentResponse('Update check failed. Verify the agent host can reach the image registry, then retry the update.', { status: 503 })));
    try {
      const deps = updateDeps();
      const result = await updateAndConfirm(deps, { hostId: 1 });
      expect(result.healthy).toBe(false);
      if (!result.healthy) expect(result.code).toBe('agent_reported_error');
      if (!result.healthy) expect(result.message).toBe('It said: Update check failed. Verify the agent host can reach the image registry, then retry the update.');
    } finally {
      restore();
    }
  });

  describe('an answer that does not carry the agent identity header', () => {
    it('reports a proxy 502 page as something other than the agent, with the status', async () => {
      const page = '<html><head><title>502 Bad Gateway</title></head><body>nginx</body></html>';
      const { restore } = withFetch(() => Promise.resolve(new Response(page, { status: 502, headers: { 'content-type': 'text/html' } })));
      try {
        const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
        expect(result).toEqual({ hostId: 1, healthy: false, code: 'agent_not_answering', message: 'HTTP 502' });
      } finally {
        restore();
      }
    });

    it.each([
      ['a JSON error envelope with an update code', JSON.stringify({ error: 'An update is already in progress', code: 'update_in_progress' }), 409],
      ['a JSON error envelope the agent would send', JSON.stringify({ error: 'Internal server error', code: 'internal_error' }), 500],
      ['a plain-text body', 'Update check failed.', 503],
      ['an empty body', '', 504],
    ])('does not read %s as the agent, whatever its body', async (_label, body, status) => {
      const { restore } = withFetch(() => Promise.resolve(new Response(body, { status })));
      try {
        const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
        expect(result).toEqual({ hostId: 1, healthy: false, code: 'agent_not_answering', message: `HTTP ${status}` });
      } finally {
        restore();
      }
    });

    it('logs a flattened, bounded excerpt of what answered and never puts it in the message', async () => {
      const body = `first\r\n[hosts] forged line\u0007${'z'.repeat(1000)}`;
      const { restore } = withFetch(() => Promise.resolve(new Response(body, { status: 502 })));
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
        if (!result.healthy) expect(result.message).toBe('HTTP 502');
        const logged = String(errorSpy.mock.calls[0]?.[0]);
        expect(logged).not.toMatch(/\p{Cc}/u);
        expect(logged).toContain('HTTP 502: first [hosts] forged line');
        expect(logged.length).toBeLessThan(500);
      } finally {
        errorSpy.mockRestore();
        restore();
      }
    });

    it('does not retry the request or poll health after it', async () => {
      const { restore, fetchMock } = withFetch(() => Promise.resolve(new Response('Bad Gateway', { status: 502 })));
      const checkHealth = mock(() => Promise.resolve({ healthy: true as const, version: '1.0.0' }));
      try {
        await updateAndConfirm(updateDeps(undefined, checkHealth), { hostId: 1 });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(checkHealth).toHaveBeenCalledTimes(1);
      } finally {
        restore();
      }
    });

    it('stops waiting on a body the proxy holds open after the 502 and still reports it as not the agent', async () => {
      const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
      const timeoutSpy = spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
        if (ms !== NOT_ANSWERING_BODY_TIMEOUT_MS) return originalTimeout(ms);
        const bound = new AbortController();
        queueMicrotask(() => bound.abort());
        return bound.signal;
      });
      const held = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('<html>'));
        },
      });
      const { restore } = withFetch(() => Promise.resolve(new Response(held, { status: 502 })));
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const result = await updateAndConfirm(updateDeps(), { hostId: 1 });

        expect(result).toEqual({ hostId: 1, healthy: false, code: 'agent_not_answering', message: 'HTTP 502' });
        expect(errorSpy.mock.calls.map((call) => String(call[0])).some((line) => line.includes('HTTP 502 (body read timed out): <html>'))).toBe(true);
      } finally {
        errorSpy.mockRestore();
        timeoutSpy.mockRestore();
        restore();
      }
    });

    it('gives the trigger request a deadline and reports an agent that never answers as unreachable', async () => {
      const deadlines: number[] = [];
      const timeoutSpy = spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
        deadlines.push(ms);
        return AbortSignal.abort(new DOMException('The operation timed out.', 'TimeoutError'));
      });
      const original = globalThis.fetch;
      globalThis.fetch = ((_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const fail = () => reject(new Error('The operation timed out.'));
          if (init.signal?.aborted) fail();
          else init.signal?.addEventListener('abort', fail);
        })) as unknown as typeof fetch;
      try {
        const result = await updateAndConfirm(updateDeps(), { hostId: 1 });

        expect(deadlines).toEqual([30_000]);
        expect(result).toEqual({ hostId: 1, healthy: false, code: 'agent_unreachable', message: '' });
      } finally {
        globalThis.fetch = original;
        timeoutSpy.mockRestore();
      }
    });

    it.each(['X-Homelab-Agent', 'x-homelab-agent', 'X-HOMELAB-AGENT'])('trusts the header written as %s', async (name) => {
      const { restore } = withFetch(() => Promise.resolve(new Response('Bad Gateway', { status: 502, headers: { [name]: '0.4.0' } })));
      try {
        const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
        expect(result).toMatchObject({ healthy: false, code: 'agent_reported_error' });
      } finally {
        restore();
      }
    });

    it('checks only that the header is there, so an oversized or hostile value is never read or logged', async () => {
      const hostile = `${'v'.repeat(4000)} <script>`;
      const { restore } = withFetch(() => Promise.resolve(new Response('Bad Gateway', { status: 502, headers: { 'X-Homelab-Agent': hostile } })));
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
        expect(result).toMatchObject({ healthy: false, code: 'agent_reported_error' });
        expect(errorSpy.mock.calls.flat().join(' ')).not.toContain('<script>');
      } finally {
        errorSpy.mockRestore();
        restore();
      }
    });

    it('trusts the header even when the body is an HTML page, which is an agent bug and not a proxy', async () => {
      const { restore } = withFetch(() => Promise.resolve(agentResponse('<html>oops</html>', { status: 500, headers: { 'content-type': 'text/html' } })));
      try {
        const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
        expect(result).toEqual({ hostId: 1, healthy: false, code: 'agent_reported_error', message: '' });
      } finally {
        restore();
      }
    });

    it('leaves a redirect to the redirect failure', async () => {
      const { restore } = withFetch(() => Promise.resolve(new Response(null, { status: 302, headers: { location: 'http://elsewhere/' } })));
      try {
        const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
        expect(result).toMatchObject({ healthy: false, code: 'unexpected_redirect' });
      } finally {
        restore();
      }
    });

    it('leaves a network failure as unreachable, since nothing answered', async () => {
      const { restore } = withFetch(() => Promise.reject(new TypeError('connect ECONNREFUSED')));
      try {
        const result = await updateAndConfirm(updateDeps(), { hostId: 1 });
        expect(result).toMatchObject({ healthy: false, code: 'agent_unreachable', message: '' });
      } finally {
        restore();
      }
    });
  });

});

describe('handleUpdateAgent in the background', () => {
  const DIGEST = 'sha256:' + 'b'.repeat(64);
  const STARTED = new Date('2026-11-27T10:00:00.000Z');
  const ENDED = new Date('2026-11-27T10:00:40.000Z');
  const PROCESS_STARTED = new Date('2026-11-27T09:00:00.000Z');
  const LIVE_SINCE = { agentUpdate: new Date('2026-11-27T09:50:00.000Z'), tlsEnrollment: new Date('2026-11-27T09:45:00.000Z') };

  function withAgent(status: number): { restore: () => void; fetchMock: ReturnType<typeof mock> } {
    const fetchMock = mock(() => Promise.resolve(agentResponse(JSON.stringify({ started: true }), { status })));
    const original = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    return { restore: () => { globalThis.fetch = original; }, fetchMock };
  }

  function backgroundDeps(overrides: Partial<UpdateAgentDeps> & { repo?: HostRepo } = {}) {
    const tasks: Array<() => Promise<void>> = [];
    const clock = [STARTED, ENDED];
    let polls = 0;
    const deps: UpdateAgentDeps = {
      repo: mockRepo(),
      getSigner: mock(async () => async () => 'jwt-token'),
      checkHealth: mock(() => {
        polls += 1;
        return Promise.resolve({ healthy: true as const, version: polls === 1 ? '1.0.0' : '2.0.0' });
      }),
      resolveAgentImageRelease: async () => ({ digest: DIGEST, sourceHash: null }),
      sleep: () => Promise.resolve(),
      now: () => clock.shift() ?? ENDED,
      processStartedAt: PROCESS_STARTED,
      runDetached: (task) => { tasks.push(task); },
      ...overrides,
    };
    return { deps, tasks };
  }

  const STARTED_ANSWER = { hostId: 1, at: STARTED.toISOString(), healthy: true, outcome: 'started' } as const;

  it('answers as soon as it holds the row, before it reaches the agent, and records the outcome on the row when it ends', async () => {
    const { restore, fetchMock } = withAgent(202);
    try {
      const { deps, tasks } = backgroundDeps();
      const answer = await handleUpdateAgent(deps, { hostId: 1 });
      expect(answer).toEqual(STARTED_ANSWER);
      expect(deps.repo.claimAgentUpdate).toHaveBeenCalledWith(1, STARTED, LIVE_SINCE);
      expect(deps.checkHealth).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(deps.repo.settleAgentUpdate).not.toHaveBeenCalled();
      expect(tasks).toHaveLength(1);

      await tasks[0]();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(deps.repo.settleAgentUpdate).toHaveBeenCalledTimes(1);
      expect(deps.repo.settleAgentUpdate).toHaveBeenCalledWith(
        1,
        STARTED,
        { state: 'done', result: { healthy: true, outcome: 'updated', version: '2.0.0' } },
        ENDED,
      );
    } finally {
      restore();
    }
  });

  it('refuses without calling the agent while another update holds the row', async () => {
    const { restore, fetchMock } = withAgent(202);
    try {
      const { deps, tasks } = backgroundDeps({
        repo: mockRepo({
          findById: mock(() => Promise.resolve(mockRow({ agentUpdate: { state: 'running', at: STARTED } }))),
          claimAgentUpdate: mock(() => Promise.resolve(false)),
        }),
      });
      const answer = await handleUpdateAgent(deps, { hostId: 1 });
      expect(answer).toEqual({ hostId: 1, at: STARTED.toISOString(), healthy: false, code: 'update_already_running' });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(deps.checkHealth).not.toHaveBeenCalled();
      expect(deps.repo.settleAgentUpdate).not.toHaveBeenCalled();
      expect(tasks).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it.each([
    ['a running enrollment', { tlsEnrollment: { state: 'running', at: new Date('2026-11-27T09:46:00.000Z') } }, 'enrollment_already_running'],
    ['its own kind next to an enrollment older than that kind\'s bound', { tlsEnrollment: { state: 'running', at: new Date('2026-11-27T09:44:00.000Z') }, agentUpdate: { state: 'running', at: STARTED } }, 'update_already_running'],
  ])('names the run in the way when the row holds %s', async (_name, held, code) => {
    const { deps, tasks } = backgroundDeps({
      repo: mockRepo({ findById: mock(() => Promise.resolve(mockRow(held))), claimAgentUpdate: mock(() => Promise.resolve(false)) }),
    });
    expect(await handleUpdateAgent(deps, { hostId: 1 })).toMatchObject({ healthy: false, code });
    expect(tasks).toHaveLength(0);
  });

  it('calls the agent once when a second copy of the request arrives while the first runs', async () => {
    const { restore, fetchMock } = withAgent(202);
    try {
      let held = false;
      const repo = mockRepo({
        findById: mock(() => Promise.resolve(mockRow(held ? { agentUpdate: { state: 'running', at: STARTED } } : {}))),
        claimAgentUpdate: mock(() => {
          const free = !held;
          held = true;
          return Promise.resolve(free);
        }),
      });
      const { deps, tasks } = backgroundDeps({ repo });
      const [first, second] = await Promise.all([handleUpdateAgent(deps, { hostId: 1 }), handleUpdateAgent(deps, { hostId: 1 })]);
      expect([first, second].map((answer) => (answer.healthy ? answer.outcome : answer.code)).sort()).toEqual([
        'started',
        'update_already_running',
      ]);
      await Promise.all(tasks.map((task) => task()));
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it('records already current on the row without calling the agent when the source hashes match', async () => {
    const { restore, fetchMock } = withAgent(202);
    try {
      const hash = 'e'.repeat(64);
      const { deps, tasks } = backgroundDeps({
        checkHealth: mock(() => Promise.resolve({ healthy: true as const, version: '1.0.0', agentSourceHash: hash })),
        resolveAgentImageRelease: async () => ({ digest: DIGEST, sourceHash: hash }),
      });
      expect(await handleUpdateAgent(deps, { hostId: 1 })).toEqual(STARTED_ANSWER);
      await tasks[0]();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(deps.repo.settleAgentUpdate).toHaveBeenCalledWith(1, STARTED, { state: 'done', result: { healthy: true, outcome: 'already_current' } }, ENDED);
    } finally {
      restore();
    }
  });

  it('records a refusal before the swap on the row', async () => {
    const { restore } = withAgent(202);
    try {
      const { deps, tasks } = backgroundDeps({
        checkHealth: mock(() => Promise.resolve({ healthy: false as const, reason: 'offline' as const, error: 'connection refused' })),
      });
      await handleUpdateAgent(deps, { hostId: 1 });
      await tasks[0]();
      expect(deps.repo.settleAgentUpdate).toHaveBeenCalledWith(
        1,
        STARTED,
        { state: 'done', result: { healthy: false, code: 'offline', message: '' } },
        ENDED,
      );
    } finally {
      restore();
    }
  });

  it('records a failed confirmation on the row', async () => {
    const { restore } = withAgent(202);
    try {
      let polls = 0;
      const { deps, tasks } = backgroundDeps({
        checkHealth: mock(() => {
          polls += 1;
          return Promise.resolve(polls === 1
            ? { healthy: true as const, version: '1.0.0' }
            : { healthy: false as const, reason: 'offline' as const, error: 'connection refused' });
        }),
      });
      await handleUpdateAgent(deps, { hostId: 1 });
      await tasks[0]();
      const settled = (deps.repo.settleAgentUpdate as ReturnType<typeof mock>).mock.calls[0]?.[2] as SettledAgentUpdate;
      expect(settled).toEqual({ state: 'done', result: { healthy: false, code: 'agent_did_not_restart', message: '' } });
    } finally {
      restore();
    }
  });

  it('lets a new click take over a running row older than the stale bound, or one that started before this process', async () => {
    const AFTER_BOTH_BOUNDS = new Date('2026-11-27T09:55:00.000Z');
    const { deps } = backgroundDeps({ processStartedAt: AFTER_BOTH_BOUNDS });
    await handleUpdateAgent(deps, { hostId: 1 });
    expect(deps.repo.claimAgentUpdate).toHaveBeenCalledWith(1, STARTED, { agentUpdate: AFTER_BOTH_BOUNDS, tlsEnrollment: AFTER_BOTH_BOUNDS });

    const { deps: longRunning } = backgroundDeps();
    await handleUpdateAgent(longRunning, { hostId: 1 });
    expect(longRunning.repo.claimAgentUpdate).toHaveBeenCalledWith(1, STARTED, LIVE_SINCE);
  });

  it('retries the final row write, so one failed write does not leave the row running', async () => {
    const { restore } = withAgent(202);
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      let writes = 0;
      const delays: number[] = [];
      const settleAgentUpdate = mock(() => (++writes < 3 ? Promise.reject(new Error('connection reset')) : Promise.resolve()));
      const { deps, tasks } = backgroundDeps({
        repo: mockRepo({ settleAgentUpdate }),
        sleep: (ms) => { delays.push(ms); return Promise.resolve(); },
      });
      await handleUpdateAgent(deps, { hostId: 1 });
      await tasks[0]();
      expect(settleAgentUpdate).toHaveBeenCalledTimes(3);
      expect(delays.slice(-2)).toEqual([1000, 2000]);
    } finally {
      errorSpy.mockRestore();
      restore();
    }
  });

  it('gives up after the retries without throwing, leaving the stale bound to free the row', async () => {
    const { restore } = withAgent(202);
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const settleAgentUpdate = mock(() => Promise.reject(new Error('connection reset')));
      const { deps, tasks } = backgroundDeps({ repo: mockRepo({ settleAgentUpdate }) });
      await handleUpdateAgent(deps, { hostId: 1 });
      await tasks[0]();
      expect(settleAgentUpdate).toHaveBeenCalledTimes(4);
      expect(errorSpy.mock.calls.at(-1)?.[0]).toBe('[hosts] Could not record the end of the agent update on test-host, the row reads as stopped after 10 minutes:');
    } finally {
      errorSpy.mockRestore();
      restore();
    }
  });

  it.each([
    ['before it reaches the agent', 1],
    ['while it confirms the swap', 2],
  ])('marks the row errored, not interrupted, when the update crashes %s', async (_label, crashOnPoll) => {
    const { restore } = withAgent(202);
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      let polls = 0;
      const { deps, tasks } = backgroundDeps({
        checkHealth: mock(() => {
          polls += 1;
          if (polls === crashOnPoll) return Promise.reject(new Error('pool exhausted'));
          return Promise.resolve({ healthy: true as const, version: '1.0.0' });
        }),
      });
      await handleUpdateAgent(deps, { hostId: 1 });
      await tasks[0]();
      expect(deps.repo.settleAgentUpdate).toHaveBeenCalledWith(1, STARTED, { state: 'errored' }, ENDED);
    } finally {
      errorSpy.mockRestore();
      restore();
    }
  });
});

describe('recoverInterruptedAgentUpdates', () => {
  it('marks every update that started before this process as interrupted', async () => {
    const infoSpy = spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      const interruptAgentUpdates = mock(() => Promise.resolve([3, 4]));
      const processStartedAt = new Date('2026-11-27T10:00:00Z');
      const now = new Date('2026-11-27T10:00:05Z');
      await recoverInterruptedAgentUpdates({ interruptAgentUpdates }, processStartedAt, now);
      expect(interruptAgentUpdates).toHaveBeenCalledWith(processStartedAt, now);
      expect(infoSpy).toHaveBeenCalledWith('[Server] Marked 2 agent update(s) interrupted by the restart');
    } finally {
      infoSpy.mockRestore();
    }
  });
});
