export const ROLE_VALUES = ['admin', 'operator', 'viewer'] as const;
export type Role = (typeof ROLE_VALUES)[number];

export interface AuthUser {
  id: number;
  email: string;
  name: string | null;
  role: Role;
}

/** The session behind a signed-in request. */
export interface SessionRef {
  id: string;
  /** Time left when the session was read. The database computes it, because the clocks of the database and the web server can differ. */
  remainingMs: number;
}

export interface AuthenticatedSession {
  user: AuthUser;
  /** Null when sign-in is turned off, because no session exists then. */
  session: SessionRef | null;
}

export interface OidcTokens {
  accessToken: string;
  refreshToken: string | null;
  idToken: string;
}

export type RoleMappingConfig = Record<Role, string>;

export interface AuthConfig {
  issuerUrl: string;
  clientId: string;
  redirectUri: string;
  sessionTtlHours: number;
  roleMapping: RoleMappingConfig;
}

/** Synthetic admin user injected when auth is disabled */
export const SYNTHETIC_ADMIN: AuthUser = {
  id: 0,
  email: 'admin@local',
  name: 'Admin',
  role: 'admin',
};
