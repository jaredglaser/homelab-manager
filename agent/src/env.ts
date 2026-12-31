import { optional, readEnv, text, textOrEmpty, type EnvSpec } from './lib/env';

const operator = { setBy: 'operator' } as const;

/** Every variable the agent reads. The table under Agent Environment in self-hosting/README.md is generated from this: run `bun run env:example` in the repo root. */
export const agentEnvSpecs = {
  AGENT_HOST_NAME: {
    ...operator,
    parse: (raw: string | undefined) => raw?.trim(),
    example: 'my-docker-host',
    description:
      "**Required.** Must equal the host's name on the **Hosts** page, under **Docker hosts**. Tokens from the manager carry this name as the `aud` claim, so a token for one host is refused by another. The agent exits at startup if it is unset.",
  },
  AGENT_TRUSTED_PUBKEY: {
    ...operator,
    ...optional,
    example: '{"kty":"OKP",...}',
    description: "The manager's Ed25519 public key (JWK) that the agent checks requests against. The generated .env sets it. Set this or `AGENT_TRUSTED_PUBKEY_FILE`.",
  },
  AGENT_TRUSTED_PUBKEY_FILE: {
    ...operator,
    ...optional,
    example: '/run/secrets/agent-pubkey.json',
    description: 'Path to a file that holds the public key. It wins when both are set.',
  },
  AGENT_PORT: { ...operator, default: '9090', parse: text, description: 'Port the agent listens on.' },
  DOCKER_HOST: {
    ...operator,
    ...optional,
    example: 'tcp://socket-proxy:2375',
    description: 'Docker endpoint the agent reads. Use the socket proxy from the generated compose file. The agent will not start without it.',
  },
  TLS_CERT_PATH: {
    ...operator,
    ...optional,
    example: '/opt/homelab-manager/stacks/hlm-agent-tls/cert.pem',
    description: 'Where the agent reads its certificate. The generated compose file sets it. Keep it as it is, because the agent writes the certificate there when the dashboard sets up TLS.',
  },
  TLS_KEY_PATH: {
    ...operator,
    ...optional,
    example: '/opt/homelab-manager/stacks/hlm-agent-tls/key.pem',
    description: "Where the agent reads the certificate's key. Set both paths or neither: with only one, the agent stops at startup.",
  },
  AGENT_IMAGE: {
    ...operator,
    ...optional,
    example: 'ghcr.io/jaredglaser/homelab-manager-agent:latest',
    description: 'The image the agent runs, so the dashboard can show which version each host is on. The generated .env sets it.',
  },
  AGENT_CONTAINER_NAME: {
    ...operator,
    default: 'hlm-agent',
    parse: textOrEmpty,
    description: "The agent's own container name, used when it updates itself. Change it only if you renamed the container.",
  },
  STACKS_DIR: {
    ...operator,
    default: '/opt/homelab-manager/stacks',
    parse: text,
    description: 'Where stack files live inside the agent container. To move them on the host, change `HLM_STACKS_DIR` in the generated .env instead.',
  },

  AGENT_VERSION: { setBy: 'image', ...optional },
  AGENT_SOURCE_HASH: { setBy: 'image', ...optional },
  HLM_UPDATE_TARGET_IMAGE: { setBy: 'updater', ...optional },
  HLM_UPDATE_CONTAINER: { setBy: 'updater', default: 'hlm-agent', parse: textOrEmpty },
  HLM_UPDATE_AGENT_PORT: { setBy: 'updater', default: '9090', parse: (raw: string | undefined, fallback: string) => Number(raw ?? fallback) },
  DOCKER_CONFIG: { setBy: 'system', ...optional },
  NO_PROXY: { setBy: 'system', ...optional },
  TMPDIR: { setBy: 'system', default: '/tmp', parse: textOrEmpty },
} satisfies Record<string, EnvSpec>;

export const agentEnv = readEnv(agentEnvSpecs);

export const agentImageVariables = Object.entries(agentEnvSpecs)
  .filter(([, spec]) => spec.setBy === 'image')
  .map(([name]) => name);

export const agentEnvEntry = (name: keyof typeof agentEnvSpecs, value: string) => `${name}=${value}`;
