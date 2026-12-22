import type { Collection, Db, Filter, MongoClient, MongoClientOptions } from 'mongodb';
import { createLogger } from '../logger.js';
import { createMongoClient } from '../mongoClient.js';
import type { HistoryQuery, StoredMessage } from '../protocol.js';
import type { MessageStore } from './types.js';

const log = createLogger('MongoMessageStore');

export interface MongoMessageStoreOptions {
    /** MongoDB connection string. */
    uri: string;
    /** Database name. Default: 'messagingApp'. */
    dbName?: string;
    /** Collection name. Default: 'messages'. */
    collectionName?: string;
    /** Maximum messages returned per history query. Default: 1000. */
    defaultLimit?: number;
    /** Optional MongoClient options. */
    clientOptions?: MongoClientOptions;
}

/**
 * Production MongoDB implementation of MessageStore.
 * Creates indexes on connect and fetches the latest N messages in chronological order.
 */
export class MongoMessageStore implements MessageStore {
    private client: MongoClient | null = null;
    private collection: Collection<StoredMessage> | null = null;
    private readonly defaultLimit: number;
    public ready: Promise<void>;

    constructor(private readonly options: MongoMessageStoreOptions) {
        this.defaultLimit = options.defaultLimit ?? 1000;
        this.ready = this.connect();
    }

    private async connect(): Promise<void> {
        const dbName = this.options.dbName ?? 'messagingApp';
        const collectionName = this.options.collectionName ?? 'messages';

        this.client = createMongoClient(this.options.uri, this.options.clientOptions);
        await this.client.connect();

        const db: Db = this.client.db(dbName);
        this.collection = db.collection<StoredMessage>(collectionName);

        await Promise.all([
            this.collection.createIndex({ timestamp: -1 }),
            this.collection.createIndex({ roomId: 1, timestamp: -1 }),
            this.collection.createIndex({ senderId: 1, recipientId: 1, timestamp: -1 }),
        ]);

        log.info({ dbName, collectionName }, 'Connected to MongoDB.');
    }

    async save(message: StoredMessage): Promise<StoredMessage> {
        await this.ready;
        if (!this.collection) {
            throw new Error('MongoMessageStore is not connected.');
        }

        const id = message.id ?? message._id ?? crypto.randomUUID();
        const doc: StoredMessage = {
            ...message,
            _id: id,
            id,
            timestamp: message.timestamp instanceof Date ? message.timestamp : new Date(message.timestamp),
        };

        await this.collection.insertOne(doc as never);
        return doc;
    }

    async getHistory(query: HistoryQuery = {}): Promise<StoredMessage[]> {
        await this.ready;
        if (!this.collection) {
            return [];
        }

        const { userId, roomId, withUser, before, limit = this.defaultLimit } = query;
        const filter: Filter<StoredMessage> = {};

        if (before !== undefined) {
            const beforeDate = before instanceof Date ? before : new Date(before);
            if (!Number.isNaN(beforeDate.getTime())) {
                filter.timestamp = { $lt: beforeDate } as never;
            }
        }

        if (roomId) {
            filter.roomId = roomId;
        } else if (withUser && userId) {
            filter.isBroadcast = false;
            filter.roomId = { $exists: false } as never;
            filter.$or = [
                { senderId: userId, recipientId: withUser },
                { senderId: withUser, recipientId: userId },
            ];
        } else if (userId) {
            filter.$or = [
                { recipientId: userId },
                { senderId: userId },
                { isBroadcast: true },
            ];
        }

        const effectiveLimit = Math.max(1, Math.min(limit, this.defaultLimit));
        const docs = await this.collection
            .find(filter)
            .sort({ timestamp: -1 })
            .limit(effectiveLimit)
            .toArray();

        return docs.reverse();
    }

    async close(): Promise<void> {
        if (this.client) {
            await this.client.close();
            this.client = null;
            this.collection = null;
            log.info('MongoDB connection closed.');
        }
    }
}
