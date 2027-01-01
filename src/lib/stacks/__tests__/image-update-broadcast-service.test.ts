import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { fakeListenerConnection, type FakeListenerConnection } from '@/lib/test/fake-listener-connection';
import { mockSetTimeout } from '@/lib/test/mock-timers';
import { waitForCondition } from '@/lib/test/wait-for-condition';
import { ImageUpdateBroadcastService, type ImageUpdateBroadcastEvent, type ImageUpdateChangedEvent } from '../image-update-broadcast-service';

const event: ImageUpdateChangedEvent = {
  stack: 'web',
  host: 'host1',
  image: 'redis:7',
};

function collectChanges(into: ImageUpdateChangedEvent[]): (event: ImageUpdateBroadcastEvent) => void {
  return (event) => {
    if (event.type === 'updates_missed') return;
    const { stack, host, image } = event;
    into.push({ stack, host, image });
  };
}

describe('ImageUpdateBroadcastService', () => {
  let connections: FakeListenerConnection[];
  let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>;

  /** One copy of the module, as each server bundle has. All copies share one database. */
  function serviceCopy() {
    return new ImageUpdateBroadcastService({
      connect: () => {
        const fake = fakeListenerConnection();
        connections.push(fake);
        return Promise.resolve(fake.connection);
      },
      notify: (channel, payloads) => {
        for (const payload of payloads) {
          for (const connection of connections) connection.notify(channel, payload);
        }
        return Promise.resolve();
      },
    });
  }

  beforeEach(() => {
    connections = [];
    errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  it.each(['the copy the pages listen to', 'another copy'])('delivers a change published by %s to every page', async (publisher) => {
    const listening = serviceCopy();
    const first: ImageUpdateChangedEvent[] = [];
    const second: ImageUpdateChangedEvent[] = [];
    const unsubscribeFirst = listening.subscribe(collectChanges(first));
    const unsubscribeSecond = listening.subscribe(collectChanges(second));
    await waitForCondition(() => connections[0]?.listened().length === 1);
    const other = { ...event, image: 'nginx:1' };

    await (publisher === 'another copy' ? serviceCopy() : listening).publish([event, other]);

    expect(first).toEqual([event, other]);
    expect(second).toEqual([event, other]);
    expect(connections).toHaveLength(1);
    unsubscribeFirst();
    unsubscribeSecond();
  });

  it('listens until the last page leaves, and again for the next one', async () => {
    const service = serviceCopy();
    const unsubscribeFirst = service.subscribe(() => {});
    const unsubscribeSecond = service.subscribe(() => {});
    await waitForCondition(() => connections[0]?.listened().length === 1);

    unsubscribeFirst();
    expect(connections[0].close).not.toHaveBeenCalled();
    unsubscribeSecond();
    expect(connections[0].close).toHaveBeenCalledTimes(1);

    const unsubscribeThird = service.subscribe(() => {});
    await waitForCondition(() => connections[1]?.listened().length === 1);
    unsubscribeThird();
  });

  it('reports missed changes once it listens, to a page that joins later, and after it listens again', async () => {
    const service = serviceCopy();
    const first: string[] = [];
    const later: string[] = [];
    service.subscribe((e) => first.push(e.type));
    await waitForCondition(() => first.length === 1);
    service.subscribe((e) => later.push(e.type));
    expect(first).toEqual(['updates_missed']);
    expect(later).toEqual(['updates_missed']);

    const timers = mockSetTimeout({ fireImmediately: true });
    connections[0].fail(new Error('connection lost'));
    await service.publish([]);
    timers.restore();
    await waitForCondition(() => later.length === 2);
    expect(first).toEqual(['updates_missed', 'updates_missed']);
    expect(later).toEqual(['updates_missed', 'updates_missed']);
    await service.stop();
  });

  it('closes its listener on stop, so the server can close the database', async () => {
    const service = serviceCopy();
    service.subscribe(() => {});
    await waitForCondition(() => connections[0]?.listened().length === 1);
    await service.stop();
    expect(connections[0].close).toHaveBeenCalledTimes(1);
  });

  it('skips a malformed payload and a page that throws, and still delivers to the others', async () => {
    const service = serviceCopy();
    const received: ImageUpdateChangedEvent[] = [];
    const unsubscribeThrowing = service.subscribe((e) => { if (e.type === 'updates_changed') throw new Error('page gone'); });
    const unsubscribe = service.subscribe(collectChanges(received));
    await waitForCondition(() => connections[0]?.listened().length === 1);

    connections[0].notify('image_update_change', '{"stack":"web"}');
    connections[0].notify('image_update_change');
    await service.publish([event]);

    expect(received).toEqual([event]);
    expect(errorSpy).toHaveBeenCalledTimes(3);
    unsubscribeThrowing();
    unsubscribe();
  });

  it('logs a failed notify instead of failing the check', async () => {
    const service = new ImageUpdateBroadcastService({ notify: () => Promise.reject(new Error('db down')) });
    await service.publish([event]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});
