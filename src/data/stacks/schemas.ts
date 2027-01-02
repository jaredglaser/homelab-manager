import { z } from 'zod';

/** Allowed stack name pattern. First char must be alphanumeric; mirrors the agent's VALID_STACK_NAME. */
const SAFE_PATH_SEGMENT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const stackNameField = z.string().min(1).regex(SAFE_PATH_SEGMENT_PATTERN, 'Stack name must start with a letter or digit and contain only letters, digits, hyphens, and underscores');

/** Allowed service name pattern. Matches Docker Compose service name conventions: alphanumeric start, then alphanumeric/dots/hyphens/underscores. */
const serviceNameField = z.string().min(1).regex(
  /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/,
  'Service name must start with alphanumeric and contain only alphanumeric, dots, hyphens, and underscores',
);

export const getStackDetailSchema = z.object({
  stackName: stackNameField,
});

export const triggerDeploySchema = z.object({
  stack: stackNameField,
  host: z.string().min(1),
  action: z.enum(['deploy', 'teardown', 'update']),
  commitSha: z.string().optional(),
  forceRecreate: z.boolean().optional(),
});

export const getDeployHistorySchema = z.object({
  stackName: stackNameField,
  limit: z.number().int().min(1).max(100).optional().default(20),
});

export const composeContentSchema = z.string().refine((content) => content.trim() !== '', 'The compose file is empty. Add at least one service before saving.');

export const saveComposeFileSchema = z.object({
  stackName: stackNameField,
  content: composeContentSchema,
});

export const createStackSchema = z.object({
  stackName: z.string()
    .min(1, 'Enter a name for this stack.')
    .regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/, 'Start with a letter, then use only letters, numbers, hyphens and underscores.'),
  host: z.string().min(1, 'Select a target host.'),
  autoDeploy: z.boolean(),
});

export const resumeDeploySchema = z.object({
  deployId: z.number().int().positive(),
});

export const rejectDeploySchema = z.object({
  deployId: z.number().int().positive(),
});

export const cancelDeploySchema = z.object({
  deployId: z.number().int().positive(),
});

export const resolveDriftSchema = z.object({
  stack: stackNameField,
  host: z.string().min(1),
  kind: z.enum(['ghost', 'untracked', 'content']),
  resolution: z.enum(['trust_repo', 'trust_agent', 'remove']),
});

export const getImageUpdateInfoSchema = z.object({
  stack: stackNameField,
  host: z.string().min(1),
});

export const getImageChangelogSchema = z.object({
  stack: stackNameField,
  host: z.string().min(1),
  image: z.string().min(1),
});

export const manualImageUpdateCheckSchema = z.object({
  stack: stackNameField,
  host: z.string().min(1),
  image: z.string().min(1).optional(),
  beforeUpdate: z.boolean().optional(),
});

export const controlStackSchema = z.discriminatedUnion('scope', [
  z.object({
    stack: stackNameField,
    host: z.string().min(1),
    action: z.enum(['start', 'stop', 'restart']),
    scope: z.literal('stack'),
  }),
  z.object({
    stack: stackNameField,
    host: z.string().min(1),
    action: z.enum(['start', 'stop', 'restart']),
    scope: z.literal('service'),
    service: serviceNameField,
  }),
]);
