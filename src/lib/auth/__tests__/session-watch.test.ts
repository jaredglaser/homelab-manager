import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn, type Mock } from 'bun:test';
import { RECHECK_INTERVAL_MS, SessionWatch, type EndCause } from '@/lib/auth/session-watch';
import type { ActiveSession } from '@/lib/database/repositories/session-repository';
import { ROLE_VALUES, type Role, type SessionRef } from '@/lib/auth/types';
import { fakeListenerConnection, type FakeListenerConnection } from '@/lib/test/fake-listener-connection';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

describe('SessionWatch', () => {
  let active: Map<string, ActiveSession>;
  let loadActive: Mock<(ids: string[]) => Promise<Map<string, ActiveSession>>>;
  let listener: FakeListenerConnection;
  let listening: Promise<void>;
  let connect: Mock<() => Promise<FakeListenerConnection['connection']>>;
  let logged: Mock<typeof console.error>;
  let watch: SessionWatch;

  function signIn(id: string, ttlMs = 8 * HOUR_MS, role: Role = 'operator'): SessionRef {
    active.set(id, { remainingMs: ttlMs, role });
    return { id, remainingMs: ttlMs };
  }

  function open(session: SessionRef, roles: readonly Role[] = ROLE_VALUES) {
    let markEnded = () => {};
    const ended = new Promise<void>((resolve) => { markEnded = resolve; });
    const onEnd = mock<(cause: EndCause) => void>(() => { markEnded(); });
    const unwatch = watch.watch(session, roles, onEnd);
    return { onEnd, ended, unwatch };
  }

  /**
   * Resolves once every connection opened so far has been checked. Connections are checked in the order they were
   * opened, so this opens one more, for a session that is not in `active`, and waits until it is ended.
   */
  const checkAll = () => open({ id: 'not-in-active', remainingMs: HOUR_MS }).ended;

  beforeEach(() => {
    jest.useFakeTimers();
    logged = spyOn(console, 'error').mockImplementation(() => undefined);
    active = new Map();
    loadActive = mock((ids) => Promise.resolve(new Map([...active].filter(([id]) => ids.includes(id)))));
    listener = fakeListenerConnection();
    listening = new Promise((resolve) => {
      listener.query.mockImplementation(() => {
        resolve();
        return Promise.resolve();
      });
    });
    connect = mock(() => Promise.resolve(listener.connection));
    watch = new SessionWatch({ connect, loadActive });
  });

  afterEach(() => {
    watch.stop();
    logged.mockRestore();
    jest.useRealTimers();
  });

  it('ends every connection of a deleted session on the notification, and no connection of another session', async () => {
    const session = signIn('a');
    const tab = open(session);
    const otherBrowser = open(signIn('b'));
    const terminal = open(session, ['operator']);
    await listening;
    await checkAll();
    expect(listener.listened()).toEqual(['LISTEN session_change']);
    expect(tab.onEnd).not.toHaveBeenCalled();

    active.delete('a');
    listener.notify('session_change');
    await terminal.ended;
    await checkAll();

    expect(tab.onEnd.mock.calls).toEqual([['session-ended']]);
    expect(terminal.onEnd).toHaveBeenCalledTimes(1);
    expect(otherBrowser.onEnd).not.toHaveBeenCalled();
  });

  it('ends a connection whose session was deleted just before it was watched', async () => {
    const other = open(signIn('b'));
    await listening;
    await checkAll();
    const session = signIn('a');
    active.delete('a');
    await open(session).ended;
    expect(other.onEnd).not.toHaveBeenCalled();
  });

  it('ends only the connections that need a role the user lost', async () => {
    const session = signIn('a');
    const tab = open(session);
    const terminal = open(session, ['admin', 'operator']);
    await listening;
    await checkAll();

    signIn('a', 8 * HOUR_MS, 'viewer');
    listener.notify('session_change');
    await terminal.ended;

    expect(terminal.onEnd.mock.calls).toEqual([['role-changed']]);
    expect(tab.onEnd).not.toHaveBeenCalled();
  });

  it('ends a session at its end time even while the database does not answer', () => {
    loadActive.mockImplementation(() => new Promise(() => undefined));
    const { onEnd } = open(signIn('a', HOUR_MS));
    jest.advanceTimersByTime(HOUR_MS - 1000);
    expect(onEnd).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1100);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('follows an end time that was brought forward', async () => {
    const { onEnd } = open(signIn('a'));
    signIn('a', 5000);
    await checkAll();
    jest.advanceTimersByTime(4000);
    expect(onEnd).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1100);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('keeps a session of 30 days open until its end time', () => {
    loadActive.mockImplementation(() => new Promise(() => undefined));
    const { onEnd } = open(signIn('a', 30 * DAY_MS));
    jest.advanceTimersByTime(1000);
    expect(onEnd).not.toHaveBeenCalled();
    jest.advanceTimersByTime(29 * DAY_MS);
    expect(onEnd).not.toHaveBeenCalled();
    jest.advanceTimersByTime(DAY_MS);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('ends nothing when a check fails, logs the outage once and catches up at the next regular check', async () => {
    const valid = open(signIn('b'));
    const deleted = open(signIn('a'));
    await listening;
    await checkAll();

    active.delete('a');
    const failed = new Promise<void>((resolve) => {
      logged.mockImplementation(() => { resolve(); });
    });
    loadActive.mockImplementation(() => Promise.reject(new Error('database is down')));
    listener.notify('session_change');
    listener.notify('session_change');
    await failed;
    expect(deleted.onEnd).not.toHaveBeenCalled();

    loadActive.mockImplementation(() => Promise.resolve(new Map(active)));
    jest.advanceTimersByTime(RECHECK_INTERVAL_MS + 100);
    await deleted.ended;
    expect(valid.onEnd).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it('ends a session at the next regular check when no notification can arrive', async () => {
    connect.mockImplementation(() => Promise.reject(new Error('no connection left')));
    const first = open(signIn('a'));
    const second = open(signIn('b'));
    await checkAll();
    active.delete('a');
    jest.advanceTimersByTime(RECHECK_INTERVAL_MS + 100);
    await first.ended;

    active.delete('b');
    jest.advanceTimersByTime(RECHECK_INTERVAL_MS + 100);
    await second.ended;
  });

  it('goes on checking when an earlier check never gets an answer', async () => {
    connect.mockImplementation(() => Promise.reject(new Error('no connection left')));
    const { ended } = open(signIn('a'));
    await checkAll();
    loadActive.mockImplementationOnce(() => new Promise(() => undefined));
    jest.advanceTimersByTime(RECHECK_INTERVAL_MS + 100);

    active.delete('a');
    jest.advanceTimersByTime(RECHECK_INTERVAL_MS + 100);
    await ended;
  });

  it('stops listening and checking after the last connection, and starts again with the next', async () => {
    const { onEnd, unwatch } = open(signIn('a'));
    await listening;
    await checkAll();
    unwatch();
    expect(listener.close).toHaveBeenCalledTimes(1);

    const checks = loadActive.mock.calls.length;
    jest.advanceTimersByTime(9 * HOUR_MS);
    expect(loadActive).toHaveBeenCalledTimes(checks);
    expect(onEnd).not.toHaveBeenCalled();

    open(signIn('b'));
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('ends the other connections of a session when closing one throws', async () => {
    const session = signIn('a');
    watch.watch(session, ROLE_VALUES, () => { throw new Error('socket is gone'); });
    const second = open(session);
    active.delete('a');
    await second.ended;
    expect(logged).toHaveBeenCalledTimes(1);
  });
});
