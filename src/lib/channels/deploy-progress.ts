import { z } from 'zod';
import { zComposeContainerProgress, zComposeImageProgress, zComposePhase } from '@homelab-manager/agent/types/protocol';
import { deployProgressTopic } from '@/lib/mux/protocol';
import type { MuxChannel } from '@/lib/mux/use-mux-channel';

const zDeployProgress = z.object({
  phase: zComposePhase.nullable(),
  /** Time since the deploy started. */
  elapsedMs: z.number().nonnegative(),
  /** The agent is too old to report its progress, so there are only `lines`, or nothing before 0.4.0. */
  agentOutdated: z.boolean(),
  images: z.array(zComposeImageProgress),
  containers: z.array(zComposeContainerProgress),
  /** The newest output, empty once the agent reports its progress. */
  lines: z.array(z.string()),
});
export type DeployProgress = z.infer<typeof zDeployProgress>;

/** Every message is complete, so the newest one is enough. */
export function deployProgressChannel(deployId: number): MuxChannel<typeof zDeployProgress> {
  return { topic: deployProgressTopic(deployId), schema: zDeployProgress };
}
