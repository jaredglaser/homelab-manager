/**
 * Wire-protocol types shared by the agent and the web app.
 * The agent emits these over the `/containers/events` SSE stream;
 * the web side consumes them via the `@homelab-manager/agent` path alias.
 *
 * Schemas and types live together: types are inferred via `z.infer<...>` so a
 * change to a schema cannot drift from its type.
 *
 * Discriminated union note: both `InventorySnapshotContainer` (from `init`)
 * and `InventoryUpdateContainer` (from `upsert`) carry the full `labels` map.
 * `zInventoryUpdateContainer` is an alias for `zInventorySnapshotContainer` —
 * the agent enriches every Docker event with a full inspect() call so labels
 * are always available at the agent→worker streaming layer.
 */

import { z } from 'zod';

export const zContainerState = z.enum([
  'running',
  'exited',
  'paused',
  'restarting',
  'created',
  'dead',
  'removing',
  'unknown',
]);
export type ContainerState = z.infer<typeof zContainerState>;

export const zContainerPort = z.object({
  containerPort: z.number(),
  protocol: z.string(),
  hostIp: z.string().nullable(),
  hostPort: z.number().nullable(),
});
export type ContainerPort = z.infer<typeof zContainerPort>;

export const zContainerMount = z.object({
  type: z.string(),
  source: z.string(),
  destination: z.string(),
  rw: z.boolean(),
});
export type ContainerMount = z.infer<typeof zContainerMount>;

export const NOT_FROM_REGISTRY = '';

/** Why a stack that needs an image build is refused. The manager shows it to the user as it is, so it has to fit in one toast. */
export const IMAGE_BUILD_REFUSED =
  "Homelab Manager can't build images. Build the image on the host yourself and use image: instead of build: in the compose file. If you'd like this feature, open an issue on GitHub.";

/**
 * Snapshot shape: emitted only on `op: 'init'`, sourced from `listContainers`
 * + inspect(). Labels are populated with real values.
 */
export const zInventorySnapshotContainer = z.object({
  id: z.string(),
  name: z.string(),
  image: z.string(),
  /**
   * Manifest digest the image was pulled by, `NOT_FROM_REGISTRY` when it never came from a registry under the name the container uses, null when its origin is unknown.
   * `NOT_FROM_REGISTRY` is empty, so a manager that has no name for it still treats the field as carrying no digest, every test of it there being falsy. Defaulted so an old agent streaming to a new worker still validates.
   */
  imageDigest: z.string().nullable().default(null),
  state: zContainerState,
  labels: z.record(z.string(), z.string()),
  /** ISO timestamp; null when the container has not yet started. */
  startedAt: z.string().nullable(),
  /** ISO timestamp; null when the container is still running. */
  finishedAt: z.string().nullable(),
  /** Only meaningful when state is 'exited' or 'dead'. */
  exitCode: z.number().nullable(),
  ports: z.array(zContainerPort).default([]),
  mounts: z.array(zContainerMount).default([]),
});
export type InventorySnapshotContainer = z.infer<typeof zInventorySnapshotContainer>;

/**
 * Update shape: emitted on `op: 'upsert'`. Includes labels because the agent
 * augments each Docker event with a full inspect(), which has the label map.
 * The downstream NOTIFY omits labels (8 kB cap), but that path uses the
 * generated `compose_project` column derived from labels in the DB row, so
 * labels only need to be correct at the time of the DB insert.
 */
export const zInventoryUpdateContainer = zInventorySnapshotContainer;
export type InventoryUpdateContainer = z.infer<typeof zInventoryUpdateContainer>;

export const zAgentContainerEvent = z.discriminatedUnion('op', [
  z.object({ op: z.literal('init'), containers: z.array(zInventorySnapshotContainer) }),
  z.object({ op: z.literal('upsert'), container: zInventoryUpdateContainer }),
  z.object({ op: z.literal('destroy'), containerId: z.string() }),
]);
export type AgentContainerEvent = z.infer<typeof zAgentContainerEvent>;

/** The text frame an exec session sends once it knows which shell it started. */
export const zAgentExecShellFrame = z.object({ type: z.literal('shell'), name: z.string() });
export type AgentExecShellFrame = z.infer<typeof zAgentExecShellFrame>;

const zText = z.string().refine((text) => !text.includes('\0'), 'Contains a NUL character');
/** Not `z.int()`, which stops at 2^53: cgroup v1 reports "no memory limit" as a number just under 2^63. */
const zByteCount = z.number().refine((bytes) => Number.isInteger(bytes) && bytes >= 0 && bytes < 2 ** 63, 'Not a byte count');

/** A default `data:` frame of GET /stats/stream. Entries are inserted in batches, so one value the database refuses would lose the whole batch. */
export const zAgentStatsEvent = z.object({
  containerId: zText,
  containerName: zText,
  image: zText,
  cpuPercent: z.number(),
  memoryUsage: zByteCount,
  memoryLimit: zByteCount,
  memoryPercent: z.number(),
  networkRxBytesPerSec: z.number(),
  networkTxBytesPerSec: z.number(),
  blockReadBytesPerSec: z.number(),
  blockWriteBytesPerSec: z.number(),
  timestamp: z.iso.datetime({ offset: true }),
});
export type AgentStatsEvent = z.infer<typeof zAgentStatsEvent>;

export const zAgentLogLine = z.object({ stream: z.enum(['stdout', 'stderr']), text: z.string() });
export type AgentLogLine = z.infer<typeof zAgentLogLine>;

/** `gone` means that opening the stream again cannot work, which includes logs that are refused every time. */
export const zLogErrorFrame = z.object({
  error: z.string(),
  gone: z.literal(true).optional(),
});
export type LogErrorFrame = z.infer<typeof zLogErrorFrame>;

export const zComposeAction = z.enum(['deploy', 'update', 'teardown', 'restart', 'start', 'stop']);
export type ComposeAction = z.infer<typeof zComposeAction>;

export const zComposePhase = z.enum(['prepare', 'pull', 'up', 'down', 'restart', 'start', 'stop']);
export type ComposePhase = z.infer<typeof zComposePhase>;

/** The largest SSE frame the manager will accept from the agent, framing included. */
export const COMPOSE_MAX_FRAME_BYTES = 64 * 1024;

const zSeq = z.number().int().positive();
const zCount = z.number().int().nonnegative();

export const zComposeStartFrame = z.object({
  v: z.literal(1),
  runId: z.string(),
  action: zComposeAction,
  stack: z.string(),
  /** Set by an agent that sends `progress` frames. */
  progress: z.literal(true).optional(),
});
export type ComposeStartFrame = z.infer<typeof zComposeStartFrame>;

export const zComposePhaseFrame = z.object({
  seq: zSeq,
  phase: zComposePhase,
  timeoutMs: zCount.optional(),
});
export type ComposePhaseFrame = z.infer<typeof zComposePhaseFrame>;

export const zComposeLineFrame = z.object({
  seq: zSeq,
  stream: z.enum(['stdout', 'stderr']),
  text: z.string(),
  truncated: z.literal(true).optional(),
});
export type ComposeLineFrame = z.infer<typeof zComposeLineFrame>;

/** Why a run can't be cancelled at this moment. `must_finish` means that a container that runs once, such as a migration, has to finish first. */
export const zCancelBlock = z.enum(['starting', 'replacing', 'must_finish']);
export type CancelBlock = z.infer<typeof zCancelBlock>;

/** Sent each time it changes whether the run can be cancelled. An agent that can't cancel, or a run that can't be, sends none. */
export const zComposeCancelFrame = z.object({
  seq: zSeq,
  state: z.enum(['possible', ...zCancelBlock.options]),
});
export type ComposeCancelFrame = z.infer<typeof zComposeCancelFrame>;

/** Durations instead of times, because the clocks of the host, the manager and the browser can differ. */
const zDurationMs = z.number().nonnegative();

export const zComposeImageProgress = z.object({
  name: z.string(),
  /** `hidden` means that Docker works on the image and names no layer, which for a repeated download can last to its end. */
  state: z.enum(['hidden', 'waiting', 'downloading', 'unpacking', 'downloaded', 'failed']),
  bytes: z.number().nonnegative(),
  /** Null while Docker has not named the size of every layer. */
  totalBytes: z.number().nonnegative().nullable(),
  /** The part that is downloaded, from 0 to 1. An estimate while `totalBytes` is null. */
  fraction: z.number().min(0).max(1),
  /** Time since this image last got any further. */
  stillMs: zDurationMs,
});
export type ComposeImageProgress = z.infer<typeof zComposeImageProgress>;

export const zComposeContainerProgress = z.object({
  /** The service, or the name of the container when its service has several. */
  name: z.string(),
  state: z.enum([
    'not_started',
    'replacing',
    'starting',
    'waiting_healthy',
    'waiting_finished',
    'started',
    'running',
    'healthy',
    'finished',
    'removing',
    'removed',
    'failed',
  ]),
  /** Time in this state. */
  sinceMs: zDurationMs,
});
export type ComposeContainerProgress = z.infer<typeof zComposeContainerProgress>;

/** Everything the run has done so far, so the newest frame is enough to show it. */
export const zComposeProgressFrame = z.object({
  seq: zSeq,
  images: z.array(zComposeImageProgress),
  containers: z.array(zComposeContainerProgress),
});
export type ComposeProgressFrame = z.infer<typeof zComposeProgressFrame>;

/** `code` stays a plain string so a code the manager does not know still parses. Narrow it with `isAgentRouteFailureCode`. */
export const zComposeResultFrame = z.object({
  seq: zSeq,
  status: z.enum(['success', 'failed', 'cancelled']),
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  timeoutMs: zCount.optional(),
  failedPhase: zComposePhase.optional(),
  code: z.string().optional(),
  detail: z.string().optional(),
  /** The service whose health check a cancelled run was waiting for. Missing when the run was cancelled before it touched any container. */
  waitedFor: z.string().optional(),
  /** Lines dropped by the caps only. Output lost because a pipe never closed is not counted here, see `outputIncomplete`. */
  droppedLines: zCount,
  /** UTF-8 bytes of line text not delivered: whole dropped lines plus the overflow cut off lines over 4096 characters. Caps only, like `droppedLines`. */
  droppedBytes: zCount,
  /** The runner stopped waiting on a pipe that never closed, so some output may be missing without being counted in `droppedLines`. */
  outputIncomplete: z.literal(true).optional(),
  tail: z
    .array(z.object({ stream: z.enum(['stdout', 'stderr']), text: z.string(), truncated: z.literal(true).optional() }))
    .max(100)
    .optional(),
});
export type ComposeResultFrame = z.infer<typeof zComposeResultFrame>;

/** SSE event name to payload schema for POST /stacks/{deploy,update,teardown,restart,start,stop} with `Accept: text/event-stream`. */
export const zComposeFrames = {
  start: zComposeStartFrame,
  phase: zComposePhaseFrame,
  line: zComposeLineFrame,
  cancel: zComposeCancelFrame,
  progress: zComposeProgressFrame,
  result: zComposeResultFrame,
} as const;

export type ComposeFrameEvent =
  | { event: 'phase'; data: ComposePhaseFrame }
  | { event: 'line'; data: ComposeLineFrame }
  | { event: 'cancel'; data: ComposeCancelFrame }
  | { event: 'progress'; data: ComposeProgressFrame }
  | { event: 'result'; data: ComposeResultFrame };
