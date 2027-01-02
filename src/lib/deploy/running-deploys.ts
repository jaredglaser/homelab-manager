import type { ComposeCancelFrame } from '@homelab-manager/agent/types/protocol';
import type { ComposeRunEvent } from '@/lib/clients/agent-compose-stream';

export type CancelState = ComposeCancelFrame['state'] | 'cancelling';

interface RunningDeploy {
  runId?: string;
  cancelState?: CancelState;
}

/** The deploys that this process follows on an agent, by the id of their record. */
export class RunningDeploys {
  private readonly deploys = new Map<number, RunningDeploy>();

  /** Returns whether the cancel state changed. */
  follow(deployId: number, { event, data }: ComposeRunEvent): boolean {
    const deploy = this.deploys.get(deployId) ?? {};
    this.deploys.set(deployId, deploy);
    if (event === 'start') {
      deploy.runId = data.runId;
      return false;
    }
    if (event !== 'cancel' || deploy.cancelState === 'cancelling' || deploy.cancelState === data.state) return false;
    deploy.cancelState = data.state;
    return true;
  }

  get(deployId: number): Readonly<RunningDeploy> | undefined {
    return this.deploys.get(deployId);
  }

  markCancelling(deployId: number): void {
    const deploy = this.deploys.get(deployId);
    if (deploy) deploy.cancelState = 'cancelling';
  }

  end(deployId: number): void {
    this.deploys.delete(deployId);
  }
}

export const runningDeploys = new RunningDeploys();
