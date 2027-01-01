import { describe, expect, it, mock } from 'bun:test';

const dockerCalls: unknown[] = [];
const zfsCalls: unknown[] = [];
const proxmoxCalls: unknown[] = [];

void mock.module('@/data/docker/functions', () => ({
  getHistoricalDockerStats: (arg: unknown) => {
    dockerCalls.push(arg);
    return Promise.resolve([]);
  },
}));
void mock.module('@/data/zfs/functions', () => ({
  getHistoricalZFSStats: (arg: unknown) => {
    zfsCalls.push(arg);
    return Promise.resolve([]);
  },
}));
void mock.module('@/data/proxmox/functions', () => ({
  getHistoricalProxmoxStats: (arg: unknown) => {
    proxmoxCalls.push(arg);
    return Promise.resolve([]);
  },
}));

const { preloadDockerStats, preloadProxmoxStats, preloadZFSStats } = await import('../preload-queries');

describe('preload functions', () => {
  it('request the history window each dashboard opens with', async () => {
    await preloadDockerStats();
    await preloadZFSStats();
    await preloadProxmoxStats();

    expect(dockerCalls).toEqual([{ data: { seconds: 45 } }]);
    expect(zfsCalls).toEqual([{ data: { seconds: 90 } }]);
    expect(proxmoxCalls).toEqual([{ data: { seconds: 120 } }]);
  });
});
