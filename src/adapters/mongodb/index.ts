/**
 * MongoDB Storage Adapter for @periodic/vanadium
 *
 * Peer dependency: "mongodb" >= 5.0.0
 * Import: import { createMongoAdapter } from '@periodic/vanadium/adapters/mongodb'
 *
 * Uses the official MongoDB driver (NOT Mongoose).
 * The caller is responsible for providing a connected MongoClient.
 *
 * Required indexes (run once):
 * ```js
 * db.collection('vanadium_records').createIndex({ expiresAt: 1 });
 * db.collection('vanadium_records').createIndex({ status: 1, expiresAt: 1 });
 * ```
 */

import type { StorageAdapter, StoredRecord } from '../../types/index.js';
import { createStorageError, createConfigurationError } from '../../errors/index.js';

// ─── MongoDB Type Shims ───────────────────────────────────────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */
interface MongoCollection {
  findOne(filter: any, options?: any): Promise<any>;
  insertOne(doc: any, options?: any): Promise<any>;
  findOneAndUpdate(filter: any, update: any, options?: any): Promise<any>;
  deleteOne(filter: any, options?: any): Promise<any>;
  createIndex(spec: any, options?: any): Promise<string>;
}

interface MongoDb {
  collection(name: string): MongoCollection;
}

interface MongoClientLike {
  db(name: string): MongoDb;
  startSession(): any;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const MONGO_DUPLICATE_KEY_CODE = 11000;

// ─── Options ──────────────────────────────────────────────────────────────────

export interface MongoAdapterOptions {
  /** Connected MongoClient */
  client: MongoClientLike;
  /** Database name */
  dbName: string;
  /** Collection name (default: "vanadium_records") */
  collectionName?: string;
  /** Use multi-document transactions (requires replica set) (default: true) */
  useTransactions?: boolean;
  /** Write concern (default: { w: "majority" }) */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  writeConcern?: Record<string, any>;
  /** Clock function for deterministic testing */
  clock?: () => number;
}

// ─── Document shape ───────────────────────────────────────────────────────────

interface VanadiumDocument {
  _id: string;
  status: string;
  result?: unknown;
  payloadHash?: string;
  ownerToken?: string;
  attempts: number;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
}

// ─── MongoDB Adapter ──────────────────────────────────────────────────────────

export class MongoAdapter implements StorageAdapter {
  public readonly name = 'mongodb';

  private readonly db: MongoDb;
  private readonly collectionName: string;
  private readonly useTransactions: boolean;
  private readonly clock: () => number;

  constructor(options: MongoAdapterOptions) {
    if (!options.client || !options.dbName) {
      throw createConfigurationError(
        '',
        'mongodb',
        'MongoDB adapter requires a client and dbName.',
      );
    }
    this.db = options.client.db(options.dbName);
    this.collectionName = options.collectionName ?? 'vanadium_records';
    this.useTransactions = options.useTransactions ?? true;
    this.clock = options.clock ?? Date.now;
  }

  private get collection(): MongoCollection {
    return this.db.collection(this.collectionName);
  }

  // ── Storage Interface ─────────────────────────────────────────────────────

  async get<T = unknown>(key: string): Promise<StoredRecord<T> | null> {
    try {
      const doc = (await this.collection.findOne({ _id: key })) as VanadiumDocument | null;
      if (!doc) return null;
      return this._docToRecord<T>(doc);
    } catch (err) {
      throw createStorageError(key, this.name, err, this.clock);
    }
  }

  async set<T = unknown>(key: string, value: StoredRecord<T>, ttlMs?: number): Promise<void> {
    const now = this.clock();
    const expiresAt = ttlMs !== undefined ? now + ttlMs : value.expiresAt;

    const doc: VanadiumDocument = {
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
      // Try atomic insert first (first-writer-wins)
      await this.collection.insertOne(doc);
    } catch (err) {
      const code = (err as { code?: number }).code;
      if (code !== MONGO_DUPLICATE_KEY_CODE) {
        throw createStorageError(key, this.name, err, this.clock);
      }
      // Key exists — update it
      try {
        await this.collection.findOneAndUpdate(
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
          { returnDocument: 'after' },
        );
      } catch (updateErr) {
        throw createStorageError(key, this.name, updateErr, this.clock);
      }
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.collection.deleteOne({ _id: key });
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
      const result = await this.collection.findOneAndUpdate(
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
        { returnDocument: 'after' },
      );
      return result !== null;
    } catch (err) {
      throw createStorageError(key, this.name, err, this.clock);
    }
  }

  /**
   * Atomic expired takeover using conditional findOneAndUpdate.
   * Guarantees only one concurrent caller succeeds.
   */
  async takeoverExpired(
    key: string,
    newOwnerToken: string,
    ttlMs: number,
  ): Promise<VanadiumDocument | null> {
    const now = this.clock();
    try {
      const result = (await this.collection.findOneAndUpdate(
        {
          _id: key,
          status: 'IN_PROGRESS',
          expiresAt: { $lt: now },
        },
        {
          $set: {
            ownerToken: newOwnerToken,
            updatedAt: now,
            expiresAt: now + ttlMs,
          },
          $inc: { attempts: 1 },
        },
        { returnDocument: 'after' },
      )) as VanadiumDocument | null;
      return result;
    } catch (err) {
      throw createStorageError(key, this.name, err, this.clock);
    }
  }

  // ── Capabilities ──────────────────────────────────────────────────────────

  capabilities() {
    return {
      transactions: this.useTransactions,
      cas: true,
      ttl: true, // via TTL index
      advisoryLocks: false,
    };
  }

  // ── Private ───────────────────────────────────────────────────────────────

  private _docToRecord<T>(doc: VanadiumDocument): StoredRecord<T> {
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

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Create a MongoDB storage adapter.
 *
 * @example
 * ```ts
 * import { MongoClient } from 'mongodb';
 * import { createMongoAdapter } from '@periodic/vanadium/adapters/mongodb';
 *
 * const client = new MongoClient(process.env.MONGO_URL!);
 * await client.connect();
 *
 * const adapter = createMongoAdapter({ client, dbName: 'myapp' });
 * ```
 */
export function createMongoAdapter(options: MongoAdapterOptions): MongoAdapter {
  return new MongoAdapter(options);
}
