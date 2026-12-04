import { ACTIONS } from '@cloudfriend/shield';
import type { ResourceName } from './store';

export type JsonSchema = { readonly [key: string]: unknown };

const id = { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,62}$' } as const;
const positiveInt = { type: 'integer', minimum: 1 } as const;
const stringList = { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } } as const;

const windowLimit = {
  type: 'object',
  additionalProperties: false,
  required: ['limit', 'windowMs'],
  properties: { limit: positiveInt, windowMs: positiveInt },
} as const;

/** JSON Schemas of the four resources. They validate request bodies and are published in the OpenAPI document. */
export const SCHEMAS: Readonly<Record<ResourceName, JsonSchema>> = {
  zones: {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'hostname'],
    properties: {
      id,
      hostname: { type: 'string', minLength: 1, maxLength: 253 },
      underAttack: { type: 'boolean' },
      rateLimit: {
        type: 'object',
        additionalProperties: false,
        required: ['perClient'],
        properties: {
          perClient: windowLimit,
          perZone: windowLimit,
          burst: {
            type: 'object',
            additionalProperties: false,
            required: ['capacity', 'refillPerSecond'],
            properties: { capacity: { type: 'number', minimum: 1 }, refillPerSecond: { type: 'number', exclusiveMinimum: 0 } },
          },
        },
      },
      ban: {
        type: 'object',
        additionalProperties: false,
        required: ['afterViolations', 'ttlMs'],
        properties: { afterViolations: positiveInt, ttlMs: positiveInt },
      },
      tls: {
        type: 'object',
        additionalProperties: false,
        required: ['certFile', 'keyFile'],
        properties: { certFile: { type: 'string', minLength: 1 }, keyFile: { type: 'string', minLength: 1 } },
      },
    },
  },
  upstreams: {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'url'],
    properties: { id, url: { type: 'string', minLength: 1 }, timeoutMs: { type: 'integer', minimum: 1, maximum: 600000 } },
  },
  routes: {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'zoneId', 'pathPrefix'],
    properties: {
      id,
      zoneId: id,
      pathPrefix: { type: 'string', pattern: '^/' },
      upstreamId: id,
      workerCode: { type: 'string', minLength: 1, maxLength: 65536 },
      responseHeaders: {
        type: 'object',
        additionalProperties: false,
        properties: {
          set: { type: 'object', additionalProperties: { type: 'string' } },
          remove: { type: 'array', items: { type: 'string', minLength: 1 } },
        },
      },
      maxBodyBytes: { type: 'integer', minimum: 0 },
    },
  },
  rules: {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'zoneId', 'priority', 'action', 'when'],
    properties: {
      id,
      zoneId: id,
      priority: { type: 'integer' },
      action: { type: 'string', enum: [...ACTIONS] },
      when: {
        type: 'object',
        additionalProperties: false,
        properties: {
          methods: stringList,
          pathRegex: { type: 'string', minLength: 1, maxLength: 512 },
          contentTypes: stringList,
          headerPresent: stringList,
          headerAbsent: stringList,
          bodySizeOver: { type: 'number', minimum: 0 },
          anomalyScoreAtLeast: { type: 'number', minimum: 0 },
        },
      },
      throttle: windowLimit,
      description: { type: 'string' },
      enabled: { type: 'boolean' },
    },
  },
};

const SINGULAR: Readonly<Record<ResourceName, string>> = { zones: 'Zone', upstreams: 'Upstream', routes: 'Route', rules: 'Rule' };

const errorResponse = (description: string): JsonSchema => ({
  description,
  content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
});

/** Build the OpenAPI 3.0 document describing the API. */
export function openApiDocument(version: string): JsonSchema {
  const paths: Record<string, JsonSchema> = {
    '/healthz': { get: { summary: 'Liveness probe', security: [], responses: { '200': { description: 'The API is up' } } } },
    '/v1/config': {
      get: {
        summary: 'Full configuration snapshot read by the edge',
        responses: {
          '200': { description: 'Snapshot', content: { 'application/json': { schema: { $ref: '#/components/schemas/ConfigSnapshot' } } } },
          '401': errorResponse('Missing, invalid or replayed signature'),
        },
      },
    },
  };
  const schemas: Record<string, JsonSchema> = {
    Error: { type: 'object', required: ['error', 'message'], properties: { error: { type: 'string' }, message: { type: 'string' } } },
    ConfigSnapshot: {
      type: 'object',
      required: ['version', 'zones', 'routes', 'rules', 'upstreams'],
      properties: {
        version: { type: 'integer' },
        ...Object.fromEntries(
          (Object.keys(SCHEMAS) as ResourceName[]).map((name) => [name, { type: 'array', items: { $ref: `#/components/schemas/${SINGULAR[name]}` } }]),
        ),
      },
    },
  };
  for (const name of Object.keys(SCHEMAS) as ResourceName[]) {
    const ref = { $ref: `#/components/schemas/${SINGULAR[name]}` };
    const body = { required: true, content: { 'application/json': { schema: ref } } };
    const one = { description: SINGULAR[name], content: { 'application/json': { schema: ref } } };
    const idParameter = { name: 'id', in: 'path', required: true, schema: id };
    const unauthorised = errorResponse('Missing, invalid or replayed signature');
    schemas[SINGULAR[name]] = SCHEMAS[name];
    paths[`/v1/${name}`] = {
      get: {
        summary: `List ${name}`,
        responses: { '200': { description: 'List', content: { 'application/json': { schema: { type: 'array', items: ref } } } }, '401': unauthorised },
      },
      post: {
        summary: `Create one of ${name}`,
        requestBody: body,
        responses: {
          '201': one,
          '400': errorResponse('Body does not match the schema'),
          '401': unauthorised,
          '409': errorResponse('Id or unique field already taken'),
          '422': errorResponse('Body is well formed but inconsistent with the configuration'),
        },
      },
    };
    paths[`/v1/${name}/{id}`] = {
      get: { summary: `Read one of ${name}`, parameters: [idParameter], responses: { '200': one, '401': unauthorised, '404': errorResponse('Unknown id') } },
      put: {
        summary: `Replace one of ${name}`,
        parameters: [idParameter],
        requestBody: body,
        responses: { '200': one, '400': errorResponse('Body does not match the schema'), '401': unauthorised, '404': errorResponse('Unknown id'), '422': errorResponse('Inconsistent body') },
      },
      delete: {
        summary: `Delete one of ${name}`,
        parameters: [idParameter],
        responses: { '204': { description: 'Deleted' }, '401': unauthorised, '404': errorResponse('Unknown id'), '409': errorResponse('Still referenced') },
      },
    };
  }
  const header = (name: string, description: string): JsonSchema => ({ type: 'apiKey', in: 'header', name, description });
  return {
    openapi: '3.0.3',
    info: {
      title: 'Cloudfriend control API',
      version,
      description: 'Zones, routes, rules and upstreams. Every /v1 request carries an HMAC-SHA256 signature over method, path, timestamp, nonce and body digest.',
    },
    paths,
    components: {
      schemas,
      securitySchemes: {
        timestamp: header('x-cloudfriend-timestamp', 'Unix time in seconds, at most 60 seconds away from the server clock'),
        nonce: header('x-cloudfriend-nonce', 'Random value, accepted once'),
        signature: header('x-cloudfriend-signature', 'Hex HMAC-SHA256 of METHOD, path, timestamp, nonce and SHA-256 of the body, joined by newlines'),
      },
    },
    security: [{ timestamp: [], nonce: [], signature: [] }],
  };
}
