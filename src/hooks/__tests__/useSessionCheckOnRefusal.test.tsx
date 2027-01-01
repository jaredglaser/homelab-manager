import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { renderHook, waitFor } from '@testing-library/react';
import { mockModule } from '@/lib/test/mock-module';
import { clearSession } from '@/lib/test/session';
import { muxConnection } from '@/lib/mux/mux-connection';
import { SYNTHETIC_ADMIN, type AuthUser } from '@/lib/auth/types';
import type * as AuthFunctions from '@/data/auth.functions';
import type * as Router from '@tanstack/react-router';

let session: AuthUser | null;
const mockGetSession = mock(async () => session);
mockModule<typeof AuthFunctions>('@/data/auth.functions', (real) => ({ ...real, getSession: mockGetSession }));
const mockNavigate = mock(() => Promise.resolve());
mockModule<typeof Router>('@tanstack/react-router', (real) => ({
  ...real,
  useNavigate: () => mockNavigate,
  useLocation: ({ select }: { select: (location: { pathname: string }) => string }) => select({ pathname: '/docker' }),
}));

const { useAuth } = await import('@/hooks/useAuth');
const { useSessionCheckOnRefusal } = await import('@/hooks/useSessionCheckOnRefusal');

const viewer: AuthUser = { id: 3, email: 'viewer@example.com', name: 'Viewer', role: 'viewer' };

let refuse: () => void;
let subscribeSpy: ReturnType<typeof spyOn<typeof muxConnection, 'subscribeSessionRefused'>>;

beforeEach(() => {
  clearSession();
  mockGetSession.mockClear();
  mockNavigate.mockClear();
  subscribeSpy = spyOn(muxConnection, 'subscribeSessionRefused').mockImplementation((listener) => {
    refuse = listener;
    return () => {};
  });
});

afterEach(() => { subscribeSpy.mockRestore(); });

async function openPage(user: AuthUser) {
  session = user;
  const { result } = renderHook(() => {
    useSessionCheckOnRefusal();
    return useAuth();
  });
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(mockGetSession).toHaveBeenCalledTimes(1);
}

describe('useSessionCheckOnRefusal', () => {
  it('leads to the sign-in page when the session is gone', async () => {
    await openPage(viewer);
    session = null;
    refuse();
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith({ to: '/login' }));
    expect(mockGetSession).toHaveBeenCalledTimes(2);
  });

  it.each([['the session still counts', viewer], ['sign-in is off', SYNTHETIC_ADMIN]])('asks once per refusal and stays on the page when %s', async (_case, user) => {
    await openPage(user);
    refuse();
    refuse();
    await waitFor(() => expect(mockGetSession).toHaveBeenCalledTimes(2));
    await mockGetSession.mock.results[1].value;
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(mockGetSession).toHaveBeenCalledTimes(2);
  });
});
