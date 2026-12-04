import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { SCHEMAS, openApiDocument } from './schemas';
import { SignatureVerifier } from './signing';
import { ConfigStore, RESOURCE_NAMES, StoreError } from './store';
import type { ResourceMap, ResourceName } from './store';

export const API_VERSION = '0.4.0';

export interface ControlOptions {
  /** Shared HMAC secret, at least 16 bytes. */
  readonly secret: string;
  /** JSON file the configuration is persisted to. In memory only when omitted. */
  readonly dataFile?: string;
  readonly now?: () => number;
  readonly logger?: boolean;
}

export interface ControlApp {
  readonly app: FastifyInstance;
  readonly store: ConfigStore;
}

const STATUS: Readonly<Record<StoreError['code'], number>> = { not_found: 404, conflict: 409, invalid: 422 };

/**
 * Build the control API.
 *
 * Request flow for `/v1/*`: the body is kept as raw bytes, the signature is verified over those
 * bytes, and only then is the body parsed and validated. An unsigned request therefore always gets
 * 401, whatever else is wrong with it.
 */
export function createControlApp(options: ControlOptions): ControlApp {
  const store = new ConfigStore(options.dataFile);
  const verifier = new SignatureVerifier(options.secret, options.now);
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 256 * 1024,
    // Reject what the schema does not allow instead of silently dropping or converting it.
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
  });

  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

  app.addHook('preValidation', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.url.startsWith('/v1/')) return;
    const raw = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const verdict = verifier.verify({ method: request.method, path: request.url, body: raw }, request.headers);
    if (!verdict.ok) {
      await reply.code(401).send({ error: `signature_${verdict.reason}`, message: 'request signature was not accepted' });
      return;
    }
    if (request.method === 'POST' || request.method === 'PUT') {
      try {
        request.body = JSON.parse(raw.toString('utf8'));
      } catch {
        await reply.code(400).send({ error: 'bad_json', message: 'request body is not valid JSON' });
      }
    } else {
      request.body = undefined;
    }
  });

  app.setErrorHandler(async (error: unknown, _request, reply) => {
    if (error instanceof StoreError) {
      await reply.code(STATUS[error.code]).send({ error: error.code, message: error.message });
      return;
    }
    const fastifyError = error as { validation?: unknown; statusCode?: number; message?: string };
    if (fastifyError.validation !== undefined) {
      await reply.code(400).send({ error: 'schema', message: fastifyError.message ?? 'body does not match the schema' });
      return;
    }
    const status = typeof fastifyError.statusCode === 'number' && fastifyError.statusCode >= 400 && fastifyError.statusCode < 500 ? fastifyError.statusCode : 500;
    await reply.code(status).send({ error: status === 500 ? 'internal' : 'bad_request', message: status === 500 ? 'internal error' : (fastifyError.message ?? 'bad request') });
  });

  app.setNotFoundHandler(async (_request, reply) => {
    await reply.code(404).send({ error: 'not_found', message: 'no such route' });
  });

  const document = openApiDocument(API_VERSION);
  app.get('/healthz', async () => ({ status: 'ok', version: store.snapshot().version }));
  app.get('/openapi.json', async () => document);
  app.get('/v1/config', async () => store.snapshot());

  const register = <K extends ResourceName>(name: K): void => {
    type Item = ResourceMap[K];
    const body = SCHEMAS[name];
    app.get(`/v1/${name}`, async () => store.list(name));
    app.get<{ Params: { id: string } }>(`/v1/${name}/:id`, async (request) => store.get(name, request.params.id));
    app.post(`/v1/${name}`, { schema: { body } }, async (request, reply) => {
      const created = store.create(name, request.body as Item);
      return reply.code(201).send(created);
    });
    app.put<{ Params: { id: string } }>(`/v1/${name}/:id`, { schema: { body } }, async (request) =>
      store.replace(name, request.params.id, request.body as Item),
    );
    app.delete<{ Params: { id: string } }>(`/v1/${name}/:id`, async (request, reply) => {
      store.remove(name, request.params.id);
      return reply.code(204).send();
    });
  };
  for (const name of RESOURCE_NAMES) register(name);

  return { app, store };
}
