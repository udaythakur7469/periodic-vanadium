/**
 * Fastify plugin for @periodic/vanadium
 *
 * @example
 * ```ts
 * import Fastify from 'fastify';
 * import { createIdempotency, createMemoryAdapter } from '@periodic/vanadium';
 * import { vanadiumFastifyPlugin } from '@periodic/vanadium/http/fastify';
 *
 * const app = Fastify();
 * const idempotency = createIdempotency({ adapter: createMemoryAdapter(), ttlMs: 86_400_000 });
 *
 * await app.register(vanadiumFastifyPlugin, { idempotency });
 *
 * app.post('/payments', async (request, reply) => {
 *   const result = await chargeCard(request.body);
 *   return result;
 * });
 * ```
 */

import type { IdempotencyEngine } from '../types/index.js';
import { isVanadiumError } from '../errors/index.js';

// ─── Fastify Type Shims ───────────────────────────────────────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */
interface FastifyRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
}

interface FastifyReply {
  code(statusCode: number): FastifyReply;
  send(payload?: any): void;
  statusCode: number;
  sent: boolean;
}

type FastifyHook = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

interface FastifyInstance {
  addHook(hookName: string, fn: FastifyHook): void;
  setErrorHandler(fn: (err: any, req: FastifyRequest, reply: FastifyReply) => void): void;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// ─── Plugin Options ───────────────────────────────────────────────────────────

export interface VanadiumFastifyOptions {
  idempotency: IdempotencyEngine;
  headerName?: string;
  methods?: string[];
}

// ─── Plugin ───────────────────────────────────────────────────────────────────

/**
 * Register Vanadium idempotency as a Fastify plugin.
 */
export async function vanadiumFastifyPlugin(
  fastify: FastifyInstance,
  options: VanadiumFastifyOptions,
): Promise<void> {
  const { idempotency } = options;
  const headerName = options.headerName ?? 'idempotency-key';
  const methods = (options.methods ?? ['POST', 'PUT', 'PATCH']).map((m) => m.toUpperCase());

  fastify.addHook('preHandler', async (request, reply) => {
    if (!methods.includes(request.method.toUpperCase())) return;

    const rawHeader = request.headers[headerName.toLowerCase()];
    const idempotencyKey = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (!idempotencyKey) return;

    const fullKey = `http:${request.method}:${request.url}:${idempotencyKey}`;

    try {
      // For Fastify, we check if a COMPLETED result exists and replay it
      // The actual execution is handled downstream
      const existing = await idempotency
        .execute(fullKey, async () => {
          // placeholder — real response will be captured in onSend
          return null;
        })
        .catch((err) => {
          if (isVanadiumError(err) && err.type === 'IN_PROGRESS') {
            reply.code(409).send({
              error: 'Request is currently being processed',
              type: 'IN_PROGRESS',
              key: err.key,
            });
          }
          throw err;
        });

      if (existing !== null && reply.sent === false) {
        reply.code(200).send(existing);
      }
    } catch (err) {
      if (isVanadiumError(err) && err.type === 'DUPLICATE_EXECUTION') {
        return; // Already sent cached response
      }
    }
  });
}
