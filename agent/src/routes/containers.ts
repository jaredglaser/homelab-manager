import type Dockerode from 'dockerode';
import { inspectWithTimeout } from '../lib/agent-image';
import { routeErrorBody } from '../lib/error-body';
import type { AgentContainerControlResponse, AgentSelfRestartResponse } from '../types';
import { agentEnv } from '../env';

type DockerodeError = { statusCode?: number; message?: string };

function isAlreadyInState(err: DockerodeError): boolean {
  const msg = err.message?.toLowerCase() ?? '';
  return err.statusCode === 304 || msg.includes('already') || msg.includes('not running');
}

async function controlContainer(
  docker: Dockerode,
  containerId: string,
  action: 'start' | 'stop' | 'restart',
): Promise<Response> {
  try {
    const container = docker.getContainer(containerId);
    if (action === 'start') await container.start();
    else if (action === 'stop') await container.stop();
    else await container.restart();
    return Response.json({ status: 'success' } satisfies AgentContainerControlResponse);
  } catch (err) {
    const e = err as DockerodeError;
    if (e.statusCode === 404) {
      return Response.json(routeErrorBody('container_not_found', { container: containerId }), { status: 404 });
    }
    if (isAlreadyInState(e)) {
      return Response.json(routeErrorBody('container_state_unchanged', { detail: e.message }), { status: 409 });
    }
    console.error(`[containers] ${action} failed for ${containerId}:`, err);
    return Response.json(routeErrorBody('container_control_failed', { detail: e.message }), { status: 500 });
  }
}

export function handleContainerStart(docker: Dockerode, containerId: string, _request: Request): Promise<Response> {
  return controlContainer(docker, containerId, 'start');
}

export function handleContainerStop(docker: Dockerode, containerId: string, _request: Request): Promise<Response> {
  return controlContainer(docker, containerId, 'stop');
}

async function isOwnContainer(docker: Dockerode, containerId: string): Promise<boolean> {
  const ownName = agentEnv.AGENT_CONTAINER_NAME;
  if (containerId === ownName) return true;
  try {
    return (await inspectWithTimeout(docker, ownName)).Id === containerId;
  } catch (err) {
    if (err instanceof Error && 'statusCode' in err && err.statusCode === 404) return false;
    console.error(`[containers] Could not look up the agent's own container '${ownName}':`, err instanceof Error ? err.message : err);
    return false;
  }
}

export async function handleContainerRestart(docker: Dockerode, containerId: string, _request: Request): Promise<Response> {
  // Restarting our own container kills this process mid-response, so answer before the swap.
  if (await isOwnContainer(docker, containerId)) {
    void controlContainer(docker, containerId, 'restart').catch((err) => {
      console.error(`Self-restart of container '${containerId}' failed:`, err);
    });
    return Response.json({ started: true } satisfies AgentSelfRestartResponse, { status: 202 });
  }
  return await controlContainer(docker, containerId, 'restart');
}
