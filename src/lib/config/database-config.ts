import '@tanstack/react-start/server-only';
import { z } from 'zod';
import type { DatabaseConfig } from '../clients/database-client';
import { serverEnv } from '@/lib/config/env';

const DatabaseConfigSchema = z.object({
  host: z.string(),
  port: z.number().int().positive(),
  database: z.string(),
  user: z.string(),
  password: z.string(),
  ssl: z.boolean(),
  sslRejectUnauthorized: z.boolean(),
  // The listeners hold one connection all the time, so a pool of 1 would leave none for queries.
  max: z.number().int().min(1).max(100).transform((size) => Math.max(size, 2)),
});

/**
 * Load database configuration from environment variables
 * Validates all required fields and provides sensible defaults
 *
 * @returns Validated database configuration
 * @throws {z.ZodError} If configuration is invalid
 */
export function loadDatabaseConfig(): DatabaseConfig {
  const config = {
    host: serverEnv.POSTGRES_HOST,
    port: serverEnv.POSTGRES_PORT,
    database: serverEnv.POSTGRES_DB,
    user: serverEnv.POSTGRES_USER,
    password: serverEnv.POSTGRES_PASSWORD,
    ssl: serverEnv.POSTGRES_SSL,
    sslRejectUnauthorized: serverEnv.POSTGRES_SSL_REJECT_UNAUTHORIZED,
    max: serverEnv.POSTGRES_POOL_SIZE,
  };

  return DatabaseConfigSchema.parse(config);
}
