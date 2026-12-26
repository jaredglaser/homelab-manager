import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentEnvSpecs } from '@homelab-manager/agent/env';
import type { EnvFileEntry, EnvSpec } from '@homelab-manager/agent/lib/env';
import { otherEnvFileEntries, serverEnvSpecs } from '@/lib/config/env';

interface Section {
  heading?: string;
  /** A blank line before each entry that has a comment. */
  spaced?: boolean;
}

const SECTIONS: Record<string, Section> = {
  file: {
    heading: `See docs/development.md for full setup instructions.
Generated from src/lib/config/env.ts and agent/src/env.ts. Change those, then run: bun run env:example`,
  },
  postgres: { heading: 'PostgreSQL' },
  web: { heading: 'Web Server' },
  worker: { heading: 'Background Worker' },
  dockerMonitoring: {
    heading: `Docker monitoring: add hosts on the Hosts page, under Docker hosts, in the web UI
(deploy the agent container on each host, then register the agent URL + token).

Agent-side env (set in each agent container, not here): AGENT_HOST_NAME is
required and must equal the managed host's name. Manager-issued JWTs carry it
as the \`aud\` claim, so a token minted for one host is rejected by another.
The agent exits at startup if it is unset.
The agent's generated compose mounts the stacks dir from HLM_STACKS_DIR
(default /opt/homelab-manager/stacks); it must stay a host path so deployed
stack files survive agent container recreation.

Without a readable certificate the agent serves plain HTTP with a warning so
the manager can enroll one. In that state it serves only /health, /auth/verify,
/tls/challenge and /tls/enroll, and other endpoints return 403 until TLS is
enrolled. The enrollment handshake carries a signature over a single-use nonce
rather than a bearer token, so the plaintext window exposes no reusable
credential.
`,
  },
  agent: {
    heading: 'Agent settings. Set these in each agent container, not here. The Add Docker host dialog writes the ones you need into the compose and .env files it gives you.',
    spaced: true,
  },
  proxmox: {
    heading: `Proxmox VE: add the cluster on the Hosts page, under Proxmox clusters. The token secret is
stored encrypted with MASTER_KEY, so there is nothing to set here.`,
  },
  stacks: { heading: 'Docker Stack Management', spaced: true },
  masterKey: {},
  devSeed: {},
  composeProfiles: {},
  pocketId: {},
  auth: {},
  oidc: { heading: 'OIDC Provider (required unless AUTH_DISABLED=true)' },
  session: { heading: 'Session' },
  roles: { heading: 'Role Mapping (OIDC group name -> role)' },
};

type FileEntry = EnvFileEntry & { default?: string };

const comment = (text: string) => text.split('\n').map((line) => (line ? `# ${line}` : '#'));

function entryLines(name: string, entry: FileEntry): string[] {
  const value = entry.example ?? entry.default;
  if (value === undefined) throw new Error(`${name} has neither an example nor a default to show in .env.example.`);
  const quote = entry.unquoted ? '' : value.includes('"') ? "'" : '"';
  return [
    ...(entry.comment ? comment(entry.comment.replaceAll('{default}', entry.default ?? '')) : []),
    `${entry.active ? '' : '# '}${name}=${quote}${value}${quote}`,
  ];
}

export function renderEnvExample(): string {
  const specs: Array<[string, EnvSpec]> = [...Object.entries(serverEnvSpecs), ...Object.entries(agentEnvSpecs)];
  const entries: Array<[string, FileEntry]> = [
    ...specs.flatMap(([name, spec]): Array<[string, FileEntry]> => ('section' in spec ? [[name, spec]] : [])),
    ...Object.entries(otherEnvFileEntries),
  ];
  const lost = entries.find(([, { section }]) => !(section in SECTIONS));
  if (lost) throw new Error(`${lost[0]} names the section "${lost[1].section}", which scripts/env-example.ts does not have.`);

  const blocks = Object.entries(SECTIONS).map(([id, { heading, spaced }]) => {
    const lines = entries
      .filter(([, { section }]) => section === id)
      .flatMap(([name, entry]) => [...(spaced && entry.comment ? [''] : []), ...entryLines(name, entry)]);
    return [...(heading ? comment(heading) : []), ...lines].join('\n');
  });
  return `${blocks.join('\n\n')}\n`;
}

if (import.meta.main) writeFileSync(join(import.meta.dir, '..', '.env.example'), renderEnvExample());
