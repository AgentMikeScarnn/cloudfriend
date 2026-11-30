/**
 * Log levels in increasing severity; `silent` suppresses everything.
 * Contract: ordering is debug, info, warn, error, silent.
 * Failure mode: none.
 * Ordering: plain data.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

/**
 * Destination of formatted log lines.
 * Contract: receives one complete line without a trailing newline.
 * Failure mode: a throwing sink propagates to the caller of the logger.
 * Ordering: called synchronously, in call order.
 */
export type LogSink = (line: string) => void;

/**
 * Levelled logger bound to one sink.
 * Contract: a message below the configured level is dropped without formatting its fields.
 * Failure mode: fields that cannot be serialised are replaced by a marker string.
 * Ordering: writes are synchronous and keep call order.
 */
export interface Logger {
  debug(message: string, fields?: Readonly<Record<string, unknown>>): void;
  info(message: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(message: string, fields?: Readonly<Record<string, unknown>>): void;
  error(message: string, fields?: Readonly<Record<string, unknown>>): void;
}

const ORDER: readonly LogLevel[] = ['debug', 'info', 'warn', 'error', 'silent'];

/**
 * Narrow a string to `LogLevel`.
 * Contract: true only for an exact match.
 * Failure mode: returns false, never throws.
 * Ordering: pure.
 */
export function isLogLevel(value: string): value is LogLevel {
  return ORDER.some((level) => level === value);
}

function serialise(fields: Readonly<Record<string, unknown>> | undefined): string {
  if (fields === undefined) return '';
  try {
    return ` ${JSON.stringify(fields)}`;
  } catch {
    return ' {"fields":"unserialisable"}';
  }
}

/**
 * Create a logger writing to `sink`. No global state is read or written.
 * Contract: lines look like `[level] message {"field":1}`.
 * Failure mode: never throws by itself; sink errors propagate.
 * Ordering: safe to call from any handler, output order equals call order.
 */
export function createLogger(level: LogLevel, sink: LogSink): Logger {
  const threshold = ORDER.indexOf(level);
  const write = (at: LogLevel, message: string, fields?: Readonly<Record<string, unknown>>): void => {
    if (ORDER.indexOf(at) < threshold) return;
    sink(`[${at}] ${message}${serialise(fields)}`);
  };
  return {
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
  };
}
