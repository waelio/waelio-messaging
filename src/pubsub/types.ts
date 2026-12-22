/**
 * Envelope published across horizontal server nodes via PubSubAdapter.
 */
export interface PubSubEnvelope {
    /** Originating server instance ID to prevent duplicate local delivery. */
    originId: string;
    /** Target scope: direct user ID, room ID, or global broadcast. */
    kind: 'direct' | 'room' | 'broadcast';
    /** Recipient userId (for 'direct') or roomId (for 'room'). */
    target?: string;
    /** Optional sender userId to exclude from fan-out. */
    excludeUserId?: string;
    /** Serialized server payload to deliver. */
    message: Record<string, unknown>;
}

/**
 * Pluggable Pub/Sub interface for scaling MessagingHub across multiple instances
 * (e.g., Redis Pub/Sub, NATS, Kafka, or Cloudflare Queues).
 */
export interface PubSubAdapter {
    publish(channel: string, event: PubSubEnvelope): Promise<void>;
    subscribe(channel: string, handler: (event: PubSubEnvelope) => void): Promise<() => Promise<void> | void>;
    close?(): Promise<void>;
}
