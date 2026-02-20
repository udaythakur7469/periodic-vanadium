/**
 * Mongoose Storage Adapter Wrapper for @periodic/vanadium
 *
 * Peer dependency: "mongoose" >= 7.0.0
 * Import: import { createMongooseAdapter } from '@periodic/vanadium/adapters/mongoose'
 *
 * This is a WRAPPER that preserves identical semantics to the MongoDB native adapter.
 * Mongoose is purely an ORM layer — it does NOT change idempotency behavior.
 *
 * Required Prisma schema:
 * ```prisma
 * model vanadiumRecord {
 *   id          String  @id @map("_id")
 *   status      String
 *   result      Json?
 *   payloadHash String?
 *   ownerToken  String?
 *   attempts    Int     @default(0)
 *   createdAt   BigInt
 *   updatedAt   BigInt
 *   expiresAt   BigInt?
 * }
 * ```
 *
 * Required Mongoose schema (use createVanadiumSchema() helper):
 * ```ts
 * import { createVanadiumSchema } from '@periodic/vanadium/adapters/mongoose';
 * const VanadiumRecord = mongoose.model('VanadiumRecord', createVanadiumSchema());
 * ```
 */

import type { StorageAdapter, StoredRecord } from '../../types/index.js';
import { createStorageError, createConfigurationError } from '../../errors/index.js';

// ─── Mongoose Type Shims ──────────────────────────────────────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */
interface MongooseDocument {
  _id: string;
  status: string;
  result?: unknown;
  payloadHash?: string;
  ownerToken?: string;
  attempts: number;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
  toObject(): Record<string, unknown>;
}

interface MongooseModel {
  create(doc: any): Promise<MongooseDocument>;
  findOneAndUpdate(filter: any, update: any, options?: any): Promise<MongooseDocument | null>;
  findOne(filter: any): Promise<MongooseDocument | null>;
  deleteOne(filter: any): Promise<any>;
  db: {
    startSession(): Promise<any>;
  };
}

type SchemaDefinition = Record<string, unknown>;

interface MongooseSchemaConstructor {
  new (definition: SchemaDefinition, options?: Record<string, unknown>): unknown;
  Types: { Mixed: unknown };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const MONGOOSE_DUPLICATE_KEY_CODE = 11000;

// ─── Options ──────────────────────────────────────────────────────────────────

export interface MongooseAdapterOptions {
  /** Mongoose Model with Vanadium schema */
  model: MongooseModel;
  /** Use transactions (requires replica set) (default: true) */
  useTransactions?: boolean;
  /** Custom session factory */
  sessionFactory?: () => Promise<unknown>;
  /** Clock function for deterministic testing */
  clock?: () => number;
}

// ─── Mongoose Adapter ─────────────────────────────────────────────────────────

export class MongooseAdapter implements StorageAdapter {
  public readonly name = 'mongoose';

  private readonly model: MongooseModel;
  private readonly useTransactions: boolean;
  private readonly clock: () => number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any

  constructor(options: MongooseAdapterOptions) {
    if (!options.model) {
      throw createConfigurationError('', 'mongoose', 'Mongoose adapter requires a model.');
    }
    this.model = options.model;
    this.useTransactions = options.useTransactions ?? true;
    this.clock = options.clock ?? Date.now;
  }

  // ── Storage Interface ─────────────────────────────────────────────────────

  async get<T = unknown>(key: string): Promise<StoredRecord<T> | null> {
    try {
      const doc = await this.model.findOne({ _id: key });
      if (!doc) return null;
      return this._docToRecord<T>(doc);
    } catch (err) {
      throw createStorageError(key, this.name, err, this.clock);
    }
  }

  async set<T = unknown>(key: string, value: StoredRecord<T>, ttlMs?: number): Promise<void> {
    const now = this.clock();
    const expiresAt = ttlMs !== undefined ? now + ttlMs : value.expiresAt;

    const docData = {
      _id: key,
      status: value.status,
      result: value.result,
      payloadHash: value.payloadHash,
      ownerToken: value.ownerToken,
      attempts: value.attempts,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
      expiresAt,
    };

    try {
      await this.model.create(docData);
    } catch (err) {
      const code = (err as { code?: number }).code;
      if (code !== MONGOOSE_DUPLICATE_KEY_CODE) {
        throw createStorageError(key, this.name, err, this.clock);
      }

      // Key exists — update
      try {
        await this.model.findOneAndUpdate(
          { _id: key },
          {
            $set: {
              status: value.status,
              result: value.result,
              payloadHash: value.payloadHash,
              ownerToken: value.ownerToken,
              attempts: value.attempts,
              updatedAt: value.updatedAt,
              expiresAt,
            },
          },
          { new: true },
        );
      } catch (updateErr) {
        throw createStorageError(key, this.name, updateErr, this.clock);
      }
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.model.deleteOne({ _id: key });
    } catch (err) {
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
    const expiresAt = ttlMs !== undefined ? now + ttlMs : newValue.expiresAt;

    try {
      const result = await this.model.findOneAndUpdate(
        { _id: key, ownerToken: expectedOwnerToken },
        {
          $set: {
            status: newValue.status,
            result: newValue.result,
            payloadHash: newValue.payloadHash,
            ownerToken: newValue.ownerToken,
            attempts: newValue.attempts,
            updatedAt: newValue.updatedAt,
            expiresAt,
          },
        },
        { new: true },
      );
      return result !== null;
    } catch (err) {
      throw createStorageError(key, this.name, err, this.clock);
    }
  }

  // ── Capabilities ──────────────────────────────────────────────────────────

  capabilities() {
    return {
      transactions: this.useTransactions,
      cas: true,
      ttl: true,
      advisoryLocks: false,
    };
  }

  // ── Private ───────────────────────────────────────────────────────────────

  private _docToRecord<T>(doc: MongooseDocument): StoredRecord<T> {
    return {
      key: doc._id,
      status: doc.status as StoredRecord<T>['status'],
      result: doc.result as T | undefined,
      payloadHash: doc.payloadHash,
      ownerToken: doc.ownerToken,
      attempts: doc.attempts,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      expiresAt: doc.expiresAt,
    };
  }
}

// ─── Schema Builder ───────────────────────────────────────────────────────────

/**
 * Build the required Mongoose schema for Vanadium records.
 * Pass the Mongoose Schema constructor from your mongoose import.
 */
export function createVanadiumSchema(Schema: MongooseSchemaConstructor): unknown {
  return new Schema(
    {
      _id: { type: String, required: true },
      status: {
        type: String,
        enum: ['IN_PROGRESS', 'COMPLETED', 'FAILED'],
        required: true,
      },
      result: { type: Schema.Types.Mixed },
      payloadHash: { type: String },
      ownerToken: { type: String },
      attempts: { type: Number, default: 0 },
      createdAt: { type: Number, required: true },
      updatedAt: { type: Number, required: true },
      expiresAt: { type: Number },
    },
    {
      versionKey: false,
      strict: true,
    },
  );
}

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Create a Mongoose storage adapter.
 *
 * @example
 * ```ts
 * import mongoose from 'mongoose';
 * import { createMongooseAdapter, createVanadiumSchema } from '@periodic/vanadium/adapters/mongoose';
 *
 * const VanadiumRecord = mongoose.model('VanadiumRecord', createVanadiumSchema(mongoose.Schema));
 * const adapter = createMongooseAdapter({ model: VanadiumRecord });
 * ```
 */
export function createMongooseAdapter(options: MongooseAdapterOptions): MongooseAdapter {
  return new MongooseAdapter(options);
}
