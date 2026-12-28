import { describe, expect, test } from 'bun:test';
import { readEnv } from '@homelab-manager/agent/lib/env';
import { DEFAULT_REFRESH_INTERVAL_MS, serverEnvSpecs } from '../env';

type Name = keyof typeof serverEnvSpecs;

const read = (name: Name, raw?: string) => readEnv(serverEnvSpecs, () => ({ [name]: raw }))[name];

describe('serverEnv', () => {
  test.each<[Name, string | undefined, unknown]>([
    ['POSTGRES_HOST', '', 'localhost'],
    ['POSTGRES_PORT', undefined, 5432],
    ['POSTGRES_PORT', '', 5432],
    ['POSTGRES_PORT', '5433abc', 5433],
    ['POSTGRES_SSL', 'TRUE', false],
    ['POSTGRES_SSL', 'true', true],
    ['POSTGRES_SSL_REJECT_UNAUTHORIZED', undefined, true],
    ['POSTGRES_SSL_REJECT_UNAUTHORIZED', 'junk', true],
    ['POSTGRES_SSL_REJECT_UNAUTHORIZED', ' FALSE ', false],
    ['POSTGRES_SSL_REJECT_UNAUTHORIZED', '0', false],
    ['WORKER_DOCKER_ENABLED', undefined, false],
    ['DEPLOY_WATCHDOG_INTERVAL_MS', 'junk', 120_000],
    ['DEPLOY_WATCHDOG_INTERVAL_MS', '-5', 120_000],
    ['DEPLOY_WATCHDOG_TIMEOUT_MINUTES', '7.9', 7],
    ['SESSION_TTL_HOURS', undefined, 8],
    ['OIDC_ROLE_ADMIN', undefined, 'homelab-admins'],
    ['OIDC_ROLE_ADMIN', ' ', ''],
    ['IMAGE_UPDATE_REFRESH_INTERVAL_MS', undefined, DEFAULT_REFRESH_INTERVAL_MS],
    ['IMAGE_UPDATE_REFRESH_INTERVAL_MS', '3600000', 3_600_000],
    ['IMAGE_UPDATE_EXTRA_REGISTRIES', undefined, []],
    ['IMAGE_UPDATE_EXTRA_REGISTRIES', '  ', []],
    ['IMAGE_UPDATE_EXTRA_REGISTRIES', ' nas.lan:5000 , Registry.home.arpa ,,', ['nas.lan:5000', 'registry.home.arpa']],
  ])('%s=%p is read as %p', (name, raw, expected) => {
    expect<unknown>(read(name, raw)).toEqual(expected);
  });

  test.each<[Name, string]>([
    ...['', '0', '-1', '1.5', '8h'].map((raw): [Name, string] => ['SESSION_TTL_HOURS', raw]),
    ...['', '0', '-1', '1.5', 'twelve'].map((raw): [Name, string] => ['IMAGE_UPDATE_REFRESH_INTERVAL_MS', raw]),
    ...['nas.lan:5000:6000', 'https://nas.lan'].map((raw): [Name, string] => ['IMAGE_UPDATE_EXTRA_REGISTRIES', raw]),
  ])('%s=%p is refused with the name in the message', (name, raw) => {
    expect(() => read(name, raw)).toThrow(name);
  });

  test('a malformed registry is refused with the fix-it copy', () => {
    expect(() => read('IMAGE_UPDATE_EXTRA_REGISTRIES', 'nas lan:5000')).toThrow(
      'IMAGE_UPDATE_EXTRA_REGISTRIES entry "nas lan:5000" is not a valid registry host. ' +
        'Use comma-separated hostnames with an optional port, for example IMAGE_UPDATE_EXTRA_REGISTRIES="nas.lan:5000,registry.home.arpa"',
    );
  });
});
