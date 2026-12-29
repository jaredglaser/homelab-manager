import type { Role, SessionRef } from '@/lib/auth/types';
import { listenWithReconnect, type ListenerConnection } from '@/lib/database/pg-listener';
import { SESSION_NOTIFY_CHANNEL, type ActiveSession } from '@/lib/database/repositories/session-repository';
import { connectServerListener, getServerPool } from '@/lib/database/snapshot-broadcaster';

export const RECHECK_INTERVAL_MS = 25_000;
/** The longest delay setTimeout can hold, about 24.8 days. With a longer one it fires at once. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export interface SessionWatchDeps {
  connect: () => Promise<ListenerConnection>;
  /** Returns those of the given sessions that have not ended. */
  loadActive: (sessionIds: string[]) => Promise<Map<string, ActiveSession>>;
}

interface WatchedConnection {
  sessionId: string;
  roles: readonly Role[];
  onEnd: () => void;
  expiryTimer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Closes open WebSockets when their session ends or its user loses the role they need. Sign-out, revocation and a role
 * change arrive as a Postgres NOTIFY, and a timer covers the session's end time. The sessions of all open WebSockets
 * are also checked against the database every 25 seconds, in case a NOTIFY was missed. While the database does not
 * answer, only WebSockets whose session is past its end time are closed.
 */
export class SessionWatch {
  private readonly connections = new Set<WatchedConnection>();
  private running: AbortController | null = null;
  private checkFailing = false;

  constructor(private readonly deps: SessionWatchDeps) {}

  /** Calls `onEnd` once, when the session ends or its user's role is no longer one of `roles`. Call the returned function when the WebSocket closes. */
  watch(session: SessionRef, roles: readonly Role[], onEnd: () => void): () => void {
    const connection: WatchedConnection = { sessionId: session.id, roles, onEnd, expiryTimer: undefined };
    this.connections.add(connection);
    this.endAt(connection, session.expiresAt);
    if (this.running === null) this.start();
    // Catches a session that ended after the caller authenticated the request and before this call.
    void this.checkAndLog();
    return () => {
      this.forget(connection);
    };
  }

  stop(): void {
    for (const connection of [...this.connections]) this.forget(connection);
  }

  private start(): void {
    const controller = new AbortController();
    this.running = controller;
    listenWithReconnect({
      name: 'SessionWatch',
      channels: [SESSION_NOTIFY_CHANNEL],
      connect: this.deps.connect,
      onNotification: () => void this.checkAndLog(),
      onListening: () => this.check(),
      signal: controller.signal,
    });
    this.scheduleRecheck(controller.signal);
  }

  /** Starts the next wait only after a check has finished. With setInterval, each check of a database that hangs would hold one more pool connection. */
  private scheduleRecheck(signal: AbortSignal): void {
    const timer = setTimeout(() => {
      void this.checkAndLog().then(() => {
        if (!signal.aborted) this.scheduleRecheck(signal);
      });
    }, RECHECK_INTERVAL_MS);
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  }

  private async checkAndLog(): Promise<void> {
    try {
      await this.check();
      this.checkFailing = false;
    } catch (err) {
      if (!this.checkFailing) console.error('[SessionWatch] Could not check the open sessions, trying again later:', err);
      this.checkFailing = true;
    }
  }

  private async check(): Promise<void> {
    const checked = [...this.connections];
    if (checked.length === 0) return;
    const active = await this.deps.loadActive([...new Set(checked.map(({ sessionId }) => sessionId))]);
    for (const connection of checked) {
      if (!this.connections.has(connection)) continue;
      const session = active.get(connection.sessionId);
      if (session && connection.roles.includes(session.role)) this.endAt(connection, session.expiresAt);
      else this.end(connection);
    }
  }

  private endAt(connection: WatchedConnection, expiresAt: Date): void {
    clearTimeout(connection.expiryTimer);
    const remainingMs = expiresAt.getTime() - Date.now();
    connection.expiryTimer = setTimeout(() => {
      if (remainingMs > MAX_TIMEOUT_MS) this.endAt(connection, expiresAt);
      else this.end(connection);
    }, Math.min(remainingMs, MAX_TIMEOUT_MS));
  }

  private end(connection: WatchedConnection): void {
    this.forget(connection);
    try {
      connection.onEnd();
    } catch (err) {
      console.error('[SessionWatch] Could not close a connection of an ended session:', err);
    }
  }

  private forget(connection: WatchedConnection): void {
    clearTimeout(connection.expiryTimer);
    this.connections.delete(connection);
    if (this.connections.size > 0) return;
    this.running?.abort();
    this.running = null;
  }
}

export const sessionWatch = new SessionWatch({
  connect: connectServerListener,
  loadActive: async (sessionIds) => {
    const { SessionRepository } = await import('@/lib/database/repositories/session-repository');
    return await new SessionRepository(await getServerPool()).findActive(sessionIds);
  },
});
