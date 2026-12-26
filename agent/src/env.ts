import { optional, readEnv, text, textOrEmpty, type EnvSpec } from './lib/env';

const operator = { setBy: 'operator', section: 'agent' } as const;

export const agentEnvSpecs = {
  AGENT_HOST_NAME: {
    ...operator,
    parse: (raw: string | undefined) => raw?.trim(),
    example: 'my-docker-host',
    comment: "Required. Must equal the host's name on the Hosts page. Tokens from the manager carry it, so a token for one host is refused by another.",
  },
  AGENT_TRUSTED_PUBKEY: {
    ...operator,
    ...optional,
    example: '{"kty":"OKP",...}',
    comment: "The manager's public key the agent trusts, inline or as a path to a file. Set one of the two. The Add Docker host dialog fills it in.",
  },
  AGENT_TRUSTED_PUBKEY_FILE: { ...operator, ...optional, example: '/run/secrets/agent-pubkey.json' },
  AGENT_PORT: { ...operator, default: '9090', parse: text, comment: 'Port the agent listens on. Defaults to {default}.' },
  DOCKER_HOST: {
    ...operator,
    ...optional,
    example: 'tcp://socket-proxy:2375',
    comment: 'Docker endpoint the agent reads. Use the socket proxy from the agent compose file. The agent will not start without it.',
  },
  TLS_CERT_PATH: {
    ...operator,
    ...optional,
    example: '/opt/homelab-manager/stacks/hlm-agent-tls/cert.pem',
    comment: 'Where the agent reads its certificate and key. The generated compose file sets both. Keep them as they are, because the manager writes the certificate there.',
  },
  TLS_KEY_PATH: { ...operator, ...optional, example: '/opt/homelab-manager/stacks/hlm-agent-tls/key.pem' },
  AGENT_IMAGE: {
    ...operator,
    ...optional,
    example: 'ghcr.io/jaredglaser/homelab-manager-agent:0.4',
    comment: 'The image the agent runs, so the dashboard can show which version each host is on. The generated .env sets it.',
  },
  AGENT_CONTAINER_NAME: {
    ...operator,
    default: 'hlm-agent',
    parse: textOrEmpty,
    comment: "The agent's own container name, used when it updates itself. Defaults to {default}. Change it only if you renamed the container.",
  },
  STACKS_DIR: {
    ...operator,
    default: '/opt/homelab-manager/stacks',
    parse: text,
    comment: 'Where stack files live inside the agent container. Defaults to {default}. To move them on the host, change HLM_STACKS_DIR instead.',
  },

  AGENT_VERSION: { setBy: 'image', ...optional },
  AGENT_SOURCE_HASH: { setBy: 'image', ...optional },
  HLM_UPDATE_TARGET_IMAGE: { setBy: 'updater', ...optional },
  HLM_UPDATE_CONTAINER: { setBy: 'updater', default: 'hlm-agent', parse: textOrEmpty },
  HLM_UPDATE_AGENT_PORT: { setBy: 'updater', default: '9090', parse: (raw: string | undefined, fallback: string) => Number(raw ?? fallback) },
  TMPDIR: { setBy: 'system', default: '/tmp', parse: textOrEmpty },
} satisfies Record<string, EnvSpec>;

export const agentEnv = readEnv(agentEnvSpecs);

export const agentImageVariables = Object.entries(agentEnvSpecs)
  .filter(([, spec]) => spec.setBy === 'image')
  .map(([name]) => name);

export const agentEnvEntry = (name: keyof typeof agentEnvSpecs, value: string) => `${name}=${value}`;
