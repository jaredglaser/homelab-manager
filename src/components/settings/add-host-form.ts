import { z } from 'zod';
import { agentUrlSchema, hostCapabilitiesSchema, hostNameSchema } from '@/data/hosts/schemas';

const WHOLE_NUMBER_PATTERN = /^\d+$/;
const AGENT_HOST_PATTERN = /^[a-zA-Z0-9._-]+$/;
const AGENT_HOST_IPV6_PATTERN = /^\[[0-9a-fA-F:.]+\]$/;

export interface AddHostFormValues {
  name: string;
  docker: boolean;
  zfs: boolean;
  hlmZfsUid: string;
  hlmZfsGid: string;
  dockerGid: string;
  agentHost: string;
  agentPort: string;
}

const DEFAULT_AGENT_PORT = '9090';

export const ADD_HOST_FORM_DEFAULTS: AddHostFormValues = {
  name: '',
  docker: true,
  zfs: false,
  hlmZfsUid: '',
  hlmZfsGid: '',
  dockerGid: '',
  agentHost: '',
  agentPort: DEFAULT_AGENT_PORT,
};

function isValidPort(port: string): boolean {
  return WHOLE_NUMBER_PATTERN.test(port) && Number(port) >= 1 && Number(port) <= 65535;
}

// First contact is always plain HTTP: the scheme is not an operator choice, so the URL is composed here.
// Bracketed IPv6 literals stay bracketed so the URL parser reads them as a host.
export function firstContactAgentUrl(values: Pick<AddHostFormValues, 'agentHost' | 'agentPort'>): string {
  return `http://${values.agentHost.trim()}:${Number(values.agentPort.trim())}`;
}

export type CapabilitiesStepValues = Pick<AddHostFormValues, 'name' | 'docker' | 'zfs'>;
export type ZfsSetupStepValues = Pick<AddHostFormValues, 'hlmZfsUid' | 'hlmZfsGid' | 'dockerGid'>;
export type VerifyStepValues = Pick<AddHostFormValues, 'agentHost' | 'agentPort'>;

export const capabilitiesStepSchema = z.object({
  name: z.string().trim().pipe(hostNameSchema),
  docker: z.boolean(),
  zfs: z.boolean(),
}).superRefine((step, ctx) => {
  // The rule is reported on zfs, so the Docker box re-checks it through `deps`.
  const capabilities = hostCapabilitiesSchema.safeParse(step);
  if (!capabilities.success) ctx.addIssue({ code: 'custom', path: ['zfs'], message: capabilities.error.issues[0].message });
});

function wholeNumber(message: string) {
  return z.string().trim().regex(WHOLE_NUMBER_PATTERN, message);
}

export function zfsSetupStepSchema(docker: boolean) {
  return z.object({
    hlmZfsUid: wholeNumber('Enter the number after uid= in the command output.'),
    hlmZfsGid: wholeNumber('Enter the number before (zfs) in the command output.'),
    dockerGid: docker ? wholeNumber('Enter the number after docker:x: in the output of getent group docker.') : z.string().trim(),
  });
}

export const verifyStepSchema = z.object({
  agentHost: z.string().trim().superRefine((agentHost, ctx) => {
    const reject = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (agentHost === '') reject('Enter the host name or IP address of the agent.');
    else if (!AGENT_HOST_PATTERN.test(agentHost) && !AGENT_HOST_IPV6_PATTERN.test(agentHost)) reject('Enter only a host name or IP address, without http:// or a port.');
    else if (!agentUrlSchema.safeParse(firstContactAgentUrl({ agentHost, agentPort: DEFAULT_AGENT_PORT })).success) reject('This is not a valid host name or IP address.');
  }),
  agentPort: z.string().trim().refine(isValidPort, 'Enter a port from 1 to 65535.'),
});
