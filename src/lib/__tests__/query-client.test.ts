import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { MutationObserver, QueryObserver, onlineManager } from '@tanstack/react-query';
import { queryClient } from '@/lib/query-client';
import { waitForCondition } from '@/lib/test/wait-for-condition';

describe('queryClient while the browser is offline', () => {
  beforeEach(() => {
    queryClient.mount();
    onlineManager.setOnline(false);
  });

  afterEach(() => {
    onlineManager.setOnline(true);
    queryClient.unmount();
    queryClient.clear();
  });

  it('fails an action right away and does not send it when the network returns', async () => {
    const send = mock(() => Promise.reject(new TypeError('Failed to fetch')));
    const load = mock(() => Promise.resolve('list'));
    const stopWatching = new QueryObserver(queryClient, { queryKey: ['list'], queryFn: load }).subscribe(() => {});
    const action = new MutationObserver(queryClient, { mutationFn: send });

    action.mutate().catch(() => {});
    await waitForCondition(() => action.getCurrentResult().isError, { timeoutMs: 1000, message: 'The action did not fail while offline' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(load).not.toHaveBeenCalled();

    onlineManager.setOnline(true);
    // Held back actions are sent before the lists load, so a loaded list means that none was left.
    await waitForCondition(() => queryClient.getQueryData(['list']) === 'list');
    expect(send).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(1);

    stopWatching();
  });
});
