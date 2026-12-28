import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readEnv } from '@homelab-manager/agent/lib/env';
import { load, YAML11_SCHEMA } from 'js-yaml';
import { serverEnvSpecs } from '@/lib/config/env';

const root = join(import.meta.dir, '..', '..');
const read = (path: string) => readFileSync(join(root, path), 'utf-8');

test('the guide downloads the compose file of the released version, which release-please updates', () => {
  const version = read('version.txt').trim();
  const marked = read('self-hosting/README.md')
    .split('<!-- x-release-please-start-version -->')
    .slice(1)
    .map((part) => part.split('<!-- x-release-please-end -->')[0]);

  expect(marked.join('')).toContain(`curl -fO https://raw.githubusercontent.com/jaredglaser/homelab-manager/v${version}/self-hosting/docker-compose.yml`);
  expect([...marked.join('').matchAll(/\d+\.\d+\.\d+/g)].map(([found]) => found)).toEqual(marked.map(() => version));
});

describe('the self-hosting compose file', () => {
  const { services } = load(read('self-hosting/docker-compose.yml'), { schema: YAML11_SCHEMA }) as {
    services: Record<string, { environment: Record<string, string | number> }>;
  };
  const readBy = (section: string) => {
    if (section === 'postgres' || section === 'masterKey') return ['web', 'worker'];
    return [section === 'worker' ? 'worker' : 'web'];
  };
  const forOperators = Object.entries(serverEnvSpecs).flatMap(([name, spec]) =>
    spec.setBy === 'operator' ? readBy(spec.section).map((service): [string, keyof typeof serverEnvSpecs] => [service, name as keyof typeof serverEnvSpecs]) : [],
  );

  test.each(forOperators)('gives %s a usable %s when .env does not set it', (service, name) => {
    const { environment } = services[service];
    expect(environment).toHaveProperty(name);
    const unset = String(environment[name]).replace(/^\$\{\w+:[-?](.*)\}$/, '$1');
    const env = readEnv(serverEnvSpecs, () => ({ [name]: unset }));
    expect(() => env[name]).not.toThrow();
  });
});
