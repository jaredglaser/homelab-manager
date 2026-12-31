import { describe, expect, it, beforeEach, spyOn } from 'bun:test';
import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { mockModule } from '@/lib/test/mock-module';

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
    renderHook(() => useImageUpdateRefetch(), { wrapper });
    muxState.onData!({ type: 'updates_changed', stack: 'web', host: 'host1', image: 'redis:7', update_available: true });
  });

  it('refetches the update results when a check changed one', () => {
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['image-update-info'] });
  });

  it('shows no message when a check found an update', () => {
    expect(toastLog).toEqual([]);
  });
});
