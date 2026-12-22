import type { HistoryQuery, StoredMessage } from '../protocol.js';
import type { MessageStore } from './types.js';

/**
 * Minimal duck-typed interface matching `@waelio/realdb`'s `Collection<T>`.
 * Works directly with any `db.collection('messages')` instance from `@waelio/realdb`
 * across Node.js, browsers, and edge runtimes without forcing a hard runtime coupling.
 */
export interface RealDBCollectionLike<T extends object = Record<string, unknown>> {
    insert(data: Partial<T>): Promise<T & { id: string }>;
    findAll(): Promise<Array<T & { id: string }>>;
    subscribe?(callback: (event: { type: string; document: T & { id: string } }) => void): { unsubscribe(): void };
}

export interface RealDBMessageRecord {
    messageId: string;
    senderId: string;
    recipientId?: string;
    roomId?: string;
    payload: unknown;
    isBroadcast: boolean;
    timestampMs: number;
    meta?: Record<string, unknown>;
}

export interface RealDBMessageStoreOptions {
    /** Default history limit when none is supplied. Default: 500. */
    defaultLimit?: number;
}

function toEpochMs(value: Date | string): number {
    return value instanceof Date ? value.getTime() : Date.parse(value);
}

/**
 * MessageStore adapter backed by a `@waelio/realdb` Collection.
 *
 * @example
 * ```ts
 * import { RealDB } from '@waelio/realdb';
 * import { MessagingHub } from '@waelio/messaging';
 * import { createRealDBStore } from '@waelio/messaging/adapters/realdb';
 *
 * const db = new RealDB({ name: 'chat' });
 * await db.open();
 * const store = createRealDBStore(db.collection('messages'));
 * const hub = new MessagingHub(server, { store });
 * ```
 */
export class RealDBMessageStore implements MessageStore {
    private readonly defaultLimit: number;

    constructor(
        private readonly collection: RealDBCollectionLike<RealDBMessageRecord>,
        options: RealDBMessageStoreOptions = {},
    ) {
        this.defaultLimit = Math.max(1, options.defaultLimit ?? 500);
    }

    async save(message: StoredMessage): Promise<StoredMessage> {
        const messageId = message.id ?? message._id ?? crypto.randomUUID();
        const ts = message.timestamp instanceof Date ? message.timestamp : new Date(message.timestamp);

        await this.collection.insert({
            messageId,
            senderId: message.senderId,
            recipientId: message.recipientId,
            roomId: message.roomId,
            payload: message.payload,
            isBroadcast: message.isBroadcast,
            timestampMs: ts.getTime(),
            meta: message.meta,
        });

        return {
            ...message,
            _id: messageId,
            id: messageId,
            timestamp: ts,
        };
    }

    async getHistory(query: HistoryQuery = {}): Promise<StoredMessage[]> {
        const { userId, roomId, withUser, before, limit = this.defaultLimit } = query;
        const beforeMs = before !== undefined ? toEpochMs(before) : undefined;
        const all = await this.collection.findAll();

        const filtered = all
            .filter((doc) => {
                if (beforeMs !== undefined && Number.isFinite(beforeMs) && doc.timestampMs >= beforeMs) {
                    return false;
                }
                if (roomId) {
                    return doc.roomId === roomId;
                }
                if (withUser && userId) {
                    return (
                        !doc.isBroadcast &&
                        !doc.roomId &&
                        ((doc.senderId === userId && doc.recipientId === withUser) ||
                            (doc.senderId === withUser && doc.recipientId === userId))
                    );
                }
                if (userId) {
                    return doc.isBroadcast || doc.senderId === userId || doc.recipientId === userId;
                }
                return true;
            })
            .sort((a, b) => a.timestampMs - b.timestampMs)
            .slice(-Math.max(1, limit));

        return filtered.map((doc) => ({
            _id: doc.messageId,
            id: doc.messageId,
            senderId: doc.senderId,
            recipientId: doc.recipientId,
            roomId: doc.roomId,
            payload: doc.payload,
            isBroadcast: doc.isBroadcast,
            timestamp: new Date(doc.timestampMs),
            meta: doc.meta,
        }));
    }
}

export function createRealDBStore(
    collection: RealDBCollectionLike<RealDBMessageRecord>,
    options?: RealDBMessageStoreOptions,
): RealDBMessageStore {
    return new RealDBMessageStore(collection, options);
}
