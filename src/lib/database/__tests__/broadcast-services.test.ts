import { describe, expect, it } from 'bun:test';
import { Glob } from 'bun';

const srcRoot = new URL('../../../', import.meta.url).pathname;
const services = [...new Glob('**/*-broadcast-service.ts').scanSync(srcRoot)].sort();

describe('broadcast services', () => {
  it('finds the services', () => {
    expect(services.length).toBeGreaterThan(4);
  });

  it.each(services)('%s hears changes through Postgres, since the server build holds two copies of each module', async (path) => {
    expect(await Bun.file(srcRoot + path).text()).toMatch(/\blistenWithReconnect\(|\bextends SnapshotBroadcaster\b|\bnew SnapshotBroadcaster\b/);
  });
});
