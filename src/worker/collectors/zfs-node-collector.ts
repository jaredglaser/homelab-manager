import { isDatabaseAway } from '@/lib/database/database-away';
import type { NewZFSStat } from '@/lib/database/repositories/stats-repository';
import { zfsNodeSshTarget, type ZfsNodeConnection } from '@/lib/database/repositories/zfs-node-repository';
import type { ZfsNodeFailure } from '@/lib/zfs/node-state';
import { DISPATCH_EXIT_MISSING, DISPATCH_EXIT_TIMEOUT, ZFS_INFLUXDB_COMMAND, ZFS_STATUS_COMMAND } from '@/lib/zfs/node-setup-script';
import { failureFromError, statusExitFailure } from '@/lib/zfs/node-probe';
import { ZfsSshError, printableNodeText, type ZfsExecResult, type ZfsSshSession, type ZfsSshTransport } from '@/lib/zfs/ssh-transport';
import { parseInfluxLine, type ZpoolStatsLine } from '@/lib/zfs/zpool-influxdb';
import { readZpoolStatus, type StatusPool } from '@/lib/zfs/zpool-status';
import { buildZfsSampleRows, ZfsCounterTracker } from '@/lib/zfs/zfs-sample';
import { abortableSleep } from '@/lib/utils/abortable-sleep';
import { BaseCollector } from '@/worker/collectors/base-collector';

export const ZFS_SAMPLE_INTERVAL_MS = 1000;
export const ZFS_STATUS_EVERY_SAMPLES = 5;
/** A read with no answer for this long counts as hung: a suspended pool blocks the command in the kernel. */
export const ZFS_SAMPLE_TIMEOUT_MS = 10_000;
export const ZFS_CONNECT_TIMEOUT_MS = 10_000;
export const ZFS_LIVENESS_TIMEOUT_MS = 5000;
/** Backoff resets only after a session stayed up this long, so a node that drops every few seconds keeps backing off. */
export const ZFS_HEALTHY_SESSION_MS = 60_000;
/** A changed host key or a refused key does not fix itself in seconds, and retrying every 30 s fills the node's auth log and can trip fail2ban. */
export const ZFS_SLOW_RETRY_MS = 300_000;
export function hasRates(row: NewZFSStat): boolean {
  return row.readOpsPerSec !== null || row.writeOpsPerSec !== null || row.readBytesPerSec !== null || row.writeBytesPerSec !== null;
}

export interface ZfsNodeStateSink {
  recordFailure(id: number, state: ZfsNodeFailure, seenFingerprint?: string | null): Promise<void>;
  recordSuccess(id: number, ratedAt: Date | null): Promise<void>;
  /** A sample with rates written while the node stays in a notice, so the notice's "from <time>" keeps naming the newest one. */
  recordRatedSample(id: number, at: Date): Promise<void>;
}

export interface ZfsNodeCollectorDeps {
  transport: ZfsSshTransport;
  states: ZfsNodeStateSink;
  insertRows: (rows: NewZFSStat[]) => Promise<void>;
  now?: () => number;
  /** Waits one sample interval. Tests replace it to step the loop. */
  tick?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export class ZfsNodeReadError extends Error {
  constructor(readonly state: ZfsNodeFailure, message: string) {
    super(printableNodeText(message));
    this.name = 'ZfsNodeReadError';
  }
}

type Target = Pick<ZfsNodeConnection, 'id' | 'name' | 'address' | 'port' | 'username' | 'privateKey' | 'hostKeyFingerprint'>;

export class ZfsNodeCollector extends BaseCollector {
  readonly name: string;
  private readonly now: () => number;
  private readonly tick: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly loggedLines = new Set<string>();
  /** Cleared by a whole answer, so each episode of failed runs logs once and the error notice's "check the worker logs" finds it. */
  private readonly loggedRunEnds = new Set<string>();
  /** The notice this session has recorded while its samples are not whole, so it is written once. */
  private recordedDegraded: ZfsNodeFailure | null = null;
  /** The database answers but refuses the samples. Logged once, because every sample would fail the same way. */
  private insertRefused = false;

  constructor(
    private readonly node: Target,
    private readonly deps: ZfsNodeCollectorDeps,
    abortController?: AbortController,
  ) {
    super(undefined, undefined, abortController);
    this.name = `ZfsNodeCollector(${node.name})`;
    this.now = deps.now ?? Date.now;
    this.tick = deps.tick ?? abortableSleep;
  }

  protected override retryFloorMs(err: unknown): number {
    if (err instanceof ZfsNodeReadError && (err.state === 'host_key_changed' || err.state === 'openzfs_too_old')) return ZFS_SLOW_RETRY_MS;
    if (err instanceof ZfsSshError && err.kind === 'key_refused') return ZFS_SLOW_RETRY_MS;
    return 0;
  }

  private async recordFailure(state: ZfsNodeFailure, fingerprint: string | null = null): Promise<void> {
    try {
      await this.useDatabase(() => this.deps.states.recordFailure(this.node.id, state, fingerprint));
    } catch (err) {
      if (isDatabaseAway(err)) return;
      console.error(`[${this.name}] recording state ${state} failed:`, err instanceof Error ? err.message : err);
    }
  }

  /** The sample's own time, and only for a sample with rates, so the ZFS page holds exactly the sample the notice's "from <time>" names. */
  private async recordSuccess(ratedAt: Date | null, hung: boolean): Promise<void> {
    try {
      if (!hung) await this.useDatabase(() => this.deps.states.recordSuccess(this.node.id, ratedAt));
      else if (ratedAt) await this.useDatabase(() => this.deps.states.recordRatedSample(this.node.id, ratedAt));
    } catch (err) {
      if (isDatabaseAway(err)) return;
      console.error(`[${this.name}] recording success failed:`, err instanceof Error ? err.message : err);
    }
  }

  private async markDegraded(state: 'timeout' | 'error'): Promise<void> {
    if (this.recordedDegraded === state) return;
    this.recordedDegraded = state;
    await this.recordFailure(state);
  }

  private async connect(): Promise<ZfsSshSession | null> {
    const pinned = this.node.hostKeyFingerprint;
    try {
      return await this.deps.transport.connect(
        zfsNodeSshTarget(this.node),
        { acceptHostKey: (fingerprint) => pinned !== null && fingerprint === pinned, timeoutMs: ZFS_CONNECT_TIMEOUT_MS, signal: this.signal },
      );
    } catch (err) {
      if (this.signal.aborted) return null;
      if (err instanceof ZfsSshError && (err.kind === 'host_key' || err.kind === 'no_ed25519_key')) {
        console.error(`[${this.name}] host key ${err.fingerprint ?? 'unknown'} does not match the confirmed key, reading nothing`);
        await this.recordFailure('host_key_changed', err.fingerprint);
        throw new ZfsNodeReadError('host_key_changed', 'The node presented a host key that is not the confirmed one');
      }
      await this.recordFailure(failureFromError(err));
      throw err;
    }
  }

  private logOnce(key: string, message: string): void {
    if (this.loggedLines.has(key) || this.loggedLines.size > 50) return;
    this.loggedLines.add(key);
    console.error(`[${this.name}] ${message}`);
  }

  private logRunEndOnce(key: string, message: string): void {
    if (this.loggedRunEnds.has(key)) return;
    this.loggedRunEnds.add(key);
    console.error(`[${this.name}] ${message}`);
  }

  private logLineOnce(reason: string, line: string): void {
    this.logOnce(reason, `skipping a zpool_influxdb line it cannot read (${reason}): ${printableNodeText(line, 200)}`);
  }

  protected async collect(): Promise<void> {
    const session = await this.connect();
    if (!session) return;
    const sessionStartedAt = this.now();
    this.recordedDegraded = null;

    let ended: ZfsNodeReadError | null = null;
    const sessionEnded = new AbortController();
    const waitSignal = AbortSignal.any([this.signal, sessionEnded.signal]);
    const end = (error: ZfsNodeReadError) => {
      if (ended) return;
      ended = error;
      sessionEnded.abort();
      session.close();
    };
    const onAbort = () => session.close();
    this.signal.addEventListener('abort', onAbort, { once: true });
    session.onClose(() => end(new ZfsNodeReadError('unreachable', 'The SSH connection closed')));

    try {
      const tracker = new ZfsCounterTracker();
      let layout: StatusPool[] | null = null;
      let statusStartedAt: number | null = null;
      let statusHung = false;
      let influxStartedAt: number | null = null;
      let influxHung = false;
      let nextLivenessAt = 0;
      let answer = null as ZfsExecResult | null;

      const refreshLayout = async () => {
        statusStartedAt = this.now();
        try {
          const result = await session.exec(ZFS_STATUS_COMMAND, null);
          if (result.code === DISPATCH_EXIT_TIMEOUT) return;
          if (result.code !== 0) {
            const ending = result.code === null ? 'ended without an exit status' : `exited with ${result.code}`;
            end(new ZfsNodeReadError(statusExitFailure(result.stderr), `zpool status ${ending}: ${printableNodeText(result.stderr.trim())}`));
            return;
          }
          layout = readZpoolStatus(result.stdout);
          statusHung = false;
        } catch (err) {
          end(new ZfsNodeReadError(failureFromError(err), err instanceof Error ? err.message : String(err)));
        } finally {
          statusStartedAt = null;
        }
      };

      // A run blocked on a suspended pool cannot be killed, so its channel stays open and the next run waits for it: one per session at most.
      const readInflux = async () => {
        const startedAt = this.now();
        influxStartedAt = startedAt;
        nextLivenessAt = startedAt + ZFS_SAMPLE_TIMEOUT_MS;
        try {
          const result = await session.exec(ZFS_INFLUXDB_COMMAND, null);
          if (result.code === DISPATCH_EXIT_MISSING) end(new ZfsNodeReadError('influxdb_missing', printableNodeText(result.stderr.trim())));
          else answer = result;
        } catch (err) {
          end(new ZfsNodeReadError(failureFromError(err), err instanceof Error ? err.message : String(err)));
        } finally {
          influxStartedAt = null;
        }
      };

      let sample = 0;
      while (!this.signal.aborted && !ended) {
        if (statusStartedAt === null && sample % ZFS_STATUS_EVERY_SAMPLES === 0) void refreshLayout();
        sample++;

        if (statusStartedAt !== null && !statusHung && this.now() - statusStartedAt >= ZFS_SAMPLE_TIMEOUT_MS) {
          statusHung = true;
          console.error(`[${this.name}] zpool status gave no answer for ${ZFS_SAMPLE_TIMEOUT_MS}ms, keeping the last layout`);
          await this.markDegraded('timeout');
        }

        const arrived = answer;
        if (arrived) {
          answer = null;
          if (arrived.code === 0 && influxHung) {
            influxHung = false;
            console.info(`[${this.name}] zpool_influxdb answers again`);
          }
          await this.writeAnswer(arrived, layout, tracker, statusHung, sessionStartedAt);
        } else if (influxStartedAt !== null && this.now() >= nextLivenessAt) {
          const responsive = await session.isResponsive(ZFS_LIVENESS_TIMEOUT_MS);
          if (ended) break;
          if (!responsive) {
            end(new ZfsNodeReadError('unreachable', 'The node stopped answering over SSH'));
            break;
          }
          nextLivenessAt = this.now() + ZFS_SAMPLE_TIMEOUT_MS;
          if (influxStartedAt !== null) {
            if (!influxHung) console.error(`[${this.name}] zpool_influxdb gave no answer for ${ZFS_SAMPLE_TIMEOUT_MS}ms while the node still answers, waiting for it`);
            influxHung = true;
            await this.markDegraded('timeout');
          }
        }
        if (influxStartedAt === null && answer === null && !ended) void readInflux();

        try {
          await this.tick(ZFS_SAMPLE_INTERVAL_MS, waitSignal);
        } catch {
          break;
        }
      }
    } catch (err) {
      if (!ended) end(new ZfsNodeReadError(failureFromError(err), err instanceof Error ? err.message : String(err)));
    } finally {
      this.signal.removeEventListener('abort', onAbort);
      session.close();
    }

    if (this.signal.aborted) return;
    const failure = ended as ZfsNodeReadError | null;
    if (failure) {
      await this.recordFailure(failure.state);
      throw failure;
    }
  }

  /**
   * A non-zero exit is zpool_iter stopping at a pool it could not read: the pools before it are whole, and the rest get status-only rows.
   * A run with no exit status was killed, so the part of its output that left stdio before the signal is not trusted.
   */
  private async writeAnswer(
    result: ZfsExecResult,
    layout: StatusPool[] | null,
    tracker: ZfsCounterTracker,
    statusHung: boolean,
    sessionStartedAt: number,
  ): Promise<void> {
    const lines: ZpoolStatsLine[] = [];
    const stoppedOnNode = result.code === DISPATCH_EXIT_TIMEOUT;
    if (result.code === 0) this.loggedRunEnds.clear();
    if (result.code === null) {
      this.logRunEndOnce('no-exit', `zpool_influxdb ended without an exit status, likely on a signal: ${printableNodeText(result.stderr.trim(), 200)}`);
    } else if (stoppedOnNode) {
      this.logRunEndOnce('node-timeout', 'zpool_influxdb ran past the time limit on the node and was stopped there');
    } else {
      for (const line of result.stdout.split('\n')) {
        if (line.trim() === '') continue;
        const parsed = parseInfluxLine(line);
        if (parsed.kind === 'stats') lines.push(parsed.line);
        else if (parsed.kind === 'malformed') this.logLineOnce(parsed.reason, line);
      }
      if (result.code !== 0) this.logRunEndOnce(`exit-${result.code}`, `zpool_influxdb stopped its walk with exit ${result.code}: ${printableNodeText(result.stderr.trim(), 200)}`);
    }
    const readNothing = result.code !== 0 && lines.length === 0;
    if (!readNothing || (layout ?? []).length > 0) await this.writeSample(lines, layout, tracker, statusHung || readNothing, sessionStartedAt);
    if (readNothing) await this.markDegraded(stoppedOnNode ? 'timeout' : 'error');
  }

  private async writeSample(
    lines: ZpoolStatsLine[],
    layout: StatusPool[] | null,
    tracker: ZfsCounterTracker,
    hung: boolean,
    sessionStartedAt: number,
  ): Promise<void> {
    const time = new Date(this.now());
    const rows = buildZfsSampleRows({ host: this.node.name, time, lines, layout, tracker });
    try {
      await this.useDatabase(() => this.deps.insertRows(rows));
    } catch (err) {
      if (!isDatabaseAway(err) && !this.insertRefused) {
        this.insertRefused = true;
        console.error(`[${this.name}] writing samples failed, skipping them until it works again:`, err instanceof Error ? err.message : err);
      }
      return;
    }
    this.insertRefused = false;
    if (this.now() - sessionStartedAt >= ZFS_HEALTHY_SESSION_MS) this.resetBackoff();
    const ratedAt = rows.some(hasRates) ? time : null;
    if (!hung) {
      this.clearWake();
      this.recordedDegraded = null;
    }
    await this.recordSuccess(ratedAt, hung);
  }
}
