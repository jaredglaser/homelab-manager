import type { WaitingStack } from '@/lib/database/repositories/deploy-repository';
import type { DeployPipeline } from '@/lib/deploy/pipeline';
import { finishInterruptedPush } from '@/lib/git/stacks-repository';
import { retry } from '@/lib/utils/backoff';

/** Starts the deploys of a git push without waiting for them. */
export function startWaitingDeploys(stacks: WaitingStack[]): void {
  if (stacks.length > 0) void run((pipeline) => pipeline.startWaiting(stacks));
}

/** Deploys every push that still waits, after a restart or after the database was away during a push. */
export async function resumeWaitingDeploys(): Promise<void> {
  await run(async (pipeline) => {
    await finishInterruptedPush();
    await pipeline.resumeWaiting();
  });
}

async function run(start: (pipeline: DeployPipeline) => Promise<void>): Promise<void> {
  const attempt = async () => {
    const { createDeployPipeline } = await import('@/lib/deploy/pipeline-factory');
    await start((await createDeployPipeline()).pipeline);
  };
  await retry(attempt, {
    maxAttempts: Infinity,
    isRetryable: () => true,
    baseMs: 2_000,
    capMs: 30_000,
    onRetry: (err, _attempt, delayMs) => {
      console.error(`[Deploy] Waiting pushes cannot start yet, trying again in ${delayMs / 1000} seconds:`, err);
    },
  });
}
