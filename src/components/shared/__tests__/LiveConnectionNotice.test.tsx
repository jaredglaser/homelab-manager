import { describe, it, expect, beforeEach, afterEach, jest, spyOn } from 'bun:test';
import type * as AuthFunctions from '@/data/auth.functions';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';
import { mockModule } from '@/lib/test/mock-module';
import { clearSession, seedSession } from '@/lib/test/session';
import { act, render, screen } from '@testing-library/react';
import { muxConnection } from '@/lib/mux/mux-connection';

mockModule<typeof AuthFunctions>('@/data/auth.functions', (real) => ({
  ...real,
  getSession: () => Promise.reject(new TaggedServerError('database_away', 'away')),
}));

const { LIVE_CONNECTION_LOST, LIVE_CONNECTION_UNREACHED, LiveConnectionNotice } = await import('../LiveConnectionNotice');

beforeEach(() => {
  seedSession('admin');
  jest.useFakeTimers();
});

afterEach(() => {
  act(() => { muxConnection.live.reset(); });
  jest.useRealTimers();
});

const wait = () => { act(() => { jest.advanceTimersByTime(10_000); }); };

describe('LiveConnectionNotice', () => {
  it('pins the accepted messages word for word', () => {
    expect(LIVE_CONNECTION_UNREACHED).toBe('Live data does not reach this page. If you use a reverse proxy, turn on WebSocket support for this app. Otherwise check that the server is running.');
    expect(LIVE_CONNECTION_LOST).toBe('The live connection was lost, so what you see may be old. Trying to reconnect.');
  });

  it('names the reverse proxy when the connection never worked', () => {
    render(<LiveConnectionNotice />);
    act(() => { muxConnection.live.setDown(); });
    expect(screen.queryByRole('alert')).toBeNull();
    wait();
    expect(screen.getByRole('alert').textContent).toBe(LIVE_CONNECTION_UNREACHED);
  });

  it('says the connection was lost when it worked before, and goes away by itself', () => {
    render(<LiveConnectionNotice />);
    act(() => { muxConnection.live.setLive(); });
    wait();
    expect(screen.queryByRole('alert')).toBeNull();

    act(() => { muxConnection.live.setDown(); });
    wait();
    expect(screen.getByRole('alert').textContent).toBe(LIVE_CONNECTION_LOST);

    act(() => { muxConnection.live.setLive(); });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not blame a proxy while the database is away and the session cannot be checked', async () => {
    clearSession();
    render(<LiveConnectionNotice />);
    act(() => { muxConnection.live.setDown(); });
    await act(async () => { await Promise.resolve(); });
    wait();
    expect(muxConnection.live.getSettled()).toBe('unreached');
    expect(screen.queryByRole('alert')).toBeNull();

    const reconnect = spyOn(muxConnection, 'reconnectNow').mockImplementation(() => {});
    await act(async () => {
      seedSession('admin');
      await Promise.resolve();
      jest.advanceTimersByTime(100);
    });
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
    wait();
    expect(screen.getByRole('alert').textContent).toBe(LIVE_CONNECTION_UNREACHED);
    reconnect.mockRestore();
  });
});
