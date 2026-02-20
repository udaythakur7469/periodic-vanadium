/**
 * Express middleware for @periodic/vanadium
 *
 * Automatically wraps HTTP handlers with idempotency semantics.
 * Reads the Idempotency-Key header and caches successful responses.
 *
 * @example
 * ```ts
 * import express from 'express';
 * import { createIdempotency, createMemoryAdapter } from '@periodic/vanadium';
 * import { vanadiumMiddleware } from '@periodic/vanadium/http/express';
 *
 * const app = express();
 * const idempotency = createIdempotency({ adapter: createMemoryAdapter(), ttlMs: 86_400_000 });
 *
 * app.post('/payments', vanadiumMiddleware(idempotency), async (req, res) => {
 *   const result = await chargeCard(req.body);
 *   res.json(result);
 * });
 * ```
 */

import type { IdempotencyEngine } from '../types/index.js';
import { isVanadiumError } from '../errors/index.js';

// ─── Express Type Shims ───────────────────────────────────────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */
interface Request {
  headers: Record<string, string | string[] | undefined>;
  method: string;
  path: string;
}

interface Response {
  status(code: number): Response;
  json(body: any): void;
  set(headers: Record<string, string>): Response;
  statusCode: number;
  end(): void;
}

type NextFunction = (err?: any) => void;
type RequestHandler = (req: Request, res: Response, next: NextFunction) => void;
/* eslint-enable @typescript-eslint/no-explicit-any */

// ─── Middleware Options ───────────────────────────────────────────────────────

export interface VanadiumMiddlewareOptions {
  /** Header name to read idempotency key from (default: "idempotency-key") */
  headerName?: string;
  /** If true, return 409 when key is IN_PROGRESS (default: true) */
  rejectInProgress?: boolean;
  /** HTTP methods to apply middleware to (default: ['POST', 'PUT', 'PATCH']) */
  methods?: string[];
}

// ─── Cached Response Shape ────────────────────────────────────────────────────

interface CachedResponse {
  statusCode: number;
  body: unknown;
}

// ─── Middleware Factory ───────────────────────────────────────────────────────

/**
 * Create Express middleware that enforces idempotency on HTTP handlers.
 */
export function vanadiumMiddleware(
  idempotency: IdempotencyEngine,
  options: VanadiumMiddlewareOptions = {},
): RequestHandler {
  const headerName = options.headerName ?? 'idempotency-key';
  const methods = (options.methods ?? ['POST', 'PUT', 'PATCH']).map((m) => m.toUpperCase());

  return function vanadiumHandler(req: Request, res: Response, next: NextFunction): void {
    if (!methods.includes(req.method.toUpperCase())) {
      next();
      return;
    }

    const rawHeader = req.headers[headerName.toLowerCase()];
    const idempotencyKey = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;

    if (!idempotencyKey) {
      next();
      return;
    }

    const fullKey = `http:${req.method}:${req.path}:${idempotencyKey}`;

    void idempotency
      .execute<CachedResponse>(fullKey, () => {
        return new Promise<CachedResponse>((resolve, _reject) => {
          // Intercept res.json to capture the response
          const originalJson = res.json.bind(res);

          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          res.json = function (body: any): void {
            const statusCode = res.statusCode ?? 200;
            originalJson(body);
            resolve({ statusCode, body });
          };

          next();
        });
      })
      .then((cached) => {
        // If we got here without executing the handler (duplicate), replay cached response
        if (cached) {
          res.status(cached.statusCode).json(cached.body);
        }
      })
      .catch((err) => {
        if (isVanadiumError(err)) {
          if (err.type === 'DUPLICATE_EXECUTION') {
            // Already handled — no-op
            return;
          }
          if (err.type === 'IN_PROGRESS') {
            res.status(409).json({
              error: 'Request is currently being processed',
              type: 'IN_PROGRESS',
              key: err.key,
            });
            return;
          }
        }
        next(err);
      });
  };
}
