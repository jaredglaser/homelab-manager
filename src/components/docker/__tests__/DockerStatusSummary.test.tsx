import { describe, it, expect } from 'bun:test';
import { render, screen } from '@testing-library/react';
import ContainerStateChip from '../ContainerStateChip';
import DockerStatusSummary from '../DockerStatusSummary';
import type { DockerInventorySnapshotContainer } from '@/types/docker-inventory';

function makeContainer(overrides: Partial<DockerInventorySnapshotContainer> & { host: string; containerId: string }): DockerInventorySnapshotContainer {
  return {
    name: 'container',
    image: 'img',
    imageDigest: null,
    state: 'running',
    composeProject: null,
    serviceKey: '',
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    labels: {},
    ports: [],
    mounts: [],
    updatedAt: new Date(),
    ...overrides,
  };
}

function renderSummary(inventory: Map<string, DockerInventorySnapshotContainer>) {
  return render(<DockerStatusSummary inventory={inventory} />);
}

describe('DockerStatusSummary', () => {
  it('shows "0 running" when inventory is empty', () => {
    renderSummary(new Map());
    expect(screen.getByText('0')).toBeDefined();
    expect(screen.getByText('running')).toBeDefined();
  });

  it('always shows running segment even at zero', () => {
    renderSummary(new Map());
    expect(screen.getByText('running')).toBeDefined();
    expect(screen.queryByText('stopped')).toBeNull();
  });

  it('counts running containers correctly', () => {
    const inventory = new Map([
      ['server1/c1', makeContainer({ host: 'server1', containerId: 'c1', state: 'running' })],
      ['server1/c2', makeContainer({ host: 'server1', containerId: 'c2', state: 'running' })],
      ['server1/c3', makeContainer({ host: 'server1', containerId: 'c3', state: 'running' })],
    ]);
    renderSummary(inventory);
    const numbers = screen.getAllByText('3');
    expect(numbers.length).toBeGreaterThan(0);
    expect(screen.getByText('running')).toBeDefined();
  });

  it('groups exited and dead into stopped', () => {
    const inventory = new Map([
      ['server1/c1', makeContainer({ host: 'server1', containerId: 'c1', state: 'exited' })],
      ['server1/c2', makeContainer({ host: 'server1', containerId: 'c2', state: 'dead' })],
    ]);
    renderSummary(inventory);
    expect(screen.getByText('stopped')).toBeDefined();
    const numbers = screen.getAllByText('2');
    expect(numbers.length).toBeGreaterThan(0);
  });

  it('shows restarting segment when restarting containers exist', () => {
    const inventory = new Map([
      ['server1/c1', makeContainer({ host: 'server1', containerId: 'c1', state: 'restarting' })],
    ]);
    renderSummary(inventory);
    expect(screen.getByText('restarting')).toBeDefined();
  });

  it('shows paused segment when paused containers exist', () => {
    const inventory = new Map([
      ['server1/c1', makeContainer({ host: 'server1', containerId: 'c1', state: 'paused' })],
    ]);
    renderSummary(inventory);
    expect(screen.getByText('paused')).toBeDefined();
  });

  it('counts distinct hosts correctly across multiple hosts', () => {
    const inventory = new Map([
      ['server1/c1', makeContainer({ host: 'server1', containerId: 'c1', state: 'running' })],
      ['server1/c2', makeContainer({ host: 'server1', containerId: 'c2', state: 'running' })],
      ['server2/c3', makeContainer({ host: 'server2', containerId: 'c3', state: 'running' })],
    ]);
    renderSummary(inventory);
    expect(screen.getByText('hosts')).toBeDefined();
    expect(screen.getByText('2')).toBeDefined();
  });

  it('omits host segment when inventory is empty', () => {
    renderSummary(new Map());
    expect(screen.queryByText('hosts')).toBeNull();
  });

  it('counts every state under the name its rows carry', () => {
    const states = ['running', 'exited', 'dead', 'restarting', 'paused', 'created', 'removing', 'unknown'] as const;
    renderSummary(new Map(states.map((state) => [`server1/${state}`, makeContainer({ host: 'server1', containerId: state, state })])));
    const counts = document.body.textContent;
    const { container } = render(<>{states.map((state) => <ContainerStateChip key={state} state={state} />)}</>);
    const names = [...container.querySelectorAll('[data-testid="container-state-chip"]')].map((chip) => chip.textContent);

    expect(names).toEqual(['running', 'stopped', 'stopped', 'restarting', 'paused', 'not started', 'removing', 'unknown']);
    expect(counts).toBe('1 running·2 stopped·1 restarting·1 paused·1 not started·1 removing·1 unknown·1 hosts');
  });

  it('renders middle-dot separators between segments', () => {
    const inventory = new Map([
      ['server1/c1', makeContainer({ host: 'server1', containerId: 'c1', state: 'running' })],
      ['server1/c2', makeContainer({ host: 'server1', containerId: 'c2', state: 'exited' })],
    ]);
    renderSummary(inventory);
    // Both running and stopped are shown, dots should be present
    const dots = screen.getAllByText('·');
    expect(dots.length).toBeGreaterThan(0);
  });
});
