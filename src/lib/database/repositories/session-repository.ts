import type { Pool } from 'pg';
import type { AuthUser, Role } from '@/lib/auth/types';
import { ROLE_VALUES } from '@/lib/auth/types';
import { queryWithTimeLimit } from '@/lib/database/query-time-limit';
import { parseRowEnum } from '@/lib/database/repositories/row-enum';

/** Sent by triggers when a session is deleted or gets another end time, and when a user's role changes. */
export const SESSION_NOTIFY_CHANNEL = 'session_change';

export interface CreateSessionInput {
  id: string;
  userId: number;
  encryptedOidc: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  expiresAt: Date;
}

export interface ActiveSession {
  /** Time left when the session was read, as the database measured it. */
  remainingMs: number;
  role: Role;
}

export interface SessionRow {
  id: string;
  userId: number;
  encryptedOidc: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  expiresAt: Date;
  createdAt: Date;
}

interface SessionQueryRow {
  id: string;
  user_id: number;
  encrypted_oidc: string | null;
  ip_address: string | null;
  user_agent: string | null;
  expires_at: Date;
  created_at: Date;
}

interface SessionWithUserQueryRow extends SessionQueryRow {
  remaining_ms: number;
  u_id: number;
  email: string;
  name: string | null;
  role: string;
}

interface ActiveSessionQueryRow {
  id: string;
  remaining_ms: number;
  role: string;
}

interface DeletedSessionQueryRow {
  encrypted_oidc: string | null;
}

interface SessionListQueryRow extends SessionQueryRow {
  user_name: string | null;
  user_email: string;
}

function rowToSession(row: SessionQueryRow): SessionRow {
  return {
    id: row.id,
    userId: row.user_id,
    encryptedOidc: row.encrypted_oidc,
    ipAddress: row.ip_address,
    userAgent: row.user_agent,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

export class SessionRepository {
  constructor(private readonly pool: Pool) {}

  async create(input: CreateSessionInput): Promise<void> {
    await this.pool.query(
      `INSERT INTO sessions (id, user_id, encrypted_oidc, ip_address, user_agent, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [input.id, input.userId, input.encryptedOidc, input.ipAddress, input.userAgent, input.expiresAt]
    );
  }

  async findById(hashedId: string): Promise<{ session: SessionRow; remainingMs: number; user: AuthUser } | null> {
    const result = await this.pool.query<SessionWithUserQueryRow>(
      `SELECT s.id, s.user_id, s.encrypted_oidc, s.ip_address, s.user_agent, s.expires_at, s.created_at,
              (EXTRACT(EPOCH FROM s.expires_at - now()) * 1000)::float8 AS remaining_ms,
              u.id as u_id, u.email, u.name, u.role
       FROM sessions s
       JOIN users u ON s.user_id = u.id
       WHERE s.id = $1 AND s.expires_at > now()`,
      [hashedId]
    );
    if (result.rows.length === 0) return null;
    const row = result.rows[0];
    return {
      session: rowToSession(row),
      remainingMs: row.remaining_ms,
      user: {
        id: row.u_id,
        email: row.email,
        name: row.name,
        role: parseRowEnum('users.role', row.role, ROLE_VALUES),
      },
    };
  }

  /** Returns a map from session id to session. It leaves out every id whose session has ended. */
  async findActive(hashedIds: string[]): Promise<Map<string, ActiveSession>> {
    const rows = await queryWithTimeLimit(this.pool, async (client) => (await client.query<ActiveSessionQueryRow>(
      `SELECT s.id, (EXTRACT(EPOCH FROM s.expires_at - now()) * 1000)::float8 AS remaining_ms, u.role
       FROM sessions s
       JOIN users u ON s.user_id = u.id
       WHERE s.id = ANY($1) AND s.expires_at > now()`,
      [hashedIds]
    )).rows);
    return new Map(rows.map((row) => [
      row.id,
      { remainingMs: row.remaining_ms, role: parseRowEnum('users.role', row.role, ROLE_VALUES) },
    ]));
  }

  async findByUserId(userId: number): Promise<SessionRow[]> {
    const result = await this.pool.query<SessionQueryRow>(
      'SELECT * FROM sessions WHERE user_id = $1 ORDER BY created_at DESC',
      [userId]
    );
    return result.rows.map(rowToSession);
  }

  /** Returns the deleted session's encrypted OIDC tokens, or null if it had none or did not exist. */
  async deleteById(id: string): Promise<string | null> {
    const rows = await queryWithTimeLimit(this.pool, async (client) => (await client.query<DeletedSessionQueryRow>(
      'DELETE FROM sessions WHERE id = $1 RETURNING encrypted_oidc',
      [id]
    )).rows);
    return rows.at(0)?.encrypted_oidc ?? null;
  }

  async deleteByIds(ids: string[]): Promise<void> {
    await queryWithTimeLimit(this.pool, async (client) => {
      await client.query('DELETE FROM sessions WHERE id = ANY($1)', [ids]);
    });
  }

  async deleteByUserId(userId: number): Promise<void> {
    await this.pool.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
  }

  async findAllWithUser(): Promise<(SessionRow & { userName: string | null; userEmail: string })[]> {
    const result = await this.pool.query<SessionListQueryRow>(
      `SELECT s.id, s.user_id, s.encrypted_oidc, s.ip_address, s.user_agent, s.expires_at, s.created_at,
              u.name AS user_name, u.email AS user_email
       FROM sessions s
       JOIN users u ON s.user_id = u.id
       WHERE s.expires_at > now()
       ORDER BY s.created_at DESC`
    );
    return result.rows.map(row => ({
      ...rowToSession(row),
      userName: row.user_name,
      userEmail: row.user_email,
    }));
  }

  async deleteExpired(): Promise<void> {
    await this.pool.query('DELETE FROM sessions WHERE expires_at <= now()');
  }
}
