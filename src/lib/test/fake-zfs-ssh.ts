import { ZFS_INFLUXDB_COMMAND, ZFS_STATUS_COMMAND } from '@/lib/zfs/node-setup-script';
import {
  MAX_EXEC_OUTPUT_BYTES,
  ZfsSshError,
  type ZfsExecResult,
  type ZfsSshConnectOptions,
  type ZfsSshSession,
  type ZfsSshTarget,
  type ZfsSshTransport,
  type ZfsTimer,
} from '@/lib/zfs/ssh-transport';

export const EMPTY_STATUS = '{"output_version":{"command":"zpool status","vers_major":0,"vers_minor":1},"pools":{}}';

/** A node as the fake transport presents it. Every field can change between connects. */
export interface FakeNodeBehaviour {
  fingerprint: string;
  /** Anything but ssh-ed25519 is refused before the host key check, as the real transport does. */
  keyType: string;
  /** Thrown from connect after the host key was accepted. */
  connectError: ZfsSshError | null;
  /** Connect never completes until the caller aborts. */
  connectHangs: boolean;
  status: ZfsExecResult | 'hang';
  /** What the nth zpool_influxdb run (0-based) prints with exit status 0, or its full result, or null to block until `releaseInflux`. */
  influx: (run: number) => string | ZfsExecResult | null;
  /** When set, every zpool_influxdb run exits with this status at once, as the dispatcher does for a missing binary. */
  influxExit: number | null;
  /** Whether the session still answers the liveness command, or a hook that decides it while the check runs. */
  responsive: boolean | ((session: FakeSession) => boolean);
}

interface HungExec {
  resolve: (result: ZfsExecResult) => void;
  reject: (err: Error) => void;
}

export class FakeSession implements ZfsSshSession {
  closed = false;
  statusCalls = 0;
  influxRuns = 0;
  /** The most blocked commands this session had open at once. */
  peakHungChannels = 0;
  private readonly closeListeners: (() => void)[] = [];
  private readonly hangingExecs: HungExec[] = [];
  private readonly hangingInflux: HungExec[] = [];
  livenessChecks = 0;

  constructor(private readonly behaviour: FakeNodeBehaviour) {}

  exec(command: string, _timeoutMs: number | null): Promise<ZfsExecResult> {
    if (this.closed) return Promise.reject(new ZfsSshError('error', 'session closed'));
    if (command === ZFS_INFLUXDB_COMMAND) return this.runInflux();
    if (command !== ZFS_STATUS_COMMAND) return Promise.resolve({ code: 126, stdout: '', stderr: 'refused' });
    this.statusCalls++;
    const status = this.behaviour.status;
    if (status === 'hang') return this.hang(this.hangingExecs);
    return Promise.resolve(status);
  }

  private runInflux(): Promise<ZfsExecResult> {
    const run = this.influxRuns++;
    if (this.behaviour.influxExit !== null) {
      return Promise.resolve({ code: this.behaviour.influxExit, stdout: '', stderr: 'zpool_influxdb is not installed on this node.\n' });
    }
    const answer = this.behaviour.influx(run);
    if (answer === null) return this.hang(this.hangingInflux);
    const result = typeof answer === 'string' ? { code: 0, stdout: answer, stderr: '' } : answer;
    if (result.stdout.length > MAX_EXEC_OUTPUT_BYTES) return Promise.reject(new ZfsSshError('error', `zpool_influxdb printed more than ${MAX_EXEC_OUTPUT_BYTES} bytes`));
    return Promise.resolve(result);
  }

  private hang(list: HungExec[]): Promise<ZfsExecResult> {
    return new Promise((resolve, reject) => {
      list.push({ resolve, reject });
      this.peakHungChannels = Math.max(this.peakHungChannels, this.hangingExecs.length + this.hangingInflux.length);
    });
  }

  /** Lets every blocked zpool_influxdb run finish, as a pool that resumes would. */
  releaseInflux(result: ZfsExecResult | string): void {
    const answer = typeof result === 'string' ? { code: 0, stdout: result, stderr: '' } : result;
    for (const exec of this.hangingInflux.splice(0)) exec.resolve(answer);
  }

  get influxOutstanding(): number {
    return this.hangingInflux.length;
  }

  /** Lets every hung status read finish, as a pool that resumes would. */
  releaseStatus(result: ZfsExecResult): void {
    for (const exec of this.hangingExecs.splice(0)) exec.resolve(result);
  }

  get statusOutstanding(): number {
    return this.hangingExecs.length;
  }

  isResponsive(_timeoutMs: number): Promise<boolean> {
    this.livenessChecks++;
    const { responsive } = this.behaviour;
    return Promise.resolve(typeof responsive === 'function' ? responsive(this) : !this.closed && responsive);
  }

  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  /** The connection reports closed while its channels have not answered yet, as ssh2 can order the two events. */
  dropBeforeChannels(): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.closeListeners) listener();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const exec of [...this.hangingExecs.splice(0), ...this.hangingInflux.splice(0)]) exec.reject(new ZfsSshError('error', 'session closed'));
    for (const listener of this.closeListeners) listener();
  }
}

export interface ConnectAttempt {
  target: ZfsSshTarget;
  options: ZfsSshConnectOptions;
}

export class FakeZfsTransport implements ZfsSshTransport {
  readonly attempts: ConnectAttempt[] = [];
  readonly sessions: FakeSession[] = [];
  behaviour: FakeNodeBehaviour;

  constructor(behaviour: Partial<FakeNodeBehaviour> = {}) {
    this.behaviour = {
      fingerprint: 'SHA256:node-key',
      keyType: 'ssh-ed25519',
      connectError: null,
      connectHangs: false,
      status: { code: 0, stdout: EMPTY_STATUS, stderr: '' },
      influx: () => '',
      influxExit: null,
      responsive: true,
      ...behaviour,
    };
  }

  connect(target: ZfsSshTarget, options: ZfsSshConnectOptions): Promise<ZfsSshSession> {
    this.attempts.push({ target, options });
    const behaviour = this.behaviour;
    if (options.signal?.aborted) return Promise.reject(new ZfsSshError('error', 'Connection cancelled'));
    if (behaviour.connectHangs) {
      return new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(new ZfsSshError('error', 'Connection cancelled')), { once: true });
      });
    }
    if (behaviour.keyType !== 'ssh-ed25519') {
      return Promise.reject(new ZfsSshError('no_ed25519_key', 'The node offered no ed25519 host key', behaviour.fingerprint));
    }
    if (!options.acceptHostKey(behaviour.fingerprint)) {
      return Promise.reject(new ZfsSshError('host_key', 'The node presented a host key that is not confirmed', behaviour.fingerprint));
    }
    if (behaviour.connectError) return Promise.reject(behaviour.connectError);
    const session = new FakeSession(behaviour);
    this.sessions.push(session);
    return Promise.resolve(session);
  }
}

/** Stands in for the collector's one-second wait: each `release` lets one wait finish and moves the clock. */
export class ManualTicker {
  clock = 1_000_000;
  private waiter: (() => void) | null = null;

  readonly now = (): number => this.clock;

  readonly tick = (ms: number, signal: AbortSignal): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException('aborted', 'AbortError'));
        return;
      }
      signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      this.waiter = () => {
        this.clock += ms;
        resolve();
      };
    });

  get waiting(): boolean {
    return this.waiter !== null;
  }

  release(): void {
    const waiter = this.waiter;
    if (!waiter) throw new Error('ManualTicker: nothing is waiting');
    this.waiter = null;
    waiter();
  }
}

/** A ZfsTimer that fires on the next microtask unless cancelled first. */
export const immediateTimer: ZfsTimer = (fn) => {
  let cancelled = false;
  queueMicrotask(() => {
    if (!cancelled) fn();
  });
  return () => {
    cancelled = true;
  };
};

/** A ZfsTimer whose timers fire only when the test calls `fireAll`. */
export class ManualTimer {
  private readonly pending = new Set<() => void>();

  readonly timer: ZfsTimer = (fn) => {
    this.pending.add(fn);
    return () => this.pending.delete(fn);
  };

  get count(): number {
    return this.pending.size;
  }

  fireAll(): void {
    const due = [...this.pending];
    this.pending.clear();
    for (const fn of due) fn();
  }
}
