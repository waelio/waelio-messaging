import {
    MessagingClient,
    type IncomingMessageEvent,
    type MessagingClientOptions,
} from './MessagingClient.js';

const BRIDGE_PROTOCOL_VERSION = 1;

interface BridgeShareFrame {
    __waelioBridge: typeof BRIDGE_PROTOCOL_VERSION;
    kind: 'share';
    topic: string;
    data: unknown;
    fromSite: string;
    ts: number;
}

interface BridgeEventFrame {
    __waelioBridge: typeof BRIDGE_PROTOCOL_VERSION;
    kind: 'event';
    event: string;
    payload: unknown;
    fromSite: string;
    ts: number;
}

interface BridgeRequestFrame {
    __waelioBridge: typeof BRIDGE_PROTOCOL_VERSION;
    kind: 'request';
    requestId: string;
    action: string;
    params?: unknown;
    fromSite: string;
    targetSite?: string;
    ts: number;
}

interface BridgeResponseFrame {
    __waelioBridge: typeof BRIDGE_PROTOCOL_VERSION;
    kind: 'response';
    requestId: string;
    ok: boolean;
    result?: unknown;
    error?: string;
    fromSite: string;
    ts: number;
}

interface BridgeSyncRequestFrame {
    __waelioBridge: typeof BRIDGE_PROTOCOL_VERSION;
    kind: 'sync-request';
    fromSite: string;
    topics?: string[];
    ts: number;
}

type BridgeFrame =
    | BridgeShareFrame
    | BridgeEventFrame
    | BridgeRequestFrame
    | BridgeResponseFrame
    | BridgeSyncRequestFrame;

export interface BridgeMessageMeta {
    fromClientId: string;
    fromSite: string;
    timestamp: number;
}

export interface SiteBridgeOptions extends MessagingClientOptions {
    /** Identifier for this website/app (e.g. 'storefront', 'checkout', 'dashboard'). */
    site: string;
    /** Shared channel/room name that links collaborating websites together. Default: 'default'. */
    channel?: string;
    /** Default timeout in ms for `request()` calls. Default: 10000. */
    requestTimeoutMs?: number;
    /** Automatically request latest shared state from peers & history on connect. Default: true. */
    syncOnJoin?: boolean;
}

export interface BridgeRequestOptions {
    /** Optional target site name (only that site will handle the request). */
    targetSite?: string;
    /** Override timeout in ms for this request. */
    timeoutMs?: number;
}

type ShareHandler<T = unknown> = (data: T, meta: BridgeMessageMeta) => void;
type EventHandler<T = unknown> = (payload: T, meta: BridgeMessageMeta) => void;
type RequestHandler<TParams = unknown, TResult = unknown> = (
    params: TParams,
    meta: BridgeMessageMeta,
) => TResult | Promise<TResult>;

interface PendingRequest {
    resolve: (value: any) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

function createRequestId(): string {
    if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isBridgeFrame(payload: unknown): payload is BridgeFrame {
    return (
        typeof payload === 'object' &&
        payload !== null &&
        (payload as { __waelioBridge?: unknown }).__waelioBridge === BRIDGE_PROTOCOL_VERSION &&
        typeof (payload as { kind?: unknown }).kind === 'string'
    );
}

/**
 * High-level Cross-Site Data Sharing & Request/Response Bridge.
 *
 * Allows independent websites (across different domains, tabs, or devices)
 * to share live state, emit cross-site events, and perform typed request/response
 * data transfers through a shared MessagingHub channel.
 *
 * @example
 * ```ts
 * // Website B (provider)
 * const siteB = createSiteBridge('wss://hub.example.com', {
 *   site: 'checkout',
 *   channel: 'session-42',
 * });
 * await siteB.connect();
 * siteB.respond('get-cart', () => ({ items: ['book'], total: 24 }));
 *
 * // Website A (consumer)
 * const siteA = createSiteBridge('wss://hub.example.com', {
 *   site: 'storefront',
 *   channel: 'session-42',
 * });
 * await siteA.connect();
 * const cart = await siteA.request('get-cart');
 * ```
 */
export class SiteBridge {
    public readonly client: MessagingClient;
    public readonly site: string;
    public readonly channel: string;

    private readonly requestTimeoutMs: number;
    private readonly syncOnJoin: boolean;

    private sharedState = new Map<string, { data: unknown; meta: BridgeMessageMeta }>();
    private shareListeners = new Map<string, Set<ShareHandler>>();
    private eventListeners = new Map<string, Set<EventHandler>>();
    private responders = new Map<string, RequestHandler>();
    private pendingRequests = new Map<string, PendingRequest>();
    private unsubMessage: (() => void) | null = null;
    private connectedOnce = false;

    constructor(url: string, options: SiteBridgeOptions) {
        if (!options.site?.trim()) {
            throw new Error('SiteBridge requires a non-empty `site` name.');
        }

        this.site = options.site.trim();
        this.channel = options.channel?.trim() || 'default';
        this.requestTimeoutMs = Math.max(500, options.requestTimeoutMs ?? 10_000);
        this.syncOnJoin = options.syncOnJoin ?? true;

        this.client = new MessagingClient(url, {
            ...options,
            autoConnect: false,
        });

        this.unsubMessage = this.client.on('message', (msg) => this._handleIncoming(msg));
    }

    /** Assigned hub client ID once connected. */
    get clientId(): string | null {
        return this.client.clientId;
    }

    /** Whether the underlying client is connected and registered. */
    get isConnected(): boolean {
        return this.client.isConnected;
    }

    /**
     * Connect to the hub, publish site presence metadata, join the shared channel,
     * and optionally hydrate the latest shared values from channel history/peers.
     */
    async connect(timeoutMs?: number): Promise<string> {
        const id = await this.client.connect(timeoutMs);
        await this.client.updatePresence({ site: this.site, channel: this.channel });
        await this.client.joinRoom(this.channel);

        if (this.syncOnJoin && !this.connectedOnce) {
            this.connectedOnce = true;
            await this._hydrateFromHistory();
            // Also ask currently online peers in the channel for any in-memory shared topics
            const syncFrame: BridgeSyncRequestFrame = {
                __waelioBridge: BRIDGE_PROTOCOL_VERSION,
                kind: 'sync-request',
                fromSite: this.site,
                ts: Date.now(),
            };
            await this.client.sendToRoom(this.channel, syncFrame).catch(() => {
                // Best effort
            });
        }

        return id;
    }

    /** Disconnect from the hub and clean up pending requests. */
    disconnect(): void {
        if (this.unsubMessage) {
            this.unsubMessage();
            this.unsubMessage = null;
        }
        const err = new Error('SiteBridge disconnected.');
        for (const [, pending] of this.pendingRequests) {
            clearTimeout(pending.timer);
            pending.reject(err);
        }
        this.pendingRequests.clear();
        this.client.disconnect();
    }

    // ── Shared State ─────────────────────────────────────────────────────────

    /**
     * Share a named data value with all other websites on the same channel.
     * Late-joining websites will also receive the latest value automatically.
     */
    async share<T = unknown>(topic: string, data: T): Promise<void> {
        const ts = Date.now();
        const meta: BridgeMessageMeta = {
            fromClientId: this.client.clientId ?? 'local',
            fromSite: this.site,
            timestamp: ts,
        };
        this.sharedState.set(topic, { data, meta });

        const frame: BridgeShareFrame = {
            __waelioBridge: BRIDGE_PROTOCOL_VERSION,
            kind: 'share',
            topic,
            data,
            fromSite: this.site,
            ts,
        };
        await this.client.sendToRoom(this.channel, frame);
    }

    /** Read the latest cached shared value for a topic (if any). */
    getShared<T = unknown>(topic: string): T | undefined {
        return this.sharedState.get(topic)?.data as T | undefined;
    }

    /**
     * Subscribe to updates for a shared topic (or `'*'` for all topics).
     * If a value already exists locally, immediately invokes the handler unless `immediate: false`.
     */
    onShared<T = unknown>(
        topic: string,
        handler: ShareHandler<T>,
        options: { immediate?: boolean } = {},
    ): () => void {
        let set = this.shareListeners.get(topic);
        if (!set) {
            set = new Set();
            this.shareListeners.set(topic, set);
        }
        set.add(handler as ShareHandler);

        if (options.immediate !== false && topic !== '*') {
            const existing = this.sharedState.get(topic);
            if (existing) {
                handler(existing.data as T, existing.meta);
            }
        }

        return () => {
            this.shareListeners.get(topic)?.delete(handler as ShareHandler);
        };
    }

    // ── Cross-Site Events ────────────────────────────────────────────────────

    /** Emit a one-way event to all other websites in this channel. */
    async emit<T = unknown>(event: string, payload: T): Promise<void> {
        const frame: BridgeEventFrame = {
            __waelioBridge: BRIDGE_PROTOCOL_VERSION,
            kind: 'event',
            event,
            payload,
            fromSite: this.site,
            ts: Date.now(),
        };
        await this.client.sendToRoom(this.channel, frame);
    }

    /** Listen for cross-site events emitted by other websites in this channel. */
    onEvent<T = unknown>(event: string, handler: EventHandler<T>): () => void {
        let set = this.eventListeners.get(event);
        if (!set) {
            set = new Set();
            this.eventListeners.set(event, set);
        }
        set.add(handler as EventHandler);
        return () => {
            this.eventListeners.get(event)?.delete(handler as EventHandler);
        };
    }

    // ── Cross-Site Request / Response (RPC) ──────────────────────────────────

    /**
     * Register a handler on this website that answers `request(action, params)` calls
     * from other websites in the same channel.
     */
    respond<TParams = unknown, TResult = unknown>(
        action: string,
        handler: RequestHandler<TParams, TResult>,
    ): () => void {
        this.responders.set(action, handler as RequestHandler);
        return () => {
            if (this.responders.get(action) === handler) {
                this.responders.delete(action);
            }
        };
    }

    /**
     * Request information from another website on the same channel and await its response.
     */
    async request<TResult = unknown, TParams = unknown>(
        action: string,
        params?: TParams,
        options: BridgeRequestOptions = {},
    ): Promise<TResult> {
        const requestId = createRequestId();
        const timeoutMs = Math.max(200, options.timeoutMs ?? this.requestTimeoutMs);

        const responsePromise = new Promise<TResult>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingRequests.delete(requestId);
                reject(new Error(`Cross-site request '${action}' timed out after ${timeoutMs}ms.`));
            }, timeoutMs);
            if (typeof (timer as { unref?: () => void }).unref === 'function') {
                (timer as { unref: () => void }).unref();
            }
            this.pendingRequests.set(requestId, { resolve, reject, timer });
        });

        const frame: BridgeRequestFrame = {
            __waelioBridge: BRIDGE_PROTOCOL_VERSION,
            kind: 'request',
            requestId,
            action,
            params,
            fromSite: this.site,
            ...(options.targetSite ? { targetSite: options.targetSite } : {}),
            ts: Date.now(),
        };

        try {
            await this.client.sendToRoom(this.channel, frame);
        } catch (err) {
            const pending = this.pendingRequests.get(requestId);
            if (pending) {
                clearTimeout(pending.timer);
                this.pendingRequests.delete(requestId);
            }
            throw err;
        }

        return responsePromise;
    }

    // ── Internal Handlers ────────────────────────────────────────────────────

    private async _hydrateFromHistory(): Promise<void> {
        try {
            const history = await this.client.getHistory({ roomId: this.channel, limit: 100 });
            for (const entry of history) {
                if (!isBridgeFrame(entry.payload) || entry.payload.kind !== 'share') continue;
                const frame = entry.payload;
                const meta: BridgeMessageMeta = {
                    fromClientId: entry.senderId,
                    fromSite: frame.fromSite,
                    timestamp: frame.ts,
                };
                this._applyShared(frame.topic, frame.data, meta);
            }
        } catch {
            // History may be disabled or empty; safe to ignore
        }
    }

    private _applyShared(topic: string, data: unknown, meta: BridgeMessageMeta): void {
        const existing = this.sharedState.get(topic);
        if (existing && existing.meta.timestamp > meta.timestamp) {
            return;
        }
        this.sharedState.set(topic, { data, meta });

        const topicHandlers = this.shareListeners.get(topic);
        if (topicHandlers) {
            for (const fn of topicHandlers) fn(data, meta);
        }
        const wildHandlers = this.shareListeners.get('*');
        if (wildHandlers) {
            for (const fn of wildHandlers) fn({ topic, data }, meta);
        }
    }

    private _handleIncoming(msg: IncomingMessageEvent): void {
        if (!isBridgeFrame(msg.payload)) return;
        const frame = msg.payload;

        if (frame.kind === 'share') {
            if (msg.roomId && msg.roomId !== this.channel) return;
            this._applyShared(frame.topic, frame.data, {
                fromClientId: msg.from,
                fromSite: frame.fromSite,
                timestamp: frame.ts,
            });
            return;
        }

        if (frame.kind === 'event') {
            if (msg.roomId && msg.roomId !== this.channel) return;
            const meta: BridgeMessageMeta = {
                fromClientId: msg.from,
                fromSite: frame.fromSite,
                timestamp: frame.ts,
            };
            const handlers = this.eventListeners.get(frame.event);
            if (handlers) {
                for (const fn of handlers) fn(frame.payload, meta);
            }
            const wild = this.eventListeners.get('*');
            if (wild) {
                for (const fn of wild) fn({ event: frame.event, payload: frame.payload }, meta);
            }
            return;
        }

        if (frame.kind === 'request') {
            if (msg.roomId && msg.roomId !== this.channel) return;
            if (frame.targetSite && frame.targetSite !== this.site) return;

            const handler = this.responders.get(frame.action);
            if (!handler) return;

            const meta: BridgeMessageMeta = {
                fromClientId: msg.from,
                fromSite: frame.fromSite,
                timestamp: frame.ts,
            };

            void Promise.resolve()
                .then(() => handler(frame.params, meta))
                .then(
                    (result) => {
                        const reply: BridgeResponseFrame = {
                            __waelioBridge: BRIDGE_PROTOCOL_VERSION,
                            kind: 'response',
                            requestId: frame.requestId,
                            ok: true,
                            result,
                            fromSite: this.site,
                            ts: Date.now(),
                        };
                        return this.client.send(msg.from, reply);
                    },
                    (err: unknown) => {
                        const reply: BridgeResponseFrame = {
                            __waelioBridge: BRIDGE_PROTOCOL_VERSION,
                            kind: 'response',
                            requestId: frame.requestId,
                            ok: false,
                            error: err instanceof Error ? err.message : String(err),
                            fromSite: this.site,
                            ts: Date.now(),
                        };
                        return this.client.send(msg.from, reply);
                    },
                )
                .catch(() => {
                    // Requester may have disconnected before response arrived
                });
            return;
        }

        if (frame.kind === 'response') {
            const pending = this.pendingRequests.get(frame.requestId);
            if (!pending) return;
            clearTimeout(pending.timer);
            this.pendingRequests.delete(frame.requestId);
            if (frame.ok) {
                pending.resolve(frame.result);
            } else {
                pending.reject(new Error(frame.error || 'Cross-site request failed.'));
            }
            return;
        }

        if (frame.kind === 'sync-request') {
            if (msg.roomId && msg.roomId !== this.channel) return;
            for (const [topic, entry] of this.sharedState.entries()) {
                if (frame.topics && !frame.topics.includes(topic)) continue;
                const shareFrame: BridgeShareFrame = {
                    __waelioBridge: BRIDGE_PROTOCOL_VERSION,
                    kind: 'share',
                    topic,
                    data: entry.data,
                    fromSite: entry.meta.fromSite,
                    ts: entry.meta.timestamp,
                };
                void this.client.send(msg.from, shareFrame).catch(() => {
                    // Best effort
                });
            }
        }
    }
}

/**
 * Convenience factory — creates a SiteBridge for cross-site data sharing and RPC.
 * Call `await bridge.connect()` to join the shared channel.
 */
export function createSiteBridge(url: string, options: SiteBridgeOptions): SiteBridge {
    return new SiteBridge(url, options);
}
