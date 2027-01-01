import type { ReactElement, ReactNode } from 'react';
import { act, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import type { ComposeImageProgress } from '@homelab-manager/agent/types/protocol';
import type { DeployProgress } from '@/lib/channels/deploy-progress';
import { deployProgressTopic } from '@/lib/mux/protocol';
import { containerProgressText, deployStepText, imageProgressText, outdatedAgentText, stillText } from '@/lib/stacks/deploy-progress-text';
import { FakeMuxConnection } from '@/lib/test/fake-mux';
import type * as MuxConnectionModule from '@/lib/mux/mux-connection';
import { mockModule } from '@/lib/test/mock-module';
import { seedSession } from '@/lib/test/session';
import type { StackDeployRecord } from '@/types/stacks';

const fakeMux = new FakeMuxConnection();
mockModule<typeof MuxConnectionModule>('@/lib/mux/mux-connection', (real) => ({ ...real, muxConnection: fakeMux }));

const { default: DeployHistoryList } = await import('../DeployHistoryList');
const { default: StackActionBar } = await import('../StackActionBar');

const TOPIC = deployProgressTopic(7);
const RUNNING: StackDeployRecord = {
  id: 7, stack: 'plex', host: 'nas01', commitSha: 'a1b2c3d4', envHash: '', status: 'in_progress', trigger: 'ui', action: 'deploy',
  forceRecreate: false, logs: null, createdAt: '2026-01-15T12:00:00.000Z',
};
const PULLING: DeployProgress = {
  phase: 'pull',
  elapsedMs: 130_000,
  agentOutdated: false,
  images: [
    { name: 'plex:1', state: 'downloading', bytes: 214e6, totalBytes: 497e6, fraction: 0.43, stillMs: 59_000 },
    { name: 'redis:7', state: 'downloaded', bytes: 9e6, totalBytes: 9e6, fraction: 1, stillMs: 0 },
  ],
  containers: [{ name: 'db', state: 'waiting_healthy', sinceMs: 78_000 }],
  lines: [],
};

function show(ui: ReactElement) {
  const queryClient = new QueryClient();
  return render(ui, { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider> });
}

const list = (record: StackDeployRecord) => <DeployHistoryList records={[record]} isLoading={false} stackName="plex" host="nas01" />;
const send = (progress: DeployProgress) => act(() => { fakeMux.emitWire(TOPIC, 'data', progress); });

beforeEach(() => {
  jest.useFakeTimers();
  fakeMux.subscriptions.clear();
  fakeMux.status = { connected: true, error: null };
  seedSession('viewer');
});
afterEach(() => { jest.useRealTimers(); });

describe('a running deploy', () => {
  it('is open in the list and shows how far each image is', () => {
    show(list(RUNNING));
    expect(screen.getByText(deployStepText(null, 'deploy'))).toBeDefined();
    send(PULLING);
    expect(screen.getByText(deployStepText(PULLING, 'deploy'))).toBeDefined();
    for (const image of PULLING.images) expect(screen.getByText(imageProgressText(image))).toBeDefined();
    expect(screen.getByRole('progressbar', { name: 'plex:1' }).getAttribute('aria-valuenow')).toBe('43');
    expect(screen.queryByText('db')).toBeNull();
  });

  it('lists the running images first and the finished ones last, and shows a bar only for a download with a known size', () => {
    show(list(RUNNING));
    const [running, finished] = PULLING.images;
    const waiting: ComposeImageProgress = { ...running, name: 'redis:8', state: 'waiting', bytes: 0 };
    const sizeUnknown: ComposeImageProgress = { ...running, name: 'nginx:1', totalBytes: null };
    send({ ...PULLING, images: [finished, waiting, running, sizeUnknown] });
    expect(screen.getAllByText(/:\d$/).map((name) => name.textContent)).toEqual(['plex:1', 'nginx:1', 'redis:8', 'redis:7']);
    expect(screen.getAllByRole('progressbar').map((bar) => bar.getAttribute('aria-label'))).toEqual(['plex:1']);
  });

  it('turns a spinner only where something is going on without a bar', () => {
    const { container } = show(list(RUNNING));
    const busy = () => [...container.querySelectorAll('li')].filter((row) => row.querySelector('[data-slot="spinner"]')).map((row) => row.querySelector('code')?.textContent);
    const [running] = PULLING.images;
    const states = ['waiting', 'hidden', 'unpacking', 'downloaded', 'failed'] as const;
    send({ ...PULLING, images: [running, { ...running, name: 'size-unknown', totalBytes: null }, ...states.map((state) => ({ ...running, name: state, state, bytes: 0 }))] });
    expect(busy()).toEqual(['size-unknown', 'hidden', 'unpacking']);

    const containerStates = ['not_started', 'replacing', 'starting', 'waiting_healthy', 'healthy', 'failed'] as const;
    send({ ...PULLING, phase: 'up', containers: containerStates.map((state) => ({ name: state, state, sinceMs: 0 })) });
    expect(busy()).toEqual(['replacing', 'starting']);
  });

  it('counts on between two messages', () => {
    show(list(RUNNING));
    send(PULLING);
    expect(screen.queryByText(/No progress/)).toBeNull();
    act(() => { jest.advanceTimersByTime(3_000); });
    expect(screen.getByText(stillText({ ...PULLING.images[0], stillMs: 62_000 }) ?? 'missing')).toBeDefined();
  });

  it('does not count without a connection, which would make a healthy download look stuck', () => {
    show(list(RUNNING));
    send(PULLING);
    act(() => { fakeMux.setStatus({ connected: false, error: null }); });
    act(() => { jest.advanceTimersByTime(120_000); });
    expect(screen.queryByText(/No progress/)).toBeNull();
  });

  it('shows the containers once they are started', () => {
    show(list(RUNNING));
    send({ ...PULLING, phase: 'up' });
    expect(screen.getByText(containerProgressText(PULLING.containers[0]))).toBeDefined();
    expect(screen.queryByText('plex:1')).toBeNull();
  });

  it('shows the plain output and a hint when the agent is too old', () => {
    show(list(RUNNING));
    send({ ...PULLING, agentOutdated: true, images: [], containers: [], lines: ['Image plex Pulling', 'Image plex Pulled'] });
    expect(screen.getByText(outdatedAgentText('nas01'))).toBeDefined();
    expect(screen.getByText(/Image plex Pulling\s+Image plex Pulled/)).toBeDefined();
  });

  it('stays open when it ends, shows its saved output and stops listening', () => {
    const { rerender } = show(list(RUNNING));
    send(PULLING);
    rerender(list({ ...RUNNING, status: 'succeeded', logs: 'Container plex Started' }));
    expect(screen.getByText('Container plex Started')).toBeDefined();
    expect(screen.queryByText('plex:1')).toBeNull();
    expect(fakeMux.subscriptionCount(TOPIC)).toBe(0);
  });

  it('opens when it starts after the page was opened', () => {
    const { rerender } = show(list({ ...RUNNING, status: 'pending' }));
    expect(fakeMux.subscriptionCount(TOPIC)).toBe(0);
    rerender(list(RUNNING));
    expect(screen.getByText(deployStepText(null, 'deploy'))).toBeDefined();
  });

  it('is named above the buttons with its time, which a screen reader is not told every second', () => {
    const nothing = mock();
    show(<StackActionBar onDeploy={nothing} onUpdate={nothing} onTeardown={nothing} onDelete={nothing} isDeploying={false} activeDeploy={{ id: 7, status: 'in_progress', action: 'deploy' }} />);
    send(PULLING);
    const status = screen.getByRole('status');
    expect(status.textContent).toBe(`${deployStepText(PULLING, 'deploy')}, 2m 10s`);
    expect(status.querySelector('[aria-hidden].tabular-nums')?.textContent).toBe(', 2m 10s');
    act(() => { jest.advanceTimersByTime(5_000); });
    expect(status.textContent).toContain('2m 15s');
  });
});
