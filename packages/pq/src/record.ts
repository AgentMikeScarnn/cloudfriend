import { createCipheriv, createDecipheriv, hkdfSync } from 'crypto';
import type { DirectionKeys } from './handshake';

export const RECORD_FINISHED = 1;
export const RECORD_DATA = 2;
export const DEFAULT_REKEY_AFTER = 4096;
export const MAX_PLAINTEXT_BYTES = 1 << 20;

const HEADER_BYTES = 9;
const TAG_BYTES = 16;
const INFO_REKEY = Buffer.from('cloudfriend pq rekey', 'utf8');
const NO_SALT = Buffer.alloc(0);

/** Raised when a record cannot be authenticated, is out of order or malformed. The session must be dropped. */
export class RecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecordError';
  }
}

function nonceFor(iv: Buffer, sequence: bigint): Buffer {
  const nonce = Buffer.from(iv);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(sequence);
  for (let i = 0; i < 8; i += 1) nonce[4 + i] = (nonce[4 + i] as number) ^ (counter[i] as number);
  return nonce;
}

function ratchet(keys: DirectionKeys): DirectionKeys {
  const okm = Buffer.from(hkdfSync('sha256', keys.key, NO_SALT, INFO_REKEY, 44));
  return { key: okm.subarray(0, 32), iv: okm.subarray(32) };
}

function header(type: number, sequence: bigint): Buffer {
  const out = Buffer.alloc(HEADER_BYTES);
  out.writeUInt8(type, 0);
  out.writeBigUInt64BE(sequence, 1);
  return out;
}

/**
 * State shared by both ends of one direction: the sequence number of the next record and the key of
 * the current epoch. The key is replaced through a one way ratchet every `rekeyAfter` records, at the
 * same sequence number on both sides, so no rekey message is needed.
 */
abstract class RecordState {
  protected sequence = 0n;
  protected keys: DirectionKeys;
  private readonly rekeyAfter: bigint;
  private currentEpoch = 0;

  constructor(keys: DirectionKeys, rekeyAfter: number) {
    if (!Number.isInteger(rekeyAfter) || rekeyAfter < 1) throw new RangeError('rekeyAfter must be a positive integer');
    if (keys.key.length !== 32 || keys.iv.length !== 12) throw new RangeError('direction keys must be 32 + 12 bytes');
    this.keys = { key: Buffer.from(keys.key), iv: Buffer.from(keys.iv) };
    this.rekeyAfter = BigInt(rekeyAfter);
  }

  /** Number of ratchet steps taken so far. */
  get epoch(): number {
    return this.currentEpoch;
  }

  protected advance(): void {
    this.sequence += 1n;
    if (this.sequence % this.rekeyAfter === 0n) {
      const next = ratchet(this.keys);
      this.keys.key.fill(0);
      this.keys = next;
      this.currentEpoch += 1;
    }
  }
}

/** Seals records: `type (1) | sequence (8) | ciphertext | tag (16)`, the 9 byte header is authenticated. */
export class RecordWriter extends RecordState {
  constructor(keys: DirectionKeys, rekeyAfter = DEFAULT_REKEY_AFTER) {
    super(keys, rekeyAfter);
  }

  seal(plaintext: Uint8Array, type = RECORD_DATA): Buffer {
    if (plaintext.length > MAX_PLAINTEXT_BYTES) throw new RangeError(`a record carries at most ${MAX_PLAINTEXT_BYTES} bytes`);
    const head = header(type, this.sequence);
    const cipher = createCipheriv('aes-256-gcm', this.keys.key, nonceFor(this.keys.iv, this.sequence));
    cipher.setAAD(head);
    const record = Buffer.concat([head, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    this.advance();
    return record;
  }
}

/** Opens records in order. Any failure is final for the direction: the reader does not advance. */
export class RecordReader extends RecordState {
  constructor(keys: DirectionKeys, rekeyAfter = DEFAULT_REKEY_AFTER) {
    super(keys, rekeyAfter);
  }

  open(record: Uint8Array): { type: number; payload: Buffer } {
    const buffer = Buffer.from(record.buffer, record.byteOffset, record.byteLength);
    if (buffer.length < HEADER_BYTES + TAG_BYTES) throw new RecordError('record is shorter than header and tag');
    if (buffer.length > HEADER_BYTES + TAG_BYTES + MAX_PLAINTEXT_BYTES) throw new RecordError('record is too large');
    const head = buffer.subarray(0, HEADER_BYTES);
    const sequence = head.readBigUInt64BE(1);
    if (sequence !== this.sequence) throw new RecordError(`unexpected sequence ${sequence}, expected ${this.sequence}`);
    const decipher = createDecipheriv('aes-256-gcm', this.keys.key, nonceFor(this.keys.iv, sequence));
    decipher.setAAD(head);
    decipher.setAuthTag(buffer.subarray(buffer.length - TAG_BYTES));
    let payload: Buffer;
    try {
      payload = Buffer.concat([decipher.update(buffer.subarray(HEADER_BYTES, buffer.length - TAG_BYTES)), decipher.final()]);
    } catch {
      throw new RecordError('record failed authentication');
    }
    this.advance();
    return { type: head.readUInt8(0), payload };
  }
}

/** Splits a byte stream into `length (4) | frame` units. */
export class FrameDecoder {
  private buffered: Buffer = Buffer.alloc(0);

  constructor(private readonly maxFrameBytes = HEADER_BYTES + TAG_BYTES + MAX_PLAINTEXT_BYTES) {}

  push(chunk: Uint8Array): Buffer[] {
    this.buffered = this.buffered.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffered, chunk]);
    const frames: Buffer[] = [];
    while (this.buffered.length >= 4) {
      const length = this.buffered.readUInt32BE(0);
      if (length > this.maxFrameBytes) throw new RecordError(`frame of ${length} bytes exceeds the limit`);
      if (this.buffered.length < 4 + length) break;
      frames.push(this.buffered.subarray(4, 4 + length));
      this.buffered = this.buffered.subarray(4 + length);
    }
    return frames;
  }
}

export function encodeFrame(payload: Uint8Array): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(payload.length);
  return Buffer.concat([length, payload]);
}
