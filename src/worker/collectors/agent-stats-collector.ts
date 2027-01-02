import { zAgentStatsEvent, type AgentStatsEvent } from '@homelab-manager/agent/types/protocol';
import { describeMismatch } from '@/lib/clients/agent-http';
import type { DatabaseClient } from '@/lib/clients/database-client';
import type { WorkerConfig } from '@/lib/config/worker-config';
import { isDatabaseAway } from '@/lib/database/database-away';
import { timeLimitedPool } from '@/lib/database/query-time-limit';
import { EntityMetadataRepository } from '@/lib/database/repositories/entity-metadata-repository';
import type { ManagedHost } from '@/lib/database/repositories/host-repository';
import type { NewDockerStat } from '@/lib/database/repositories/stats-repository';
import { BaseCollector } from './base-collector';
import { connectAgentSseStream } from './agent-sse-stream';

/** Injectable connector so tests can supply parsed events without opening a byte stream. */
type StreamConnector = typeof connectAgentSseStream;

/**
 * Pending-row flush cadence. TimescaleDB ingest guidance favors multi-row
 * INSERTs over per-row writes; a 50-container host emits 50 events/sec, so
 * batching on a 150 ms window collapses 50 round trips into at most ~7.
 */
const FLUSH_INTERVAL_MS = 150;

const SKIPPED_ENTRY_LOG_INTERVAL_MS = 60_000;

/** Maps an AgentStatsEvent to a NewDockerStat */
function toNewDockerStat(event: AgentStatsEvent, hostName: string): NewDockerStat {
  return {
    // The worker's clock, as in the ZFS and Proxmox rows, because the poll and the charts compare times across hosts.
    time: new Date(),
    host: hostName,
    containerId: event.containerId,
    containerName: event.containerName,
    image: event.image,
    cpuPercent: event.cpuPercent,
    memoryUsage: event.memoryUsage,
    memoryLimit: event.memoryLimit,
    memoryPercent: event.memoryPercent,
    networkRxBytesPerSec: event.networkRxBytesPerSec,
    networkTxBytesPerSec: event.networkTxBytesPerSec,
    blockReadBytesPerSec: event.blockReadBytesPerSec,
    blockWriteBytesPerSec: event.blockWriteBytesPerSec,
  };
}

export class AgentStatsCollector extends BaseCollector {
  readonly name: string;
  private readonly host: ManagedHost;
  private readonly signer: () => Promise<string>;
  private readonly streamConnector: StreamConnector;
  private readonly caCertPem: string | null;
  private readonly entityMetadataRepository: EntityMetadataRepository;
  private readonly knownContainers = new Set<string>();
  private readonly skippedLoggedAt = new Map<string, number>();
  private pendingRows: NewDockerStat[] = [];
  private flushing: Promise<void> | null = null;

  constructor(
    db: DatabaseClient,
    config: WorkerConfig,
    host: ManagedHost,
    signer: () => Promise<string>,
    abortController?: AbortController,
    streamConnector?: StreamConnector,
    caCertPem?: string | null,
  ) {
    super(db, config, abortController);
    this.host = host;
    this.signer = signer;
    this.name = `AgentStatsCollector[${host.name}]`;
    this.streamConnector = streamConnector ?? connectAgentSseStream;
    this.caCertPem = caCertPem ?? null;
    this.entityMetadataRepository = new EntityMetadataRepository(timeLimitedPool(db.getPool()));
  }

  /**
   * Writes name and image only: the stats stream carries no labels, so it must
   * not write service_key. The inventory collector is the sole writer of the
   * label-derived key the history fan-out joins on.
   */
  private async registerContainer(event: AgentStatsEvent): Promise<void> {
    // During an outage each try waits for seconds, and the stats of all containers wait behind it.
    if (this.knownContainers.has(event.containerId) || this.databaseAway) return;

    try {
      const entityPath = `${this.host.name}/${event.containerId}`;
      await this.useDatabase(() => this.entityMetadataRepository.upsertEntityMetadataBatch([
        { entity: entityPath, key: 'name', value: event.containerName },
        { entity: entityPath, key: 'image', value: event.image },
      ]));
      this.knownContainers.add(event.containerId);
    } catch (err) {
      if (isDatabaseAway(err)) return;
      console.error(
        `[${this.name}] Failed to upsert entity metadata for ${event.containerId}:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  // An agent repeats a wrong shape every second for every container, so a line per entry would bury the log.
  private logSkipped(problem: string): void {
    const now = Date.now();
    if (now - (this.skippedLoggedAt.get(problem) ?? -Infinity) < SKIPPED_ENTRY_LOG_INTERVAL_MS) return;
    this.skippedLoggedAt.set(problem, now);
    console.error(`[${this.name}] Skipped a stats entry the agent sent in the wrong shape: ${problem}`);
  }

  /** Returns true if the frame was queued. */
  private async processFrame(frame: unknown): Promise<boolean> {
    const parsed = zAgentStatsEvent.safeParse(frame);
    if (!parsed.success) {
      this.logSkipped(describeMismatch(parsed.error));
      return false;
    }
    const event = parsed.data;

    await this.registerContainer(event);

    this.pendingRows.push(toNewDockerStat(event, this.host.name));
    return true;
  }

  /** One INSERT at a time, so that an outage does not take every connection of the pool. */
  private flush(): Promise<void> {
    this.flushing ??= this.flushPendingRows().finally(() => { this.flushing = null; });
    return this.flushing;
  }

  /**
   * Drain pending rows in a single multi-row INSERT. Swaps the buffer before
   * awaiting so rows queued during the write land in the next flush. Errors
   * are logged and the batch dropped so a transient DB failure does not kill
   * the SSE stream; the next interval retries with fresh data.
   */
  private async flushPendingRows(): Promise<void> {
    if (this.pendingRows.length === 0) return;
    const rows = this.pendingRows;
    this.pendingRows = [];

    const t0 = performance.now();
    try {
      await this.useDatabase(() => this.repository.insertDockerStats(rows));
    } catch (err) {
      if (isDatabaseAway(err)) return;
      console.error(`[${this.name}] Failed to insert batch of ${rows.length} stats rows:`, err);
      return;
    }
    const writeMs = (performance.now() - t0).toFixed(1);
    this.dbDebugLog(`[${this.name}] Wrote ${rows.length} stats rows in ${writeMs}ms`);
  }

  protected async collect(): Promise<void> {
    this.debugLog(`[${this.name}] Connecting to ${this.host.agentUrl}/stats/stream`);

    const stream = await this.streamConnector({
      agentUrl: this.host.agentUrl,
      path: '/stats/stream',
      signer: () => this.useDatabase(this.signer),
      signal: this.signal,
      caCertPem: this.caCertPem,
    });

    this.resetBackoff();
    this.debugLog(`[${this.name}] Connected, reading SSE stream`);

    let statsReceived = 0;

    // Interval flush (instead of per-event INSERTs) batches all rows that
    // arrive within the window, regardless of how the agent chunks them.
    const flushTimer = setInterval(() => { void this.flush(); }, FLUSH_INTERVAL_MS);

    try {
      for await (const frame of stream) {
        if (this.signal.aborted) break;
        const queued = await this.processFrame(frame);
        if (queued) statsReceived++;
      }
    } finally {
      clearInterval(flushTimer);
      // Final drain so rows queued since the last interval survive stream end
      // and worker shutdown (abort).
      await this.flushing;
      await this.flush();
      this.debugLog(
        `[${this.name}] Stream ended (${statsReceived} stats received, aborted=${this.signal.aborted})`
      );
    }
  }
}
