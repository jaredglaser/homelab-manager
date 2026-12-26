import { z } from 'zod';
import { serverEnv } from '@/lib/config/env';

const WorkerConfigSchema = z.object({
  docker: z.object({
    enabled: z.boolean(),
  }),
  collection: z.object({
    interval: z.number().int().min(100).max(60000),
  }),
  agents: z.object({
    /** Allow collecting from agents over plain http:// (development only). */
    allowInsecurePlaintext: z.boolean(),
  }),
});

export type WorkerConfig = z.infer<typeof WorkerConfigSchema>;

/**
 * Load and validate worker configuration from environment variables.
 *
 * @returns The validated worker configuration.
 * @throws {z.ZodError} If the configuration is invalid according to the schema.
 */
export function loadWorkerConfig(): WorkerConfig {
  const config = {
    docker: {
      enabled: serverEnv.WORKER_DOCKER_ENABLED,
    },
    collection: {
      interval: serverEnv.WORKER_COLLECTION_INTERVAL_MS,
    },
    agents: {
      allowInsecurePlaintext: serverEnv.WORKER_ALLOW_INSECURE_AGENTS,
    },
  };

  return WorkerConfigSchema.parse(config);
}
