import { z } from 'zod';

export const getHistoricalZFSStatsSchema = z.object({
  /** Number of seconds of historical data to fetch. Default: 60 */
  seconds: z.number().int().positive().optional().default(60),
});

const ZFS_NODE_NAME = /^[A-Za-z0-9_-]+$/;

export const getZfsLastSampleSchema = z.object({
  host: z.string().min(1).max(100).regex(ZFS_NODE_NAME),
  at: z.number().int().positive(),
});

const HOST_ADDRESS = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*|\[?[0-9A-Fa-f:.]+\]?)$/;

const PORT_MESSAGE = 'Enter a port from 1 to 65535.';

const zfsNodeFields = {
  name: z.string().trim()
    .min(1, 'Enter a name for this node.')
    .max(100, 'Use 100 characters or fewer.')
    .regex(ZFS_NODE_NAME, 'Use only letters, numbers, hyphens and underscores.'),
  address: z.string().trim()
    .min(1, 'Enter the host name or IP address of the node.')
    .max(253, 'Use 253 characters or fewer.')
    .regex(HOST_ADDRESS, 'Enter a host name or IP address.'),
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
