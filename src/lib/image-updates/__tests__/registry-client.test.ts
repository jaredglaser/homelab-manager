import { describe, expect, test } from 'bun:test';
import { NOT_FROM_REGISTRY } from '@homelab-manager/agent/types/protocol';
import { checkImageUpdate, checkImageUpdateWithMeta, checkRemoteManifest, currentVersionFromLabels, declaredVersionFields, isRegistryAllowed, listRegistryTags, RegistryCheckError, resolveReleaseRepo, sourceRepoFromLabels } from '../registry-client';
import { mockSetTimeout } from '@/lib/test/mock-timers';
import { HUB_PROBE, hubTokenFlow, jsonResponse, withFetch } from '@/lib/test/fetch-mock';

const SOURCE_LABEL = 'org.opencontainers.image.source';
const OVERRIDE_LABEL = 'homelab-manager.release-repo';

describe('currentVersionFromLabels', () => {
  test('strips a leading v from the OCI version label', () => {
    expect(currentVersionFromLabels({ 'org.opencontainers.image.version': 'v2.11.7' })).toBe('2.11.7');
    expect(currentVersionFromLabels({ 'org.opencontainers.image.version': '2.11.7' })).toBe('2.11.7');
  });

  test('passes through non-version values and returns null when absent', () => {
    expect(currentVersionFromLabels({ 'org.opencontainers.image.version': '2026.10.30' })).toBe('2026.10.30');
    expect(currentVersionFromLabels({})).toBeNull();
  });
});

describe('resolveReleaseRepo', () => {
  test('resolves an override URL over the source label', () => {
    expect(resolveReleaseRepo({ [SOURCE_LABEL]: 'https://github.com/o/r', [OVERRIDE_LABEL]: 'https://github.com/upstream/project' }))
      .toEqual({ kind: 'resolved', repo: 'upstream/project', from: 'override' });
  });

  test('resolves the source label when no override is set', () => {
    expect(resolveReleaseRepo({ [SOURCE_LABEL]: 'https://github.com/o/r' })).toEqual({ kind: 'resolved', repo: 'o/r', from: 'source' });
  });

  test('a bare owner/repo override is not a URL and reports invalid-url', () => {
    expect(resolveReleaseRepo({ [OVERRIDE_LABEL]: 'caddyserver/caddy' })).toEqual({ kind: 'invalid-url', raw: 'caddyserver/caddy', from: 'override' });
  });

  test('an override URL on an unsupported host reports the host', () => {
    expect(resolveReleaseRepo({ [OVERRIDE_LABEL]: 'https://gitlab.com/o/r' })).toEqual({ kind: 'unsupported-host', host: 'gitlab.com', from: 'override' });
  });

  test('an incomplete github URL override reports invalid-url', () => {
    expect(resolveReleaseRepo({ [OVERRIDE_LABEL]: 'https://github.com/o' })).toEqual({ kind: 'invalid-url', raw: 'https://github.com/o', from: 'override' });
  });

  test('a source label on an unsupported host reports the host instead of pretending no repo is set', () => {
    expect(resolveReleaseRepo({ [SOURCE_LABEL]: 'https://gitlab.com/o/r' })).toEqual({ kind: 'unsupported-host', host: 'gitlab.com', from: 'source' });
  });

  test('a broken override does not fall back to the source label', () => {
    expect(resolveReleaseRepo({ [SOURCE_LABEL]: 'https://github.com/o/r', [OVERRIDE_LABEL]: 'broken' })).toEqual({ kind: 'invalid-url', raw: 'broken', from: 'override' });
  });

  test('no labels resolves missing', () => {
    expect(resolveReleaseRepo({})).toEqual({ kind: 'missing' });
  });
});

describe('sourceRepoFromLabels', () => {
  test('extracts owner/repo from a github.com source label', () => {
    expect(sourceRepoFromLabels({ [SOURCE_LABEL]: 'https://github.com/louislam/uptime-kuma' })).toBe('louislam/uptime-kuma');
  });

  test('strips a .git suffix and query strings', () => {
    expect(sourceRepoFromLabels({ [SOURCE_LABEL]: 'https://github.com/o/r.git' })).toBe('o/r');
    expect(sourceRepoFromLabels({ [SOURCE_LABEL]: 'https://github.com/o/r/tree/main' })).toBe('o/r');
  });

  test('returns null for non-github or missing labels', () => {
    expect(sourceRepoFromLabels({ [SOURCE_LABEL]: 'https://gitlab.com/o/r' })).toBeNull();
    expect(sourceRepoFromLabels({})).toBeNull();
  });
});

describe('isRegistryAllowed', () => {
  test('default allowlist covers the built-in registries', () => {
    expect(isRegistryAllowed('docker.io')).toBe(true);
    expect(isRegistryAllowed('ghcr.io')).toBe(true);
    expect(isRegistryAllowed('registry.k8s.io')).toBe(true);
    expect(isRegistryAllowed('lscr.io')).toBe(true);
  });

  test('unknown registries are blocked unless listed as extras', () => {
    expect(isRegistryAllowed('nas.lan:5000')).toBe(false);
    expect(isRegistryAllowed('NAS.LAN:5000', new Set(['nas.lan:5000']))).toBe(true);
    expect(isRegistryAllowed('registry.home.arpa', new Set(['registry.home.arpa']))).toBe(true);
  });
});

describe('checkImageUpdate', () => {
  test('docker.io version pin: newer matching tag flags an update', async () => {
    const { restore, fetchMock } = withFetch((url) => {
      expect(String(url)).toContain('hub.docker.com/v2/repositories/library/redis/tags');
      return Promise.resolve(jsonResponse({
        results: [{ name: '7' }, { name: '7.4.1' }, { name: '7.10' }, { name: '8.0.0' }, { name: 'latest' }],
        next: null,
      }));
    });
    try {
      const summary = await checkImageUpdate('redis:7', {});
      expect(summary.updateAvailable).toBe(true);
      expect(summary.latestMatchingTag).toBe('7.10');
      expect(summary.latestOverallTag).toBe('8.0.0');
      expect(summary.currentTag).toBe('7');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  test('a :2 pin never flags 3.0 as a matching update', async () => {
    const { restore } = withFetch(() =>
      Promise.resolve(jsonResponse({ results: [{ name: '2.0.0' }, { name: '3.0.0' }], next: null })),
    );
    try {
      const summary = await checkImageUpdate('redis:2', {});
      expect(summary.updateAvailable).toBe(false);
      expect(summary.latestMatchingTag).toBe('2.0.0');
      expect(summary.latestOverallTag).toBe('3.0.0');
    } finally {
      restore();
    }
  });

  test('a newer version than the one behind latest is not named', async () => {
    const results = [
      { name: '3.8.5', digest: 'sha256:beta' },
      { name: 'latest', digest: 'sha256:stable' },
      { name: '3.7.9', digest: 'sha256:stable' },
      { name: '3.6.0', digest: 'sha256:old' },
    ];
    const { restore, fetchMock } = withFetch(() => Promise.resolve(jsonResponse({ results, next: null })));
    try {
      expect((await checkImageUpdate('n8nio/n8n:3.6.0', {})).latestOverallTag).toBe('3.7.9');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  test('tags without a digest are not taken for latest', async () => {
    const results = [{ name: '3.8.5' }, { name: 'latest' }, { name: '3.6.0' }];
    const { restore } = withFetch(() => Promise.resolve(jsonResponse({ results, next: null })));
    try {
      expect((await checkImageUpdate('n8nio/n8n:3.6.0', {})).latestOverallTag).toBe('3.8.5');
    } finally {
      restore();
    }
  });

  test('up-to-date pin reports false with the same latest matching tag', async () => {
    const { restore } = withFetch(() =>
      Promise.resolve(jsonResponse({ results: [{ name: '2.0.0' }], next: null })),
    );
    try {
      const summary = await checkImageUpdate('redis:2', {});
      expect(summary.updateAvailable).toBe(false);
      expect(summary.latestMatchingTag).toBe('2.0.0');
    } finally {
      restore();
    }
  });

  test('floating tag reports unknown update state without a registry call', async () => {
    const { restore, fetchMock } = withFetch(() => Promise.resolve(jsonResponse({})));
    try {
      const summary = await checkImageUpdate('myapp:latest', {});
      expect(summary.updateAvailable).toBeNull();
      expect(summary.currentTag).toBe('latest');
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  test('a registry outside the allowlist errors without any fetch', async () => {
    const { restore, fetchMock } = withFetch(() => Promise.resolve(jsonResponse({})));
    try {
      const summary = await checkImageUpdate('nas.lan:5000/app:1.0', {});
      expect(summary.error).toBe(
        'Registry nas.lan:5000 is not on the allowed registries list. ' +
          'Add it to IMAGE_UPDATE_EXTRA_REGISTRIES to check updates for its images.',
      );
      expect(summary.updateAvailable).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  test('index.docker.io spellings resolve to the docker.io hub path', async () => {
    const { restore, fetchMock } = withFetch((url) => {
      expect(String(url)).toContain('hub.docker.com/v2/repositories/library/redis/tags');
      return Promise.resolve(jsonResponse({ results: [{ name: '7' }, { name: '7.10' }], next: null }));
    });
    try {
      const summary = await checkImageUpdate('index.docker.io/redis:7', {});
      expect(summary.updateAvailable).toBe(true);
      expect(summary.latestMatchingTag).toBe('7.10');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  test('ghcr.io performs the anonymous token dance and lists tags', async () => {
    const { restore, fetchMock } = withFetch((url) => {
      const target = String(url);
      if (target === 'https://ghcr.io/v2/') {
        return Promise.resolve(new Response(null, {
          status: 401,
          headers: { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' },
        }));
      }
      if (target.startsWith('https://ghcr.io/token')) {
        return Promise.resolve(jsonResponse({ token: 'tok' }));
      }
      return Promise.resolve(jsonResponse({ tags: ['1.0', '1.0.0', '1.0.5', '1.1.0'] }));
    });
    try {
      const summary = await checkImageUpdate('ghcr.io/owner/dance:1.0', {});
      expect(summary.updateAvailable).toBe(true);
      expect(summary.latestMatchingTag).toBe('1.0.5');
      expect(summary.latestOverallTag).toBe('1.1.0');
      expect(fetchMock.mock.calls.length).toBe(3);
    } finally {
      restore();
    }
  });

  test('lscr.io follows the ghcr.io delegated token realm for a floating tag', async () => {
    const { restore, fetchMock } = withFetch((url) => {
      const target = String(url);
      if (target === 'https://lscr.io/v2/') {
        return Promise.resolve(new Response(null, {
          status: 401,
          headers: { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' },
        }));
      }
      if (target.startsWith('https://ghcr.io/token')) {
        return Promise.resolve(jsonResponse({ token: 'tok' }));
      }
      expect(target).toBe('https://lscr.io/v2/linuxserver/nginx/manifests/latest');
      return Promise.resolve(new Response(null, { status: 200, headers: { 'Docker-Content-Digest': 'sha256:' + 'e'.repeat(64) } }));
    });
    try {
      const summary = await checkImageUpdate('lscr.io/linuxserver/nginx:latest', {}, 'sha256:' + 'a'.repeat(64));
      expect(summary.updateAvailable).toBe(true);
      const targets = fetchMock.mock.calls.map((call) => String(call[0]));
      expect(targets[0]).toBe('https://lscr.io/v2/');
      expect(targets[1]).toContain('https://ghcr.io/token');
      expect(targets[2]).toBe('https://lscr.io/v2/linuxserver/nginx/manifests/latest');
      expect(fetchMock.mock.calls.length).toBe(3);
    } finally {
      restore();
    }
  });

  test('a non-lscr.io base with a ghcr.io realm is rejected as an unexpected host', async () => {
    const { restore, fetchMock } = withFetch((url) => {
      if (String(url) === 'https://quay.io/v2/') {
        return Promise.resolve(new Response(null, {
          status: 401,
          headers: { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' },
        }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    try {
      const summary = await checkImageUpdate('quay.io/owner/app:1.0', {});
      expect(summary.error).toBe(
        'Registry quay.io pointed its token endpoint at an unexpected host, so the update check stopped for safety.',
      );
      expect(fetchMock.mock.calls.length).toBe(1);
    } finally {
      restore();
    }
  });

  test('variant constraint only matches the same variant', async () => {
    const { restore } = withFetch(() =>
      Promise.resolve(jsonResponse({ results: [{ name: '7.4.1-alpine' }, { name: '7.4.1' }], next: null })),
    );
    try {
      const summary = await checkImageUpdate('redis:7-alpine', {});
      expect(summary.updateAvailable).toBe(true);
      expect(summary.latestMatchingTag).toBe('7.4.1-alpine');
    } finally {
      restore();
    }
  });

  test('the image-declared version beats the constraint tag when judging updates', async () => {
    const { restore } = withFetch(() =>
      Promise.resolve(jsonResponse({ results: [{ name: '7.4.1-alpine' }, { name: '7.4.1' }], next: null })),
    );
    try {
      const upToDate = await checkImageUpdate('redis:7-alpine', { 'org.opencontainers.image.version': 'v7.4.1' });
      expect(upToDate.updateAvailable).toBe(false);
      expect(upToDate.versionSource).toBe('label');
      const outdated = await checkImageUpdate('redis:7-alpine', { 'org.opencontainers.image.version': 'v7.0.0' });
      expect(outdated.updateAvailable).toBe(true);
      expect(outdated.versionSource).toBe('label');
    } finally {
      restore();
    }
  });

  test('a label disagreeing with a major-only pin keeps the verdict but marks the version unknown', async () => {
    const { restore } = withFetch(() =>
      Promise.resolve(jsonResponse({ results: [{ name: '7.4.1-alpine' }, { name: '7.4.1' }], next: null })),
    );
    try {
      const summary = await checkImageUpdate('redis:7-alpine', { 'org.opencontainers.image.version': '6.9.0' });
      expect(summary.updateAvailable).toBe(true);
      expect(summary.versionSource).toBe('tag');
    } finally {
      restore();
    }
  });

  test('a label disagreeing with a patch-pinned tag falls back to the tag-derived version', async () => {
    const { restore } = withFetch(() =>
      Promise.resolve(jsonResponse({ results: [{ name: '7.4.1-alpine' }, { name: '7.4.1' }], next: null })),
    );
    try {
      const summary = await checkImageUpdate('redis:7.4.1-alpine', { 'org.opencontainers.image.version': '6.9.0' });
      expect(summary.updateAvailable).toBe(false);
      expect(summary.versionSource).toBe('tag');
    } finally {
      restore();
    }
  });

  test('a build-metadata label is trusted', async () => {
    const { restore } = withFetch(() =>
      Promise.resolve(jsonResponse({ results: [{ name: '7.4.1-alpine' }, { name: '7.4.1' }], next: null })),
    );
    try {
      const summary = await checkImageUpdate('redis:7-alpine', { 'org.opencontainers.image.version': '7.4.1+build.5' });
      expect(summary.updateAvailable).toBe(false);
      expect(summary.versionSource).toBe('label');
    } finally {
      restore();
    }
  });

  test('a label disagreeing with a pinned minor falls back to the tag', async () => {
    const { restore } = withFetch(() =>
      Promise.resolve(jsonResponse({ results: [{ name: '7.4.1-alpine' }, { name: '7.4.1' }], next: null })),
    );
    try {
      const summary = await checkImageUpdate('redis:7.4-alpine', { 'org.opencontainers.image.version': '7.9.0' });
      expect(summary.updateAvailable).toBe(true);
      expect(summary.versionSource).toBe('tag');
    } finally {
      restore();
    }
  });

  test('a non-numeric version label falls back to the running tag for the comparison', async () => {
    const { restore } = withFetch(() =>
      Promise.resolve(jsonResponse({ results: [{ name: '7.4.1-alpine' }, { name: '7.4.1' }], next: null })),
    );
    try {
      const summary = await checkImageUpdate('redis:7-alpine', { 'org.opencontainers.image.version': 'latest' });
      expect(summary.updateAvailable).toBe(true);
    } finally {
      restore();
    }
  });

  test('registry failure lands in error, not a throw', async () => {
    const { restore } = withFetch(() => Promise.reject(new Error('network down')));
    try {
      const summary = await checkImageUpdate('redis:7', {});
      expect(summary.updateAvailable).toBeNull();
      expect(summary.error).toContain('network down');
    } finally {
      restore();
    }
  });

  test.each([
    ['gone:7', 'Docker Hub has no public image library/gone, so its update state cannot be checked. Check the image name in the compose file.'],
    ['ghcr.io/owner/gone:7', 'Registry ghcr.io has no public image owner/gone, so its update state cannot be checked. Check the image name in the compose file.'],
    ['ghcr.io/owner/gone:latest', 'Registry ghcr.io has no public image owner/gone:latest, so its update state cannot be checked. Check the image name in the compose file.'],
  ])('%s, unknown to its registry, could not be checked', async (image, error) => {
    const { restore } = withFetch((url) => Promise.resolve(jsonResponse({}, String(url) === 'https://ghcr.io/v2/' ? 200 : 404)));
    try {
      const summary = await checkImageUpdate(image, {}, 'sha256:local');
      expect(summary).toMatchObject({ error, updateAvailable: null });
    } finally {
      restore();
    }
  });

  test.each([401, 403, 404])('an image whose token a registry refuses with %i is unknown to it', async (status) => {
    const { restore } = withFetch((url) => Promise.resolve(String(url) === 'https://ghcr.io/v2/'
      ? new Response(null, { status: 401, headers: { 'WWW-Authenticate': `Bearer realm="https://ghcr.io/token${status}"` } })
      : jsonResponse({}, status)));
    try {
      expect((await checkImageUpdate(`ghcr.io/owner/private${status}:1.0`, {})).error).toStartWith(`Registry ghcr.io has no public image owner/private${status}`);
    } finally {
      restore();
    }
  });

  test.each([
    { name: 'gone from the registry could not be checked', status: 404, expected: { updateAvailable: null, latestOverallTag: null } },
    { name: 'left out of a cut list is checked', status: 200, expected: { updateAvailable: false, latestOverallTag: '2.0.0', error: null } },
  ])('a version tag that is $name', async ({ status, expected }) => {
    const { restore, fetchMock } = withFetch((url) => {
      const target = String(url);
      if (target === 'https://ghcr.io/v2/') return Promise.resolve(new Response(null, { status: 200 }));
      return Promise.resolve(target.includes('/manifests/') ? new Response(null, { status }) : jsonResponse({ tags: ['2.0.0'] }));
    });
    try {
      expect(await checkImageUpdate('ghcr.io/owner/app:1.0.0', {})).toMatchObject(expected);
      expect(fetchMock.mock.calls.map(([url]) => String(url)).at(-1)).toBe('https://ghcr.io/v2/owner/app/manifests/1.0.0');
    } finally {
      restore();
    }
  });

  test('a registry that sends the oldest tags first is read to the last page', async () => {
    const { restore } = withFetch((url) => {
      const target = String(url);
      if (target === 'https://ghcr.io/v2/') return Promise.resolve(new Response(null, { status: 200 }));
      const page = Number(new URL(target).searchParams.get('last') ?? '0') + 1;
      const headers: Record<string, string> = page < 12 ? { Link: `</v2/owner/long/tags/list?last=${page}>; rel="next"` } : {};
      return Promise.resolve(new Response(JSON.stringify({ tags: [`${page}.0.0`] }), { headers }));
    });
    try {
      expect((await checkImageUpdate('ghcr.io/owner/long:1.0.0', {})).latestOverallTag).toBe('12.0.0');
    } finally {
      restore();
    }
  });

  describe('a registry that refuses', () => {
    const NOW = 'Fri, 01 Jan 2027 12:00:00 GMT';
    const nowSeconds = Date.parse(NOW) / 1000;
    const refuse = (headers: Record<string, string> = {}) => new Response(null, { status: 429, headers: { Date: NOW, ...headers } });
    const checkWith = async (image: string, respond: (url: string) => Response, imageDigest: string | null = null) => {
      const { restore } = withFetch((url) => Promise.resolve(respond(String(url))));
      try {
        return await checkImageUpdateWithMeta(image, {}, imageDigest);
      } finally {
        restore();
      }
    };
    const refusedForMs = async (...args: Parameters<typeof checkWith>) => {
      const result = await checkWith(...args);
      expect(result.summary.error).not.toBeNull();
      return result.refusedForMs;
    };

    test.each<{ states: string; headers: Record<string, string>; pauseMs: number }>([
      { states: 'seconds', headers: { 'Retry-After': '30' }, pauseMs: 31_000 },
      { states: 'a date', headers: { 'Retry-After': 'Fri, 01 Jan 2027 12:00:45 GMT' }, pauseMs: 46_000 },
      { states: 'seconds since 1970', headers: { 'Retry-After': String(nowSeconds + 20) }, pauseMs: 21_000 },
      { states: 'only when its limit ends', headers: { 'X-RateLimit-Reset': String(nowSeconds + 50) }, pauseMs: 51_000 },
      { states: 'a time that has passed', headers: { 'X-RateLimit-Reset': String(nowSeconds - 5) }, pauseMs: 60_000 },
      { states: 'something unreadable', headers: { 'Retry-After': 'soon' }, pauseMs: 60_000 },
      { states: 'nothing', headers: {}, pauseMs: 60_000 },
    ])('says how long to wait when it states $states', async ({ headers, pauseMs }) => {
      expect(await refusedForMs('redis:7.2.0', () => refuse(headers))).toBe(pauseMs);
    });

    test('a refused later page of Docker Hub leaves the answer of the digest', async () => {
      const result = await checkWith('redis:7.2.0', (url) => {
        if (url.includes('page=2')) return refuse();
        if (url.endsWith('/v2/')) return new Response(null, { status: 200 });
        if (url.includes('/manifests/')) return new Response(null, { status: 200, headers: { 'Docker-Content-Digest': 'sha256:new' } });
        return jsonResponse({ results: [{ name: '7.2.0' }], next: 'https://hub.docker.com/v2/repositories/library/redis/tags?page=2' });
      }, 'sha256:running');
      expect(result).toMatchObject({ summary: { updateAvailable: true, error: null }, refusedForMs: 60_000 });
    });

    test.each([
      { request: 'the first request', refused: '/v2/' },
      { request: 'the token', refused: '/token' },
      { request: 'the digest', refused: '/manifests/' },
    ])('counts as refused at $request', async ({ request, refused }) => {
      const image = `ghcr.io/refused/${request.replaceAll(' ', '-')}:latest`;
      const pause = await refusedForMs(image, (url) => {
        if (new URL(url).pathname.includes(refused) && (refused !== '/v2/' || url.endsWith('/v2/'))) return refuse();
        if (url.endsWith('/v2/')) return new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token"' } });
        return jsonResponse({ token: 'tok' });
      }, 'sha256:running');
      expect(pause).toBe(60_000);
    });

    test('a refused digest leaves the answer of the tag list', async () => {
      const result = await checkWith('ghcr.io/owner/partly-refused:1.27-alpine', (url) => {
        if (url.includes('/manifests/')) return refuse();
        return jsonResponse({ tags: ['1.27-alpine', '1.27.5-alpine'] });
      }, 'sha256:running');
      expect(result).toMatchObject({ summary: { latestMatchingTag: '1.27.5-alpine', error: null }, refusedForMs: 60_000 });
    });

    test('another failure is no refusal', async () => {
      expect(await refusedForMs('redis:7.2.0', () => new Response(null, { status: 503 }))).toBeUndefined();
    });
  });

  describe('a tag list that is not read to its end', () => {
    const check = async (options: { image?: string; imageDigest?: string | null; beforeUpdate?: boolean; brokenPage?: number; manifest?: number }) => {
      const { restore, fetchMock } = withFetch((url) => {
        const target = String(url);
        if (target === 'https://ghcr.io/v2/') return Promise.resolve(new Response(null, { status: 200 }));
        if (target.includes('/manifests/')) {
          return Promise.resolve(new Response(null, { status: options.manifest ?? 200, headers: { 'Docker-Content-Digest': 'sha256:new' } }));
        }
        const page = Number(new URL(target).searchParams.get('last') ?? '0') + 1;
        if (page === options.brokenPage) return Promise.resolve(new Response(null, { status: 500 }));
        const headers = { Link: `</v2/owner/endless/tags/list?last=${page}>; rel="next"` };
        return Promise.resolve(new Response(JSON.stringify({ tags: [`${page}.0.0`] }), { headers }));
      });
      try {
        const image = options.image ?? 'ghcr.io/owner/endless:2';
        const result = await checkImageUpdateWithMeta(image, {}, options.imageDigest ?? null, null, null, options.beforeUpdate);
        return { result, pages: fetchMock.mock.calls.filter(([url]) => String(url).includes('/tags/list')).length };
      } finally {
        restore();
      }
    };

    test.each([
      { state: 'an older image', imageDigest: 'sha256:old', updateAvailable: true },
      { state: 'the image of the tag', imageDigest: 'sha256:new', updateAvailable: false },
      { state: 'an unknown image', imageDigest: null, updateAvailable: null },
    ])('goes by the digest for $state and names no version', async ({ imageDigest, updateAvailable }) => {
      const { result } = await check({ imageDigest });
      expect(result.summary).toMatchObject({ updateAvailable, latestMatchingTag: null, latestOverallTag: null, error: null });
      expect(result.versionsUnknown).toBe('too-long');
    });

    test('the check before an update stops earlier', async () => {
      const full = await check({});
      const quick = await check({ beforeUpdate: true });
      expect(quick.pages).toBeLessThan(full.pages);
    });

    test('a page that fails does not fail the check, unless it is the first', async () => {
      const later = await check({ imageDigest: 'sha256:new', brokenPage: 3 });
      expect(later.result).toMatchObject({ summary: { updateAvailable: false, error: null }, versionsUnknown: 'broke-off' });
      const first = await check({ imageDigest: 'sha256:new', brokenPage: 1 });
      expect(first.result.summary.error).toContain('failed to list tags for owner/endless');
    });

    test('nothing is known when the digest cannot be read either', async () => {
      const { result } = await check({ imageDigest: 'sha256:old', manifest: 500 });
      expect(result.summary).toMatchObject({ updateAvailable: null, error: null });
    });

    test.each([
      { refusals: 3, beforeUpdate: false, latestOverallTag: '2.0.0', versionsUnknown: undefined, refusedForMs: undefined },
      { refusals: 4, beforeUpdate: false, latestOverallTag: null, versionsUnknown: 'broke-off' as const, refusedForMs: 31_000 },
      { refusals: 4, beforeUpdate: true, latestOverallTag: null, versionsUnknown: 'broke-off' as const, refusedForMs: 31_000 },
    ])('a page that is refused $refusals times, before an update: $beforeUpdate', async ({ refusals, beforeUpdate, latestOverallTag, versionsUnknown, refusedForMs }) => {
      const timers = mockSetTimeout({ fireImmediately: true });
      let refused = 0;
      const { restore } = withFetch((url) => {
        const target = String(url);
        if (target === 'https://ghcr.io/v2/' || target.includes('/manifests/')) return Promise.resolve(new Response(null, { status: 200 }));
        if (!target.includes('last=1')) {
          return Promise.resolve(new Response(JSON.stringify({ tags: ['1.0.0'] }), { headers: { Link: '</v2/owner/busy/tags/list?last=1>; rel="next"' } }));
        }
        return Promise.resolve(refused++ < refusals ? new Response(null, { status: 429, headers: { 'Retry-After': '30' } }) : jsonResponse({ tags: ['2.0.0'] }));
      });
      try {
        const result = await checkImageUpdateWithMeta('ghcr.io/owner/busy:1.0.0', {}, null, null, null, beforeUpdate);
        expect(result.summary.latestOverallTag).toBe(latestOverallTag);
        expect(result.summary.error).toBeNull();
        expect(result.versionsUnknown).toBe(versionsUnknown);
        expect(result.refusedForMs).toBe(refusedForMs);
      } finally {
        restore();
        timers.restore();
      }
    });

    test('a tag that the registry does not have is reported', async () => {
      const { result } = await check({ imageDigest: 'sha256:old', manifest: 404 });
      expect(result.summary).toMatchObject({ updateAvailable: null, imageNotFound: true });
      expect(result.summary.error).not.toBeNull();
    });
  });

  test.each([
    { status: 404, imageNotFound: true },
    { status: 401, imageNotFound: undefined },
    { status: 500, imageNotFound: undefined },
  ])('a Docker Hub tag list that answers $status', async ({ status, imageNotFound }) => {
    const { restore } = withFetch(() => Promise.resolve(new Response(null, { status })));
    try {
      const summary = await checkImageUpdate('someone/private:1.0', {});
      expect(summary.error).not.toBeNull();
      expect(summary.imageNotFound).toBe(imageNotFound);
    } finally {
      restore();
    }
  });

  describe('a tag like 1.27-alpine whose image does not declare its version', () => {
    const TAGS = ['1.27-alpine', '1.27.5-alpine', '1.31.11-alpine', '1.32.0'];
    const check = async (image: string, imageDigest: string | null, manifest: () => Response) => {
      const { restore, fetchMock } = withFetch((url) => {
        const target = String(url);
        if (target === 'https://ghcr.io/v2/') return Promise.resolve(new Response(null, { status: 200 }));
        return Promise.resolve(target.includes('/manifests/') ? manifest() : jsonResponse({ tags: TAGS }));
      });
      try {
        const summary = await checkImageUpdate(image, {}, imageDigest);
        return { summary, manifestReads: fetchMock.mock.calls.filter(([url]) => String(url).includes('/manifests/')).length };
      } finally {
        restore();
      }
    };
    const serves = (digest: string) => () => new Response(null, { status: 200, headers: { 'Docker-Content-Digest': digest } });

    test('has no update once the container runs what the tag stands for', async () => {
      const { summary } = await check('ghcr.io/owner/web:1.27-alpine', 'sha256:new', serves('sha256:new'));
      expect(summary).toMatchObject({ updateAvailable: false, latestMatchingTag: '1.27.5-alpine', latestOverallTag: '1.31.11-alpine', error: null });
    });

    test('has an update while the container runs an older image', async () => {
      const { summary } = await check('ghcr.io/owner/web:1.27-alpine', 'sha256:old', serves('sha256:new'));
      expect(summary).toMatchObject({ updateAvailable: true, latestMatchingTag: '1.27.5-alpine', error: null });
    });

    test('keeps the comparison by number when the registry does not say what the tag stands for', async () => {
      const { summary } = await check('ghcr.io/owner/web:1.27-alpine', 'sha256:old', () => new Response(null, { status: 500 }));
      expect(summary).toMatchObject({ updateAvailable: true, latestMatchingTag: '1.27.5-alpine', error: null });
    });

    test.each([
      ['an unknown local digest', 'ghcr.io/owner/web:1.27-alpine', null],
      ['a digest pin', 'ghcr.io/owner/web:1.27-alpine@sha256:new', 'sha256:new'],
    ])('keeps the comparison by number for %s', async (_, image, imageDigest) => {
      const { summary, manifestReads } = await check(image, imageDigest, serves('sha256:new'));
      expect(summary.updateAvailable).toBe(true);
      expect(manifestReads).toBe(0);
    });
  });

  test('prerelease tags are not recommended as updates for a stable pin', async () => {
    const { restore } = withFetch(() =>
      Promise.resolve(jsonResponse({ results: [{ name: '8.0.0' }, { name: '8.1.0-rc.1' }], next: null })),
    );
    try {
      const summary = await checkImageUpdate('redis:8', {});
      expect(summary.updateAvailable).toBe(false);
      expect(summary.latestMatchingTag).toBe('8.0.0');
    } finally {
      restore();
    }
  });

  test('a realm pointing at another host surfaces the safety stop message', async () => {
    const { restore, fetchMock } = withFetch((url) => {
      if (String(url) === 'https://ghcr.io/v2/') {
        return Promise.resolve(new Response(null, {
          status: 401,
          headers: { 'WWW-Authenticate': 'Bearer realm="http://169.254.169.254/token",service="ghcr.io"' },
        }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    try {
      const summary = await checkImageUpdate('ghcr.io/owner/other:1.0', {});
      expect(summary.error).toBe(
        'Registry ghcr.io pointed its token endpoint at an unexpected host, so the update check stopped for safety.',
      );
      expect(fetchMock.mock.calls.length).toBe(1);
    } finally {
      restore();
    }
  });

  test('a probe that offers no token flow reports the no-anonymous-access copy', async () => {
    const { restore } = withFetch(() =>
      Promise.resolve(new Response(null, { status: 403 })),
    );
    try {
      const summary = await checkImageUpdate('ghcr.io/owner/app:1.0', {});
      expect(summary.error).toBe(
        'Registry ghcr.io does not allow anonymous tag access, so its update state cannot be checked.',
      );
    } finally {
      restore();
    }
  });

  test('a redirecting probe surfaces the no-anonymous-access message without following', async () => {
    const { restore, fetchMock } = withFetch(() =>
      Promise.resolve(new Response(null, { status: 302, headers: { Location: 'https://evil.example/v2/' } })),
    );
    try {
      const summary = await checkImageUpdate('ghcr.io/owner/redir:1.0', {});
      expect(summary.error).toBe(
        'Registry ghcr.io does not allow anonymous tag access, so its update state cannot be checked.',
      );
      expect(fetchMock.mock.calls.length).toBe(1);
    } finally {
      restore();
    }
  });

  test('a redirecting tag page surfaces the list-tags failure without following', async () => {
    const { restore, fetchMock } = withFetch((url) => {
      if (String(url) === 'https://ghcr.io/v2/') return Promise.resolve(new Response(null, { status: 200 }));
      return Promise.resolve(new Response(null, { status: 302, headers: { Location: 'https://evil.example/tags' } }));
    });
    try {
      const summary = await checkImageUpdate('ghcr.io/owner/redir:1.0', {});
      expect(summary.error).toBe(
        "Registry ghcr.io failed to list tags for owner/redir, so this image's update state cannot be checked.",
      );
      expect(fetchMock.mock.calls.length).toBe(2);
    } finally {
      restore();
    }
  });

  test('a failing token endpoint surfaces the failed-token-issuance message', async () => {
    const { restore } = withFetch((url) => {
      const target = String(url);
      if (target === 'https://ghcr.io/v2/') {
        return Promise.resolve(new Response(null, {
          status: 401,
          headers: { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' },
        }));
      }
      return Promise.resolve(jsonResponse({}, 500));
    });
    try {
      const summary = await checkImageUpdate('ghcr.io/owner/badtoken:1.0', {});
      expect(summary.error).toBe(
        'Registry ghcr.io failed to issue a read token, so its update state cannot be checked.',
      );
    } finally {
      restore();
    }
  });

  test('a token response without a token surfaces the no-usable-token message', async () => {
    const { restore } = withFetch((url) => {
      const target = String(url);
      if (target === 'https://ghcr.io/v2/') {
        return Promise.resolve(new Response(null, {
          status: 401,
          headers: { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' },
        }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    try {
      const summary = await checkImageUpdate('ghcr.io/owner/notoken:1.0', {});
      expect(summary.error).toBe(
        'Registry ghcr.io did not return a usable read token, so its update state cannot be checked.',
      );
    } finally {
      restore();
    }
  });

  test('v2 tag listing follows relative Link pagination', async () => {
    const { restore, fetchMock } = withFetch((url) => {
      const target = String(url);
      if (target.endsWith('/v2/')) {
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      if (target.includes('last=')) {
        return Promise.resolve(jsonResponse({ tags: ['1.2.0'] }));
      }
      return Promise.resolve(new Response(JSON.stringify({ tags: ['1', '1.0.0', '1.1.0'] }), {
        status: 200,
        headers: { Link: '</v2/owner/app/tags/list?n=1000&last=1.1.0>; rel="next"' },
      }));
    });
    try {
      const summary = await checkImageUpdate('ghcr.io/owner/paged:1', {});
      expect(summary.latestMatchingTag).toBe('1.2.0');
      expect(summary.updateAvailable).toBe(true);
      expect(fetchMock.mock.calls.length).toBe(3);
    } finally {
      restore();
    }
  });

  test('v2 pagination follows an absolute same-host Link', async () => {
    const { restore, fetchMock } = withFetch((url) => {
      const target = String(url);
      if (target.endsWith('/v2/')) return Promise.resolve(new Response(null, { status: 200 }));
      if (target.includes('last=')) return Promise.resolve(jsonResponse({ tags: ['1.2.0'] }));
      return Promise.resolve(new Response(JSON.stringify({ tags: ['1', '1.1.0'] }), {
        status: 200,
        headers: { Link: '<https://ghcr.io/v2/owner/app/tags/list?n=1000&last=1.1.0>; rel="next"' },
      }));
    });
    try {
      const summary = await checkImageUpdate('ghcr.io/owner/paged:1', {});
      expect(summary.latestMatchingTag).toBe('1.2.0');
      expect(fetchMock.mock.calls.length).toBe(3);
    } finally {
      restore();
    }
  });

  test('a Link header with only rel=prev stops pagination', async () => {
    const { restore, fetchMock } = withFetch((url) => {
      const target = String(url);
      if (target.endsWith('/v2/')) return Promise.resolve(new Response(null, { status: 200 }));
      return Promise.resolve(new Response(JSON.stringify({ tags: ['1.0.0', '1'] }), {
        status: 200,
        headers: { Link: '</v2/owner/app/tags/list?last=1.0.0>; rel="prev"' },
      }));
    });
    try {
      const summary = await checkImageUpdate('ghcr.io/owner/prevonly:1', {});
      expect(summary.latestMatchingTag).toBe('1.0.0');
      expect(fetchMock.mock.calls.length).toBe(2);
    } finally {
      restore();
    }
  });

  test('v2 pagination never fetches a cross-host Link and never leaks the token', async () => {
    const { restore, fetchMock } = withFetch((url) => {
      const target = String(url);
      if (target === 'https://ghcr.io/v2/') {
        return Promise.resolve(new Response(null, {
          status: 401,
          headers: { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' },
        }));
      }
      if (target.startsWith('https://ghcr.io/token')) {
        return Promise.resolve(jsonResponse({ token: 'tok' }));
      }
      return Promise.resolve(new Response(JSON.stringify({ tags: ['1.1.0'] }), {
        status: 200,
        headers: { Link: '<https://evil.example/v2/owner/app/tags/list?last=1.1.0>; rel="next"' },
      }));
    });
    try {
      const summary = await checkImageUpdate('ghcr.io/owner/paged:1', {});
      expect(summary.error).toBe(
        'Registry ghcr.io sent the next page from a different host, so the tag list stopped early.',
      );
      for (const [calledUrl, init] of fetchMock.mock.calls) {
        const target = String(calledUrl);
        expect(target).not.toContain('evil.example');
        if (init?.headers && 'Authorization' in (init.headers as Record<string, string>)) {
          expect(target.startsWith('https://ghcr.io/')).toBe(true);
        }
      }
    } finally {
      restore();
    }
  });

  test('hub pagination never fetches a cross-host next url', async () => {
    const { restore, fetchMock } = withFetch(() =>
      Promise.resolve(jsonResponse({
        results: [{ name: '7' }],
        next: 'https://evil.example/v2/repositories/library/redis/tags?page=2',
      })),
    );
    try {
      const summary = await checkImageUpdate('redis:7', {});
      expect(summary.error).toBe('Docker Hub sent the next page from a different host, so the tag list stopped early.');
      expect(fetchMock.mock.calls.length).toBe(1);
      expect(String(fetchMock.mock.calls[0][0])).not.toContain('evil.example');
    } finally {
      restore();
    }
  });

  test('hub pagination follows an absolute same-host next url', async () => {
    const { restore, fetchMock } = withFetch((url) => {
      const target = String(url);
      if (target.includes('page=2')) {
        return Promise.resolve(jsonResponse({ results: [{ name: '7.10' }], next: null }));
      }
      return Promise.resolve(jsonResponse({
        results: [{ name: '7' }],
        next: 'https://hub.docker.com/v2/repositories/library/redis/tags?page=2&page_size=100',
      }));
    });
    try {
      const summary = await checkImageUpdate('redis:7', {});
      expect(summary.latestMatchingTag).toBe('7.10');
      expect(summary.updateAvailable).toBe(true);
      expect(fetchMock.mock.calls.length).toBe(2);
    } finally {
      restore();
    }
  });

  test('an exhausted tag listing budget rejects before any fetch', async () => {
    const { restore, fetchMock } = withFetch(() => Promise.resolve(jsonResponse({})));
    try {
      await expect(listRegistryTags('ghcr.io', 'owner/app', { deadline: Date.now() - 1 })).rejects.toThrow(
        'Listing tags from ghcr.io took too long, so the update state could not be checked.',
      );
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  test('a hub tag listing failure surfaces its exact message', async () => {
    const { restore } = withFetch(() => Promise.resolve(jsonResponse({}, 500)));
    try {
      const summary = await checkImageUpdate('redis:7', {});
      expect(summary.error).toBe(
        "Docker Hub failed to list tags for library/redis, so this image's update state cannot be checked.",
      );
    } finally {
      restore();
    }
  });

  test('a v2 tag listing failure surfaces its exact message', async () => {
    const { restore } = withFetch((url) => {
      if (String(url) === 'https://ghcr.io/v2/') return Promise.resolve(new Response(null, { status: 200 }));
      return Promise.resolve(jsonResponse({}, 500));
    });
    try {
      const summary = await checkImageUpdate('ghcr.io/owner/applist:1.0', {});
      expect(summary.error).toBe(
        "Registry ghcr.io failed to list tags for owner/applist, so this image's update state cannot be checked.",
      );
    } finally {
      restore();
    }
  });

  test('source label is carried through to the summary', async () => {
    const { restore } = withFetch(() => Promise.resolve(jsonResponse({ results: [], next: null })));
    try {
      const summary = await checkImageUpdate('redis:7', { [SOURCE_LABEL]: 'https://github.com/redis/redis' });
      expect(summary.sourceRepo).toBe('redis/redis');
    } finally {
      restore();
    }
  });
});

describe('checkRemoteManifest', () => {
  test('returns the Docker-Content-Digest of a HEAD request', async () => {
    const { restore, fetchMock } = withFetch((url) => {
      const target = String(url);
      if (target === 'https://ghcr.io/v2/') return Promise.resolve(new Response(null, { status: 200 }));
      expect(target).toBe('https://ghcr.io/v2/owner/app/manifests/latest');
      return Promise.resolve(new Response(null, {
        status: 200,
        headers: { 'Docker-Content-Digest': 'sha256:' + 'c'.repeat(64) },
      }));
    });
    try {
      const check = await checkRemoteManifest('ghcr.io', 'owner/app', 'latest');
      expect(check.digest).toBe('sha256:' + 'c'.repeat(64));
      expect(check.notModified).toBe(false);
      expect(fetchMock.mock.calls[1][1]?.method).toBe('HEAD');
    } finally {
      restore();
    }
  });

  test('sends If-None-Match and reports notModified on a 304', async () => {
    const etag = '"sha256:' + 'c'.repeat(64) + '"';
    const { restore, fetchMock } = withFetch((url, init) => {
      if (String(url) === 'https://ghcr.io/v2/') return Promise.resolve(new Response(null, { status: 200 }));
      expect((init?.headers as Record<string, string>)['If-None-Match']).toBe(etag);
      return Promise.resolve(new Response(null, { status: 304 }));
    });
    try {
      const check = await checkRemoteManifest('ghcr.io', 'owner/app', 'latest', etag);
      expect(check.notModified).toBe(true);
      expect(check.digest).toBeNull();
      expect(check.etag).toBe(etag);
      expect(fetchMock.mock.calls[1][1]?.method).toBe('HEAD');
    } finally {
      restore();
    }
  });

  test('returns the ETag header on a 200', async () => {
    const etag = '"sha256:' + 'c'.repeat(64) + '"';
    const { restore } = withFetch((url) => {
      if (String(url) === 'https://ghcr.io/v2/') return Promise.resolve(new Response(null, { status: 200 }));
      return Promise.resolve(new Response(null, {
        status: 200,
        headers: { 'Docker-Content-Digest': 'sha256:' + 'c'.repeat(64), Etag: etag },
      }));
    });
    try {
      const check = await checkRemoteManifest('ghcr.io', 'owner/app', 'latest');
      expect(check.etag).toBe(etag);
    } finally {
      restore();
    }
  });

  test('a tag the registry does not know is an error', async () => {
    const { restore } = withFetch((url) => {
      if (String(url) === 'https://ghcr.io/v2/') return Promise.resolve(new Response(null, { status: 200 }));
      return Promise.resolve(new Response(null, { status: 404 }));
    });
    try {
      const failure = await checkRemoteManifest('ghcr.io', 'owner/app', 'latest').catch((err: unknown) => err);
      expect(failure).toBeInstanceOf(RegistryCheckError);
    } finally {
      restore();
    }
  });

  test('docker.io HEADs registry-1.docker.io through the auth.docker.io realm', async () => {
    const { restore, fetchMock } = withFetch(() => Promise.resolve(jsonResponse({})));
    hubTokenFlow(fetchMock, 'sha256:' + 'd'.repeat(64));
    try {
      const check = await checkRemoteManifest('docker.io', 'library/redis', 'latest');
      expect(check.digest).toBe('sha256:' + 'd'.repeat(64));
      const targets = fetchMock.mock.calls.map((call) => String(call[0]));
      expect(targets[0]).toBe(HUB_PROBE);
      expect(targets[1]).toContain('https://auth.docker.io/token');
      expect(targets[2]).toBe('https://registry-1.docker.io/v2/library/redis/manifests/latest');
      const head = fetchMock.mock.calls[2];
      expect((head[1]?.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    } finally {
      restore();
    }
  });

  test('a registry-1.docker.io realm outside the delegated hosts is rejected', async () => {
    const { restore, fetchMock } = withFetch((url) => {
      if (String(url) === HUB_PROBE) {
        return Promise.resolve(new Response(null, {
          status: 401,
          headers: { 'WWW-Authenticate': 'Bearer realm="https://evil.example/token"' },
        }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    try {
      await expect(checkRemoteManifest('docker.io', 'library/other', 'latest')).rejects.toThrow(
        'Registry docker.io pointed its token endpoint at an unexpected host, so the update check stopped for safety.',
      );
      expect(fetchMock.mock.calls.length).toBe(1);
    } finally {
      restore();
    }
  });
});

describe('checkImageUpdate: floating tags', () => {
  test('a moved docker.io digest flags an update through the full token flow', async () => {
    const { restore, fetchMock } = withFetch(() => Promise.resolve(jsonResponse({})));
    hubTokenFlow(fetchMock, 'sha256:' + 'b'.repeat(64));
    try {
      const summary = await checkImageUpdate('myhub:latest', {}, 'sha256:' + 'a'.repeat(64));
      expect(summary.updateAvailable).toBe(true);
      expect(fetchMock.mock.calls.length).toBe(3);
    } finally {
      restore();
    }
  });

  test('a matching docker.io digest reports up to date', async () => {
    const { restore, fetchMock } = withFetch(() => Promise.resolve(jsonResponse({})));
    hubTokenFlow(fetchMock, 'sha256:' + 'a'.repeat(64));
    try {
      const summary = await checkImageUpdate('myhub:latest', {}, 'sha256:' + 'a'.repeat(64));
      expect(summary.updateAvailable).toBe(false);
    } finally {
      restore();
    }
  });

  test('a moved ghcr.io digest flags an update without listing tags', async () => {
    const { restore, fetchMock } = withFetch((url) => {
      if (String(url) === 'https://ghcr.io/v2/') return Promise.resolve(new Response(null, { status: 200 }));
      return Promise.resolve(new Response(null, { status: 200, headers: { 'Docker-Content-Digest': 'sha256:' + 'b'.repeat(64) } }));
    });
    try {
      const summary = await checkImageUpdate('ghcr.io/myorg/myapp:latest', {}, 'sha256:' + 'a'.repeat(64));
      expect(summary.updateAvailable).toBe(true);
      expect(fetchMock.mock.calls.length).toBe(2);
    } finally {
      restore();
    }
  });

  test('a matching digest reports up to date', async () => {
    const { restore } = withFetch((url) => {
      if (String(url) === 'https://ghcr.io/v2/') return Promise.resolve(new Response(null, { status: 200 }));
      return Promise.resolve(new Response(null, { status: 200, headers: { 'Docker-Content-Digest': 'sha256:' + 'a'.repeat(64) } }));
    });
    try {
      const summary = await checkImageUpdate('ghcr.io/myorg/myapp:latest', {}, 'sha256:' + 'a'.repeat(64));
      expect(summary.updateAvailable).toBe(false);
    } finally {
      restore();
    }
  });

  test('no local digest stays inconclusive without any registry call', async () => {
    const { restore, fetchMock } = withFetch(() => Promise.resolve(new Response(null, { status: 200 })));
    try {
      const summary = await checkImageUpdate('ghcr.io/myorg/myapp:latest', {}, null);
      expect(summary.updateAvailable).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  test.each(['app:latest', 'app:1.2', 'nas.lan:5000/app:1'])('an image that did not come from a registry is never looked up: %s', async (image) => {
    const { restore, fetchMock } = withFetch(() => Promise.reject(new Error('no lookup expected')));
    try {
      const summary = await checkImageUpdate(image, {}, NOT_FROM_REGISTRY);
      expect(summary).toMatchObject({ notFromRegistry: true, updateAvailable: null, error: null });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  test('a HEAD failure lands in error, not a throw', async () => {
    const { restore } = withFetch(() => Promise.reject(new Error('registry down')));
    try {
      const summary = await checkImageUpdate('ghcr.io/myorg/myapp:latest', {}, 'sha256:' + 'a'.repeat(64));
      expect(summary.updateAvailable).toBeNull();
      expect(summary.error).toContain('registry down');
    } finally {
      restore();
    }
  });

  test('a failing digest HEAD surfaces the unknown-update-state message', async () => {
    const { restore } = withFetch((url) => {
      if (String(url) === 'https://ghcr.io/v2/') return Promise.resolve(new Response(null, { status: 200 }));
      return Promise.resolve(new Response(null, { status: 500 }));
    });
    try {
      const summary = await checkImageUpdate('ghcr.io/myorg/myapp:latest', {}, 'sha256:' + 'a'.repeat(64));
      expect(summary.error).toBe(
        'Registry ghcr.io failed to read the digest for myorg/myapp:latest, so the update state is unknown.',
      );
    } finally {
      restore();
    }
  });
});

describe('getPullToken cache', () => {
  test('a cached token inside the 30 second expiry margin is refetched', async () => {
    const exp = Math.floor(Date.now() / 1000) + 10;
    const jwt = 'h.' + btoa(JSON.stringify({ exp })).replace(/\+/g, '-').replace(/\//g, '_') + '.s';
    let tokenRequests = 0;
    const { restore } = withFetch((url) => {
      const target = String(url);
      if (target === 'https://ghcr.io/v2/') {
        return Promise.resolve(new Response(null, {
          status: 401,
          headers: { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' },
        }));
      }
      if (target.startsWith('https://ghcr.io/token')) {
        tokenRequests++;
        return Promise.resolve(jsonResponse({ token: jwt }));
      }
      return Promise.resolve(new Response(null, { status: 200, headers: { 'Docker-Content-Digest': 'sha256:' + 'f'.repeat(64) } }));
    });
    try {
      await checkRemoteManifest('ghcr.io', 'owner/expmargin', 'latest');
      await checkRemoteManifest('ghcr.io', 'owner/expmargin', 'latest');
      expect(tokenRequests).toBe(2);
    } finally {
      restore();
    }
  });

  test('an opaque token with a short expires_in is refetched inside the margin', async () => {
    let tokenRequests = 0;
    const { restore } = withFetch((url) => {
      const target = String(url);
      if (target === 'https://ghcr.io/v2/') {
        return Promise.resolve(new Response(null, {
          status: 401,
          headers: { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' },
        }));
      }
      if (target.startsWith('https://ghcr.io/token')) {
        tokenRequests++;
        return Promise.resolve(jsonResponse({ token: 'opaque', expires_in: 10 }));
      }
      return Promise.resolve(new Response(null, { status: 200, headers: { 'Docker-Content-Digest': 'sha256:' + 'f'.repeat(64) } }));
    });
    try {
      await checkRemoteManifest('ghcr.io', 'owner/shortexp', 'latest');
      await checkRemoteManifest('ghcr.io', 'owner/shortexp', 'latest');
      expect(tokenRequests).toBe(2);
    } finally {
      restore();
    }
  });

  test('an opaque token with a long expires_in is reused', async () => {
    let tokenRequests = 0;
    const { restore } = withFetch((url) => {
      const target = String(url);
      if (target === 'https://ghcr.io/v2/') {
        return Promise.resolve(new Response(null, {
          status: 401,
          headers: { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' },
        }));
      }
      if (target.startsWith('https://ghcr.io/token')) {
        tokenRequests++;
        return Promise.resolve(jsonResponse({ token: 'opaque', expires_in: 300 }));
      }
      return Promise.resolve(new Response(null, { status: 200, headers: { 'Docker-Content-Digest': 'sha256:' + 'f'.repeat(64) } }));
    });
    try {
      await checkRemoteManifest('ghcr.io', 'owner/longexp', 'latest');
      await checkRemoteManifest('ghcr.io', 'owner/longexp', 'latest');
      expect(tokenRequests).toBe(1);
    } finally {
      restore();
    }
  });
});

describe('RegistryCheckError', () => {
  test('is an Error subclass', () => {
    expect(new RegistryCheckError('x')).toBeInstanceOf(Error);
  });
});
describe('declaredVersionFields', () => {
  const cases: Array<[string, Record<string, string>, string | null, 'label' | 'tag' | null]> = [
    ['caddy:2-alpine', { 'org.opencontainers.image.version': 'v2.11.7' }, '2.11.7', 'label'],
    ['caddy:2-alpine', { 'org.opencontainers.image.version': '2.11.7+build.5' }, '2.11.7+build.5', 'label'],
    ['caddy:2-alpine', { 'org.opencontainers.image.version': '2024.11.0' }, '2024.11.0', 'tag'],
    ['caddy:2-alpine', {}, null, 'tag'],
    ['caddy:2.11.7-alpine', { 'org.opencontainers.image.version': '2.9.0' }, '2.9.0', 'tag'],
    ['example/app:latest', {}, null, null],
    ['example/app@sha256:' + 'a'.repeat(64), { 'org.opencontainers.image.version': '1.0.0' }, '1.0.0', null],
  ];

  for (const [image, labels, currentVersion, versionSource] of cases) {
    test(`derives ${JSON.stringify(versionSource)} for ${image} with ${JSON.stringify(labels)}`, () => {
      expect(declaredVersionFields(image, labels)).toEqual({ currentVersion, versionSource });
    });
  }
});

describe('checkImageUpdateWithMeta', () => {
  test('an unparseable ref lands in error with a null etag', async () => {
    const meta = await checkImageUpdateWithMeta('redis:', {}, null);
    expect(meta.summary.error).not.toBeNull();
    expect(meta.etag).toBeNull();
  });

  test('a 304 on the stored etag reports no update and keeps the pair when the digest matches', async () => {
    const etag = '"sha256:' + 'c'.repeat(64) + '"';
    const digest = 'sha256:' + 'a'.repeat(64);
    const { restore, fetchMock } = withFetch((url) => {
      if (String(url) === 'https://ghcr.io/v2/') return Promise.resolve(new Response(null, { status: 200 }));
      return Promise.resolve(new Response(null, { status: 304 }));
    });
    try {
      const meta = await checkImageUpdateWithMeta('ghcr.io/owner/app:latest', {}, digest, etag, digest);
      expect(meta.summary.updateAvailable).toBe(false);
      expect(meta.etag).toBe(etag);
      expect(meta.digest).toBe(digest);
      expect(fetchMock.mock.calls[1][1]?.method).toBe('HEAD');
      expect(fetchMock.mock.calls[1][1]?.headers).toMatchObject({ 'If-None-Match': etag });
    } finally {
      restore();
    }
  });

  test('a 304 is not honored when the stored digest no longer matches the containers', async () => {
    const etag = '"sha256:' + 'c'.repeat(64) + '"';
    const { restore, fetchMock } = withFetch((url) => {
      if (String(url) === 'https://ghcr.io/v2/') return Promise.resolve(new Response(null, { status: 200 }));
      return Promise.resolve(new Response(null, {
        status: 200,
        headers: { 'Docker-Content-Digest': 'sha256:' + 'b'.repeat(64), Etag: '"fresh"' },
      }));
    });
    try {
      const meta = await checkImageUpdateWithMeta(
        'ghcr.io/owner/app:latest',
        {},
        'sha256:' + 'a'.repeat(64),
        etag,
        'sha256:' + 'f'.repeat(64),
      );
      expect(meta.summary.updateAvailable).toBe(true);
      expect(meta.etag).toBeNull();
      expect(meta.digest).toBeNull();
      const head = fetchMock.mock.calls[1];
      expect(head[1]?.method).toBe('HEAD');
      expect((head[1]?.headers as Record<string, string>)['If-None-Match']).toBeUndefined();
    } finally {
      restore();
    }
  });

  test('a stored etag without a digest does a full HEAD once', async () => {
    const etag = '"sha256:' + 'c'.repeat(64) + '"';
    const { restore, fetchMock } = withFetch((url) => {
      if (String(url) === 'https://ghcr.io/v2/') return Promise.resolve(new Response(null, { status: 200 }));
      return Promise.resolve(new Response(null, {
        status: 200,
        headers: { 'Docker-Content-Digest': 'sha256:' + 'a'.repeat(64), Etag: '"fresh"' },
      }));
    });
    try {
      const meta = await checkImageUpdateWithMeta('ghcr.io/owner/app:latest', {}, 'sha256:' + 'a'.repeat(64), etag, null);
      expect(meta.summary.updateAvailable).toBe(false);
      expect(meta.etag).toBe('"fresh"');
      expect(meta.digest).toBe('sha256:' + 'a'.repeat(64));
      expect((fetchMock.mock.calls[1][1]?.headers as Record<string, string>)['If-None-Match']).toBeUndefined();
    } finally {
      restore();
    }
  });

  test('an available-update verdict stores no etag so a later 304 cannot flip it', async () => {
    const { restore } = withFetch((url) => {
      if (String(url) === 'https://ghcr.io/v2/') return Promise.resolve(new Response(null, { status: 200 }));
      return Promise.resolve(new Response(null, {
        status: 200,
        headers: { 'Docker-Content-Digest': 'sha256:' + 'b'.repeat(64), Etag: '"sha256:' + 'b'.repeat(64) + '"' },
      }));
    });
    try {
      const meta = await checkImageUpdateWithMeta('ghcr.io/owner/app:latest', {}, 'sha256:' + 'a'.repeat(64));
      expect(meta.summary.updateAvailable).toBe(true);
      expect(meta.etag).toBeNull();
    } finally {
      restore();
    }
  });

  test('an up-to-date verdict stores the registry etag', async () => {
    const digest = 'sha256:' + 'a'.repeat(64);
    const { restore } = withFetch((url) => {
      if (String(url) === 'https://ghcr.io/v2/') return Promise.resolve(new Response(null, { status: 200 }));
      return Promise.resolve(new Response(null, {
        status: 200,
        headers: { 'Docker-Content-Digest': digest, Etag: '"' + digest + '"' },
      }));
    });
    try {
      const meta = await checkImageUpdateWithMeta('ghcr.io/owner/app:latest', {}, digest);
      expect(meta.summary.updateAvailable).toBe(false);
      expect(meta.etag).toBe('"' + digest + '"');
    } finally {
      restore();
    }
  });

  test('a versioned tag check returns a null etag', async () => {
    const { restore } = withFetch((url) => {
      if (String(url) === 'https://ghcr.io/v2/') return Promise.resolve(new Response(null, { status: 200 }));
      return Promise.resolve(jsonResponse({ tags: ['1.0', '1.0.1'] }));
    });
    try {
      const meta = await checkImageUpdateWithMeta('ghcr.io/owner/app:1.0', {}, null);
      expect(meta.summary.updateAvailable).toBe(true);
      expect(meta.etag).toBeNull();
    } finally {
      restore();
    }
  });
});
