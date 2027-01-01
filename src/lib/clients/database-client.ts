import '@tanstack/react-start/server-only';
import { Pool } from 'pg';
import { SharedListener, connectPooledListener, type ListenerConnection, type ListenerHandlers } from '@/lib/database/pg-listener';
import { queryWithTimeLimit } from '@/lib/database/query-time-limit';
import type { StreamingClient } from '../streaming/types';

const PROBE_IDLE_CONNECTION_AFTER_MS = 10_000;

export interface DatabaseConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  max?: number;
  ssl?: boolean;
  /**
   * Whether to verify the server's TLS certificate when `ssl` is true.
   * Defaults to `true` (secure) when unset. Set to `false` only for
   * self-signed cert setups where proper CA plumbing isn't yet available.
   * Doing so exposes the connection to MITM attacks.
   */
  sslRejectUnauthorized: boolean;
  /**
   * Leaves it to the database server whether a write is on disk before it counts as saved. The compose file
   * turns that off, so a power cut can lose the last writes. Only for data that may be lost, such as stats.
   */
  mayLoseLastWrites?: boolean;
}

/**
 * Database client wrapper implementing StreamingClient interface
 * Provides connection pooling via pg.Pool
 */
export class DatabaseClient implements StreamingClient {
  readonly id: string;
  private pool: Pool;
  private readonly listener: SharedListener;
  private connected: boolean = false;
  private closing: Promise<void> | null = null;

  constructor(config: DatabaseConfig) {
    this.id = `postgres://${config.user}@${config.host}:${config.port}/${config.database}`;

    this.pool = new Pool({
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password: config.password,
      max: config.max || 10,
      connectionTimeoutMillis: 5000,
      ...(config.mayLoseLastWrites ? {} : { options: '-c synchronous_commit=on' }),
      // A database machine that loses power closes no connection. The one that listens for changes only waits, so without
      // these probes it stays open forever, and no change reaches the app until it restarts.
      keepAlive: true,
      keepAliveInitialDelayMillis: PROBE_IDLE_CONNECTION_AFTER_MS,
      ...(config.ssl ? { ssl: { rejectUnauthorized: config.sslRejectUnauthorized } } : {}),
    });
    this.listener = new SharedListener((handlers) => connectPooledListener(this.pool, handlers));

    // Without a handler pg throws the error. The pool drops the dead client and opens a new
    // one on the next checkout, so the client stays usable and holders of the pool keep it.
    this.pool.on('error', (err) => {
      console.error('[DatabaseClient] Pool error on idle client:', err.message);
    });
  }

  /**
   * Test connection to PostgreSQL
   */
  async connect(): Promise<void> {
    try {
      // Every caller waits for this first query, so one that never settles would block the whole process.
      await queryWithTimeLimit(this.pool, async (client) => {
        await client.query('SELECT 1');
      });
      this.connected = true;
    } catch (err) {
      this.connected = false;
      console.error(`[DatabaseClient] Connection failed:`, err);
      throw err;
    }
  }

  /**
   * Get the underlying Pool instance
   */
  getPool(): Pool {
    if (!this.connected) {
      throw new Error('Database client not connected');
    }
    return this.pool;
  }

  /** For LISTEN. All callers share one connection of the pool. */
  listen(handlers: ListenerHandlers): Promise<ListenerConnection> {
    return this.listener.connect(handlers);
  }

  isConnected(): boolean {
    return this.connected;
  }

  /** Both bundles of the web server call this on shutdown, and a pool can only be ended once. */
  close(): Promise<void> {
    this.closing ??= this.end();
    return this.closing;
  }

  private async end(): Promise<void> {
    this.listener.close();
    await this.pool.end();
    this.connected = false;
  }
}

/**
 * Database connection manager singleton
 * Manages connection pooling and lifecycle
 */
class DatabaseConnectionManager {
  private connections = new Map<string, Promise<DatabaseClient>>();
  private readonly opened = new Set<DatabaseClient>();

  /**
   * Get or create a database client for the given config
   * Reuses existing connections when possible. Callers that arrive while the first connection is being made wait
   * for it, so they do not each open a pool.
   */
  async getClient(config: DatabaseConfig): Promise<DatabaseClient> {
    const key = `${config.host}:${config.port}/${config.database}`;

    const existing = this.connections.get(key);
    if (existing) {
      const client = await existing;
      if (client.isConnected()) return client;
      if (this.connections.get(key) === existing) this.connections.delete(key);
      return await this.getClient(config);
    }

    const opening = this.open(config).catch((err: unknown) => {
      this.connections.delete(key);
      throw err;
    });
    this.connections.set(key, opening);
    return await opening;
  }

  private async open(config: DatabaseConfig): Promise<DatabaseClient> {
    const client = new DatabaseClient(config);
    try {
      await client.connect();
    } catch (err) {
      // The database is still down. Without this, every retry would leave a pool behind.
      await client.close().catch(() => {});
      throw err;
    }
    this.opened.add(client);
    return client;
  }

  /**
   * Close a specific connection
   */
  async closeConnection(id: string): Promise<void> {
    const client = await this.connections.get(id);
    if (client) {
      await client.close();
      this.connections.delete(id);
      this.opened.delete(client);
    }
  }

  /**
   * Closes all connections. One that is still being opened is left out: nothing uses it yet, and waiting for a
   * database that does not answer would hold up the shutdown for 5 seconds.
   */
  async closeAll(): Promise<void> {
    await Promise.all([...this.opened].map((client) => client.close()));
    this.opened.clear();
    this.connections.clear();
  }
}

declare global {
  // Global, because the build puts this module into two bundles of the web server. With a manager in each, the web
  // server would open two pools and use up to twice POSTGRES_POOL_SIZE connections.
  var databaseConnectionManager: DatabaseConnectionManager | undefined;
}

export const databaseConnectionManager = (globalThis.databaseConnectionManager ??= new DatabaseConnectionManager());
