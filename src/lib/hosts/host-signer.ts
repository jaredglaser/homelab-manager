import { signAgentJwt } from '@/lib/crypto/agent-jwt';
import type { AgentKeypairsRepository } from '@/lib/database/repositories/agent-keypairs-repository';
import { missingAgentKeypairError } from '@/lib/errors/agent-messages';

/** The signer it resolves to keeps its key after a rotation, so work that runs for long must ask for a new signer before each connection. */
export function hostSigner(keypairs: Pick<AgentKeypairsRepository, 'getPrivateKeyForHost'>) {
  return async (hostName: string): Promise<() => Promise<string>> => {
    const privateKey = await keypairs.getPrivateKeyForHost(hostName);
    if (!privateKey) throw missingAgentKeypairError(hostName);
    return () => signAgentJwt(privateKey, hostName);
  };
}
