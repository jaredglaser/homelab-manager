import ssh2 from 'ssh2';

// `bun dev` runs the server under Node, which cannot import `utils` from ssh2 by name.
const { utils } = ssh2;

export interface Ed25519KeyPair {
  privateKey: string;
  /** `ssh-ed25519 <base64>` without a comment. */
  publicKey: string;
}

type RawKeyPair = { private: string; public: string };

const MAX_ATTEMPTS = 8;

/** ssh2 drops a leading zero byte of the key, about one key in 300, and writes a key that neither it nor sshd can read. */
export function generateEd25519KeyPair(generate: () => RawKeyPair = () => utils.generateKeyPairSync('ed25519')): Ed25519KeyPair {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const pair = generate();
    if (utils.parseKey(pair.private) instanceof Error) continue;
    return { privateKey: pair.private, publicKey: pair.public.split(' ').slice(0, 2).join(' ') };
  }
  throw new Error(`ssh2 wrote ${MAX_ATTEMPTS} unreadable ed25519 keys in a row`);
}
