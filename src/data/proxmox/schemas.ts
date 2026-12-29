import { z } from 'zod';
import {
  PROXMOX_ADDRESS_REQUIRED,
  PROXMOX_INVALID_ADDRESS,
  PROXMOX_INVALID_PORT,
  PROXMOX_INVALID_TOKEN,
  PROXMOX_INVALID_TOKEN_ID,
  PROXMOX_IPV6_NEEDS_BRACKETS,
  PROXMOX_SECRET_MISSING,
  PROXMOX_SECRET_REQUIRED,
} from '@/lib/errors/proxmox-connection-copy';

export const getHistoricalProxmoxStatsSchema = z.object({
  seconds: z.number().int().positive().optional().default(120),
});

const ADDRESS_PATTERN = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$|^\[[0-9A-Fa-f:.]+\]$/;
// The token travels in an HTTP header, which takes no spaces and no characters outside ASCII.
const TOKEN_PATTERN = /^[\x21-\x7E]+$/;
// Proxmox's $token_full_regex (pve-access-control): user [^\s:/]+ (so '@' and '!' are allowed), realm and token name as $realm_regex.
const TOKEN_ID_PATTERN = /^[^\s:/]+@[A-Za-z][A-Za-z0-9.\-_]+![A-Za-z][A-Za-z0-9.\-_]+$/;
const BARE_IPV6_PATTERN = /^[0-9A-Fa-f]*:[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*$/;

function addressProblem(address: string): string | null {
  if (address === '') return PROXMOX_ADDRESS_REQUIRED;
  if (address.length <= 253 && ADDRESS_PATTERN.test(address)) return null;
  return BARE_IPV6_PATTERN.test(address) ? PROXMOX_IPV6_NEEDS_BRACKETS : PROXMOX_INVALID_ADDRESS;
}

function isValidToken(token: string): boolean {
  return token.length <= 256 && TOKEN_PATTERN.test(token);
}

interface SecretTarget {
  address: string;
  port: number;
  tokenId: string;
}

/** The stored secret is only ever sent to the address, port and token ID it was saved with, compared exactly. */
export function storedSecretStillApplies(stored: SecretTarget, next: SecretTarget): boolean {
  return stored.address === next.address && stored.port === next.port && stored.tokenId === next.tokenId;
}

const connectionFields = {
  address: z.string().trim().superRefine((address, ctx) => {
    const problem = addressProblem(address);
    if (problem !== null) ctx.addIssue({ code: 'custom', message: problem });
  }),
  port: z.number({ error: PROXMOX_INVALID_PORT }).int(PROXMOX_INVALID_PORT).min(1, PROXMOX_INVALID_PORT).max(65535, PROXMOX_INVALID_PORT),
  tokenId: z.string().refine((tokenId) => isValidToken(tokenId) && TOKEN_ID_PATTERN.test(tokenId), PROXMOX_INVALID_TOKEN_ID),
  /** Empty keeps the stored secret of connection `id`. */
  tokenSecret: z.string().refine((secret) => secret === '' || isValidToken(secret), PROXMOX_INVALID_TOKEN),
  allowSelfSignedCerts: z.boolean(),
};

const secretGivenOrStored = {
  error: PROXMOX_SECRET_MISSING,
  path: ['tokenSecret'],
};

export const saveProxmoxConnectionSchema = z.object({
  id: z.number().int().positive().optional(),
  name: z.string().trim().max(100).optional(),
  ...connectionFields,
}).refine((data) => data.id !== undefined || data.tokenSecret !== '', secretGivenOrStored);

export const testProxmoxConnectionSchema = z.object({
  id: z.number().int().positive().optional(),
  ...connectionFields,
}).refine((data) => data.id !== undefined || data.tokenSecret !== '', secretGivenOrStored);

const connectionFormSchema = z.object({
  ...connectionFields,
  port: z.string().trim().regex(/^\d+$/, PROXMOX_INVALID_PORT).transform(Number).pipe(connectionFields.port),
  tokenId: z.string().trim().pipe(connectionFields.tokenId),
  tokenSecret: z.string().trim().pipe(connectionFields.tokenSecret),
});

/** The Add and Edit form: every field is text, and the port becomes the number the server receives. `stored` is the connection being edited. */
export function proxmoxConnectionFormSchema(stored: SecretTarget | null) {
  return connectionFormSchema.refine(
    (data) => data.tokenSecret !== '' || (stored !== null && storedSecretStillApplies(stored, data)),
    {
      error: stored === null ? PROXMOX_SECRET_MISSING : PROXMOX_SECRET_REQUIRED,
      path: ['tokenSecret'],
      // Without this, zod skips the check while another field has an error, and an empty secret goes unreported.
      when: () => true,
    },
  );
}

export type ProxmoxConnectionFormValues = z.input<typeof connectionFormSchema>;
export type ProxmoxConnectionFormOutput = z.output<typeof connectionFormSchema>;

export const removeProxmoxConnectionSchema = z.object({ id: z.number().int().positive() });

export type SaveProxmoxConnectionInput = z.infer<typeof saveProxmoxConnectionSchema>;
export type TestProxmoxConnectionInput = z.infer<typeof testProxmoxConnectionSchema>;
