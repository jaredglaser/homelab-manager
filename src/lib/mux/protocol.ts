/**
 * Wire contract for /api/mux: every well-formed command frame gets exactly
 * one ack; unparseable text is dropped without a reply. MAX_SESSION_TOPICS
 * is a circuit breaker against runaway clients: a subscribe batch that
 * would exceed it is rejected whole (code TOPIC_LIMIT_ERROR_CODE) while
 * existing subscriptions keep running.
 */
export const INVENTORY_TOPIC = 'inventory';
export const SETTINGS_TOPIC = 'settings';
export const USER_SETTINGS_TOPIC = 'user-settings';
export const STACK_STATUS_TOPIC = 'stack-status';
export const AGENT_INVENTORY_TOPIC = 'agent-inventory';
export const IMAGE_UPDATES_TOPIC = 'image-updates';
export const PROXMOX_STATE_TOPIC = 'proxmox-state';

export const MAX_SESSION_TOPICS = 250;
export const MAX_SUB_BATCH = 30;
export const MAX_UNSUB_BATCH = 50;
export const TOPIC_LIMIT_ERROR_CODE = 'topic_limit';

const HOST_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const CONTAINER_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const LOGS_TOPIC_PREFIX = 'logs:';
const STATS_TOPIC_PREFIX = 'stats:';
const DEPLOY_PROGRESS_TOPIC_PREFIX = 'deploy-progress:';
const DEPLOY_ID_PATTERN = /^[1-9]\d{0,9}$/;
const STATS_SOURCES = ['docker', 'zfs', 'proxmox'] as const;

export type StatsTopicSource = (typeof STATS_SOURCES)[number];

/** `stream_end` means that the server sends nothing more for the topic until it is subscribed again. */
export type MuxEventKind = 'data' | 'backlog_start' | 'backlog_done' | 'stream_end' | 'error' | 'dropped';

export type MuxTopicClass = 'control' | 'bulk';

export interface MuxTopicSpec {
  class: MuxTopicClass;
}

export interface MuxCommandFrame {
  type: 'sub' | 'unsub';
  ref: number;
  topics: string[];
}

export interface MuxAckFrame {
  type: 'ack';
  ref: number;
  ok: boolean;
  error?: string;
  code?: string;
}

export interface MuxEventFrame {
  type: 'event';
  topic: string;
  kind: Exclude<MuxEventKind, 'dropped'>;
  payload: unknown;
}

export interface MuxDroppedFrame {
  type: 'event';
  topic: string;
  kind: 'dropped';
  count: number;
}

export type MuxTopicFrame = MuxEventFrame | MuxDroppedFrame;

export type MuxFrameBody = Omit<MuxEventFrame, 'type'> | Omit<MuxDroppedFrame, 'type'>;

export interface MuxPingFrame {
  type: 'ping';
}

export type MuxServerFrame = MuxAckFrame | MuxTopicFrame | MuxPingFrame;

export function logsTopic(host: string, containerId: string): string {
  return `${LOGS_TOPIC_PREFIX}${host}/${containerId}`;
}

export function parseLogsTopic(topic: string): { host: string; containerId: string } | null {
  if (!topic.startsWith(LOGS_TOPIC_PREFIX)) return null;
  const key = topic.slice(LOGS_TOPIC_PREFIX.length);
  const slash = key.indexOf('/');
  if (slash <= 0 || slash === key.length - 1) return null;
  const host = key.slice(0, slash);
  const containerId = key.slice(slash + 1);
  if (!HOST_PATTERN.test(host) || !CONTAINER_ID_PATTERN.test(containerId)) return null;
  return { host, containerId };
}

export function deployProgressTopic(deployId: number): string {
  return `${DEPLOY_PROGRESS_TOPIC_PREFIX}${deployId}`;
}

export function parseDeployProgressTopic(topic: string): number | null {
  if (!topic.startsWith(DEPLOY_PROGRESS_TOPIC_PREFIX)) return null;
  const id = topic.slice(DEPLOY_PROGRESS_TOPIC_PREFIX.length);
  return DEPLOY_ID_PATTERN.test(id) ? Number(id) : null;
}

export function statsTopic(source: StatsTopicSource): string {
  return `${STATS_TOPIC_PREFIX}${source}`;
}

export function parseStatsTopic(topic: string): StatsTopicSource | null {
  if (!topic.startsWith(STATS_TOPIC_PREFIX)) return null;
  const source = topic.slice(STATS_TOPIC_PREFIX.length);
  return (STATS_SOURCES as readonly string[]).includes(source) ? (source as StatsTopicSource) : null;
}

const TOPIC_REGISTRY = new Map<string, MuxTopicSpec>([
  [INVENTORY_TOPIC, { class: 'control' }],
  [AGENT_INVENTORY_TOPIC, { class: 'control' }],
  [IMAGE_UPDATES_TOPIC, { class: 'control' }],
  [PROXMOX_STATE_TOPIC, { class: 'control' }],
  [statsTopic('docker'), { class: 'bulk' }],
  [statsTopic('zfs'), { class: 'bulk' }],
  [statsTopic('proxmox'), { class: 'bulk' }],
]);

export function lookupTopicSpec(topic: string): MuxTopicSpec | null {
  const spec = TOPIC_REGISTRY.get(topic);
  if (spec) return spec;
  // Control, because every message replaces the one before.
  if (parseDeployProgressTopic(topic) !== null) return { class: 'control' };
  return parseLogsTopic(topic) !== null ? { class: 'bulk' } : null;
}

export function isValidTopic(topic: unknown): topic is string {
  if (typeof topic !== 'string') return false;
  return (
    topic === SETTINGS_TOPIC ||
    topic === USER_SETTINGS_TOPIC ||
    topic === STACK_STATUS_TOPIC ||
    topic === AGENT_INVENTORY_TOPIC ||
    topic === PROXMOX_STATE_TOPIC ||
    lookupTopicSpec(topic) !== null
  );
}

export function parseCommandFrame(raw: unknown): MuxCommandFrame | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const frame = raw as Record<string, unknown>;
  if (frame.type !== 'sub' && frame.type !== 'unsub') return null;
  if (typeof frame.ref !== 'number' || !Number.isInteger(frame.ref) || frame.ref < 0) return null;
  const { topics } = frame;
  if (!Array.isArray(topics) || topics.length === 0) return null;
  const max = frame.type === 'sub' ? MAX_SUB_BATCH : MAX_UNSUB_BATCH;
  if (topics.length > max) return null;
  if (!topics.every(isValidTopic)) return null;
  return { type: frame.type, ref: frame.ref, topics: topics as string[] };
}
