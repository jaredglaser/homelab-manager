#!/usr/bin/env bun

import path from 'node:path';
import { z } from 'zod';

const ALLOWED: ReadonlySet<string> = new Set([
  'MIT', 'ISC', 'BSD-3-Clause', 'BSD-2-Clause', 'Apache-2.0', 'MIT-0', 'Unlicense', 'MPL-2.0', 'OFL-1.1',
  'Python-2.0', 'PSF-2.0', 'CC-BY-4.0', 'BlueOak-1.0.0', 'CC0-1.0', '0BSD', 'Zlib',
]);

const zLicenseList = z.record(z.string(), z.array(z.looseObject({ name: z.string(), versions: z.array(z.string()) })));
type LicenseList = z.infer<typeof zLicenseList>;

const LICENSE_NAME = /^(?!(?:AND|OR|WITH)$)[A-Za-z0-9.:+-]+$/;

export function isAllowed(license: string): boolean {
  const tokens = license.match(/[()]|[^\s()]+/g) ?? [];
  let next = 0;
  let wellFormed = true as boolean;
  const name = (): string => {
    const token = tokens[next++] ?? '';
    if (!LICENSE_NAME.test(token)) wellFormed = false;
    return token;
  };
  const term = (): boolean => {
    if (tokens[next] === '(') {
      next++;
      const inside = either();
      if (tokens[next++] !== ')') wellFormed = false;
      return inside;
    }
    const id = name();
    if (tokens[next] !== 'WITH') return ALLOWED.has(id);
    next++;
    return ALLOWED.has(`${id} WITH ${name()}`);
  };
  const both = (): boolean => {
    let ok = term();
    while (tokens[next] === 'AND') {
      next++;
      ok = term() && ok;
    }
    return ok;
  };
  const either = (): boolean => {
    let ok = both();
    while (tokens[next] === 'OR') {
      next++;
      ok = both() || ok;
    }
    return ok;
  };
  const allowed = either();
  return allowed && wellFormed && next === tokens.length;
}

export function parseLicenseList(json: string): LicenseList {
  const list = zLicenseList.parse(JSON.parse(json));
  // Bun prints {} and exits 0 when there is a lockfile but nothing is installed.
  if (Object.values(list).flat().length === 0) throw new Error('Bun listed no packages. Run bun run setup first.');
  return list;
}

export function refusedPackages(list: LicenseList): string[] {
  return Object.entries(list)
    .filter(([license]) => !isAllowed(license))
    .flatMap(([license, packages]) => packages.map((p) => `${p.name}@${p.versions.join(', ')}: ${license}`));
}

function installedLicenses(dir: string): LicenseList {
  const run = Bun.spawnSync([process.execPath, 'pm', 'licenses', '--json'], { cwd: dir, stderr: 'inherit' });
  if (run.exitCode !== 0) throw new Error(`bun pm licenses exited with code ${run.exitCode}.`);
  return parseLicenseList(run.stdout.toString());
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  const root = path.resolve(import.meta.dirname, '..');
  const report: Record<string, LicenseList> = {};
  for (const [name, dir] of [['app', root], ['agent', path.join(root, 'agent')]] as const) {
    try {
      report[name] = installedLicenses(dir);
    } catch (error) {
      console.error(`Could not read the licenses of the ${name}: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  }
  await Bun.write(path.join(root, 'license-report.json'), JSON.stringify(report, null, 2));

  const refused = Object.entries(report).flatMap(([name, list]) => refusedPackages(list).map((line) => `  ${name}: ${line}`));
  if (refused.length > 0) {
    console.error(`These packages have a license that is not on the allow list in scripts/check-licenses.ts:\n${refused.join('\n')}`);
    process.exit(1);
  }
  for (const [name, list] of Object.entries(report)) {
    console.info(`${name}: ${Object.values(list).flat().flatMap((p) => p.versions).length} packages, every license is on the allow list.`);
  }
}
