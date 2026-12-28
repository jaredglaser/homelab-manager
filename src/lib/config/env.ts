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

/** Every variable the web server and the worker read. `.env.example` is generated from this, in this order: run `bun run env:example`. */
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
    comment: `Check the server's certificate when POSTGRES_SSL is on. Set to "false" ONLY for a self-signed certificate:
that turns the check off, so someone on the network can pose as the database (MITM).`,
  },
  POSTGRES_POOL_SIZE: { ...operator, section: 'postgres', default: '10', parse: leadingInteger },

  WORKER_DOCKER_ENABLED: { ...operator, section: 'worker', default: 'false', parse: isExactlyTrue, example: 'true' },
  WORKER_COLLECTION_INTERVAL_MS: { ...operator, section: 'worker', default: '1000', parse: leadingInteger },
  WORKER_LOCALHOST_AGENT: {
    ...operatorCommented,
    section: 'worker',
    ...optional,
    example: 'hlm-agent',
    comment: `Name the worker uses in place of localhost in an agent's URL. Set it when that agent runs on the same
Docker host, because localhost there means the worker's own container.`,
  },
  WORKER_ALLOW_INSECURE_AGENTS: {
    ...developer,
    section: 'development',
    default: 'false',
    parse: isExactlyTrue,
    example: 'true',
    unquoted: true,
    comment: 'Let the worker collect from agents over plain http://. Without it, the worker skips them.',
  },

  GIT_REPOS_DIR: { ...operator, section: 'stacks', default: '/data/repos', parse: text, example: './data/repos' },
  IMAGE_UPDATE_EXTRA_REGISTRIES: {
    ...operatorCommented,
    section: 'stacks',
    parse: extraRegistries,
    example: 'nas.lan:5000,registry.home.arpa',
    comment: `Registries to check for image updates besides docker.io, ghcr.io, quay.io, gcr.io, registry.k8s.io and lscr.io.
Each must answer over HTTPS. A malformed entry stops every check until you fix it.`,
  },
  IMAGE_UPDATE_REFRESH_INTERVAL_MS: {
    ...operatorCommented,
    section: 'stacks',
    default: String(DEFAULT_REFRESH_INTERVAL_MS),
    parse: refreshIntervalMs,
    comment: 'How often to check every stack image for updates, in milliseconds. 43200000 is 12 hours.',
  },
  DEPLOY_WATCHDOG_INTERVAL_MS: {
    ...operatorCommented,
    section: 'stacks',
    default: '120000',
    parse: positiveIntegerOrDefault,
    comment: 'How often to look for stuck deploys, in milliseconds, and after how many minutes to mark one as failed.',
  },
  // Above the agent's 15 minute update budget (10 minute pull and 5 minute up), so an image update still pulling is not failed.
  DEPLOY_WATCHDOG_TIMEOUT_MINUTES: { ...operatorCommented, section: 'stacks', default: '20', parse: positiveIntegerOrDefault },

  MASTER_KEY: {
    ...operator,
    section: 'masterKey',
    ...optional,
    example: '',
    comment: `Encrypts stored secrets and keys. Generate with: openssl rand -base64 32
Set this, or MASTER_KEY_FILE with the path to a file that holds it. If you lose the key, the stored secrets are lost.`,
  },
  MASTER_KEY_FILE: { ...operatorCommented, section: 'masterKey', ...optional, example: '/var/lib/homelab-manager/master.key' },

  HOMELAB_DEV_SEED: {
    ...developer,
    active: true,
    section: 'development',
    default: 'false',
    parse: isExactlyTrue,
    comment: 'Adds a "localhost" Docker host and its keypair on first run. docker-compose.local.yml turns it on, so leave it off here.',
  },
  DEV_HOST_NAME: {
    ...developer,
    section: 'development',
    default: 'localhost',
    parse: text,
    comment: 'Name of that host. It must equal AGENT_HOST_NAME in docker-compose.local.yml.',
  },
  DEV_AGENT_PUBKEY_FILE: {
    ...developer,
    section: 'development',
    default: './data/dev-agent-pubkey.json',
    parse: text,
    comment: "Where the agent's public key is written. If you change it, change the agent's key path in docker-compose.local.yml too.",
  },

  AUTH_DISABLED: {
    ...operator,
    section: 'auth',
    ...optional,
    example: 'true',
    comment: `Turns login off, so that bun dev works right after setup. Use it only on a network you trust.
In production, remove this line and set the OIDC values below.`,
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
    comment: 'To rotate the key, add the new one as MASTER_KEY_v2 (or MASTER_KEY_FILE_v2) and keep the old one.\nSteps: Master Key Rotation in self-hosting/README.md.',
  },
  COMPOSE_PROFILES: {
    section: 'development',
    active: true,
    unquoted: true,
    example: 'management,oidc',
    comment: 'Extra services a direct docker compose call starts: the local agent (management) and Pocket ID (oidc).\nThe dev:local scripts always start both.',
  },
  POCKET_ID_API_KEY: {
    section: 'development',
    active: true,
    unquoted: true,
    example: 'dev-static-api-key-32chars!!!!!',
    comment: 'Keys for the local Pocket ID, see docs/dev-oidc.md. Use new ones anywhere but on your own machine.',
  },
  POCKET_ID_ENCRYPTION_KEY: { section: 'development', active: true, unquoted: true, example: 'dev-only-encrypt-key-32chars!!!!' },
};
