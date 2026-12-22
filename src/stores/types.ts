import type { HistoryQuery, StoredMessage } from '../protocol.js';

/**
 * Pluggable persistence interface for MessagingHub.
 * Implement this interface to store messages in PostgreSQL, SQLite, Redis,
 * @waelio/realdb, MongoDB, or any custom backend.
 */
export interface MessageStore {
    /** Optional readiness promise awaited during hub initialization. */
    ready?: Promise<void>;
    /** Persist a message and return the stored copy (with `_id` / `id` populated). */
    save(message: StoredMessage): Promise<StoredMessage>;
    /** Query message history, returning the latest matching messages in chronological order (oldest → newest). */
    getHistory(query?: HistoryQuery): Promise<StoredMessage[]>;
    /** Optional cleanup hook called during hub shutdown. */
    close?(): Promise<void>;
}
