import type { Pool } from 'pg';
import type { MasterKeyring } from '@/lib/crypto/master-key';
import { decryptValue, encryptValue } from '@/lib/crypto/encrypted-value';
import type { ProxmoxConnection } from '@/lib/config/proxmox-config';
import type { ProxmoxConnectionSummary } from '@/types/proxmox';
import { storedSecretStillApplies } from '@/data/proxmox/schemas';

export const PROXMOX_CONNECTIONS_NOTIFY_CHANNEL = 'proxmox_connections_change';

export interface ProxmoxConnectionInput {
  /** Null keeps the stored name on an update, and names a new connection after its address. */
  name: string | null;
  address: string;
  port: number;
  tokenId: string;
  allowSelfSignedCerts: boolean;
}

export type ProxmoxConnectionSettings = Omit<ProxmoxConnection, 'tokenSecret'>;

/** A saved connection for the worker. `connection` is null when its secret cannot be decrypted with the loaded keys. */
export interface ProxmoxConnectionForWorker {
  saved: ProxmoxConnectionSettings;
  connection: ProxmoxConnection | null;
}

export type ProxmoxConnectionUpdate =
  | { status: 'updated'; connection: ProxmoxConnectionSummary }
  | { status: 'not_found' }
  | { status: 'secret_required' };

interface ConnectionRow {
  id: number;
  name: string;
  address: string;
  port: number;
  token_id: string;
  allow_self_signed: boolean;
}

interface ConnectionSecretRow extends ConnectionRow {
  token_secret_jwe: string;
}

interface LockedConnectionRow {
  address: string;
  port: number;
  token_id: string;
}

const SINGLE_CONNECTION_INDEX = 'proxmox_connections_single_key';

export class ProxmoxAddressTakenError extends Error {
  constructor(readonly address: string) {
    super(`A Proxmox connection to ${address} already exists`);
    this.name = 'ProxmoxAddressTakenError';
  }
}

export class ProxmoxConnectionLimitError extends Error {
  constructor() {
    super('A Proxmox connection already exists, and only one is supported');
    this.name = 'ProxmoxConnectionLimitError';
  }
}

function toSummary(row: ConnectionRow): ProxmoxConnectionSummary {
  return {
    id: row.id,
    name: row.name,
    address: row.address,
    port: row.port,
    tokenId: row.token_id,
    allowSelfSignedCerts: row.allow_self_signed,
  };
}

function rethrowUniqueViolation(err: unknown, address: string): never {
  const { code, constraint } = err as { code?: string; constraint?: string };
  if (code === '23505') {
    throw constraint === SINGLE_CONNECTION_INDEX ? new ProxmoxConnectionLimitError() : new ProxmoxAddressTakenError(address);
  }
  throw err;
}

export class ProxmoxConnectionRepository {
  constructor(
    private readonly pool: Pool,
    private readonly keyring: MasterKeyring,
  ) {}

  /** Tells the worker to reconcile its collectors and the page to reload its state. The worker's periodic reconcile catches a missed one. */
  private async notifyChange(id: number): Promise<void> {
    try {
      await this.pool.query('SELECT pg_notify($1, $2)', [PROXMOX_CONNECTIONS_NOTIFY_CHANNEL, String(id)]);
    } catch (err) {
      console.error(`[ProxmoxConnectionRepository] pg_notify failed for ${id}:`, err instanceof Error ? err.message : err);
    }
  }

  async list(): Promise<ProxmoxConnectionSummary[]> {
    const result = await this.pool.query<ConnectionRow>(`SELECT id, name, address, port, token_id, allow_self_signed FROM proxmox_connections ORDER BY id`);
    return result.rows.map(toSummary);
  }

  async create(input: ProxmoxConnectionInput, tokenSecret: string): Promise<ProxmoxConnectionSummary> {
    const secretJwe = await encryptValue(tokenSecret, this.keyring);
    let row: ConnectionRow | undefined;
    try {
      const result = await this.pool.query<ConnectionRow>(
        `INSERT INTO proxmox_connections (name, address, port, token_id, token_secret_jwe, allow_self_signed)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, name, address, port, token_id, allow_self_signed`,
        [input.name ?? input.address, input.address, input.port, input.tokenId, secretJwe, input.allowSelfSignedCerts],
      );
      row = result.rows.at(0);
    } catch (err) {
      rethrowUniqueViolation(err, input.address);
    }
    if (!row) throw new Error(`proxmox_connections insert for ${input.address} returned no row`);
    await this.notifyChange(row.id);
    return toSummary(row);
  }

  /**
   * A null `tokenSecret` keeps the stored one, but only while the address, port and token ID stay as saved.
   * The row is locked first, so the comparison and the state clearing see the latest committed edit, not one a concurrent edit replaced.
   */
  async update(id: number, input: ProxmoxConnectionInput, tokenSecret: string | null): Promise<ProxmoxConnectionUpdate> {
    const secretJwe = tokenSecret === null ? null : await encryptValue(tokenSecret, this.keyring);
    const client = await this.pool.connect();
    let outcome: ProxmoxConnectionUpdate;
    try {
      await client.query('BEGIN');
      const locked = await client.query<LockedConnectionRow>(
        'SELECT address, port, token_id FROM proxmox_connections WHERE id = $1 FOR UPDATE',
        [id],
      );
      const previous = locked.rows.at(0);
      if (!previous) {
        outcome = { status: 'not_found' };
      } else if (secretJwe === null && !storedSecretStillApplies({ address: previous.address, port: previous.port, tokenId: previous.token_id }, input)) {
        outcome = { status: 'secret_required' };
      } else {
        const result = await client.query<ConnectionRow>(
          `UPDATE proxmox_connections
              SET name = COALESCE($2, name), address = $3, port = $4, token_id = $5,
                  token_secret_jwe = COALESCE($6, token_secret_jwe),
                  allow_self_signed = $7, updated_at = now()
            WHERE id = $1
            RETURNING id, name, address, port, token_id, allow_self_signed`,
          [id, input.name, input.address, input.port, input.tokenId, secretJwe, input.allowSelfSignedCerts],
        );
        const row = result.rows[0];
        if (previous.address !== row.address || previous.port !== row.port) {
          await client.query('DELETE FROM proxmox_collector_state WHERE connection_id = $1', [String(id)]);
        }
        outcome = { status: 'updated', connection: toSummary(row) };
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      rethrowUniqueViolation(err, input.address);
    } finally {
      client.release();
    }
    if (outcome.status === 'updated') await this.notifyChange(id);
    return outcome;
  }

  /** Removes the connection and its recorded state. Its stats rows stay. */
  async remove(id: number): Promise<ProxmoxConnectionSummary | null> {
    const client = await this.pool.connect();
    // A dropped connection rejects the running query and also emits 'error', which is an uncaught exception without a listener.
    const ignoreDrop = () => undefined;
    client.on('error', ignoreDrop);
    let row: ConnectionRow | undefined;
    try {
      await client.query('BEGIN');
      const result = await client.query<ConnectionRow>(
        'DELETE FROM proxmox_connections WHERE id = $1 RETURNING id, name, address, port, token_id, allow_self_signed',
        [id],
      );
      row = result.rows.at(0);
      await client.query('DELETE FROM proxmox_collector_state WHERE connection_id = $1', [String(id)]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.off('error', ignoreDrop);
      client.release();
    }
    if (!row) return null;
    await this.notifyChange(id);
    return toSummary(row);
  }

  private async decryptSecret(row: ConnectionSecretRow): Promise<string> {
    try {
      return await decryptValue(row.token_secret_jwe, this.keyring);
    } catch {
      throw new Error(`Proxmox token secret decryption failed for connection ${row.id}`);
    }
  }

  private toSettings(row: ConnectionRow): ProxmoxConnectionSettings {
    return {
      id: row.id,
      name: row.name,
      host: row.address,
      port: row.port,
      tokenId: row.token_id,
      allowSelfSignedCerts: row.allow_self_signed,
    };
  }

  private toConnection(row: ConnectionSecretRow, tokenSecret: string): ProxmoxConnection {
    return { ...this.toSettings(row), tokenSecret };
  }

  async getConnection(id: number): Promise<ProxmoxConnection | null> {
    const result = await this.pool.query<ConnectionSecretRow>(
      `SELECT id, name, address, port, token_id, allow_self_signed, token_secret_jwe FROM proxmox_connections WHERE id = $1`,
      [id],
    );
    const row = result.rows.at(0);
    return row ? this.toConnection(row, await this.decryptSecret(row)) : null;
  }

  async listForWorker(): Promise<ProxmoxConnectionForWorker[]> {
    const result = await this.pool.query<ConnectionSecretRow>(
      `SELECT id, name, address, port, token_id, allow_self_signed, token_secret_jwe FROM proxmox_connections ORDER BY id`,
    );
    return await Promise.all(result.rows.map(async (row): Promise<ProxmoxConnectionForWorker> => {
      const saved = this.toSettings(row);
      try {
        return { saved, connection: this.toConnection(row, await this.decryptSecret(row)) };
      } catch (err) {
        console.error('[ProxmoxConnectionRepository]', err instanceof Error ? err.message : err);
        return { saved, connection: null };
      }
    }));
  }
}
