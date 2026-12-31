import { describe, expect, test } from 'bun:test';
import { utils } from 'ssh2';
import { generateEd25519KeyPair } from '../node-key';

/** Written by ssh2's generateKeyPairSync with the leading zero byte of the key dropped. */
const TRUNCATED_PRIVATE = `-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMgAAAAtz
c2gtZWQyNTUxOQAAAB+9Nq2z8Yc0YGakbqaE6o/mISf60e9tXq70M6b9U/ImAAAA
iHH61K1x+tStAAAAC3NzaC1lZDI1NTE5AAAAH702rbPxhzRgZqRupoTqj+YhJ/rR
721ervQzpv1T8iYAAAA/N42gYgnxzVsnxdqZuj1URQlVC+Nzqhj4czIDym0pzRC9
Nq2z8Yc0YGakbqaE6o/mISf60e9tXq70M6b9U/ImAAAAAAECAwQFBgc=
-----END OPENSSH PRIVATE KEY-----
`;
const READABLE_PRIVATE = `-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtz
c2gtZWQyNTUxOQAAACDgWDMqO85ggeOhZ/y+7RMVrePauBEMEm37l56dB2G4FAAA
AIiZJhmXmSYZlwAAAAtzc2gtZWQyNTUxOQAAACDgWDMqO85ggeOhZ/y+7RMVrePa
uBEMEm37l56dB2G4FAAAAEDYwBzeLae4qEy8V15ECjMgdwroxDz56mhrds5djutu
ZeBYMyo7zmCB46Fn/L7tExWt49q4EQwSbfuXnp0HYbgUAAAAAAECAwQF
-----END OPENSSH PRIVATE KEY-----
`;
const READABLE = { private: READABLE_PRIVATE, public: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOBYMyo7zmCB46Fn/L7tExWt49q4EQwSbfuXnp0HYbgU' };
const TRUNCATED = { private: TRUNCATED_PRIVATE, public: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAH702rbPxhzRgZqRupoTqj+YhJ/rR721ervQzpv1T8iY=' };

describe('generateEd25519KeyPair', () => {
  test('returns a key pair ssh2 reads back, with the public key in authorized_keys form', () => {
    const pair = generateEd25519KeyPair();
    const parsed = utils.parseKey(pair.privateKey);
    if (parsed instanceof Error) throw parsed;
    expect(parsed.type).toBe('ssh-ed25519');
    expect(pair.publicKey).toBe(`ssh-ed25519 ${parsed.getPublicSSH().toString('base64')}`);
  });

  test('draws again when ssh2 writes a key with its leading zero byte dropped', () => {
    const draws = [TRUNCATED, TRUNCATED, READABLE];
    expect(generateEd25519KeyPair(() => draws.shift()!)).toEqual({ privateKey: READABLE_PRIVATE, publicKey: READABLE.public });
    expect(draws).toEqual([]);
  });

  test('gives up rather than return a key nothing can read', () => {
    expect(() => generateEd25519KeyPair(() => TRUNCATED)).toThrow('ssh2 wrote 8 unreadable ed25519 keys in a row');
  });

  test('makes a key under Node, which runs the server in `bun dev`', async () => {
    const source = await Bun.file(new URL('../node-key.ts', import.meta.url)).text();
    const script = `${new Bun.Transpiler({ loader: 'ts' }).transformSync(source)}\nconsole.log(generateEd25519KeyPair().publicKey);`;
    const node = Bun.spawnSync(['node', '--input-type=module'], { stdin: Buffer.from(script), cwd: import.meta.dir });
    expect(node.stdout.toString(), node.stderr.toString()).toStartWith('ssh-ed25519 ');
  });
});
