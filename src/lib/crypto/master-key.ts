import '@tanstack/react-start/server-only';
import { readFileSync } from 'node:fs';
import { masterKeyEntries, serverEnv } from '@/lib/config/env';
import { SETTING_PROBLEM_COPY } from '@/lib/errors/setting-problem-copy';

export type Kid = string;

export interface MasterKeyring {
  activeKid: Kid;
  keys: Map<Kid, CryptoKey>;
}

const LEGACY_KID: Kid = 'v1';

/**
 * Load the master keyring from environment variables.
 *
 * Single-key (legacy) pattern, backward compatible:
 *   MASTER_KEY / MASTER_KEY_FILE maps to KID "v1", active key
 *
 * Multi-key pattern (for key rotation):
 *   MASTER_KEY_<KID> / MASTER_KEY_FILE_<KID>  →  additional keys by explicit KID
 *   e.g. MASTER_KEY_v2=<base64>
 *
 * The active key is the highest-ranked KID across all loaded keys (vN KIDs
 * rank numerically, so v10 outranks v9; see kidRank below).
 * During rotation both keys are present, so old ciphertext decrypts with the old
 * key while new encryptions use the new key. After running the migration CLI and
 * removing the old env var, only the new key remains.
 */
export async function loadMasterKeyring(): Promise<MasterKeyring> {
  const sources = collectKeySources();

  if (sources.length === 0) {
    throw new Error(
      'MASTER_KEY(_<KID>) or MASTER_KEY_FILE(_<KID>) environment variable must be set. ' +
        'Generate a key with: openssl rand -base64 32',
    );
  }

  const loaded = await Promise.all(
    sources.map(async ({ kid, read }) => ({ kid, key: await importRawKey(read(), kid) })),
  );

  const keys = new Map<Kid, CryptoKey>(loaded.map(({ kid, key }) => [kid, key]));

  // Highest-ranked KID is the active key for new encryptions. `vN` KIDs (the
  // documented rotation scheme) order numerically so v10 outranks v9; a plain
  // string sort would leave v9 active and silently keep encrypting under the
  // old key past the 9th rotation.
  const sortedKids = [...keys.keys()].sort(compareKids);
  const activeKid = sortedKids[sortedKids.length - 1];

  return { activeKid, keys };
}

/** Rank tuple for a KID: `vN` kids compare numerically and outrank non-`vN` kids. */
function kidRank(kid: Kid): { isVersion: number; version: number; raw: string } {
  const match = /^v(\d+)$/.exec(kid);
  return match
    ? { isVersion: 1, version: Number(match[1]), raw: '' }
    : { isVersion: 0, version: 0, raw: kid };
}

/** Total order over KIDs: numeric for `vN`, byte order for anything else. */
function compareKids(a: Kid, b: Kid): number {
  const ra = kidRank(a);
  const rb = kidRank(b);
  if (ra.isVersion !== rb.isVersion) return ra.isVersion - rb.isVersion;
  if (ra.version !== rb.version) return ra.version - rb.version;
  if (ra.raw < rb.raw) return -1;
  if (ra.raw > rb.raw) return 1;
  return 0;
}

interface KeySource {
  /** The variable that holds the key or the path of its file. */
  name: string;
  isFile: boolean;
  kid: Kid;
  read: () => string;
}

/** One text for each key variable that does not lead to a valid key, or one about MASTER_KEY when none is set. */
export function masterKeyProblems(): string[] {
  const sources = collectKeySources();
  if (sources.length === 0) return [SETTING_PROBLEM_COPY.invalidMasterKey('MASTER_KEY')];
  return sources.map(problemWithSource).filter((problem) => problem !== null);
}

function problemWithSource({ name, isFile, kid, read }: KeySource): string | null {
  let key: string;
  try {
    key = read();
  } catch {
    return SETTING_PROBLEM_COPY.unreadableMasterKeyFile(name);
  }
  try {
    decodeRawKey(key, kid);
    return null;
  } catch {
    return isFile ? SETTING_PROBLEM_COPY.invalidMasterKeyFile(name) : SETTING_PROBLEM_COPY.invalidMasterKey(name);
  }
}

function collectKeySources(): KeySource[] {
  const sources: KeySource[] = [];

  // Legacy single-key pattern: MASTER_KEY / MASTER_KEY_FILE → KID "v1"
  const legacy = legacyKeySource();
  if (legacy) sources.push(legacy);

  // Multi-key pattern: MASTER_KEY_<KID> / MASTER_KEY_FILE_<KID>
  for (const [name, value] of masterKeyEntries()) {
    if (!value) continue;
    // Skip the legacy bare names handled above.
    if (name === 'MASTER_KEY' || name === 'MASTER_KEY_FILE') continue;

    // MASTER_KEY_FILE_<KID> takes priority over MASTER_KEY_<KID> for the same KID.
    const fileMatch = /^MASTER_KEY_FILE_(.+)$/.exec(name);
    if (fileMatch) {
      const kid = fileMatch[1];
      // Avoid re-registering "v1" if MASTER_KEY_FILE was already picked up above.
      if (kid !== LEGACY_KID || !legacy) {
        sources.push({ name, isFile: true, kid, read: () => readKeyFile(name, value.trim()) });
      }
      continue;
    }

    const keyMatch = /^MASTER_KEY_(.+)$/.exec(name);
    if (keyMatch) {
      const kid = keyMatch[1];
      // Skip if MASTER_KEY_FILE_<KID> was already collected for this KID.
      const alreadyHaveKid = sources.some((source) => source.kid === kid);
      if (!alreadyHaveKid) {
        sources.push({ name, isFile: false, kid, read: () => value.trim() });
      }
    }
  }

  return sources;
}

/** The legacy MASTER_KEY_FILE / MASTER_KEY env vars. Null if neither is set. */
function legacyKeySource(): KeySource | null {
  const filePath = serverEnv.MASTER_KEY_FILE;
  if (filePath) {
    return { name: 'MASTER_KEY_FILE', isFile: true, kid: LEGACY_KID, read: () => readKeyFile('MASTER_KEY_FILE', filePath) };
  }
  const fromEnv = serverEnv.MASTER_KEY?.trim();
  if (fromEnv) {
    return { name: 'MASTER_KEY', isFile: false, kid: LEGACY_KID, read: () => fromEnv };
  }
  return null;
}

/**
 * Reads the file set in the variable `name`. Someone may enter the key itself where the path belongs, so the error
 * says which variable is wrong and never repeats its value.
 */
export function readKeyFile(name: string, path: string): string {
  try {
    return readFileSync(path, 'utf-8').trim();
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? String(err.code) : 'unknown error';
    // eslint-disable-next-line preserve-caught-error -- the original error repeats the path, and the log prints the cause of an error too
    throw new Error(`${SETTING_PROBLEM_COPY.unreadableMasterKeyFile(name)} (${code})`);
  }
}

function decodeRawKey(base64: string, kid: Kid): Uint8Array<ArrayBuffer> {
  const bytes = Uint8Array.from(Buffer.from(base64, 'base64'));
  if (bytes.byteLength !== 32) {
    throw new Error(
      `Master key "${kid}" must decode to 32 bytes; got ${bytes.byteLength}. ` +
        `Generate with: openssl rand -base64 32`,
    );
  }
  return bytes;
}

async function importRawKey(base64: string, kid: Kid): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    decodeRawKey(base64, kid),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}
