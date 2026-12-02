import { CLASS_IN, RCODE, TYPE, WireError, encodeRdata, normaliseName, readName } from './wire';
import type { RecordTypeName, ResourceRecord } from './wire';

export class ZoneParseError extends Error {
  constructor(
    readonly line: number,
    message: string,
  ) {
    super(`line ${line}: ${message}`);
    this.name = 'ZoneParseError';
  }
}

export interface ZoneAnswer {
  readonly rcode: number;
  readonly answers: readonly ResourceRecord[];
}

const SUPPORTED: readonly RecordTypeName[] = ['A', 'AAAA', 'CNAME', 'MX', 'NS', 'TXT'];
const MAX_CNAME_CHAIN = 8;

function isSupported(value: string): value is RecordTypeName {
  return SUPPORTED.some((type) => type === value);
}

/** Split a line into fields, honouring double quoted strings and `;` comments. */
function tokenise(line: string, lineNumber: number): string[] {
  const fields: string[] = [];
  let i = 0;
  while (i < line.length) {
    const char = line[i] as string;
    if (char === ';') break;
    if (char === ' ' || char === '\t') {
      i += 1;
    } else if (char === '"') {
      let value = '';
      i += 1;
      for (;;) {
        if (i >= line.length) throw new ZoneParseError(lineNumber, 'unterminated quoted string');
        if (line[i] === '\\' && i + 1 < line.length) {
          value += line[i + 1];
          i += 2;
        } else if (line[i] === '"') {
          i += 1;
          break;
        } else {
          value += line[i];
          i += 1;
        }
      }
      fields.push(value);
    } else {
      let end = i;
      while (end < line.length && !' \t;'.includes(line[end] as string)) end += 1;
      fields.push(line.slice(i, end));
      i = end;
    }
  }
  return fields;
}

/** One authoritative zone: an origin and the records at or below it. */
export class Zone {
  private readonly byName = new Map<string, ResourceRecord[]>();

  constructor(
    readonly origin: string,
    readonly records: readonly ResourceRecord[],
  ) {
    for (const record of records) {
      const list = this.byName.get(record.name);
      if (list === undefined) this.byName.set(record.name, [record]);
      else list.push(record);
    }
  }

  contains(name: string): boolean {
    const normalised = normaliseName(name);
    return this.origin === '.' || normalised === this.origin || normalised.endsWith(`.${this.origin}`);
  }

  /**
   * Answer a question from zone data. A CNAME at the name is followed inside the zone.
   * NXDOMAIN means no record of any type exists at the name; NOERROR with no answers means the
   * name exists but has no record of the requested type.
   */
  lookup(name: string, type: number): ZoneAnswer {
    const answers: ResourceRecord[] = [];
    let current = normaliseName(name);
    for (let hop = 0; hop <= MAX_CNAME_CHAIN; hop += 1) {
      const records = this.byName.get(current);
      if (records === undefined) return { rcode: hop === 0 ? RCODE.NXDOMAIN : RCODE.NOERROR, answers };
      const direct = records.filter((record) => record.type === type);
      if (direct.length > 0) return { rcode: RCODE.NOERROR, answers: [...answers, ...direct] };
      const alias = records.find((record) => record.type === TYPE.CNAME);
      if (alias === undefined) return { rcode: RCODE.NOERROR, answers };
      answers.push(alias);
      current = readName(alias.data, 0).name;
      if (!this.contains(current)) return { rcode: RCODE.NOERROR, answers };
    }
    return { rcode: RCODE.SERVFAIL, answers: [] };
  }
}

/**
 * Parse a zone in master file syntax, one record per line:
 *   `$ORIGIN example.test.`, `$TTL 300`, `name [ttl] [IN] TYPE data...`
 * `@` is the origin, names without a trailing dot are relative to it, and a line starting with
 * white space reuses the previous owner. Parenthesised multi line records are not supported.
 */
export function parseZone(text: string, defaultOrigin?: string): Zone {
  let origin = defaultOrigin === undefined ? null : normaliseName(defaultOrigin);
  let defaultTtl = 300;
  let owner: string | null = null;
  const records: ResourceRecord[] = [];

  const qualify = (name: string, lineNumber: number): string => {
    if (name.endsWith('.')) return normaliseName(name);
    if (origin === null) throw new ZoneParseError(lineNumber, `relative name "${name}" before $ORIGIN`);
    if (name === '@') return origin;
    return origin === '.' ? normaliseName(name) : normaliseName(`${name}.${origin}`);
  };

  text.split(/\r?\n/).forEach((raw, index) => {
    const lineNumber = index + 1;
    if (raw.includes('(') && !raw.includes('"')) throw new ZoneParseError(lineNumber, 'multi line records are not supported');
    const fields = tokenise(raw, lineNumber);
    if (fields.length === 0) return;
    const first = fields[0] as string;
    if (first === '$ORIGIN') {
      if (fields.length !== 2 || !(fields[1] as string).endsWith('.')) throw new ZoneParseError(lineNumber, '$ORIGIN needs one absolute name');
      origin = normaliseName(fields[1] as string);
      return;
    }
    if (first === '$TTL') {
      const ttl = Number(fields[1]);
      if (fields.length !== 2 || !Number.isInteger(ttl) || ttl < 0) throw new ZoneParseError(lineNumber, '$TTL needs a non negative integer');
      defaultTtl = ttl;
      return;
    }
    if (first.startsWith('$')) throw new ZoneParseError(lineNumber, `unsupported directive ${first}`);

    const rest = [...fields];
    if (!/^[ \t]/.test(raw)) owner = qualify(rest.shift() as string, lineNumber);
    if (owner === null) throw new ZoneParseError(lineNumber, 'record without an owner name');
    let ttl = defaultTtl;
    if (rest[0] !== undefined && /^\d+$/.test(rest[0])) ttl = Number(rest.shift());
    if (rest[0]?.toUpperCase() === 'IN') rest.shift();
    const typeName = rest.shift()?.toUpperCase();
    if (typeName === undefined || !isSupported(typeName)) {
      throw new ZoneParseError(lineNumber, `unsupported record type ${typeName ?? '(missing)'}`);
    }
    try {
      const data = encodeRdata(typeName, rest, (name) => qualify(name, lineNumber));
      records.push({ name: owner, type: TYPE[typeName], class: CLASS_IN, ttl, data });
    } catch (error: unknown) {
      if (error instanceof WireError) throw new ZoneParseError(lineNumber, error.message);
      throw error;
    }
  });

  if (origin === null) throw new ZoneParseError(1, 'zone has no $ORIGIN');
  return new Zone(origin, records);
}

/** Pick the zone with the longest origin that contains `name`. */
export function findZone(zones: readonly Zone[], name: string): Zone | null {
  let best: Zone | null = null;
  for (const zone of zones) {
    if (zone.contains(name) && (best === null || zone.origin.length > best.origin.length)) best = zone;
  }
  return best;
}
