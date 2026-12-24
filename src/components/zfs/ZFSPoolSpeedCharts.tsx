import { useMemo } from 'react';
import type { ZFSStatsRow } from '@/types/zfs';
import ZFSPoolSpeedChart from './ZFSPoolSpeedChart';

interface TimeSeriesDataPoint {
  timestamp: number;
  readBytesPerSec: number | null;
  writeBytesPerSec: number | null;
}

interface PoolTimeSeriesData {
  poolName: string;
  dataPoints: TimeSeriesDataPoint[];
}

interface ZFSPoolSpeedChartsProps {
  rows: ZFSStatsRow[];
  /** Pools kept on screen from a node's last sample: their charts show an empty window. */
  heldPools?: ZFSStatsRow[];
}

const NO_POOLS: ZFSStatsRow[] = [];

export default function ZFSPoolSpeedCharts({ rows, heldPools = NO_POOLS }: ZFSPoolSpeedChartsProps) {
  const pools = useMemo<PoolTimeSeriesData[]>(() => {
    const poolRows = rows.filter((r) => r.entity_type === 'pool');

    // Check if there are multiple hosts
    const hosts = new Set([...poolRows, ...heldPools].map(r => r.host));
    const multiHost = hosts.size > 1;

    // Group by host/pool (or just pool for single host)
    const poolMap = new Map<string, TimeSeriesDataPoint[]>();
    for (const row of heldPools) {
      poolMap.set(multiHost && row.host ? `${row.host}/${row.pool}` : row.pool, []);
    }
    for (const row of poolRows) {
      const key = multiHost && row.host ? `${row.host}/${row.pool}` : row.pool;
      let points = poolMap.get(key);
      if (!points) {
        points = [];
        poolMap.set(key, points);
      }
      points.push({
        timestamp: row.time,
        readBytesPerSec: row.read_bytes_per_sec,
        writeBytesPerSec: row.write_bytes_per_sec,
      });
    }

    const result: PoolTimeSeriesData[] = [];
    for (const [poolName, dataPoints] of poolMap) {
      result.push({ poolName, dataPoints });
    }
    result.sort((a, b) => a.poolName.localeCompare(b.poolName));
    return result;
  }, [rows, heldPools]);

  if (pools.length === 0) {
    return null;
  }

  return (
    <div className="rounded-sm bg-card border border-border">
      <p className="sticky top-0 z-10 rounded-sm bg-card px-4 pt-4 pb-3 text-base">
        Pool I/O Speed
      </p>
      <div className="px-4 pb-4 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {pools.map((pool) => (
          <ZFSPoolSpeedChart
            key={pool.poolName}
            poolName={pool.poolName}
            dataPoints={pool.dataPoints}
          />
        ))}
      </div>
    </div>
  );
}
