import { describe, it, expect, beforeEach, afterEach, jest } from 'bun:test';
import { act, render, screen } from '@testing-library/react';
import { muxConnection } from '@/lib/mux/mux-connection';
import { NO_NEW_DATA, StaleDataAlert } from '../StaleDataAlert';

beforeEach(() => { jest.useFakeTimers(); });

afterEach(() => {
  act(() => { muxConnection.live.reset(); });
  jest.useRealTimers();
});

const wait = () => { act(() => { jest.advanceTimersByTime(10_000); }); };

describe('StaleDataAlert', () => {
  it('says word for word that no new data arrives, with the command to copy', () => {
    muxConnection.live.setLive();
    render(<StaleDataAlert isStale />);
    wait();

    expect(NO_NEW_DATA).toBe('No new data is arriving, so these numbers are old. Check on the Hosts page that your hosts are online. If they are, the worker has probably stopped. Run `docker compose logs worker` on the server to see why.');
    expect(screen.getByRole('alert').textContent).toBe(NO_NEW_DATA.replaceAll('`', ''));
    expect(screen.getByRole('button', { name: 'Copy docker compose logs worker' })).toBeDefined();
  });

  it('renders nothing when isStale is false', () => {
    muxConnection.live.setLive();
    const { container } = render(<StaleDataAlert isStale={false} />);
    wait();
    expect(container.firstChild).toBeNull();
  });

  it('gives way to the lost connection, and stays away until a new connection had time to bring data', () => {
    muxConnection.live.setLive();
    render(<StaleDataAlert isStale />);
    wait();
    act(() => { muxConnection.live.setDown(); });
    expect(screen.queryByRole('alert')).toBeNull();
    wait();
    expect(screen.queryByRole('alert')).toBeNull();

    act(() => { muxConnection.live.setLive(); });
    expect(screen.queryByRole('alert')).toBeNull();
    wait();
    expect(screen.getByRole('alert')).toBeDefined();
  });
});
