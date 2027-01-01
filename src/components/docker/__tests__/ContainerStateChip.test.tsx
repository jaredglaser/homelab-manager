import { describe, it, expect } from 'bun:test';
import { render } from '@testing-library/react';
import ContainerStateChip from '../ContainerStateChip';
import type { ContainerState } from '@/types/docker-inventory';

describe('ContainerStateChip', () => {
  it.each<[ContainerState, string, string]>([
    ['running', 'running', 'bg-indicator-active'],
    ['restarting', 'restarting', 'bg-warning'],
    ['paused', 'paused', 'bg-info'],
    ['exited', 'stopped', 'bg-(--text-disabled)'],
    ['dead', 'stopped', 'bg-(--text-disabled)'],
    ['created', 'not started', 'border'],
    ['removing', 'removing', 'border'],
    ['unknown', 'unknown', 'border'],
  ])('names a container that is %s "%s" and gives it its dot', (state, label, dotClass) => {
    const { container } = render(<ContainerStateChip state={state} />);
    expect(container.textContent).toBe(label);
    expect(container.querySelector('[data-slot="state-dot"]')?.classList.contains(dotClass)).toBe(true);
  });
});
