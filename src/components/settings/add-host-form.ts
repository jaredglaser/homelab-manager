import { z } from 'zod';
import { agentUrlSchema, hostNameSchema } from '@/data/hosts/schemas';

const WHOLE_NUMBER_PATTERN = /^\d+$/;
const AGENT_HOST_PATTERN = /^[a-zA-Z0-9._-]+$/;
const AGENT_HOST_IPV6_PATTERN = /^\[[0-9a-fA-F:.]+\]$/;

export interface AddHostFormValues {
  name: string;
  agentHost: string;
  agentPort: string;
}

const DEFAULT_AGENT_PORT = '9090';

export const ADD_HOST_FORM_DEFAULTS: AddHostFormValues = {
  name: '',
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

export type HostNameStepValues = Pick<AddHostFormValues, 'name'>;
export type VerifyStepValues = Pick<AddHostFormValues, 'agentHost' | 'agentPort'>;

export const hostNameStepSchema = z.object({
  name: z.string().trim().pipe(hostNameSchema),
});

export const verifyStepSchema = z.object({
  agentHost: z.string().trim().superRefine((agentHost, ctx) => {
    const reject = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (agentHost === '') reject('Enter the host name or IP address of the agent.');
    else if (!AGENT_HOST_PATTERN.test(agentHost) && !AGENT_HOST_IPV6_PATTERN.test(agentHost)) reject('Enter only a host name or IP address, without http:// or a port.');
    else if (!agentUrlSchema.safeParse(firstContactAgentUrl({ agentHost, agentPort: DEFAULT_AGENT_PORT })).success) reject('This is not a valid host name or IP address.');
  }),
  agentPort: z.string().trim().refine(isValidPort, 'Enter a port from 1 to 65535.'),
});
