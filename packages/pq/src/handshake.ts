import { createHash, createHmac, createPublicKey, decapsulate, diffieHellman, encapsulate, generateKeyPairSync, hkdfSync } from 'crypto';
import type { KeyObject } from 'crypto';

export const SUITE = 'cloudfriend-pq/1 X25519+ML-KEM-768 HKDF-SHA256 AES-256-GCM';
export const INFO_CLIENT_TO_SERVER = 'cloudfriend pq client to server';
export const INFO_SERVER_TO_CLIENT = 'cloudfriend pq server to client';

const KEY_BYTES = 32;
const IV_BYTES = 12;
const MLKEM768_CIPHERTEXT_BYTES = 1088;

/** Key and base nonce protecting one direction of a session. */
export interface DirectionKeys {
  readonly key: Buffer;
  readonly iv: Buffer;
}

export interface SessionKeys {
  readonly clientToServer: DirectionKeys;
  readonly serverToClient: DirectionKeys;
  /** SHA-256 over the suite name and both hello messages. Both sides prove knowledge of the keys over it. */
  readonly transcriptHash: Buffer;
}

export interface HandshakeOptions {
  /**
   * Optional pre shared key. The key exchange itself is unauthenticated; mixing in a PSK is what
   * stops an active attacker from sitting in the middle. Both sides must use the same value.
   */
  readonly psk?: Buffer;
}

/** Private state the client keeps between sending its hello and receiving the reply. */
export interface ClientHandshake {
  readonly hello: Buffer;
  readonly x25519Private: KeyObject;
  readonly kemPrivate: KeyObject;
}

export class HandshakeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HandshakeError';
  }
}

function pack(parts: readonly Buffer[]): Buffer {
  const out: Buffer[] = [];
  for (const part of parts) {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(part.length);
    out.push(length, part);
  }
  return Buffer.concat(out);
}

function unpack(message: Buffer, count: number): Buffer[] {
  const parts: Buffer[] = [];
  let offset = 0;
  for (let i = 0; i < count; i += 1) {
    if (offset + 2 > message.length) throw new HandshakeError('hello message is truncated');
    const length = message.readUInt16BE(offset);
    offset += 2;
    if (offset + length > message.length) throw new HandshakeError('hello message is truncated');
    parts.push(message.subarray(offset, offset + length));
    offset += length;
  }
  if (offset !== message.length) throw new HandshakeError('hello message has trailing bytes');
  return parts;
}

function importPublic(der: Buffer, expected: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch {
    throw new HandshakeError(`peer sent an unreadable ${expected} public key`);
  }
  if (key.asymmetricKeyType !== expected) throw new HandshakeError(`peer key is ${String(key.asymmetricKeyType)}, expected ${expected}`);
  return key;
}

function expand(secret: Buffer, salt: Buffer, info: string): DirectionKeys {
  const okm = Buffer.from(hkdfSync('sha256', secret, salt, Buffer.from(info, 'utf8'), KEY_BYTES + IV_BYTES));
  return { key: okm.subarray(0, KEY_BYTES), iv: okm.subarray(KEY_BYTES) };
}

/**
 * Derive both direction keys. The X25519 secret and the ML-KEM secret are concatenated as HKDF input
 * keying material, so the output stays secret as long as either of the two exchanges is unbroken.
 */
function deriveKeys(ecdhSecret: Buffer, kemSecret: Buffer, clientHello: Buffer, serverHello: Buffer, options: HandshakeOptions): SessionKeys {
  const transcriptHash = createHash('sha256').update(SUITE, 'utf8').update(clientHello).update(serverHello).digest();
  const salt = options.psk === undefined ? transcriptHash : createHmac('sha256', options.psk).update(transcriptHash).digest();
  const secret = Buffer.concat([ecdhSecret, kemSecret]);
  try {
    return {
      clientToServer: expand(secret, salt, INFO_CLIENT_TO_SERVER),
      serverToClient: expand(secret, salt, INFO_SERVER_TO_CLIENT),
      transcriptHash,
    };
  } finally {
    secret.fill(0);
  }
}

/** Client step 1: fresh X25519 and ML-KEM-768 key pairs, public halves in the hello. */
export function createClientHello(): ClientHandshake {
  const x25519 = generateKeyPairSync('x25519');
  const kem = generateKeyPairSync('ml-kem-768');
  const hello = pack([x25519.publicKey.export({ format: 'der', type: 'spki' }), kem.publicKey.export({ format: 'der', type: 'spki' })]);
  return { hello, x25519Private: x25519.privateKey, kemPrivate: kem.privateKey };
}

/** Server step: answer a client hello with an X25519 share and an ML-KEM ciphertext, and derive the keys. */
export function respondToClientHello(clientHello: Buffer, options: HandshakeOptions = {}): { hello: Buffer; keys: SessionKeys } {
  const [x25519Der, kemDer] = unpack(clientHello, 2) as [Buffer, Buffer];
  const clientX25519 = importPublic(x25519Der, 'x25519');
  const clientKem = importPublic(kemDer, 'ml-kem-768');
  const ephemeral = generateKeyPairSync('x25519');
  const ecdhSecret = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: clientX25519 });
  const { sharedKey, ciphertext } = encapsulate(clientKem);
  const hello = pack([ephemeral.publicKey.export({ format: 'der', type: 'spki' }), Buffer.from(ciphertext)]);
  return { hello, keys: deriveKeys(ecdhSecret, Buffer.from(sharedKey), clientHello, hello, options) };
}

/** Client step 2: decapsulate, finish X25519 and derive the same keys as the server. */
export function completeHandshake(state: ClientHandshake, serverHello: Buffer, options: HandshakeOptions = {}): SessionKeys {
  const [x25519Der, ciphertext] = unpack(serverHello, 2) as [Buffer, Buffer];
  if (ciphertext.length !== MLKEM768_CIPHERTEXT_BYTES) throw new HandshakeError('ML-KEM ciphertext has the wrong length');
  const ecdhSecret = diffieHellman({ privateKey: state.x25519Private, publicKey: importPublic(x25519Der, 'x25519') });
  const kemSecret = Buffer.from(decapsulate(state.kemPrivate, ciphertext));
  return deriveKeys(ecdhSecret, kemSecret, state.hello, serverHello, options);
}
