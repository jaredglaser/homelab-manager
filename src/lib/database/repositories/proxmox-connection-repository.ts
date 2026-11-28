import type { Pool } from 'pg';
import type { MasterKeyring } from '@/lib/crypto/master-key';
import { decryptValue, encryptValue } from '@/lib/crypto/encrypted-value';
import type { ProxmoxConnection } from '@/lib/config/proxmox-config';
import type { ProxmoxConnectionSummary } from '@/types/proxmox';

export const PROXMOX_CONNECTIONS_NOTIFY_CHANNEL = 'proxmox_connections_change';

export interface ProxmoxConnectionInput {
  name: string;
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

interface UpdatedConnectionRow extends ConnectionRow {
  previous_address: string;
  previous_port: number;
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
        [input.name, input.address, input.port, input.tokenId, secretJwe, input.allowSelfSignedCerts],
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
   * The check is part of the UPDATE, so an edit from another tab cannot slip in between.
   */
  async update(id: number, input: ProxmoxConnectionInput, tokenSecret: string | null): Promise<ProxmoxConnectionUpdate> {
    const secretJwe = tokenSecret === null ? null : await encryptValue(tokenSecret, this.keyring);
    const client = await this.pool.connect();
    let outcome: ProxmoxConnectionUpdate;
    try {
      await client.query('BEGIN');
      const result = await client.query<UpdatedConnectionRow>(
        `UPDATE proxmox_connections c
            SET name = $2, address = $3, port = $4, token_id = $5,
                token_secret_jwe = COALESCE($6, c.token_secret_jwe),
                allow_self_signed = $7, updated_at = now()
           FROM (SELECT id, address, port FROM proxmox_connections WHERE id = $1) previous
          WHERE c.id = previous.id
            AND ($6::text IS NOT NULL OR (c.address = $3 AND c.port = $4 AND c.token_id = $5))
          RETURNING c.id, c.name, c.address, c.port, c.token_id, c.allow_self_signed,
                    previous.address AS previous_address, previous.port AS previous_port`,
        [id, input.name, input.address, input.port, input.tokenId, secretJwe, input.allowSelfSignedCerts],
      );
      const row = result.rows.at(0);
      if (row) {
        // In the same transaction, so a state the worker records for the new address between the two is never wiped.
        if (row.previous_address !== row.address || row.previous_port !== row.port) {
          await client.query('DELETE FROM proxmox_collector_state WHERE connection_id = $1', [String(id)]);
        }
        outcome = { status: 'updated', connection: toSummary(row) };
      } else if (secretJwe !== null) {
        outcome = { status: 'not_found' };
      } else {
        const exists = await client.query<{ id: number }>('SELECT id FROM proxmox_connections WHERE id = $1', [id]);
        outcome = exists.rows.length === 0 ? { status: 'not_found' } : { status: 'secret_required' };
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
    const result = await this.pool.query<ConnectionRow>(
      'DELETE FROM proxmox_connections WHERE id = $1 RETURNING id, name, address, port, token_id, allow_self_signed',
      [id],
    );
    const row = result.rows.at(0);
    if (!row) return null;
    await this.pool.query('DELETE FROM proxmox_collector_state WHERE connection_id = $1', [String(id)]);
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
