import type { ZFSStatsRow } from '@/types/zfs';
import { generateActivityMetrics } from '@/lib/mock/patterns';
import { ZFS_ENTITIES, type ZFSEntityDef } from '@/lib/mock/entities';

/** Test hooks an e2e script sets. */
interface MockZfsOverrides {
  /** This many copies of the `rust` pool replace the demo's pools. */
  __mockZfsPoolCount?: number;
  /** States by entity, such as `rust/raidz2-0/sdc`, for devices that are not online. */
  __mockZfsStates?: Record<string, string>;
  /** Longer names for disks, by their demo name. */
  __mockZfsNames?: Record<string, string>;
}

function overrides(): MockZfsOverrides {
  return globalThis as MockZfsOverrides;
}

function mockState(e: ZFSEntityDef): string | null {
  if (e.entityType === 'group') return null;
  return overrides().__mockZfsStates?.[e.entity] ?? (e.entity.includes('/@spares/') ? 'AVAIL' : 'ONLINE');
}

function mockEntityPath(entity: string): string {
  const names = overrides().__mockZfsNames ?? {};
  return entity.split('/').map((segment) => names[segment] ?? segment).join('/');
}

function mockEntities(): readonly ZFSEntityDef[] {
  const count = overrides().__mockZfsPoolCount;
  if (count === undefined) return ZFS_ENTITIES;
  const template = ZFS_ENTITIES.filter((e) => e.pool === 'rust');
  return Array.from({ length: count }, (_, i) => `tank${i + 1}`).flatMap((pool) =>
    template.map((e) => ({ ...e, pool, entity: e.entity.replace('rust', pool) })),
  );
}

/**
 * Generate a single ZFS stats snapshot for a given timestamp.
 * Returns one row per entity (pool, group, vdev, disk), matching the `zfs_stats` hypertable schema.
 *
 * All entities in the same pool share an activity state (idle/low/med/high) so
 * that when the pool is streaming a file, every disk in that pool is active.
 * Per-entity noise is applied independently so individual disks vary naturally.
 */
export function generateZFSSnapshot(time: Date): ZFSStatsRow[] {
  const timeMs = time.getTime();

  return mockEntities().map((e) => {
    // Pool-level key drives the shared activity state - all disks/vdevs in a pool
    // transition together. Per-entity key provides independent noise variation.
    const activityKey = `${e.host}/${e.pool}`;
    const noiseKey    = `${e.host}/${e.pool}/${e.entity}`;
    const m = e.activity ? generateActivityMetrics(timeMs, activityKey, noiseKey, e.activity) : null;
    let utilization: number | null = null;
    if (e.capacityAlloc !== null && e.capacityFree !== null) {
      const total = e.capacityAlloc + e.capacityFree;
      utilization = total > 0 ? Math.round(e.capacityAlloc / total * 10_000) / 100 : 0;
    }

    return {
      time: timeMs,
      host: e.host,
      pool: e.pool,
      entity: mockEntityPath(e.entity),
      entity_type: e.entityType,
      indent: e.indent,
      capacity_alloc: e.capacityAlloc,
      capacity_free: e.capacityFree,
      read_ops_per_sec: m?.readOps ?? null,
      write_ops_per_sec: m?.writeOps ?? null,
      read_bytes_per_sec: m?.readBytes ?? null,
      write_bytes_per_sec: m?.writeBytes ?? null,
      utilization_percent: utilization,
      state: mockState(e),
    };
  });
}

/**
 * Generate `seconds` worth of historical ZFS data at 1-second intervals.
 * Rows are ordered oldest-first (ascending time).
 */
export function generateZFSHistory(seconds: number): ZFSStatsRow[] {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const now = Date.now();
  const rows: ZFSStatsRow[] = [];

  for (let i = s; i >= 0; i--) {
    const time = new Date(now - i * 1000);
    rows.push(...generateZFSSnapshot(time));
  }

  return rows;
}
