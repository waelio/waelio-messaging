import type { HistoryQuery, StoredMessage } from '../protocol.js';
import type { MessageStore } from './types.js';

export interface MemoryMessageStoreOptions {
    /** Maximum number of messages kept in memory. Default: 100. */
    maxMessages?: number;
}

function toEpochMs(value: Date | string): number {
    return value instanceof Date ? value.getTime() : Date.parse(value);
}

/**
 * Fast bounded in-memory MessageStore.
 * Keeps the most recent `maxMessages` entries and returns history in chronological order.
 */
export class MemoryMessageStore implements MessageStore {
    private readonly maxMessages: number;
    private readonly messages: StoredMessage[] = [];

    constructor(options: MemoryMessageStoreOptions = {}) {
        this.maxMessages = Math.max(1, options.maxMessages ?? 100);
    }

    async save(message: StoredMessage): Promise<StoredMessage> {
        const id = message.id ?? message._id ?? crypto.randomUUID();
        const stored: StoredMessage = {
            ...message,
            _id: id,
            id,
            timestamp: message.timestamp instanceof Date ? message.timestamp : new Date(message.timestamp),
        };

        this.messages.push(stored);
        if (this.messages.length > this.maxMessages) {
            this.messages.shift();
        }
        return stored;
    }

    async getHistory(query: HistoryQuery = {}): Promise<StoredMessage[]> {
        const { userId, roomId, withUser, before, limit = this.maxMessages } = query;
        const beforeMs = before !== undefined ? toEpochMs(before) : undefined;

        const filtered = this.messages.filter((msg) => {
            if (beforeMs !== undefined && Number.isFinite(beforeMs)) {
                if (toEpochMs(msg.timestamp) >= beforeMs) return false;
            }

            if (roomId) {
                return msg.roomId === roomId;
            }

            if (withUser && userId) {
                return (
                    !msg.isBroadcast &&
                    !msg.roomId &&
                    ((msg.senderId === userId && msg.recipientId === withUser) ||
                        (msg.senderId === withUser && msg.recipientId === userId))
                );
            }

            if (userId) {
                return msg.isBroadcast || msg.senderId === userId || msg.recipientId === userId;
            }

            return true;
        });

        filtered.sort((a, b) => toEpochMs(a.timestamp) - toEpochMs(b.timestamp));

        const effectiveLimit = Math.max(1, Math.min(limit, this.maxMessages));
        return filtered.slice(-effectiveLimit);
    }

    /** Number of messages currently held in memory. */
    get size(): number {
        return this.messages.length;
    }

    /** Clear all messages in memory. */
    clear(): void {
        this.messages.length = 0;
    }
}
