import { describe, it, expect, beforeEach, afterEach, jest } from 'bun:test';
import { act, render, screen } from '@testing-library/react';
import { muxConnection } from '@/lib/mux/mux-connection';
import { LIVE_CONNECTION_LOST, LIVE_CONNECTION_UNREACHED, LiveConnectionNotice } from '../LiveConnectionNotice';

beforeEach(() => { jest.useFakeTimers(); });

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
});
