import '@tanstack/react-start/server-only';
// The dev server cannot resolve the @homelab-manager/agent alias, and it loads this file for every page.
// eslint-disable-next-line @typescript-eslint/no-restricted-imports
import { envEntriesStartingWith, optional, readEnv, text, type EnvFileEntry, type EnvSpec } from '../../../agent/src/lib/env';

const operator = { setBy: 'operator', active: true } as const;
const operatorCommented = { setBy: 'operator' } as const;
const developer = { setBy: 'developer' } as const;

const isExactlyTrue = (raw: string | undefined, fallback: string) => (raw ?? fallback) === 'true';

const leadingInteger = (raw: string | undefined, fallback: string) => parseInt(raw || fallback, 10);

const trimmedOrEmpty = (raw: string | undefined, fallback: string) => (raw ?? fallback).trim();

function booleanOrDefault(raw: string | undefined, fallback: string): boolean {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return fallback === 'true';
}

function positiveIntegerOrDefault(raw: string | undefined, fallback: string): number {
  const n = Number(raw || fallback);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : Number(fallback);
}

function sessionTtlHours(raw: string | undefined, fallback: string): number {
  const value = raw ?? fallback;
  const hours = Number.parseInt(value, 10);
  if (!/^\d+$/.test(value) || !Number.isFinite(hours) || hours <= 0) {
    throw new Error('SESSION_TTL_HOURS must be a positive integer');
  }
  return hours;
}

export const DEFAULT_REFRESH_INTERVAL_MS = 12 * 60 * 60_000;

function refreshIntervalMs(raw: string | undefined, fallback: string): number {
  const parsed = Number(raw ?? fallback);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`IMAGE_UPDATE_REFRESH_INTERVAL_MS must be a positive integer number of milliseconds, got "${raw ?? fallback}".`);
  }
  return parsed;
}

const REGISTRY_HOST_PATTERN = /^[a-z0-9][a-z0-9.-]*(?::\d{1,5})?$/;

function extraRegistries(raw = ''): string[] {
  const entries = raw.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  return entries.map((entry) => {
    if (!REGISTRY_HOST_PATTERN.test(entry.toLowerCase())) {
      throw new Error(
        'IMAGE_UPDATE_EXTRA_REGISTRIES entry "' + entry + '" is not a valid registry host. ' +
          'Use comma-separated hostnames with an optional port, for example IMAGE_UPDATE_EXTRA_REGISTRIES="nas.lan:5000,registry.home.arpa"',
      );
    }
    return entry.toLowerCase();
  });
}

/** Every variable the web server and the worker read. .env.example is generated from this and agent/src/env.ts, in this order: run `bun run env:example`. */
export const serverEnvSpecs = {
  POSTGRES_HOST: { ...operator, section: 'postgres', default: 'localhost', parse: text },
  POSTGRES_PORT: { ...operator, section: 'postgres', default: '5432', parse: leadingInteger },
  POSTGRES_DB: { ...operator, section: 'postgres', default: 'homelab', parse: text },
  POSTGRES_USER: { ...operator, section: 'postgres', default: 'homelab', parse: text },
  POSTGRES_PASSWORD: { ...operator, section: 'postgres', default: '', parse: text, example: 'changeme' },
  POSTGRES_SSL: { ...operator, section: 'postgres', default: 'false', parse: isExactlyTrue },
  POSTGRES_SSL_REJECT_UNAUTHORIZED: {
    ...operator,
    section: 'postgres',
    default: 'true',
    parse: booleanOrDefault,
    comment: `Verify the PostgreSQL server's TLS certificate when POSTGRES_SSL is enabled.
Defaults to "{default}". Set to "false" ONLY for self-signed certificates: this
disables chain validation and exposes the connection to MITM attacks.`,
  },
  POSTGRES_POOL_SIZE: { ...operator, section: 'postgres', default: '10', parse: leadingInteger },

  WORKER_DOCKER_ENABLED: { ...operator, section: 'worker', default: 'false', parse: isExactlyTrue, example: 'true' },
  WORKER_COLLECTION_INTERVAL_MS: { ...operator, section: 'worker', default: '1000', parse: leadingInteger },
  WORKER_LOCALHOST_AGENT: {
    ...operatorCommented,
    section: 'worker',
    ...optional,
    example: 'hlm-agent',
    comment: 'Hostname the worker uses for an agent whose URL is localhost, such as hlm-agent when the agent runs on the same Docker host. Without it, localhost means the worker container itself.',
  },
  WORKER_ALLOW_INSECURE_AGENTS: {
    ...developer,
    section: 'dockerMonitoring',
    default: 'false',
    parse: isExactlyTrue,
    example: 'true',
    unquoted: true,
    comment: `WORKER_ALLOW_INSECURE_AGENTS (worker-side, dev only): let the worker collect
from agents whose URL is plain http://. Production agents flip to https
after TLS provisioning; the worker skips http:// hosts without this.`,
  },

  GIT_REPOS_DIR: { ...operator, section: 'stacks', default: '/data/repos', parse: text, example: './data/repos' },
  IMAGE_UPDATE_EXTRA_REGISTRIES: {
    ...operatorCommented,
    section: 'stacks',
    parse: extraRegistries,
    example: 'nas.lan:5000,registry.home.arpa',
    comment: `Registry update checks for stack images only query registries on a built-in
allowlist (docker.io, ghcr.io, quay.io, gcr.io, registry.k8s.io, lscr.io).
To check images hosted on another registry, add its hostname here. Entries
must be HTTPS-reachable because the registry token flow requires it. A
malformed entry does not fail startup: image update checks refuse to run
and every check reports the error until the variable is fixed.`,
  },
  IMAGE_UPDATE_REFRESH_INTERVAL_MS: {
    ...operatorCommented,
    section: 'stacks',
    default: String(DEFAULT_REFRESH_INTERVAL_MS),
    parse: refreshIntervalMs,
    comment: `How often the scheduled image update refresher re-checks every stack image
against its registry (milliseconds). Defaults to {default} (12 hours). The
schedule is wall-clock anchored (tracked via checked_at in the DB), so server
restarts do not reset it. A malformed value fails the refresher at startup;
panel reads then fall back to the default interval.`,
  },
  DEPLOY_WATCHDOG_INTERVAL_MS: {
    ...operatorCommented,
    section: 'stacks',
    default: '120000',
    parse: positiveIntegerOrDefault,
    comment: 'Deploy watchdog: fails deploys stuck in "in_progress" past the threshold.',
  },
  // Above the agent's 15 minute update budget (10 minute pull and 5 minute up), so an image update still pulling is not failed.
  DEPLOY_WATCHDOG_TIMEOUT_MINUTES: { ...operatorCommented, section: 'stacks', default: '20', parse: positiveIntegerOrDefault },

  MASTER_KEY: {
    ...operator,
    section: 'masterKey',
    ...optional,
    example: '',
    comment: `Master encryption key for stack secrets and per-agent keypairs.
Generate with: openssl rand -base64 32
Either MASTER_KEY (inline base64) or MASTER_KEY_FILE (path to a file with base64) must be set.`,
  },
  MASTER_KEY_FILE: { ...operatorCommented, section: 'masterKey', ...optional, example: '/var/lib/homelab-manager/master.key' },

  HOMELAB_DEV_SEED: {
    ...developer,
    active: true,
    section: 'devSeed',
    default: 'false',
    parse: isExactlyTrue,
    comment: `Local-dev-only seeder: provisions a "localhost" managed host and dev keypair on first run.
Agent reads the public JWK from data/dev-agent-pubkey.json (volume-mounted by docker-compose.local.yml).
Enabled by docker-compose.local.yml; leave disabled here to avoid accidental provisioning.`,
  },
  DEV_HOST_NAME: {
    ...developer,
    section: 'devSeed',
    default: 'localhost',
    parse: text,
    comment: "Name the seeder gives the host. Defaults to {default}. It must equal the agent's AGENT_HOST_NAME, which docker-compose.local.yml sets to localhost.",
  },
  DEV_AGENT_PUBKEY_FILE: {
    ...developer,
    section: 'devSeed',
    default: './data/dev-agent-pubkey.json',
    parse: text,
    comment: "Where the seeder writes the agent's public key. Defaults to {default}. The local agent reads that file, so if you change this, change AGENT_TRUSTED_PUBKEY_FILE and its mount in docker-compose.local.yml to match.",
  },

  AUTH_DISABLED: {
    ...operator,
    section: 'auth',
    ...optional,
    example: 'true',
    comment: `Auth: required by default. AUTH_DISABLED=true (also accepts 1/yes/on) is the
explicit opt-out for trusted networks. Unrecognized values and the removed
legacy AUTH_ENABLED variable fail startup instead of silently opening the app.
This dev template ships with auth disabled so bun dev works before the Pocket ID
seeder has run. Remove this line in production and configure OIDC below.`,
  },
  AUTH_ENABLED: { setBy: 'nobody', ...optional },
  OIDC_ISSUER_URL: { ...operatorCommented, section: 'oidc', ...optional, example: 'https://pocketid.example.com' },
  OIDC_CLIENT_ID: { ...operatorCommented, section: 'oidc', ...optional, example: 'homelab-manager' },
  OIDC_CLIENT_SECRET: { ...operatorCommented, section: 'oidc', ...optional, example: 'replace-with-client-secret' },
  OIDC_REDIRECT_URI: { ...operatorCommented, section: 'oidc', ...optional, example: 'http://localhost:3000/api/auth/callback' },
  SESSION_TTL_HOURS: { ...operator, section: 'session', default: '8', parse: sessionTtlHours },
  OIDC_ROLE_ADMIN: { ...operator, section: 'roles', default: 'homelab-admins', parse: trimmedOrEmpty },
  OIDC_ROLE_OPERATOR: { ...operator, section: 'roles', default: 'homelab-operators', parse: trimmedOrEmpty },
  OIDC_ROLE_VIEWER: { ...operator, section: 'roles', default: 'homelab-viewers', parse: trimmedOrEmpty },
} satisfies Record<string, EnvSpec>;

export const serverEnv = readEnv(serverEnvSpecs);

export const masterKeyEntries = () => envEntriesStartingWith('MASTER_KEY');

/** Lines .env.example needs for variables no code reads by name: the compose files read them, or master-key.ts finds them by pattern. */
export const otherEnvFileEntries: Record<string, EnvFileEntry> = {
  WEB_PORT: { section: 'web', active: true, example: '3000' },
  MASTER_KEY_v2: {
    section: 'masterKey',
    example: '',
    comment: 'To rotate the master key, add the new key as MASTER_KEY_v2 (or MASTER_KEY_FILE_v2) and keep the old one. See Master Key Rotation in self-hosting/README.md.',
  },
  COMPOSE_PROFILES: {
    section: 'composeProfiles',
    active: true,
    unquoted: true,
    example: 'management,oidc',
    comment: `Start management profile services (agent, socket-proxy) and Pocket ID for local OIDC dev.
Remove "oidc" if you don't need the local Pocket ID instance.`,
  },
  POCKET_ID_API_KEY: {
    section: 'pocketId',
    active: true,
    unquoted: true,
    example: 'dev-static-api-key-32chars!!!!!',
    comment: `Pocket ID local dev OIDC provider (oidc profile only).
The seeder uses STATIC_API_KEY to provision groups, users, and an OIDC client, then writes
.env.development.local (auto-loaded by bun dev) and data/dev-oidc-logins.txt (one-time login URLs).
These values are dev-only; rotate them in any non-local environment.`,
  },
  POCKET_ID_ENCRYPTION_KEY: { section: 'pocketId', active: true, unquoted: true, example: 'dev-only-encrypt-key-32chars!!!!' },
};
