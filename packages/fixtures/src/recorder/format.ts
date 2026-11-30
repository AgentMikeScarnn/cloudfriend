/**
 * An unmatched request as captured for recording.
 * Contract: `method` is lower case, `path` excludes the query string, `headers` are already redacted.
 * Failure mode: none.
 * Ordering: plain data.
 */
export interface CapturedRequest {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, unknown>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

const SECRET_HEADERS: readonly string[] = ['authorization', 'cookie', 'proxy-authorization', 'x-cloudfriend-signature'];

/**
 * Flatten request headers and drop credentials before they reach disk.
 * Contract: repeated headers are joined with `, `; authorization, cookie and signature headers are removed.
 * Failure mode: never throws.
 * Ordering: pure.
 */
export function redactHeaders(headers: Readonly<Record<string, string | readonly string[] | undefined>>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (value === undefined || SECRET_HEADERS.includes(lower)) continue;
    result[lower] = typeof value === 'string' ? value : value.join(', ');
  }
  return result;
}

/**
 * File name of a recorded fixture.
 * Contract: counter 0 gives `<method>.js`, counter n gives `<method>.<n>.js`.
 * Failure mode: none.
 * Ordering: pure.
 */
export function recordedFileName(method: string, counter: number): string {
  const lower = method.toLowerCase();
  return counter === 0 ? `${lower}.js` : `${lower}.${counter}.js`;
}

function toJson(value: unknown): unknown {
  try {
    const text = JSON.stringify(value);
    if (text === undefined) return null;
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Serialise a captured request into the text of a fixture module.
 * Contract: the result is a CommonJS module exporting `request` (the capture) and a placeholder
 * `response` with status 501, so it passes fixture validation unchanged.
 * Failure mode: never throws; values that cannot be represented as JSON become null.
 * Ordering: pure; equal input gives byte identical output.
 */
export function formatFixtureModule(captured: CapturedRequest): string {
  const method = captured.method.toUpperCase().replace(/[^A-Z]/g, '');
  const path = captured.path.replace(/[\r\n]/g, ' ');
  const module = {
    request: {
      method: captured.method.toLowerCase(),
      path: captured.path,
      query: toJson(captured.query),
      headers: toJson(captured.headers),
      body: toJson(captured.body),
    },
    response: {
      status: 501,
      headers: { 'content-type': 'application/json' },
      body: { code: 'RECORDED_PLACEHOLDER', message: 'edit this response, then move the file into a scenario' },
    },
  };
  return [
    `// Recorded request: ${method} ${path}`,
    '// Move this file into a scenario directory as <method>.js and edit `response` to replay it.',
    `module.exports = ${JSON.stringify(module, null, 2)};`,
    '',
  ].join('\n');
}
