export const DOCKER_HOST = 'ci-docker-a';
export const ZFS_HOST = 'ci-zfs-a';
export const TLS_HOST = 'ci-tls-host';
export const TLS_CERT = '-----BEGIN CERTIFICATE-----\nci-tls-cert\n-----END CERTIFICATE-----\n';
export const PROXMOX_HOST = 'ci-pve-a';

export const ACTIVE_CONTAINER = {
  id: 'ci-container-active',
  name: 'ci-active-web',
  image: 'ghcr.io/example/web:1.0.0',
  recentSamples: 600,
  decimatedFromMinute: 11,
  decimatedToMinute: 1440,
};

export const IDLE_CONTAINER = {
  id: 'ci-container-idle',
  name: 'ci-idle-batch',
  image: 'ghcr.io/example/batch:2.1.0',
  newestAgeDays: 31,
  samples: 96,
  gapMinutes: 15,
};

/**
 * Minutes 0..58 carry 60 samples at `fullCpuPercent`; minute 59 carries only
 * `shortSamples` at `shortCpuPercent`. Equal-weighted AVG() over per-minute
 * averages yields 11.333 while the true average over raw rows is 10.270, so any
 * rollup that is not sample-count weighted fails the assertion by ~1.06 points.
 */
export const SPARSE_HOUR = {
  containerId: 'ci-container-sparse',
  containerName: 'ci-sparse-agent',
  image: 'ghcr.io/example/agent:0.9.0',
  hoursAgo: 2,
  fullMinutes: 59,
  fullSamplesPerMinute: 60,
  shortMinuteIndex: 59,
  shortSamples: 12,
  fullCpuPercent: 10,
  shortCpuPercent: 90,
};

/**
 * One hour where `cpu_percent` is NULL for `nullMinutes` whole minutes and populated for the
 * rest, with every minute carrying the same sample count. `_1h` sums `metric * sample_count`
 * (NULL minutes contribute nothing) over `SUM(sample_count)` (which still counts them), so the
 * hourly average comes out scaled by the populated fraction. Every other metric stays populated,
 * which keeps the dilution measurable per column instead of per row.
 */
export const NULL_METRIC_HOUR = {
  containerId: 'ci-container-null-metric',
  containerName: 'ci-null-metric-agent',
  image: 'ghcr.io/example/gap:1.2.0',
  hoursAgo: 3,
  minutes: 60,
  samplesPerMinute: 60,
  nullMinutes: 30,
  cpuPercent: 40,
};

/**
 * entity_metadata rows seeded as if the live collectors had already registered
 * the sparse-hour container, with values that differ from the container name.
 * Migration 037's backfill is ON CONFLICT DO NOTHING against exactly these
 * (entity, key) pairs, so a rerun that rewrites them is clobbering live
 * collector state; the backfill assertion reads them back after rerunning it.
 */
export const BACKFILL_SENTINEL = {
  entity: `${DOCKER_HOST}/${SPARSE_HOUR.containerId}`,
  serviceKey: 'sentinel-live-service-key',
  name: 'sentinel-live-name',
};

/**
 * Fixtures for migration 038's service_key rewrite. docker_container_events
 * carries the label-derived key. Entity_metadata rows are seeded with the
 * name-based values the pre-038 collectors wrote. One fixture per rewrite
 * branch: latest-of-two events, destroy-after-upsert, a replica pair, an
 * unlabeled container, and a container with no event row at all.
 */
export const UNIFY_COMPOSE = {
  containerId: 'sk-compose',
  name: 'plex',
  image: 'ghcr.io/example/plex:1.0.0',
  staleEventKey: 'media/stale',
  latestEventKey: 'media/plex',
  seededNameKey: 'plex',
  seededOldIcon: 'compose-old-icon',
  targetIcon: 'compose-target-icon',
};

export const UNIFY_DESTROYED = {
  containerId: 'sk-destroyed',
  name: 'gone',
  image: 'ghcr.io/example/gone:1.0.0',
  latestUpsertKey: 'gone/svc',
  seededNameKey: 'destroyed-name',
};

export const UNIFY_REPLICA = {
  containerIds: ['sk-replica-a', 'sk-replica-b'],
  names: ['web-1', 'web-2'],
  image: 'ghcr.io/example/web:2.0.0',
  eventKey: 'app/web',
  seededIcon: 'web-icon',
};

export const UNIFY_PLAIN = {
  containerId: 'sk-plain',
  name: 'plain',
  image: 'ghcr.io/example/plain:1.0.0',
  eventKey: 'plain',
  seededIcon: 'plain-icon',
};

export const UNIFY_ORPHAN = {
  containerId: 'sk-orphan',
  seededNameKey: 'stale-name',
  seededIcon: 'orphan-icon',
};

/**
 * The oldest age is past 3 years, so a rollup delete or drop_chunks with a cutoff up to 3 years old loses seeded rows.
 * A host of its own keeps these rows out of every probe and row count.
 */
export const ROLLUP_HISTORY = {
  host: 'ci-history',
  ageDays: [365, 1125],
} as const;

export const ZFS_ENTITIES = [
  { entity: 'ci-tank', entityType: 'pool', indent: 0 },
  { entity: 'mirror-0', entityType: 'vdev', indent: 2 },
  { entity: 'sda', entityType: 'disk', indent: 4 },
] as const;

export const ZFS_POOL = 'ci-tank';

/** Agent-era rows. `cache` is a real pool that shares a group's name and must survive, and a null `expected` means 054 drops the row. */
export const ZFS_LEGACY = {
  host: 'ci-zfs-legacy',
  migration: '054_zfs_ssh_nodes.sql',
  samples: 10,
  rows: [
    { pool: 'legacy-tank', entity: '10.0.0.5:9090/legacy-tank', entityType: 'pool', alloc: 1000, free: 1000, expected: 'legacy-tank' },
    { pool: 'legacy-tank', entity: '10.0.0.5:9090/legacy-tank/mirror-0', entityType: 'vdev', alloc: 1000, free: 1000, expected: 'legacy-tank/mirror-0' },
    { pool: 'legacy-tank', entity: '10.0.0.5:9090/legacy-tank/mirror-0/sda', entityType: 'disk', alloc: 0, free: 0, expected: 'legacy-tank/mirror-0/sda' },
    { pool: 'legacy-tank', entity: 'legacy-tank/mirror-0/sdb', entityType: 'disk', alloc: 0, free: 0, expected: 'legacy-tank/mirror-0/sdb' },
    { pool: 'legacy-tank', entity: 'other/legacy-tankx', entityType: 'disk', alloc: 0, free: 0, expected: 'other/legacy-tankx' },
    { pool: 'legacy-tank', entity: 'other/mirror-9', entityType: 'disk', alloc: 0, free: 0, expected: 'other/mirror-9' },
    { pool: 'special', entity: '10.0.0.5:9090/special', entityType: 'pool', alloc: 0, free: 0, expected: null },
    { pool: 'special', entity: '10.0.0.5:9090/special/mirror-1', entityType: 'vdev', alloc: 100, free: 900, expected: null },
    { pool: 'cache', entity: 'nas.lan:9443/cache', entityType: 'pool', alloc: 10, free: 10, expected: 'cache' },
  ],
} as const;
export const ZFS_RECENT_SAMPLES = 300;
export const ZFS_DECIMATED_SAMPLES = 288;
export const ZFS_DECIMATED_GAP_MINUTES = 5;

/**
 * uptime arrives from the Proxmox API as a cumulative total and the
 * collector applies no delta, so every aggregate tier must carry the LAST value
 * in a bucket. Averaging returns the bucket midpoint, which looks plausible and
 * is wrong.
 */
export const COUNTER_GUEST = {
  entityType: 'qemu',
  entityId: '100',
  entityName: 'ci-counter-vm',
  node: 'ci-node-1',
  vmid: 100,
  samples: 600,
  netinStart: 1_000_000,
  netinStep: 4096,
  netoutStart: 500_000,
  netoutStep: 2048,
  uptimeStart: 86_400,
  uptimeStep: 1,
};

/** Counter rows are one per second, so a whole minute bucket holds 60 of them. */
export const COUNTER_BUCKET_SAMPLES = Math.min(COUNTER_GUEST.samples, 60);

/**
 * The one entity type whose gauges are NULL and whose storage_* columns are not, which is the
 * NULL pattern migration 032 claims is fixed per entity_type and therefore constant within a
 * rollup group.
 */
export const PROXMOX_STORAGE_ENTITY = {
  entityType: 'storage',
  entityId: 'ci-node-1/local',
  entityName: 'local',
  node: 'ci-node-1',
} as const;

export const PROXMOX_CLUSTER_ENTITY = {
  entityType: 'cluster',
  entityId: 'ci-cluster',
  entityName: 'ci-cluster',
  node: null,
} as const;

export const PROXMOX_STORAGE_VALUES = {
  storageType: 'dir',
  storageContent: 'images,iso',
  storageShared: false,
};

/** `proxmox_stats.cluster_version` is INT, matching the numeric `version` the collector reads. */
export const PROXMOX_CLUSTER_VERSION = 8;

export const PROXMOX_SUPPORTING_ENTITIES = [
  PROXMOX_CLUSTER_ENTITY,
  { entityType: 'node', entityId: 'ci-node-1', entityName: 'ci-node-1', node: 'ci-node-1' },
  { entityType: 'lxc', entityId: '201', entityName: 'ci-lxc', node: 'ci-node-1' },
  PROXMOX_STORAGE_ENTITY,
] as const;

/**
 * A guest carrying the per-second rates migration 052 adds, seeded only after the head migrations
 * because a base schema has no column to hold them. Three minutes of one closed hour: a running
 * minute whose first point has no rate, a stopped minute with no rate at all, and half a minute at a
 * higher rate whose disk-write rate is missing for its first rows. An hourly average weighted by every
 * row would come out lower than the rates the page showed, which is the dilution each
 * `<rate>_rate_count` exists to prevent.
 */
export const RATE_GUEST = {
  host: 'ci-proxmox-rates',
  entityType: 'qemu',
  entityId: '300',
  entityName: 'ci-rate-vm',
  node: 'ci-node-1',
  vmid: 300,
  /** Minute offsets from the start of the previous whole hour */
  runningMinute: 10,
  stoppedMinute: 11,
  burstMinute: 12,
  runningRate: 100,
  burstRate: 400,
  burstSamples: 30,
  /** Leading burst rows with no disk-write rate while the other three rates are present */
  burstDiskWriteGap: 10,
} as const;

export const RATE_COLUMNS = [
  'net_in_bytes_per_sec',
  'net_out_bytes_per_sec',
  'disk_read_bytes_per_sec',
  'disk_write_bytes_per_sec',
] as const;

export function rateCountColumn(column: string): string {
  return column.replace('_bytes_per_sec', '_rate_count');
}

/**
 * Rows in a raw proxmox_stats chunk that is compressed before the head migrations run, so 052 adds its
 * rate columns to, and rebuilds the rollups over, a hypertable holding compressed data, as a
 * long-running install does.
 */
export const COMPRESSED_PROXMOX = {
  host: 'ci-proxmox-compressed',
  entityId: 'ci-compressed-node',
  samples: 20,
  ageDays: 3,
} as const;

export const PROXMOX_STATE_PROBE_ID = 'ci-notify-probe';

export const PROXMOX_SUPPORTING_SAMPLES = 60;
export const PROXMOX_SUPPORTING_GAP_MINUTES = 1;

export const EXPECTED_TABLES = [
  'agent_keypairs',
  'agent_tls_certificates',
  'deploy_history',
  'deploy_queue',
  'docker_container_events',
  'docker_stats',
  'entity_metadata',
  'git_tokens',
  'image_update_checks',
  'managed_hosts',
  'migrations',
  'proxmox_collector_state',
  'proxmox_connections',
  'proxmox_stats',
  'sessions',
  'settings',
  'stack_secrets',
  'stacks_repository',
  'user_settings',
  'users',
  'zfs_nodes',
  'zfs_stats',
];

export const EXPECTED_HYPERTABLES = [
  'docker_container_events',
  'docker_stats',
  'proxmox_stats',
  'zfs_stats',
];

export const REMOVED_COLUMNS: ReadonlyArray<{ table: string; column: string }> = [
  { table: 'docker_stats', column: 'seq' },
  { table: 'zfs_stats', column: 'seq' },
];

export function sparseHourRawAverage(): number {
  const fullRows = SPARSE_HOUR.fullMinutes * SPARSE_HOUR.fullSamplesPerMinute;
  const total =
    fullRows * SPARSE_HOUR.fullCpuPercent + SPARSE_HOUR.shortSamples * SPARSE_HOUR.shortCpuPercent;
  return total / (fullRows + SPARSE_HOUR.shortSamples);
}

export function sparseHourNaiveAverage(): number {
  const total =
    SPARSE_HOUR.fullMinutes * SPARSE_HOUR.fullCpuPercent + SPARSE_HOUR.shortCpuPercent;
  return total / (SPARSE_HOUR.fullMinutes + 1);
}

export function nullMetricRawAverage(): number {
  return NULL_METRIC_HOUR.cpuPercent;
}

export function nullMetricDilutedAverage(): number {
  const populated = NULL_METRIC_HOUR.minutes - NULL_METRIC_HOUR.nullMinutes;
  return (NULL_METRIC_HOUR.cpuPercent * populated) / NULL_METRIC_HOUR.minutes;
}

/** How far apart a correct and an incorrect rollup must land for an assertion to tell them apart. */
export const MIN_ROLLUP_DISCRIMINATION = 0.5;

if (Math.abs(sparseHourNaiveAverage() - sparseHourRawAverage()) < MIN_ROLLUP_DISCRIMINATION) {
  throw new Error(
    `SPARSE_HOUR no longer discriminates weighted from naive rollups: ` +
      `naive ${sparseHourNaiveAverage()} vs raw ${sparseHourRawAverage()}`
  );
}

if (Math.abs(nullMetricDilutedAverage() - nullMetricRawAverage()) < MIN_ROLLUP_DISCRIMINATION) {
  throw new Error(
    `NULL_METRIC_HOUR no longer discriminates a diluted average from an undiluted one: ` +
      `diluted ${nullMetricDilutedAverage()} vs raw ${nullMetricRawAverage()}`
  );
}

export const NULL_INVARIANT_ROWS = {
  host: 'ci-null-status-host',
  metadataEntity: `${DOCKER_HOST}/ci-null-value`,
  countLabel: 'managed_hosts/null-status',
};

export const FINISHED_REMOVAL = {
  stack: 'ci-finished-removal',
  openStack: 'ci-open-removal',
  countLabel: 'deploy_history/finished-removal',
};

export const LEGACY_RESTART_DEPLOY = {
  stack: 'ci-legacy-restart',
  commitSha: 'a'.repeat(40),
  status: 'succeeded',
  countLabel: 'deploy_history/legacy-restart',
};
