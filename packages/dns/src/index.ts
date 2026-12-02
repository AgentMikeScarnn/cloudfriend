export {
  CLASS_IN,
  FLAG,
  MAX_MESSAGE_BYTES,
  RCODE,
  TYPE,
  WireError,
  buildResponse,
  decodeMessage,
  encodeMessage,
  encodeName,
  encodeQuery,
  encodeRdata,
  formatAddress,
  normaliseName,
  readName,
} from './wire';
export type { DecodedMessage, Message, Question, RecordTypeName, ResourceRecord } from './wire';
export { Zone, ZoneParseError, findZone, parseZone } from './zone';
export type { ZoneAnswer } from './zone';
export { Resolver, TtlCache, forward } from './resolver';
export type { AnswerSource, CacheOptions, ResolverOptions, Upstream } from './resolver';
export { DOH_MEDIA_TYPE, DOH_PATH, createDohHandler, createDotServer, devCertificate, startDns } from './server';
export type { DnsServers, StartOptions, TlsMaterial } from './server';
