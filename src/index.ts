// Core server hub
export {
    MessagingHub,
    type HubAuthResult,
    type HubOptions,
    type RateLimitOptions,
} from './MessagingHub.js';

// Protocol types & Zod schemas
export {
    ClientMessageSchema,
    createClientMessageSchema,
    createSafePayloadSchema,
    DEFAULT_MAX_PAYLOAD_BYTES,
    type ClientMessage,
    type HistoryQuery,
    type PresenceUser,
    type SerializedMessage,
    type ServerMessage,
    type StoredMessage,
} from './protocol.js';

// Pluggable storage adapters
export type { MessageStore } from './stores/types.js';
export { MemoryMessageStore, type MemoryMessageStoreOptions } from './stores/memory.js';
export {
    RealDBMessageStore,
    createRealDBStore,
    type RealDBCollectionLike,
    type RealDBMessageRecord,
    type RealDBMessageStoreOptions,
} from './stores/realdb.js';

// Pluggable Pub/Sub adapters for horizontal scaling
export type { PubSubAdapter, PubSubEnvelope } from './pubsub/types.js';
export { LocalPubSubAdapter } from './pubsub/local.js';

// Generic signed webhooks plugin
export {
    createWebhookDispatcher,
    signWebhookPayload,
    verifyWebhookSignature,
    type HubWebhookEvent,
    type HubWebhookEventType,
    type WebhookConfig,
} from './plugins/webhooks.js';
