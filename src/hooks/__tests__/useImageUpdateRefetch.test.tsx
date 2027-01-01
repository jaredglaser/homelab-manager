import { describe, expect, it, beforeEach, spyOn } from 'bun:test';
import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { mockModule } from '@/lib/test/mock-module';
import type { StackStatusEntry } from '@/types/stacks';

const muxState: { onData: ((data: unknown) => void) | null } = { onData: null };
const toastLog: unknown[] = [];

mockModule<typeof import('@/lib/mux/use-mux-channel')>('@/lib/mux/use-mux-channel', (real) => ({
  ...real,
  useMuxChannel: (_channel: unknown, options: { onData: (data: unknown) => void }) => {
    muxState.onData = options.onData;
    return { isConnected: true, error: null };
  },
}));

mockModule<typeof import('sonner')>('sonner', (real) => {
  const record = (message: unknown) => toastLog.push(message);
  return {
    ...real,
    toast: Object.assign(record, real.toast, { success: record, info: record, warning: record, error: record, message: record }),
  };
});

import { useImageUpdateRefetch } from '../useImageUpdateRefetch';

describe('useImageUpdateRefetch', () => {
  let client: QueryClient;
  let invalidateSpy: ReturnType<typeof spyOn<QueryClient, 'invalidateQueries'>>;

  beforeEach(() => {
    toastLog.length = 0;
    client = new QueryClient();
    invalidateSpy = spyOn(client, 'invalidateQueries').mockResolvedValue(undefined);
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(QueryClientProvider, { client }, children);
    renderHook(() => useImageUpdateRefetch(new Map()), { wrapper });
    muxState.onData!({ type: 'updates_changed', stack: 'web', host: 'host1', image: 'redis:7', update_available: true });
  });

  it('refetches the update results when a check changed one', () => {
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['image-update-info'] });
  });

  it('shows no message when a check found an update', () => {
    expect(toastLog).toEqual([]);
  });
});

describe('useImageUpdateRefetch when containers change', () => {
  type Shown = { id: string; digest: string | null; image?: string; status?: string };

  const status = (stacks: Record<string, Shown[]>) => new Map<string, StackStatusEntry>(
    Object.entries(stacks).map(([stack, containers]) => [`host1/${stack}`, {
      host: 'host1',
      stack,
      updated_at: '2026-01-01T00:00:00Z',
      containers: containers.map(({ id, digest, image = 'redis:latest', status: state = 'running' }) => ({
        id, name: id, status: state, image, imageDigest: digest, service: null, ports: [], mounts: [],
      })),
    }]),
  );

  function refetchesAfter(...states: Array<Record<string, Shown[]>>): unknown[] {
    const client = new QueryClient();
    const invalidateSpy = spyOn(client, 'invalidateQueries').mockResolvedValue(undefined);
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(QueryClientProvider, { client }, children);
    const { rerender } = renderHook(({ map }) => useImageUpdateRefetch(map), { wrapper, initialProps: { map: status({}) } });
    for (const state of states) rerender({ map: status(state) });
    return invalidateSpy.mock.calls.map(([filters]) => filters?.queryKey);
  }

  const before = { web: [{ id: 'a', digest: 'sha256:old' }], db: [{ id: 'x', digest: 'sha256:db' }] };

  it('loads the update results of that stack again when a container runs another digest', () => {
    expect(refetchesAfter(before, { ...before, web: [{ id: 'b', digest: 'sha256:new' }] }))
      .toEqual([['image-update-info', 'host1', 'web']]);
  });

  it('loads them again when the old container goes away after the new one came up', () => {
    const both = { ...before, web: [{ id: 'a', digest: 'sha256:old' }, { id: 'b', digest: 'sha256:new' }] };
    expect(refetchesAfter(before, both, { ...before, web: [{ id: 'b', digest: 'sha256:new' }] })).toHaveLength(2);
  });

  it('loads them again when the stack gets another image', () => {
    const added = { ...before, web: [...before.web, { id: 'n', digest: 'sha256:nginx', image: 'nginx:latest' }] };
    expect(refetchesAfter(before, added)).toEqual([['image-update-info', 'host1', 'web']]);
  });

  it('loads nothing for the first state, a status change, or a container created again from the same image', () => {
    expect(refetchesAfter(
      before,
      { ...before, web: [{ id: 'a', digest: 'sha256:old', status: 'exited' }] },
      { ...before, web: [] },
      { ...before, web: [{ id: 'b', digest: 'sha256:old' }] },
    )).toEqual([]);
  });
});
