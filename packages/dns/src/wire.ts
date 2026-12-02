import { isIPv4, isIPv6 } from 'net';

export const TYPE = { A: 1, NS: 2, CNAME: 5, MX: 15, TXT: 16, AAAA: 28, OPT: 41 } as const;
export const CLASS_IN = 1;
export const RCODE = { NOERROR: 0, FORMERR: 1, SERVFAIL: 2, NXDOMAIN: 3, NOTIMP: 4, REFUSED: 5 } as const;
export const FLAG = { QR: 0x8000, AA: 0x0400, TC: 0x0200, RD: 0x0100, RA: 0x0080 } as const;
export const MAX_MESSAGE_BYTES = 65535;

export type RecordTypeName = Exclude<keyof typeof TYPE, 'OPT'>;

export interface Question {
  readonly name: string;
  readonly type: number;
  readonly class: number;
}

export interface ResourceRecord {
  readonly name: string;
  readonly type: number;
  readonly class: number;
  readonly ttl: number;
  /** RDATA exactly as on the wire. Names inside it may be compressed when the record was decoded. */
  readonly data: Buffer;
}

export interface Message {
  readonly id: number;
  readonly flags: number;
  readonly questions: readonly Question[];
  readonly answers: readonly ResourceRecord[];
  readonly authorities: readonly ResourceRecord[];
  readonly additionals: readonly ResourceRecord[];
}

export interface DecodedMessage extends Message {
  /** Byte offsets of every TTL field outside OPT records, for in place rewriting by the cache. */
  readonly ttlOffsets: readonly number[];
}

export class WireError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WireError';
  }
}

/** Canonical form used for comparison and cache keys: lower case, no trailing dot, `.` for the root. */
export function normaliseName(name: string): string {
  const trimmed = name.trim().toLowerCase().replace(/\.$/, '');
  return trimmed === '' ? '.' : trimmed;
}

export function encodeName(name: string): Buffer {
  const normalised = normaliseName(name);
  if (normalised === '.') return Buffer.from([0]);
  const parts: Buffer[] = [];
  let total = 1;
  for (const label of normalised.split('.')) {
    const bytes = Buffer.from(label, 'latin1');
    if (bytes.length === 0 || bytes.length > 63) throw new WireError(`label "${label}" must be 1 to 63 bytes`);
    total += bytes.length + 1;
    parts.push(Buffer.from([bytes.length]), bytes);
  }
  if (total > 255) throw new WireError('name is longer than 255 bytes');
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

/** Read a possibly compressed name. Returns the name and the offset just past it in the original position. */
export function readName(message: Buffer, start: number): { name: string; next: number } {
  const labels: string[] = [];
  let offset = start;
  let next = -1;
  let jumps = 0;
  for (;;) {
    if (offset >= message.length) throw new WireError('name runs past the end of the message');
    const length = message[offset] as number;
    if ((length & 0xc0) === 0xc0) {
      if (offset + 1 >= message.length) throw new WireError('truncated compression pointer');
      if (next === -1) next = offset + 2;
      offset = ((length & 0x3f) << 8) | (message[offset + 1] as number);
      jumps += 1;
      if (jumps > 64) throw new WireError('compression pointer loop');
      continue;
    }
    if ((length & 0xc0) !== 0) throw new WireError('unsupported label type');
    if (length === 0) {
      if (next === -1) next = offset + 1;
      break;
    }
    if (offset + 1 + length > message.length) throw new WireError('label runs past the end of the message');
    labels.push(message.toString('latin1', offset + 1, offset + 1 + length).toLowerCase());
    offset += 1 + length;
  }
  return { name: labels.length === 0 ? '.' : labels.join('.'), next };
}

export function decodeMessage(message: Buffer): DecodedMessage {
  if (message.length < 12) throw new WireError('message is shorter than a header');
  const counts = [message.readUInt16BE(4), message.readUInt16BE(6), message.readUInt16BE(8), message.readUInt16BE(10)] as const;
  let offset = 12;
  const questions: Question[] = [];
  for (let i = 0; i < counts[0]; i += 1) {
    const { name, next } = readName(message, offset);
    if (next + 4 > message.length) throw new WireError('truncated question');
    questions.push({ name, type: message.readUInt16BE(next), class: message.readUInt16BE(next + 2) });
    offset = next + 4;
  }
  const ttlOffsets: number[] = [];
  const section = (count: number): ResourceRecord[] => {
    const records: ResourceRecord[] = [];
    for (let i = 0; i < count; i += 1) {
      const { name, next } = readName(message, offset);
      if (next + 10 > message.length) throw new WireError('truncated resource record');
      const type = message.readUInt16BE(next);
      const length = message.readUInt16BE(next + 8);
      if (next + 10 + length > message.length) throw new WireError('RDATA runs past the end of the message');
      if (type !== TYPE.OPT) ttlOffsets.push(next + 4);
      records.push({
        name,
        type,
        class: message.readUInt16BE(next + 2),
        ttl: message.readUInt32BE(next + 4),
        data: message.subarray(next + 10, next + 10 + length),
      });
      offset = next + 10 + length;
    }
    return records;
  };
  const answers = section(counts[1]);
  const authorities = section(counts[2]);
  const additionals = section(counts[3]);
  return { id: message.readUInt16BE(0), flags: message.readUInt16BE(2), questions, answers, authorities, additionals, ttlOffsets };
}

/** Encode without name compression. RDATA is written verbatim, so it must not contain compressed names. */
export function encodeMessage(message: Message): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(message.id & 0xffff, 0);
  header.writeUInt16BE(message.flags & 0xffff, 2);
  header.writeUInt16BE(message.questions.length, 4);
  header.writeUInt16BE(message.answers.length, 6);
  header.writeUInt16BE(message.authorities.length, 8);
  header.writeUInt16BE(message.additionals.length, 10);
  const parts: Buffer[] = [header];
  for (const question of message.questions) {
    const tail = Buffer.alloc(4);
    tail.writeUInt16BE(question.type, 0);
    tail.writeUInt16BE(question.class, 2);
    parts.push(encodeName(question.name), tail);
  }
  for (const record of [...message.answers, ...message.authorities, ...message.additionals]) {
    const fixed = Buffer.alloc(10);
    fixed.writeUInt16BE(record.type, 0);
    fixed.writeUInt16BE(record.class, 2);
    fixed.writeUInt32BE(record.ttl >>> 0, 4);
    fixed.writeUInt16BE(record.data.length, 8);
    parts.push(encodeName(record.name), fixed, record.data);
  }
  const out = Buffer.concat(parts);
  if (out.length > MAX_MESSAGE_BYTES) throw new WireError('message exceeds 65535 bytes');
  return out;
}

export function encodeQuery(id: number, name: string, type: number): Buffer {
  return encodeMessage({ id, flags: FLAG.RD, questions: [{ name, type, class: CLASS_IN }], answers: [], authorities: [], additionals: [] });
}

/** Build a response to `query` that echoes its id, question and RD flag. */
export function buildResponse(query: Message, rcode: number, answers: readonly ResourceRecord[], authoritative: boolean): Buffer {
  const flags = FLAG.QR | (authoritative ? FLAG.AA : FLAG.RA) | (query.flags & FLAG.RD) | (rcode & 0x0f);
  return encodeMessage({ id: query.id, flags, questions: query.questions, answers, authorities: [], additionals: [] });
}

function ipv6Bytes(address: string): Buffer {
  const [head = '', tail] = address.split('::');
  const expand = (part: string): string[] => (part === '' ? [] : part.split(':'));
  const left = expand(head);
  const right = tail === undefined ? [] : expand(tail);
  const groups = tail === undefined ? left : [...left, ...new Array<string>(8 - left.length - right.length).fill('0'), ...right];
  const out = Buffer.alloc(16);
  groups.forEach((group, i) => out.writeUInt16BE(parseInt(group, 16), i * 2));
  return out;
}

/** Encode the presentation form of a record's data. `origin` qualifies relative names. */
export function encodeRdata(type: RecordTypeName, fields: readonly string[], qualify: (name: string) => string): Buffer {
  const need = (count: number): void => {
    if (fields.length !== count) throw new WireError(`${type} needs ${count} data field(s), got ${fields.length}`);
  };
  switch (type) {
    case 'A': {
      need(1);
      const address = fields[0] as string;
      if (!isIPv4(address)) throw new WireError(`"${address}" is not an IPv4 address`);
      return Buffer.from(address.split('.').map(Number));
    }
    case 'AAAA': {
      need(1);
      const address = fields[0] as string;
      if (!isIPv6(address) || address.includes('.')) throw new WireError(`"${address}" is not a plain IPv6 address`);
      return ipv6Bytes(address);
    }
    case 'NS':
    case 'CNAME':
      need(1);
      return encodeName(qualify(fields[0] as string));
    case 'MX': {
      need(2);
      const preference = Number(fields[0]);
      if (!Number.isInteger(preference) || preference < 0 || preference > 65535) throw new WireError('MX preference must be 0 to 65535');
      const head = Buffer.alloc(2);
      head.writeUInt16BE(preference);
      return Buffer.concat([head, encodeName(qualify(fields[1] as string))]);
    }
    case 'TXT': {
      if (fields.length === 0) throw new WireError('TXT needs at least one string');
      return Buffer.concat(
        fields.map((field) => {
          const bytes = Buffer.from(field, 'utf8');
          if (bytes.length > 255) throw new WireError('a TXT string is limited to 255 bytes');
          return Buffer.concat([Buffer.from([bytes.length]), bytes]);
        }),
      );
    }
  }
}

/** Presentation form of A and AAAA data, for callers that want to read answers. */
export function formatAddress(record: ResourceRecord): string {
  if (record.type === TYPE.A && record.data.length === 4) return [...record.data].join('.');
  if (record.type === TYPE.AAAA && record.data.length === 16) {
    const groups: string[] = [];
    for (let i = 0; i < 16; i += 2) groups.push(record.data.readUInt16BE(i).toString(16));
    return groups.join(':');
  }
  throw new WireError('record is not an address record');
}
