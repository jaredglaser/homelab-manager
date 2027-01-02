import { throttle } from '@homelab-manager/agent/lib/throttle';
import type { ComposePhase, ComposeProgressFrame } from '@homelab-manager/agent/types/protocol';
import type { DeployProgress } from '@/lib/channels/deploy-progress';
import type { ComposeRunEvent } from '@/lib/clients/agent-compose-stream';
import { sanitizeComposeLine } from '@/lib/deploy/bounded-log-buffer';

export const SEND_EVERY_MS = 500;
export const SHOWN_LINES = 50;
/** An agent that streams answers at once. One older than 0.4.0 answers only when the run has ended. */
export const SILENT_AGENT_MS = 15_000;

type Listener = (progress: DeployProgress) => void;

export interface LiveDeploy {
  /** Call it right before the agent gets the deploy. */
  askAgent(): void;
  onEvent(event: ComposeRunEvent): void;
  end(): void;
}

/** Compose prints a new line for every few bytes of a layer, so only the newest line of each layer, image and container is kept. */
function addLine(lines: string[], line: string): void {
  const subject = /^(?:[0-9a-f]{12}|(?:Image|Container|Network|Volume) \S+) /.exec(line)?.[0];
  const previous = subject === undefined ? -1 : lines.findIndex((other) => other.startsWith(subject));
  if (previous === -1) lines.push(line);
  else lines[previous] = line;
  if (lines.length > SHOWN_LINES) lines.shift();
}

class Run implements LiveDeploy {
  private readonly startedAt = Date.now();
  private phase: ComposePhase | null = null;
  private agentOutdated = false;
  private progress: { frame: ComposeProgressFrame; receivedAt: number } | undefined;
  private readonly lines: string[] = [];
  private readonly changed: ReturnType<typeof throttle>;
  private silence: ReturnType<typeof setTimeout> | undefined;

  constructor(send: (progress: DeployProgress) => void, private readonly onEnd: () => void) {
    this.changed = throttle(() => send(this.snapshot()), SEND_EVERY_MS);
  }

  askAgent(): void {
    this.silence = setTimeout(() => {
      this.agentOutdated = true;
      this.changed();
    }, SILENT_AGENT_MS);
  }

  onEvent({ event, data }: ComposeRunEvent): void {
    if (event === 'start') {
      clearTimeout(this.silence);
      this.agentOutdated = data.progress !== true;
    } else if (event === 'phase') {
      this.phase = data.phase;
    } else if (event === 'line') {
      addLine(this.lines, sanitizeComposeLine(data.text).trim());
      if (this.progress) return;
    } else if (event === 'cancel') {
      return;
    } else {
      this.progress = { frame: data, receivedAt: Date.now() };
    }
    this.changed();
  }

  snapshot(): DeployProgress {
    const now = Date.now();
    const age = this.progress ? now - this.progress.receivedAt : 0;
    return {
      phase: this.phase,
      elapsedMs: now - this.startedAt,
      agentOutdated: this.agentOutdated,
      images: (this.progress?.frame.images ?? []).map((image) => ({ ...image, stillMs: image.stillMs + age })),
      containers: (this.progress?.frame.containers ?? []).map((container) => ({ ...container, sinceMs: container.sinceMs + age })),
      lines: this.progress ? [] : [...this.lines],
    };
  }

  end(): void {
    clearTimeout(this.silence);
    this.changed.cancel();
    this.onEnd();
  }
}

/** What the running deploys of this web server are doing. It is not stored, because the agent is the one who knows. */
export class LiveDeploys {
  private readonly runs = new Map<number, Run>();
  private readonly listeners = new Map<number, Set<Listener>>();

  start(deployId: number): LiveDeploy {
    const run = new Run(
      (progress) => this.send(deployId, progress),
      () => { if (this.runs.get(deployId) === run) this.runs.delete(deployId); },
    );
    this.runs.set(deployId, run);
    return run;
  }

  /** Sends what is known right away. A deploy that starts later is followed too. */
  subscribe(listener: Listener, deployId: number): () => void {
    const listeners = this.listeners.get(deployId) ?? new Set();
    listeners.add(listener);
    this.listeners.set(deployId, listeners);
    const run = this.runs.get(deployId);
    if (run) listener(run.snapshot());
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(deployId);
    };
  }

  private send(deployId: number, progress: DeployProgress): void {
    for (const listener of [...(this.listeners.get(deployId) ?? [])]) {
      try {
        listener(progress);
      } catch (err) {
        console.error(`[LiveDeploys] A listener of deploy ${deployId} failed:`, err);
      }
    }
  }
}

declare global {
  // Global, because the build puts this module into two bundles of the web server: one runs the deploys, the other one the WebSocket.
  var liveDeploys: LiveDeploys | undefined;
}

export const liveDeploys = (globalThis.liveDeploys ??= new LiveDeploys());
