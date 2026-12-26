import { describe, expect, test } from 'bun:test';
import { agentEnvSpecs } from '../env';
import { readEnv } from '../lib/env';

type Name = keyof typeof agentEnvSpecs;

describe('agentEnv', () => {
  test.each<[Name, string | undefined, unknown]>([
    ['AGENT_PORT', undefined, '9090'],
    ['AGENT_PORT', '', '9090'],
    ['AGENT_HOST_NAME', ' host ', 'host'],
    ['AGENT_CONTAINER_NAME', undefined, 'hlm-agent'],
    ['AGENT_CONTAINER_NAME', '', ''],
    ['STACKS_DIR', '', '/opt/homelab-manager/stacks'],
    ['HLM_UPDATE_AGENT_PORT', undefined, 9090],
    ['HLM_UPDATE_AGENT_PORT', '9191', 9191],
    ['TMPDIR', undefined, '/tmp'],
  ])('%s=%p is read as %p', (name, raw, expected) => {
    expect<unknown>(readEnv(agentEnvSpecs, () => ({ [name]: raw }))[name]).toEqual(expected);
  });
});
