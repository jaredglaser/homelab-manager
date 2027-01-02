import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { findOpenTooltip, seedSession } from '@/lib/test/session';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { StackContainer } from '@/types/stacks';
import type { ImageChangelog, ImageUpdateSummary } from '@/types/image-updates';
import { mockModule } from '@/lib/test/mock-module';
import { VIEWER_DENIED_COPY } from '@/hooks/useAuth';
import { setupUser } from '@/lib/test/user-event';

const mockGetImageChangelog = mock(
  async (_opts: { data: { stack: string; host: string; image: string } }): Promise<ImageChangelog> => ({
    image: '',
    sourceRepo: null,
    releases: [],
    error: null,
  }),
);

const mockCheckImageUpdates = mock(
  async (
    _opts: { data: { stack: string; host: string; image?: string } },
  ): Promise<{ summaries: ImageUpdateSummary[]; checked: number; failed: number }> => ({
    summaries: [],
    checked: 0,
    failed: 0,
  }),
);

const mockToastSuccess = mock((_message: string) => {});
const mockToastError = mock((_message: string) => {});
const mockToastWarning = mock((_message: string) => {});

mockModule<typeof import('sonner')>('sonner', (real) => ({ ...real, 
  toast: { success: mockToastSuccess, error: mockToastError, warning: mockToastWarning },
}));

mockModule<typeof import('@/data/stacks/functions')>('@/data/stacks/functions', (real) => ({
  ...real,
  getImageChangelog: mockGetImageChangelog,
  checkImageUpdates: mockCheckImageUpdates,
}));

const { default: ImageUpdateDialog } = await import('@/components/stacks/ImageUpdateDialog');

const container: StackContainer = {
  id: 'c1',
  name: 'app-1',
  status: 'running',
  image: 'example-org/mock-app:2',
  service: 'app',
  ports: [],
  mounts: [],
};

const summary: ImageUpdateSummary = {
  image: 'example-org/mock-app:2',
  currentTag: '2',
  latestMatchingTag: '2.9.4',
  latestOverallTag: '3.0.0',
  updateAvailable: true,
  sourceRepo: 'example-org/mock-app',
  error: null,
};

const releases: ImageChangelog['releases'] = [
  {
    tagName: 'v2.9.4',
    name: null,
    publishedAt: '2026-09-01T12:00:00Z',
    url: 'https://github.com/example-org/mock-app/releases/tag/v2.9.4',
    body: '### Fixes\n\n- Fixed a crash on startup',
    prerelease: false,
  },
  {
    tagName: 'v2.9.0',
    name: null,
    publishedAt: '2026-08-01T12:00:00Z',
    url: null,
    body: null,
    prerelease: false,
  },
  {
    tagName: 'v3.0.0',
    name: null,
    publishedAt: '2026-10-01T12:00:00Z',
    url: 'https://github.com/example-org/mock-app/releases/tag/v3.0.0',
    body: '### Breaking changes',
    prerelease: false,
  },
];

function changelogResult(overrides?: Partial<ImageChangelog>): ImageChangelog {
  return {
    image: container.image,
    sourceRepo: 'example-org/mock-app',
    releases,
    error: null,
    ...overrides,
  };
}

function renderDialog(props?: {
  container?: StackContainer;
  summary?: ImageUpdateSummary | null;
  open?: boolean;
}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <ImageUpdateDialog
      open={props?.open ?? true}
      onClose={() => {}}
      stackName="myapp"
      host="server1"
      container={props?.container ?? container}
      summary={props?.summary === undefined ? summary : props.summary}
    />,
    { wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ) },
  );
}

beforeEach(() => {
  seedSession('admin');
});

describe('ImageUpdateDialog', () => {
  beforeEach(() => {
    mockGetImageChangelog.mockImplementation(async () => changelogResult());
    mockCheckImageUpdates.mockClear();
    mockToastSuccess.mockClear();
    mockToastError.mockClear();
    mockToastWarning.mockClear();
  });

  it('renders releases filtered to the running tag constraint by default', async () => {
    renderDialog();
    expect(await screen.findByText('v2.9.4')).toBeDefined();
    expect(screen.getByText('v2.9.0')).toBeDefined();
    expect(screen.queryByText('v3.0.0')).toBeNull();
  });

  it('shows out-of-constraint releases after picking All releases', async () => {
    renderDialog();
    await screen.findByText('v2.9.4');
    fireEvent.click(screen.getByRole('button', { name: 'All releases' }));
    expect(screen.getByText('v3.0.0')).toBeDefined();
  });

  it('matches upstream release tags that lack the running tag variant suffix', async () => {
    mockGetImageChangelog.mockImplementation(async () =>
      changelogResult({ releases: [releases[0], releases[2]] }),
    );
    renderDialog({
      container: { ...container, image: 'example-org/mock-app:2-alpine' },
      summary: { ...summary, image: 'example-org/mock-app:2-alpine', currentTag: '2-alpine', latestMatchingTag: '2.9.4-alpine' },
    });
    expect(await screen.findByText('v2.9.4')).toBeDefined();
    expect(screen.queryByText('v3.0.0')).toBeNull();
  });

  it('matches release tags that carry a variant, whatever variant it is', async () => {
    const variantRelease = { tagName: 'v2.9.4-alpine', name: null, publishedAt: null, url: null, body: null, prerelease: false };
    const otherVariantRelease = { ...variantRelease, tagName: 'v2.9.4-bookworm' };
    mockGetImageChangelog.mockImplementation(async () =>
      changelogResult({ releases: [variantRelease, otherVariantRelease] }),
    );
    renderDialog({
      container: { ...container, image: 'example-org/mock-app:2-alpine' },
      summary: { ...summary, image: 'example-org/mock-app:2-alpine', currentTag: '2-alpine', latestMatchingTag: '2.9.4-alpine' },
    });
    expect(await screen.findByText('v2.9.4-alpine')).toBeDefined();
    expect(screen.getByText('v2.9.4-bookworm')).toBeDefined();
  });

  it('expands only the newest release by default and expands older ones on click', async () => {
    mockGetImageChangelog.mockImplementation(async () =>
      changelogResult({
        releases: [
          { tagName: 'v2.9.4', name: null, publishedAt: '2026-09-01T12:00:00Z', url: null, body: 'newest release body', prerelease: false },
          { tagName: 'v2.9.0', name: null, publishedAt: null, url: null, body: 'older release body', prerelease: false },
        ],
      }),
    );
    renderDialog();
    expect(await screen.findByText('newest release body')).toBeDefined();
    expect(screen.queryByText('older release body')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'v2.9.0' }));
    expect(screen.getByText('older release body')).toBeDefined();
  });

  it('renders the dialog wide enough for long release notes', async () => {
    renderDialog();
    await screen.findByText('v2.9.4');
    const content = document.querySelector('[data-slot="dialog-content"]');
    expect(content?.className).toContain('max-w-5xl');
  });

  it('renders release dates, markdown bodies, and release note links', async () => {
    renderDialog();
    await screen.findByText('v2.9.4');
    expect(screen.getByText('Fixes')).toBeDefined();
    expect(screen.getByText('Fixed a crash on startup')).toBeDefined();
    const link = document.querySelector('a[href="https://github.com/example-org/mock-app/releases/tag/v2.9.4"]');
    expect(link?.textContent).toBe('Release notes');
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(document.querySelector('[data-slot="dialog-body"]')?.textContent).toContain('2026');
  });

  it('shows the update-available badge with the newest matching tag', async () => {
    renderDialog();
    await screen.findByText('v2.9.4');
    expect(screen.getByText('Update available: 2.9.4')).toBeDefined();
  });

  it.each([
    { image: 'example-org/mock-app:2', badges: ['2', 'Current: 2.9.0', 'Update available: 2.9.4'] },
    { image: 'registry.lan:5000/app:v2.9.0-alpine', badges: ['v2.9.0-alpine', 'Update available: 2.9.4'] },
    { image: 'registry.lan:5000/app:2.9.0', badges: ['2.9.0', 'Update available: 2.9.4'] },
    { image: 'registry.lan:5000/app', badges: ['latest', 'Current: 2.9.0', 'Update available: 2.9.4'] },
    { image: 'example-org/mock-app:2@sha256:0123456789abcdef', badges: ['2', 'sha256:0123456789ab', 'Current: 2.9.0', 'Update available: 2.9.4'] },
  ])('names the image without its tag and shows each fact about $image once', async ({ image, badges }) => {
    const tag = /:(v?2[^@]*)/.exec(image)?.[1] ?? null;
    renderDialog({ container: { ...container, image }, summary: { ...summary, image, currentTag: tag, currentVersion: '2.9.0' } });
    await screen.findByText('v2.9.0');
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe(image.startsWith('registry') ? 'registry.lan:5000/app' : 'example-org/mock-app');
    expect(Array.from(document.querySelectorAll('[data-slot="badge"]'), (badge) => badge.textContent)).toEqual([...badges]);
  });

  it.each([{ shown: 'none', only: releases[2] }, { shown: 'all', only: releases[0] }])(
    'offers no filter when $shown of the releases match the tag',
    async ({ only }) => {
      mockGetImageChangelog.mockImplementation(async () => changelogResult({ releases: [only] }));
      renderDialog();
      expect(await screen.findByText(only.tagName)).toBeDefined();
      expect(screen.queryByRole('button', { name: 'My tag' })).toBeNull();
    },
  );

  it('keeps the notes of another version closed when no release matches the tag', async () => {
    mockGetImageChangelog.mockImplementation(async () => changelogResult({ releases: [releases[2]] }));
    renderDialog();
    expect(await screen.findByText('v3.0.0')).toBeDefined();
    expect(screen.queryByText('Breaking changes')).toBeNull();
  });

  it('says to change the image when a digest in the image name keeps Update images from moving it', async () => {
    const image = 'example-org/mock-app:2@sha256:0123456789abcdef';
    renderDialog({ container: { ...container, image }, summary: { ...summary, image } });
    expect(await screen.findByText('To update to 2.9.4, change the image in your compose file and deploy.')).toBeDefined();
  });

  it('does not say that a finished check has yet to compare versions', async () => {
    renderDialog({ summary: { ...summary, updateAvailable: null, checkedAt: '2026-10-01T12:00:00Z' } });
    expect(await screen.findByText('The check couldn\'t compare versions for this tag. "Update images" pulls the newest build either way.')).toBeDefined();
  });

  it('does not repeat a version that the tag spells out in a format of its own', async () => {
    const image = 'example-org/mock-app:RELEASE.2025-09-07';
    renderDialog({ container: { ...container, image }, summary: { ...summary, image, currentTag: 'RELEASE.2025-09-07', currentVersion: 'RELEASE.2025-09-07' } });
    await screen.findByText('v2.9.4');
    expect(screen.queryByText(/Current:/)).toBeNull();
  });

  it('shows a Current badge with the version the image declares', async () => {
    renderDialog({ summary: { ...summary, currentVersion: '2.9.4' } });
    await screen.findByText('v2.9.4');
    expect(screen.getByText('Current: 2.9.4')).toBeDefined();
  });

  it('explains on a tap why the version is unknown, when it was guessed from the tag', async () => {
    renderDialog({ summary: { ...summary, versionSource: 'tag', currentVersion: null } });
    await screen.findByText('v2.9.4');
    expect(screen.queryByText(/Current:/)).toBeNull();
    fireEvent.click(screen.getByText('Version unknown'));
    expect(await screen.findByText(/^This image doesn't say which version it is. The check guessed from the tag name/)).toBeDefined();
  });

  it.each(['example-org/mock-app:latest', 'example-org/mock-app@sha256:0123456789abcdef'])(
    'says that %s names no version, without talking about a guess',
    async (image) => {
      const currentTag = image.endsWith(':latest') ? 'latest' : null;
      renderDialog({ container: { ...container, image }, summary: { ...summary, image, currentTag, updateAvailable: null, currentVersion: null } });
      fireEvent.click(await screen.findByText('Version unknown'));
      expect(await screen.findByText("This image doesn't say which version it is.")).toBeDefined();
    },
  );

  it.each(['1.10.1', 'v1.10.1-alpine'])('does not call the version unknown when the tag %s is a full version', async (currentTag) => {
    const image = `example-org/mock-app:${currentTag}`;
    renderDialog({ container: { ...container, image }, summary: { ...summary, image, currentTag, updateAvailable: false, versionSource: 'tag', currentVersion: null } });
    await screen.findByText('v3.0.0');
    expect(screen.queryByText('Version unknown')).toBeNull();
  });

  it.each([
    { name: 'the image declares one', own: { ...summary, currentVersion: '1.31.11' } },
    { name: 'the check failed', own: { ...summary, error: 'registry down' } },
    { name: 'the image did not come from a registry', own: { ...summary, notFromRegistry: true as const } },
    { name: 'no check has run', own: null },
  ])('does not call the version unknown when $name', async ({ own }) => {
    renderDialog({ container: { ...container, image: 'example-org/mock-app:latest' }, summary: own && { ...own, currentTag: 'latest', updateAvailable: null } });
    await screen.findByText('v3.0.0');
    expect(screen.queryByText('Version unknown')).toBeNull();
  });

  it('says the check failed to compare versions instead of inviting an update', async () => {
    renderDialog({ summary: { ...summary, error: 'registry down', updateAvailable: null } });
    await screen.findByText('Check failed');
    const footer = document.querySelector('[data-slot="dialog-footer"]');
    expect(footer?.textContent).toContain('Press "Re-check" to try again. "Update images" pulls the image again either way.');
  });

  it('says the check failed even when a last-good verdict is retained', async () => {
    renderDialog({ summary: { ...summary, error: 'registry down', updateAvailable: true, latestMatchingTag: '2.9.4' } });
    await screen.findByText('Check failed');
    const footer = document.querySelector('[data-slot="dialog-footer"]');
    expect(footer?.textContent).toContain('try again');
    expect(screen.queryByText(/Update available/)).toBeNull();
  });

  it('says the digest pin cannot be compared instead of inviting an update', async () => {
    renderDialog({
      container: { ...container, image: 'example-org/mock-app@sha256:' + 'a'.repeat(64) },
      summary: { ...summary, image: 'example-org/mock-app@sha256:' + 'a'.repeat(64), currentTag: null, updateAvailable: null },
    });
    await screen.findByText('Digest pin');
    const footer = document.querySelector('[data-slot="dialog-footer"]');
    expect(footer?.textContent).toContain("The check can't compare versions for a digest pin.");
  });

  it('gives a tagless implicit-latest ref the not-finished copy instead of the digest copy', async () => {
    renderDialog({
      container: { ...container, image: 'example-org/mock-app' },
      summary: { ...summary, image: 'example-org/mock-app', currentTag: null, updateAvailable: null },
    });
    await screen.findByText('Floating tag');
    const footer = document.querySelector('[data-slot="dialog-footer"]');
    expect(footer?.textContent).not.toContain('digest pin');
  });

  it('says the check has not finished comparing instead of inviting an update while loading', async () => {
    renderDialog({ summary: null });
    await screen.findByText('No version info');
    const footer = document.querySelector('[data-slot="dialog-footer"]');
    expect(footer?.textContent).toContain("The check hasn't compared versions yet. \"Update images\" pulls the newest build either way.");
  });

  it('renders Not checked yet when the summary has no timestamp', async () => {
    renderDialog({ summary: { ...summary, checkedAt: null } });
    await screen.findByText('v2.9.4');
    expect(screen.getByText('Not checked yet')).toBeDefined();
  });

  it('says that an image which did not come from a registry is left alone, and offers no check', async () => {
    renderDialog({ summary: { ...summary, updateAvailable: null, notFromRegistry: true, checkedAt: '2026-10-01T12:00:00Z' } });
    expect(await screen.findByText('This image did not come from a registry, so it is not checked, and "Update images" leaves it alone.')).toBeDefined();
    expect(screen.queryByText(/Last checked|Not checked yet/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Re-check' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Close' })).toBeDefined();
  });

  it('pins the exact footer sentence', async () => {
    renderDialog();
    await screen.findByText('v2.9.4');
    const footer = document.querySelector('[data-slot="dialog-footer"]');
    expect(footer).not.toBeNull();
    expect(footer?.textContent ?? '').toContain(
      'To update to 2.9.4, press "Update images" on the stack page.',
    );
  });

  it('names a version the tag does not move to, and says to change the tag', async () => {
    renderDialog({ summary: { ...summary, updateAvailable: false, latestOverallTag: '3.0.0' } });
    await screen.findByText('v2.9.4');
    expect(screen.getByText('Newer version: 3.0.0')).toBeDefined();
    expect(screen.queryByText('Up to date')).toBeNull();
    expect(document.querySelector('[data-slot="dialog-footer"]')?.textContent ?? '').toContain(
      'To update to 3.0.0, change the image tag in your compose file and deploy.',
    );
  });

  it.each([
    { image: 'example-org/mock-app:2', unknown: true },
    { image: 'example-org/mock-app:2@sha256:abc', unknown: false },
  ])('says that newer versions could not be checked for $image: $unknown', async ({ image, unknown }) => {
    renderDialog({ container: { ...container, image }, summary: { ...summary, image, updateAvailable: false, latestOverallTag: null } });
    await screen.findByText('v2.9.4');
    expect(screen.queryByText('Tag up to date') !== null).toBe(unknown);
    expect(screen.queryByText('Up to date') !== null).toBe(!unknown);
    expect(screen.queryByText('Newer versions could not be checked.') !== null).toBe(unknown);
  });

  it('opens the release notes of a newer version that the tag does not move to', async () => {
    const release = (tagName: string, body: string) => ({ tagName, name: null, publishedAt: null, url: null, body, prerelease: false });
    mockGetImageChangelog.mockImplementation(async () => changelogResult({
      releases: [release('v3.1.0-rc.1', 'candidate notes'), release('v3.0.0', 'newer notes'), release('v2.9.4', 'own notes')],
    }));
    renderDialog({
      container: { ...container, image: 'example-org/mock-app:2-alpine' },
      summary: { ...summary, image: 'example-org/mock-app:2-alpine', currentTag: '2-alpine', updateAvailable: false, latestOverallTag: '3.0.0-alpine' },
    });
    expect(await screen.findByText('newer notes')).toBeDefined();
    expect(screen.queryByText('candidate notes')).toBeNull();
    expect(screen.queryByText('own notes')).toBeNull();
  });

  it('shows only the update for the tag when both exist', async () => {
    renderDialog({ summary: { ...summary, latestOverallTag: '3.0.0' } });
    await screen.findByText('v2.9.4');
    expect(screen.getByText('Update available: 2.9.4')).toBeDefined();
    expect(document.querySelector('[data-slot="dialog-content"]')?.textContent ?? '').not.toContain('3.0.0');
  });

  it('gives no next step when already up to date', async () => {
    mockGetImageChangelog.mockImplementation(async () => changelogResult());
    renderDialog({
      summary: { ...summary, updateAvailable: false, latestMatchingTag: null, latestOverallTag: '2.9.4' },
    });
    await screen.findByText('v2.9.4');
    const footer = document.querySelector('[data-slot="dialog-footer"]');
    expect(footer).not.toBeNull();
    expect(screen.getByText('Up to date')).toBeDefined();
    expect(footer?.textContent).not.toContain('To update');
  });

  it('shows the changelog error as a plain sentence', async () => {
    mockGetImageChangelog.mockImplementation(async () =>
      changelogResult({ releases: [], sourceRepo: null, error: 'No GitHub source repository found for this image' }),
    );
    renderDialog();
    expect(await screen.findByText('No GitHub source repository found for this image')).toBeDefined();
    expect(screen.queryByText('v2.9.4')).toBeNull();
  });

  it('renders the server-provided empty-state message when the changelog is empty without error', async () => {
    mockGetImageChangelog.mockImplementation(async () =>
      changelogResult({ releases: [], emptyStateMessage: 'No releases published at github.com/example-org/mock-app, the repository this image\'s source label points to. If releases live in another repository, add the "homelab-manager.release-repo: https://github.com/owner/repo" label to the service in your compose file and recreate the stack.' }),
    );
    renderDialog();
    expect(await screen.findByText(
      'No releases published at github.com/example-org/mock-app, the repository this image\'s source label points to. If releases live in another repository, add the "homelab-manager.release-repo: https://github.com/owner/repo" label to the service in your compose file and recreate the stack.',
    )).toBeDefined();
  });

  it('falls back to a bare empty message when the changelog carries no empty-state message', async () => {
    mockGetImageChangelog.mockImplementation(async () => changelogResult({ releases: [], sourceRepo: null }));
    renderDialog();
    expect(await screen.findByText('No releases published')).toBeDefined();
  });

  it('shows a failure message when the changelog query rejects', async () => {
    mockGetImageChangelog.mockImplementation(async () => {
      throw new Error('network down');
    });
    renderDialog();
    expect(await screen.findByText('Failed to load release notes.')).toBeDefined();
    expect(screen.queryByText('No releases published')).toBeNull();
  });

  it('defaults to all releases and hides the toggle for a floating tag', async () => {
    renderDialog({
      container: { ...container, image: 'example-org/mock-app:latest' },
      summary: { ...summary, image: 'example-org/mock-app:latest', currentTag: 'latest', latestMatchingTag: null, updateAvailable: null },
    });
    expect(await screen.findByText('v3.0.0')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'All releases' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'My tag' })).toBeNull();
    expect(screen.getByText('Floating tag')).toBeDefined();
  });

  it('shows the update-available badge for a floating tag whose digest moved', async () => {
    renderDialog({
      container: { ...container, image: 'example-org/mock-app:latest' },
      summary: { ...summary, image: 'example-org/mock-app:latest', currentTag: 'latest', latestMatchingTag: null, updateAvailable: true },
    });
    expect(await screen.findByText('Update available')).toBeDefined();
    expect(screen.getByText('To update, press "Update images" on the stack page.')).toBeDefined();
  });

  it('shows Check failed when the summary carries an error', async () => {
    renderDialog({
      summary: { ...summary, error: 'registry unreachable', updateAvailable: null },
    });
    expect(await screen.findByText('Check failed')).toBeDefined();
  });

  it('labels a tagless ref as implicit latest instead of a digest pin', async () => {
    renderDialog({
      container: { ...container, image: 'example-org/mock-app' },
      summary: { ...summary, image: 'example-org/mock-app', currentTag: null, latestMatchingTag: null, updateAvailable: null },
    });
    expect(await screen.findByText('Floating tag')).toBeDefined();
  });

  it('keeps the Digest pin label for digest-only refs', async () => {
    renderDialog({
      container: { ...container, image: 'example-org/mock-app@sha256:0123456789abcdef' },
      summary: { ...summary, image: 'example-org/mock-app@sha256:0123456789abcdef', currentTag: null, latestMatchingTag: null, updateAvailable: null },
    });
    expect(await screen.findByText('Digest pin')).toBeDefined();
  });

  it('does not render a Release notes link for a non-http url', async () => {
    mockGetImageChangelog.mockImplementation(async () =>
      changelogResult({ releases: [{ ...releases[0], url: 'javascript:alert(1)' }] }),
    );
    renderDialog();
    await screen.findByText('v2.9.4');
    expect(document.querySelector('a[href="javascript:alert(1)"]')).toBeNull();
    expect(screen.queryByText('Release notes')).toBeNull();
  });

  it('renders the Re-check button in the footer next to Last checked and Close', async () => {
    renderDialog();
    await screen.findByText('v2.9.4');
    expect(screen.getByRole('button', { name: 'Re-check' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Close' })).toBeDefined();
  });

  it('shows a viewer Re-check disabled with the role reason, and a click calls nothing', async () => {
    seedSession('viewer');
    renderDialog();
    await screen.findByText('v2.9.4');
    const user = setupUser();
    const recheck = screen.getByRole('button', { name: 'Re-check' });
    expect(recheck.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(recheck);
    await user.hover(recheck);
    expect(await findOpenTooltip()).toBe(VIEWER_DENIED_COPY);
    expect(mockCheckImageUpdates).not.toHaveBeenCalled();
  });

  it('lets an operator run Re-check', async () => {
    seedSession('operator');
    renderDialog();
    await screen.findByText('v2.9.4');
    const recheck = screen.getByRole('button', { name: 'Re-check' });
    expect(recheck.getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(recheck);
    await waitFor(() => expect(mockCheckImageUpdates).toHaveBeenCalledTimes(1));
  });

  it('calls checkImageUpdates for this image when Re-check is clicked and stays open', async () => {
    renderDialog();
    await screen.findByText('v2.9.4');
    fireEvent.click(screen.getByRole('button', { name: 'Re-check' }));
    await waitFor(() => expect(mockCheckImageUpdates).toHaveBeenCalledTimes(1));
    const firstCall = (mockCheckImageUpdates.mock.calls as unknown as { data: Record<string, unknown> }[][])[0][0];
    expect(firstCall.data.stack).toBe('myapp');
    expect(firstCall.data.host).toBe('server1');
    expect(firstCall.data.image).toBe('example-org/mock-app:2');
    // The re-check must not dismiss the dialog; the user stays on the release list.
    expect(screen.getByRole('button', { name: 'Re-check' })).toBeDefined();
    expect(mockToastWarning).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it('shows a warning toast when the re-check reports failed images', async () => {
    mockCheckImageUpdates.mockImplementation(async () => ({
      summaries: [],
      checked: 1,
      failed: 1,
    }));
    renderDialog();
    await screen.findByText('v2.9.4');
    fireEvent.click(screen.getByRole('button', { name: 'Re-check' }));
    await waitFor(() => expect(mockToastWarning).toHaveBeenCalledTimes(1));
    expect(mockToastWarning.mock.calls[0][0]).toContain('Registry check failed for example-org/mock-app:2');
  });

  it('shows an error toast when the re-check request fails', async () => {
    mockCheckImageUpdates.mockRejectedValueOnce(new Error('network down'));
    renderDialog();
    await screen.findByText('v2.9.4');
    fireEvent.click(screen.getByRole('button', { name: 'Re-check' }));
    await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(1));
    expect(mockToastError.mock.calls[0][0]).toContain('network down');
  });

  it('disables the Re-check button while a check is pending', async () => {
    let resolveCheck!: () => void;
    mockCheckImageUpdates.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveCheck = () => resolve({ summaries: [], checked: 1, failed: 0 });
      }),
    );
    renderDialog();
    await screen.findByText('v2.9.4');
    fireEvent.click(screen.getByRole('button', { name: 'Re-check' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Re-check' })).toHaveProperty('disabled', true);
    });
    resolveCheck();
  });
});

describe('checked-at subtext', () => {
  it('renders Last checked with a relative timestamp when the summary carries one', async () => {
    const withCheckedAt: ImageUpdateSummary = {
      ...summary,
      checkedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
    };
    renderDialog({ summary: withCheckedAt });
    await screen.findByText((_, node) => (node?.textContent ?? '').startsWith('Last checked 2 hours ago'));
  });

  it('renders no Last checked line without a timestamp', async () => {
    renderDialog({ summary: { ...summary, checkedAt: null } });
    await screen.findByText('v2.9.4');
    expect(screen.queryByText(/Last checked/)).toBeNull();
  });
});

describe('relativeCheckedAt', () => {
  const now = Date.parse('2026-01-03T12:00:00Z');

  it('says just now under a minute', async () => {
    const { relativeCheckedAt } = await import('@/components/stacks/ImageUpdateDialog');
    expect(relativeCheckedAt(new Date(now - 30_000).toISOString(), now)).toBe('just now');
  });

  it('formats minutes and hours', async () => {
    const { relativeCheckedAt } = await import('@/components/stacks/ImageUpdateDialog');
    expect(relativeCheckedAt(new Date(now - 5 * 60_000).toISOString(), now)).toBe('5 minutes ago');
    expect(relativeCheckedAt(new Date(now - 3 * 3600_000).toISOString(), now)).toBe('3 hours ago');
  });

  it('formats days beyond a day', async () => {
    const { relativeCheckedAt } = await import('@/components/stacks/ImageUpdateDialog');
    expect(relativeCheckedAt(new Date(now - 3 * 86400_000).toISOString(), now)).toBe('3 days ago');
  });
});