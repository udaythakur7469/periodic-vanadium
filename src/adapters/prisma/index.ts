/**
 * Prisma Storage Adapter for @periodic/vanadium
 *
 * Peer dependency: "@prisma/client" >= 5.0.0
 * Import: import { createPrismaAdapter } from '@periodic/vanadium/adapters/prisma'
 *
 * Required Prisma schema model:
 * ```prisma
 * model VanadiumRecord {
 *   key         String  @id
 *   status      String
 *   result      Json?
 *   payloadHash String?
 *   ownerToken  String?
 *   attempts    Int     @default(0)
 *   createdAt   BigInt
 *   updatedAt   BigInt
 *   expiresAt   BigInt?
 *
 *   @@map("vanadium_records")
 * }
 * ```
 */

import type { StorageAdapter, StoredRecord } from '../../types/index.js';
import { createStorageError, createConfigurationError } from '../../errors/index.js';

// ─── Prisma Type Shims ────────────────────────────────────────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */
interface PrismaModelDelegate {
  findUnique(args: any): Promise<any>;
  upsert(args: any): Promise<any>;
  delete(args: any): Promise<any>;
  updateMany(args: any): Promise<any>;
  update(args: any): Promise<any>;
}

interface PrismaClientLike {
  $transaction<T>(fn: (tx: PrismaClientLike) => Promise<T>): Promise<T>;
  [key: string]: any;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

interface PrismaRecord {
  key: string;
  status: string;
  result: unknown;
  payloadHash: string | null;
  ownerToken: string | null;
  attempts: number;
  createdAt: bigint;
  updatedAt: bigint;
  expiresAt: bigint | null;
}

// ─── Options ──────────────────────────────────────────────────────────────────

export interface PrismaAdapterOptions {
  /** PrismaClient instance */
  prisma: PrismaClientLike;
  /** Model name as it appears on PrismaClient (default: "vanadiumRecord") */
  modelName?: string;
  /** Use interactive transactions (default: true) */
  useInteractiveTransactions?: boolean;
  /** Clock function for deterministic testing */
  clock?: () => number;
}

// ─── Prisma Adapter ───────────────────────────────────────────────────────────

export class PrismaAdapter implements StorageAdapter {
  public readonly name = 'prisma';

  private readonly prisma: PrismaClientLike;
  private readonly modelName: string;
  private readonly useTransactions: boolean;
  private readonly clock: () => number;

  constructor(options: PrismaAdapterOptions) {
    if (!options.prisma) {
      throw createConfigurationError(
        '',
        'prisma',
        'Prisma adapter requires a PrismaClient instance.',
      );
    }
    this.prisma = options.prisma;
    this.modelName = options.modelName ?? 'vanadiumRecord';
    this.useTransactions = options.useInteractiveTransactions ?? true;
    this.clock = options.clock ?? Date.now;
  }

  private get model(): PrismaModelDelegate {
    const m = this.prisma[this.modelName] as PrismaModelDelegate | undefined;
    if (!m) {
      throw createConfigurationError(
        '',
        'prisma',
        `Prisma model "${this.modelName}" not found on PrismaClient. Ensure your schema has the model defined.`,
      );
    }
    return m;
  }

  // ── Storage Interface ─────────────────────────────────────────────────────

  async get<T = unknown>(key: string): Promise<StoredRecord<T> | null> {
    try {
      const record = (await this.model.findUnique({ where: { key } })) as PrismaRecord | null;
      if (!record) return null;
      return this._rowToRecord<T>(record);
    } catch (err) {
      throw createStorageError(key, this.name, err, this.clock);
    }
  }

  async set<T = unknown>(key: string, value: StoredRecord<T>, ttlMs?: number): Promise<void> {
    const now = this.clock();
    const expiresAt =
      ttlMs !== undefined
        ? BigInt(now + ttlMs)
        : value.expiresAt !== undefined
          ? BigInt(value.expiresAt)
          : null;

    const data = {
      key,
      status: value.status,
      result: value.result !== undefined ? (value.result as object) : null,
      payloadHash: value.payloadHash ?? null,
      ownerToken: value.ownerToken ?? null,
      attempts: value.attempts,
      createdAt: BigInt(value.createdAt),
      updatedAt: BigInt(value.updatedAt),
      expiresAt,
    };

    try {
      await this.model.upsert({
        where: { key },
        create: data,
        update: {
          status: data.status,
          result: data.result,
          payloadHash: data.payloadHash,
          ownerToken: data.ownerToken,
          attempts: data.attempts,
          updatedAt: data.updatedAt,
          expiresAt: data.expiresAt,
        },
      });
    } catch (err) {
      throw createStorageError(key, this.name, err, this.clock);
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.model.delete({ where: { key } });
    } catch (err) {
      // If record not found, that's acceptable
      const code = (err as { code?: string }).code;
      if (code === 'P2025') return; // Prisma "record not found"
      throw createStorageError(key, this.name, err, this.clock);
    }
  }

  async compareAndSet<T = unknown>(
    key: string,
    expectedOwnerToken: string,
    newValue: StoredRecord<T>,
    ttlMs?: number,
  ): Promise<boolean> {
    const now = this.clock();
    const expiresAt =
      ttlMs !== undefined
        ? BigInt(now + ttlMs)
        : newValue.expiresAt !== undefined
          ? BigInt(newValue.expiresAt)
          : null;

    try {
      const result = await this.model.updateMany({
        where: { key, ownerToken: expectedOwnerToken },
        data: {
          status: newValue.status,
          result: newValue.result !== undefined ? (newValue.result as object) : null,
          payloadHash: newValue.payloadHash ?? null,
          ownerToken: newValue.ownerToken ?? null,
          attempts: newValue.attempts,
          updatedAt: BigInt(newValue.updatedAt),
          expiresAt,
        },
      });
      return (result as { count: number }).count > 0;
    } catch (err) {
      throw createStorageError(key, this.name, err, this.clock);
    }
  }

  // ── Capabilities ──────────────────────────────────────────────────────────

  capabilities() {
    return {
      transactions: this.useTransactions,
      cas: true,
      ttl: false,
      advisoryLocks: false,
    };
  }

  // ── Private ───────────────────────────────────────────────────────────────

  private _rowToRecord<T>(row: PrismaRecord): StoredRecord<T> {
    return {
      key: row.key,
      status: row.status as StoredRecord<T>['status'],
      result: row.result as T | undefined,
      payloadHash: row.payloadHash ?? undefined,
      ownerToken: row.ownerToken ?? undefined,
      attempts: row.attempts,
      createdAt: Number(row.createdAt),
      updatedAt: Number(row.updatedAt),
      expiresAt: row.expiresAt !== null ? Number(row.expiresAt) : undefined,
    };
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Create a Prisma storage adapter.
 *
 * @example
 * ```ts
 * import { PrismaClient } from '@prisma/client';
 * import { createPrismaAdapter } from '@periodic/vanadium/adapters/prisma';
 *
 * const prisma = new PrismaClient();
 * const adapter = createPrismaAdapter({ prisma });
 * ```
 */
export function createPrismaAdapter(options: PrismaAdapterOptions): PrismaAdapter {
  return new PrismaAdapter(options);
}
