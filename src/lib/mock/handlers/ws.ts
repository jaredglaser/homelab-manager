import { ws } from 'msw/ws';

import {
  generateDockerInventorySnapshot,
  generateContainerLogBatch,
  generateContainerLogHistory,
  generateDockerSnapshot,
} from '@/lib/mock/generators/docker';
import { generateStackStatusSnapshot } from '@/lib/mock/generators/stacks';
import { loadDemoSettings } from '@/lib/mock/generators/settings';
import { isUserSettingsKey } from '@/lib/constants/settings-keys';
import { agentInventoryUpdates, settingsUpdates, stackStatusUpdates, userSettingsUpdates } from '@/lib/mock/live-updates';
import { generateZFSSnapshot } from '@/lib/mock/generators/zfs';
import { generateProxmoxSnapshot } from '@/lib/mock/generators/proxmox';
import { DOCKER_ENTITIES, PROXMOX_HOST } from '@/lib/mock/entities';
import type { ProxmoxCollectorStateView } from '@/types/proxmox';
import { PING_INTERVAL_MS } from '@/lib/mux/keepalive';
import { parseDeployProgressTopic, parseStatsTopic, type StatsTopicSource } from '@/lib/mux/protocol';
import { readOverride } from '@/lib/mock/handlers/server-functions';
import type { AgentInventoryEntry } from '@/lib/hosts/agent-inventory';

const LOG_INTERVAL_MS = 3000;
const STATS_INTERVAL_MS = 1000;

// Mock drop bursts: every STATS_DROP_EVERY_TICKS ticks a stats feed sheds
// STATS_DROP_COUNT snapshots and summarizes the loss in one dropped frame, so
// the UI gap path is exercisable in dev without a real slow consumer. Per-topic
// phase offsets keep the three feeds from shedding in lockstep.
export const STATS_DROP_EVERY_TICKS = 20;
export const STATS_DROP_COUNT = 2;
const STATS_DROP_PHASE: Record<StatsTopicSource, number> = {
  docker: 0,
  zfs: 7,
  proxmox: 13,
};

interface MuxCommand {
  type?: unknown;
  ref?: unknown;
  topics?: unknown;
}

function eventFrame(topic: string, kind: string, payload: unknown): string {
  return JSON.stringify({ type: 'event', topic, kind, payload });
}

function droppedFrame(topic: string, count: number): string {
  return JSON.stringify({ type: 'event', topic, kind: 'dropped', count });
}

const STATS_SNAPSHOTS: Record<StatsTopicSource, (time: Date) => unknown> = {
  docker: generateDockerSnapshot,
  zfs: generateZFSSnapshot,
  proxmox: generateProxmoxSnapshot,
};

/**
 * Pure per-tick plan for a mock stats feed: the wire frame for this tick, or
 * null when the tick's snapshot is shed as part of a drop burst. Deterministic
 * in (topic, tick) so tests can pin the drop schedule without running timers.
 * Snapshots follow the stats channel wire schemas (epoch-ms `time`, no revive).
 */
export function statsTickFrame(topic: string, tick: number, time: Date): string | null {
  const source = parseStatsTopic(topic);
  if (!source) return null;
  const slot = (tick + STATS_DROP_PHASE[source]) % STATS_DROP_EVERY_TICKS;
  const burstStart = tick - slot;
  // burstStart 0 is the suppressed tick-0 burst: charts open with a real point.
  if (burstStart > 0 && slot < STATS_DROP_COUNT) {
    return slot === 0 ? droppedFrame(topic, STATS_DROP_COUNT) : null;
  }
  return eventFrame(topic, 'data', STATS_SNAPSHOTS[source](time));
}

/**
 * Test hooks an e2e init script seeds before the page loads: `__mockProxmoxState` replaces the worker's
 * recorded connections, and a topic in `__mockMuxTopicErrors` answers with a retrying error frame.
 * While `__mockMuxDown` is true every socket is closed without an answer.
 * The mock sets `__mockMux` to the page's current socket, for frames and a lost connection in the middle of a test.
 */
interface MockMuxOverrides {
  __mockProxmoxState?: ProxmoxCollectorStateView[];
  __mockMuxTopicErrors?: string[];
  __mockMuxDown?: boolean;
  __mockMux?: { emit: (topic: string, kind: string, payload: unknown) => void; close: () => void };
}

function mockOverrides(): MockMuxOverrides {
  return globalThis as MockMuxOverrides;
}

export function mockProxmoxState(now: Date): ProxmoxCollectorStateView[] {
  return mockOverrides().__mockProxmoxState ?? [{
    connectionId: '1',
    host: PROXMOX_HOST,
    port: 8006,
    state: 'collecting',
    lastSuccessAt: now.getTime(),
    updatedAt: now.getTime(),
  }];
}

const mux = ws.link('*/api/mux');

export interface MuxMockClient {
  send(data: string): void;
  close?(): void;
  addEventListener(type: 'message' | 'close', listener: (event: { data?: unknown }) => void): void;
}

// Event payloads follow the channel wire schemas in src/lib/channels.
function demoSettingsWhere(keep: (key: string) => boolean): Record<string, string> {
  return Object.fromEntries(Object.entries(loadDemoSettings()).filter(([key]) => keep(key)));
}

export function createConnectionHandler({ client }: { client: MuxMockClient }): void {
  if (mockOverrides().__mockMuxDown) {
    client.close?.();
    return;
  }
  mockOverrides().__mockMux = {
    emit: (topic, kind, payload) => client.send(eventFrame(topic, kind, payload)),
    close: () => client.close?.(),
  };
  const topicCleanups = new Map<string, () => void>();
  const pingTimer = setInterval(() => client.send(JSON.stringify({ type: 'ping' })), PING_INTERVAL_MS);
  const stopTopic = (topic: string) => {
    const cleanup = topicCleanups.get(topic);
    if (cleanup !== undefined) {
      topicCleanups.delete(topic);
      cleanup();
    }
  };

  const startTopic = (topic: string) => {
    stopTopic(topic);
    if (mockOverrides().__mockMuxTopicErrors?.includes(topic)) {
      client.send(eventFrame(topic, 'error', { message: 'Mock stream failure', gone: false }));
      return;
    }
    if (topic === 'proxmox-state') {
      client.send(eventFrame(topic, 'data', { connections: mockProxmoxState(new Date()) }));
      return;
    }
    if (topic === 'inventory') {
      client.send(eventFrame(topic, 'data', { type: 'init', containers: generateDockerInventorySnapshot(new Date()) }));
      return;
    }
    if (topic === 'settings') {
      topicCleanups.set(topic, settingsUpdates.on((message) => {
        client.send(eventFrame(topic, 'data', message));
      }));
      client.send(eventFrame(topic, 'data', { type: 'init', settings: demoSettingsWhere((key) => !isUserSettingsKey(key)) }));
      return;
    }
    if (topic === 'user-settings') {
      topicCleanups.set(topic, userSettingsUpdates.on((message) => {
        client.send(eventFrame(topic, 'data', message));
      }));
      client.send(eventFrame(topic, 'data', { type: 'init', settings: demoSettingsWhere(isUserSettingsKey) }));
      return;
    }
    if (topic === 'agent-inventory') {
      topicCleanups.set(topic, agentInventoryUpdates.on((message) => {
        client.send(eventFrame(topic, 'data', message));
      }));
      const override = readOverride('listAgentsInventory');
      const load = override.hit
        ? Promise.resolve(override.value as AgentInventoryEntry[])
        : import('@/lib/mock/functions/hosts.functions').then(({ listAgentsInventory }) => listAgentsInventory());
      void load.then((entries) => {
        client.send(eventFrame(topic, 'data', { entries, sweptAt: new Date().toISOString() }));
      });
      return;
    }
    if (topic === 'stack-status') {
      topicCleanups.set(topic, stackStatusUpdates.on((message) => {
        client.send(eventFrame(topic, 'data', message));
      }));
      client.send(eventFrame(topic, 'data', generateStackStatusSnapshot(new Date())));
      return;
    }
    if (parseStatsTopic(topic) !== null) {
      // Deltas only, no snapshot on subscribe: the REST preload owns history
      // (AGENTS.md#ws-rows-after-cursor), so the first rows arrive on the first poll tick.
      let tick = 0;
      const feedTimer = setInterval(() => {
        const frame = statsTickFrame(topic, tick++, new Date());
        if (frame !== null) client.send(frame);
      }, STATS_INTERVAL_MS);
      topicCleanups.set(topic, () => clearInterval(feedTimer));
      return;
    }
    // A mock deploy ends at once, so only a test sends progress, through `__mockMux`.
    if (parseDeployProgressTopic(topic) !== null) return;
    if (!topic.startsWith('logs:')) {
      client.send(eventFrame(topic, 'error', { message: `Unsupported topic: ${topic}`, gone: true }));
      return;
    }
    const key = topic.slice('logs:'.length);
    const slash = key.indexOf('/');
    const host = key.slice(0, slash);
    const containerId = key.slice(slash + 1);
    const entity = DOCKER_ENTITIES.find(
      (e) => e.containerId === containerId && (!host || e.host === host),
    );
    const containerName = entity?.containerName ?? 'unknown';
    // Backlog first so the terminal is not empty on open, then signal completion
    // with the same named event the real agent emits before live tailing.
    client.send(eventFrame(topic, 'backlog_start', {}));
    const sendLines = ({ lines }: ReturnType<typeof generateContainerLogBatch>) => {
      for (const line of lines) client.send(eventFrame(topic, 'data', line));
    };
    sendLines(generateContainerLogHistory(containerName, new Date()));
    client.send(eventFrame(topic, 'backlog_done', {}));
    const feedTimer = setInterval(() => {
      sendLines(generateContainerLogBatch(containerName, new Date()));
    }, LOG_INTERVAL_MS);
    topicCleanups.set(topic, () => clearInterval(feedTimer));
  };

  client.addEventListener('message', (event) => {
    let command: MuxCommand;
    try {
      command = JSON.parse(String(event.data)) as MuxCommand;
    } catch {
      return;
    }
    if (command.type !== 'sub' && command.type !== 'unsub') return;
    const topics = Array.isArray(command.topics) ? command.topics.filter((t): t is string => typeof t === 'string') : [];
    const ref = typeof command.ref === 'number' ? command.ref : 0;
    for (const topic of topics) {
      if (command.type === 'sub') startTopic(topic);
      else stopTopic(topic);
    }
    client.send(JSON.stringify({ type: 'ack', ref, ok: true }));
  });

  client.addEventListener('close', () => {
    clearInterval(pingTimer);
    for (const topic of [...topicCleanups.keys()]) stopTopic(topic);
  });
}

function onConnection({ client }: Parameters<Parameters<typeof mux.addEventListener<'connection'>>[1]>[0]): void {
  createConnectionHandler({ client: client as unknown as MuxMockClient });
}

export const wsHandlers = [mux.addEventListener('connection', onConnection)];
