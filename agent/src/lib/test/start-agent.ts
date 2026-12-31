import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { waitForCondition } from './wait-for-condition';

const HOST = 'test-host';

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = probe;
  void probe.stop(true);
  return port as number;
}

export interface RunningAgent {
  url: string;
  authorization: string;
  process: { kill(signal?: NodeJS.Signals): void; exited: Promise<number>; exitCode: number | null };
  output(): string;
}

/** Runs `index.ts` in its own process, with a Docker address where nothing answers. */
export async function startAgent(env: { PATH: string } & Record<string, string>): Promise<RunningAgent> {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: 'EdDSA' })
    .setIssuer('homelab-manager')
    .setAudience(HOST)
    .setIssuedAt()
    .setJti(crypto.randomUUID())
    .setExpirationTime('120s')
    .sign(privateKey);
  const port = freePort();
  const agent = Bun.spawn([process.execPath, '--no-env-file', `${import.meta.dir}/../../index.ts`], {
    env: {
      AGENT_PORT: String(port),
      AGENT_HOST_NAME: HOST,
      AGENT_TRUSTED_PUBKEY: JSON.stringify(await exportJWK(publicKey)),
      DOCKER_HOST: 'tcp://127.0.0.1:1',
      ...env,
    },
    stdout: 'pipe',
    stderr: 'ignore',
  });
  let output = '';
  const decoder = new TextDecoder();
  void (async () => {
    for await (const chunk of agent.stdout) output += decoder.decode(chunk);
  })();
  await waitForCondition(() => output.includes('Agent listening'), { timeoutMs: 4000, message: 'agent did not start' });
  return { url: `http://127.0.0.1:${port}`, authorization: `Bearer ${token}`, process: agent, output: () => output };
}
