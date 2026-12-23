import type { Pool } from 'pg';
import {
  ACTIVE_CONTAINER,
  COUNTER_GUEST,
  DOCKER_HOST,
  IDLE_CONTAINER,
  NULL_METRIC_HOUR,
  PROXMOX_CLUSTER_VERSION,
  PROXMOX_HOST,
  PROXMOX_STORAGE_VALUES,
  PROXMOX_SUPPORTING_ENTITIES,
  PROXMOX_SUPPORTING_GAP_MINUTES,
  PROXMOX_SUPPORTING_SAMPLES,
  RATE_GUEST,
  COMPRESSED_PROXMOX,
  ROLLUP_HISTORY,
  SPARSE_HOUR,
  ZFS_DECIMATED_GAP_MINUTES,
  ZFS_DECIMATED_SAMPLES,
  ZFS_ENTITIES,
  ZFS_HOST,
  ZFS_LEGACY,
  ZFS_POOL,
  ZFS_RECENT_SAMPLES,
  BACKFILL_SENTINEL,
  UNIFY_COMPOSE,
  UNIFY_DESTROYED,
  UNIFY_ORPHAN,
  UNIFY_PLAIN,
  UNIFY_REPLICA,
  LEGACY_RESTART_DEPLOY,
  FINISHED_REMOVAL,
  NULL_INVARIANT_ROWS,
} from './fixture';

const DOCKER_COLUMNS = `(
  time, host, container_id, container_name, image,
  cpu_percent, memory_usage, memory_limit, memory_percent,
  network_rx_bytes_per_sec, network_tx_bytes_per_sec,
  block_io_read_bytes_per_sec, block_io_write_bytes_per_sec
)`;

const DOCKER_METRICS = `
  536870912 + (s % 64) * 1048576,
  2147483648,
  (536870912 + (s % 64) * 1048576)::double precision / 2147483648 * 100,
  1024 * (1 + (s % 7)),
  512 * (1 + (s % 5)),
  2048 * (1 + (s % 3)),
  4096 * (1 + (s % 11))`;

export async function seed(pool: Pool): Promise<void> {
  await seedDockerActive(pool);
  await seedDockerIdle(pool);
  await seedDockerSparseHour(pool);
  await seedDockerNullMetricHour(pool);
  await seedZfs(pool);
  await seedZfsLegacyEntities(pool);
  await seedProxmoxCounters(pool);
  await seedProxmoxSupporting(pool);
  await seedCompressedProxmoxChunk(pool);
  await seedRollupHistory(pool);
  await seedEntityMetadata(pool);
  await seedServiceKeyUnification(pool);
  await seedImageUpdateChecks(pool);
  await seedLegacyRestartDeploy(pool);
  await seedRemovals(pool);
  await seedNullInvariantRows(pool);
}

/**
 * image_update_checks rows in the shape the seed-time schema dictates. The
 * upgrade scenario seeds between the base and head migration runs, so a base
 * that already contains 043 hands the seed a table keyed (host, stack, image)
 * with no expansion left to run. The plex image runs in the media stack and
 * the web image in the app stack (both seeded by seedServiceKeyUnification);
 * the ghost image is only seedable pre-043, where migration 043 drops it as
 * an orphan.
 */
async function seedImageUpdateChecks(pool: Pool): Promise<void> {
  const table = await pool.query(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = 'image_update_checks'`
  );
  if (table.rows.length === 0) {
    return;
  }
  const stackColumn = await pool.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'image_update_checks' AND column_name = 'stack'`
  );
  if (stackColumn.rows.length > 0) {
    await pool.query(
      `INSERT INTO image_update_checks
         (host, stack, image, current_tag, latest_matching_tag, latest_overall_tag, update_available, source_repo, etag, checked_at)
       VALUES
         ($1, $2, $3, '1.0.0', '1.0.1', '2.0.0', true, 'example/plex', '"etag-plex"', now()),
         ($1, $4, $5, '2.0.0', NULL, NULL, false, NULL, NULL, now())`,
      [
        DOCKER_HOST,
        UNIFY_COMPOSE.latestEventKey.split('/')[0],
        UNIFY_COMPOSE.image,
        UNIFY_REPLICA.eventKey.split('/')[0],
        UNIFY_REPLICA.image,
      ]
    );
    return;
  }
  await pool.query(
    `INSERT INTO image_update_checks
       (host, image, current_tag, latest_matching_tag, latest_overall_tag, update_available, source_repo, error, last_error_at, etag, checked_at)
     VALUES
       ($1, $2, '1.0.0', '1.0.1', '2.0.0', true, 'example/plex', NULL, NULL, '"etag-plex"', now()),
       ($1, $3, '2.0.0', NULL, NULL, false, NULL, NULL, NULL, NULL, now()),
       ($1, $4, NULL, NULL, NULL, NULL, NULL, 'registry unreachable', now(), NULL, now())`,
    [DOCKER_HOST, UNIFY_COMPOSE.image, UNIFY_REPLICA.image, 'ghcr.io/example/ghost:9.9.9']
  );
}

async function seedDockerActive(pool: Pool): Promise<void> {
  await pool.query(
    `INSERT INTO docker_stats ${DOCKER_COLUMNS}
     SELECT
       now() - make_interval(secs => s),
       $1, $2, $3, $4,
       20 + 10 * sin(s / 30.0),
       ${DOCKER_METRICS}
     FROM generate_series(0, $5::int - 1) AS s`,
    [
      DOCKER_HOST,
      ACTIVE_CONTAINER.id,
      ACTIVE_CONTAINER.name,
      ACTIVE_CONTAINER.image,
      ACTIVE_CONTAINER.recentSamples,
    ]
  );

  await pool.query(
    `INSERT INTO docker_stats ${DOCKER_COLUMNS}
     SELECT
       now() - make_interval(mins => s),
       $1, $2, $3, $4,
       20 + 10 * sin(s / 30.0),
       ${DOCKER_METRICS}
     FROM generate_series($5::int, $6::int) AS s`,
    [
      DOCKER_HOST,
      ACTIVE_CONTAINER.id,
      ACTIVE_CONTAINER.name,
      ACTIVE_CONTAINER.image,
      ACTIVE_CONTAINER.decimatedFromMinute,
      ACTIVE_CONTAINER.decimatedToMinute,
    ]
  );
}

async function seedDockerIdle(pool: Pool): Promise<void> {
  await pool.query(
    `INSERT INTO docker_stats ${DOCKER_COLUMNS}
     SELECT
       now() - make_interval(days => $5::int) - make_interval(mins => s * $6::int),
       $1, $2, $3, $4,
       3 + (s % 5),
       ${DOCKER_METRICS}
     FROM generate_series(0, $7::int - 1) AS s`,
    [
      DOCKER_HOST,
      IDLE_CONTAINER.id,
      IDLE_CONTAINER.name,
      IDLE_CONTAINER.image,
      IDLE_CONTAINER.newestAgeDays,
      IDLE_CONTAINER.gapMinutes,
      IDLE_CONTAINER.samples,
    ]
  );
}

async function seedDockerSparseHour(pool: Pool): Promise<void> {
  await pool.query(
    `INSERT INTO docker_stats ${DOCKER_COLUMNS}
     SELECT
       date_trunc('hour', now()) - make_interval(hours => $5::int)
         + make_interval(mins => m, secs => s),
       $1, $2, $3, $4,
       $6::double precision,
       ${DOCKER_METRICS}
     FROM generate_series(0, $7::int - 1) AS m, generate_series(0, $8::int - 1) AS s`,
    [
      DOCKER_HOST,
      SPARSE_HOUR.containerId,
      SPARSE_HOUR.containerName,
      SPARSE_HOUR.image,
      SPARSE_HOUR.hoursAgo,
      SPARSE_HOUR.fullCpuPercent,
      SPARSE_HOUR.fullMinutes,
      SPARSE_HOUR.fullSamplesPerMinute,
    ]
  );

  await pool.query(
    `INSERT INTO docker_stats ${DOCKER_COLUMNS}
     SELECT
       date_trunc('hour', now()) - make_interval(hours => $5::int)
         + make_interval(mins => $6::int, secs => s),
       $1, $2, $3, $4,
       $7::double precision,
       ${DOCKER_METRICS}
     FROM generate_series(0, $8::int - 1) AS s`,
    [
      DOCKER_HOST,
      SPARSE_HOUR.containerId,
      SPARSE_HOUR.containerName,
      SPARSE_HOUR.image,
      SPARSE_HOUR.hoursAgo,
      SPARSE_HOUR.shortMinuteIndex,
      SPARSE_HOUR.shortCpuPercent,
      SPARSE_HOUR.shortSamples,
    ]
  );
}

async function seedDockerNullMetricHour(pool: Pool): Promise<void> {
  for (const [fromMinute, toMinute, cpu] of [
    [0, NULL_METRIC_HOUR.nullMinutes - 1, null],
    [NULL_METRIC_HOUR.nullMinutes, NULL_METRIC_HOUR.minutes - 1, NULL_METRIC_HOUR.cpuPercent],
  ] as const) {
    await pool.query(
      `INSERT INTO docker_stats ${DOCKER_COLUMNS}
       SELECT
         date_trunc('hour', now()) - make_interval(hours => $5::int)
           + make_interval(mins => m, secs => s),
         $1, $2, $3, $4,
         $6::double precision,
         ${DOCKER_METRICS}
       FROM generate_series($7::int, $8::int) AS m, generate_series(0, $9::int - 1) AS s`,
      [
        DOCKER_HOST,
        NULL_METRIC_HOUR.containerId,
        NULL_METRIC_HOUR.containerName,
        NULL_METRIC_HOUR.image,
        NULL_METRIC_HOUR.hoursAgo,
        cpu,
        fromMinute,
        toMinute,
        NULL_METRIC_HOUR.samplesPerMinute,
      ]
    );
  }
}

const ZFS_COLUMNS = `(
  time, host, pool, entity, entity_type, indent,
  capacity_alloc, capacity_free,
  read_ops_per_sec, write_ops_per_sec,
  read_bytes_per_sec, write_bytes_per_sec, utilization_percent
)`;

const ZFS_METRICS = `
  4398046511104 + (s % 32)::bigint * 1073741824,
  8796093022208 - (s % 32)::bigint * 1073741824,
  120 + (s % 40),
  60 + (s % 25),
  1048576 * (1 + (s % 9)),
  524288 * (1 + (s % 6)),
  25 + (s % 50)`;

async function seedZfs(pool: Pool): Promise<void> {
  for (const entity of ZFS_ENTITIES) {
    await pool.query(
      `INSERT INTO zfs_stats ${ZFS_COLUMNS}
       SELECT
         now() - make_interval(secs => s),
         $1, $2, $3, $4, $5,
         ${ZFS_METRICS}
       FROM generate_series(0, $6::int - 1) AS s`,
      [ZFS_HOST, ZFS_POOL, entity.entity, entity.entityType, entity.indent, ZFS_RECENT_SAMPLES]
    );

    await pool.query(
      `INSERT INTO zfs_stats ${ZFS_COLUMNS}
       SELECT
         now() - make_interval(mins => (s + 1) * $6::int),
         $1, $2, $3, $4, $5,
         ${ZFS_METRICS}
       FROM generate_series(0, $7::int - 1) AS s`,
      [
        ZFS_HOST,
        ZFS_POOL,
        entity.entity,
        entity.entityType,
        entity.indent,
        ZFS_DECIMATED_GAP_MINUTES,
        ZFS_DECIMATED_SAMPLES,
      ]
    );
  }
}

/** Whole minutes in the past, so the refresh materializes every one of them into `_1m`. Compressed, since entity is a segmentby column 054 rewrites. */
async function seedZfsLegacyEntities(pool: Pool): Promise<void> {
  for (const row of ZFS_LEGACY.rows) {
    await pool.query(
      `INSERT INTO zfs_stats ${ZFS_COLUMNS}
       SELECT
         date_trunc('minute', now()) - make_interval(mins => s + 2),
         $1, $2, $3, $4, 0,
         $5::bigint, $6::bigint, 1, 1, 1, 1, 50
       FROM generate_series(0, $7::int - 1) AS s`,
      [ZFS_LEGACY.host, row.pool, row.entity, row.entityType, row.alloc, row.free, ZFS_LEGACY.samples]
    );
  }
  const compressed = await pool.query(
    `SELECT compress_chunk(c, if_not_compressed => true)
     FROM show_chunks('zfs_stats', newer_than => now() - make_interval(mins => $1::int + 60)) AS c`,
    [ZFS_LEGACY.samples]
  );
  if (compressed.rowCount === 0) throw new Error('seedZfsLegacyEntities: no zfs_stats chunk holds the legacy rows to compress');
}

const PROXMOX_COLUMNS = `(
  time, host, entity_type, node, entity_id, entity_name, status,
  cpu, max_cpu, mem, max_mem, disk, max_disk, uptime, vmid, netin, netout,
  storage_type, storage_content, storage_avail, storage_shared, cluster_version
)`;

// Anchored to the last second of the previous whole hour, which pins two things the counter
// assertions read: the newest minute bucket is whole (seeding up to now() leaves it holding only
// the seconds elapsed past it, and under 4 samples its AVG converges on its LAST), and every row
// falls inside one already-closed hour bucket, which is the only kind `_1h` materializes.
async function seedProxmoxCounters(pool: Pool): Promise<void> {
  await pool.query(
    `INSERT INTO proxmox_stats ${PROXMOX_COLUMNS}
     SELECT
       date_trunc('hour', now()) - make_interval(secs => s + 1),
       $1, $2, $3, $4, $5, 'running',
       0.15 + 0.05 * sin(s / 20.0),
       4 + (s % 3),
       2147483648 + (s % 48)::bigint * 1048576,
       4294967296 + (s % 16)::bigint * 1048576,
       10737418240 + (s % 32)::bigint * 1048576,
       53687091200 + (s % 24)::bigint * 1048576,
       $6::bigint + ($7::int - 1 - s) * $8::bigint,
       $9::int,
       $10::bigint + ($7::int - 1 - s) * $11::bigint,
       $12::bigint + ($7::int - 1 - s) * $13::bigint,
       NULL, NULL, NULL, NULL, NULL
     FROM generate_series(0, $7::int - 1) AS s`,
    [
      PROXMOX_HOST,
      COUNTER_GUEST.entityType,
      COUNTER_GUEST.node,
      COUNTER_GUEST.entityId,
      COUNTER_GUEST.entityName,
      COUNTER_GUEST.uptimeStart,
      COUNTER_GUEST.samples,
      COUNTER_GUEST.uptimeStep,
      COUNTER_GUEST.vmid,
      COUNTER_GUEST.netinStart,
      COUNTER_GUEST.netinStep,
      COUNTER_GUEST.netoutStart,
      COUNTER_GUEST.netoutStep,
    ]
  );
}

const PROXMOX_SUPPORTING_GAUGES = `'running',
         0.2 + 0.05 * sin(s / 8.0), 8,
         4294967296, 17179869184, 21474836480, 107374182400,
         604800 - s * 60,
         NULL,
         2000000 + (($7::int - 1 - s) * 8192)::bigint,
         1000000 + (($7::int - 1 - s) * 4096)::bigint`;

const PROXMOX_STORAGE_GAUGES = `'active',
         NULL, NULL,
         NULL, NULL, NULL, NULL,
         NULL,
         NULL,
         NULL, NULL`;

/**
 * Migration 032 rolls up a column the same way for every row of an entity_type, so each type is
 * seeded with the NULL pattern its collector produces: storage rows carry storage_avail and no
 * gauges, everything else the inverse.
 */
function proxmoxSupportingShape(entityType: string): { metrics: string; params: unknown[] } {
  if (entityType === 'storage') {
    return {
      metrics: `${PROXMOX_STORAGE_GAUGES},
         $8::text, $9::text,
         5497558138880 + (s % 24)::bigint * 1073741824,
         $10::boolean, NULL`,
      params: [
        PROXMOX_STORAGE_VALUES.storageType,
        PROXMOX_STORAGE_VALUES.storageContent,
        PROXMOX_STORAGE_VALUES.storageShared,
      ],
    };
  }
  if (entityType === 'cluster') {
    return {
      metrics: `${PROXMOX_SUPPORTING_GAUGES},
         NULL, NULL, NULL, NULL, $8::int`,
      params: [PROXMOX_CLUSTER_VERSION],
    };
  }
  return {
    metrics: `${PROXMOX_SUPPORTING_GAUGES},
         NULL, NULL, NULL, NULL, NULL`,
    params: [],
  };
}

// Anchored to the previous whole hour for the same reason as the counter guest: seeding back from
// now() puts every row in the in-progress hour whenever a run starts in the last minute of one, and
// the storage and cluster probes need a closed `_1h` bucket to compare against.
async function seedProxmoxSupporting(pool: Pool): Promise<void> {
  for (const entity of PROXMOX_SUPPORTING_ENTITIES) {
    const shape = proxmoxSupportingShape(entity.entityType);
    await pool.query(
      `INSERT INTO proxmox_stats ${PROXMOX_COLUMNS}
       SELECT
         date_trunc('hour', now()) - make_interval(mins => (s + 1) * $6::int),
         $1, $2, $3, $4, $5, ${shape.metrics}
       FROM generate_series(0, $7::int - 1) AS s`,
      [
        PROXMOX_HOST,
        entity.entityType,
        entity.node,
        entity.entityId,
        entity.entityName,
        PROXMOX_SUPPORTING_GAP_MINUTES,
        PROXMOX_SUPPORTING_SAMPLES,
        ...shape.params,
      ]
    );
  }
}

async function seedCompressedProxmoxChunk(pool: Pool): Promise<void> {
  await pool.query(
    `INSERT INTO proxmox_stats ${PROXMOX_COLUMNS}
     SELECT
       now() - make_interval(days => $3::int) + make_interval(secs => s),
       $1, 'node', $2, $2, $2, 'online',
       0.5, 4, 1073741824, 4294967296, 1073741824, 10737418240, 3600 + s,
       NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
     FROM generate_series(0, $4::int - 1) AS s`,
    [COMPRESSED_PROXMOX.host, COMPRESSED_PROXMOX.entityId, COMPRESSED_PROXMOX.ageDays, COMPRESSED_PROXMOX.samples]
  );
  await pool.query(
    `SELECT compress_chunk(c, if_not_compressed => true)
     FROM show_chunks('proxmox_stats', older_than => make_interval(days => $1::int - 1)) AS c`,
    [COMPRESSED_PROXMOX.ageDays]
  );
}

async function seedRollupHistory(pool: Pool): Promise<void> {
  const ages = [ROLLUP_HISTORY.host, [...ROLLUP_HISTORY.ageDays]];
  await pool.query(
    `INSERT INTO docker_stats ${DOCKER_COLUMNS}
     SELECT now() - make_interval(days => s), $1, 'ci-container-history', 'ci-history', 'ghcr.io/example/history:1.0.0',
       5, ${DOCKER_METRICS}
     FROM unnest($2::int[]) AS s`,
    ages
  );
  await pool.query(
    `INSERT INTO zfs_stats ${ZFS_COLUMNS}
     SELECT now() - make_interval(days => s), $1, $3, $3, 'pool', 0, ${ZFS_METRICS}
     FROM unnest($2::int[]) AS s`,
    [...ages, ZFS_POOL]
  );
  await pool.query(
    `INSERT INTO proxmox_stats ${PROXMOX_COLUMNS}
     SELECT now() - make_interval(days => s), $1, 'node', 'ci-history-node', 'ci-history-node', 'ci-history-node', 'online',
       0.5, 4, 1073741824, 4294967296, 1073741824, 10737418240, 3600 + s,
       NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
     FROM unnest($2::int[]) AS s`,
    ages
  );
}

async function seedEntityMetadata(pool: Pool): Promise<void> {
  await pool.query(
    `INSERT INTO entity_metadata (source, entity, key, value, updated_at)
     VALUES ('docker', $1, 'service_key', $2, NOW()), ('docker', $1, 'name', $3, NOW())`,
    [BACKFILL_SENTINEL.entity, BACKFILL_SENTINEL.serviceKey, BACKFILL_SENTINEL.name]
  );
}

const EVENT_COLUMNS = `(
  at, host, container_id, event_type, state, name, image, labels, service_key
)`;

// docker_container_events.host references managed_hosts, which nothing else in
// the fixture seeds.
async function seedServiceKeyUnification(pool: Pool): Promise<void> {
  await pool.query(
    `INSERT INTO managed_hosts (name, agent_url) VALUES ($1, 'http://localhost:9090')
     ON CONFLICT (name) DO NOTHING`,
    [DOCKER_HOST]
  );

  const seedUpsert = (
    ageHours: number,
    containerId: string,
    name: string,
    image: string,
    labels: object,
    serviceKey: string,
  ): Promise<unknown> =>
    pool.query(
      `INSERT INTO docker_container_events ${EVENT_COLUMNS}
       VALUES (now() - make_interval(hours => $1::int), $2, $3, 'upsert', 'running', $4, $5, $6::jsonb, $7)`,
      [ageHours, DOCKER_HOST, containerId, name, image, JSON.stringify(labels), serviceKey]
    );

  await seedUpsert(
    3, UNIFY_COMPOSE.containerId, UNIFY_COMPOSE.name, UNIFY_COMPOSE.image,
    { 'com.docker.compose.project': 'media', 'com.docker.compose.service': 'stale' },
    UNIFY_COMPOSE.staleEventKey
  );
  await seedUpsert(
    2, UNIFY_COMPOSE.containerId, UNIFY_COMPOSE.name, UNIFY_COMPOSE.image,
    { 'com.docker.compose.project': 'media', 'com.docker.compose.service': 'plex' },
    UNIFY_COMPOSE.latestEventKey
  );

  await seedUpsert(
    3, UNIFY_DESTROYED.containerId, UNIFY_DESTROYED.name, UNIFY_DESTROYED.image,
    { 'com.docker.compose.project': 'gone', 'com.docker.compose.service': 'svc' },
    UNIFY_DESTROYED.latestUpsertKey
  );
  await pool.query(
    `INSERT INTO docker_container_events (at, host, container_id, event_type)
     VALUES (now() - make_interval(hours => 2), $1, $2, 'destroy')`,
    [DOCKER_HOST, UNIFY_DESTROYED.containerId]
  );

  await seedUpsert(
    2, UNIFY_PLAIN.containerId, UNIFY_PLAIN.name, UNIFY_PLAIN.image, {}, UNIFY_PLAIN.eventKey
  );
  await seedUpsert(
    2, UNIFY_REPLICA.containerIds[0], UNIFY_REPLICA.names[0], UNIFY_REPLICA.image,
    { 'com.docker.compose.project': 'app', 'com.docker.compose.service': 'web' },
    UNIFY_REPLICA.eventKey
  );
  await seedUpsert(
    2, UNIFY_REPLICA.containerIds[1], UNIFY_REPLICA.names[1], UNIFY_REPLICA.image,
    { 'com.docker.compose.project': 'app', 'com.docker.compose.service': 'web' },
    UNIFY_REPLICA.eventKey
  );

  const metadataRows: Array<[string, string, string]> = [
    [`${DOCKER_HOST}/${UNIFY_COMPOSE.containerId}`, 'service_key', UNIFY_COMPOSE.seededNameKey],
    [`${DOCKER_HOST}/${UNIFY_DESTROYED.containerId}`, 'service_key', UNIFY_DESTROYED.seededNameKey],
    [`${DOCKER_HOST}/${UNIFY_REPLICA.containerIds[0]}`, 'service_key', UNIFY_REPLICA.names[0]],
    [`${DOCKER_HOST}/${UNIFY_REPLICA.containerIds[1]}`, 'service_key', UNIFY_REPLICA.names[1]],
    [`${DOCKER_HOST}/${UNIFY_PLAIN.containerId}`, 'service_key', UNIFY_PLAIN.eventKey],
    [`${DOCKER_HOST}/${UNIFY_ORPHAN.containerId}`, 'service_key', UNIFY_ORPHAN.seededNameKey],
    [`${DOCKER_HOST}/${UNIFY_COMPOSE.seededNameKey}`, 'icon', UNIFY_COMPOSE.seededOldIcon],
    [`${DOCKER_HOST}/${UNIFY_COMPOSE.latestEventKey}`, 'icon', UNIFY_COMPOSE.targetIcon],
    [`${DOCKER_HOST}/${UNIFY_REPLICA.names[0]}`, 'icon', UNIFY_REPLICA.seededIcon],
    [`${DOCKER_HOST}/${UNIFY_PLAIN.eventKey}`, 'icon', UNIFY_PLAIN.seededIcon],
    [`${DOCKER_HOST}/${UNIFY_ORPHAN.seededNameKey}`, 'icon', UNIFY_ORPHAN.seededIcon],
  ];
  await pool.query(
    `INSERT INTO entity_metadata (source, entity, key, value, updated_at)
     SELECT 'docker', t.entity, t.key, t.value, NOW()
     FROM unnest($1::text[], $2::text[], $3::text[]) AS t(entity, key, value)`,
    [metadataRows.map(r => r[0]), metadataRows.map(r => r[1]), metadataRows.map(r => r[2])]
  );
}

/** A base that already tightened the action CHECK (044) cannot hold a restart row, so it is only seeded when the schema allows one. */
async function seedLegacyRestartDeploy(pool: Pool): Promise<void> {
  const constraint = await pool.query<{ definition: string }>(
    `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
     WHERE conname = 'deploy_history_action_check' AND conrelid = 'deploy_history'::regclass`
  );
  if (!constraint.rows[0]?.definition.includes("'restart'")) return;
  await pool.query(
    `INSERT INTO deploy_history (stack, host, commit_sha, compose_hash, env_hash, status, trigger, action)
     VALUES ($1, $2, $3, 'compose-hash', 'env-hash', $4, 'ui', 'restart')`,
    [LEGACY_RESTART_DEPLOY.stack, DOCKER_HOST, LEGACY_RESTART_DEPLOY.commitSha, LEGACY_RESTART_DEPLOY.status]
  );
}

/** Only a base before 057 leaves finished removals marked. */
async function seedRemovals(pool: Pool): Promise<void> {
  const record = await pool.query<{ exists: boolean }>(`SELECT to_regclass('stacks_repository') IS NOT NULL AS exists`);
  if (record.rows[0]?.exists !== false) return;
  await pool.query(
    `INSERT INTO deploy_history (stack, host, commit_sha, compose_hash, env_hash, status, trigger, action, post_success)
     VALUES ($1, $3, 'a', '', '', 'succeeded', 'ui', 'teardown', 'removeFromManifest'),
            ($2, $3, 'a', '', '', 'in_progress', 'ui', 'teardown', 'removeFromManifest')`,
    [FINISHED_REMOVAL.stack, FINISHED_REMOVAL.openStack, DOCKER_HOST]
  );
}

async function seedNullInvariantRows(pool: Pool): Promise<void> {
  const nullable = await pool.query<{ is_nullable: string }>(
    `SELECT is_nullable FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'managed_hosts' AND column_name = 'status'`
  );
  if (nullable.rows[0]?.is_nullable !== 'YES') return;
  await pool.query(
    `INSERT INTO managed_hosts (name, agent_url, status) VALUES ($1, 'http://localhost:9090', NULL)`,
    [NULL_INVARIANT_ROWS.host]
  );
  await pool.query(
    `INSERT INTO entity_metadata (source, entity, key, value) VALUES ('docker', $1, 'icon', NULL)`,
    [NULL_INVARIANT_ROWS.metadataEntity]
  );
}

/**
 * Raw rows for RATE_GUEST, which only the head schema can hold. Each rate column is a fixed
 * multiple of the net-in rate.
 */
export async function seedProxmoxRates(pool: Pool): Promise<void> {
  const minute = (offset: number) => `date_trunc('hour', now()) - INTERVAL '1 hour' + make_interval(mins => ${offset})`;
  const insert = (start: string, samples: number, rate: string, status: string, diskWriteGap = 0) => pool.query(
    `INSERT INTO proxmox_stats (
       time, host, entity_type, node, entity_id, entity_name, status, vmid,
       net_in_bytes_per_sec, net_out_bytes_per_sec, disk_read_bytes_per_sec, disk_write_bytes_per_sec
     )
     SELECT ${start} + make_interval(secs => s), $1, $2, $3, $4, $5, '${status}', $6::int,
       r, 2 * r, 3 * r, CASE WHEN s < $8::int THEN NULL ELSE 4 * r END
     FROM generate_series(0, $7::int - 1) AS s, LATERAL (SELECT ${rate} AS r) rate`,
    [RATE_GUEST.host, RATE_GUEST.entityType, RATE_GUEST.node, RATE_GUEST.entityId, RATE_GUEST.entityName, RATE_GUEST.vmid, samples, diskWriteGap]
  );
  await insert(
    minute(RATE_GUEST.runningMinute),
    60,
    `CASE WHEN s = 0 THEN NULL ELSE ${RATE_GUEST.runningRate} + (s % 3) END::double precision`,
    'running'
  );
  await insert(minute(RATE_GUEST.stoppedMinute), 60, 'NULL::double precision', 'stopped');
  await insert(
    minute(RATE_GUEST.burstMinute),
    RATE_GUEST.burstSamples,
    `${RATE_GUEST.burstRate}::double precision`,
    'running',
    RATE_GUEST.burstDiskWriteGap
  );
}
