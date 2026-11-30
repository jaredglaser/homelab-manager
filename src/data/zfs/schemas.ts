import { z } from 'zod';

export const getHistoricalZFSStatsSchema = z.object({
  /** Number of seconds of historical data to fetch. Default: 60 */
  seconds: z.number().int().positive().optional().default(60),
});

const ZFS_NODE_NAME = /^[A-Za-z0-9_-]+$/;

/** The largest epoch ms a Date holds. Past it `new Date(at)` is an Invalid Date, which Postgres refuses. */
const MAX_DATE_MS = 8_640_000_000_000_000;
const TIME_MESSAGE = 'Use a valid time.';

export const getZfsLastSampleSchema = z.object({
  host: z.string().min(1).max(100).regex(ZFS_NODE_NAME),
  at: z.number({ error: TIME_MESSAGE }).int(TIME_MESSAGE).positive(TIME_MESSAGE).max(MAX_DATE_MS, TIME_MESSAGE),
});

const HOST_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

function isIpv6(value: string): boolean {
  return z.ipv6().safeParse(value).success;
}

function hasZoneId(value: string): boolean {
  const zone = value.indexOf('%');
  return zone !== -1 && isIpv6(value.slice(0, zone).replace(/^\[/, '').replace(/\]$/, ''));
}

function addressProblem(value: string): string | null {
  if (hasZoneId(value)) return 'Leave out the zone ID (the % and what follows it), or use a host name.';
  const bracketed = value.startsWith('[');
  if (bracketed !== value.endsWith(']')) return 'Close the brackets around the IPv6 address, or leave them out.';
  const inner = bracketed ? value.slice(1, -1) : value;
  if (isIpv6(inner)) return null;
  if (bracketed) return 'Use brackets only around an IPv6 address.';
  return HOST_NAME.test(inner) ? null : 'Enter a host name or IP address.';
}

const PORT_MESSAGE = 'Enter a port from 1 to 65535.';

const zfsNodeFields = {
  name: z.string().trim()
    .min(1, 'Enter a name for this node.')
    .max(100, 'Use 100 characters or fewer.')
    .regex(ZFS_NODE_NAME, 'Use only letters, numbers, hyphens and underscores.'),
  address: z.string().trim()
    .min(1, 'Enter the host name or IP address of the node.')
    .max(253, 'Use 253 characters or fewer.')
    .superRefine((value, ctx) => {
      const problem = addressProblem(value);
      if (problem !== null) ctx.addIssue({ code: 'custom', message: problem });
    })
    .transform((value) => value.replace(/^\[(.*)\]$/, '$1')),
  port: z.number({ error: PORT_MESSAGE }).int(PORT_MESSAGE).min(1, PORT_MESSAGE).max(65535, PORT_MESSAGE),
  allowedFrom: z
    .string()
    .trim()
    .max(255, 'Use 255 characters or fewer.')
    .regex(/^[A-Za-z0-9.:/*?!,_-]*$/, 'Enter addresses separated by commas, with no spaces or quotes.')
    .optional()
    .transform((value) => (value ? value : null)),
};

export const createZfsNodeSchema = z.object({
  ...zfsNodeFields,
  port: zfsNodeFields.port.default(22),
});

/** The Add ZFS node form: every field is text, and the port becomes the number the server receives. */
export const zfsNodeFormSchema = z.object({
  ...zfsNodeFields,
  port: z.string().trim().regex(/^\d+$/, PORT_MESSAGE).transform(Number).pipe(zfsNodeFields.port),
});

export type ZfsNodeFormValues = z.input<typeof zfsNodeFormSchema>;
export type ZfsNodeFormOutput = z.output<typeof zfsNodeFormSchema>;

export const zfsNodeIdSchema = z.object({
  id: z.number().int().positive(),
});

export const confirmZfsNodeHostKeySchema = z.object({
  id: z.number().int().positive(),
  fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
});
