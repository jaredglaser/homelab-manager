import { describe, it, expect, beforeEach, spyOn } from 'bun:test';
import { DockerContainerEventRepository } from '../docker-container-event-repository';
import type { NewContainerEvent } from '../docker-container-event-repository';
import { createMockPool } from '@/lib/test/mock-pool';
import { resetDegradedRowEnums } from '@/lib/database/repositories/row-enum';

const baseEvent: NewContainerEvent = {
  at: new Date('2026-04-16T10:00:00Z'),
  host: 'homeserver',
  containerId: 'abc123',
  eventType: 'upsert',
  state: 'running',
  name: 'plex',
  image: 'plexinc/pms-docker:latest',
  imageDigest: 'sha256:' + 'd'.repeat(64),
  labels: { 'com.docker.compose.project': 'media', 'com.docker.compose.service': 'plex' },
  ports: [{ containerPort: 32400, protocol: 'tcp', hostIp: null, hostPort: 32400 }],
  mounts: [{ type: 'volume', source: 'plex-config', destination: '/config', rw: true }],
  serviceKey: 'media/plex',
  startedAt: new Date('2026-04-16T09:50:00Z'),
  finishedAt: null,
  exitCode: null,
};

const dbRow = {
  at: new Date('2026-04-16T10:00:00Z'),
  host: 'homeserver',
  container_id: 'abc123',
  event_type: 'upsert',
  state: 'running',
  name: 'plex',
  image: 'plexinc/pms-docker:latest',
  image_digest: 'sha256:' + 'd'.repeat(64),
  labels: { 'com.docker.compose.project': 'media', 'com.docker.compose.service': 'plex' },
  ports: [{ containerPort: 32400, protocol: 'tcp', hostIp: null, hostPort: 32400 }],
  mounts: [{ type: 'volume', source: 'plex-config', destination: '/config', rw: true }],
  compose_project: 'media',
  service_key: 'media/plex',
  started_at: new Date('2026-04-16T09:50:00Z'),
  finished_at: null,
  exit_code: null,
};

describe('DockerContainerEventRepository', () => {
  let repo: DockerContainerEventRepository;
  let mock: ReturnType<typeof createMockPool>;

  beforeEach(() => {
    resetDegradedRowEnums();
    mock = createMockPool();
    repo = new DockerContainerEventRepository(mock.pool);
  });

  describe('insert', () => {
    it('issues INSERT with correct columns and returns mapped row', async () => {
      mock.pushResult([dbRow]);

      const result = await repo.insert(baseEvent);

      expect(mock.queries).toHaveLength(1);
      expect(mock.queries[0].sql).toContain('INSERT INTO docker_container_events');
      expect(mock.queries[0].sql).toContain('RETURNING');
      expect(mock.queries[0].params).toEqual([
        baseEvent.at,
        'homeserver',
        'abc123',
        'upsert',
        'running',
        'plex',
        'plexinc/pms-docker:latest',
        baseEvent.imageDigest,
        JSON.stringify(baseEvent.labels),
        JSON.stringify(baseEvent.ports),
        JSON.stringify(baseEvent.mounts),
        'media/plex',
        baseEvent.startedAt,
        null,
        null,
      ]);

      expect(result.containerId).toBe('abc123');
      expect(result.host).toBe('homeserver');
      expect(result.eventType).toBe('upsert');
      if (result.eventType !== 'upsert') throw new Error('expected upsert row');
      expect(result.state).toBe('running');
      expect(result.composeProject).toBe('media');
      expect(result.serviceKey).toBe('media/plex');
      expect(result.startedAt).toEqual(new Date('2026-04-16T09:50:00Z'));
      expect(result.finishedAt).toBeNull();
      expect(result.exitCode).toBeNull();
      expect(result.ports).toEqual(baseEvent.ports);
      expect(result.mounts).toEqual(baseEvent.mounts);
    });

    it('inserts a destroy event with null fields', async () => {
      const destroyEvent: NewContainerEvent = {
        at: new Date(),
        host: 'homeserver',
        containerId: 'abc123',
        eventType: 'destroy',
      };
      mock.pushResult([{ ...dbRow, event_type: 'destroy', state: null, name: null, image: null, labels: {}, compose_project: null, service_key: null, started_at: null }]);

      const result = await repo.insert(destroyEvent);

      expect(result.eventType).toBe('destroy');
      // Destroy variant omits state/composeProject (enforced by the SQL CHECK constraint
      // and the discriminated union type).
      expect(Object.keys(result)).not.toContain('state');
      expect(Object.keys(result)).not.toContain('composeProject');
    });

    it('destroy event sends null for all optional fields in the SQL params', async () => {
      const destroyEvent: NewContainerEvent = {
        at: new Date('2026-04-16T10:00:00Z'),
        host: 'homeserver',
        containerId: 'abc123',
        eventType: 'destroy',
      };
      mock.pushResult([{ ...dbRow, event_type: 'destroy', state: null, name: null, image: null, labels: {}, ports: [], mounts: [], compose_project: null, service_key: null, started_at: null }]);

      await repo.insert(destroyEvent);

      const params = mock.queries[0].params;
      expect(params[4]).toBeNull();  // state
      expect(params[5]).toBeNull();  // name
      expect(params[6]).toBeNull();  // image
      expect(params[7]).toBeNull();  // image_digest
      expect(params[9]).toBe('[]');  // ports
      expect(params[10]).toBe('[]'); // mounts
      expect(params[11]).toBeNull(); // service_key
      expect(params[12]).toBeNull(); // started_at
      expect(params[13]).toBeNull(); // finished_at
      expect(params[14]).toBeNull(); // exit_code
    });

    it('stores labels as JSON string parameter', async () => {
      mock.pushResult([dbRow]);
      await repo.insert(baseEvent);

      const labelsParam = mock.queries[0].params[8];
      expect(typeof labelsParam).toBe('string');
      expect(JSON.parse(labelsParam as string)).toEqual(baseEvent.labels);
    });
  });

  describe('getCurrentSnapshot', () => {
    it('issues DISTINCT ON query and returns mapped rows', async () => {
      mock.pushResult([dbRow, { ...dbRow, container_id: 'def456', name: 'sonarr', host: 'remotehost' }]);

      const rows = await repo.getCurrentSnapshot();

      expect(mock.queries[0].sql).toContain('DISTINCT ON (host, container_id)');
      expect(mock.queries[0].sql).toContain('ORDER BY host, container_id, at DESC');
      expect(mock.queries[0].params).toEqual([]);
      expect(rows).toHaveLength(2);
      expect(rows[0].containerId).toBe('abc123');
      expect(rows[1].containerId).toBe('def456');
    });

    it('returns one row per (host, container_id)', async () => {
      mock.pushResult([
        { ...dbRow, host: 'host-a', container_id: 'c1' },
        { ...dbRow, host: 'host-a', container_id: 'c2' },
        { ...dbRow, host: 'host-b', container_id: 'c1' },
      ]);

      const rows = await repo.getCurrentSnapshot();
      expect(rows).toHaveLength(3);
    });

    it('returns empty array when no events exist', async () => {
      mock.pushResult([]);
      const rows = await repo.getCurrentSnapshot();
      expect(rows).toEqual([]);
    });

    it('returns destroy row when it is the latest event for a container (caller filters)', async () => {
      const latestDestroy = {
        ...dbRow,
        at: new Date('2026-04-16T10:05:00Z'),
        event_type: 'destroy',
        state: null,
        name: null,
        image: null,
        labels: {},
        compose_project: null,
        service_key: null,
        started_at: null,
      };
      mock.pushResult([latestDestroy]);

      const rows = await repo.getCurrentSnapshot();
      expect(rows).toHaveLength(1);
      expect(rows[0].eventType).toBe('destroy');
      expect(rows[0].containerId).toBe('abc123');
    });
  });

  describe('getLabelsAndMounts', () => {
    it('reads the event by its exact time and returns null when there is none', async () => {
      const { labels, mounts } = dbRow;
      mock.pushResult([{ labels, mounts }]);
      mock.pushResult([]);

      expect(await repo.getLabelsAndMounts('homeserver', 'abc123', dbRow.at)).toEqual({ labels, mounts });
      expect(await repo.getLabelsAndMounts('homeserver', 'gone', dbRow.at)).toBeNull();
      expect(mock.queries[0].sql).toContain('at = $3');
      expect(mock.queries[0].params).toEqual(['homeserver', 'abc123', dbRow.at]);
    });
  });

  describe('row mapping', () => {
    it('maps null nullable fields correctly (upsert row with nullable metadata)', async () => {
      const rowWithNulls = {
        ...dbRow,
        compose_project: null,
        service_key: null,
        started_at: null,
        finished_at: null,
        exit_code: null,
      };
      mock.pushResult([rowWithNulls]);

      await repo.insert(baseEvent);
      // Re-push for getCurrentSnapshot to use
      mock.pushResult([rowWithNulls]);
      const rows = await repo.getCurrentSnapshot();
      const row = rows[0];
      if (row.eventType !== 'upsert') throw new Error('expected upsert row');
      expect(row.composeProject).toBeNull();
      expect(row.serviceKey).toBeNull();
      expect(row.startedAt).toBeNull();
      expect(row.finishedAt).toBeNull();
      expect(row.exitCode).toBeNull();
    });

    it('preserves exitCode integer', async () => {
      mock.pushResult([{ ...dbRow, state: 'exited', exit_code: 1, finished_at: new Date() }]);
      const rows = await repo.getCurrentSnapshot();
      const row = rows[0];
      if (row.eventType !== 'upsert') throw new Error('expected upsert row');
      expect(row.exitCode).toBe(1);
    });

    it('passes already-parsed jsonb columns through unchanged and maps a destroy row without them', async () => {
      const parsedLabels = { 'com.docker.compose.project': 'media' };
      const parsedPorts = [{ containerPort: 8080, protocol: 'tcp', hostIp: '0.0.0.0', hostPort: 8080 }];
      const parsedMounts = [{ type: 'bind', source: '/srv/data', destination: '/data', rw: false }];

      mock.pushResult([{ ...dbRow, labels: parsedLabels, ports: parsedPorts, mounts: parsedMounts }]);
      const rows = await repo.getCurrentSnapshot();
      const row = rows[0];
      if (row.eventType !== 'upsert') throw new Error('expected upsert row');
      expect(row.labels).toEqual(parsedLabels);
      expect(row.ports).toEqual(parsedPorts);
      expect(row.mounts).toEqual(parsedMounts);

      mock.pushResult([{
        ...dbRow,
        event_type: 'destroy',
        state: null,
        name: null,
        image: null,
        labels: {},
        ports: [],
        mounts: [],
        compose_project: null,
        service_key: null,
        started_at: null,
      }]);
      const destroyRows = await repo.getCurrentSnapshot();
      const destroy = destroyRows[0];
      expect(destroy.eventType).toBe('destroy');
      expect(Object.keys(destroy)).not.toContain('ports');
      expect(Object.keys(destroy)).not.toContain('mounts');
    });

    it('passes through ports and mounts from the row', async () => {
      mock.pushResult([dbRow]);
      const rows = await repo.getCurrentSnapshot();
      const row = rows[0];
      if (row.eventType !== 'upsert') throw new Error('expected upsert row');
      expect(row.ports).toEqual(dbRow.ports);
      expect(row.mounts).toEqual(dbRow.mounts);
    });
  });

  describe('persisted values outside the unions', () => {
    it('reads an unknown state as unknown and logs it, so one bad row cannot fail the snapshot', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
      mock.pushResult([{ ...dbRow, state: 'migrating' }, dbRow]);

      const rows = await repo.getCurrentSnapshot();

      expect(rows).toHaveLength(2);
      expect(rows.map((row) => (row.eventType === 'upsert' ? row.state : null))).toEqual(['unknown', 'running']);
      expect(String(errorSpy.mock.calls[0][0])).toContain('docker_container_events.state');
      errorSpy.mockRestore();
    });

    it('still refuses an unknown event_type, which a CHECK constraint guards', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
      mock.pushResult([{ ...dbRow, event_type: 'rename' }]);

      await expect(repo.getCurrentSnapshot()).rejects.toThrow('Unrecognized docker_container_events.event_type value');
      errorSpy.mockRestore();
    });

    it('maps image_digest from the row', async () => {
      mock.pushResult([dbRow]);
      const [row] = await repo.getCurrentSnapshot();
      if (row.eventType !== 'upsert') throw new Error('expected upsert row');
      expect(row.imageDigest).toBe(dbRow.image_digest);
    });
  });
});
