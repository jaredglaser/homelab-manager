import { readFileSync, writeFileSync } from 'node:fs';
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
    heading: `Longer explanations: self-hosting/README.md and docs/development.md.
Generated from src/lib/config/env.ts. Change that file, then run: bun run env:example`,
  },
  postgres: { heading: 'PostgreSQL' },
  web: { heading: 'Web Server' },
  worker: { heading: 'Background Worker' },
  stacks: { heading: 'Docker Stack Management', spaced: true },
  masterKey: { heading: 'Master Key' },
  auth: { heading: 'Login' },
  oidc: { heading: 'OIDC Provider (required unless AUTH_DISABLED=true)' },
  session: { heading: 'Session' },
  roles: { heading: 'Role Mapping (OIDC group name -> role)' },
  development: { heading: 'Development only. You do not need anything below this line to run homelab-manager.', spaced: true },
};

type FileEntry = EnvFileEntry & { default?: string };

const comment = (text: string) => text.split('\n').map((line) => (line ? `# ${line}` : '#'));

function entryLines(name: string, entry: FileEntry): string[] {
  const value = entry.example ?? entry.default;
  if (value === undefined) throw new Error(`${name} has neither an example nor a default to show in .env.example.`);
  const quote = entry.unquoted ? '' : value.includes('"') ? "'" : '"';
  return [
    ...(entry.comment ? comment(entry.comment) : []),
    `${entry.active ? '' : '# '}${name}=${quote}${value}${quote}`,
  ];
}

export function renderEnvExample(): string {
  const specs: Array<[string, EnvSpec]> = Object.entries(serverEnvSpecs);
  const entries: Array<[string, FileEntry]> = [
    ...specs.flatMap(([name, spec]): Array<[string, FileEntry]> => ('section' in spec && spec.section !== undefined ? [[name, spec]] : [])),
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

const TABLE_START = '<!-- Generated from agent/src/env.ts. Change that file, then run: bun run env:example -->';
const TABLE_END = '<!-- End of the generated table -->';

function agentTable(): string {
  const specs: Array<[string, EnvSpec]> = Object.entries(agentEnvSpecs);
  const rows = specs.flatMap(([name, spec]) => {
    if (!('description' in spec)) return [];
    const example = spec.example ? ` Example: \`${spec.example}\`` : '';
    return [`| \`${name}\` | ${spec.default ? `\`${spec.default}\`` : '-'} | ${spec.description}${example} |`];
  });
  return ['| Variable | Default | Description |', '|----------|---------|-------------|', ...rows].join('\n');
}

export function withAgentTable(readme: string): string {
  const start = readme.indexOf(TABLE_START);
  const end = readme.indexOf(TABLE_END);
  if (start === -1 || end < start) throw new Error('self-hosting/README.md has lost the comments around the agent settings table.');
  return `${readme.slice(0, start)}${TABLE_START}\n${agentTable()}\n${readme.slice(end)}`;
}

export const ENV_EXAMPLE = join(import.meta.dir, '..', '.env.example');
export const SELF_HOSTING_GUIDE = join(import.meta.dir, '..', 'self-hosting', 'README.md');

if (import.meta.main) {
  writeFileSync(ENV_EXAMPLE, renderEnvExample());
  writeFileSync(SELF_HOSTING_GUIDE, withAgentTable(readFileSync(SELF_HOSTING_GUIDE, 'utf-8')));
}
