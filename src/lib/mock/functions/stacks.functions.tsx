import type {
  StackSummary,
  StackDetail,
  StackDeployRecord,
  UIDeployRequest,
  DeployStatus,
  StackDriftKind,
  StackDriftReport,
  StackDriftResolution,
  StackDriftResolutionResult,
} from '@/types/stacks';
import type { ImageChangelog, ImageRelease, ImageUpdateSummary } from '@/types/image-updates';
import type { ManualCheckResult } from '@/lib/image-updates/manual-check';
import { constraintFromTag, normalizeVersion } from '@/lib/image-updates/version';
import { boundComposeLogs } from '@/lib/deploy/bounded-log-buffer';
import { cancelledDeployMessage } from '@/lib/errors/agent-messages';
import { failedDeployReason } from '@/lib/stacks/deploy-outcome-toast';
import { generateStackStatusEntry } from '@/lib/mock/generators/stacks';
import { stackStatusUpdates } from '@/lib/mock/live-updates';

const MOCK_STACKS: StackSummary[] = [
  // nas01
  {
    name: 'traefik',
    host: 'nas01',
    syncStatus: 'pending',
    deployMode: 'manual',
    lastDeployAt: new Date(Date.now() - 86_400_000).toISOString(),
    lastDeployStatus: 'succeeded',
    containerCount: 2, // traefik + nginx-proxy
    icon: 'traefik',
  },
  {
    name: 'plex',
    host: 'nas01',
    syncStatus: 'in_sync',
    deployMode: 'auto',
    lastDeployAt: new Date(Date.now() - 3_600_000).toISOString(),
    lastDeployStatus: 'succeeded',
    containerCount: 1,
    icon: 'plex',
  },
  {
    name: 'homeassistant',
    host: 'nas01',
    syncStatus: 'in_sync',
    deployMode: 'auto',
    lastDeployAt: new Date(Date.now() - 1_800_000).toISOString(),
    lastDeployStatus: 'succeeded',
    containerCount: 1,
    icon: 'home-assistant',
  },
  {
    name: 'monitoring',
    host: 'nas01',
    syncStatus: 'in_sync',
    deployMode: 'manual',
    lastDeployAt: new Date(Date.now() - 43_200_000).toISOString(),
    lastDeployStatus: 'succeeded',
    containerCount: 2, // grafana + postgres
    icon: 'grafana',
  },
  // server02
  {
    name: 'jellyfin',
    host: 'server02',
    syncStatus: 'in_sync',
    deployMode: 'auto',
    lastDeployAt: new Date(Date.now() - 7_200_000).toISOString(),
    lastDeployStatus: 'succeeded',
    containerCount: 1,
    icon: 'jellyfin',
  },
  {
    name: 'vaultwarden',
    host: 'server02',
    syncStatus: 'in_sync',
    deployMode: 'auto',
    lastDeployAt: new Date(Date.now() - 10_800_000).toISOString(),
    lastDeployStatus: 'succeeded',
    containerCount: 1,
    icon: 'vaultwarden',
  },
  {
    name: 'pihole',
    host: 'server02',
    syncStatus: 'failed',
    deployMode: 'auto',
    lastDeployAt: new Date(Date.now() - 7_200_000).toISOString(),
    lastDeployStatus: 'failed',
    containerCount: 1,
    icon: 'pi-hole',
  },
  {
    name: 'portainer',
    host: 'server02',
    syncStatus: 'in_sync',
    deployMode: 'manual',
    lastDeployAt: new Date(Date.now() - 21_600_000).toISOString(),
    lastDeployStatus: 'succeeded',
    containerCount: 1,
    icon: 'portainer',
  },
];

const MOCK_COMPOSE: Record<string, string> = {
  traefik: `services:
  traefik:
    image: traefik:v3
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    environment:
      - CF_DNS_API_TOKEN=\${CF_DNS_API_TOKEN}
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - traefik_data:/data
  nginx-proxy:
    image: nginx:latest
    restart: unless-stopped
    environment:
      - UPSTREAM_HOST=\${UPSTREAM_HOST}

volumes:
  traefik_data:
`,
  plex: `services:
  plex:
    image: plexinc/pms-docker:latest
    restart: unless-stopped
    network_mode: host
    environment:
      - PLEX_CLAIM=\${PLEX_CLAIM}
    volumes:
      - plex_config:/config
      - \${MEDIA_PATH}:/media

volumes:
  plex_config:
`,
  homeassistant: `services:
  homeassistant:
    image: homeassistant/home-assistant:stable
    restart: unless-stopped
    network_mode: host
    environment:
      - TZ=\${TZ}
    volumes:
      - ha_config:/config

volumes:
  ha_config:
`,
  monitoring: `services:
  grafana:
    image: grafana/grafana:latest
    restart: unless-stopped
    ports:
      - "3000:3000"
    environment:
      - GF_SECURITY_ADMIN_PASSWORD=\${GF_SECURITY_ADMIN_PASSWORD}
      - GF_DATABASE_URL=\${GF_DATABASE_URL}
    volumes:
      - grafana_data:/var/lib/grafana
  postgres:
    image: timescale/timescaledb:latest-pg16
    restart: unless-stopped
    environment:
      - POSTGRES_PASSWORD=\${POSTGRES_PASSWORD}
      - POSTGRES_DB=\${POSTGRES_DB}
    volumes:
      - pg_data:/var/lib/postgresql/data

volumes:
  grafana_data:
  pg_data:
`,
  jellyfin: `services:
  jellyfin:
    image: jellyfin/jellyfin:latest
    restart: unless-stopped
    ports:
      - "8096:8096"
    environment:
      - JELLYFIN_PublishedServerUrl=\${JELLYFIN_PublishedServerUrl}
    volumes:
      - jellyfin_config:/config
      - \${MEDIA_PATH}:/media

volumes:
  jellyfin_config:
`,
  vaultwarden: `services:
  vaultwarden:
    image: vaultwarden/server:latest
    restart: unless-stopped
    ports:
      - "8080:80"
    environment:
      - ADMIN_TOKEN=\${ADMIN_TOKEN}
      - DATABASE_URL=\${DATABASE_URL}
    volumes:
      - vw_data:/data

volumes:
  vw_data:
`,
  pihole: `services:
  pihole:
    image: pihole/pihole:2025.08.0
    restart: unless-stopped
    ports:
      - "53:53/udp"
      - "8053:80"
    environment:
      - WEBPASSWORD=\${WEBPASSWORD}
      - TZ=\${TZ}
    volumes:
      - pihole_data:/etc/pihole

volumes:
  pihole_data:
`,
  portainer: `services:
  portainer:
    image: portainer/portainer-ce:latest
    restart: unless-stopped
    ports:
      - "9443:9443"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - portainer_data:/data

volumes:
  portainer_data:
`,
};

const MOCK_DEPLOY_HISTORY: StackDeployRecord[] = [
  {
    id: 5,
    stack: 'plex',
    host: 'nas01',
    commitSha: 'b2c3d4e',
    envHash: 'jkl012',
    status: 'succeeded',
    trigger: 'ui',
    action: 'update',
    forceRecreate: false,
    logs: '$ docker compose pull --ignore-buildable\nplex Pulled\n$ docker compose up -d --remove-orphans\nContainer plex-app-1  Recreating\nContainer plex-app-1  Started\n',
    createdAt: new Date(Date.now() - 3_600_000 / 4).toISOString(),
  },
  {
    id: 4,
    stack: 'plex',
    host: 'nas01',
    commitSha: 'b2c3d4e',
    envHash: 'jkl012',
    status: 'pending',
    trigger: 'git_push',
    action: 'deploy',
    forceRecreate: false,
    logs: null,
    createdAt: new Date(Date.now() - 3_600_000 / 2).toISOString(),
  },
  {
    id: 3,
    stack: 'plex',
    host: 'homeserver',
    commitSha: 'a1b2c3d',
    envHash: 'abc123',
    status: 'succeeded',
    trigger: 'ui',
    action: 'deploy',
    forceRecreate: false,
    logs: '$ docker compose up -d --remove-orphans\nContainer plex-app-1  Running\n',
    createdAt: new Date(Date.now() - 3_600_000).toISOString(),
  },
  {
    id: 2,
    stack: 'plex',
    host: 'homeserver',
    commitSha: 'e4f5g6h',
    envHash: 'def456',
    status: 'succeeded',
    trigger: 'git_push',
    action: 'deploy',
    forceRecreate: false,
    logs: '$ docker compose up -d --remove-orphans\nContainer plex-app-1  Recreating\nContainer plex-app-1  Started\n',
    createdAt: new Date(Date.now() - 86_400_000).toISOString(),
  },
  {
    id: 1,
    stack: 'plex',
    host: 'homeserver',
    commitSha: 'i7j8k9l',
    envHash: 'ghi789',
    status: 'failed',
    trigger: 'ui',
    action: 'deploy',
    forceRecreate: false,
    logs: '$ docker compose up -d --remove-orphans\nError: image not found: plex:invalid-tag\n',
    createdAt: new Date(Date.now() - 172_800_000).toISOString(),
  },
];

export async function listStacks(): Promise<StackSummary[]> {
  return MOCK_STACKS;
}

export async function getStackDetail(opts: {
  data: { stackName: string };
}): Promise<StackDetail | null> {
  const stack = MOCK_STACKS.find((s) => s.name === opts.data.stackName);
  if (!stack) return null;

  const compose = MOCK_COMPOSE[stack.name] ?? '';
  const variableNames = Object.keys(MOCK_VARIABLE_VALUES[stack.name] ?? {});

  return {
    name: stack.name,
    host: stack.host,
    syncStatus: stack.syncStatus,
    deployMode: stack.deployMode,
    composeContent: compose,
    lastDeployCommitSha: 'a1b2c3d',
    currentCommitSha: stack.syncStatus === 'pending' ? 'x9y8z7w' : 'a1b2c3d',
    variableNames,
    envNames: variableNames,
    icon: stack.icon,
  };
}

const NOISY_DEPLOY_ERROR = 'Error response from daemon: pull access denied for plex, repository does not exist';

function noisyDeployOutput(lineCount: number): string {
  const output = Array.from({ length: lineCount }, (_, i) => `plex Pulling fs layer ${String(i).padStart(6, '0')} ${'#'.repeat(80)}`);
  return `${output.join('\n')}\n${NOISY_DEPLOY_ERROR}`;
}

/**
 * E2e hooks that make the next deploys fail: `window.__mockFailedDeployOutput` holds the output of Docker, and
 * `window.__mockNoisyDeployLines = N` stands for N lines of output with an error at the end.
 */
function mockFailedDeployOutput(): string | undefined {
  const hooks = globalThis as { __mockFailedDeployOutput?: string; __mockNoisyDeployLines?: number };
  return hooks.__mockFailedDeployOutput ?? (hooks.__mockNoisyDeployLines ? noisyDeployOutput(hooks.__mockNoisyDeployLines) : undefined);
}

/** Bounds and summarizes the output as the server does. */
function recordFailedDeploy(opts: { data: UIDeployRequest }, raw: string): { deployId: number; status: DeployStatus; logs: string } {
  const deployId = MOCK_DEPLOY_HISTORY.reduce((highest, record) => Math.max(highest, record.id), 0) + 1;
  const logs = boundComposeLogs(raw);
  MOCK_DEPLOY_HISTORY.unshift({
    id: deployId,
    stack: opts.data.stack,
    host: opts.data.host,
    commitSha: 'c0ffee1',
    envHash: 'noisy1',
    status: 'failed',
    trigger: 'ui',
    action: opts.data.action,
    forceRecreate: false,
    logs,
    createdAt: new Date().toISOString(),
  });
  stackStatusUpdates.emit({
    type: 'deploy_changed',
    stack: opts.data.stack,
    host: opts.data.host,
    outcome: { deployId, status: 'failed', action: opts.data.action, trigger: 'ui', message: failedDeployReason(raw, opts.data.host) },
  });
  return { deployId, status: 'in_progress', logs: 'Started' };
}

export async function triggerDeploy(opts: {
  data: UIDeployRequest;
}): Promise<{ deployId: number; status: DeployStatus; logs: string }> {
  // Simulate a short delay
  await new Promise((resolve) => setTimeout(resolve, 500));
  const failedOutput = mockFailedDeployOutput();
  if (opts.data.action === 'deploy' && failedOutput) return recordFailedDeploy(opts, failedOutput);
  const deployId = MOCK_DEPLOY_HISTORY.length + 1;
  stackStatusUpdates.emit({
    type: 'deploy_changed',
    stack: opts.data.stack,
    host: opts.data.host,
    outcome: { deployId, status: 'succeeded', action: opts.data.action, trigger: 'ui' },
  });
  return { deployId, status: 'in_progress', logs: 'Started' };
}

export async function resumeDeploy(opts: {
  data: { deployId: number };
}): Promise<{ deployId: number; status: DeployStatus; logs: string }> {
  const { deployId } = opts.data;
  const record = MOCK_DEPLOY_HISTORY.find((deploy) => deploy.id === deployId);
  if (record) {
    const { stack, host, action, trigger } = record;
    stackStatusUpdates.emit({ type: 'deploy_changed', stack, host, outcome: { deployId, status: 'succeeded', action, trigger } });
  }
  return { deployId, status: 'in_progress', logs: 'Started' };
}

export async function rejectDeploy(opts: {
  data: { deployId: number };
}): Promise<{ deployId: number }> {
  return { deployId: opts.data.deployId };
}

declare global {
  /** E2e hook: records that are listed before the sample ones, such as a running deploy. */
  var __mockDeploys: StackDeployRecord[] | undefined;
}

function mockDeploys(): StackDeployRecord[] {
  return [...(globalThis.__mockDeploys ?? []), ...MOCK_DEPLOY_HISTORY];
}

export function cancelDeploy(opts: {
  data: { deployId: number };
}): Promise<{ deployId: number }> {
  const { deployId } = opts.data;
  const record = mockDeploys().find((deploy) => deploy.id === deployId);
  if (record) {
    if (record.status === 'in_progress') record.logs = cancelledDeployMessage();
    record.status = 'cancelled';
    delete record.cancelState;
    stackStatusUpdates.emit({ type: 'deploy_changed', stack: record.stack, host: record.host });
  }
  return Promise.resolve({ deployId });
}

export async function getDeployHistory(opts: {
  data: { stackName: string; limit?: number };
}): Promise<StackDeployRecord[]> {
  const limit = opts.data.limit ?? 20;
  return mockDeploys()
    .filter((d) => d.stack === opts.data.stackName)
    .slice(0, limit);
}

export async function saveComposeFile(_opts: {
  data: { stackName: string; content: string };
}): Promise<{ commitSha: string }> {
  await new Promise((resolve) => setTimeout(resolve, 300));
  return { commitSha: 'mock' + Date.now().toString(36) };
}

const MOCK_VARIABLE_VALUES: Record<string, Record<string, string>> = {
  traefik: {
    CF_DNS_API_TOKEN: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
    UPSTREAM_HOST: 'nas01.lan',
  },
  plex: {
    PLEX_CLAIM: 'claim-xxxxxxxxxxxxxxxxxxxx',
    MEDIA_PATH: '/mnt/media',
  },
  homeassistant: {
    TZ: 'America/Chicago',
  },
  monitoring: {
    GF_SECURITY_ADMIN_PASSWORD: 'grafana-adm1n!',
    GF_DATABASE_URL: 'postgres://grafana:s3cr3t@postgres:5432/grafana',
    POSTGRES_PASSWORD: 's3cr3t',
    POSTGRES_DB: 'grafana',
  },
  jellyfin: {
    JELLYFIN_PublishedServerUrl: 'https://jellyfin.nas01.lan',
    MEDIA_PATH: '/mnt/media',
  },
  vaultwarden: {
    ADMIN_TOKEN: 'a3f8c1d2e4b7690f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f',
    DATABASE_URL: 'postgresql://vw:s3cr3t@db:5432/vaultwarden',
  },
  pihole: {
    WEBPASSWORD: 'pihole-adm1n!',
    TZ: 'America/Chicago',
  },
  portainer: {},
};

export async function getStackVariableValues(opts: {
  data: { stackName: string };
}): Promise<Record<string, string>> {
  return MOCK_VARIABLE_VALUES[opts.data.stackName] ?? {};
}

export async function setVariableValue(_opts: {
  data: { stackName: string; variableName: string; value: string };
}): Promise<void> {
  // No-op in demo mode
}

export async function deleteVariable(_opts: {
  data: { stackName: string; variableName: string };
}): Promise<void> {
  // No-op in demo mode
}

export async function listManagedHostNames(): Promise<string[]> {
  return [...new Set(MOCK_STACKS.map((s) => s.host))];
}

export async function createStack(_opts: {
  data: { stackName: string; host: string; autoDeploy: boolean };
}): Promise<{ commitSha: string }> {
  await new Promise((resolve) => setTimeout(resolve, 300));
  return { commitSha: 'mock' + Date.now().toString(36) };
}

export async function deleteStack(_opts: {
  data: { stackName: string; teardown: boolean };
}): Promise<{ commitSha: string }> {
  await new Promise((resolve) => setTimeout(resolve, 300));
  return { commitSha: 'mock' + Date.now().toString(36) };
}

export async function updateStackSettings(_opts: {
  data: { stackName: string; host: string; autoDeploy: boolean };
}): Promise<{ commitSha: string }> {
  await new Promise((resolve) => setTimeout(resolve, 300));
  return { commitSha: 'mock' + Date.now().toString(36) };
}

export async function ensureVariablesExist(_opts: {
  data: { stackName: string; variableNames: string[] };
}): Promise<void> {
  // No-op in demo mode
}

export async function controlStack(opts: {
  data:
    | { host: string; stack: string; action: 'start' | 'stop' | 'restart'; scope: 'stack' }
    | {
        host: string;
        stack: string;
        action: 'start' | 'stop' | 'restart';
        scope: 'service';
        service: string;
      };
}): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 300));
  const request = opts.data;
  const entry = generateStackStatusEntry(new Date(), request.host, request.stack);
  if (!entry) return;
  const status = request.action === 'stop' ? 'exited' : 'running';
  const containers = entry.containers.map((c) =>
    request.scope === 'service' && c.service !== request.service ? c : { ...c, status },
  );
  stackStatusUpdates.emit([{ ...entry, containers }]);
}

export async function scanDrift(): Promise<StackDriftReport> {
  return { items: [], summary: { total: 0, ghost: 0, untracked: 0, content: 0 }, scanErrors: [], hostAnomalies: [] };
}

export async function resolveDrift(opts: {
  data: { stack: string; host: string; kind: StackDriftKind; resolution: StackDriftResolution };
}): Promise<StackDriftResolutionResult> {
  await new Promise((resolve) => setTimeout(resolve, 300));
  return {
    ...opts.data,
    recoveryCommitSha: null,
    commitSha: null,
    deployId: null,
    deployStatus: null,
    deployLogs: null,
  };
}

function imagesFromCompose(stackName: string): string[] {
  const compose = MOCK_COMPOSE[stackName] ?? '';
  return [...compose.matchAll(/^\s*image:\s*(\S+)$/gm)].map((match) => match[1]);
}

function tagOfImage(image: string): string | null {
  const slash = image.lastIndexOf('/');
  const colon = image.lastIndexOf(':');
  return colon > slash ? image.slice(colon + 1) : null;
}

const MOCK_SOURCE_REPOS: Record<string, string> = {
  'traefik:v3': 'traefik/traefik',
  'nginx:latest': 'nginx/nginx',
  'pihole/pihole:2025.08.0': 'pi-hole/pi-hole',
};

const mockCheckedImages = new Set<string>();

function buildUpdateSummary(image: string): ImageUpdateSummary {
  const currentTag = tagOfImage(image);
  const parsed = currentTag !== null ? normalizeVersion(currentTag) : null;
  const constraint = currentTag !== null ? constraintFromTag(currentTag) : null;
  // pihole's calendar tag has no version label in the mock, so the demo
  // exercises the Version-unknown badge; the second check flips its verdict
  // so the stale-verdict confirm flow is reachable.
  const flipped = image === 'pihole/pihole:2025.08.0' && mockCheckedImages.has(image);
  if (parsed === null || constraint === null) {
    // nginx:latest simulates a moved registry digest. Other floating tags stay
    // inconclusive (no digest in inventory).
    const floatingUpdate = image === 'nginx:latest';
    return {
      image,
      currentTag,
      latestMatchingTag: null,
      latestOverallTag: '1.29.3',
      updateAvailable: floatingUpdate ? true : null,
      sourceRepo: MOCK_SOURCE_REPOS[image] ?? null,
      currentVersion: null,
      versionSource: null,
      checkedAt: new Date().toISOString(),
      error: null,
    };
  }
  if (parsed.patch !== null && !flipped) {
    const versionSource = image === 'pihole/pihole:2025.08.0' ? 'tag' as const : 'label' as const;
    return {
      image,
      currentTag,
      latestMatchingTag: currentTag,
      latestOverallTag: currentTag,
      updateAvailable: false,
      sourceRepo: MOCK_SOURCE_REPOS[image] ?? null,
      currentVersion: versionSource === 'label' ? currentTag : null,
      versionSource,
      checkedAt: new Date().toISOString(),
      error: null,
    };
  }
  const newer = parsed.minor === null ? `${parsed.major}.9.4` : `${parsed.major}.${parsed.minor}.9`;
  const latestMatchingTag = parsed.raw.startsWith('v') ? `v${newer}` : newer;
  // pihole exercises the Version-unknown badge: no declared version, guessed from the tag.
  const versionSource = image === 'pihole/pihole:2025.08.0' ? 'tag' as const : 'label' as const;
  return {
    image,
    currentTag,
    latestMatchingTag,
    latestOverallTag: latestMatchingTag,
    updateAvailable: true,
    sourceRepo: MOCK_SOURCE_REPOS[image] ?? null,
    currentVersion: versionSource === 'label' ? currentTag : null,
    versionSource,
    checkedAt: new Date().toISOString(),
    error: null,
  };
}

export async function getImageUpdateInfo(opts: {
  data: { stack: string; host: string };
}): Promise<ImageUpdateSummary[]> {
  const images = [...new Set(imagesFromCompose(opts.data.stack))];
  const summaries = images.map(buildUpdateSummary);
  for (const summary of summaries) mockCheckedImages.add(summary.image);
  return summaries;
}

export async function checkImageUpdates(opts: {
  data: { stack: string; host: string; image?: string };
}): Promise<ManualCheckResult> {
  const all = [...new Set(imagesFromCompose(opts.data.stack))];
  const target = opts.data.image === undefined ? all : all.filter((image) => image === opts.data.image);
  const summaries = target.map(buildUpdateSummary);
  for (const summary of summaries) mockCheckedImages.add(summary.image);
  return {
    summaries,
    checked: summaries.length,
    failed: 0,
  };
}

const MOCK_CHANGELOG_BODY = [
  '### Highlights',
  '',
  '- Faster startup on hosts with many containers',
  '- Fixed a memory leak in the metrics exporter',
  '',
  '```yaml',
  'services:',
  '  app:',
  '    image: example-org/mock-app:3.5.2',
  '```',
  '',
  'See the **upgrade guide** before updating from *older* majors.',
].join('\n');

const MOCK_RELEASES: ImageRelease[] = [
  {
    tagName: 'v3.5.2',
    name: 'v3.5.2',
    publishedAt: new Date(Date.now() - 7 * 86_400_000).toISOString(),
    url: 'https://github.com/example-org/mock-app/releases/tag/v3.5.2',
    body: MOCK_CHANGELOG_BODY,
    prerelease: false,
  },
  {
    tagName: 'v3.5.1',
    name: 'v3.5.1',
    publishedAt: new Date(Date.now() - 21 * 86_400_000).toISOString(),
    url: 'https://github.com/example-org/mock-app/releases/tag/v3.5.1',
    body: '### Fixes\n\n- Fixed a crash when the config file was read-only',
    prerelease: false,
  },
  {
    tagName: 'v3.5.0',
    name: 'v3.5.0',
    publishedAt: new Date(Date.now() - 45 * 86_400_000).toISOString(),
    url: 'https://github.com/example-org/mock-app/releases/tag/v3.5.0',
    body: '### New features\n\n1. Prometheus metrics endpoint\n2. Structured JSON logging',
    prerelease: false,
  },
  {
    tagName: 'v4.0.0-rc.1',
    name: 'v4.0.0-rc.1',
    publishedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    url: 'https://github.com/example-org/mock-app/releases/tag/v4.0.0-rc.1',
    body: '### Breaking changes\n\n- Configuration keys renamed',
    prerelease: true,
  },
];

export async function getImageChangelog(opts: {
  data: { stack: string; host: string; image: string };
}): Promise<ImageChangelog> {
  return {
    image: opts.data.image,
    sourceRepo: 'example-org/mock-app',
    releases: MOCK_RELEASES,
    error: null,
  };
}
