import { describe, it, expect, mock, beforeEach, spyOn } from 'bun:test';
import { mockModule } from '@/lib/test/mock-module';
import type * as databaseClientModule from '../database-client';
import { DatabaseClient, databaseConnectionManager, type DatabaseConfig } from '../database-client';

/**
 * Mock pg.Pool so we never touch a real database.
 * Each test gets a fresh mock via createMockPool().
 */
mockModule<typeof import('pg')>('pg', (real) => ({
  ...real,
  Pool: MockPool,
}));

let poolInstances: InstanceType<typeof MockPool>[];

class MockPool {
  _connectFn = mock();
  _queryFn = mock();
  _releaseFn = mock();
  _endFn = mock();
  _handlers = new Map<string, (...args: any[]) => void>();
  config: any;

  constructor(config: any) {
    this.config = config;
    poolInstances.push(this);
  }

  on(event: string, handler: (...args: any[]) => void) {
    this._handlers.set(event, handler);
  }

  async connect() {
    await this._connectFn();
    return {
      query: this._queryFn,
      release: this._releaseFn,
      on: () => undefined,
      off: () => undefined,
      removeAllListeners: () => undefined,
    };
  }

  async end() {
    await this._endFn();
  }

  emit(event: string, ...args: any[]) {
    this._handlers.get(event)?.(...args);
  }
}

const TEST_CONFIG: DatabaseConfig = {
  host: 'localhost',
  port: 5432,
  database: 'testdb',
  user: 'testuser',
  password: 'testpass',
  sslRejectUnauthorized: true,
};

describe('DatabaseClient', () => {
  beforeEach(() => {
    poolInstances = [];
  });

  it('builds an id from the config', () => {
    const client = new DatabaseClient(TEST_CONFIG);
    expect(client.id).toBe('postgres://testuser@localhost:5432/testdb');
  });

  it('enables SSL with cert verification on by default', () => {
    const client = new DatabaseClient({ ...TEST_CONFIG, ssl: true });
    const pool = poolInstances[0];
    expect(pool.config.ssl).toEqual({ rejectUnauthorized: true });
    // suppress unused warning
    expect(client.id).toContain('testdb');
  });

  it('honours sslRejectUnauthorized=false when explicitly opted out', () => {
    new DatabaseClient({ ...TEST_CONFIG, ssl: true, sslRejectUnauthorized: false });
    expect(poolInstances[0].config.ssl).toEqual({ rejectUnauthorized: false });
  });

  it('honours sslRejectUnauthorized=true when explicitly set', () => {
    new DatabaseClient({ ...TEST_CONFIG, ssl: true, sslRejectUnauthorized: true });
    expect(poolInstances[0].config.ssl).toEqual({ rejectUnauthorized: true });
  });

  it('does not configure SSL when ssl is false', () => {
    new DatabaseClient({ ...TEST_CONFIG, ssl: false, sslRejectUnauthorized: false });
    expect(poolInstances[0].config.ssl).toBeUndefined();
  });

  it('uses default max of 10 when not specified', () => {
    new DatabaseClient(TEST_CONFIG);
    expect(poolInstances[0].config.max).toBe(10);
  });

  it('gives up on a connection attempt after 5 seconds', () => {
    new DatabaseClient(TEST_CONFIG);
    expect(poolInstances[0].config).toMatchObject({ connectionTimeoutMillis: 5000 });
  });

  it('uses custom max when specified', () => {
    new DatabaseClient({ ...TEST_CONFIG, max: 5 });
    expect(poolInstances[0].config.max).toBe(5);
  });

  describe('connect()', () => {
    it('sets connected to true on success', async () => {
      const client = new DatabaseClient(TEST_CONFIG);
      expect(client.isConnected()).toBe(false);

      await client.connect();

      expect(client.isConnected()).toBe(true);
      expect(poolInstances[0]._queryFn).toHaveBeenCalledWith('SELECT 1');
      expect(poolInstances[0]._releaseFn).toHaveBeenCalled();
    });

    it('sets connected to false and rethrows on failure', async () => {
      const client = new DatabaseClient(TEST_CONFIG);
      poolInstances[0]._connectFn.mockRejectedValueOnce(new Error('connection refused'));

      await expect(client.connect()).rejects.toThrow('connection refused');
      expect(client.isConnected()).toBe(false);
    });

    it('logs an error the database answers with, and leaves a database that is away to the caller', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const client = new DatabaseClient(TEST_CONFIG);
        poolInstances[0]._connectFn.mockRejectedValueOnce(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
        await client.connect().catch(() => undefined);
        expect(errorSpy).not.toHaveBeenCalled();

        poolInstances[0]._connectFn.mockRejectedValueOnce(Object.assign(new Error('wrong password'), { code: '28P01' }));
        await client.connect().catch(() => undefined);
        expect(errorSpy).toHaveBeenCalledTimes(1);
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  describe('getPool()', () => {
    it('probes idle connections within seconds, so that one to a machine that lost power is noticed', () => {
      expect(new DatabaseClient(TEST_CONFIG)).toBeDefined();
      expect(poolInstances.at(-1)?.config).toMatchObject({ keepAlive: true, keepAliveInitialDelayMillis: 10_000 });
    });

    it('returns the pool when connected', async () => {
      const client = new DatabaseClient(TEST_CONFIG);
      await client.connect();

      const pool = client.getPool();
      expect(pool).toBeDefined();
    });

    it('throws when not connected', () => {
      const client = new DatabaseClient(TEST_CONFIG);
      expect(() => client.getPool()).toThrow('Database client not connected');
    });
  });

  describe('close()', () => {
    it('ends the pool and sets connected to false', async () => {
      const client = new DatabaseClient(TEST_CONFIG);
      await client.connect();
      expect(client.isConnected()).toBe(true);

      await client.close();

      expect(client.isConnected()).toBe(false);
      expect(poolInstances[0]._endFn).toHaveBeenCalled();
    });
  });

  describe('pool error handler', () => {
    it('keeps the pool usable after an idle client errors, so a query succeeds once the database answers', async () => {
      const originalError = console.error;
      console.error = mock(() => {});

      try {
        const client = new DatabaseClient(TEST_CONFIG);
        await client.connect();
        const pool = client.getPool();

        poolInstances[0].emit('error', new Error('terminating connection due to administrator command'));

        expect(client.isConnected()).toBe(true);
        expect(client.getPool()).toBe(pool);
        const answered = { rows: [{ ok: 1 }], command: 'SELECT', rowCount: 1, oid: 0, fields: [] };
        poolInstances[0]._queryFn.mockResolvedValueOnce(answered);
        const checkedOut = await client.getPool().connect();
        expect(await checkedOut.query('SELECT 1 AS ok')).toEqual(answered);
      } finally {
        console.error = originalError;
      }
    });
  });
});

describe('DatabaseConnectionManager', () => {
  beforeEach(() => {
    poolInstances = [];
    // Clear singleton state between tests
    (databaseConnectionManager as any).connections.clear();
  });

  describe('getClient()', () => {
    it('creates and connects a new client', async () => {
      const client = await databaseConnectionManager.getClient(TEST_CONFIG);

      expect(client).toBeInstanceOf(DatabaseClient);
      expect(client.isConnected()).toBe(true);
    });

    it('reuses an existing connected client', async () => {
      const client1 = await databaseConnectionManager.getClient(TEST_CONFIG);
      const client2 = await databaseConnectionManager.getClient(TEST_CONFIG);

      expect(client1).toBe(client2);
      // Only one pool should have been created
      expect(poolInstances).toHaveLength(1);
    });

    it('creates a new client when existing one is disconnected', async () => {
      const client1 = await databaseConnectionManager.getClient(TEST_CONFIG);
      await client1.close();

      const client2 = await databaseConnectionManager.getClient(TEST_CONFIG);

      expect(client2).not.toBe(client1);
      expect(client2.isConnected()).toBe(true);
      expect(poolInstances).toHaveLength(2);
    });

    it('keeps the same client and pool after an idle client errors', async () => {
      const originalError = console.error;
      console.error = mock(() => {});
      try {
        const client1 = await databaseConnectionManager.getClient(TEST_CONFIG);
        poolInstances[0].emit('error', new Error('connection terminated'));

        const client2 = await databaseConnectionManager.getClient(TEST_CONFIG);

        expect(client2).toBe(client1);
        expect(client2.getPool()).toBe(client1.getPool());
        expect(poolInstances[0]._endFn).not.toHaveBeenCalled();
        expect(poolInstances).toHaveLength(1);
      } finally {
        console.error = originalError;
      }
    });

    it('ends the freshly built pool and rethrows when connect() fails', async () => {
      const originalConnect = MockPool.prototype.connect;
      const originalError = console.error;
      console.error = mock(() => {});
      MockPool.prototype.connect = async function (this: InstanceType<typeof MockPool>) {
        throw new Error('connection refused');
      };
      try {
        await expect(databaseConnectionManager.getClient(TEST_CONFIG)).rejects.toThrow(
          'connection refused',
        );
        // The pool built inside getClient must be ended, and nothing cached.
        expect(poolInstances[0]._endFn).toHaveBeenCalled();
        expect((databaseConnectionManager as any).connections.size).toBe(0);
      } finally {
        MockPool.prototype.connect = originalConnect;
        console.error = originalError;
      }
    });
  });

  describe('one pool per web server', () => {
    it('opens one pool for callers that ask while the first connection is still being made', async () => {
      const clients = await Promise.all([1, 2, 3, 4].map(() => databaseConnectionManager.getClient(TEST_CONFIG)));

      expect(new Set(clients).size).toBe(1);
      expect(poolInstances).toHaveLength(1);
    });

    it('gives the next caller a new pool when the first query fails after the connection was made', async () => {
      const queryFn = mock(() => Promise.reject(new Error('Connection terminated unexpectedly')));
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
      const firstCall = databaseConnectionManager.getClient(TEST_CONFIG);
      // Like the real pool, which ends only once every connection is back.
      poolInstances[0]._queryFn = queryFn;
      const released = new Promise<void>((resolve) => {
        poolInstances[0]._releaseFn.mockImplementation(() => resolve());
      });
      poolInstances[0]._endFn.mockImplementation(() => released);

      expect(await firstCall.catch(String)).toBe('Error: Connection terminated unexpectedly');
      errorSpy.mockRestore();
      expect((await databaseConnectionManager.getClient(TEST_CONFIG)).isConnected()).toBe(true);
      expect(poolInstances).toHaveLength(2);
    });

    it('opens one new pool when several callers find the old one closed', async () => {
      await (await databaseConnectionManager.getClient(TEST_CONFIG)).close();
      const clients = await Promise.all([1, 2, 3].map(() => databaseConnectionManager.getClient(TEST_CONFIG)));

      expect(new Set(clients).size).toBe(1);
      expect(poolInstances).toHaveLength(2);
    });

    it('shares the pool between the two copies of this module in the production build', async () => {
      const copyPath = '../database-client?second-copy';
      const copy = (await import(copyPath)) as typeof databaseClientModule;
      expect(copy.DatabaseClient).not.toBe(DatabaseClient);

      const first = await databaseConnectionManager.getClient(TEST_CONFIG);
      expect(await copy.databaseConnectionManager.getClient(TEST_CONFIG)).toBe(first);
      expect(poolInstances).toHaveLength(1);
    });

    it('ends the pool once when both copies shut down at the same time', async () => {
      await databaseConnectionManager.getClient(TEST_CONFIG);
      await Promise.all([databaseConnectionManager.closeAll(), databaseConnectionManager.closeAll()]);

      expect(poolInstances[0]._endFn).toHaveBeenCalledTimes(1);
    });

    it('runs every listener on one connection, which closing the client gives back', async () => {
      const client = await databaseConnectionManager.getClient(TEST_CONFIG);
      const checkedOutBefore = poolInstances[0]._connectFn.mock.calls.length;
      poolInstances[0]._releaseFn.mockClear();
      const unused = { onNotification: () => undefined, onError: () => undefined };
      await Promise.all([client.listen(unused), client.listen(unused), client.listen(unused)]);
      expect(poolInstances[0]._connectFn.mock.calls.length - checkedOutBefore).toBe(1);

      await client.close();
      expect(poolInstances[0]._releaseFn.mock.calls).toEqual([[true]]);
    });
  });

  describe('closeConnection()', () => {
    it('closes and removes a specific connection', async () => {
      await databaseConnectionManager.getClient(TEST_CONFIG);
      const key = `${TEST_CONFIG.host}:${TEST_CONFIG.port}/${TEST_CONFIG.database}`;

      await databaseConnectionManager.closeConnection(key);

      expect(poolInstances[0]._endFn).toHaveBeenCalled();
      // Getting client again should create a new one
      const client2 = await databaseConnectionManager.getClient(TEST_CONFIG);
      expect(client2.isConnected()).toBe(true);
      expect(poolInstances).toHaveLength(2);
    });

    it('is a no-op for unknown keys', async () => {
      await databaseConnectionManager.closeConnection('nonexistent');
      // Should not throw
    });
  });

  describe('closeAll()', () => {
    it('does not wait for a connection to a database that does not answer', async () => {
      const connect = spyOn(DatabaseClient.prototype, 'connect').mockImplementation(() => new Promise(() => undefined));
      void databaseConnectionManager.getClient(TEST_CONFIG);
      await databaseConnectionManager.closeAll();
      connect.mockRestore();
      expect(poolInstances).toHaveLength(1);
    });

    it('closes all connections and clears the map', async () => {
      await databaseConnectionManager.getClient(TEST_CONFIG);
      await databaseConnectionManager.getClient({ ...TEST_CONFIG, database: 'other' });

      await databaseConnectionManager.closeAll();

      expect(poolInstances[0]._endFn).toHaveBeenCalled();
      expect(poolInstances[1]._endFn).toHaveBeenCalled();
    });
  });
});
